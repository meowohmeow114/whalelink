// test/v3-chat-watermark.test.js — 聊天背景水印：房间配置权限 + 共享图案编码
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import WebSocket from 'ws';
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

function loadPattern() {
  const source = fs.readFileSync(path.resolve('public/chat-pattern.js'), 'utf8');
  const context = vm.createContext({ Math, Number, Error, parseInt, RegExp });
  vm.runInContext(source, context);
  return context;
}

test('聊天水印图案：会话 ID 与 IP|MAC 点阵字节、缺失项和参数校验', () => {
  const pattern = loadPattern();
  const crc16 = (bytes) => pattern.patternCrc16(Array.from(bytes));
  const hex = (s) => Array.from(s, (ch) => ch.charCodeAt(0));

  const sid = '0123456789abcdef0123456789abcdef';
  const session = Array.from(pattern.patternBits('session', sid));
  assert.deepEqual(session.slice(0, 3), [0x57, 0x01, 32]);
  assert.deepEqual(session.slice(3, 35), hex(sid));
  const sessionCrc = crc16(session.slice(0, 35));
  assert.deepEqual(session.slice(35), [sessionCrc >> 8, sessionCrc & 255]);

  const label = '203.0.113.7|AA:BB:CC:DD:EE:FF';
  const network = Array.from(pattern.patternBits('network', label));
  assert.equal(network.length, 28);
  assert.deepEqual(network.slice(0, 3), [0x57, 0x02, 4]);
  assert.deepEqual(network.slice(3, 19), [203, 0, 113, 7, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(network.slice(19, 25), [0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
  assert.equal(network[25], 3);
  const networkCrc = crc16(network.slice(0, 26));
  assert.deepEqual(network.slice(26), [networkCrc >> 8, networkCrc & 255]);

  // IPv6 采用完整 16 字节，kind=6，flags 多一个 IPv6 位。
  const v6 = Array.from(pattern.patternBits('network', '2001:db8::1|?'));
  assert.equal(v6.length, 28);
  assert.equal(v6[2], 6);
  assert.deepEqual(v6.slice(3, 19), [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(v6.slice(19, 25), [0, 0, 0, 0, 0, 0]);
  assert.equal(v6[25], 5);

  // 完全缺失的标识仍编码为固定占位，不抛出。
  const missing = Array.from(pattern.patternBits('network', '?|?'));
  assert.equal(missing.length, 28);
  assert.equal(missing[2], 0);
  assert.equal(missing[25], 0);

  assert.throws(() => pattern.patternBits('off', sid), /Invalid watermark mode/);
  assert.throws(() => pattern.patternBits('session', 'xyz'), /Invalid watermark label/);
  assert.throws(() => pattern.patternBits('network', '1.2.3.4|aa:bb|extra'), /Invalid watermark label/);
  assert.throws(() => pattern.patternBits('network', ''), /Invalid watermark label/);
});

test('v3 聊天水印：默认关闭；仅管理员可设置 off/session/network；room-config 广播到成员', { timeout: 60000 }, async () => {
  const relay = await createRelayServer({ port: 0, host: '127.0.0.1' });
  const clients = [];
  try {
    const A = new V3Client({ hubUrl: relay.hubUrl });
    const B = new V3Client({ hubUrl: relay.hubUrl });
    clients.push(A, B);
    const errorsA = [];
    const errorsB = [];
    A.on('error', (err) => errorsA.push(err));
    B.on('error', (err) => errorsB.push(err));

    await A.create({ room: 'watermark-test', passphrase: 'watermark-pass', nick: 'Admin' });
    await B.join({ room: 'watermark-test', passphrase: 'watermark-pass', nick: 'Guest' });
    await waitUntil(() => A.room && B.room && B.members.size === 1);
    assert.equal(A.room.chatWatermark, 'off');
    assert.equal(B.room.chatWatermark, 'off');

    // 非管理员即使绕过客户端，Hub 也拒绝。
    B._send({ op: 'set-chat-watermark', mode: 'network' });
    await waitUntil(() => errorsB.some((e) => e.code === 'admin-required'));

    // 非法模式不改变房间配置。
    A._send({ op: 'set-chat-watermark', mode: 'always' });
    await waitUntil(() => errorsA.some((e) => e.code === 'invalid-watermark'));
    assert.equal(A.room.chatWatermark, 'off');

    for (const mode of ['session', 'network', 'off']) {
      A.setChatWatermark(mode);
      await waitUntil(() => A.room?.chatWatermark === mode && B.room?.chatWatermark === mode);
    }

    // 未加入的原始 WebSocket 连接同样不能设置。
    const raw = new WebSocket(relay.hubUrl);
    await new Promise((resolve, reject) => {
      raw.once('open', resolve);
      raw.once('error', reject);
    });
    const rawError = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待 not-joined 超时')), 5000);
      raw.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'error') {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });
    raw.send(JSON.stringify({ op: 'set-chat-watermark', mode: 'network' }));
    const notJoined = await rawError;
    raw.close();
    assert.equal(notJoined.code, 'not-joined');
    assert.equal(A.room.chatWatermark, 'off');
  } finally {
    for (const client of clients) {
      try {
        client.close();
      } catch {
        /* ignore */
      }
    }
    await relay.close();
  }
});
