// test/v3-onion.test.js — 管理员专属洋葱网络聊天开关
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayServer } from '../src/relay.js';
import { V3Client } from '../src/v3/client.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(fn, timeoutMs = 8000, interval = 30) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return;
    } catch (err) {
      last = err;
    }
    await sleep(interval);
  }
  throw last || new Error('waitUntil 超时');
}

function waitEvent(emitter, event, predicate = () => true, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(event, onEvent);
      reject(new Error(`等待事件 ${event} 超时`));
    }, timeoutMs);
    const onEvent = (...args) => {
      if (!predicate(...args)) return;
      clearTimeout(timer);
      emitter.off(event, onEvent);
      resolve(args.length <= 1 ? args[0] : args);
    };
    emitter.on(event, onEvent);
  });
}

test('v3 洋葱：仅管理员可开关；开启后非洋葱成员被 Hub 拒绝发送但可接收；洋葱成员可发送', { timeout: 120000 }, async () => {
  const relay = await createRelayServer({ port: 0, host: '127.0.0.1' });
  const clients = [];
  try {
    const A = new V3Client({ hubUrl: relay.hubUrl, onion: false });
    const B = new V3Client({ hubUrl: relay.hubUrl, onion: false });
    const C = new V3Client({ hubUrl: relay.hubUrl, onion: true });
    clients.push(A, B, C);
    const errorsB = [];
    B.on('error', (err) => errorsB.push(err));

    const room = 'onion-test';
    const passphrase = 'onion-pass';
    await A.create({ room, passphrase, nick: 'Admin' });
    await B.join({ room, passphrase, nick: 'Plain' });
    await C.join({ room, passphrase, nick: 'TorPeer' });
    await waitUntil(() =>
      [A, B, C].every((c) => c.joined && c.members.size === 2 && c.sessions.size === 2)
    );
    assert.equal(C.onion, true);
    assert.equal(B.onion, false);
    assert.equal(B.members.get(C.sid)?.onion, true);

    // 非管理员直接向 Hub 发 set-onion-only 也会被拒绝
    B._send({ op: 'set-onion-only', enabled: false });
    await waitUntil(() => errorsB.some((e) => e.code === 'admin-required'));

    // 管理员开启；所有成员都会收到 room-config
    A.setOnionOnly(true);
    await waitUntil(() => [A, B, C].every((c) => c.room?.onionOnly === true));

    // 非洋葱成员客户端本地拒绝
    assert.throws(() => B.sendChat('blocked-locally'), /洋葱/);

    // 绕过本地检查后，Hub 仍然拒绝该成员的 e2e 发送
    const before = errorsB.length;
    B._requireOnionForSend = () => {};
    B.sendChat('blocked-by-hub');
    await waitUntil(() => errorsB.slice(before).some((e) => e.code === 'onion-required'));

    // 洋葱成员可以发送，非洋葱成员仍可接收
    const gotByPlain = waitEvent(B, 'chat', (m) => m.text === 'from-onion-peer' && !m.mine);
    const gotByAdmin = waitEvent(A, 'chat', (m) => m.text === 'from-onion-peer' && !m.mine);
    C.sendChat('from-onion-peer');
    await Promise.all([gotByPlain, gotByAdmin]);

    // 管理员关闭后，普通成员恢复发送
    A.setOnionOnly(false);
    await waitUntil(() => [A, B, C].every((c) => c.room?.onionOnly === false));
    const gotByAdmin2 = waitEvent(A, 'chat', (m) => m.text === 'after-onion-off' && !m.mine);
    B.sendChat('after-onion-off');
    await gotByAdmin2;
  } finally {
    for (const c of clients) {
      try {
        c.close();
      } catch {
        /* ignore */
      }
    }
    await relay.close();
  }
});
