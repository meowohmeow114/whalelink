import assert from 'node:assert/strict';
import { createRoomHub } from '../src/v3/hub.js';
import { V3Client } from '../src/v3/client.js';
import {
  generateX25519KeyPair,
  createProfileKeys,
  toPublicProfile,
  createInitiatorSession,
  acceptInitiatorSession,
  deriveV3RoomKeys,
  hashSecret,
} from '../src/v3/crypto.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function waitFor(emitter, event, timeout = 5000, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(event, onEvent);
      reject(new Error(`timeout waiting for ${event}`));
    }, timeout);
    const onEvent = (value) => {
      if (!predicate(value)) return;
      clearTimeout(timer);
      emitter.off(event, onEvent);
      resolve(value);
    };
    emitter.on(event, onEvent);
  });
}

// 1. Double Ratchet 纯密码学测试
{
  const authKey = Buffer.alloc(32, 7);
  const aKeys = createProfileKeys();
  const bKeys = createProfileKeys();
  const aProfile = toPublicProfile({ sid: 'a'.repeat(32), nick: 'A', keys: aKeys, authKey });
  const bProfile = toPublicProfile({ sid: 'b'.repeat(32), nick: 'B', keys: bKeys, authKey });
  const a = createInitiatorSession({ localKeys: aKeys, localSid: aProfile.sid, peerProfile: bProfile, epoch: 1, authKey });
  const b = acceptInitiatorSession({ localKeys: bKeys, localSid: bProfile.sid, peerProfile: aProfile, epoch: 1, authKey, initPacket: a.initPacket });
  for (let i = 0; i < 5; i++) {
    const payload = Buffer.from(`a->b ${i}`);
    const enc = a.ratchet.encrypt(payload, { from: aProfile.sid, to: bProfile.sid, epoch: 1, kind: 'chat', id: String(i).padStart(32, '0') });
    const dec = b.ratchet.decrypt(enc, { from: aProfile.sid, to: bProfile.sid, epoch: 1, kind: 'chat', id: String(i).padStart(32, '0') });
    assert.equal(dec.toString(), payload.toString());
  }
  // b replies -> ratchet step
  const enc = b.ratchet.encrypt(Buffer.from('b->a'), { from: bProfile.sid, to: aProfile.sid, epoch: 1, kind: 'chat', id: '1'.repeat(32) });
  const dec = a.ratchet.decrypt(enc, { from: bProfile.sid, to: aProfile.sid, epoch: 1, kind: 'chat', id: '1'.repeat(32) });
  assert.equal(dec.toString(), 'b->a');
  // tamper fails and does not corrupt state
  const enc2 = b.ratchet.encrypt(Buffer.from('b->a 2'), { from: bProfile.sid, to: aProfile.sid, epoch: 1, kind: 'chat', id: '2'.repeat(32) });
  const tampered = { ...enc2, data: Buffer.from(enc2.data, 'base64').map((x, i) => (i === 0 ? x ^ 1 : x)).toString('base64') };
  assert.throws(() => a.ratchet.decrypt(tampered, { from: bProfile.sid, to: aProfile.sid, epoch: 1, kind: 'chat', id: '2'.repeat(32) }));
  const dec2 = a.ratchet.decrypt(enc2, { from: bProfile.sid, to: aProfile.sid, epoch: 1, kind: 'chat', id: '2'.repeat(32) });
  assert.equal(dec2.toString(), 'b->a 2');
  console.log('PASS double ratchet + tamper');
}

// 2. Hub + client 端到端
{
  const hub = createRoomHub({ port: 0, host: '127.0.0.1', dataFile: null });
  await new Promise((r) => setTimeout(r, 50));
  const hubUrl = hub.url();
  const a = new V3Client({ hubUrl });
  const b = new V3Client({ hubUrl });
  const errors = [];
  a.on('error', (e) => errors.push(`a:${e.code}:${e.message}`));
  b.on('error', (e) => errors.push(`b:${e.code}:${e.message}`));
  const keys = await a.create({ room: 'room-alpha', passphrase: 'secret-pass', nick: '鲸-A' });
  assert.match(keys.key1, /^WLA1_/);
  assert.match(keys.key2, /^WLA2_/);
  assert.equal(keys.joinKey, null);
  const readyA = waitFor(a, 'peer-ready');
  const readyB = waitFor(b, 'peer-ready');
  await b.join({ room: 'room-alpha', passphrase: 'secret-pass', nick: '鲸-B' });
  await Promise.all([readyA, readyB]);
  const gotA = waitFor(a, 'chat', 5000, (m) => !m.mine && m.text === 'hello from B');
  const gotB = waitFor(b, 'chat', 5000, (m) => !m.mine && m.text === 'hello from A');
  b.sendChat('hello from B');
  const ca = await gotA;
  assert.equal(ca.text, 'hello from B');
  assert.equal(ca.nick, '鲸-B');
  a.sendChat('hello from A');
  const cb = await gotB;
  assert.equal(cb.text, 'hello from A');
  console.log('PASS hub chat', errors);

  // admin key2 wipe
  const epochA = waitFor(a, 'history-wipe');
  const epochB = waitFor(b, 'history-wipe');
  const readyA2 = waitFor(a, 'peer-ready');
  const readyB2 = waitFor(b, 'peer-ready');
  a.deleteWithKey2(keys.key2);
  const [wa, wb] = await Promise.all([epochA, epochB]);
  assert.equal(wa.epoch, 2);
  assert.equal(wb.epoch, 2);
  await Promise.all([readyA2, readyB2]);
  const gotAfter = waitFor(b, 'chat');
  a.sendChat('after wipe');
  assert.equal((await gotAfter).text, 'after wipe');
  console.log('PASS admin key2 wipe + rehandshake');

  // vote wipe (2 members -> 1 vote)
  const vw = waitFor(b, 'history-wipe');
  b.voteWipe();
  const w = await vw;
  assert.equal(w.reason, 'vote');
  console.log('PASS vote wipe epoch', w.epoch);

  // join key required new room
  const c = new V3Client({ hubUrl });
  const d = new V3Client({ hubUrl });
  const cKeys = await c.create({ room: 'room-beta', passphrase: 'p2', nick: '鲸-C', joinKeyRequired: true });
  assert.match(cKeys.joinKey, /^WLJ_/);
  let failed = false;
  try {
    await d.join({ room: 'room-beta', passphrase: 'p2', nick: '鲸-D', joinKey: 'wrong' });
  } catch (e) {
    failed = true;
    assert.match(e.message, /加入密钥/);
  }
  assert.ok(failed);
  await d.join({ room: 'room-beta', passphrase: 'p2', nick: '鲸-D', joinKey: cKeys.joinKey });
  console.log('PASS join key required');

  // anonymous no persistent sid across reconnect
  const oldSid = d.sid;
  await d.leave();
  await sleep(100);
  const d2 = new V3Client({ hubUrl });
  await d2.join({ room: 'room-beta', passphrase: 'p2', nick: '鲸-D', joinKey: cKeys.joinKey });
  assert.notEqual(d2.sid, oldSid);
  console.log('PASS sid rotates on rejoin');

  a.close();
  b.close();
  c.close();
  d.close();
  d2.close();
  await hub.close();
}

console.log('ALL V3 CHECKS PASS');
