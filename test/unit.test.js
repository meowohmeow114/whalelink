// test/unit.test.js — 纯函数单元测试
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  PROTO,
  encodeFrame,
  deriveTopic,
  deriveRoomSecret,
  deriveRoomKeys,
  deriveChatKey,
  encryptChat,
  decryptChat,
  computeAuth,
  normalizeRoom,
  validateRoom,
  sanitizeNick,
  sanitizeFileName,
  uniqueFilePath,
  sha256File,
} from '../src/room.js';

test('deriveTopic: 32 字节且对房间/口令敏感、大小写归一', () => {
  const t1 = deriveTopic('Whale Room', 'secret');
  const t2 = deriveTopic('  whale room ', 'secret');
  const t3 = deriveTopic('whale room', '');
  const t4 = deriveTopic('whale room', 'other');
  assert.equal(t1.length, 32);
  assert.deepEqual(t1, t2);
  assert.notDeepEqual(t1, t3);
  assert.notDeepEqual(t1, t4);
  assert.notDeepEqual(deriveRoomSecret('a', 'b'), deriveTopic('a', 'b'));
});

test('validateRoom / sanitizeNick / sanitizeFileName', () => {
  assert.equal(validateRoom('中文 Room_1'), null);
  assert.ok(validateRoom(''));
  assert.ok(validateRoom('a'.repeat(49)));
  assert.ok(validateRoom('bad/name'));

  assert.equal(sanitizeNick('  \u0000alice  '), 'alice');
  assert.equal(sanitizeNick(''), '匿名');
  assert.equal(Array.from(sanitizeNick('x'.repeat(100))).length, 24);

  assert.equal(sanitizeFileName('C:\\Users\\a\\..\\evil.txt'), 'evil.txt');
  assert.equal(sanitizeFileName('../../x.txt'), 'x.txt');
  assert.equal(sanitizeFileName('a<b>c:d|e?f*.txt'), 'a_b_c_d_e_f_.txt');
  assert.equal(sanitizeFileName('CON.txt'), '_CON.txt');
  assert.equal(sanitizeFileName('...'), 'file');
  assert.equal(sanitizeFileName('trail. . '), 'trail');
});

test('uniqueFilePath 重名递增', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whalelink-unit-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), '1');
    assert.equal(uniqueFilePath(dir, 'a.txt'), path.join(dir, 'a (1).txt'));
    fs.writeFileSync(path.join(dir, 'a (1).txt'), '2');
    assert.equal(uniqueFilePath(dir, 'a.txt'), path.join(dir, 'a (2).txt'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('encodeFrame: 4 字节长度 + 1 字节 kind + body', () => {
  const frame = encodeFrame(0, Buffer.from('hi'));
  assert.equal(frame.readUInt32BE(0), 3);
  assert.equal(frame[4], 0);
  assert.equal(frame.subarray(5).toString(), 'hi');
});

test('computeAuth 与 NI 无关：对 peerId/nick 敏感', () => {
  const secret = deriveRoomSecret('r', 'p');
  const a = computeAuth(secret, 'peer1', 'nick');
  const b = computeAuth(secret, 'peer2', 'nick');
  const c = computeAuth(secret, 'peer1', 'other');
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
  assert.notEqual(a, c);
  assert.equal(PROTO, 'whalelink/2');
});

test('口令派生 v2：scrypt 主密钥 + 域分离 (topic/auth/chat) 稳定且互不相同', () => {
  const k1 = deriveRoomKeys('Whale Room', 'pw');
  const k2 = deriveRoomKeys('  whale room ', 'pw');
  assert.deepEqual(k1.topic, k2.topic);
  assert.deepEqual(k1.authKey, k2.authKey);
  assert.deepEqual(k1.chatKey, k2.chatKey);
  assert.equal(k1.topic.length, 32);
  assert.equal(k1.authKey.length, 32);
  assert.equal(k1.chatKey.length, 32);
  assert.notDeepEqual(k1.topic, k1.authKey);
  assert.notDeepEqual(k1.topic, k1.chatKey);
  assert.notDeepEqual(k1.authKey, k1.chatKey);
  assert.deepEqual(deriveChatKey('Whale Room', 'pw'), k1.chatKey);
  assert.notDeepEqual(deriveRoomKeys('Whale Room', 'pw2').chatKey, k1.chatKey);
});

test('聊天应用层 AEAD：AES-256-GCM 加解密，错密钥/篡改/AAD 变更均失败', () => {
  const key = crypto.randomBytes(32);
  const meta = { id: crypto.randomUUID(), from: 'a'.repeat(64), ts: Date.now() };
  const text = '绝密 hello 鲸鱼 🌊';
  const sealed = encryptChat(key, { ...meta, text });
  assert.equal(typeof sealed.nonce, 'string');
  assert.equal(typeof sealed.data, 'string');
  assert.equal(Buffer.from(sealed.nonce, 'base64').length, 12);
  // 密文中不出现明文
  assert.equal(Buffer.from(sealed.data, 'base64').includes(Buffer.from('绝密', 'utf8')), false);
  assert.equal(Buffer.from(sealed.data, 'base64').includes(Buffer.from('hello', 'utf8')), false);
  assert.equal(decryptChat(key, { ...meta, ...sealed }), text);

  // 同一明文两次加密 nonce 不同
  const sealed2 = encryptChat(key, { ...meta, text });
  assert.notEqual(sealed.nonce, sealed2.nonce);
  assert.notEqual(sealed.data, sealed2.data);

  // 错误密钥
  assert.throws(() => decryptChat(crypto.randomBytes(32), { ...meta, ...sealed }));
  // 篡改密文 / 认证标签
  const raw = Buffer.from(sealed.data, 'base64');
  raw[0] ^= 1;
  assert.throws(() => decryptChat(key, { ...meta, nonce: sealed.nonce, data: raw.toString('base64') }));
  const rawTag = Buffer.from(sealed.data, 'base64');
  rawTag[rawTag.length - 1] ^= 1;
  assert.throws(() => decryptChat(key, { ...meta, nonce: sealed.nonce, data: rawTag.toString('base64') }));
  // AAD 绑定 id/from/ts
  assert.throws(() => decryptChat(key, { ...meta, id: 'other-id', ...sealed }));
  assert.throws(() => decryptChat(key, { ...meta, from: 'b'.repeat(64), ...sealed }));
  assert.throws(() => decryptChat(key, { ...meta, ts: meta.ts + 1, ...sealed }));
});

test('sha256File 与 crypto 结果一致', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whalelink-unit-'));
  try {
    const p = path.join(dir, 'f.bin');
    const data = crypto.randomBytes(100000);
    fs.writeFileSync(p, data);
    const expected = crypto.createHash('sha256').update(data).digest('hex');
    assert.equal(await sha256File(p), expected);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
