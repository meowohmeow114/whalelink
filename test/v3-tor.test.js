// test/v3-tor.test.js — 经 SOCKS5（Tor 同款接口）连接 v3 Hub 的回归测试
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createRelayServer } from '../src/relay.js';
import { V3Client } from '../src/v3/client.js';

async function waitUntil(fn, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 30));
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

function startMockSocks5() {
  const seen = [];
  const server = net.createServer((client) => {
    client.once('error', () => {});
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    client.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greeting') {
        if (buf.length < 2) return;
        if (buf[0] !== 5 || buf[1] === 0) return client.destroy();
        const methods = buf.subarray(2, 2 + buf[1]);
        if (!methods.includes(0)) return client.destroy();
        client.write(Buffer.from([5, 0]));
        buf = buf.subarray(2 + buf[1]);
        stage = 'request';
      }
      if (stage !== 'request' || buf.length < 5) return;
      if (buf[0] !== 5 || buf[1] !== 1 || buf[3] !== 3) return client.destroy();
      const hostLen = buf[4];
      if (buf.length < 5 + hostLen + 2) return;
      const host = buf.subarray(5, 5 + hostLen).toString('utf8');
      const port = buf.readUInt16BE(5 + hostLen);
      const leftover = buf.subarray(5 + hostLen + 2);
      client.removeAllListeners('data');
      if (leftover.length) return client.destroy();
      seen.push({ host, port });
      const upstream = net.connect(port, host, () => {
        client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', () => client.destroy());
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        url: `socks5://127.0.0.1:${port}`,
        port,
        seen,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('v3: 经 SOCKS5 代理（Tor 接口）连接 Hub 并完成聊天', { timeout: 60000 }, async () => {
  const relay = await createRelayServer({ port: 0, host: '127.0.0.1' });
  const socks = await startMockSocks5();
  const clients = [];
  try {
    const a = new V3Client({ hubUrl: relay.hubUrl });
    clients.push(a);
    await a.create({ room: 'v3-tor-room', passphrase: 'tor-pw', nick: 'A' });

    // B 经 SOCKS5 代理连接：hubUrl 仍是普通 ws://，但流量必须经过代理。
    const b = new V3Client({ hubUrl: relay.hubUrl, proxyUrl: socks.url });
    clients.push(b);
    await b.join({ room: 'v3-tor-room', passphrase: 'tor-pw', nick: 'B' });
    await waitUntil(() => a.joined && b.joined && a.sessions.size === 1 && b.sessions.size === 1);
    assert.ok(socks.seen.length >= 1, '客户端必须通过 SOCKS5 代理发起连接');
    assert.equal(socks.seen[0].host, '127.0.0.1');
    assert.equal(socks.seen[0].port, relay.port);

    const got = waitEvent(a, 'chat', (d) => d.text === 'hello over socks5');
    b.sendChat('hello over socks5');
    await got;
  } finally {
    for (const c of clients) {
      try {
        c.close();
      } catch {
        /* ignore */
      }
    }
    await socks.close();
    await relay.close().catch(() => {});
  }
});
