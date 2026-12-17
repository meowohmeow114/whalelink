// scripts/public-dht-smoke.mjs — 用公网 DHT 实际自检两个节点能否发现、聊天、传文件
// 用法: node scripts/public-dht-smoke.mjs [等待秒数=45]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { createWhaleLinkServer } from '../src/server.js';

const waitSec = Number(process.argv[2] ?? 45);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whalelink-public-'));
const room = `public-smoke-${crypto.randomBytes(4).toString('hex')}`;
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const msgs = [];
    const waits = [];
    ws.on('message', (d) => {
      let m;
      try { m = JSON.parse(d.toString('utf8')); } catch { return; }
      msgs.push(m);
      for (let i = waits.length - 1; i >= 0; i--) {
        let ok = false;
        try { ok = waits[i].p(m); } catch {}
        if (ok) {
          const w = waits.splice(i, 1)[0];
          clearTimeout(w.t);
          w.r(m);
        }
      }
    });
    ws.once('open', () => resolve({
      send: (o) => ws.send(JSON.stringify(o)),
      msgs,
      wait: (p, ms = 30000) => {
        const ex = msgs.find((m) => { try { return p(m); } catch { return false; } });
        if (ex) return Promise.resolve(ex);
        return new Promise((r, j) => {
          const t = setTimeout(() => j(new Error('wait timeout')), ms);
          const w = { p, r, t };
          waits.push(w);
        });
      },
      close: () => { try { ws.terminate(); } catch {} },
    }));
    ws.once('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let sa, sb, ca, cb;
try {
  log('房间:', room);
  sa = await createWhaleLinkServer({ port: 0, dataDir: path.join(root, 'da'), downloadsDir: path.join(root, 'dla') });
  sb = await createWhaleLinkServer({ port: 0, dataDir: path.join(root, 'db'), downloadsDir: path.join(root, 'dlb') });
  log('节点 A:', sa.url, sa.peerId.slice(0, 12));
  log('节点 B:', sb.url, sb.peerId.slice(0, 12));
  ca = await connect(`ws://127.0.0.1:${sa.port}/ws`);
  cb = await connect(`ws://127.0.0.1:${sb.port}/ws`);
  const t0 = Date.now();
  ca.send({ op: 'join', room, passphrase: '', nick: 'alice' });
  cb.send({ op: 'join', room, passphrase: '', nick: 'bob' });
  log('已加入，等待公网 DHT 发现（最多 ' + waitSec + 's）…');
  while (Date.now() - t0 < waitSec * 1000) {
    if (sa.currentState().peers.length === 1 && sb.currentState().peers.length === 1) break;
    await sleep(300);
  }
  const peerA = sa.currentState().peers;
  const peerB = sb.currentState().peers;
  log('发现结果 A:', JSON.stringify(peerA), 'B:', JSON.stringify(peerB), `耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (peerA.length !== 1 || peerB.length !== 1) {
    console.log('RESULT: FAIL 公网 DHT 未在限定时间内发现对方（可能是网络限制 UDP/DHT）');
    process.exitCode = 2;
  } else {
    const chatB = cb.wait((m) => m.event === 'chat' && m.text === 'hello over public dht');
    ca.send({ op: 'chat', text: 'hello over public dht' });
    const cm = await chatB;
    log('聊天 OK，来自', cm.nick, cm.text);

    const content = crypto.randomBytes(300 * 1024 + 7);
    const up = await fetch(`${sa.url}/api/upload?name=${encodeURIComponent('公网测试.bin')}&mime=application/octet-stream`, { method: 'POST', body: content });
    const info = await up.json();
    const offerB = cb.wait((m) => m.event === 'file-offer' && m.name === '公网测试.bin');
    ca.send({ op: 'send-file', uploadId: info.uploadId });
    const offer = await offerB;
    const t1 = Date.now();
    const doneB = cb.wait((m) => m.event === 'file-done' && m.direction === 'in');
    const doneA = ca.wait((m) => m.event === 'file-done' && m.direction === 'out');
    cb.send({ op: 'accept-file', peerId: offer.from, offerId: offer.offerId });
    const [dIn, dOut] = await Promise.all([doneB, doneA]);
    const saved = fs.readFileSync(dIn.savedPath);
    const ok = dIn.ok && dOut.ok && Buffer.compare(saved, content) === 0;
    log('文件传输', ok ? 'OK' : 'FAIL', `${content.length} bytes 耗时 ${Date.now() - t1}ms`, dIn.savedPath);
    console.log(ok ? 'RESULT: PASS 公网 DHT 发现 + 聊天 + 文件传输全部通过' : 'RESULT: FAIL 文件校验失败');
    process.exitCode = ok ? 0 : 3;
  }
} catch (e) {
  console.log('RESULT: FAIL', e?.message || e);
  process.exitCode = 1;
} finally {
  if (ca) ca.close();
  if (cb) cb.close();
  if (sa) await sa.close().catch(() => {});
  if (sb) await sb.close().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
}
