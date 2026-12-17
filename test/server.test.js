// test/server.test.js — 两个本地守护进程 + 浏览器 WebSocket 协议端到端测试
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import createTestnet from 'hyperdht/testnet.js';
import { createWhaleLinkServer } from '../src/server.js';

function connectWs(url, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { 'X-WhaleLink-Token': token } });
    const messages = [];
    const waiters = [];
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        let ok = false;
        try {
          ok = w.predicate(msg);
        } catch {
          ok = false;
        }
        if (ok) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      }
    });
    ws.once('open', () =>
      resolve({
        ws,
        messages,
        send: (obj) => ws.send(JSON.stringify(obj)),
        wait: (predicate, timeoutMs = 25000) => {
          const existing = messages.find((m) => {
            try {
              return predicate(m);
            } catch {
              return false;
            }
          });
          if (existing !== undefined) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.timer === timer);
              if (idx >= 0) waiters.splice(idx, 1);
              rej(new Error('等待 WS 消息超时；已收消息：' + JSON.stringify(messages.slice(-8))));
            }, timeoutMs);
            waiters.push({ predicate, resolve: res, timer });
          });
        },
        close: () => new Promise((r) => { ws.once('close', r); ws.terminate(); }),
      })
    );
    ws.once('error', reject);
  });
}

async function waitUntil(fn, timeoutMs = 30000, interval = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error('waitUntil 超时');
}

test('Server: 两个 daemon 通过 WS 聊天 + HTTP 上传 + P2P 文件接收', { timeout: 120000 }, async () => {
  const testnet = await createTestnet(3);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whalelink-srv-'));
  let srvA, srvB, clientA, clientB;
  try {
    srvA = await createWhaleLinkServer({
      port: 0,
      dataDir: path.join(root, 'data-a'),
      downloadsDir: path.join(root, 'dl-a'),
      bootstrap: testnet.bootstrap,
    });
    srvB = await createWhaleLinkServer({
      port: 0,
      dataDir: path.join(root, 'data-b'),
      downloadsDir: path.join(root, 'dl-b'),
      bootstrap: testnet.bootstrap,
    });

    const noToken = await fetch(`${srvA.url}/api/status`);
    assert.equal(noToken.status, 403);
    const statusRes = await fetch(`${srvA.url}/api/status`, {
      headers: { 'X-WhaleLink-Token': srvA.token },
    });
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.equal(status.peerId, srvA.peerId);
    const badOrigin = await fetch(`${srvA.url}/api/status`, {
      headers: { 'X-WhaleLink-Token': srvA.token, Origin: 'https://evil.example' },
    });
    assert.equal(badOrigin.status, 403);
    const html = await (await fetch(`${srvA.url}/`)).text();
    assert.match(html, /WhaleLink/);
    assert.ok(html.includes(srvA.token), '页面应注入本地会话 token');

    clientA = await connectWs(`ws://127.0.0.1:${srvA.port}/ws`, srvA.token);
    clientB = await connectWs(`ws://127.0.0.1:${srvB.port}/ws`, srvB.token);
    const readyA = clientA.wait((m) => m.event === 'state');
    const readyB = clientB.wait((m) => m.event === 'state');
    await Promise.all([readyA, readyB]);

    clientA.send({ op: 'join', room: 'bridge-room', passphrase: 'pw', nick: 'alice' });
    clientB.send({ op: 'join', room: 'bridge-room', passphrase: 'pw', nick: 'bob' });
    await Promise.all([
      clientA.wait((m) => m.event === 'state' && m.joined === true),
      clientB.wait((m) => m.event === 'state' && m.joined === true),
    ]);

    await waitUntil(() => srvA.currentState().peers.length === 1 && srvB.currentState().peers.length === 1);

    // 聊天
    const chatAtB = clientB.wait((m) => m.event === 'chat' && m.text === 'ws 你好');
    clientA.send({ op: 'chat', text: 'ws 你好' });
    const chatMsg = await chatAtB;
    assert.equal(chatMsg.nick, 'alice');
    assert.equal(chatMsg.self, false);
    assert.equal(chatMsg.from, srvA.peerId);

    // 上传并发送文件
    const content = crypto.randomBytes(1024 * 1024 + 77);
    const up = await fetch(
      `${srvA.url}/api/upload?name=${encodeURIComponent('报告.txt')}&mime=${encodeURIComponent('text/plain')}`,
      { method: 'POST', body: content, headers: { 'X-WhaleLink-Token': srvA.token } }
    );
    assert.equal(up.status, 200);
    const upInfo = await up.json();
    assert.equal(upInfo.size, content.length);
    assert.equal(upInfo.sha256, crypto.createHash('sha256').update(content).digest('hex'));

    const offerAtB = clientB.wait((m) => m.event === 'file-offer' && m.name === '报告.txt');
    const offeredAtA = clientA.wait((m) => m.event === 'file-offered' && m.name === '报告.txt');
    clientA.send({ op: 'send-file', uploadId: upInfo.uploadId });
    const offered = await offeredAtA;
    assert.equal(offered.uploadId, upInfo.uploadId);
    assert.equal(offered.recipients.length, 1);

    const offer = await offerAtB;
    assert.equal(offer.size, content.length);
    assert.equal(offer.from, srvA.peerId);
    assert.equal(offer.nick, 'alice');

    const doneAtB = clientB.wait((m) => m.event === 'file-done' && m.direction === 'in' && m.offerId === offer.offerId);
    const doneAtA = clientA.wait((m) => m.event === 'file-done' && m.direction === 'out' && m.offerId === offer.offerId);
    clientB.send({ op: 'accept-file', peerId: offer.from, offerId: offer.offerId });

    const [inDone, outDone] = await Promise.all([doneAtB, doneAtA]);
    assert.equal(inDone.ok, true, `接收失败：${inDone.error}`);
    assert.equal(outDone.ok, true);
    assert.equal(outDone.peerId, srvB.peerId);
    assert.ok(fs.existsSync(inDone.savedPath));
    assert.deepEqual(fs.readFileSync(inDone.savedPath), content);
    assert.equal(path.basename(inDone.savedPath), '报告.txt');

    // 发送完成后上传临时文件应被清理
    await waitUntil(() => fs.readdirSync(path.join(root, 'data-a', 'uploads')).length === 0, 5000, 100);

    // 离开房间
    clientB.send({ op: 'leave' });
    await clientA.wait((m) => m.event === 'peer-leave' && m.peerId === srvB.peerId);
    assert.equal(srvB.currentState().joined, false);
  } finally {
    if (clientA) await clientA.close().catch(() => {});
    if (clientB) await clientB.close().catch(() => {});
    if (srvA) await srvA.close().catch(() => {});
    if (srvB) await srvB.close().catch(() => {});
    await testnet.destroy().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});
