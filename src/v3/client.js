// src/v3/client.js — WhaleLink v3 本地客户端（Node 进程内）
//
// 协议要点：
//   - 每次入房都生成一次性的 session sid 与临时 X25519/ML-KEM-768 密钥，不持久化任何用户标识。
//   - 每对成员用 X25519+ML-KEM-768 混合握手和独立 Double Ratchet；聊天/历史用 AES-256-GCM 加密。
//   - 房间 Hub 只转发密文、管理密钥哈希、投票计数、epoch、IP 封禁列表，不存储聊天内容。

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { createSocksAgent } from './socks.js';
import { applyWatermark } from './watermark.js';
import {
  MAX_FILE_SIZE,
  FILE_CHUNK_SIZE,
  sanitizeFileName,
  uniqueDestination,
  isPathInside,
  deleteManagedFile,
  fileMatchesDescriptor,
} from './files.js';
import {
  normalizeRoomName,
  validateRoomName,
  sanitizeNick,
  generateAnonymousNick,
  randomId,
  deriveV3RoomKeys,
  secretMatches,
  generateAdminKey,
  generateJoinKey,
  hashSecret,
  createProfileKeys,
  toPublicProfile,
  verifyProfileAuth,
  createInitiatorSession,
  acceptInitiatorSession,
} from './crypto.js';

const SID_RE = /^[0-9a-f]{32}$/;
const ID_RE = /^[0-9a-f]{32}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_CHAT_LEN = 4000;
const MAX_HISTORY_ITEMS = 500;
const MAX_PENDING_MESSAGES = 200;
const MAX_SEEN_IDS = 5000;
const MAX_HISTORY_BATCH_ITEMS = 40;
const MAX_HISTORY_BATCH_BYTES = 128 * 1024;
const JOIN_TIMEOUT_MS = 15_000;
const FILE_KINDS = new Set([
  'file-offer',
  'file-accept',
  'file-reject',
  'file-cancel',
  'file-manifest',
  'file-chunk',
  'file-ack',
]);
const KINDS = new Set(['chat', 'history', ...FILE_KINDS]);
const MAX_FILE_NAME_LEN = 180;
const MAX_MIME_LEN = 120;
const FILE_OFFER_TTL_MS = 60 * 60 * 1000;
const FILE_WINDOW = 16;
const FILE_TICK_MS = 40; // 25 条/秒，远低于 Hub 的单连接 400 条/10 秒限制
const FILE_ACK_EVERY = 8;
const ACTIVE_FILE_STATUSES = new Set(['offering', 'offered', 'accepted', 'sending', 'receiving']);
const TERMINAL_FILE_STATUSES = new Set(['sent', 'saved', 'rejected', 'cancelled', 'failed']);

function sanitizeMime(raw) {
  return String(raw || 'application/octet-stream')
    .replace(/[\r\n\u0000-\u001f\u007f]/g, '')
    .slice(0, MAX_MIME_LEN) || 'application/octet-stream';
}

function fileChunkAad(fileId, from, to, index, chunkCount, sha256) {
  return Buffer.from(
    JSON.stringify(['whalelink/3', 'file-chunk', fileId, from, to, index, chunkCount, sha256]),
    'utf8'
  );
}

function normalizeHubUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) throw new Error('请填写房间 Hub 地址');
  if (s.startsWith('http://')) s = `ws://${s.slice(7)}`;
  else if (s.startsWith('https://')) s = `wss://${s.slice(8)}`;
  if (!/^wss?:\/\//.test(s)) throw new Error('Hub 地址必须是 ws:// 或 wss://');
  const url = new URL(s);
  if (url.pathname === '/' || url.pathname === '') url.pathname = '/room';
  return url.toString().replace(/\/$/, '');
}

export class V3Client extends EventEmitter {
  constructor({
    hubUrl,
    downloadsDir = '',
    stagingDir = '',
    proxyUrl = process.env.WHALELINK_SOCKS5_PROXY || '',
    onion = null,
    debug = process.env.WHALELINK_DEBUG_V3 === '1',
  } = {}) {
    super();
    // 避免未监听 error 时 Node 直接抛出；固定调用方仍应监听 'error'
    this.on('error', () => {});
    this.debug = debug;
    this.hubUrl = hubUrl ? normalizeHubUrl(hubUrl) : '';
    this.proxyUrl = proxyUrl || '';
    // 是否通过 Tor/SOCKS5（或 .onion 地址）连接。管理员开启 onionOnly 后只有此类成员能发送。
    this.onion = onion === null ? this._detectOnion() : Boolean(onion);
    this.socksAgent = null;
    this.downloadsDir = downloadsDir ? path.resolve(downloadsDir) : '';
    this.stagingDir = stagingDir ? path.resolve(stagingDir) : '';
    // fileId -> 传输状态（只保存在本机内存中，不持久化）
    this.transfers = new Map();
    // 已完成且仍由本机托管的下载文件：fileId -> { fileId, name, path, size, mime, sha256 }
    this.managedDownloads = new Map();
    this.ws = null;
    this.wsOpen = false;
    this.joined = false;
    this.intentionalLeave = false;
    this.roomName = '';
    this.room = null;
    this.self = null;
    this.sid = '';
    this.nick = '';
    this.profileKeys = null;
    this.profile = null;
    this.rootKeys = null;
    this.epoch = 1;
    this.isAdmin = false;
    this.members = new Map();
    this.sessions = new Map();
    this.pendingMessages = new Map();
    this.seenIds = new Map();
    this.history = [];
    this._joinWaiter = null;
    this._closedResolve = null;
  }

  _debug(...args) {
    if (this.debug) console.error('[v3-client]', ...args);
  }

  _detectOnion() {
    if (this.proxyUrl) return true;
    try {
      return new URL(this.hubUrl).hostname.toLowerCase().endsWith('.onion');
    } catch {
      return false;
    }
  }

  _requireOnionForSend() {
    if (this.room?.onionOnly && !this.onion) {
      throw new Error('管理员已开启仅限洋葱网络聊天，请通过 Tor/SOCKS5 连接后再发送');
    }
  }

  _emitError(code, message) {
    const err = new Error(message || '操作失败');
    err.code = code || 'error';
    this.emit('error', err);
  }

  _send(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('与房间 Hub 的连接已断开');
    this.ws.send(JSON.stringify(obj));
  }

  _openSocket() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const wsOptions = { perMessageDeflate: false, handshakeTimeout: 10_000 };
      if (this.proxyUrl) {
        this.socksAgent = createSocksAgent(this.proxyUrl, { secure: this.hubUrl.startsWith('wss://') });
        wsOptions.agent = this.socksAgent;
      }
      const ws = new WebSocket(this.hubUrl, wsOptions);
      this.ws = ws;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        reject(new Error('连接房间 Hub 超时'));
      }, JOIN_TIMEOUT_MS);
      ws.on('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.wsOpen = true;
        resolve();
      });
      ws.on('message', (data) => this._onMessage(data));
      ws.on('close', () => this._onClose());
      ws.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`无法连接房间 Hub：${err.message}`));
        }
      });
    });
  }

  _prepareSession({ room, passphrase, nick }) {
    const roomErr = validateRoomName(room);
    if (roomErr) throw new Error(roomErr);
    const pass = String(passphrase ?? '');
    if (pass.length > 128) throw new Error('房间口令最多 128 个字符');
    this._cleanupFileState(false);
    this.roomName = normalizeRoomName(room);
    this.nick = sanitizeNick(nick || generateAnonymousNick());
    this.rootKeys = deriveV3RoomKeys(this.roomName, pass);
    this.profileKeys = createProfileKeys();
    this.sid = randomId(16);
    this.profile = toPublicProfile({
      sid: this.sid,
      nick: this.nick,
      keys: this.profileKeys,
      authKey: this.rootKeys.authKey,
    });
    this.epoch = 1;
    this.isAdmin = false;
    this.members.clear();
    this.sessions.clear();
    this.pendingMessages.clear();
    this.seenIds.clear();
    this.history = [];
    this.self = { sid: this.sid, isAdmin: false, onion: this.onion };
  }

  _waitForJoined(timeoutMs = JOIN_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (this._joinWaiter) {
        reject(new Error('已有正在进行的加入请求'));
        return;
      }
      const timer = setTimeout(() => {
        if (!this._joinWaiter) return;
        this._joinWaiter = null;
        reject(new Error('等待加入房间超时'));
      }, timeoutMs);
      this._joinWaiter = {
        resolve: (value) => {
          clearTimeout(timer);
          this._joinWaiter = null;
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          this._joinWaiter = null;
          reject(err);
        },
      };
    });
  }

  /**
   * 创建房间。第一用户自动成为管理员；key1/key2/joinKey 只在这次调用返回，Hub 只拿到哈希。
   * 调用方必须立即把密钥展示给用户且不持久化。
   */
  async create({ room, passphrase, nick, joinKeyRequired = false }) {
    this._prepareSession({ room, passphrase, nick });
    const adminSalt1 = randomId(16);
    const adminSalt2 = randomId(16);
    const adminKey1 = generateAdminKey('WLA1');
    const adminKey2 = generateAdminKey('WLA2');
    let joinKey = null;
    let joinKeyPayload = null;
    if (joinKeyRequired) {
      joinKey = generateJoinKey();
      const salt = randomId(16);
      joinKeyPayload = { required: true, salt, hash: hashSecret(joinKey, salt) };
    }
    await this._openSocket();
    const waiter = this._waitForJoined();
    this._send({
      op: 'create',
      tag: this.rootKeys.roomTag,
      profile: this.profile,
      adminSalt1,
      adminKey1Hash: hashSecret(adminKey1, adminSalt1),
      adminSalt2,
      adminKey2Hash: hashSecret(adminKey2, adminSalt2),
      joinKey: joinKeyPayload,
      onion: this.onion,
    });
    await waiter;
    return { key1: adminKey1, key2: adminKey2, joinKey };
  }

  /**
   * 加入已有房间。joinKey 仅在房间开启加入密钥时需要。
   */
  async join({ room, passphrase, nick, joinKey = '' }) {
    this._prepareSession({ room, passphrase, nick });
    await this._openSocket();
    const waiter = this._waitForJoined();
    this._send({
      op: 'join',
      tag: this.rootKeys.roomTag,
      profile: this.profile,
      joinKey: joinKey ? String(joinKey) : undefined,
      onion: this.onion,
    });
    await waiter;
    return this.publicState();
  }

  publicState() {
    return {
      mode: 'v3',
      joined: this.joined,
      room: this.room ? { ...this.room } : null,
      roomName: this.roomName,
      hubUrl: this.hubUrl,
      onion: this.onion,
      self: this.self,
      members: [...this.members.values()].map((m) => ({
        sid: m.sid,
        nick: m.nick,
        isAdmin: !!m.isAdmin,
        onion: !!m.onion,
      })),
      epoch: this.epoch,
    };
  }

  _handleJoined(msg) {
    if (!msg.self || msg.self.sid !== this.sid) {
      this._emitError('sid-mismatch', '房间 Hub 返回的会话 ID 不匹配');
      return;
    }
    this.joined = true;
    this.room = { ...msg.room };
    this.epoch = Number(msg.room.epoch) || 1;
    this.isAdmin = !!msg.self.isAdmin;
    this.self = { sid: this.sid, isAdmin: this.isAdmin, onion: this.onion };
    this.members.clear();
    for (const p of msg.members || []) {
      if (p.sid === this.sid) continue;
      this._addMember(p, p.isAdmin);
    }
    this.emit('joined', this.publicState());
    this._initiateAll();
    if (this._joinWaiter) this._joinWaiter.resolve(this.publicState());
  }

  _addMember(profile, isAdmin = false) {
    if (!profile || profile.sid === this.sid) return false;
    if (!SID_RE.test(String(profile.sid))) return false;
    if (!verifyProfileAuth(this.rootKeys.authKey, profile)) {
      this._emitError('profile-auth-failed', '成员资料认证失败，已忽略该成员');
      return false;
    }
    if (this.members.has(profile.sid)) {
      const existing = this.members.get(profile.sid);
      existing.isAdmin = !!isAdmin;
      existing.onion = !!profile.onion;
      return false;
    }
    this.members.set(profile.sid, {
      sid: profile.sid,
      nick: profile.nick,
      x25519: profile.x25519,
      mlkem: profile.mlkem,
      auth: profile.auth,
      isAdmin: !!isAdmin,
      onion: !!profile.onion,
    });
    return true;
  }

  _initiateAll() {
    for (const peer of this.members.values()) this._maybeInitiate(peer);
  }

  _maybeInitiate(peer) {
    if (!peer || peer.sid === this.sid) return;
    if (this.sessions.has(peer.sid)) return;
    // 仅字典序较小的一方发起，避免双发起。
    if (!(this.sid < peer.sid)) return;
    if (this.room?.onionOnly && !this.onion) return;
    try {
      const { initPacket, ratchet } = createInitiatorSession({
        localKeys: this.profileKeys,
        localSid: this.sid,
        peerProfile: peer,
        epoch: this.epoch,
        authKey: this.rootKeys.authKey,
      });
      this.sessions.set(peer.sid, { peer, ratchet, pending: [] });
      this._send({ op: 'e2e', to: peer.sid, payload: initPacket });
      this.emit('peer-ready', { sid: peer.sid, nick: peer.nick });
    } catch (err) {
      this._emitError('handshake-failed', `握手失败：${err.message}`);
    }
  }

  _handleE2E(msg) {
    if (!this.joined) return;
    if (!msg.from || !msg.to || msg.to !== this.sid) return;
    const peer = this.members.get(msg.from);
    if (!peer) return;
    const payload = msg.payload;
    if (!payload || typeof payload !== 'object') return;
    if (payload.type === 'init') {
      if (this.sessions.has(peer.sid)) return;
      try {
        const { ratchet } = acceptInitiatorSession({
          localKeys: this.profileKeys,
          localSid: this.sid,
          peerProfile: peer,
          epoch: this.epoch,
          authKey: this.rootKeys.authKey,
          initPacket: payload,
        });
        this.sessions.set(peer.sid, { peer, ratchet, pending: [] });
        this.emit('peer-ready', { sid: peer.sid, nick: peer.nick });
        const queued = this.pendingMessages.get(peer.sid) || [];
        this.pendingMessages.delete(peer.sid);
        for (const queuedPayload of queued) this._handleMessagePayload(peer, queuedPayload);
      } catch (err) {
        this._emitError('handshake-invalid', `拒绝无效握手：${err.message}`);
      }
      return;
    }
    if (payload.type === 'msg') {
      const session = this.sessions.get(peer.sid);
      if (!session) {
        const queue = this.pendingMessages.get(peer.sid) || [];
        if (queue.length >= MAX_PENDING_MESSAGES) return;
        queue.push(payload);
        this.pendingMessages.set(peer.sid, queue);
        return;
      }
      this._handleMessagePayload(peer, payload);
      return;
    }
    this._emitError('invalid-payload', '收到未知的端到端负载类型');
  }

  _handleMessagePayload(peer, payload) {
    const session = this.sessions.get(peer.sid);
    if (!session) return;
    const { id, from, to, epoch, kind, header } = payload || {};
    if (from !== peer.sid || to !== this.sid) return;
    if (String(epoch) !== String(this.epoch)) return;
    if (!ID_RE.test(String(id)) || !KINDS.has(kind)) return;
    if (!header || typeof header !== 'object') return;
    const seenKey = `${this.epoch}:${from}:${id}`;
    if (this.seenIds.has(seenKey)) return;
    let plaintext;
    try {
      plaintext = session.ratchet.decrypt(
        { header, nonce: payload.nonce, data: payload.data },
        { from, to, epoch, kind, id }
      );
    } catch (err) {
      this._debug('decrypt failed', err.message);
      return;
    }
    this._rememberSeen(seenKey);
    let obj;
    try {
      obj = JSON.parse(plaintext.toString('utf8'));
    } catch {
      return;
    }
    if (!obj || typeof obj !== 'object') return;
    if (kind === 'chat') {
      if (typeof obj.text !== 'string' || obj.text.length === 0 || obj.text.length > MAX_CHAT_LEN) return;
      const ts = Number.isFinite(Number(obj.ts)) ? Number(obj.ts) : Date.now();
      this._appendHistory({ id, from, nick: peer.nick, text: obj.text, ts, mine: false });
      this.emit('chat', { id, from, nick: peer.nick, text: obj.text, ts, mine: false });
      return;
    }
    if (kind === 'history') {
      if (!Array.isArray(obj.items) || obj.items.length > 200) return;
      const items = [];
      for (const item of obj.items) {
        if (!item || typeof item.text !== 'string' || !item.text || item.text.length > MAX_CHAT_LEN) continue;
        const ts = Number.isFinite(Number(item.ts)) ? Number(item.ts) : Date.now();
        const itemNick = sanitizeNick(item.nick || peer.nick);
        items.push({ nick: itemNick, text: item.text, ts });
        this._appendHistory({ id: `h-${id}-${items.length}`, from: peer.sid, nick: itemNick, text: item.text, ts, mine: false, historical: true });
      }
      if (items.length) this.emit('history', { id, from: peer.sid, nick: peer.nick, items });
      return;
    }
    if (FILE_KINDS.has(kind)) {
      this._handleFilePayload(peer, kind, obj, id);
    }
  }

  _rememberSeen(key) {
    this.seenIds.set(key, Date.now());
    while (this.seenIds.size > MAX_SEEN_IDS) {
      const first = this.seenIds.keys().next().value;
      this.seenIds.delete(first);
    }
  }

  _appendHistory(entry) {
    this.history.push(entry);
    while (this.history.length > MAX_HISTORY_ITEMS) {
      const dropped = this.history.shift();
      // 文件卡片被历史条数上限挤掉后，其受管下载也按“记录内文件”处理。
      if (
        dropped?.kind === 'file' &&
        dropped.fileId &&
        !this.history.some((m) => m?.kind === 'file' && m.fileId === dropped.fileId)
      ) {
        this._deleteManagedDownload(dropped.fileId);
      }
    }
  }

  /**
   * 恢复本机管理员历史。只由本地守护进程在管理员身份已确认、Hub epoch 未变时调用；
   * 这些数据来自内存中的本机副本，不是网络消息。返回恢复的条数。
   */
  restoreAdminHistory(items, files = []) {
    if (!this.joined) throw new Error('请先加入房间');
    if (!this.isAdmin) throw new Error('只有管理员可以恢复历史记录');
    if (!this.room?.adminKeepHistory) return 0;
    if (!Array.isArray(items) || items.length === 0) return 0;

    // 只接管仍在本机下载托管目录内、且大小和 SHA-256 仍匹配的文件。
    // 已被移动、改名或修改的文件不碰。
    const availableFiles = new Map();
    const candidates = Array.isArray(files) ? files : [];
    if (this.downloadsDir) {
      for (const f of candidates) {
        if (!f || typeof f.fileId !== 'string' || !ID_RE.test(f.fileId)) continue;
        const size = Number(f.size);
        const sha256 = String(f.sha256 || '');
        if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_SIZE + 256 * 1024 || !HEX64_RE.test(sha256)) continue;
        if (!fileMatchesDescriptor(f.path, this.downloadsDir, { size, sha256 })) continue;
        availableFiles.set(f.fileId, {
          fileId: f.fileId,
          name: sanitizeFileName(f.name || path.basename(f.path)),
          path: path.resolve(f.path),
          size,
          mime: sanitizeMime(f.mime),
          sha256,
        });
      }
    }

    const restored = [];
    const adopted = new Set();
    for (const item of items.slice(-MAX_HISTORY_ITEMS)) {
      if (!item) continue;
      if (item.kind === 'file') {
        if (typeof item.fileId !== 'string' || !ID_RE.test(item.fileId)) continue;
        const size = Number(item.size);
        const sha256 = String(item.sha256 || '').toLowerCase();
        if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_SIZE || !HEX64_RE.test(sha256)) continue;
        const direction = item.direction === 'out' ? 'out' : 'in';
        const ts = Number.isFinite(Number(item.ts)) ? Number(item.ts) : Date.now();
        let status = typeof item.status === 'string' && item.status ? item.status : 'interrupted';
        if (direction === 'in' && status === 'saved') {
          const f = availableFiles.get(item.fileId);
          if (f) {
            this.managedDownloads.set(f.fileId, f);
            adopted.add(f.fileId);
          } else {
            status = 'missing';
          }
        }
        restored.push({
          id: typeof item.id === 'string' && item.id ? item.id : `r-${randomId(8)}`,
          kind: 'file',
          fileId: item.fileId,
          from: typeof item.from === 'string' ? item.from : '',
          nick: sanitizeNick(item.nick || '匿名'),
          peerNick: item.peerNick ? sanitizeNick(item.peerNick) : '',
          peerSid: typeof item.peerSid === 'string' ? item.peerSid : '',
          mine: !!item.mine,
          direction,
          name: sanitizeFileName(item.name || 'file.bin'),
          size,
          mime: sanitizeMime(item.mime),
          sha256,
          chunkCount: size === 0 ? 0 : Math.ceil(size / FILE_CHUNK_SIZE),
          ts,
          status,
          historical: true,
        });
        // 服务端广播的是同一批 item 对象；把缺失状态反映回卡片。
        item.status = status;
        continue;
      }
      if (typeof item.text !== 'string' || !item.text) continue;
      const text = item.text.slice(0, MAX_CHAT_LEN);
      const ts = Number.isFinite(Number(item.ts)) ? Number(item.ts) : Date.now();
      restored.push({
        id: typeof item.id === 'string' && item.id ? item.id : `r-${randomId(8)}`,
        from: typeof item.from === 'string' ? item.from : '',
        nick: sanitizeNick(item.nick || '匿名'),
        text,
        ts,
        mine: !!item.mine,
        historical: true,
      });
    }
    if (!restored.length) return 0;
    const restoredIds = new Set(restored.map((m) => m.id));
    this.history = [...restored, ...this.history.filter((m) => !restoredIds.has(m.id))].slice(-MAX_HISTORY_ITEMS);
    // 没有被历史卡片引用、或校验失败的保留文件，不能变成孤儿。
    for (const f of candidates) {
      if (!f || typeof f.fileId !== 'string' || adopted.has(f.fileId)) continue;
      deleteManagedFile(
        { path: f.path, size: Number(f.size), sha256: String(f.sha256 || '') },
        this.downloadsDir
      );
    }
    this._deleteOrphanManagedDownloads();
    return restored.length;
  }

  _allSessionsReady() {
    for (const sid of this.members.keys()) {
      if (!this.sessions.has(sid)) return false;
    }
    return true;
  }

  sendChat(text) {
    if (!this.joined) throw new Error('请先加入房间');
    this._requireOnionForSend();
    const body = String(text ?? '');
    if (!body.trim()) throw new Error('消息不能为空');
    if (body.length > MAX_CHAT_LEN) throw new Error('消息过长');
    if (this.members.size > 0 && !this._allSessionsReady()) {
      throw new Error('安全握手尚未完成，请稍候再发送');
    }
    const id = randomId(16);
    const ts = Date.now();
    const plaintext = Buffer.from(JSON.stringify({ type: 'chat', text: body, ts }), 'utf8');
    const targets = [...this.sessions.entries()];
    for (const [peerSid, session] of targets) {
      const encrypted = session.ratchet.encrypt(plaintext, {
        from: this.sid,
        to: peerSid,
        epoch: this.epoch,
        kind: 'chat',
        id,
      });
      this._send({
        op: 'e2e',
        to: peerSid,
        payload: {
          type: 'msg',
          id,
          from: this.sid,
          to: peerSid,
          epoch: this.epoch,
          kind: 'chat',
          header: encrypted.header,
          nonce: encrypted.nonce,
          data: encrypted.data,
        },
      });
    }
    this._appendHistory({ id, from: this.sid, nick: this.nick, text: body, ts, mine: true });
    this.emit('chat', { id, from: this.sid, nick: this.nick, text: body, ts, mine: true });
    return id;
  }

  /**
   * 管理员把本机保存的历史记录手动发给某位成员（不广播给其他人）。
   */
  sendHistoryTo(peerSid) {
    if (!this.joined) throw new Error('请先加入房间');
    this._requireOnionForSend();
    if (!this.isAdmin) throw new Error('只有管理员可以发送历史记录');
    const session = this.sessions.get(String(peerSid || ''));
    const peer = this.members.get(String(peerSid || ''));
    if (!session || !peer) throw new Error('成员不在线或安全握手尚未完成');
    const source = this.history.filter((m) => typeof m.text === 'string' && m.text.length > 0);
    if (source.length === 0) throw new Error('本机没有可发送的历史记录');
    const batches = [];
    let current = [];
    let currentBytes = 0;
    for (const m of source) {
      const item = { nick: m.nick || '匿名', text: m.text, ts: m.ts };
      const bytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
      if (current.length >= MAX_HISTORY_BATCH_ITEMS || currentBytes + bytes > MAX_HISTORY_BATCH_BYTES) {
        if (current.length) batches.push(current);
        current = [];
        currentBytes = 0;
      }
      current.push(item);
      currentBytes += bytes;
    }
    if (current.length) batches.push(current);
    for (const items of batches) {
      const id = randomId(16);
      const plaintext = Buffer.from(JSON.stringify({ type: 'history', items }), 'utf8');
      const encrypted = session.ratchet.encrypt(plaintext, {
        from: this.sid,
        to: peer.sid,
        epoch: this.epoch,
        kind: 'history',
        id,
      });
      this._send({
        op: 'e2e',
        to: peer.sid,
        payload: {
          type: 'msg',
          id,
          from: this.sid,
          to: peer.sid,
          epoch: this.epoch,
          kind: 'history',
          header: encrypted.header,
          nonce: encrypted.nonce,
          data: encrypted.data,
        },
      });
    }
    return { sent: source.length, batches: batches.length, to: peer.nick };
  }

  _sendEncrypted(peer, kind, obj, id = randomId(16)) {
    this._requireOnionForSend();
    const peerSid = typeof peer === 'string' ? peer : peer?.sid;
    if (!peerSid) throw new Error('接收方无效');
    const session = this.sessions.get(peerSid);
    if (!session) throw new Error('安全握手尚未完成');
    const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
    const encrypted = session.ratchet.encrypt(plaintext, {
      from: this.sid,
      to: peerSid,
      epoch: this.epoch,
      kind,
      id,
    });
    this._send({
      op: 'e2e',
      to: peerSid,
      payload: {
        type: 'msg',
        id,
        from: this.sid,
        to: peerSid,
        epoch: this.epoch,
        kind,
        header: encrypted.header,
        nonce: encrypted.nonce,
        data: encrypted.data,
      },
    });
    return id;
  }

  _hasManagedDownload(fileId) {
    const entry = this.managedDownloads.get(String(fileId || ''));
    if (!entry) return false;
    try {
      if (!isPathInside(this.downloadsDir, entry.path)) return false;
      const st = fs.lstatSync(entry.path);
      return st.isFile() && st.size === entry.size;
    } catch {
      return false;
    }
  }

  /** 返回仍在本机托管目录内且校验通过的下载文件描述；供本地 HTTP 下载使用。 */
  getLocalFilePath(fileId) {
    const entry = this.managedDownloads.get(String(fileId || ''));
    if (!entry) return null;
    if (!fileMatchesDescriptor(entry.path, this.downloadsDir, { size: entry.size, sha256: entry.sha256 })) {
      return null;
    }
    return { ...entry };
  }

  /** 导出仍被历史文件卡片引用、且仍匹配的受管下载，供管理员离房保留。 */
  exportManagedFiles() {
    const referenced = new Set(
      this.history.filter((m) => m?.kind === 'file' && m.fileId).map((m) => m.fileId)
    );
    const out = [];
    for (const [fileId, entry] of this.managedDownloads) {
      if (!referenced.has(fileId)) continue;
      if (!this._hasManagedDownload(fileId)) continue;
      out.push({ ...entry });
    }
    return out;
  }

  _deleteManagedDownload(fileId) {
    const entry = this.managedDownloads.get(String(fileId || ''));
    if (!entry) return false;
    const deleted = deleteManagedFile(
      { path: entry.path, size: entry.size, sha256: entry.sha256 },
      this.downloadsDir
    );
    this.managedDownloads.delete(String(fileId));
    return deleted;
  }

  _deleteOrphanManagedDownloads() {
    const referenced = new Set(
      this.history.filter((m) => m?.kind === 'file' && m.fileId).map((m) => m.fileId)
    );
    for (const fileId of [...this.managedDownloads.keys()]) {
      if (!referenced.has(fileId)) this._deleteManagedDownload(fileId);
    }
  }

  _syncHistoryFile(fileId, patch) {
    for (const m of this.history) {
      if (m?.kind === 'file' && m.fileId === fileId) Object.assign(m, patch);
    }
  }

  _publicFileInfo(t) {
    const transferred =
      t.direction === 'out'
        ? Math.min(t.size, t.ackedChunks * FILE_CHUNK_SIZE)
        : Math.min(t.size, t.receivedBytes || 0);
    const entry = t.direction === 'in' ? this.managedDownloads.get(t.fileId) : null;
    const downloadable =
      t.direction === 'in' && t.status === 'saved' && this._hasManagedDownload(t.fileId);
    return {
      fileId: t.fileId,
      kind: 'file',
      direction: t.direction,
      mine: t.direction === 'out',
      peerSid: t.peerSid,
      peerNick: t.peerNick || '',
      name: t.name,
      size: t.size,
      mime: t.mime,
      sha256: t.sha256,
      chunkCount: t.chunkCount,
      chunkSize: FILE_CHUNK_SIZE,
      transferred,
      status: t.status,
      error: t.error || null,
      ts: t.ts,
      downloadable,
      savedPath: downloadable && entry ? entry.path : null,
      savedName: downloadable && entry ? entry.name : null,
      watermark: t.watermarkKind || null,
    };
  }

  _emitFile(t) {
    this.emit('file', this._publicFileInfo(t));
  }

  _closeTransferHandle(t) {
    if (t.timer) {
      clearInterval(t.timer);
      t.timer = null;
    }
    if (t.fd !== null && t.fd !== undefined) {
      try {
        fs.closeSync(t.fd);
      } catch {
        /* ignore */
      }
      t.fd = null;
    }
  }

  _removeStagingFile(t) {
    if (!t.stagingPath) return;
    try {
      if (isPathInside(this.stagingDir, t.stagingPath)) fs.rmSync(t.stagingPath, { force: true });
    } catch {
      /* ignore */
    }
    t.stagingPath = null;
  }

  _removePartFile(t) {
    if (!t.partPath) return;
    try {
      if (isPathInside(this.downloadsDir, t.partPath)) fs.rmSync(t.partPath, { force: true });
    } catch {
      /* ignore */
    }
    t.partPath = null;
  }

  _forgetFileKey(t) {
    if (Buffer.isBuffer(t.fileKey)) t.fileKey.fill(0);
    t.fileKey = null;
  }

  _cleanupTransferFiles(t) {
    this._closeTransferHandle(t);
    this._removePartFile(t);
    this._removeStagingFile(t);
    this._forgetFileKey(t);
  }

  /**
   * 清理当前会话的文件状态。
   * keepHistory=false：删除所有受管下载、.part、暂存副本与历史（清史/普通成员离房）。
   * keepHistory=true ：保留仍被历史卡片引用的受管下载，删除其他临时/孤儿文件。
   * 已经移动到托管目录之外的文件永远不会被查找或删除。
   */
  _cleanupFileState(keepHistory) {
    const referenced = keepHistory
      ? new Set(this.history.filter((m) => m?.kind === 'file' && m.fileId).map((m) => m.fileId))
      : new Set();
    for (const t of [...this.transfers.values()]) {
      this._cleanupTransferFiles(t);
      if (keepHistory && ACTIVE_FILE_STATUSES.has(t.status)) {
        t.status = 'interrupted';
        t.error = null;
        this._syncHistoryFile(t.fileId, { status: 'interrupted', error: null });
      }
    }
    if (keepHistory) {
      for (const m of this.history) {
        if (m?.kind === 'file' && ACTIVE_FILE_STATUSES.has(m.status)) {
          m.status = 'interrupted';
          m.error = null;
        }
      }
      for (const fileId of [...this.managedDownloads.keys()]) {
        if (!referenced.has(fileId)) this._deleteManagedDownload(fileId);
      }
      for (const [fileId, t] of [...this.transfers.entries()]) {
        if (!ACTIVE_FILE_STATUSES.has(t.status)) this.transfers.delete(fileId);
      }
    } else {
      for (const fileId of [...this.managedDownloads.keys()]) this._deleteManagedDownload(fileId);
      this.transfers.clear();
      this.history = [];
    }
  }

  _abortTransfer(t, { notify = false, notifyKind = 'file-cancel', status = 'failed', error = null } = {}) {
    if (!t) return;
    this._cleanupTransferFiles(t);
    t.status = status;
    t.error = error || null;
    this._syncHistoryFile(t.fileId, { status, error: t.error });
    if (notify) {
      try {
        this._sendEncrypted(t.peerSid, notifyKind, {
          fileId: t.fileId,
          reason: error || status,
        });
      } catch {
        /* ignore */
      }
    }
    this._emitFile(t);
  }

  _finishOutgoing(t) {
    if (t.status === 'sent') return;
    this._cleanupTransferFiles(t);
    t.status = 'sent';
    t.error = null;
    this._syncHistoryFile(t.fileId, { status: 'sent', error: null });
    this._emitFile(t);
  }

  _completeIncoming(t, dest, stored = null) {
    this._closeTransferHandle(t);
    this._forgetFileKey(t);
    t.finalPath = dest;
    t.status = 'saved';
    t.error = null;
    const disk = stored || { size: t.size, sha256: t.sha256 };
    this.managedDownloads.set(t.fileId, {
      fileId: t.fileId,
      name: path.basename(dest),
      path: dest,
      size: disk.size,
      mime: t.mime,
      sha256: disk.sha256,
    });
    this._syncHistoryFile(t.fileId, { status: 'saved', error: null });
    this._emitFile(t);
    try {
      this._sendEncrypted(t.peerSid, 'file-ack', { fileId: t.fileId, next: t.chunkCount });
    } catch {
      /* 最终 ack 丢失时发送方会保持 sending；不影响接收方已保存的文件。 */
    }
  }

  _pruneTerminalTransfers() {
    if (this.transfers.size <= 500) return;
    const terminal = [...this.transfers.entries()]
      .filter(([, t]) => TERMINAL_FILE_STATUSES.has(t.status) || t.status === 'interrupted')
      .sort((a, b) => (a[1].ts || 0) - (b[1].ts || 0));
    while (this.transfers.size > 500 && terminal.length) {
      const [fileId] = terminal.shift();
      this.transfers.delete(fileId);
    }
  }

  _dropPeerTransfers(peerSid) {
    for (const t of [...this.transfers.values()]) {
      if (t.peerSid === peerSid && ACTIVE_FILE_STATUSES.has(t.status)) {
        this._abortTransfer(t, { notify: false, status: 'failed', error: '成员已离开房间' });
      }
    }
  }

  /**
   * 向单个成员发送文件邀请。sourcePath 必须位于本机安全暂存目录（stagingDir）内，
   * 该文件是守护进程为本机浏览器上传创建的临时副本，发送完成后会自动删除。
   */
  offerFile({ path: sourcePath, name, size, mime = 'application/octet-stream', sha256, to }) {
    if (!this.joined) throw new Error('请先加入房间');
    const peerSid = String(to || '');
    const peer = this.members.get(peerSid);
    const session = this.sessions.get(peerSid);
    if (!peer || !session) throw new Error('接收方不在线或安全握手尚未完成');
    const rawPath = String(sourcePath || '');
    if (!this.stagingDir || !rawPath) throw new Error('未配置安全暂存目录');
    const abs = path.resolve(rawPath);
    if (!isPathInside(this.stagingDir, abs)) throw new Error('只能发送本机安全暂存区内的文件');
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      throw new Error('暂存文件不存在或已失效');
    }
    if (!st.isFile()) throw new Error('暂存路径不是文件');
    const fileSize = Number(size);
    if (!Number.isSafeInteger(fileSize) || fileSize < 0 || fileSize > MAX_FILE_SIZE) {
      throw new Error('文件大小必须在 0 到 512 MiB 之间');
    }
    if (st.size !== fileSize) throw new Error('暂存文件大小不匹配');
    const hash = String(sha256 || '').toLowerCase();
    if (!HEX64_RE.test(hash)) throw new Error('文件 SHA-256 无效');
    const fileName = sanitizeFileName(String(name || path.basename(abs)).slice(0, 512));
    if (!fileName) throw new Error('文件名无效');
    const activeOut = [...this.transfers.values()].filter(
      (t) => t.direction === 'out' && ACTIVE_FILE_STATUSES.has(t.status)
    ).length;
    if (activeOut >= 8) throw new Error('同时发送的文件过多，请等待现有传输结束');

    const fileId = randomId(16);
    const offerId = randomId(16);
    const ts = Date.now();
    const expiresAt = ts + FILE_OFFER_TTL_MS;
    const chunkCount = fileSize === 0 ? 0 : Math.ceil(fileSize / FILE_CHUNK_SIZE);
    const t = {
      fileId,
      direction: 'out',
      peerSid,
      peerNick: peer.nick,
      name: fileName,
      size: fileSize,
      mime: sanitizeMime(mime),
      sha256: hash,
      chunkCount,
      chunkSize: FILE_CHUNK_SIZE,
      ts,
      expiresAt,
      status: 'offering',
      error: null,
      stagingPath: abs,
      partPath: null,
      finalPath: null,
      fileKey: null,
      nextIndex: 0,
      ackedChunks: 0,
      receivedChunks: 0,
      receivedBytes: 0,
      hash: null,
      timer: null,
      fd: null,
    };
    this._pruneTerminalTransfers();
    this.transfers.set(fileId, t);
    this._appendHistory({
      id: offerId,
      kind: 'file',
      fileId,
      from: this.sid,
      nick: this.nick,
      peerNick: peer.nick,
      peerSid,
      mine: true,
      direction: 'out',
      name: fileName,
      size: fileSize,
      mime: t.mime,
      sha256: hash,
      chunkCount,
      ts,
      status: 'offering',
    });
    try {
      this._sendEncrypted(
        peerSid,
        'file-offer',
        {
          fileId,
          name: fileName,
          size: fileSize,
          mime: t.mime,
          sha256: hash,
          chunkCount,
          chunkSize: FILE_CHUNK_SIZE,
          expiresAt,
          ts,
        },
        offerId
      );
    } catch (err) {
      this._abortTransfer(t, { notify: false, status: 'failed', error: err.message });
      throw err;
    }
    this._emitFile(t);
    return this._publicFileInfo(t);
  }

  acceptFile(fileId) {
    if (!this.joined) throw new Error('请先加入房间');
    const t = this.transfers.get(String(fileId || ''));
    if (!t || t.direction !== 'in') throw new Error('文件邀请不存在');
    if (t.status !== 'offered') throw new Error('该文件邀请已处理');
    if (Date.now() > t.expiresAt) {
      this._abortTransfer(t, {
        notify: true,
        notifyKind: 'file-reject',
        status: 'failed',
        error: '文件邀请已过期',
      });
      throw new Error('文件邀请已过期');
    }
    if (!this.downloadsDir) throw new Error('本机未配置下载目录');
    this._syncHistoryFile(t.fileId, { status: 'accepted' });
    t.status = 'accepted';
    try {
      this._sendEncrypted(t.peerSid, 'file-accept', { fileId: t.fileId });
    } catch (err) {
      this._abortTransfer(t, { notify: false, status: 'failed', error: err.message });
      throw err;
    }
    this._emitFile(t);
  }

  rejectFile(fileId) {
    if (!this.joined) throw new Error('请先加入房间');
    const t = this.transfers.get(String(fileId || ''));
    if (!t || t.direction !== 'in') throw new Error('文件邀请不存在');
    if (!['offered', 'accepted'].includes(t.status)) throw new Error('该文件邀请已处理');
    this._abortTransfer(t, {
      notify: true,
      notifyKind: 'file-reject',
      status: 'rejected',
      error: null,
    });
  }

  cancelFile(fileId) {
    if (!this.joined) throw new Error('请先加入房间');
    const t = this.transfers.get(String(fileId || ''));
    if (!t) throw new Error('文件传输不存在');
    if (!ACTIVE_FILE_STATUSES.has(t.status)) throw new Error('该文件传输已结束');
    this._abortTransfer(t, {
      notify: true,
      notifyKind: 'file-cancel',
      status: 'cancelled',
      error: null,
    });
  }

  _handleFilePayload(peer, kind, obj, msgId) {
    const fileId = String(obj.fileId || '');
    if (!ID_RE.test(fileId)) return;
    const t = this.transfers.get(fileId);
    if (!t) {
      if (kind === 'file-offer') this._handleFileOffer(peer, obj, msgId);
      return;
    }
    if (t.peerSid !== peer.sid) return;
    switch (kind) {
      case 'file-accept':
        if (t.direction !== 'out' || t.status !== 'offering') return;
        if (Date.now() > t.expiresAt) {
          this._abortTransfer(t, {
            notify: true,
            notifyKind: 'file-cancel',
            status: 'failed',
            error: '文件邀请已过期',
          });
          return;
        }
        this._startSending(t);
        return;
      case 'file-reject':
        if (t.direction === 'out' && ['offering', 'sending'].includes(t.status)) {
          this._abortTransfer(t, {
            notify: false,
            status: 'rejected',
            error: '对方拒绝了文件',
          });
        }
        return;
      case 'file-cancel':
        if (ACTIVE_FILE_STATUSES.has(t.status)) {
          this._abortTransfer(t, {
            notify: false,
            status: 'cancelled',
            error: '对方已取消传输',
          });
        }
        return;
      case 'file-manifest':
        this._handleFileManifest(t, obj);
        return;
      case 'file-chunk':
        this._handleFileChunk(t, obj);
        return;
      case 'file-ack':
        this._handleFileAck(t, obj);
        return;
      default:
        return;
    }
  }

  _handleFileOffer(peer, obj, msgId) {
    const fileId = String(obj.fileId || '');
    if (!ID_RE.test(fileId) || this.transfers.has(fileId)) return;
    const fileSize = Number(obj.size);
    if (!Number.isSafeInteger(fileSize) || fileSize < 0 || fileSize > MAX_FILE_SIZE) return;
    const hash = String(obj.sha256 || '').toLowerCase();
    if (!HEX64_RE.test(hash)) return;
    const rawName = String(obj.name || '').slice(0, 512);
    if (!rawName.trim()) return;
    const chunkCount = fileSize === 0 ? 0 : Math.ceil(fileSize / FILE_CHUNK_SIZE);
    if (Number(obj.chunkCount) !== chunkCount || Number(obj.chunkSize) !== FILE_CHUNK_SIZE) return;
    const activeIn = [...this.transfers.values()].filter(
      (t) => t.direction === 'in' && ACTIVE_FILE_STATUSES.has(t.status)
    ).length;
    if (activeIn >= 16) return;
    const ts = Number.isFinite(Number(obj.ts)) ? Number(obj.ts) : Date.now();
    const now = Date.now();
    const t = {
      fileId,
      direction: 'in',
      peerSid: peer.sid,
      peerNick: peer.nick,
      name: sanitizeFileName(rawName),
      size: fileSize,
      mime: sanitizeMime(obj.mime),
      sha256: hash,
      chunkCount,
      chunkSize: FILE_CHUNK_SIZE,
      ts,
      // 用本机接收时间计算展示窗口，避免不同设备时钟偏差。
      expiresAt: now + FILE_OFFER_TTL_MS,
      status: 'offered',
      error: null,
      stagingPath: null,
      partPath: null,
      finalPath: null,
      fileKey: null,
      nextIndex: 0,
      ackedChunks: 0,
      receivedChunks: 0,
      receivedBytes: 0,
      hash: null,
      timer: null,
      fd: null,
    };
    this._pruneTerminalTransfers();
    this.transfers.set(fileId, t);
    this._appendHistory({
      id: msgId,
      kind: 'file',
      fileId,
      from: peer.sid,
      nick: peer.nick,
      peerNick: peer.nick,
      peerSid: peer.sid,
      mine: false,
      direction: 'in',
      name: t.name,
      size: fileSize,
      mime: t.mime,
      sha256: hash,
      chunkCount,
      ts,
      status: 'offered',
    });
    const info = this._publicFileInfo(t);
    this.emit('file-offer', info);
    this.emit('file', info);
  }

  _startSending(t) {
    if (t.status !== 'offering' || t.direction !== 'out') return;
    t.status = 'sending';
    t.ackedChunks = 0;
    t.nextIndex = 0;
    t.fileKey = crypto.randomBytes(32);
    try {
      t.fd = fs.openSync(t.stagingPath, 'r');
      this._sendEncrypted(t.peerSid, 'file-manifest', {
        fileId: t.fileId,
        fileKey: t.fileKey.toString('base64'),
        chunkSize: FILE_CHUNK_SIZE,
        chunkCount: t.chunkCount,
        size: t.size,
        sha256: t.sha256,
      });
    } catch {
      this._abortTransfer(t, {
        notify: true,
        notifyKind: 'file-cancel',
        status: 'failed',
        error: '发送准备失败',
      });
      return;
    }
    this._syncHistoryFile(t.fileId, { status: 'sending' });
    this._emitFile(t);
    if (t.chunkCount === 0) {
      this._finishOutgoing(t);
      return;
    }
    t.timer = setInterval(() => this._fileTick(t), FILE_TICK_MS);
    this._fileTick(t);
  }

  _fileTick(t) {
    if (t.status !== 'sending') {
      if (t.timer) {
        clearInterval(t.timer);
        t.timer = null;
      }
      return;
    }
    try {
      if (t.nextIndex < t.chunkCount && t.nextIndex - t.ackedChunks < FILE_WINDOW) {
        const index = t.nextIndex;
        this._sendFileChunk(t, index);
        t.nextIndex++;
        if (t.nextIndex >= t.chunkCount && t.timer) {
          clearInterval(t.timer);
          t.timer = null;
        }
      }
    } catch {
      this._abortTransfer(t, {
        notify: true,
        notifyKind: 'file-cancel',
        status: 'failed',
        error: '发送分块失败',
      });
    }
  }

  _sendFileChunk(t, index) {
    const offset = index * FILE_CHUNK_SIZE;
    const len = index === t.chunkCount - 1 ? t.size - offset : FILE_CHUNK_SIZE;
    if (!Number.isSafeInteger(len) || len < 0 || len > FILE_CHUNK_SIZE) throw new Error('分块长度无效');
    const buf = Buffer.allocUnsafe(len);
    const read = len === 0 ? 0 : fs.readSync(t.fd, buf, 0, len, offset);
    if (read !== len) throw new Error('读取暂存文件失败');
    const nonce = crypto.randomBytes(12);
    const key = Buffer.from(
      crypto.hkdfSync(
        'sha256',
        t.fileKey,
        Buffer.from(t.fileId, 'hex'),
        Buffer.from(`whalelink/3/file-chunk\0${this.sid}\0${t.peerSid}\0${index}`, 'utf8'),
        32
      )
    );
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(fileChunkAad(t.fileId, this.sid, t.peerSid, index, t.chunkCount, t.sha256));
    const encrypted = Buffer.concat([cipher.update(buf), cipher.final(), cipher.getAuthTag()]);
    this._sendEncrypted(t.peerSid, 'file-chunk', {
      fileId: t.fileId,
      index,
      nonce: nonce.toString('base64'),
      data: encrypted.toString('base64'),
    });
  }

  _handleFileAck(t, obj) {
    if (t.direction !== 'out' || t.status !== 'sending') return;
    const next = Number(obj.next);
    if (!Number.isSafeInteger(next) || next < 0 || next > t.chunkCount) return;
    if (next > t.ackedChunks) {
      t.ackedChunks = next;
      this._syncHistoryFile(t.fileId, { status: 'sending' });
      this._emitFile(t);
    }
    if (t.ackedChunks >= t.chunkCount && t.nextIndex >= t.chunkCount) {
      this._finishOutgoing(t);
    }
  }

  _handleFileManifest(t, obj) {
    if (t.direction !== 'in' || t.status !== 'accepted') {
      if (!TERMINAL_FILE_STATUSES.has(t.status)) {
        this._abortTransfer(t, {
          notify: true,
          notifyKind: 'file-cancel',
          status: 'failed',
          error: '文件传输状态无效',
        });
      }
      return;
    }
    const hash = String(obj.sha256 || '').toLowerCase();
    if (
      hash !== t.sha256 ||
      Number(obj.size) !== t.size ||
      Number(obj.chunkCount) !== t.chunkCount ||
      Number(obj.chunkSize) !== FILE_CHUNK_SIZE
    ) {
      this._abortTransfer(t, {
        notify: true,
        notifyKind: 'file-cancel',
        status: 'failed',
        error: '文件清单校验失败',
      });
      return;
    }
    let key;
    try {
      key = Buffer.from(String(obj.fileKey || ''), 'base64');
    } catch {
      key = Buffer.alloc(0);
    }
    if (key.length !== 32) {
      this._abortTransfer(t, {
        notify: true,
        notifyKind: 'file-cancel',
        status: 'failed',
        error: '文件密钥无效',
      });
      return;
    }
    this._forgetFileKey(t);
    t.fileKey = key;
    if (!this.downloadsDir) {
      this._abortTransfer(t, {
        notify: true,
        notifyKind: 'file-cancel',
        status: 'failed',
        error: '本机未配置下载目录',
      });
      return;
    }
    try {
      fs.mkdirSync(this.downloadsDir, { recursive: true });
      if (t.chunkCount === 0) {
        const emptyHash = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
        if (emptyHash !== t.sha256) throw new Error('空文件哈希不匹配');
        const dest = uniqueDestination(this.downloadsDir, t.name);
        const wm = applyWatermark(Buffer.alloc(0), { fileId: t.fileId });
        t.watermarkKind = wm.kind;
        fs.writeFileSync(dest, wm.buffer, { flag: 'wx' });
        this._completeIncoming(t, dest, { size: wm.size, sha256: wm.sha256 });
        return;
      }
      const partPath = path.join(
        this.downloadsDir,
        `.whalelink-${t.fileId}-${crypto.randomBytes(4).toString('hex')}.part`
      );
      t.fd = fs.openSync(partPath, 'wx');
      t.partPath = partPath;
      t.hash = crypto.createHash('sha256');
      t.receivedChunks = 0;
      t.receivedBytes = 0;
      t.status = 'receiving';
      this._syncHistoryFile(t.fileId, { status: 'receiving' });
      this._emitFile(t);
    } catch {
      this._abortTransfer(t, {
        notify: true,
        notifyKind: 'file-cancel',
        status: 'failed',
        error: '无法创建接收文件',
      });
    }
  }

  _handleFileChunk(t, obj) {
    if (
      t.direction !== 'in' ||
      t.status !== 'receiving' ||
      !Buffer.isBuffer(t.fileKey) ||
      t.fd === null ||
      t.fd === undefined
    ) {
      return;
    }
    const index = Number(obj.index);
    if (!Number.isSafeInteger(index) || index < 0 || index >= t.chunkCount) return;
    if (index !== t.receivedChunks) {
      this._abortTransfer(t, {
        notify: true,
        notifyKind: 'file-cancel',
        status: 'failed',
        error: '文件分块顺序无效',
      });
      return;
    }
    const expected = index === t.chunkCount - 1 ? t.size - index * FILE_CHUNK_SIZE : FILE_CHUNK_SIZE;
    if (expected < 0 || expected > FILE_CHUNK_SIZE) {
      this._abortTransfer(t, {
        notify: true,
        notifyKind: 'file-cancel',
        status: 'failed',
        error: '文件分块大小无效',
      });
      return;
    }
    let nonce;
    let data;
    try {
      nonce = Buffer.from(String(obj.nonce || ''), 'base64');
      data = Buffer.from(String(obj.data || ''), 'base64');
      if (nonce.length !== 12 || data.length < 17) throw new Error('invalid chunk');
      const key = Buffer.from(
        crypto.hkdfSync(
          'sha256',
          t.fileKey,
          Buffer.from(t.fileId, 'hex'),
          Buffer.from(`whalelink/3/file-chunk\0${t.peerSid}\0${this.sid}\0${index}`, 'utf8'),
          32
        )
      );
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
      decipher.setAAD(fileChunkAad(t.fileId, t.peerSid, this.sid, index, t.chunkCount, t.sha256));
      decipher.setAuthTag(data.subarray(data.length - 16));
      const plain = Buffer.concat([
        decipher.update(data.subarray(0, data.length - 16)),
        decipher.final(),
      ]);
      if (plain.length !== expected) throw new Error('bad chunk length');
      fs.writeSync(t.fd, plain);
      t.hash.update(plain);
      t.receivedBytes += plain.length;
      t.receivedChunks++;
    } catch {
      this._abortTransfer(t, {
        notify: true,
        notifyKind: 'file-cancel',
        status: 'failed',
        error: '文件分块解密校验失败',
      });
      return;
    }
    if (t.receivedChunks === t.chunkCount) {
      try {
        this._closeTransferHandle(t);
        if (t.receivedBytes !== t.size) throw new Error('size mismatch');
        const digest = t.hash.digest('hex');
        if (digest !== t.sha256) throw new Error('hash mismatch');
        // 接收方落盘前嵌入本机 IP/MAC 水印；水印后的文件大小与 SHA 用于托管/清理校验。
        const original = fs.readFileSync(t.partPath);
        const wm = applyWatermark(original, { fileId: t.fileId });
        t.watermarkKind = wm.kind;
        fs.writeFileSync(t.partPath, wm.buffer);
        const dest = uniqueDestination(this.downloadsDir, t.name);
        fs.renameSync(t.partPath, dest);
        t.partPath = null;
        this._completeIncoming(t, dest, { size: wm.size, sha256: wm.sha256 });
      } catch {
        this._abortTransfer(t, {
          notify: true,
          notifyKind: 'file-cancel',
          status: 'failed',
          error: '接收文件校验失败',
        });
      }
      return;
    }
    if (t.receivedChunks % FILE_ACK_EVERY === 0) {
      this._syncHistoryFile(t.fileId, { status: 'receiving' });
      this._emitFile(t);
      try {
        this._sendEncrypted(t.peerSid, 'file-ack', { fileId: t.fileId, next: t.receivedChunks });
      } catch {
        /* ignore */
      }
    }
  }

  claimAdmin(key1) {
    this._send({ op: 'admin-claim', key1: String(key1 ?? '') });
  }

  deleteWithKey2(key2) {
    if (!this.joined) throw new Error('请先加入房间');
    this._send({ op: 'admin-key2', key2: String(key2 ?? '') });
  }

  voteWipe() {
    if (!this.joined) throw new Error('请先加入房间');
    this._send({ op: 'vote-wipe' });
  }

  setAdminKeepHistory(enabled) {
    if (!this.isAdmin) throw new Error('只有管理员可以修改此设置');
    this._send({ op: 'set-admin-keep', enabled: Boolean(enabled) });
  }

  /**
   * 生成新的加入密钥并启用（或轮换）。明文密钥只通过返回值交给本次调用方展示。
   */
  enableJoinKey() {
    if (!this.isAdmin) throw new Error('只有管理员可以管理加入密钥');
    const key = generateJoinKey();
    const salt = randomId(16);
    const hash = hashSecret(key, salt);
    this._send({ op: 'set-join-key', enabled: true, salt, hash });
    return key;
  }

  disableJoinKey() {
    if (!this.isAdmin) throw new Error('只有管理员可以管理加入密钥');
    this._send({ op: 'set-join-key', enabled: false });
  }

  setChatWatermark(mode) {
    if (!this.isAdmin) throw new Error('只有管理员可以设置聊天水印');
    if (!['off', 'session', 'network'].includes(mode)) throw new Error('水印模式无效');
    this._send({ op: 'set-chat-watermark', mode });
  }

  setOnionOnly(enabled) {
    if (!this.isAdmin) throw new Error('只有管理员可以开启或关闭洋葱网络模式');
    this._send({ op: 'set-onion-only', enabled: Boolean(enabled) });
  }

  setIpBanEnabled(enabled) {
    if (!this.isAdmin) throw new Error('只有管理员可以操作');
    this._send({ op: 'set-ip-ban-enabled', enabled: Boolean(enabled) });
  }

  banIp(ip) {
    if (!this.isAdmin) throw new Error('只有管理员可以操作');
    this._send({ op: 'ban-ip', ip: String(ip ?? '') });
  }

  unbanIp(ip) {
    if (!this.isAdmin) throw new Error('只有管理员可以操作');
    this._send({ op: 'unban-ip', ip: String(ip ?? '') });
  }

  banMember(sid) {
    if (!this.isAdmin) throw new Error('只有管理员可以操作');
    this._send({ op: 'ban-member', sid: String(sid ?? '') });
  }

  listIpBans() {
    if (!this.isAdmin) throw new Error('只有管理员可以操作');
    this._send({ op: 'list-ip-bans' });
  }

  async leave() {
    if (!this.ws) return;
    const keepHistory = Boolean(this.isAdmin && this.room?.adminKeepHistory);
    this.intentionalLeave = true;
    try {
      this._send({ op: 'leave' });
    } catch {
      /* ignore */
    }
    try {
      this.ws.close(1000, 'left');
    } catch {
      /* ignore */
    }
    this.joined = false;
    this._cleanupFileState(keepHistory);
    this.sessions.clear();
    this.pendingMessages.clear();
    this.seenIds.clear();
    if (!keepHistory) this.history = [];
    this.emit('left', { keepHistory });
  }

  close() {
    this.intentionalLeave = true;
    const keepHistory = Boolean(this.isAdmin && this.room?.adminKeepHistory);
    if (this.ws) {
      try {
        this.ws.close(1000, 'closed');
      } catch {
        /* ignore */
      }
    }
    this.joined = false;
    this._cleanupFileState(keepHistory);
    this.sessions.clear();
    this.pendingMessages.clear();
    this.seenIds.clear();
    if (!keepHistory) this.history = [];
  }

  _onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    this._handleHubMessage(msg);
  }

  _handleHubMessage(msg) {
    switch (msg.type) {
      case 'joined':
        this._handleJoined(msg);
        break;
      case 'member-joined': {
        const p = msg.member;
        if (this._addMember(p, p?.isAdmin)) {
          this.emit('member-joined', { sid: p.sid, nick: p.nick, isAdmin: !!p.isAdmin, onion: !!p.onion });
          this._maybeInitiate(this.members.get(p.sid));
        }
        break;
      }
      case 'member-left': {
        const sid = String(msg.sid || '');
        const member = this.members.get(sid);
        this._dropPeerTransfers(sid);
        this.members.delete(sid);
        this.sessions.delete(sid);
        this.pendingMessages.delete(sid);
        this.emit('member-left', { sid, nick: member?.nick || '成员', reason: msg.reason || 'left' });
        break;
      }
      case 'e2e':
        this._handleE2E(msg);
        break;
      case 'history-wipe': {
        const epoch = Number(msg.epoch) || this.epoch + 1;
        this.epoch = epoch;
        this.room = { ...(this.room || {}), epoch };
        // 清史时同时删除仍在聊天记录管理范围内的文件；被移出托管目录的文件不动。
        this._cleanupFileState(false);
        this.history = [];
        this.sessions.clear();
        this.pendingMessages.clear();
        this.seenIds.clear();
        this.emit('history-wipe', { epoch, reason: msg.reason || 'vote' });
        this._initiateAll();
        break;
      }
      case 'vote-update':
        this.emit('vote-update', {
          votes: Number(msg.votes) || 0,
          needed: Number(msg.needed) || 1,
          total: Number(msg.total) || this.members.size + 1,
          alreadyVoted: !!msg.alreadyVoted,
        });
        break;
      case 'vote-recorded':
        this.emit('vote-recorded');
        break;
      case 'admin-claim-result':
        if (msg.ok) {
          this.isAdmin = true;
          if (this.self) this.self.isAdmin = true;
          this.emit('admin-claim-result', { ok: true });
        } else {
          this.emit('admin-claim-result', { ok: false, message: msg.message || '管理员密钥错误' });
        }
        break;
      case 'admin-granted': {
        const sid = String(msg.sid || '');
        const member = this.members.get(sid);
        if (member) member.isAdmin = true;
        if (sid === this.sid) {
          this.isAdmin = true;
          if (this.self) this.self.isAdmin = true;
        }
        this.emit('admin-granted', { sid });
        break;
      }
      case 'room-config':
        this.room = { ...(this.room || {}), ...msg };
        this.emit('room-config', { ...(this.room || {}) });
        break;
      case 'ip-bans':
        this.emit('ip-bans', { enabled: !!msg.enabled, bans: Array.isArray(msg.bans) ? msg.bans : [] });
        break;
      case 'join-key-result':
        this.emit('join-key-result', { ok: !!msg.ok, joinKeyRequired: !!msg.joinKeyRequired });
        break;
      case 'left':
        this.joined = false;
        this.emit('hub-left');
        break;
      case 'error': {
        const err = new Error(msg.message || '房间 Hub 出错');
        err.code = msg.code || 'error';
        if (this._joinWaiter) {
          this._joinWaiter.reject(err);
        } else {
          this.emit('error', err);
        }
        break;
      }
      case 'pong':
        break;
      default:
        break;
    }
  }

  _onClose() {
    this.wsOpen = false;
    const keepHistory = Boolean(this.isAdmin && this.room?.adminKeepHistory);
    if (this._joinWaiter) {
      this._joinWaiter.reject(new Error('与房间 Hub 的连接已断开'));
    }
    if (this.intentionalLeave) return;
    const wasJoined = this.joined;
    this.joined = false;
    this._cleanupFileState(keepHistory);
    this.sessions.clear();
    this.pendingMessages.clear();
    this.seenIds.clear();
    if (!keepHistory) this.history = [];
    if (wasJoined) this.emit('closed', { keepHistory });
  }
}

export default V3Client;
