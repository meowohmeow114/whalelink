// src/v3/crypto.js — WhaleLink v3 消息层密码学
//
// 设计目标（对应需求中的 Ilyazh-Web3E2E 摘要）：
//   1. 混合密钥协商：X25519（静态会话 DH + 一次性临时 DH）+ ML-KEM-768（后量子 KEM）
//   2. 每对成员独立 Double Ratchet：前向保密 + 后妥协安全
//   3. 消息对称加密：AES-256-GCM，头部（发送方、接收方、epoch、ratchet 公钥、计数）全部作为 AAD
//
// 注意：这里的 X25519 与 ML-KEM 密钥都是每次进入房间时生成的会话密钥，不是设备/用户长期身份。

import crypto from 'node:crypto';

export const V3_PROTO = 'whalelink/3';
export const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
export const MAX_SKIPPED_KEYS = 1000;

// ---------- 基础工具 ----------

export function normalizeRoomName(room) {
  return String(room ?? '').trim().toLowerCase();
}

export function validateRoomName(room) {
  const s = normalizeRoomName(room);
  if (!s) return '请输入房间名';
  if ([...s].length > 48) return '房间名最多 48 个字符';
  if (!/^[\p{L}\p{N} _.-]+$/u.test(s)) return '房间名只能包含字母、数字、空格、下划线、点和连字符';
  return null;
}

export function sanitizeNick(nick) {
  let s = String(nick ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  if ([...s].length > 24) s = [...s].slice(0, 24).join('');
  return s || '匿名';
}

export function generateAnonymousNick() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(4);
  let suffix = '';
  for (const b of bytes) suffix += alphabet[b % alphabet.length];
  return `鲸-${suffix}`;
}

export function randomId(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function hkdfSha256(ikm, salt, info, length = 32) {
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length));
}

// ---------- 房间密钥推导 ----------

export function deriveV3RoomKeys(room, passphrase = '') {
  const normalized = normalizeRoomName(room);
  const salt = crypto.createHash('sha256').update(`whalelink/kdf-salt/v3\0${normalized}`).digest();
  const master = crypto.scryptSync(`${normalized}\0${passphrase}`, salt, 32, {
    N: 32768,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
  return {
    master,
    roomTag: hmacSha256(master, Buffer.from('whalelink/v3/tag')).toString('hex'),
    authKey: hmacSha256(master, Buffer.from('whalelink/v3/auth')),
  };
}

// ---------- 管理员密钥 / 加入密钥 ----------

export function generateAdminKey(prefix = 'WLA1') {
  return `${prefix}_${crypto.randomBytes(32).toString('base64url')}`;
}

export function generateJoinKey() {
  return `WLJ_${crypto.randomBytes(24).toString('base64url')}`;
}

export function hashSecret(secret, saltHex) {
  const salt = Buffer.from(saltHex, 'hex');
  const input = Buffer.concat([
    salt,
    Buffer.from('\0whalelink/v3/secret\0', 'utf8'),
    Buffer.from(String(secret ?? ''), 'utf8'),
  ]);
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function secretMatches(secret, saltHex, expectedHex) {
  if (typeof secret !== 'string' || typeof expectedHex !== 'string') return false;
  const expected = Buffer.from(expectedHex, 'hex');
  if (expected.length !== 32) return false;
  const actual = Buffer.from(hashSecret(secret, saltHex), 'hex');
  return crypto.timingSafeEqual(actual, expected);
}

// ---------- X25519 / ML-KEM-768 ----------

export function generateX25519KeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return { publicKey, privateKey, publicRaw: Buffer.from(der.subarray(-32)) };
}

export function importX25519Public(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'hex');
  if (buf.length !== 32) throw new Error('无效的 X25519 公钥');
  return crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, buf]),
    format: 'der',
    type: 'spki',
  });
}

export function generateMlKemKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ml-kem-768');
  return {
    publicKey,
    privateKey,
    publicDer: Buffer.from(publicKey.export({ format: 'der', type: 'spki' })),
  };
}

export function importMlKemPublic(derBase64) {
  const der = Buffer.from(String(derBase64), 'base64');
  if (der.length < 100 || der.length > 8192) throw new Error('无效的 ML-KEM 公钥');
  return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
}

export function createProfileKeys() {
  return {
    x25519: generateX25519KeyPair(),
    mlkem: generateMlKemKeyPair(),
  };
}

// ---------- 成员资料认证（房间口令派生的 authKey，Hub 无法伪造） ----------

export function profileAuthInput(profile) {
  return Buffer.from(
    JSON.stringify([
      'whalelink/3',
      'profile',
      String(profile.sid),
      String(profile.nick),
      String(profile.x25519),
      String(profile.mlkem),
    ]),
    'utf8'
  );
}

export function computeProfileAuth(authKey, profile) {
  return hmacSha256(authKey, profileAuthInput(profile)).toString('hex');
}

export function verifyProfileAuth(authKey, profile) {
  if (!profile || typeof profile !== 'object') return false;
  if (typeof profile.sid !== 'string' || !/^[0-9a-f]{32}$/.test(profile.sid)) return false;
  if (typeof profile.nick !== 'string' || profile.nick.length === 0 || profile.nick.length > 96) return false;
  if (typeof profile.x25519 !== 'string' || !/^[0-9a-f]{64}$/.test(profile.x25519)) return false;
  if (typeof profile.mlkem !== 'string' || profile.mlkem.length > 8192) return false;
  if (typeof profile.auth !== 'string' || !/^[0-9a-f]{64}$/.test(profile.auth)) return false;
  const expected = Buffer.from(computeProfileAuth(authKey, profile), 'hex');
  const actual = Buffer.from(profile.auth, 'hex');
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

export function toPublicProfile({ sid, nick, keys, authKey }) {
  const body = {
    sid,
    nick,
    x25519: keys.x25519.publicRaw.toString('hex'),
    mlkem: keys.mlkem.publicDer.toString('base64'),
  };
  return { ...body, auth: computeProfileAuth(authKey, body) };
}

export function profileToPublicKeys(profile) {
  return {
    x25519PublicKey: importX25519Public(profile.x25519),
    mlkemPublicKey: importMlKemPublic(profile.mlkem),
  };
}

// ---------- 初始混合握手认证 ----------

export function computeInitAuth(authKey, { from, to, epoch, epH, mlkemCiphertext, ratchetPublicKey }) {
  return hmacSha256(
    authKey,
    Buffer.from(
      JSON.stringify([
        'whalelink/3',
        'init',
        String(from),
        String(to),
        String(epoch),
        String(epH),
        String(mlkemCiphertext),
        String(ratchetPublicKey),
      ]),
      'utf8'
    )
  ).toString('hex');
}

export function verifyInitAuth(authKey, packet) {
  if (!packet || typeof packet !== 'object') return false;
  if (!/^[0-9a-f]{64}$/.test(String(packet.epH)) || typeof packet.mlkemCiphertext !== 'string') return false;
  if (!/^[0-9a-f]{64}$/.test(String(packet.ratchetPublicKey))) return false;
  const expected = Buffer.from(
    computeInitAuth(authKey, {
      from: packet.from,
      to: packet.to,
      epoch: packet.epoch,
      epH: packet.epH,
      mlkemCiphertext: packet.mlkemCiphertext,
      ratchetPublicKey: packet.ratchetPublicKey,
    }),
    'hex'
  );
  if (typeof packet.mac !== 'string' || !/^[0-9a-f]{64}$/.test(packet.mac)) return false;
  const actual = Buffer.from(packet.mac, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// ---------- 混合握手 + Double Ratchet 初始状态 ----------

function hybridInfo(initiatorSid, responderSid, epoch) {
  return Buffer.from(
    `whalelink/3\0hybrid\0${initiatorSid}\0${responderSid}\0${String(epoch)}`,
    'utf8'
  );
}

function deriveHybridSecret(ikm, initiatorSid, responderSid, epoch) {
  return hkdfSha256(
    ikm,
    Buffer.from('whalelink/3/hybrid-salt', 'utf8'),
    hybridInfo(initiatorSid, responderSid, epoch),
    32
  );
}

/**
 * 发起方调用：生成一次性 X25519、封装 ML-KEM-768、派生共享密钥并创建 Double Ratchet 发起方状态。
 * @param {object} p
 * @param {object} p.localKeys createProfileKeys() 的私钥集合
 * @param {string} p.localSid 发起方会话 ID
 * @param {object} p.peerProfile 对端公开资料 {sid,x25519,mlkem,...}
 * @param {string} p.epoch
 * @param {Buffer} p.authKey
 */
export function createInitiatorSession({ localKeys, localSid, peerProfile, epoch, authKey }) {
  const peer = profileToPublicKeys(peerProfile);
  const ephemeral = generateX25519KeyPair();
  const ssStatic = crypto.diffieHellman({
    privateKey: localKeys.x25519.privateKey,
    publicKey: peer.x25519PublicKey,
  });
  const ssEphemeral = crypto.diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: peer.x25519PublicKey,
  });
  const { ciphertext, sharedKey } = crypto.encapsulate(peer.mlkemPublicKey);
  const sharedSecret = deriveHybridSecret(
    Buffer.concat([ssStatic, ssEphemeral, sharedKey]),
    localSid,
    peerProfile.sid,
    epoch
  );
  const ratchet = DoubleRatchet.initiator({
    sharedSecret,
    peerRatchetPublicKey: peer.x25519PublicKey,
  });
  const initPacket = {
    type: 'init',
    from: localSid,
    to: peerProfile.sid,
    epoch,
    epH: ephemeral.publicRaw.toString('hex'),
    mlkemCiphertext: ciphertext.toString('base64'),
    ratchetPublicKey: ratchet.DHs.publicRaw.toString('hex'),
  };
  initPacket.mac = computeInitAuth(authKey, initPacket);
  return { initPacket, sharedSecret, ratchet };
}

/**
 * 接收方调用：解封装 init 包并创建 Double Ratchet 应答方状态。
 */
export function acceptInitiatorSession({ localKeys, localSid, peerProfile, epoch, authKey, initPacket }) {
  if (!initPacket || initPacket.type !== 'init') throw new Error('无效的握手包');
  if (initPacket.to !== localSid) throw new Error('握手包接收方不匹配');
  if (initPacket.from !== peerProfile.sid) throw new Error('握手包发送方不匹配');
  if (String(initPacket.epoch) !== String(epoch)) throw new Error('握手包 epoch 不匹配');
  if (!verifyInitAuth(authKey, initPacket)) throw new Error('握手包认证失败');
  const peer = profileToPublicKeys(peerProfile);
  const ephemeralPublicKey = importX25519Public(initPacket.epH);
  const ssStatic = crypto.diffieHellman({
    privateKey: localKeys.x25519.privateKey,
    publicKey: peer.x25519PublicKey,
  });
  const ssEphemeral = crypto.diffieHellman({
    privateKey: localKeys.x25519.privateKey,
    publicKey: ephemeralPublicKey,
  });
  const ssPq = crypto.decapsulate(
    localKeys.mlkem.privateKey,
    Buffer.from(initPacket.mlkemCiphertext, 'base64')
  );
  const sharedSecret = deriveHybridSecret(
    Buffer.concat([ssStatic, ssEphemeral, ssPq]),
    peerProfile.sid,
    localSid,
    epoch
  );
  const ratchet = DoubleRatchet.responderWithInit({
    sharedSecret,
    localRatchetKeyPair: localKeys.x25519,
    peerRatchetPublicKey: initPacket.ratchetPublicKey,
  });
  return { sharedSecret, ratchet };
}

// ---------- AEAD ----------

export function buildMessageAad({ from, to, epoch, kind, id, header }) {
  return Buffer.from(
    JSON.stringify([
      'whalelink/3',
      'msg',
      String(from),
      String(to),
      String(epoch),
      String(kind),
      String(id),
      String(header.dh),
      Number(header.pn),
      Number(header.n),
    ]),
    'utf8'
  );
}

function aeadEncrypt(key, nonce, plaintext, aad) {
  if (key.length !== 32) throw new Error('AEAD 密钥长度错误');
  if (nonce.length !== 12) throw new Error('AEAD nonce 长度错误');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([ciphertext, tag]);
}

function aeadDecrypt(key, nonce, data, aad) {
  if (key.length !== 32) throw new Error('AEAD 密钥长度错误');
  if (nonce.length !== 12) throw new Error('AEAD nonce 长度错误');
  if (data.length < 16) throw new Error('密文过短');
  const ciphertext = data.subarray(0, data.length - 16);
  const tag = data.subarray(data.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

// ---------- Double Ratchet ----------

function kdfRk(rk, dhOut) {
  const out = hkdfSha256(rk, dhOut, Buffer.from('whalelink/3/ratchet', 'utf8'), 64);
  return { rk: out.subarray(0, 32), ck: out.subarray(32, 64) };
}

function kdfCk(ck) {
  const messageKey = hmacSha256(ck, Buffer.from([0x01]));
  const nextChainKey = hmacSha256(ck, Buffer.from([0x02]));
  return { messageKey, nextChainKey };
}

function x25519PublicFromKeyObject(keyObject) {
  const der = keyObject.export({ format: 'der', type: 'spki' });
  return Buffer.from(der.subarray(-32));
}

function dh(privateKey, publicKey) {
  return crypto.diffieHellman({ privateKey, publicKey });
}

/**
 * Signal 风格 Double Ratchet。
 * 初始共享密钥由 X25519+ML-KEM-768 混合握手得到；之后每条消息使用独立消息密钥。
 */
export class DoubleRatchet {
  constructor() {
    this.DHs = null; // 本端当前 ratchet 密钥对
    this.DHr = null; // 对端当前 ratchet 公钥 KeyObject
    this.RK = null;
    this.CKs = null;
    this.CKr = null;
    this.Ns = 0;
    this.Nr = 0;
    this.PN = 0;
    this.skipped = new Map(); // `${dhHex}:${n}` -> messageKey
  }

  static initiator({ sharedSecret, peerRatchetPublicKey }) {
    const ratchet = new DoubleRatchet();
    ratchet.DHs = generateX25519KeyPair();
    ratchet.DHr = peerRatchetPublicKey;
    const { rk, ck } = kdfRk(sharedSecret, dh(ratchet.DHs.privateKey, peerRatchetPublicKey));
    ratchet.RK = rk;
    ratchet.CKs = ck;
    ratchet.CKr = null;
    ratchet.Ns = 0;
    ratchet.Nr = 0;
    ratchet.PN = 0;
    return ratchet;
  }

  static responder({ sharedSecret, localRatchetKeyPair }) {
    const ratchet = new DoubleRatchet();
    ratchet.DHs = localRatchetKeyPair;
    ratchet.DHr = null;
    ratchet.RK = Buffer.from(sharedSecret);
    ratchet.CKs = null;
    ratchet.CKr = null;
    ratchet.Ns = 0;
    ratchet.Nr = 0;
    ratchet.PN = 0;
    return ratchet;
  }

  /**
   * 应答方在收到发起方的 init（内含发起方初始 ratchet 公钥）后立即做一次 DH 轮换，
   * 这样双方握手完成即可互相发送，不必等对方先发一条聊天消息。
   */
  static responderWithInit({ sharedSecret, localRatchetKeyPair, peerRatchetPublicKey }) {
    const ratchet = DoubleRatchet.responder({ sharedSecret, localRatchetKeyPair });
    if (!/^[0-9a-f]{64}$/.test(String(peerRatchetPublicKey))) {
      throw new Error('无效的初始 ratchet 公钥');
    }
    ratchet._dhratchet(ratchet, { dh: String(peerRatchetPublicKey), pn: 0, n: 0 });
    return ratchet;
  }

  _clone() {
    const copy = new DoubleRatchet();
    copy.DHs = this.DHs;
    copy.DHr = this.DHr;
    copy.RK = this.RK;
    copy.CKs = this.CKs;
    copy.CKr = this.CKr;
    copy.Ns = this.Ns;
    copy.Nr = this.Nr;
    copy.PN = this.PN;
    copy.skipped = new Map(this.skipped);
    return copy;
  }

  _apply(other) {
    this.DHs = other.DHs;
    this.DHr = other.DHr;
    this.RK = other.RK;
    this.CKs = other.CKs;
    this.CKr = other.CKr;
    this.Ns = other.Ns;
    this.Nr = other.Nr;
    this.PN = other.PN;
    this.skipped = other.skipped;
  }

  _skipMessageKeys(state, until) {
    if (state.CKr == null) {
      if (until > 0) throw new Error('缺少接收链，无法跳过消息密钥');
      return;
    }
    if (until - state.Nr > MAX_SKIPPED_KEYS) throw new Error('跳过的消息密钥过多');
    while (state.Nr < until) {
      const { messageKey, nextChainKey } = kdfCk(state.CKr);
      const key = `${x25519PublicFromKeyObject(state.DHr).toString('hex')}:${state.Nr}`;
      if (state.skipped.size >= MAX_SKIPPED_KEYS) throw new Error('跳过消息密钥缓存已满');
      state.skipped.set(key, messageKey);
      state.CKr = nextChainKey;
      state.Nr += 1;
    }
  }

  _dhratchet(state, header) {
    const remotePublic = importX25519Public(header.dh);
    state.PN = state.Ns;
    state.Ns = 0;
    state.Nr = 0;
    state.DHr = remotePublic;
    let step = kdfRk(state.RK, dh(state.DHs.privateKey, remotePublic));
    state.RK = step.rk;
    state.CKr = step.ck;
    state.DHs = generateX25519KeyPair();
    step = kdfRk(state.RK, dh(state.DHs.privateKey, remotePublic));
    state.RK = step.rk;
    state.CKs = step.ck;
  }

  encrypt(plaintext, { from, to, epoch, kind, id }) {
    if (this.CKs == null) throw new Error('发送链尚未建立');
    const { messageKey, nextChainKey } = kdfCk(this.CKs);
    this.CKs = nextChainKey;
    const header = {
      dh: this.DHs.publicRaw.toString('hex'),
      pn: this.PN,
      n: this.Ns,
    };
    this.Ns += 1;
    const aad = buildMessageAad({ from, to, epoch, kind, id, header });
    const nonce = crypto.randomBytes(12);
    const data = aeadEncrypt(messageKey, nonce, plaintext, aad);
    return {
      header,
      nonce: nonce.toString('base64'),
      data: data.toString('base64'),
    };
  }

  decrypt(envelope, { from, to, epoch, kind, id }) {
    const working = this._clone();
    const plaintext = this._decryptOn(working, envelope, { from, to, epoch, kind, id });
    this._apply(working);
    return plaintext;
  }

  _decryptOn(state, envelope, { from, to, epoch, kind, id }) {
    const header = envelope && envelope.header;
    if (!header || typeof header !== 'object') throw new Error('无效的消息头');
    if (!/^[0-9a-f]{64}$/.test(String(header.dh))) throw new Error('无效的 ratchet 公钥');
    const pn = Number(header.pn);
    const n = Number(header.n);
    if (!Number.isSafeInteger(pn) || pn < 0 || !Number.isSafeInteger(n) || n < 0) {
      throw new Error('无效的消息计数');
    }
    const cleanHeader = { dh: String(header.dh), pn, n };
    const nonce = Buffer.from(String(envelope.nonce ?? ''), 'base64');
    const data = Buffer.from(String(envelope.data ?? ''), 'base64');
    const aad = buildMessageAad({ from, to, epoch, kind, id, header: cleanHeader });

    const skippedKey = `${cleanHeader.dh}:${cleanHeader.n}`;
    if (state.skipped.has(skippedKey)) {
      const messageKey = state.skipped.get(skippedKey);
      const plaintext = aeadDecrypt(messageKey, nonce, data, aad);
      state.skipped.delete(skippedKey);
      return plaintext;
    }

    if (!state.DHr || cleanHeader.dh !== x25519PublicFromKeyObject(state.DHr).toString('hex')) {
      this._skipMessageKeys(state, cleanHeader.pn);
      this._dhratchet(state, cleanHeader);
    }

    if (cleanHeader.n < state.Nr) throw new Error('重复或过期的消息');
    this._skipMessageKeys(state, cleanHeader.n);
    if (state.CKr == null) throw new Error('接收链尚未建立');
    const { messageKey, nextChainKey } = kdfCk(state.CKr);
    state.CKr = nextChainKey;
    state.Nr += 1;
    return aeadDecrypt(messageKey, nonce, data, aad);
  }
}
