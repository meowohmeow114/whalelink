// test/v3.test.js — WhaleLink v3 安全房间协议/权限测试
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { createRelayServer } from '../src/relay.js';
import { V3Client } from '../src/v3/client.js';
import { createProfileKeys, toPublicProfile } from '../src/v3/crypto.js';

async function waitUntil(fn, timeoutMs = 8000, interval = 30) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, interval));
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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitAllReady(clients) {
  const expected = clients.length - 1;
  await waitUntil(() =>
    clients.every((c) => c.joined && c.members.size === expected && c.sessions.size === expected)
  );
}

function rawProfile(sid, nick, authKey) {
  return toPublicProfile({ sid, nick, keys: createProfileKeys(), authKey });
}

function openRaw(url, localAddress) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { localAddress });
    const messages = [];
    ws.on('message', (d) => {
      try {
        messages.push(JSON.parse(d.toString('utf8')));
      } catch {
        /* ignore */
      }
    });
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
  });
}

async function rawJoin(url, localAddress, tag, sid, nick, authKey) {
  const c = await openRaw(url, localAddress);
  c.ws.send(JSON.stringify({ op: 'join', tag, profile: rawProfile(sid, nick, authKey) }));
  await waitUntil(() => c.messages.length > 0, 4000, 20);
  return c;
}

test('v3: 同一端口挂载 /relay 与 /room；混合握手、密钥、投票、加入密钥、离房清史', { timeout: 120000 }, async () => {
  const relay = await createRelayServer({ port: 0, host: '127.0.0.1' });
  const clients = [];
  try {
    assert.match(relay.hubUrl, /^ws:\/\/127\.0\.0\.1:\d+\/room$/);

    // /relay 的 WebSocket 与服务共用同一个 HTTP server，确认没有互相抢 upgrade
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(relay.url);
      ws.once('open', () => ws.close());
      ws.once('close', () => resolve());
      ws.once('error', reject);
    });

    const a = new V3Client({ hubUrl: relay.hubUrl });
    clients.push(a);
    const keys = await a.create({ room: 'v3-room-alpha', passphrase: 'correct horse', nick: '鲸-A' });
    assert.match(keys.key1, /^WLA1_[A-Za-z0-9_-]{20,}$/);
    assert.match(keys.key2, /^WLA2_[A-Za-z0-9_-]{20,}$/);
    assert.equal(keys.joinKey, null);
    assert.equal(a.isAdmin, true, '创建房间的第一位用户必须是管理员');

    const b = new V3Client({ hubUrl: relay.hubUrl });
    clients.push(b);
    await b.join({ room: 'v3-room-alpha', passphrase: 'correct horse', nick: '鲸-B' });
    await waitAllReady([a, b]);
    assert.equal(b.isAdmin, false);

    // 通过密钥 1 成为管理员
    const grantedAtA = waitEvent(a, 'admin-granted', (d) => d.sid === b.sid);
    const claimAtB = waitEvent(b, 'admin-claim-result');
    b.claimAdmin(keys.key1);
    const [granted, claimed] = await Promise.all([grantedAtA, claimAtB]);
    assert.equal(granted.sid, b.sid);
    assert.equal(claimed.ok, true);
    assert.equal(b.isAdmin, true);

    // 加密聊天
    const chatAtA = waitEvent(a, 'chat', (d) => d.text === 'hello v3');
    b.sendChat('hello v3');
    const chat = await chatAtA;
    assert.equal(chat.nick, '鲸-B');
    assert.equal(chat.mine, false);
    assert.equal(a.history.length, 1);

    // 新成员拿不到进入前的历史
    const c = new V3Client({ hubUrl: relay.hubUrl });
    clients.push(c);
    await c.join({ room: 'v3-room-alpha', passphrase: 'correct horse', nick: '鲸-C' });
    await waitAllReady([a, b, c]);
    await sleep(150);
    assert.equal(c.history.length, 0, '新成员不应自动获得旧历史');

    // 3 人中 1 人同意（>= 1/3）即强制清史，并在新 epoch 重新握手
    const wipeA = waitEvent(a, 'history-wipe');
    const wipeB = waitEvent(b, 'history-wipe');
    const wipeC = waitEvent(c, 'history-wipe');
    c.voteWipe();
    const [wa, wb, wc] = await Promise.all([wipeA, wipeB, wipeC]);
    assert.deepEqual([wa.epoch, wb.epoch, wc.epoch], [2, 2, 2]);
    assert.deepEqual([wa.reason, wb.reason, wc.reason], ['vote', 'vote', 'vote']);
    assert.equal(a.history.length, 0);
    assert.equal(b.history.length, 0);
    assert.equal(c.history.length, 0);
    await waitAllReady([a, b, c]);

    const chatAtC = waitEvent(c, 'chat', (d) => d.text === 'after vote');
    a.sendChat('after vote');
    await chatAtC;

    // 管理员使用密钥 2 强制清史
    const wipe2A = waitEvent(a, 'history-wipe');
    const wipe2B = waitEvent(b, 'history-wipe');
    const wipe2C = waitEvent(c, 'history-wipe');
    b.deleteWithKey2(keys.key2);
    const [w2a, w2b, w2c] = await Promise.all([wipe2A, wipe2B, wipe2C]);
    assert.deepEqual([w2a.epoch, w2b.epoch, w2c.epoch], [3, 3, 3]);
    assert.deepEqual([w2a.reason, w2b.reason, w2c.reason], ['admin-key2', 'admin-key2', 'admin-key2']);
    await waitAllReady([a, b, c]);

    // 加入密钥：开启后，错误/缺失密钥不能进入
    const configAtA = waitEvent(a, 'room-config', (cfg) => cfg.joinKeyRequired === true);
    const joinKey = a.enableJoinKey();
    assert.match(joinKey, /^WLJ_[A-Za-z0-9_-]{20,}$/);
    await configAtA;

    const d = new V3Client({ hubUrl: relay.hubUrl });
    clients.push(d);
    await assert.rejects(
      () => d.join({ room: 'v3-room-alpha', passphrase: 'correct horse', nick: '鲸-D' }),
      /加入密钥|房间不存在/
    );
    d.close();

    const e = new V3Client({ hubUrl: relay.hubUrl });
    clients.push(e);
    await e.join({ room: 'v3-room-alpha', passphrase: 'correct horse', nick: '鲸-E', joinKey });
    await waitUntil(() => e.sessions.size === 3 && a.members.size === 3, 8000);
    assert.equal(e.history.length, 0);

    // 离开前，普通成员有历史；离开后必须清空
    const chatAtE = waitEvent(e, 'chat', (d) => d.text === 'before leave');
    a.sendChat('before leave');
    await chatAtE;
    assert.ok(e.history.length > 0);
    await e.leave();
    assert.equal(e.history.length, 0, '普通成员离开后本地历史必须立即清空');

    // 管理员默认保留本地历史；关闭该设置后，管理员离开也清空
    const f = new V3Client({ hubUrl: relay.hubUrl });
    const g = new V3Client({ hubUrl: relay.hubUrl });
    clients.push(f, g);
    await f.create({ room: 'v3-room-keep', passphrase: 'pw2', nick: '鲸-F' });
    await g.join({ room: 'v3-room-keep', passphrase: 'pw2', nick: '鲸-G' });
    await waitAllReady([f, g]);
    const keptChat = waitEvent(g, 'chat', (d) => d.text === 'admin keeps');
    f.sendChat('admin keeps');
    await keptChat;
    assert.ok(f.history.length > 0);
    await f.leave();
    assert.ok(f.history.length > 0, '管理员默认离开后保留历史');

    const h = new V3Client({ hubUrl: relay.hubUrl });
    const i = new V3Client({ hubUrl: relay.hubUrl });
    clients.push(h, i);
    await h.create({ room: 'v3-room-nokeep', passphrase: 'pw3', nick: '鲸-H' });
    await i.join({ room: 'v3-room-nokeep', passphrase: 'pw3', nick: '鲸-I' });
    await waitAllReady([h, i]);
    const nkChat = waitEvent(i, 'chat', (d) => d.text === 'admin not keep');
    h.sendChat('admin not keep');
    await nkChat;
    const cfgOff = waitEvent(h, 'room-config', (cfg) => cfg.adminKeepHistory === false);
    h.setAdminKeepHistory(false);
    await cfgOff;
    await h.leave();
    assert.equal(h.history.length, 0, '管理员关闭保留设置后离开也必须清空历史');
  } finally {
    for (const c of clients) {
      try {
        c.close();
      } catch {
        /* ignore */
      }
    }
    await relay.close().catch(() => {});
  }
});

test('v3: IP 封禁 kicked + 拒绝新连接 + 解除', { timeout: 60000 }, async () => {
  const relay = await createRelayServer({ port: 0, host: '127.0.0.1' });
  const a = new V3Client({ hubUrl: relay.hubUrl });
  try {
    await a.create({ room: 'v3-ip-room', passphrase: 'pw', nick: 'admin' });
    const tag = a.rootKeys.roomTag;

    const memberJoined = waitEvent(a, 'member-joined', (d) => d.nick === 'raw-b');
    const rawB = await rawJoin(relay.hubUrl, '127.0.0.2', tag, crypto.randomBytes(16).toString('hex'), 'raw-b', a.rootKeys.authKey);
    await waitUntil(() => rawB.messages.some((m) => m.type === 'joined'), 4000);
    await memberJoined;
    assert.equal(rawB.messages.find((m) => m.type === 'joined').members.length, 2);

    a.setIpBanEnabled(true);
    await waitEvent(a, 'room-config', (c) => c.ipBanEnabled === true);
    const closed = new Promise((resolve) => rawB.ws.once('close', (code) => resolve(code)));
    const bansAtA = waitEvent(a, 'ip-bans', (d) => d.bans.includes('127.0.0.2'));
    a.banIp('127.0.0.2');
    await bansAtA;
    assert.equal(await closed, 4009, '被封禁的现有成员应被关闭连接');

    // 来自被封 IP 的新连接不能加入
    const blocked = await rawJoin(relay.hubUrl, '127.0.0.2', tag, crypto.randomBytes(16).toString('hex'), 'raw-blocked', a.rootKeys.authKey);
    await waitUntil(() => blocked.messages.length > 0, 4000, 20);
    assert.equal(blocked.messages[0].code, 'ip-banned');
    blocked.ws.close();

    // 管理员解除封禁后同一 IP 可以再次加入
    const unbanned = waitEvent(a, 'ip-bans', (d) => !d.bans.includes('127.0.0.2'));
    a.unbanIp('127.0.0.2');
    await unbanned;
    const allowed = await rawJoin(relay.hubUrl, '127.0.0.2', tag, crypto.randomBytes(16).toString('hex'), 'raw-ok', a.rootKeys.authKey);
    await waitUntil(() => allowed.messages.some((m) => m.type === 'joined'), 4000, 20);
    assert.equal(allowed.messages.find((m) => m.type === 'joined').created, false);
    allowed.ws.close();
  } finally {
    a.close();
    await relay.close().catch(() => {});
  }
});

test('v3: Hub 持久化只保存密钥哈希，重启后房间与加入密钥仍有效', { timeout: 60000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whalelink-v3-hub-'));
  const dataDir = path.join(root, 'hub');
  let relay = await createRelayServer({ port: 0, host: '127.0.0.1', dataDir });
  let a;
  let b;
  try {
    a = new V3Client({ hubUrl: relay.hubUrl });
    const keys = await a.create({ room: 'v3-persist', passphrase: 'pw', nick: 'A', joinKeyRequired: true });
    assert.ok(keys.joinKey);
    const dataFile = path.join(dataDir, 'v3-rooms.json');
    assert.ok(fs.existsSync(dataFile));
    const raw = fs.readFileSync(dataFile, 'utf8');
    assert.ok(!raw.includes(keys.key1), '状态文件不应保存密钥1明文');
    assert.ok(!raw.includes(keys.key2), '状态文件不应保存密钥2明文');
    assert.ok(!raw.includes(keys.joinKey), '状态文件不应保存加入密钥明文');
    const parsed = JSON.parse(raw);
    const room = Object.values(parsed.rooms)[0];
    assert.match(room.adminKey1Hash, /^[0-9a-f]{64}$/);
    assert.match(room.adminKey2Hash, /^[0-9a-f]{64}$/);
    assert.match(room.joinKeyHash, /^[0-9a-f]{64}$/);
    a.close();
    a = null;
    await relay.close();

    relay = await createRelayServer({ port: 0, host: '127.0.0.1', dataDir });
    b = new V3Client({ hubUrl: relay.hubUrl });
    await b.join({ room: 'v3-persist', passphrase: 'pw', nick: 'B', joinKey: keys.joinKey });
    assert.equal(b.joined, true);
    assert.equal(b.room.joinKeyRequired, true);
  } finally {
    a?.close();
    b?.close();
    await relay?.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});
