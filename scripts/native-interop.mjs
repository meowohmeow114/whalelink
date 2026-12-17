// Native (C++/Qt) <-> Node RoomNode interoperability test over a local relay.
// Usage: node scripts/native-interop.mjs [path-to-whale-interop.exe]
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRelayServer } from '../src/relay.js';
import { RoomNode } from '../src/room.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const exe = path.resolve(process.argv[2] || path.join(root, 'native/build/interop/release/whale-interop.exe'));
const tmp = await fsp.mkdtemp(path.join(root, 'data', 'interop-'));
const jsDownloads = path.join(tmp, 'js-downloads');
const nativeDownloads = path.join(tmp, 'native-downloads');
const nativeFile = path.join(tmp, 'from-native.bin');
const jsFile = path.join(tmp, 'from-js.bin');
const nativeBytes = crypto.randomBytes(300 * 1024);
const jsBytes = crypto.randomBytes(200 * 1024);
await fsp.writeFile(nativeFile, nativeBytes);
await fsp.writeFile(jsFile, jsBytes);

const relay = await createRelayServer({ port: 0, host: '127.0.0.1' });
const room = 'native interop ' + crypto.randomBytes(3).toString('hex');
const passphrase = 'interop-pass';
const node = new RoomNode({
  seed: crypto.randomBytes(32),
  nickname: 'node-js',
  downloadsDir: jsDownloads,
  bootstrap: [{ host: '127.0.0.1', port: 1 }],
  relays: [relay.url],
});

const events = [];
let peerId = null;
let jsChatDone = false;
let jsFileSent = false;
let nativeChatDone = false;
let nativeFileDone = false;
let jsFileDone = false;
let failed = null;
let exited = false;

function log(...a) { console.log('[js]', ...a); }
function fail(msg) {
  if (failed) return;
  failed = new Error(msg);
  console.error('[FAIL]', msg);
  finish(1);
}
function maybeDone() {
  if (failed) return finish(1);
  if (nativeChatDone && jsChatDone && nativeFileDone && jsFileDone) finish(0);
}
function finish(code) {
  if (exited) return;
  exited = true;
  setTimeout(async () => {
    try { await node.leave(); } catch {}
    try { await relay.close(); } catch {}
    process.exitCode = code;
    console.log('RESULT:', code === 0 ? 'PASS' : 'FAIL', 'events=' + events.length);
    setTimeout(() => process.exit(code), 200);
  }, 150);
}

node.on('relays', () => {});
node.on('chat', (msg) => {
  log('chat', JSON.stringify(msg));
  if (msg.from !== node.peerId && msg.text === 'hello from native 中文') nativeChatDone = true;
  maybeDone();
});
node.on('file-offer', (offer) => {
  log('file-offer', JSON.stringify({ id: offer.offerId, from: offer.from, name: offer.name, size: offer.size }));
  node.respondFile(offer.peerId || offer.from, offer.offerId, true);
});
node.on('file-done', (info) => {
  log('file-done', JSON.stringify(info));
  if (info.direction === 'in' && info.ok) {
    (async () => {
      try {
        const got = await fsp.readFile(info.savedPath);
        if (!got.equals(nativeBytes)) fail('native file content mismatch');
        else nativeFileDone = true;
      } catch (e) { fail('read native file: ' + e.message); }
      maybeDone();
    })();
  } else if (info.direction === 'out' && info.ok) {
    jsFileDone = true;
    maybeDone();
  } else if (info.ok === false) fail('file failed: ' + JSON.stringify(info));
});
node.on('peer', (peer) => {
  peerId = peer.peerId;
  log('peer', JSON.stringify(peer));
  if (!jsChatDone) {
    try { log('js sent chat', JSON.stringify(node.sendChat('hello from js 中文'))); }
    catch (e) { fail('js chat: ' + e.message); }
    jsChatDone = true;
  }
  if (!jsFileSent) {
    node.offerFile({ path: jsFile, name: 'from-js.bin', mime: 'application/octet-stream' }).then((r) => log('js offer', JSON.stringify(r))).catch((e) => fail('js file: ' + e.message));
    jsFileSent = true;
  }
});
node.on('error', (e) => { log('node error', e.message); });

const nativeArgs = [
  '--relay', relay.url,
  '--room', room,
  '--pass', passphrase,
  '--nick', 'native-qt',
  '--seed', crypto.randomBytes(32).toString('hex'),
  '--downloads', nativeDownloads,
  '--accept',
  '--auto-chat', 'hello from native 中文',
  '--auto-file', nativeFile,
  '--timeout', '20',
];
log('relay', relay.url, 'exe', exe);
const pathSep = path.delimiter;
const childEnv = { ...process.env, PATH: `${path.join('D:', 'Qt', '5.15.2', 'mingw81_64', 'bin')}${pathSep}${path.join('D:', 'Qt', 'Tools', 'mingw810_64', 'bin')}${pathSep}${process.env.PATH || ''}` };
const child = spawn(exe, nativeArgs, { cwd: root, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
let buf = '';
child.stdout.on('data', (d) => {
  buf += d.toString('utf8');
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    events.push(line);
    log('native:', line);
    try {
      const ev = JSON.parse(line);
      if (ev.event === 'error') fail('native error: ' + ev.message);
      if (ev.event === 'chat' && ev.text === 'hello from js 中文') jsChatDone = true;
      if (ev.event === 'fileDone' && ev.incoming && ev.ok) {
        try {
          const got = fs.readFileSync(ev.savedPath);
          if (!got.equals(jsBytes)) fail('js file content mismatch'); else jsFileDone = true;
        } catch (e) { fail('read js file: ' + e.message); }
      }
      if (ev.event === 'fileDone' && ev.ok === false) fail('native file failed: ' + JSON.stringify(ev));
      if (ev.event === 'timeout') fail('native timeout');
    } catch {}
  }
});
child.stderr.on('data', (d) => console.error('[native stderr]', d.toString('utf8')));
child.on('exit', (code) => {
  log('native exited', code);
  if (code !== 0) fail('native exited with code ' + code);
  setTimeout(() => { if (!exited) maybeDone(); }, 300);
});

try {
  await node.join({ room, passphrase });
  log('joined', node.peerId);
  setTimeout(() => fail('timeout waiting for interop'), 25000);
} catch (e) { fail('join: ' + e.stack); finish(1); }
