// test/v3-server-files.test.js — 浏览器 WS 驱动的 v3 端到端文件传输与清史删除策略
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createRelayServer } from '../src/relay.js';
import { createWhaleLinkServer } from '../src/server.js';
import { extractWatermark } from '../src/v3/watermark.js';

process.env.WHALELINK_WATERMARK_IP = '203.0.113.7';
process.env.WHALELINK_WATERMARK_MAC = 'AA:BB:CC:DD:EE:FF';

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
        wait: (predicate, timeoutMs = 30000) => {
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

test('Server v3: 加密文件互传、下载与清史自动删除受管文件但保留已移动文件', { timeout: 90000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whalelink-v3-srv-files-'));
  const relay = await createRelayServer({ port: 0, host: '127.0.0.1', dataDir: path.join(root, 'hub') });
  const mk = (name) =>
    createWhaleLinkServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(root, name),
      downloadsDir: path.join(root, `dl-${name}`),
      hubUrl: relay.hubUrl,
    });
  let srvA, srvB, wsA, wsB;
  try {
    srvA = await mk('a');
    srvB = await mk('b');
    wsA = await connectWs(`${srvA.url}/ws`, srvA.token);
    wsB = await connectWs(`${srvB.url}/ws`, srvB.token);
    await wsA.wait((m) => m.event === 'state');
    await wsB.wait((m) => m.event === 'state');

    wsA.send({
      op: 'v3-create',
      room: 'v3-file-room',
      passphrase: 'file-room-passphrase',
      nick: 'Alice',
      hubUrl: relay.hubUrl,
    });
    const created = await wsA.wait((m) => m.event === 'v3-created');
    const stA = await wsA.wait((m) => m.event === 'state' && m.mode === 'v3' && m.joined);
    const sidA = stA.v3.self.sid;

    wsB.send({
      op: 'v3-join',
      room: 'v3-file-room',
      passphrase: 'file-room-passphrase',
      nick: 'Bob',
      hubUrl: relay.hubUrl,
    });
    const stB = await wsB.wait((m) => m.event === 'state' && m.mode === 'v3' && m.joined);
    const sidB = stB.v3.self.sid;
    await wsA.wait((m) => m.event === 'v3-peer-ready' && m.sid === sidB);
    await wsB.wait((m) => m.event === 'v3-peer-ready' && m.sid === sidA);

    const payload = Buffer.from('WhaleLink v3 encrypted file payload\n'.repeat(2000), 'utf8');
    const fileName = 'secret-payload.bin';

    const denied = await fetch(`${srvA.url}/api/v3/upload?name=${encodeURIComponent(fileName)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: payload,
    });
    assert.equal(denied.status, 403, '无本地 token 的 v3 上传应被拒绝');

    const upRes = await fetch(`${srvA.url}/api/v3/upload?name=${encodeURIComponent(fileName)}&mime=application/octet-stream`, {
      method: 'POST',
      headers: { 'X-WhaleLink-Token': srvA.token, 'content-type': 'application/octet-stream' },
      body: payload,
    });
    assert.equal(upRes.status, 200);
    const up = await upRes.json();
    assert.equal(up.name, fileName);
    assert.equal(up.size, payload.length);

    wsA.send({ op: 'v3-send-file', uploadId: up.uploadId, to: sidB });
    const offeredA = await wsA.wait((m) => m.event === 'v3-file' && m.name === fileName && m.direction === 'out' && m.status === 'offering');
    const fileId = offeredA.fileId;
    await wsA.wait((m) => m.event === 'v3-file-offered' && m.uploadId === up.uploadId && m.fileId === fileId);

    const offeredB = await wsB.wait((m) => m.event === 'v3-file' && m.fileId === fileId && m.status === 'offered');
    assert.equal(offeredB.direction, 'in');
    assert.equal(offeredB.name, fileName);
    assert.equal(offeredB.mine, false);

    wsB.send({ op: 'v3-file-accept', fileId });
    const savedB = await wsB.wait((m) => m.event === 'v3-file' && m.fileId === fileId && m.status === 'saved');
    await wsA.wait((m) => m.event === 'v3-file' && m.fileId === fileId && m.status === 'sent');
    assert.equal(savedB.size, payload.length);
    assert.ok(savedB.savedPath && fs.existsSync(savedB.savedPath), '接收到的文件应保存在托管目录');
    const storedBuf = fs.readFileSync(savedB.savedPath);
    assert.equal(storedBuf.subarray(0, payload.length).equals(payload), true, '接收文件应保留原始内容');
    const wmB = extractWatermark(storedBuf);
    assert.ok(wmB, '接收文件应含数字水印');
    assert.equal(wmB.ip, '203.0.113.7');
    assert.equal(wmB.mac, 'AA:BB:CC:DD:EE:FF');
    assert.equal(wmB.fileId, fileId);
    assert.equal(savedB.watermark, wmB.kind);

    const dl = await fetch(`${srvB.url}/api/v3/download?fileId=${encodeURIComponent(fileId)}`, {
      headers: { 'X-WhaleLink-Token': srvB.token },
    });
    assert.equal(dl.status, 200);
    const downloadedBuf = Buffer.from(await dl.arrayBuffer());
    assert.equal(downloadedBuf.subarray(0, payload.length).equals(payload), true, '下载内容应保留原始内容');
    assert.deepEqual(extractWatermark(downloadedBuf), wmB, '下载文件应带同一水印');

    // 用户把接收到的文件移出托管目录：清史时应保持不动。
    const movedPath = path.join(root, 'moved-by-user.bin');
    fs.renameSync(savedB.savedPath, movedPath);

    wsA.send({ op: 'v3-key2', key2: created.key2 });
    const wipe = await wsB.wait((m) => m.event === 'v3-wipe');
    assert.equal(wipe.reason, 'admin-key2');
    assert.equal(fs.existsSync(savedB.savedPath), false, '清史时仍在聊天记录管理范围内的文件应自动删除');
    assert.equal(fs.existsSync(movedPath), true, '已移动出托管目录的文件不应被处理');
    const movedBuf = fs.readFileSync(movedPath);
    assert.equal(movedBuf.subarray(0, payload.length).equals(payload), true, '已移动文件内容不应被改动');
    assert.deepEqual(extractWatermark(movedBuf), wmB, '已移动文件的水印应保持原样');

    const stB2 = await wsB.wait((m) => m.event === 'state' && m.v3.epoch === wipe.epoch);
    assert.ok(stB2.v3);
  } finally {
    try { if (wsA) await wsA.close(); } catch { /* ignore */ }
    try { if (wsB) await wsB.close(); } catch { /* ignore */ }
    try { if (srvA) await srvA.close(); } catch { /* ignore */ }
    try { if (srvB) await srvB.close(); } catch { /* ignore */ }
    try { await relay.close(); } catch { /* ignore */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
