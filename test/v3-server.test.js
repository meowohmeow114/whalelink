// test/v3-server.test.js — 浏览器 WS → 本地 daemon → v3 Hub 端到端
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createRelayServer } from '../src/relay.js';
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
        waitFrom: (start, predicate, timeoutMs = 20000) => {
          return new Promise((res, rej) => {
            const deadline = Date.now() + timeoutMs;
            const tick = () => {
              const found = messages.slice(start).find(predicate);
              if (found !== undefined) return res(found);
              if (Date.now() > deadline) {
                return rej(new Error('等待 WS 消息超时；已收消息：' + JSON.stringify(messages.slice(start).slice(-6))));
              }
              setTimeout(tick, 20);
            };
            tick();
          });
        },
        wait: (predicate, timeoutMs = 20000) => {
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
              rej(new Error('等待 WS 消息超时；已收消息：' + JSON.stringify(messages.slice(-6))));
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

test('Server v3: 浏览器 WS 创建/加入/聊天/管理员/密钥2 清史/离房清史', { timeout: 90000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whalelink-v3-srv-'));
  const relay = await createRelayServer({ port: 0, host: '127.0.0.1', dataDir: path.join(root, 'hub') });
  const mk = (name) =>
    createWhaleLinkServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(root, name),
      downloadsDir: path.join(root, `dl-${name}`),
      hubUrl: relay.hubUrl,
    });
  let srvA, srvB, srvC, wsA, wsB, wsC;
  try {
    srvA = await mk('a');
    srvB = await mk('b');
    srvC = await mk('c');
    wsA = await connectWs(`${srvA.url}/ws`, srvA.token);
    wsB = await connectWs(`${srvB.url}/ws`, srvB.token);
    wsC = await connectWs(`${srvC.url}/ws`, srvC.token);
    await wsA.wait((m) => m.event === 'state');

    wsA.send({
      op: 'v3-create',
      room: 'v3-ui-room',
      passphrase: 'room-passphrase-long',
      nick: 'Alice',
      joinKeyRequired: true,
      hubUrl: relay.hubUrl,
    });
    const created = await wsA.wait((m) => m.event === 'v3-created');
    assert.match(created.key1, /^WLA1_/);
    assert.match(created.key2, /^WLA2_/);
    assert.match(created.joinKey, /^WLJ_/);
    const stA = await wsA.wait((m) => m.event === 'state' && m.mode === 'v3' && m.joined);
    assert.equal(stA.room, 'v3-ui-room');
    assert.equal(stA.v3.self.isAdmin, true);
    assert.ok(!JSON.stringify(stA).includes(created.key1), 'state 不应回传管理员密钥1');
    assert.ok(!JSON.stringify(stA).includes(created.key2), 'state 不应回传管理员密钥2');
    const sidA = stA.v3.self.sid;

    // 错误加入密钥应被拒绝，且不留下已加入状态
    wsB.send({
      op: 'v3-join',
      room: 'v3-ui-room',
      passphrase: 'room-passphrase-long',
      nick: 'Bob',
      joinKey: 'WLJ_wrong',
      hubUrl: relay.hubUrl,
    });
    const bad = await wsB.wait((m) => m.event === 'v3-error');
    assert.match(bad.message, /加入密钥/);
    await wsB.wait((m) => m.event === 'state' && m.mode !== 'v3');
    await new Promise((r) => setTimeout(r, 120));

    wsB.send({
      op: 'v3-join',
      room: 'v3-ui-room',
      passphrase: 'room-passphrase-long',
      nick: 'Bob',
      joinKey: created.joinKey,
      hubUrl: relay.hubUrl,
    });
    const stB = await wsB.wait((m) => m.event === 'state' && m.mode === 'v3' && m.joined);
    const sidB = stB.v3.self.sid;
    assert.equal(stB.v3.self.isAdmin, false);
    await wsA.wait((m) => m.event === 'v3-member-joined' && m.member.sid === sidB);
    await wsA.wait((m) => m.event === 'state' && m.v3.members.some((x) => x.sid === sidB));
    // 等双端 Double Ratchet 握手完成
    await wsA.wait((m) => m.event === 'v3-peer-ready' && m.sid === sidB);
    await wsB.wait((m) => m.event === 'v3-peer-ready' && m.sid === sidA);

    // 端到端聊天：发送方 mine=true，接收方 mine=false，明文不出现在 HTTP 状态/上传接口
    wsA.send({ op: 'v3-chat', text: '只有房间成员能看到的秘密消息' });
    const chatA = await wsA.wait((m) => m.event === 'v3-chat' && m.mine === true);
    assert.equal(chatA.text, '只有房间成员能看到的秘密消息');
    const chatB = await wsB.wait((m) => m.event === 'v3-chat' && m.mine === false);
    assert.equal(chatB.text, '只有房间成员能看到的秘密消息');

    const up = await fetch(`${srvA.url}/api/upload`, {
      method: 'POST',
      headers: { 'X-WhaleLink-Token': srvA.token, 'content-type': 'application/octet-stream' },
      body: Buffer.from('x'),
    });
    assert.equal(up.status, 409, 'v3 房间应拒绝文件上传');

    // 普通成员用密钥1成为管理员
    wsB.send({ op: 'v3-claim-admin', key1: created.key1 });
    const claimed = await wsB.wait((m) => m.event === 'v3-admin-claim-result');
    assert.equal(claimed.ok, true);
    await wsB.wait((m) => m.event === 'state' && m.v3.self.isAdmin === true);
    await wsA.wait((m) => m.event === 'v3-admin-granted' && m.sid === sidB);

    // 管理员用密钥2强制清史
    wsB.send({ op: 'v3-key2', key2: created.key2 });
    const wipe = await wsA.wait((m) => m.event === 'v3-wipe');
    assert.equal(wipe.reason, 'admin-key2');
    assert.match(String(wipe.epoch), /^[2-9]$|^\d{2,}$/);
    const stAfter = await wsA.wait((m) => m.event === 'state' && m.v3.epoch === wipe.epoch);
    assert.equal(stAfter.v3.epoch, wipe.epoch);

    // 轮换加入密钥后，旧密钥失效
    wsB.send({ op: 'v3-join-key-enable' });
    const jk = await wsB.wait((m) => m.event === 'v3-join-key-created');
    assert.match(jk.key, /^WLJ_/);
    assert.notEqual(jk.key, created.joinKey);
    wsC.send({
      op: 'v3-join',
      room: 'v3-ui-room',
      passphrase: 'room-passphrase-long',
      nick: 'Carol',
      joinKey: created.joinKey,
      hubUrl: relay.hubUrl,
    });
    const stale = await wsC.wait((m) => m.event === 'v3-error');
    assert.match(stale.message, /加入密钥/);
    await wsC.wait((m) => m.event === 'state' && !m.joined && m.mode !== 'v3');
    await new Promise((r) => setTimeout(r, 120));
    const markC = wsC.messages.length;
    wsC.send({
      op: 'v3-join',
      room: 'v3-ui-room',
      passphrase: 'room-passphrase-long',
      nick: 'Carol',
      joinKey: jk.key,
      hubUrl: relay.hubUrl,
    });
    await wsC.waitFrom(markC, (m) => m.event === 'state' && m.mode === 'v3' && m.joined);

    // 普通成员（C）离房：v3-left 且不保留历史，随后状态清空
    wsC.send({ op: 'leave' });
    const left = await wsC.wait((m) => m.event === 'v3-left');
    assert.equal(left.keepHistory, false); // C 不是管理员，不得保留
    await wsC.wait((m) => m.event === 'state' && !m.joined && m.mode !== 'v3');
    assert.ok(!('v3' in (await wsC.wait((m) => m.event === 'state' && !m.joined))));
  } finally {
    await wsA?.close().catch(() => {});
    await wsB?.close().catch(() => {});
    await wsC?.close().catch(() => {});
    await srvA?.close().catch(() => {});
    await srvB?.close().catch(() => {});
    await srvC?.close().catch(() => {});
    await relay?.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Server v3: 管理员离房历史保留并在重新验证后恢复；epoch 变化后作废', { timeout: 90000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whalelink-v3-retain-'));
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

    wsA.send({
      op: 'v3-create',
      room: 'v3-retain-room',
      passphrase: 'long-passphrase-retain',
      nick: 'Alice',
      joinKeyRequired: true,
      hubUrl: relay.hubUrl,
    });
    const created = await wsA.wait((m) => m.event === 'v3-created');
    const stA = await wsA.wait((m) => m.event === 'state' && m.mode === 'v3' && m.joined);
    const sidA = stA.v3.self.sid;

    wsB.send({
      op: 'v3-join',
      room: 'v3-retain-room',
      passphrase: 'long-passphrase-retain',
      nick: 'Bob',
      joinKey: created.joinKey,
      hubUrl: relay.hubUrl,
    });
    const stB = await wsB.wait((m) => m.event === 'state' && m.mode === 'v3' && m.joined);
    const sidB = stB.v3.self.sid;
    await wsA.wait((m) => m.event === 'v3-peer-ready' && m.sid === sidB);
    await wsB.wait((m) => m.event === 'v3-peer-ready' && m.sid === sidA);

    wsA.send({ op: 'v3-chat', text: '管理员离房前保留的历史' });
    await wsB.wait((m) => m.event === 'v3-chat' && m.text === '管理员离房前保留的历史');

    // 管理员离房：本机内存保留历史
    const markLeave1 = wsA.messages.length;
    wsA.send({ op: 'leave' });
    const left = await wsA.waitFrom(markLeave1, (m) => m.event === 'v3-left');
    assert.equal(left.keepHistory, true);
    await wsA.waitFrom(markLeave1, (m) => m.event === 'state' && !m.joined && m.mode !== 'v3');
    await new Promise((r) => setTimeout(r, 120));

    // 以新会话重新加入（此时还不是管理员），再用密钥1验证 → 恢复管理员历史
    const markJoin = wsA.messages.length;
    wsA.send({
      op: 'v3-join',
      room: 'v3-retain-room',
      passphrase: 'long-passphrase-retain',
      nick: 'Alice-2',
      joinKey: created.joinKey,
      hubUrl: relay.hubUrl,
    });
    const stRejoin = await wsA.waitFrom(
      markJoin,
      (m) => m.event === 'state' && m.mode === 'v3' && m.joined && m.v3.self.sid !== sidA
    );
    assert.equal(stRejoin.v3.self.isAdmin, false);
    const markClaim = wsA.messages.length;
    wsA.send({ op: 'v3-claim-admin', key1: created.key1 });
    const claim = await wsA.waitFrom(markClaim, (m) => m.event === 'v3-admin-claim-result');
    assert.equal(claim.ok, true);
    const restored = await wsA.waitFrom(markClaim, (m) => m.event === 'v3-retained-history');
    assert.ok(restored.items.some((i) => i.text === '管理员离房前保留的历史'));
    assert.equal(restored.count, restored.items.length);

    // 管理员再次离房后，其余成员投票清史（Hub epoch 前进）；离线保留的副本必须作废
    const markLeave2 = wsA.messages.length;
    wsA.send({ op: 'leave' });
    const left2 = await wsA.waitFrom(markLeave2, (m) => m.event === 'v3-left');
    assert.equal(left2.keepHistory, true);
    await wsA.waitFrom(markLeave2, (m) => m.event === 'state' && !m.joined && m.mode !== 'v3');
    await new Promise((r) => setTimeout(r, 120));
    const markVote = wsB.messages.length;
    wsB.send({ op: 'v3-vote' });
    const wipe = await wsB.waitFrom(markVote, (m) => m.event === 'v3-wipe');
    assert.equal(wipe.reason, 'vote');
    assert.ok(Number(wipe.epoch) > 1);

    const markRejoin2 = wsA.messages.length;
    wsA.send({
      op: 'v3-join',
      room: 'v3-retain-room',
      passphrase: 'long-passphrase-retain',
      nick: 'Alice-3',
      joinKey: created.joinKey,
      hubUrl: relay.hubUrl,
    });
    const st2 = await wsA.waitFrom(markRejoin2, (m) => m.event === 'state' && m.mode === 'v3' && m.joined);
    assert.equal(st2.v3.epoch, wipe.epoch);
    const markClaim2 = wsA.messages.length;
    wsA.send({ op: 'v3-claim-admin', key1: created.key1 });
    await wsA.waitFrom(markClaim2, (m) => m.event === 'v3-admin-claim-result' && m.ok === true);
    await new Promise((r) => setTimeout(r, 500));
    const leaked = wsA.messages.slice(markClaim2).find((m) => m.event === 'v3-retained-history');
    assert.equal(leaked, undefined, 'epoch 前进后不得恢复旧历史');
  } finally {
    await wsA?.close().catch(() => {});
    await wsB?.close().catch(() => {});
    await srvA?.close().catch(() => {});
    await srvB?.close().catch(() => {});
    await relay?.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});
