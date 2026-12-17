// JS 节点加入指定房间，等待原生 GUI 加入后发送一条聊天，用于验证 GUI↔JS 互通。
// 用法: node native/scripts/js-peer-smoke.mjs <relayUrl> <room> <passphrase> <nick> [holdMs]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createWhaleLinkServer } from '../../src/server.js';

const [relayUrl, room, passphrase, nick, holdMsRaw] = process.argv.slice(2);
if (!relayUrl || !room || !passphrase) {
  console.error('用法: node js-peer-smoke.mjs <relayUrl> <room> <passphrase> <nick> [holdMs]');
  process.exit(2);
}
const holdMs = Number(holdMsRaw || 9000);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whalelink-native-smoke-'));
let server;
let ws;
try {
  server = await createWhaleLinkServer({
    port: 0,
    dataDir: path.join(root, 'data'),
    downloadsDir: path.join(root, 'downloads'),
    relays: [relayUrl],
  });
  console.log(`JS 节点 ${server.peerId.slice(0, 12)} 已启动`);
  ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  const queue = [];
  const waiters = [];
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    queue.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(msg)) {
        const w = waiters.splice(i, 1)[0];
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    }
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const wait = (pred, timeoutMs = 20000) => {
    const hit = queue.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待超时')), timeoutMs);
      waiters.push({ pred, resolve, timer });
    });
  };
  ws.send(JSON.stringify({ op: 'join', room, passphrase, nick: nick || 'JS节点' }));
  await wait((m) => m.event === 'state' && m.joined === true);
  console.log('已加入房间，等待原生客户端……');
  await wait((m) => m.event === 'state' && (m.peers || []).length >= 1, 25000);
  console.log('发现原生客户端 peer:', JSON.stringify(server.currentState().peers.map((p) => p.peerId)));
  ws.send(JSON.stringify({ op: 'chat', text: '来自 JS 节点的问候' }));
  console.log('已发送测试聊天');
  await new Promise((r) => setTimeout(r, holdMs));
} catch (e) {
  console.error('失败:', e?.stack || e);
  process.exitCode = 1;
} finally {
  try {
    ws?.close();
  } catch {}
  try {
    await server?.close();
  } catch {}
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {}
  process.exit(process.exitCode || 0);
}
