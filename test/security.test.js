// test/security.test.js — 中继加固：Origin 白名单、连接上限、消息速率限制
import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createRelayServer } from '../src/relay.js';

function tryConnect(url, options) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => {
      const err = new Error(`HTTP ${res.statusCode}`);
      err.statusCode = res.statusCode;
      res.resume();
      reject(err);
    });
  });
}

function waitClose(ws, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待关闭超时')), timeoutMs);
    ws.once('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

test('中继: 浏览器 Origin 白名单与无 Origin 客户端', async () => {
  const relay = await createRelayServer({
    port: 0,
    host: '127.0.0.1',
    allowedOrigins: 'https://good.example',
    maxClientsPerIp: 10,
  });
  try {
    await assert.rejects(
      tryConnect(relay.url, { origin: 'https://evil.example' }),
      (e) => e.statusCode === 403
    );
    const good = await tryConnect(relay.url, { origin: 'https://good.example' });
    good.close();
    const native = await tryConnect(relay.url);
    native.close();
  } finally {
    await relay.close();
  }
});

test('中继: 每个 IP 的连接上限返回 429', async () => {
  const relay = await createRelayServer({ port: 0, host: '127.0.0.1', maxClientsPerIp: 1 });
  let first;
  try {
    first = await tryConnect(relay.url);
    await assert.rejects(
      tryConnect(relay.url),
      (e) => e.statusCode === 429
    );
  } finally {
    first?.terminate();
    await relay.close();
  }
});

test('中继: 超速消息触发 4008 关闭', async () => {
  const relay = await createRelayServer({ port: 0, host: '127.0.0.1', maxClientsPerIp: 10 });
  let ws;
  try {
    ws = await tryConnect(relay.url);
    const topic = 'a'.repeat(64);
    const peerId = 'b'.repeat(64);
    const closed = waitClose(ws);
    ws.send(JSON.stringify({ type: 'hello', topic, peerId }));
    // 令牌桶初始 400，140/1000ms 恢复；500 条同步连发远超速率。
    const frame = Buffer.concat([Buffer.from('c'.repeat(64), 'ascii'), Buffer.from('x')]);
    for (let i = 0; i < 500; i++) {
      if (ws.readyState !== WebSocket.OPEN) break;
      ws.send(frame, { binary: true }, () => {});
    }
    const code = await closed;
    assert.equal(code, 4008);
  } finally {
    ws?.terminate();
    await relay.close();
  }
});
