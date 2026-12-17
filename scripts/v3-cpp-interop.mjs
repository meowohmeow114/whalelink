#!/usr/bin/env node
// End-to-end check: native C++ V3Node <-> Node V3Client through a real room Hub.
// Covers create/join, admin keys, hybrid handshake, chat, file transfer both ways,
// watermark embedding on the C++ receiver, onion-only admin gate and key2 wipe.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRelayServer } from '../src/relay.js';
import { V3Client } from '../src/v3/client.js';
import { extractWatermark } from '../src/v3/watermark.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const base = path.join(root, '.tmp-v3-cpp-interop');
const hubDir = path.join(base, 'hub');
const nodeDownloads = path.join(base, 'node-downloads');
const nodeStaging = path.join(base, 'node-staging');
const cppDownloads = path.join(base, 'cpp-downloads');
const cppMoved = path.join(base, 'cpp-moved');
const nodeMoved = path.join(base, 'node-moved');
const cpp2Downloads = path.join(base, 'cpp2-downloads');
const cli = process.env.WHALELINK_V3_CLI || path.join(root, 'native', 'build', 'v3-node-cli-build', 'release', 'v3_node_cli.exe');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function waitUntil(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await sleep(40);
  }
  throw new Error(`${label} 超时`);
}

function startMockSocks5() {
  const seen = [];
  const sockets = new Set();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});
    let buf = Buffer.alloc(0);
    let stage = 'greeting';
    let onData;
    onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greeting') {
        if (buf.length < 2) return;
        if (buf[0] !== 5 || buf[1] < 1) return client.destroy();
        const n = buf[1];
        if (buf.length < 2 + n) return;
        const methods = buf.subarray(2, 2 + n);
        if (!methods.includes(0)) return client.destroy();
        client.write(Buffer.from([5, 0]));
        buf = buf.subarray(2 + n);
        stage = 'request';
      }
      if (stage !== 'request' || buf.length < 4) return;
      if (buf[0] !== 5 || buf[1] !== 1) return client.destroy();
      const atyp = buf[3];
      let host;
      let offset;
      if (atyp === 1) {
        if (buf.length < 10) return;
        host = Array.from(buf.subarray(4, 8)).join('.');
        offset = 8;
      } else if (atyp === 3) {
        if (buf.length < 5) return;
        const len = buf[4];
        if (buf.length < 5 + len + 2) return;
        host = buf.subarray(5, 5 + len).toString('utf8');
        offset = 5 + len;
      } else {
        return client.destroy();
      }
      const port = buf.readUInt16BE(offset);
      const leftover = buf.subarray(offset + 2);
      stage = 'connected';
      seen.push({ host, port });
      client.removeListener('data', onData);
      const upstream = net.connect({ host, port }, () => {
        client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        if (leftover.length) upstream.write(leftover);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', () => client.destroy());
    };
    client.on('data', onData);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `socks5://127.0.0.1:${server.address().port}`,
        seen,
        close: () => new Promise((r) => {
          for (const s of sockets) s.destroy();
          server.close(() => r());
        }),
      });
    });
  });
}

const NODE_WM_IP = '203.0.113.77';
const NODE_WM_MAC = '02:11:22:33:44:55';
const CPP_WM_IP = '198.51.100.88';
const CPP_WM_MAC = '02:AA:BB:CC:DD:EE';
process.env.WHALELINK_WATERMARK_IP = NODE_WM_IP;
process.env.WHALELINK_WATERMARK_MAC = NODE_WM_MAC;

fs.rmSync(base, { recursive: true, force: true });
for (const dir of [hubDir, nodeDownloads, nodeStaging, cppDownloads, cppMoved, nodeMoved, cpp2Downloads]) {
  fs.mkdirSync(dir, { recursive: true });
}
if (!fs.existsSync(cli)) {
  console.error(`missing native CLI: ${cli}`);
  process.exit(2);
}

const cppEvents = [];
const nodeEvents = [];
const cppErrors = [];
const waiters = new Set();

function waitFor(events, predicate, label, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const check = () => {
      const hit = events.find(predicate);
      if (hit) {
        cleanup();
        resolve(hit);
        return true;
      }
      return false;
    };
    const waiter = { check, reject };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`${label} 超时。最近事件：${events.slice(-8).map(e => e.event).join(", ")}`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      waiters.delete(waiter);
    };
    waiters.add(waiter);
    check();
  });
}
function notify() {
  for (const w of [...waiters]) w.check();
}

let relay;
let client;
let child;
let child2;
let socks;
let stderrText = '';
try {
  relay = await createRelayServer({ port: 0, host: '127.0.0.1', dataDir: hubDir });
  const room = `cppinterop-${crypto.randomBytes(3).toString('hex')}`;
  const passphrase = 'cpp-interop-pass';

  const env = {
    ...process.env,
    PATH: `D:\\Qt\\5.15.2\\mingw81_64\\bin;D:\\Qt\\Tools\\mingw810_64\\bin;${process.env.PATH || ''}`,
    WHALELINK_WATERMARK_IP: CPP_WM_IP,
    WHALELINK_WATERMARK_MAC: CPP_WM_MAC,
  };
  child = spawn(
    cli,
    ['--hub', relay.hubUrl, '--room', room, '--pass', passphrase, '--nick', 'CppAlice', '--create', '--require-joinkey', '--downloads', cppDownloads],
    { env, stdio: ['pipe', 'pipe', 'pipe'] }
  );
  child.stdout.setEncoding('utf8');
  let outBuf = '';
  child.stdout.on('data', (chunk) => {
    outBuf += chunk;
    let idx;
    while ((idx = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      if (!line) continue;
      try {
        const ev = JSON.parse(line);
        cppEvents.push(ev);
        notify();
      } catch {
        cppErrors.push(`bad stdout line: ${line}`);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderrText += d; });
  child.on('exit', (code) => {
    cppEvents.push({ event: '__exit', code });
    notify();
  });
  const cppSend = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);

  const joined = await waitFor(cppEvents, (e) => e.event === 'joined', 'C++ joined');
  if (joined.chatWatermark !== 'off') throw new Error('New room watermark must default to off');
  const keys = await waitFor(cppEvents, (e) => e.event === 'keys', 'C++ keys');
  if (!keys.key1.startsWith('WLA1_') || !keys.key2.startsWith('WLA2_') || !keys.joinKey.startsWith('WLJ_')) {
    throw new Error(`unexpected native keys: ${JSON.stringify(keys)}`);
  }
  const cppSid = cppEvents.find((e) => e.event === 'joined').sid;

  client = new V3Client({ hubUrl: relay.hubUrl, downloadsDir: nodeDownloads, stagingDir: nodeStaging });
  for (const ev of ['joined', 'peer-ready', 'chat', 'room-config', 'history-wipe', 'file-offer']) {
    client.on(ev, (payload) => {
      nodeEvents.push({ event: ev, payload });
      notify();
    });
  }
  client.on('file', (payload) => {
    nodeEvents.push({ event: 'file', ...payload });
    notify();
  });
  client.on('error', (err) => {
    nodeEvents.push({ event: 'client-error', message: err?.message || String(err) });
    notify();
  });
  await client.join({ room, passphrase, nick: 'NodeBob', joinKey: keys.joinKey });
  await waitFor(cppEvents, (e) => e.event === 'member' && e.sid === client.sid, 'C++ saw Node member');
  await waitFor(nodeEvents, (e) => e.event === 'peer-ready' && e.payload.sid === cppSid, 'Node peer-ready');
  await sleep(400);

  // --- chat both ways ---
  client.sendChat('hello-cpp-1');
  await waitFor(cppEvents, (e) => e.event === 'chat' && e.text === 'hello-cpp-1' && !e.mine, 'C++ received chat');
  cppSend({ cmd: 'chat', text: 'hello-node-1' });
  await waitFor(nodeEvents, (e) => e.event === 'chat' && e.payload.text === 'hello-node-1' && e.payload.mine === false, 'Node received chat');

  cppSend({ cmd: 'set-chat-watermark', mode: 'unknown' });
  await waitFor(cppEvents, e => e.event === 'error' && e.code === 'invalid-chat-watermark', 'invalid mode rejected');
  for (const mode of ['session', 'network', 'off']) {
    const ci = cppEvents.length, ni = nodeEvents.length;
    cppSend({ cmd: 'set-chat-watermark', mode });
    await waitFor(cppEvents, (e, i) => i >= ci && e.event === 'room-config' && e.chatWatermark === mode, `native echo ${mode}`);
    await waitFor(nodeEvents, (e, i) => i >= ni && e.event === 'room-config' && e.payload.chatWatermark === mode, `JS observed ${mode}`);
  }

  // --- onion-only: admin toggles; non-onion sends are rejected and receive still works ---
  cppSend({ cmd: 'set-onion-only', enabled: true });
  await waitFor(nodeEvents, (e) => e.event === 'room-config' && e.payload.onionOnly === true, 'Node room-config onionOnly');
  let blocked = '';
  try {
    client.sendChat('should-not-send');
  } catch (err) {
    blocked = String(err?.message || err);
  }
  if (!blocked.includes('洋葱')) throw new Error(`Node sendChat was not blocked by onionOnly: ${blocked}`);
  cppSend({ cmd: 'chat', text: 'cpp-should-not-send' });
  await waitFor(cppEvents, (e) => e.event === 'error' && e.code === 'chat-failed' && String(e.message).includes('洋葱'), 'C++ send blocked locally');
  cppSend({ cmd: 'set-onion-only', enabled: false });
  await waitFor(nodeEvents, (e) => e.event === 'room-config' && e.payload.onionOnly === false, 'onionOnly off');
  await sleep(150);
  client.sendChat('hello-after-onion');
  await waitFor(cppEvents, (e) => e.event === 'chat' && e.text === 'hello-after-onion', 'C++ received chat after onion off');

  // --- files Node -> C++ (two files; one stays managed, one moved away before wipe) ---
  async function nodeToCpp(name, content) {
    const src = path.join(nodeStaging, name);
    fs.writeFileSync(src, content);
    const fileId = client.offerFile({
      path: src,
      name,
      size: content.length,
      mime: 'text/plain',
      sha256: sha256(content),
      to: cppSid,
    }).fileId;
    const offer = await waitFor(
      cppEvents,
      (e) => e.event === 'file' && e.info.fileId === fileId && e.info.status === 'offered',
      `C++ offered ${name}`
    );
    if (offer.info.direction !== 'in') throw new Error(`wrong direction for ${name}`);
    cppSend({ cmd: 'accept', fileId });
    await waitFor(cppEvents, (e) => e.event === 'file' && e.info.fileId === fileId && e.info.status === 'saved', `C++ saved ${name}`);
    await waitFor(nodeEvents, (e) => e.event === 'file' && e.fileId === fileId && e.status === 'sent', `Node sent ${name}`);
    const saved = cppEvents.filter((e) => e.event === 'file' && e.info.fileId === fileId && e.info.status === 'saved').pop();
    return saved.info.savedPath;
  }
  const keepData = Buffer.from('kept-after-watermark\n'.repeat(2000));
  const movedData = Buffer.from('moved-before-wipe\n'.repeat(1500));
  const keepPathCpp = await nodeToCpp('keep-on-cpp.txt', keepData);
  const movedPathCpp = await nodeToCpp('move-on-cpp.txt', movedData);

  const keepDisk = fs.readFileSync(keepPathCpp);
  const keepWm = extractWatermark(keepDisk);
  if (!keepDisk.subarray(0, keepData.length).equals(keepData)) throw new Error('C++ saved payload prefix mismatch');
  if (!keepWm || keepWm.ip !== CPP_WM_IP || keepWm.mac !== CPP_WM_MAC) {
    throw new Error(`C++ watermark missing/wrong: ${JSON.stringify(keepWm)}`);
  }
  const movedTargetCpp = path.join(cppMoved, 'moved-on-cpp.txt');
  fs.renameSync(movedPathCpp, movedTargetCpp);

  // --- file C++ -> Node ---
  const cppSource = path.join(cppDownloads, 'cpp-source.txt');
  const cppSourceData = Buffer.from('from-cpp-original\n'.repeat(1200));
  fs.writeFileSync(cppSource, cppSourceData);
  cppSend({ cmd: 'offer', path: cppSource, to: client.sid });
  const started = await waitFor(cppEvents, (e) => e.event === 'offer-started', 'C++ offer started');
  const cppFileId = started.fileId;
  const nOffer = await waitFor(
    nodeEvents,
    (e) => e.event === 'file-offer' && e.payload?.fileId === cppFileId,
    'Node saw C++ offer'
  );
  if (nOffer.payload.direction !== 'in' || nOffer.payload.name !== 'cpp-source.txt') {
    throw new Error(`bad C++ offer at Node: ${JSON.stringify(nOffer.payload)}`);
  }
  client.acceptFile(cppFileId);
  const savedNode = await waitFor(nodeEvents, (e) => e.event === 'file' && e.fileId === cppFileId && e.status === 'saved', 'Node saved C++ file');
  const savedNodePath = savedNode.savedPath;
  const nodeDisk = fs.readFileSync(savedNodePath);
  const nodeWm = extractWatermark(nodeDisk);
  if (!nodeDisk.subarray(0, cppSourceData.length).equals(cppSourceData)) throw new Error('Node saved payload prefix mismatch');
  if (!nodeWm || nodeWm.ip !== NODE_WM_IP || nodeWm.mac !== NODE_WM_MAC) {
    throw new Error(`Node watermark missing/wrong: ${JSON.stringify(nodeWm)}`);
  }
  await waitFor(cppEvents, (e) => e.event === 'file' && e.info.fileId === cppFileId && e.info.status === 'sent', 'C++ file sent');
  if (!fs.existsSync(cppSource)) throw new Error('C++ original source was deleted');
  const movedNodePath = path.join(nodeMoved, 'moved-on-node.txt');
  fs.renameSync(savedNodePath, movedNodePath);

  // --- key2 wipe: managed copies still in downloads dir are removed; moved files untouched ---
  cppSend({ cmd: 'key2', key: keys.key2 });
  await waitFor(cppEvents, (e) => e.event === 'history-wiped', 'C++ history wipe');
  await waitFor(nodeEvents, (e) => e.event === 'history-wipe' && e.payload.reason === 'admin-key2', 'Node history wipe');
  await sleep(250);
  if (fs.existsSync(keepPathCpp)) throw new Error('C++ managed copy was not removed after wipe');
  if (!fs.existsSync(movedTargetCpp)) throw new Error('C++ moved file was wrongly removed');
  if (!fs.existsSync(movedNodePath)) throw new Error('Node moved file was wrongly removed');
  if (client.history.length !== 0) throw new Error(`Node history not cleared after wipe: ${client.history.length}`);

  // --- clean up native process ---
  cppSend({ cmd: 'quit' });
  await waitFor(cppEvents, (e) => e.event === '__exit', 'C++ exit', 10000);

  // --- scenario B: native joins through a SOCKS5 proxy, claims admin and toggles ---
  socks = await startMockSocks5();
  const node2Events = [];
  const node2 = new V3Client({ hubUrl: relay.hubUrl });
  for (const ev of ['peer-ready', 'room-config', 'chat', 'error']) {
    node2.on(ev, (payload) => {
      node2Events.push({ event: ev, payload });
      notify();
    });
  }
  const room2 = `cppinterop-tor-${crypto.randomBytes(3).toString('hex')}`;
  const created2 = await node2.create({ room: room2, passphrase, nick: 'NodeAdmin2', joinKeyRequired: true });

  node2.setChatWatermark('session');
  await waitFor(node2Events, e => e.event === 'room-config' && e.payload.chatWatermark === 'session', 'session before join');
  const cpp2Events = [];
  const cpp2Stderr = [];
  child2 = spawn(
    cli,
    ['--hub', relay.hubUrl, '--room', room2, '--pass', passphrase, '--nick', 'CppTor', '--join-key', created2.joinKey, '--proxy', socks.url, '--downloads', cpp2Downloads],
    { env, stdio: ['pipe', 'pipe', 'pipe'] }
  );
  child2.stdout.setEncoding('utf8');
  let out2 = '';
  child2.stdout.on('data', (chunk) => {
    out2 += chunk;
    let idx;
    while ((idx = out2.indexOf('\n')) >= 0) {
      const line = out2.slice(0, idx).trim();
      out2 = out2.slice(idx + 1);
      if (!line) continue;
      try {
        cpp2Events.push(JSON.parse(line));
        notify();
      } catch {
        cpp2Stderr.push(`bad stdout line: ${line}`);
      }
    }
  });
  child2.stderr.setEncoding('utf8');
  child2.stderr.on('data', (d) => { cpp2Stderr.push(d); });
  child2.on('exit', (code) => {
    cpp2Events.push({ event: '__exit', code });
    notify();
  });
  const cpp2Send = (obj) => child2.stdin.write(`${JSON.stringify(obj)}\n`);

  const joined2 = await waitFor(cpp2Events, (e) => e.event === 'joined', 'C++ proxy join');
  if (joined2.onion !== true) throw new Error(`C++ via SOCKS5 should advertise onion: ${JSON.stringify(joined2)}`);
  if (!socks.seen.length) throw new Error('C++ did not connect through SOCKS5');
  await waitFor(node2Events, (e) => e.event === 'peer-ready' && e.payload.sid === joined2.sid, 'Node2 peer-ready');
  await sleep(300);
  if (joined2.chatWatermark !== 'session') throw new Error('Missing initial watermark in native join');
  cpp2Send({ cmd: 'set-chat-watermark', mode: 'off' });
  await waitFor(cpp2Events, e => e.event === 'error' && e.code === 'admin-required', 'non-admin rejected');
  node2.setOnionOnly(true);
  await waitFor(cpp2Events, (e) => e.event === 'room-config' && e.onionOnly === true, 'C++ onion config');
  let node2Blocked = '';
  try {
    node2.sendChat('node2-must-be-blocked');
  } catch (err) {
    node2Blocked = String(err?.message || err);
  }
  if (!node2Blocked.includes('洋葱')) throw new Error('Node2 was not blocked by onion-only');
  cpp2Send({ cmd: 'chat', text: 'cpp-over-socks5' });
  await waitFor(node2Events, (e) => e.event === 'chat' && e.payload.text === 'cpp-over-socks5' && !e.payload.mine, 'Node2 received proxied C++ chat');

  cpp2Send({ cmd: 'claim', key: created2.key1 });
  await waitFor(cpp2Events, (e) => e.event === 'admin-claim-result' && e.ok === true, 'C++ admin claim');
  await sleep(200);
  cpp2Send({ cmd: 'enable-join-key' });
  const joinKeyNow = await waitFor(cpp2Events, (e) => e.event === 'join-key-created', 'C++ admin enable join key');
  if (!joinKeyNow.key.startsWith('WLJ_')) throw new Error('C++ admin did not create a join key');
  await waitFor(cpp2Events, e => e.event === 'room-config' && e.isAdmin && e.chatWatermark === 'session', 'claim refresh without losing watermark');
  cpp2Send({ cmd: 'set-chat-watermark', mode: 'network' });
  await waitFor(node2Events, e => e.event === 'room-config' && e.payload.chatWatermark === 'network', 'claimed admin can change mode');
  await waitFor(cpp2Events, e => e.event === 'room-config' && e.chatWatermark === 'network', 'claimed admin echo');
  if (cpp2Events.filter(e => e.event === 'joined').length !== 1) throw new Error('Claim must not simulate a new join');
  cpp2Send({ cmd: 'leave' });
  await waitFor(cpp2Events, e => e.event === 'left' && e.chatWatermark === 'off' && !e.isAdmin, 'native watermark reset');
  cpp2Send({ cmd: 'quit' });
  await waitFor(cpp2Events, (e) => e.event === '__exit', 'C++ proxy exit', 10000);
  try { node2.close(); } catch { /* ignore */ }
  const socksConnections = socks.seen.length;
  await socks.close();
  socks = null;

  const summary = {
    ok: true,
    room,
    cppSidPrefix: cppSid.slice(0, 8),
    chats: ['hello-cpp-1', 'hello-node-1', 'hello-after-onion'],
    files: ['keep-on-cpp.txt', 'move-on-cpp.txt', 'cpp-source.txt'],
    cppWatermark: !!keepWm,
    nodeWatermark: !!nodeWm,
    chatWatermark: ['session', 'network', 'off'],
    onionBlocked: blocked,
    cppProxyScenario: { joinedOnion: true, socksConnections, adminClaimed: true, nodeBlocked: node2Blocked },
    afterWipe: {
      cppManagedDeleted: !fs.existsSync(keepPathCpp),
      cppMovedPreserved: fs.existsSync(movedTargetCpp),
      nodeMovedPreserved: fs.existsSync(movedNodePath),
    },
  };
  console.log(`PASS ${JSON.stringify(summary)}`);
} catch (err) {
  console.error(`FAIL ${err?.stack || err}`);
  console.error(`--- C++ stderr ---\n${stderrText}`);
  console.error(`--- C++ events tail ---\n${cppEvents.slice(-12).map(e => e.event).join(', ')}`);
  console.error(`--- Node events tail ---\n${nodeEvents.slice(-12).map(e => e.event).join(', ')}`);
  process.exitCode = 1;
} finally {
  try { client?.close(); } catch { /* ignore */ }
  try { if (child && !child.killed) child.kill(); } catch { /* ignore */ }
  try { if (child2 && !child2.killed) child2.kill(); } catch { /* ignore */ }
  try { await socks?.close(); } catch { /* ignore */ }
  try { await relay?.close(); } catch { /* ignore */ }
  await sleep(200);
}
