// Node <-> C++ v3 cryptography interoperability test.
// Usage: node scripts/v3-crypto-interop.mjs
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deriveV3RoomKeys,
  createProfileKeys,
  toPublicProfile,
  verifyProfileAuth,
  createInitiatorSession,
  acceptInitiatorSession,
} from '../src/v3/crypto.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const exe = path.resolve(__dirname, '..', 'native', 'build', 'v3-interop-build', 'release', 'v3_interop_cli.exe');

function must(cond, message) {
  if (!cond) throw new Error(message);
}

class CppPeer {
  constructor() {
    const env = { ...process.env };
    const qtBin = 'D:/Qt/5.15.2/mingw81_64/bin';
    const mingw = 'D:/Qt/Tools/mingw810_64/bin';
    env.PATH = `${mingw};${qtBin};${env.PATH || ''}`;
    this.child = spawn(exe, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.stderr = '';
    this.child.stderr.on('data', (d) => { this.stderr += d.toString(); });
    this.rl = readline.createInterface({ input: this.child.stdout });
    this.waiters = [];
    this.rl.on('line', (line) => {
      const w = this.waiters.shift();
      if (!w) return;
      try { w.resolve(JSON.parse(line)); } catch (e) { w.reject(e); }
    });
    this.child.on('exit', (code) => {
      while (this.waiters.length) this.waiters.shift().reject(new Error(`C++ exited ${code}: ${this.stderr}`));
    });
  }
  request(obj) {
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.child.stdin.write(JSON.stringify(obj) + '\n');
    });
  }
  async ok(obj) {
    const res = await this.request(obj);
    if (!res.ok) throw new Error(`C++ error: ${res.error}`);
    return res;
  }
  close() { try { this.child.stdin.end(); } catch {} }
}

const room = 'Interop Room 中文';
const passphrase = 'correct-horse-battery-staple-2026';
const epoch = 1;
const { authKey, roomTag } = deriveV3RoomKeys(room, passphrase);

const cpp = new CppPeer();
try {
  // --- C++ profile + room key agreement ---
  const cppSid = 'a1'.repeat(16);
  const nodeSid = 'b2'.repeat(16);
  const cppProfile = await cpp.ok({
    cmd: 'profile', room, passphrase, sid: cppSid, nick: '鲸-C++',
  });
  must(cppProfile.roomTag === roomTag, 'roomTag mismatch between Node and C++');
  must(Buffer.from(cppProfile.authKey, 'hex').equals(authKey), 'authKey mismatch between Node and C++');
  must(verifyProfileAuth(authKey, cppProfile.profile), 'Node rejected C++ profile auth');

  const nodeKeys = createProfileKeys();
  const nodeProfile = toPublicProfile({ sid: nodeSid, nick: '鲸-Node', keys: nodeKeys, authKey });
  const vp = await cpp.ok({ cmd: 'verify-profile', profile: nodeProfile, authKey: Buffer.from(authKey).toString('hex') });
  must(vp.valid === true, 'C++ rejected Node profile auth');
  const badProfile = { ...nodeProfile, nick: '被篡改' };
  const vpBad = await cpp.ok({ cmd: 'verify-profile', profile: badProfile, authKey: Buffer.from(authKey).toString('hex') });
  must(vpBad.valid === false, 'C++ accepted a tampered profile');

  // --- C++ initiator -> Node responder ---
  const initRes = await cpp.ok({ cmd: 'initiate', peer: nodeProfile, epoch });
  const nodeResp = acceptInitiatorSession({
    localKeys: nodeKeys, localSid: nodeSid, peerProfile: cppProfile.profile, epoch, authKey,
    initPacket: initRes.initPacket,
  });

  const id1 = '11'.repeat(16);
  const enc1 = await cpp.ok({
    cmd: 'encrypt', peer: nodeSid, from: cppSid, to: nodeSid, epoch, kind: 'chat', id: id1,
    plaintext: '来自 C++ 的第一条消息 🐋',
  });
  const dec1 = nodeResp.ratchet.decrypt(enc1.envelope, { from: cppSid, to: nodeSid, epoch, kind: 'chat', id: id1 });
  must(dec1.toString('utf8') === '来自 C++ 的第一条消息 🐋', 'Node failed to decrypt C++ initiator message');

  const id2 = '22'.repeat(16);
  const enc2 = await cpp.ok({
    cmd: 'encrypt', peer: nodeSid, from: cppSid, to: nodeSid, epoch, kind: 'chat', id: id2,
    plaintext: '第二条（应支持跳过/乱序密钥）',
  });
  const replyId = '33'.repeat(16);
  const reply = nodeResp.ratchet.encrypt(Buffer.from('来自 Node 的回复'), {
    from: nodeSid, to: cppSid, epoch, kind: 'chat', id: replyId,
  });
  const decReply = await cpp.ok({
    cmd: 'decrypt', peer: nodeSid, from: nodeSid, to: cppSid, epoch, kind: 'chat', id: replyId,
    envelope: reply,
  });
  must(decReply.plaintext === '来自 Node 的回复', 'C++ failed to decrypt Node reply');
  // Node decrypts second C++ message after the ratchet has advanced with its own reply.
  const dec2 = nodeResp.ratchet.decrypt(enc2.envelope, { from: cppSid, to: nodeSid, epoch, kind: 'chat', id: id2 });
  must(dec2.toString('utf8') === '第二条（应支持跳过/乱序密钥）', 'Node failed to decrypt skipped C++ message');

  // AAD binding: wrong kind must fail on C++.
  const id3 = '44'.repeat(16);
  const enc3 = await cpp.ok({
    cmd: 'encrypt', peer: nodeSid, from: cppSid, to: nodeSid, epoch, kind: 'chat', id: id3, plaintext: 'aad-test',
  });
  const badDec = await cpp.request({
    cmd: 'decrypt', peer: nodeSid, from: cppSid, to: nodeSid, epoch, kind: 'history', id: id3,
    envelope: enc3.envelope,
  });
  must(badDec.ok === false, 'C++ accepted a message with wrong AAD kind');

  // --- Node initiator -> C++ responder ---
  const cpp2Sid = 'c3'.repeat(16);
  const node2Sid = 'd4'.repeat(16);
  const cpp2 = new CppPeer();
  try {
    const cpp2ProfileRes = await cpp2.ok({ cmd: 'profile', room, passphrase, sid: cpp2Sid, nick: '鲸-C++-B' });
    const node2Keys = createProfileKeys();
    const node2Profile = toPublicProfile({ sid: node2Sid, nick: '鲸-Node-B', keys: node2Keys, authKey });
    const nodeInit = createInitiatorSession({
      localKeys: node2Keys, localSid: node2Sid, peerProfile: cpp2ProfileRes.profile, epoch, authKey,
    });
    await cpp2.ok({ cmd: 'accept', peer: node2Profile, epoch, initPacket: nodeInit.initPacket });
    const n2id = '55'.repeat(16);
    const nodeMsg = nodeInit.ratchet.encrypt(Buffer.from('Node 发起握手后的消息'), {
      from: node2Sid, to: cpp2Sid, epoch, kind: 'chat', id: n2id,
    });
    const cppDec = await cpp2.ok({
      cmd: 'decrypt', peer: node2Sid, from: node2Sid, to: cpp2Sid, epoch, kind: 'chat', id: n2id,
      envelope: nodeMsg,
    });
    must(cppDec.plaintext === 'Node 发起握手后的消息', 'C++ responder failed to decrypt Node initiator message');
    const c2id = '66'.repeat(16);
    const cppMsg = await cpp2.ok({
      cmd: 'encrypt', peer: node2Sid, from: cpp2Sid, to: node2Sid, epoch, kind: 'chat', id: c2id,
      plaintext: 'C++ 应答方回复',
    });
    const nodeDec = nodeInit.ratchet.decrypt(cppMsg.envelope, { from: cpp2Sid, to: node2Sid, epoch, kind: 'chat', id: c2id });
    must(nodeDec.toString('utf8') === 'C++ 应答方回复', 'Node failed to decrypt C++ responder message');
  } finally {
    cpp2.close();
  }

  // --- file chunk key agreement ---
  const fileKey = Buffer.alloc(32, 7);
  const fileId = 'ab'.repeat(16);
  const from = cppSid;
  const to = nodeSid;
  const index = 7;
  const nodeChunkKey = Buffer.from(await import('node:crypto').then((c) => c.hkdfSync(
    'sha256', fileKey, Buffer.from(fileId, 'hex'),
    Buffer.from(`whalelink/3/file-chunk\0${from}\0${to}\0${index}`, 'utf8'), 32
  )));
  const cppChunkKey = await cpp.ok({
    cmd: 'filekey', fileKey: fileKey.toString('base64'), fileId, from, to, index,
  });
  must(cppChunkKey.key === nodeChunkKey.toString('hex'), 'file chunk key mismatch');

  console.log('RESULT: PASS v3 crypto interop (hybrid handshake both directions, double ratchet, AAD binding, file chunk key)');
} finally {
  cpp.close();
}
