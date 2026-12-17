// src/room.js — 一个房间的 P2P 节点：基于 Hyperswarm DHT 发现同伴，
// 连接为 Noise 端到端加密流；聊天与文件传输都走同一套帧协议。

import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Duplex } from 'node:stream';
import Hyperswarm from 'hyperswarm';
import WebSocket from 'ws';
import SecretStream from '@hyperswarm/secret-stream';

export const PROTO = 'whalelink/2';
export const CHUNK_SIZE = 256 * 1024;
export const MAX_FILE_SIZE = 512 * 1024 * 1024; // 512 MiB
const MAX_INBOUND_OFFERS_PER_PEER = 16;
const MAX_ACTIVE_INBOUND_FILES = 2;
const DEBUG_ROOM = !!process.env.WHALELINK_DEBUG_ROOM;
const dbgRoom = (...args) => { if (DEBUG_ROOM) console.log('[room]', ...args); };

const FRAME_JSON = 0;
const FRAME_FILE = 1;
const MAX_PAYLOAD = 1024 * 1024; // 1 MiB，单帧上限
const MAX_CHAT_LEN = 4000;
const HELLO_TIMEOUT_MS = 20000;
const TID_RE = /^[0-9a-f]{8}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

// 口令派生：scrypt（抗离线暴力破解），每个房间名对应固定 salt（可稳定发现，但无法跨房间复用彩虹表）
const KDF_SALT_PREFIX = 'whalelink/kdf-salt/v2\0';
const KDF_N = 32768;
const KDF_R = 8;
const KDF_P = 1;
const KDF_MAXMEM = 64 * 1024 * 1024;
const RELAY_PEER_RE = /^[0-9a-f]{64}$/;

// ---------- 编码 / 工具 ----------

export function encodeFrame(kind, body) {
  const payload = Buffer.allocUnsafe(1 + body.length);
  payload[0] = kind;
  body.copy(payload, 1);
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

export function normalizeRoom(room) {
  return String(room ?? '').trim().toLowerCase();
}

export function validateRoom(room) {
  const r = normalizeRoom(room);
  if (r.length < 1 || r.length > 48) return '房间名长度需在 1–48 个字符之间';
  if (!/^[\p{L}\p{N}_.\- ]+$/u.test(r)) return '房间名只能包含文字、数字、空格和 _ . -';
  return null;
}

// v2：一次 scrypt 得到主密钥，再用 HMAC 域分离出 topic / 握手认证密钥 / 聊天内容密钥
export function deriveRoomKeys(room, passphrase = '') {
  const normalized = normalizeRoom(room);
  const salt = crypto
    .createHash('sha256')
    .update(`${KDF_SALT_PREFIX}${normalized}`)
    .digest();
  const master = crypto.scryptSync(`${normalized}\0${String(passphrase ?? '')}`, salt, 32, {
    N: KDF_N,
    r: KDF_R,
    p: KDF_P,
    maxmem: KDF_MAXMEM,
  });
  const derive = (label) => crypto.createHmac('sha256', master).update(label).digest();
  return {
    master,
    topic: derive('whalelink/topic/v2'),
    authKey: derive('whalelink/auth/v2'),
    chatKey: derive('whalelink/chat/v2'),
  };
}

export function deriveTopic(room, passphrase = '') {
  return deriveRoomKeys(room, passphrase).topic;
}

export function deriveRoomSecret(room, passphrase = '') {
  return deriveRoomKeys(room, passphrase).authKey;
}

export function deriveChatKey(room, passphrase = '') {
  return deriveRoomKeys(room, passphrase).chatKey;
}

export function computeAuth(authKey, peerId, nick) {
  return crypto
    .createHmac('sha256', authKey)
    .update(`${PROTO}\0${peerId}\0${nick}`)
    .digest('hex');
}

function chatAad(id, from, ts) {
  return Buffer.from(`${PROTO}\0chat\0${id}\0${from}\0${ts}`, 'utf8');
}

// 聊天内容的应用层 AEAD：AES-256-GCM，AAD 绑定消息 id、发送者 peerId 与时间戳。
// 即使传输层（Noise 或中继）被攻破，聊天明文也不会出现。
export function encryptChat(chatKey, { id, from, ts, text } = {}) {
  if (!Buffer.isBuffer(chatKey) || chatKey.length !== 32) throw new Error('chatKey 必须是 32 字节');
  if (typeof id !== 'string' || typeof from !== 'string' || typeof ts !== 'number' || typeof text !== 'string') {
    throw new Error('聊天加密参数无效');
  }
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', chatKey, nonce);
  cipher.setAAD(chatAad(id, from, ts));
  const ct = Buffer.concat([cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { nonce: nonce.toString('base64'), data: ct.toString('base64') };
}

export function decryptChat(chatKey, { id, from, ts, nonce, data } = {}) {
  if (!Buffer.isBuffer(chatKey) || chatKey.length !== 32) throw new Error('chatKey 必须是 32 字节');
  if (typeof id !== 'string' || typeof from !== 'string' || typeof ts !== 'number') throw new Error('聊天密文头无效');
  if (typeof nonce !== 'string' || typeof data !== 'string') throw new Error('聊天密文格式无效');
  const nonceBuf = Buffer.from(nonce, 'base64');
  const ct = Buffer.from(data, 'base64');
  if (nonceBuf.length !== 12 || ct.length < 16) throw new Error('聊天密文格式无效');
  if (ct.length > MAX_PAYLOAD) throw new Error('聊天密文过大');
  const tag = ct.subarray(ct.length - 16);
  const body = ct.subarray(0, ct.length - 16);
  let pt;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', chatKey, nonceBuf);
    decipher.setAAD(chatAad(id, from, ts));
    decipher.setAuthTag(tag);
    pt = Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new Error('聊天消息解密失败（密钥不匹配或消息被篡改）');
  }
  return pt.toString('utf8');
}

export function sanitizeNick(nick) {
  const s = String(nick ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return Array.from(s).slice(0, 24).join('') || '匿名';
}

export function sanitizeFileName(name) {
  let base = String(name ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  // Windows 非法字符 + 控制字符
  base = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim();
  base = base.replace(/[. ]+$/g, ''); // Windows 不允许以点/空格结尾
  if (base === '' || base === '.' || base === '..') base = 'file';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(base)) base = '_' + base;
  if (base.length > 180) {
    const ext = path.extname(base).slice(0, 20);
    base = base.slice(0, 180 - ext.length) + ext;
  }
  return base;
}

export function uniqueFilePath(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = path.join(dir, name);
  let i = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${stem} (${i})${ext}`);
    i++;
  }
  return candidate;
}

function safeJson(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8');
}

// ---------- 单连接写队列（带背压） ----------

class FrameWriter {
  constructor(conn) {
    this.conn = conn;
    this.queue = [];
    this.needDrain = false;
    this.closed = false;
    this.onDrain = () => {
      this.needDrain = false;
      this._pump();
    };
    conn.on('drain', this.onDrain);
  }

  write(kind, body) {
    if (this.closed) return Promise.reject(new Error('连接已关闭'));
    return new Promise((resolve, reject) => {
      this.queue.push({ frame: encodeFrame(kind, body), resolve, reject });
      this._pump();
    });
  }

  _pump() {
    if (this.needDrain || this.closed) return;
    while (this.queue.length) {
      const item = this.queue.shift();
      let ok;
      try {
        ok = this.conn.write(item.frame);
      } catch (err) {
        item.reject(err);
        continue;
      }
      item.resolve();
      if (!ok) {
        this.needDrain = true;
        return;
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.conn.removeListener('drain', this.onDrain);
    const q = this.queue;
    this.queue = [];
    for (const item of q) item.reject(new Error('连接已关闭'));
  }
}

// ---------- RoomNode ----------

function normalizeRelays(relays) {
  const list = Array.isArray(relays) ? relays : relays ? [relays] : [];
  const out = [];
  for (const r of list) {
    let u;
    try {
      u = new URL(String(r));
    } catch {
      continue;
    }
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') continue;
    const s = u.toString();
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

export class RoomNode extends EventEmitter {
  constructor({ seed, nickname = '匿名', downloadsDir, bootstrap, maxPeers, relays } = {}) {
    super();
    if (!Buffer.isBuffer(seed) || seed.length !== 32) {
      throw new Error('seed 必须是 32 字节 Buffer');
    }
    if (!downloadsDir) throw new Error('downloadsDir 必填');
    this.seed = seed;
    this.nickname = sanitizeNick(nickname);
    this.downloadsDir = path.resolve(downloadsDir);
    this.bootstrap = bootstrap;
    this.maxPeers = maxPeers;
    this.relays = normalizeRelays(relays);

    this.swarm = null;
    this.topic = null;
    this.roomSecret = null;
    this.chatKey = null;
    this._joined = false;
    this._room = null;
    this._peerId = null;

    this.conns = new Set(); // 所有连接（含未认证）
    this.peers = new Map(); // peerId -> peer state（已认证）
    this.seenChats = new Map(); // 消息去重（gossip）
    this.relayClients = new Map(); // url -> relay 客户端状态
    this.relayStreams = new Map(); // peerId -> 经由中继建立的逻辑流
  }

  // 中继状态（给 UI / 诊断用）
  relayStates() {
    return [...this.relayClients.values()].map((c) => ({
      url: c.url,
      connected: !!c.ws && c.ws.readyState === WebSocket.OPEN,
    }));
  }

  _notifyRelays() {
    this.emit('relays', this.relayStates());
  }

  get peerId() {
    return this._peerId;
  }

  get joined() {
    return this._joined;
  }

  get roomName() {
    return this._room;
  }

  listPeers() {
    return [...this.peers.values()].map((p) => ({ peerId: p.peerId, nick: p.nick }));
  }

  setNickname(nick) {
    this.nickname = sanitizeNick(nick);
    return this.nickname;
  }

  // ---------- 生命周期 ----------

  async join({ room, passphrase = '' } = {}) {
    const err = validateRoom(room);
    if (err) throw new Error(err);
    if (String(passphrase ?? '').length > 128) throw new Error('房间口令最多 128 个字符');
    if (this.swarm) await this.leave();

    const normalized = normalizeRoom(room);
    const keys = deriveRoomKeys(normalized, passphrase);

    await fsp.mkdir(this.downloadsDir, { recursive: true });
    await fsp.mkdir(path.join(this.downloadsDir, '.incoming'), { recursive: true });

    const swarmOpts = { seed: this.seed };
    if (this.bootstrap) swarmOpts.bootstrap = this.bootstrap;
    if (this.maxPeers) swarmOpts.maxPeers = this.maxPeers;
    const swarm = new Hyperswarm(swarmOpts);

    this.swarm = swarm;
    this.topic = keys.topic;
    this.roomSecret = keys.authKey;
    this.chatKey = keys.chatKey;
    this._room = normalized;
    this._joined = true;
    this._peerId = swarm.keyPair.publicKey.toString('hex');

    swarm.on('connection', (conn, peerInfo) => this._onConnection(conn, peerInfo));
    swarm.on('error', (e) => this.emit('error', e));

    swarm.join(keys.topic, { server: true, client: true });
    // 不阻塞 UI：后台等待 flush，仅用于提示
    swarm
      .flush()
      .then(() => this.emit('flushed'))
      .catch(() => {});

    // 中继绕行通道（与 DHT 并行；UDP 被防火墙拦截时仍可通过 TCP/443 中继通信）
    for (const url of this.relays) this._startRelay(url);
    this._notifyRelays();

    this.emit('joined', { room: normalized, peerId: this._peerId });
    return { room: normalized, peerId: this._peerId };
  }

  async leave(reason = '离开房间') {
    const swarm = this.swarm;
    const topic = this.topic;
    if (!swarm) return;

    this.swarm = null;
    this.topic = null;
    this.roomSecret = null;
    this.chatKey = null;
    this._joined = false;
    this._room = null;

    this._stopRelays();
    for (const st of [...this.conns]) this._onConnClose(st, reason);
    this.peers.clear();
    this.seenChats.clear();

    try {
      await swarm.leave(topic);
    } catch {
      /* ignore */
    }
    try {
      await swarm.destroy();
    } catch {
      /* ignore */
    }
  }

  async destroy(reason = '节点关闭') {
    await this.leave(reason);
    this.removeAllListeners();
  }

  // ---------- 连接 ----------

  _onConnection(conn, peerInfo) {
    if (!this._joined) {
      conn.destroy();
      return;
    }
    const st = {
      conn,
      peerInfo,
      peerId: null,
      nick: null,
      authed: false,
      closed: false,
      writer: new FrameWriter(conn),
      buf: Buffer.alloc(0),
      outbound: new Map(),
      inbound: new Map(),
      timer: null,
    };
    this.conns.add(st);

    conn.on('error', () => {
      /* close 事件里统一清理 */
    });
    conn.on('data', (chunk) => this._onData(st, chunk));
    conn.on('close', () => this._onConnClose(st, '连接关闭'));
    conn.on('end', () => this._onConnClose(st, '连接关闭'));

    st.timer = setTimeout(() => {
      if (!st.authed) {
        this._closeConn(st);
      }
    }, HELLO_TIMEOUT_MS);
    if (typeof st.timer.unref === 'function') st.timer.unref();

    // 立刻发送 hello（未认证前只允许 hello）
    this._sendHello(st).catch(() => this._closeConn(st));
  }

  async _sendHello(st) {
    const auth = computeAuth(this.roomSecret, this._peerId, this.nickname);
    await st.writer.write(
      FRAME_JSON,
      safeJson({
        type: 'hello',
        proto: PROTO,
        peerId: this._peerId,
        nick: this.nickname,
        auth,
      })
    );
  }

  _closeConn(st) {
    try {
      st.conn.destroy();
    } catch {
      /* ignore */
    }
    this._onConnClose(st, '连接已关闭');
  }

  _onConnClose(st, reason) {
    if (st.closed) return;
    dbgRoom('close', st.peerId?.slice(0, 12), reason);
    st.closed = true;
    if (st.timer) clearTimeout(st.timer);
    st.writer.close();
    this.conns.delete(st);

    // 未完成的入站文件：清理临时文件
    for (const tr of st.inbound.values()) {
      this._abortInbound(st, tr, reason);
    }
    st.inbound.clear();

    // 未完成的出站传输：通知 UI 失败
    for (const tr of st.outbound.values()) {
      if (tr.status === 'offered' || tr.status === 'sending' || tr.status === 'waiting-done') {
        tr.cancelled = true;
        tr.status = 'error';
        this.emit('file-done', {
          offerId: tr.offerId,
          peerId: st.peerId,
          nick: st.nick,
          direction: 'out',
          ok: false,
          error: reason,
          name: tr.name,
          size: tr.size,
        });
      }
    }
    st.outbound.clear();

    if (st.authed && st.peerId) {
      const current = this.peers.get(st.peerId);
      if (current === st) {
        this.peers.delete(st.peerId);
        this.emit('peer-leave', { peerId: st.peerId, nick: st.nick });
      }
    }
  }

  // ---------- 帧解析 ----------

  _onData(st, chunk) {
    if (st.closed) return;
    st.buf = st.buf.length ? Buffer.concat([st.buf, chunk]) : chunk;
    while (st.buf.length >= 4) {
      const len = st.buf.readUInt32BE(0);
      if (len < 1 || len > MAX_PAYLOAD) {
        this._closeConn(st);
        return;
      }
      if (st.buf.length < 4 + len) break;
      const payload = st.buf.subarray(4, 4 + len);
      st.buf = st.buf.subarray(4 + len);
      try {
        this._onPayload(st, payload);
      } catch (e) {
        this.emit('error', e);
        this._closeConn(st);
        return;
      }
      if (st.closed) return;
    }
  }

  _onPayload(st, payload) {
    const kind = payload[0];
    if (kind === FRAME_JSON) {
      let msg;
      try {
        msg = JSON.parse(payload.subarray(1).toString('utf8'));
      } catch {
        this._closeConn(st);
        return;
      }
      if (!msg || typeof msg !== 'object') {
        this._closeConn(st);
        return;
      }
      this._onControl(st, msg);
    } else if (kind === FRAME_FILE) {
      if (!st.authed) {
        this._closeConn(st);
        return;
      }
      if (payload.length < 1 + 8) return;
      const offerId = payload.subarray(1, 9).toString('ascii');
      const data = payload.subarray(9);
      this._onFileChunk(st, offerId, data);
    } else {
      this._closeConn(st);
    }
  }

  // ---------- 控制消息 ----------

  _onControl(st, msg) {
    if (!st.authed) {
      if (msg.type !== 'hello') {
        this._closeConn(st);
        return;
      }
      this._onHello(st, msg);
      return;
    }
    switch (msg.type) {
      case 'chat':
        return this._onChat(st, msg);
      case 'file-offer':
        return this._onFileOffer(st, msg);
      case 'file-accept':
        return this._onFileAccept(st, msg);
      case 'file-reject':
        return this._onFileReject(st, msg);
      case 'file-end':
        return this._onFileEnd(st, msg);
      case 'file-done':
        return this._onFileDone(st, msg);
      case 'file-cancel':
        return this._onFileCancel(st, msg);
      default:
        return;
    }
  }

  _onHello(st, msg) {
    dbgRoom('hello', String(msg.peerId).slice(0, 12), 'nick', msg.nick);
    if (msg.proto !== PROTO) {
      this._closeConn(st);
      return;
    }
    if (typeof msg.peerId !== 'string' || !SHA256_RE.test(msg.peerId)) {
      this._closeConn(st);
      return;
    }
    // 声称的身份必须等于 Noise 连接对端公钥（DHT 直连与中继通道都适用）
    const realKey = st.conn?.remotePublicKey ?? st.peerInfo?.publicKey;
    const real = realKey ? Buffer.from(realKey).toString('hex') : null;
    if (!real || real !== msg.peerId) {
      dbgRoom('hello real mismatch real=', real?.slice(0, 12), 'claimed=', msg.peerId?.slice(0, 12));
      this._closeConn(st);
      return;
    }
    if (msg.peerId === this._peerId) {
      this._closeConn(st);
      return;
    }
    const nick = sanitizeNick(msg.nick);
    const expected = computeAuth(this.roomSecret, msg.peerId, nick);
    const given = Buffer.from(String(msg.auth ?? ''), 'hex');
    const expBuf = Buffer.from(expected, 'hex');
    if (given.length !== expBuf.length || !crypto.timingSafeEqual(given, expBuf)) {
      dbgRoom('hello auth mismatch len', given.length, expBuf.length, 'given=', given.toString('hex').slice(0, 16), 'expected=', expBuf.toString('hex').slice(0, 16), 'raw=', String(msg.auth ?? '').slice(0, 16));
      this._closeConn(st);
      return;
    }

    if (st.timer) clearTimeout(st.timer);
    st.authed = true;
    st.peerId = msg.peerId;
    st.nick = nick;

    // 同 peerId 的旧连接替换掉
    const old = this.peers.get(st.peerId);
    if (old && old !== st) {
      old.authed = false; // 防止旧连接 close 时误删新连接
      this._closeConn(old);
    }
    this.peers.set(st.peerId, st);
    this.emit('peer', { peerId: st.peerId, nick: st.nick });
  }

  _broadcastJson(obj, exceptPeerId = null) {
    const body = safeJson(obj);
    for (const p of this.peers.values()) {
      if (p.peerId === exceptPeerId || p.closed) continue;
      p.writer.write(FRAME_JSON, body).catch(() => {});
    }
  }

  _seenChat(id) {
    if (this.seenChats.has(id)) return true;
    this.seenChats.set(id, Date.now());
    if (this.seenChats.size > 2000) {
      const cutoff = Date.now() - 10 * 60 * 1000;
      for (const [k, t] of this.seenChats) {
        if (t < cutoff) this.seenChats.delete(k);
      }
      if (this.seenChats.size > 2000) {
        const first = this.seenChats.keys().next().value;
        this.seenChats.delete(first);
      }
    }
    return false;
  }

  sendChat(text) {
    const clean = String(text ?? '').replace(/\r\n/g, '\n').trim();
    if (!clean) throw new Error('消息不能为空');
    if (clean.length > MAX_CHAT_LEN) throw new Error(`消息最多 ${MAX_CHAT_LEN} 个字符`);
    if (!this._joined) throw new Error('尚未加入房间');

    const id = crypto.randomUUID();
    const ts = Date.now();
    // 应用层 AEAD：密文里不含明文，只有持有 room 口令派生出的 chatKey 的成员才能解开
    const sealed = encryptChat(this.chatKey, { id, from: this._peerId, ts, text: clean });
    const msg = {
      type: 'chat',
      id,
      from: this._peerId,
      nick: this.nickname,
      ts,
      nonce: sealed.nonce,
      data: sealed.data,
    };
    this._seenChat(msg.id);
    this._broadcastJson(msg);
    const out = { id, from: this._peerId, nick: this.nickname, text: clean, ts, self: true };
    this.emit('chat', out);
    return out;
  }

  _onChat(st, msg) {
    if (
      typeof msg.id !== 'string' ||
      msg.id.length < 1 ||
      msg.id.length > 80 ||
      typeof msg.ts !== 'number' ||
      !Number.isFinite(msg.ts) ||
      typeof msg.nonce !== 'string' ||
      typeof msg.data !== 'string'
    ) {
      return;
    }
    // from 在 gossip 转发中保持原始发送者；AAD 用它绑定消息来源
    const from = SHA256_RE.test(String(msg.from ?? '')) ? msg.from : st.peerId;
    if (this.seenChats.has(msg.id)) return;
    let text;
    try {
      text = decryptChat(this.chatKey, { id: msg.id, from, ts: msg.ts, nonce: msg.nonce, data: msg.data });
    } catch {
      return; // 密钥不符或被篡改，直接丢弃
    }
    text = text.replace(/\r\n/g, '\n').trim();
    if (!text || text.length > MAX_CHAT_LEN) return;
    this._seenChat(msg.id);
    const nick = sanitizeNick(msg.nick ?? st.nick);
    const out = { id: msg.id, from, nick, text, ts: msg.ts, self: false };
    this.emit('chat', out);
    // gossip：转发密文本身（不重新加密，保留原 AAD 绑定）
    this._broadcastJson(
      {
        type: 'chat',
        id: msg.id,
        from,
        nick,
        ts: msg.ts,
        nonce: msg.nonce,
        data: msg.data,
      },
      st.peerId
    );
  }

  // ---------- 文件：出站 ----------

  async offerFile({ path: filePath, name, size, mime = 'application/octet-stream', sha256, offerId } = {}) {
    if (!this._joined) throw new Error('尚未加入房间');
    if (!filePath) throw new Error('缺少文件路径');

    const peers = [...this.peers.values()].filter((p) => !p.closed);
    if (peers.length === 0) throw new Error('房间内暂无其他在线成员');

    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) throw new Error('只能发送普通文件');
    const finalSize = typeof size === 'number' ? size : stat.size;
    if (!Number.isSafeInteger(finalSize) || finalSize < 0 || finalSize > MAX_FILE_SIZE) {
      throw new Error('文件超过 512 MiB 上限');
    }
    if (finalSize !== stat.size) throw new Error('文件大小不一致，请重新选择文件');
    const finalSha = sha256 || (await sha256File(filePath));
    if (!SHA256_RE.test(String(finalSha ?? ''))) throw new Error('文件校验值无效');
    const finalName = String(name || path.basename(filePath)).slice(0, 255);

    let tid = offerId;
    if (!TID_RE.test(String(tid ?? ''))) tid = crypto.randomBytes(4).toString('hex');
    // 避免 8 位 hex 碰撞
    for (let tries = 0; tries < 5; tries++) {
      let clash = false;
      for (const p of peers) {
        if (p.outbound.has(tid)) {
          clash = true;
          break;
        }
      }
      if (!clash) break;
      tid = crypto.randomBytes(4).toString('hex');
    }

    const recipients = [];
    for (const p of peers) {
      const tr = {
        offerId: tid,
        name: finalName,
        size: finalSize,
        mime: String(mime || 'application/octet-stream').slice(0, 120),
        sha256: finalSha,
        path: filePath,
        status: 'offered',
        transferred: 0,
        cancelled: false,
        lastEmit: 0,
      };
      p.outbound.set(tid, tr);
      try {
        await p.writer.write(
          FRAME_JSON,
          safeJson({
            type: 'file-offer',
            offerId: tid,
            name: tr.name,
            size: finalSize,
            mime: tr.mime,
            sha256: finalSha,
          })
        );
        recipients.push({ peerId: p.peerId, nick: p.nick });
      } catch {
        p.outbound.delete(tid);
      }
    }
    if (recipients.length === 0) throw new Error('消息发送失败，同伴可能刚离线');

    this.emit('file-offered', {
      offerId: tid,
      name: finalName,
      size: finalSize,
      mime: String(mime || 'application/octet-stream').slice(0, 120),
      sha256: finalSha,
      recipients,
    });
    return { offerId: tid, recipients };
  }

  _onFileAccept(st, msg) {
    if (!TID_RE.test(String(msg.offerId ?? ''))) return;
    const tr = st.outbound.get(msg.offerId);
    if (!tr || tr.status !== 'offered') return;
    tr.status = 'sending';
    this.emit('file-accepted', {
      offerId: tr.offerId,
      peerId: st.peerId,
      nick: st.nick,
      direction: 'out',
      name: tr.name,
      size: tr.size,
    });
    this._sendFile(st, tr).catch(() => {});
  }

  _onFileReject(st, msg) {
    if (!TID_RE.test(String(msg.offerId ?? ''))) return;
    const tr = st.outbound.get(msg.offerId);
    if (!tr || tr.status !== 'offered') return;
    tr.status = 'rejected';
    st.outbound.delete(tr.offerId);
    this.emit('file-rejected', {
      offerId: tr.offerId,
      peerId: st.peerId,
      nick: st.nick,
      direction: 'out',
      name: tr.name,
      size: tr.size,
      reason: String(msg.reason ?? '对方拒绝').slice(0, 200),
    });
  }

  async _sendFile(st, tr) {
    let fh = null;
    try {
      fh = await fsp.open(tr.path, 'r');
      const offerIdBuf = Buffer.from(tr.offerId, 'ascii');
      const readBuf = Buffer.allocUnsafe(CHUNK_SIZE);

      while (true) {
        if (st.closed || tr.cancelled) throw new Error('传输已取消');
        const { bytesRead } = await fh.read(readBuf, 0, CHUNK_SIZE, null);
        if (bytesRead === 0) break;
        const body = Buffer.allocUnsafe(8 + bytesRead);
        offerIdBuf.copy(body, 0);
        readBuf.copy(body, 8, 0, bytesRead);
        await st.writer.write(FRAME_FILE, body);
        tr.transferred += bytesRead;
        this._emitProgress(st, tr, 'out');
      }
      if (st.closed || tr.cancelled) throw new Error('传输已取消');
      await st.writer.write(FRAME_JSON, safeJson({ type: 'file-end', offerId: tr.offerId }));
      tr.status = 'waiting-done';
    } catch (e) {
      if (tr.status !== 'error') {
        tr.status = 'error';
        try {
          await st.writer.write(
            FRAME_JSON,
            safeJson({ type: 'file-cancel', offerId: tr.offerId, reason: 'sender-error' })
          );
        } catch {
          /* ignore */
        }
        st.outbound.delete(tr.offerId);
        this.emit('file-done', {
          offerId: tr.offerId,
          peerId: st.peerId,
          nick: st.nick,
          direction: 'out',
          ok: false,
          error: e.message || '发送失败',
          name: tr.name,
          size: tr.size,
        });
      }
    } finally {
      if (fh) await fh.close().catch(() => {});
    }
  }

  _onFileDone(st, msg) {
    if (!TID_RE.test(String(msg.offerId ?? ''))) return;
    const tr = st.outbound.get(msg.offerId);
    if (!tr) return;
    st.outbound.delete(msg.offerId);
    const ok = msg.ok === true;
    tr.status = ok ? 'done' : 'error';
    this.emit('file-done', {
      offerId: tr.offerId,
      peerId: st.peerId,
      nick: st.nick,
      direction: 'out',
      ok,
      error: ok ? undefined : String(msg.error ?? '接收失败').slice(0, 200),
      name: tr.name,
      size: tr.size,
    });
  }

  _onFileCancel(st, msg) {
    if (!TID_RE.test(String(msg.offerId ?? ''))) return;
    const tr = st.inbound.get(msg.offerId);
    if (!tr) return;
    this._abortInbound(st, tr, '对方取消了发送');
    st.inbound.delete(msg.offerId);
  }

  // ---------- 文件：入站 ----------

  _onFileOffer(st, msg) {
    if (
      !TID_RE.test(String(msg.offerId ?? '')) ||
      typeof msg.name !== 'string' ||
      msg.name.length < 1 ||
      msg.name.length > 255 ||
      !Number.isSafeInteger(msg.size) ||
      msg.size < 0 ||
      msg.size > MAX_FILE_SIZE ||
      typeof msg.sha256 !== 'string' ||
      !SHA256_RE.test(msg.sha256)
    ) {
      return;
    }
    if (st.inbound.has(msg.offerId)) return;
    if (st.outbound.has(msg.offerId)) return;
    if (st.inbound.size >= MAX_INBOUND_OFFERS_PER_PEER) return;

    const tr = {
      offerId: msg.offerId,
      name: msg.name,
      size: msg.size,
      mime: String(msg.mime ?? 'application/octet-stream').slice(0, 120),
      sha256: msg.sha256,
      status: 'pending',
      tempPath: null,
      fd: null,
      hash: null,
      received: 0,
      lastEmit: 0,
    };
    st.inbound.set(msg.offerId, tr);
    this.emit('file-offer', {
      offerId: tr.offerId,
      from: st.peerId,
      nick: st.nick,
      name: tr.name,
      size: tr.size,
      mime: tr.mime,
      sha256: tr.sha256,
    });
  }

  _activeInboundCount() {
    let n = 0;
    for (const p of this.peers.values()) {
      for (const tr of p.inbound.values()) {
        if (tr.status === 'receiving') n++;
      }
    }
    return n;
  }

  respondFile(peerId, offerId, accept) {
    const st = this.peers.get(peerId);
    if (!st) throw new Error('对方已离线');
    const tr = st.inbound.get(offerId);
    if (!tr || tr.status !== 'pending') throw new Error('该文件请求已失效');
    if (accept && this._activeInboundCount() >= MAX_ACTIVE_INBOUND_FILES) {
      throw new Error('同时接收的文件过多，请稍后再试');
    }

    if (!accept) {
      tr.status = 'rejected';
      st.inbound.delete(offerId);
      st.writer
        .write(FRAME_JSON, safeJson({ type: 'file-reject', offerId, reason: '对方拒绝接收' }))
        .catch(() => {});
      this.emit('file-rejected', {
        offerId,
        peerId,
        nick: st.nick,
        direction: 'in',
        name: tr.name,
        size: tr.size,
        reason: '你拒绝了接收',
      });
      return;
    }

    try {
      const incomingDir = path.join(this.downloadsDir, '.incoming');
      fs.mkdirSync(incomingDir, { recursive: true });
      const tempPath = path.join(incomingDir, `${offerId}-${crypto.randomBytes(4).toString('hex')}.part`);
      tr.fd = fs.openSync(tempPath, 'w');
      tr.tempPath = tempPath;
      tr.hash = crypto.createHash('sha256');
      tr.status = 'receiving';
      st.writer
        .write(FRAME_JSON, safeJson({ type: 'file-accept', offerId }))
        .catch(() => {});
      this.emit('file-accepted', {
        offerId,
        peerId,
        nick: st.nick,
        direction: 'in',
        name: tr.name,
        size: tr.size,
      });
    } catch (e) {
      st.inbound.delete(offerId);
      st.writer
        .write(
          FRAME_JSON,
          safeJson({ type: 'file-reject', offerId, reason: '本地无法创建文件' })
        )
        .catch(() => {});
      this.emit('file-done', {
        offerId,
        peerId,
        nick: st.nick,
        direction: 'in',
        ok: false,
        error: e.message,
        name: tr.name,
        size: tr.size,
      });
    }
  }

  _onFileChunk(st, offerId, data) {
    const tr = st.inbound.get(offerId);
    if (!tr || tr.status !== 'receiving') return;
    if (tr.received + data.length > tr.size) {
      this._abortInbound(st, tr, '收到的数据超出声明大小');
      st.inbound.delete(offerId);
      this._sendDone(st, tr, false, '数据超出声明大小');
      return;
    }
    try {
      tr.hash.update(data);
      if (data.length > 0) fs.writeSync(tr.fd, data);
      tr.received += data.length;
    } catch (e) {
      this._abortInbound(st, tr, e.message);
      st.inbound.delete(offerId);
      this._sendDone(st, tr, false, e.message);
      return;
    }
    this._emitProgress(st, tr, 'in');
  }

  _onFileEnd(st, msg) {
    if (!TID_RE.test(String(msg.offerId ?? ''))) return;
    const tr = st.inbound.get(msg.offerId);
    if (!tr || tr.status !== 'receiving') return;

    const finish = (ok, error, savedPath) => {
      try {
        if (tr.fd !== null) fs.closeSync(tr.fd);
      } catch {
        /* ignore */
      }
      tr.fd = null;
      st.inbound.delete(tr.offerId);
      this._sendDone(st, tr, ok, error);
      this.emit('file-done', {
        offerId: tr.offerId,
        peerId: st.peerId,
        nick: st.nick,
        direction: 'in',
        ok,
        error,
        name: tr.name,
        size: tr.size,
        savedPath,
      });
    };

    if (tr.received !== tr.size) {
      this._unlink(tr.tempPath);
      finish(false, `文件不完整（收到 ${tr.received}/${tr.size} 字节）`);
      return;
    }
    const digest = tr.hash.digest('hex');
    if (digest !== tr.sha256) {
      this._unlink(tr.tempPath);
      finish(false, 'SHA-256 校验失败，文件已丢弃');
      return;
    }
    try {
      const safeName = sanitizeFileName(tr.name);
      const finalPath = uniqueFilePath(this.downloadsDir, safeName);
      if (tr.fd !== null) {
        fs.closeSync(tr.fd);
        tr.fd = null;
      }
      fs.renameSync(tr.tempPath, finalPath);
      finish(true, undefined, finalPath);
    } catch (e) {
      this._unlink(tr.tempPath);
      finish(false, `保存文件失败：${e.message}`);
    }
  }

  _sendDone(st, tr, ok, error) {
    st.writer
      .write(FRAME_JSON, safeJson({ type: 'file-done', offerId: tr.offerId, ok, error }))
      .catch(() => {});
  }

  _emitProgress(st, tr, direction) {
    const now = Date.now();
    if (tr.transferred < tr.size && now - (tr.lastEmit || 0) < 120) return;
    tr.lastEmit = now;
    this.emit('file-progress', {
      offerId: tr.offerId,
      peerId: st.peerId,
      nick: st.nick,
      direction,
      transferred: direction === 'in' ? tr.received : tr.transferred,
      size: tr.size,
      name: tr.name,
    });
  }

  _abortInbound(st, tr, reason) {
    if (tr.fd !== null && tr.fd !== undefined) {
      try {
        fs.closeSync(tr.fd);
      } catch {
        /* ignore */
      }
      tr.fd = null;
    }
    if (tr.tempPath) this._unlink(tr.tempPath);
    if (tr.status === 'receiving' || tr.status === 'pending') {
      tr.status = 'error';
      this.emit('file-done', {
        offerId: tr.offerId,
        peerId: st.peerId,
        nick: st.nick,
        direction: 'in',
        ok: false,
        error: reason,
        name: tr.name,
        size: tr.size,
      });
    }
  }

  _unlink(p) {
    if (!p) return;
    try {
      fs.unlinkSync(p);
    } catch {
      /* ignore */
    }
  }

  // ---------- 中继通道（防火墙绕行：TCP/WSS，Noise 端到端加密） ----------

  _startRelay(url) {
    const client = {
      url,
      ws: null,
      closed: false,
      reconnectTimer: null,
      retry: 0,
      streams: new Map(), // peerId -> entry
    };
    this.relayClients.set(url, client);
    this._connectRelay(client);
  }

  _connectRelay(client) {
    if (client.closed || !this._joined) return;
    let ws;
    try {
      ws = new WebSocket(client.url, { maxPayload: 8 * 1024 * 1024, handshakeTimeout: 10000 });
    } catch {
      this._scheduleRelayReconnect(client);
      return;
    }
    client.ws = ws;
    const topicHex = this.topic.toString('hex');
    const peerId = this._peerId;

    ws.on('open', () => {
      if (client.closed || client.ws !== ws) {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        return;
      }
      client.retry = 0;
      this._relaySendJson(ws, { type: 'hello', topic: topicHex, peerId });
      this._notifyRelays();
    });
    ws.on('message', (data, isBinary) => {
      if (client.closed || client.ws !== ws) return;
      if (isBinary) {
        this._onRelayBinary(client, Buffer.isBuffer(data) ? data : Buffer.from(data));
      } else {
        this._onRelayText(client, data.toString('utf8'));
      }
    });
    ws.on('error', () => {
      /* close 事件统一处理重连 */
    });
    ws.on('close', () => {
      if (client.ws !== ws) return;
      client.ws = null;
      for (const entry of client.streams.values()) {
        try {
          entry.raw.destroy();
        } catch {
          /* ignore */
        }
      }
      client.streams.clear();
      for (const [peerIdKey, entry] of [...this.relayStreams]) {
        if (entry.client === client) this.relayStreams.delete(peerIdKey);
      }
      this._notifyRelays();
      this._scheduleRelayReconnect(client);
    });
  }

  _scheduleRelayReconnect(client) {
    if (client.closed || client.reconnectTimer) return;
    const delay = Math.min(15000, 1000 * 2 ** Math.min(client.retry, 4));
    client.retry++;
    client.reconnectTimer = setTimeout(() => {
      client.reconnectTimer = null;
      this._connectRelay(client);
    }, delay);
    if (typeof client.reconnectTimer.unref === 'function') client.reconnectTimer.unref();
  }

  _stopRelays() {
    for (const client of this.relayClients.values()) {
      client.closed = true;
      if (client.reconnectTimer) clearTimeout(client.reconnectTimer);
      for (const entry of client.streams.values()) {
        try {
          entry.raw.destroy();
        } catch {
          /* ignore */
        }
      }
      client.streams.clear();
      if (client.ws) {
        try {
          client.ws.terminate();
        } catch {
          /* ignore */
        }
      }
    }
    this.relayClients.clear();
    this.relayStreams.clear();
  }

  _relaySendJson(ws, obj) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  _onRelayText(client, text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'peers' && Array.isArray(msg.peers)) {
      for (const p of msg.peers) this._maybeRelayDial(client, String(p));
    } else if (msg.type === 'peer-joined' && typeof msg.peerId === 'string') {
      this._maybeRelayDial(client, msg.peerId);
    } else if (msg.type === 'peer-left' && typeof msg.peerId === 'string') {
      const entry = client.streams.get(msg.peerId);
      if (entry) {
        client.streams.delete(msg.peerId);
        if (this.relayStreams.get(msg.peerId) === entry) this.relayStreams.delete(msg.peerId);
        try {
          entry.raw.destroy();
        } catch {
          /* ignore */
        }
      }
    } else if (msg.type === 'dial-ok' && typeof msg.peerId === 'string') {
      this._createRelayStream(client, msg.peerId, true);
    } else if (msg.type === 'incoming' && typeof msg.peerId === 'string') {
      this._createRelayStream(client, msg.peerId, false);
    }
  }

  _maybeRelayDial(client, peerId) {
    if (!RELAY_PEER_RE.test(peerId) || peerId === this._peerId) return;
    // 仅字典序较小的一方发起配对，避免双方同时 dial
    if (this._peerId >= peerId) return;
    if (this.peers.has(peerId) || this.relayStreams.has(peerId) || client.streams.has(peerId)) return;
    this._relaySendJson(client.ws, { type: 'dial', target: peerId });
  }

  _onRelayBinary(client, buf) {
    if (buf.length < 64) return;
    const fromId = buf.subarray(0, 64).toString('ascii');
    if (!RELAY_PEER_RE.test(fromId)) return;
    const entry = client.streams.get(fromId);
    if (!entry) return;
    const payload = buf.subarray(64);
    if (payload.length) {
      try {
        entry.raw.push(payload);
      } catch {
        /* ignore */
      }
    }
  }

  _createRelayStream(client, peerId, isInitiator) {
    if (!RELAY_PEER_RE.test(peerId) || peerId === this._peerId) return;
    if (client.streams.has(peerId) || this.relayStreams.has(peerId) || this.peers.has(peerId)) return;
    // 再次确认方向：只有 peerId 较小的一方可以作为 Noise 发起方
    if ((this._peerId < peerId) !== isInitiator) return;

    const targetBuf = Buffer.from(peerId, 'ascii');
    const raw = new Duplex({
      read() {},
      write: (chunk, _enc, cb) => {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const ws = client.ws;
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          cb(new Error('中继连接已断开'));
          return;
        }
        try {
          ws.send(Buffer.concat([targetBuf, data]), { binary: true }, (err) => cb(err || undefined));
        } catch (e) {
          cb(e);
        }
      },
    });

    const entry = { raw, client, peerId };
    client.streams.set(peerId, entry);
    this.relayStreams.set(peerId, entry);
    const cleanup = () => {
      if (client.streams.get(peerId) === entry) client.streams.delete(peerId);
      if (this.relayStreams.get(peerId) === entry) this.relayStreams.delete(peerId);
    };
    raw.on('close', cleanup);
    raw.on('error', () => {});

    const keyPair = this.swarm?.keyPair;
    if (!keyPair) {
      raw.destroy();
      return;
    }
    let secret;
    try {
      secret = new SecretStream(isInitiator, raw, { keyPair });
    } catch {
      raw.destroy();
      return;
    }
    raw.on('error', (e) => {
      try {
        secret.destroy(e);
      } catch {
        /* ignore */
      }
    });
    // peerInfo.publicKey 来自中继的路由声明，但真正的身份由 Noise 握手得到的
    // conn.remotePublicKey 在 hello 阶段强制校验。
    this._onConnection(secret, { publicKey: Buffer.from(peerId, 'hex') });
  }
}

export async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}
