// test/integration.test.js — 使用本地 hyperdht testnet 的真实双/三节点测试
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import createTestnet from 'hyperdht/testnet.js';
import { RoomNode, sha256File } from '../src/room.js';
import { createRelayServer } from '../src/relay.js';

function waitForEvent(emitter, name, predicate = () => true, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(name, on);
      reject(new Error(`等待事件 ${name} 超时`));
    }, timeoutMs);
    function on(data) {
      let ok = false;
      try {
        ok = predicate(data);
      } catch {
        ok = false;
      }
      if (ok) {
        clearTimeout(timer);
        emitter.off(name, on);
        resolve(data);
      }
    }
    emitter.on(name, on);
  });
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('RoomNode: 三节点同房间聊天（去重）+ 文件传输（接受/拒绝）', { timeout: 90000 }, async () => {
  const testnet = await createTestnet(3);
  const root = tmpDir('whalelink-it-');
  const nodes = [];
  try {
    const seeds = [0, 1, 2].map(() => crypto.randomBytes(32));
    const mk = (nick, idx) =>
      new RoomNode({
        seed: seeds[idx],
        nickname: nick,
        downloadsDir: path.join(root, `dl-${idx}`),
        bootstrap: testnet.bootstrap,
      });
    const a = mk('alice', 0);
    const b = mk('bob', 1);
    const c = mk('carol', 2);
    nodes.push(a, b, c);

    for (const n of nodes) n.on('error', () => {});

    // 注册监听后再 join
    const joined = Promise.all(nodes.map((n) => n.join({ room: 'Whale Test', passphrase: 'open-sesame' })));
    const chatAtB = waitForEvent(b, 'chat', (m) => m.text === 'hello 世界');
    const chatAtC = waitForEvent(c, 'chat', (m) => m.text === 'hello 世界');
    await joined;

    // 等待三节点互相发现
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (a.listPeers().length === 2 && b.listPeers().length === 2 && c.listPeers().length === 2) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(a.listPeers().length, 2, `alice 应看到 2 个同伴，实际 ${JSON.stringify(a.listPeers())}`);
    assert.equal(b.listPeers().length, 2);
    assert.equal(c.listPeers().length, 2);

    // 聊天：gossip 去重（每个节点只收到一次）
    const counts = { a: 0, b: 0, c: 0 };
    a.on('chat', (m) => {
      if (m.text === 'hello 世界') counts.a++;
    });
    b.on('chat', (m) => {
      if (m.text === 'hello 世界') counts.b++;
    });
    c.on('chat', (m) => {
      if (m.text === 'hello 世界') counts.c++;
    });
    const sent = a.sendChat('hello 世界');
    assert.equal(sent.self, true);
    const [mb, mc] = await Promise.all([chatAtB, chatAtC]);
    assert.equal(mb.nick, 'alice');
    assert.equal(mb.from, a.peerId);
    assert.equal(mc.text, 'hello 世界');
    await new Promise((r) => setTimeout(r, 600)); // 给 gossip 留时间去重
    assert.equal(counts.b, 1, 'b 不应收到重复消息');
    assert.equal(counts.c, 1, 'c 不应收到重复消息');
    assert.equal(counts.a, 1, 'a 收到自己的本地回显一次');

    // 文件：a 发给 b(接受) 与 c(拒绝)
    const content = crypto.randomBytes(700 * 1024 + 123);
    const srcPath = path.join(root, 'payload.bin');
    await fsp.writeFile(srcPath, content);
    const sha = await sha256File(srcPath);

    const offerAtB = waitForEvent(b, 'file-offer', (m) => m.name === 'payload.bin');
    const offerAtC = waitForEvent(c, 'file-offer', (m) => m.name === 'payload.bin');
    const doneOutAtA = [];
    a.on('file-done', (m) => {
      if (m.direction === 'out' && m.name === 'payload.bin') doneOutAtA.push(m);
    });
    const acceptedAtA = waitForEvent(a, 'file-accepted', (m) => m.direction === 'out' && m.peerId === b.peerId);
    const rejectedAtA = waitForEvent(a, 'file-rejected', (m) => m.direction === 'out' && m.peerId === c.peerId);

    const { offerId, recipients } = await a.offerFile({ path: srcPath, name: 'payload.bin', mime: 'application/octet-stream' });
    assert.equal(recipients.length, 2);
    assert.match(offerId, /^[0-9a-f]{8}$/);

    const [mob, moc] = await Promise.all([offerAtB, offerAtC]);
    assert.equal(mob.size, content.length);
    assert.equal(mob.sha256, sha);

    // b 接受，c 拒绝
    const doneInAtB = waitForEvent(b, 'file-done', (m) => m.direction === 'in' && m.offerId === offerId);
    b.respondFile(a.peerId, offerId, true);
    c.respondFile(a.peerId, offerId, false);
    await acceptedAtA;
    await rejectedAtA;

    const doneIn = await doneInAtB;
    assert.equal(doneIn.ok, true, `b 接收应成功：${doneIn.error}`);
    assert.ok(fs.existsSync(doneIn.savedPath));
    assert.deepEqual(fs.readFileSync(doneIn.savedPath), content);

    // 等 a 侧 b 的完成事件
    const dline = Date.now() + 10000;
    while (Date.now() < dline && !doneOutAtA.some((m) => m.peerId === b.peerId && m.ok)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const doneOut = doneOutAtA.find((m) => m.peerId === b.peerId && m.ok);
    assert.ok(doneOut, `a 应收到 b 的完成回执：${JSON.stringify(doneOutAtA)}`);

    // .incoming 里不应残留 part 文件
    const incoming = path.join(root, 'dl-1', '.incoming');
    assert.deepEqual(fs.readdirSync(incoming), []);
  } finally {
    await Promise.all(nodes.map((n) => n.destroy().catch(() => {})));
    await testnet.destroy().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('中继绕行：DHT 被阻断（黑洞 bootstrap）时经 WebSocket 中继聊天 + 传文件', { timeout: 90000 }, async () => {
  const relay = await createRelayServer({ port: 0, host: '127.0.0.1' });
  const root = tmpDir('whalelink-relay-');
  const nodes = [];
  try {
    const mk = (nick, idx) =>
      new RoomNode({
        seed: crypto.randomBytes(32),
        nickname: nick,
        downloadsDir: path.join(root, `dl-${idx}`),
        // 指向关闭端口的 bootstrap：模拟防火墙拦截 DHT/UDP，节点无法靠公网 DHT 发现彼此
        bootstrap: [{ host: '127.0.0.1', port: 1 }],
        relays: [relay.url],
      });
    const a = mk('alice', 0);
    const b = mk('bob', 1);
    nodes.push(a, b);
    for (const n of nodes) n.on('error', () => {});

    const chatAtB = waitForEvent(b, 'chat', (m) => m.text === '中继通道你好');
    await Promise.all([
      a.join({ room: 'Relay Room', passphrase: 'through-the-wall' }),
      b.join({ room: 'Relay Room', passphrase: 'through-the-wall' }),
    ]);

    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      if (a.listPeers().length === 1 && b.listPeers().length === 1) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(a.listPeers().length, 1, `中继下应发现 1 个同伴：${JSON.stringify(a.relayStates())}`);
    assert.equal(b.listPeers().length, 1);
    assert.equal(a.relayStates()[0].connected, true);

    a.sendChat('中继通道你好');
    const received = await chatAtB;
    assert.equal(received.text, '中继通道你好');
    assert.equal(received.from, a.peerId);

    // 文件也走中继
    const content = crypto.randomBytes(300 * 1024 + 7);
    const srcPath = path.join(root, 'via-relay.bin');
    await fsp.writeFile(srcPath, content);
    const offerAtB = waitForEvent(b, 'file-offer', (m) => m.name === 'via-relay.bin');
    const { offerId } = await a.offerFile({ path: srcPath, name: 'via-relay.bin', mime: 'application/octet-stream' });
    await offerAtB;
    const doneInAtB = waitForEvent(b, 'file-done', (m) => m.direction === 'in' && m.offerId === offerId);
    b.respondFile(a.peerId, offerId, true);
    const doneIn = await doneInAtB;
    assert.equal(doneIn.ok, true, `中继接收应成功：${doneIn.error}`);
    assert.deepEqual(fs.readFileSync(doneIn.savedPath), content);
    assert.equal(await sha256File(doneIn.savedPath), await sha256File(srcPath));
  } finally {
    await Promise.all(nodes.map((n) => n.destroy().catch(() => {})));
    await relay.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RoomNode: 口令错误的节点无法完成握手', { timeout: 60000 }, async () => {
  const testnet = await createTestnet(3);
  const root = tmpDir('whalelink-it2-');
  const nodes = [];
  try {
    // 注意：口令不同会派生不同的 topic，所以用相同 topic 但不同 secret 模拟攻击者：
    // 通过直接修改 roomSecret 后调用 hello 的验证路径不易，这里走真实场景——同房间名不同口令应互相不可见。
    const a = new RoomNode({
      seed: crypto.randomBytes(32),
      nickname: 'a',
      downloadsDir: path.join(root, 'dl-a'),
      bootstrap: testnet.bootstrap,
    });
    const b = new RoomNode({
      seed: crypto.randomBytes(32),
      nickname: 'b',
      downloadsDir: path.join(root, 'dl-b'),
      bootstrap: testnet.bootstrap,
    });
    nodes.push(a, b);
    const leaked = [];
    a.on('peer', (p) => leaked.push(['a', p]));
    b.on('peer', (p) => leaked.push(['b', p]));
    a.on('chat', () => leaked.push(['chat-a']));
    b.on('chat', () => leaked.push(['chat-b']));
    await Promise.all([
      a.join({ room: 'same-room', passphrase: 'correct-horse' }),
      b.join({ room: 'same-room', passphrase: 'wrong-battery' }),
    ]);
    await new Promise((r) => setTimeout(r, 3000));
    assert.equal(a.listPeers().length, 0);
    assert.equal(b.listPeers().length, 0);
    assert.deepEqual(leaked, []);
  } finally {
    await Promise.all(nodes.map((n) => n.destroy().catch(() => {})));
    await testnet.destroy().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});
