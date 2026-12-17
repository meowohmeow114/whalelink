// src/v3/hub.js — WhaleLink v3 房间控制面（/room WebSocket）
//
// Hub 只负责：
//   - 房间密钥哈希、加入密钥哈希、管理员会话、投票计数、epoch 轮换
//   - IP 封禁（在 TCP 层按连接来源 IP 记账）
//   - 在成员之间转发端到端密文
// 不存储聊天内容，不保存用户长期身份；sid 仅在单次 WebSocket 会话内有效。

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';

const HEX64_RE = /^[0-9a-f]{64}$/;
const HEX32_RE = /^[0-9a-f]{32}$/;
const SID_RE = /^[0-9a-f]{32}$/;
const MAX_ROOM_MEMBERS = 64;
const MAX_ROOMS = 1000;
const MAX_BAN_ENTRIES = 256;
const MAX_E2E_PAYLOAD = 2 * 1024 * 1024;
const MAX_WS_PAYLOAD = 3 * 1024 * 1024;
const JOIN_FAIL_LIMIT = 10;
const JOIN_FAIL_WINDOW_MS = 60_000;

function nowMs() {
  return Date.now();
}

function sendJson(ws, obj) {
  if (ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(obj));
    } catch {
      // 连接已断，忽略
    }
  }
}

function fail(ws, code, message) {
  sendJson(ws, { type: 'error', code, message });
}

export function normalizeIp(address) {
  let s = String(address || '').trim();
  if (!s) return '';
  if (s.startsWith('::ffff:')) s = s.slice(7);
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  return s.toLowerCase();
}

export function validateBanEntry(input) {
  const raw = String(input ?? '').trim();
  if (!raw || raw.length > 64) return { ok: false, message: 'IP 或 CIDR 无效' };
  let addr = raw;
  let prefix = null;
  const slash = raw.indexOf('/');
  if (slash !== -1) {
    addr = raw.slice(0, slash);
    const p = raw.slice(slash + 1);
    if (!/^\d{1,3}$/.test(p)) return { ok: false, message: 'CIDR 前缀无效' };
    prefix = Number(p);
  }
  const family = net.isIP(addr);
  if (!family) return { ok: false, message: 'IP 地址无效' };
  if (prefix !== null) {
    const max = family === 4 ? 32 : 128;
    if (prefix < 0 || prefix > max) return { ok: false, message: 'CIDR 前缀超出范围' };
  }
  const normalizedAddr = normalizeIp(addr);
  const entry = prefix === null ? normalizedAddr : `${normalizedAddr}/${prefix}`;
  return { ok: true, entry, ip: normalizedAddr, family, prefix };
}

function makeBlockList(entries) {
  const list = new net.BlockList();
  for (const entry of entries) {
    const parsed = validateBanEntry(entry);
    if (!parsed.ok) continue;
    const type = parsed.family === 4 ? 'ipv4' : 'ipv6';
    if (parsed.prefix === null) list.addAddress(parsed.ip, type);
    else list.addSubnet(parsed.ip, parsed.prefix, type);
  }
  return list;
}

function isIpBanned(room, ip) {
  if (!room.ipBanEnabled || room.ipBans.length === 0) return false;
  const normalized = normalizeIp(ip);
  const family = net.isIP(normalized);
  if (!family) return false;
  try {
    return makeBlockList(room.ipBans).check(normalized, family === 4 ? 'ipv4' : 'ipv6');
  } catch {
    return false;
  }
}

function validProfile(profile) {
  if (!profile || typeof profile !== 'object') return false;
  if (!SID_RE.test(String(profile.sid))) return false;
  if (typeof profile.nick !== 'string' || profile.nick.length < 1 || [...profile.nick].length > 24) return false;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(profile.nick)) return false;
  if (!/^[0-9a-f]{64}$/.test(String(profile.x25519))) return false;
  if (typeof profile.mlkem !== 'string' || profile.mlkem.length < 100 || profile.mlkem.length > 8192) return false;
  if (!/^[0-9a-f]{64}$/.test(String(profile.auth))) return false;
  return true;
}

function roomView(room) {
  return {
    tag: room.tag,
    epoch: room.epoch,
    joinKeyRequired: room.joinKeyRequired,
    adminKeepHistory: room.adminKeepHistory,
    ipBanEnabled: room.ipBanEnabled,
    chatWatermark: room.chatWatermark,
    onionOnly: !!room.onionOnly,
  };
}

function memberView(member, room) {
  return {
    sid: member.sid,
    nick: member.profile.nick,
    x25519: member.profile.x25519,
    mlkem: member.profile.mlkem,
    auth: member.profile.auth,
    isAdmin: room.admins.has(member.sid),
    onion: !!member.onion,
  };
}

function serializeRoom(room) {
  return {
    createdAt: room.createdAt,
    adminSalt1: room.adminSalt1,
    adminKey1Hash: room.adminKey1Hash,
    adminSalt2: room.adminSalt2,
    adminKey2Hash: room.adminKey2Hash,
    joinKeyRequired: room.joinKeyRequired,
    joinKeySalt: room.joinKeySalt,
    joinKeyHash: room.joinKeyHash,
    adminKeepHistory: room.adminKeepHistory,
    ipBanEnabled: room.ipBanEnabled,
    chatWatermark: room.chatWatermark,
    onionOnly: !!room.onionOnly,
    ipBans: room.ipBans,
    epoch: room.epoch,
  };
}

function deserializeRoom(tag, data) {
  const room = {
    tag,
    createdAt: Number(data.createdAt) || nowMs(),
    adminSalt1: data.adminSalt1,
    adminKey1Hash: data.adminKey1Hash,
    adminSalt2: data.adminSalt2,
    adminKey2Hash: data.adminKey2Hash,
    joinKeyRequired: Boolean(data.joinKeyRequired),
    joinKeySalt: data.joinKeySalt || null,
    joinKeyHash: data.joinKeyHash || null,
    adminKeepHistory: data.adminKeepHistory !== false,
    ipBanEnabled: Boolean(data.ipBanEnabled),
    chatWatermark: ['session', 'network'].includes(data.chatWatermark) ? data.chatWatermark : 'off',
    onionOnly: Boolean(data.onionOnly),
    ipBans: Array.isArray(data.ipBans) ? data.ipBans.slice(0, MAX_BAN_ENTRIES) : [],
    epoch: Number(data.epoch) || 1,
    admins: new Set(),
    members: new Map(),
    votes: new Set(),
  };
  if (
    !HEX32_RE.test(String(room.adminSalt1)) ||
    !HEX64_RE.test(String(room.adminKey1Hash)) ||
    !HEX32_RE.test(String(room.adminSalt2)) ||
    !HEX64_RE.test(String(room.adminKey2Hash))
  ) {
    return null;
  }
  return room;
}

function parseJsonMessage(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.length > MAX_E2E_PAYLOAD * 2) return null;
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    return obj;
  } catch {
    return null;
  }
}

function hashSecretForHub(secret, saltHex) {
  const salt = Buffer.from(saltHex, 'hex');
  return crypto
    .createHash('sha256')
    .update(Buffer.concat([salt, Buffer.from('\0whalelink/v3/secret\0', 'utf8'), Buffer.from(String(secret), 'utf8')]))
    .digest('hex');
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

export function createRoomHub({
  server = null,
  port = 0,
  host = '127.0.0.1',
  path: hubPath = '/room',
  dataFile = null,
  allowOrigins = [],
  maxConnections = 4096,
  maxConnectionsPerIp = 16,
  debug = process.env.WHALELINK_DEBUG_HUB === '1',
} = {}) {
  const rooms = new Map();
  const conns = new Set();
  const ipConnCounts = new Map();
  const joinFailures = new Map();
  const originAllow = new Set(Array.isArray(allowOrigins) ? allowOrigins.filter(Boolean) : []);
  let ownServer = null;
  let wss = null;
  let closed = false;

  const loadRooms = () => {
    if (!dataFile) return;
    try {
      if (!fs.existsSync(dataFile)) return;
      const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      for (const [tag, data] of Object.entries(raw.rooms || {})) {
        if (!HEX64_RE.test(tag)) continue;
        const room = deserializeRoom(tag, data);
        if (!room) continue;
        room.ipBans = room.ipBans.filter((entry) => validateBanEntry(entry).ok);
        if (rooms.size < MAX_ROOMS) rooms.set(tag, room);
      }
    } catch (err) {
      console.error(`[room-hub] 无法读取状态文件: ${err.message}`);
    }
  };

  const persist = () => {
    if (!dataFile) return;
    try {
      fs.mkdirSync(path.dirname(dataFile), { recursive: true });
      const payload = { version: 3, rooms: {} };
      for (const [tag, room] of rooms) payload.rooms[tag] = serializeRoom(room);
      const tmp = `${dataFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, dataFile);
    } catch (err) {
      console.error(`[room-hub] 无法保存状态文件: ${err.message}`);
    }
  };

  loadRooms();

  const send = (ws, obj) => sendJson(ws, obj);

  const broadcast = (room, obj, exceptSid = null) => {
    for (const member of room.members.values()) {
      if (member.sid === exceptSid) continue;
      sendJson(member.ws, obj);
    }
  };

  const incrementJoinFailure = (ip) => {
    const now = nowMs();
    const rec = joinFailures.get(ip);
    if (!rec || now - rec.since > JOIN_FAIL_WINDOW_MS) {
      joinFailures.set(ip, { count: 1, since: now });
      return;
    }
    rec.count += 1;
  };

  const joinFailBlocked = (ip) => {
    const now = nowMs();
    const rec = joinFailures.get(ip);
    if (!rec) return false;
    if (now - rec.since > JOIN_FAIL_WINDOW_MS) {
      joinFailures.delete(ip);
      return false;
    }
    return rec.count >= JOIN_FAIL_LIMIT;
  };

  const kickMember = (room, member, code, reason) => {
    if (!room.members.has(member.sid)) return;
    room.members.delete(member.sid);
    room.votes.delete(member.sid);
    const conn = member.conn;
    if (conn) {
      conn.sid = null;
      conn.room = null;
    }
    sendJson(member.ws, { type: 'error', code: 'ip-banned', message: reason });
    try {
      member.ws.close(code, 'removed');
    } catch {
      // ignore
    }
    broadcast(room, { type: 'member-left', sid: member.sid, reason }, null);
    checkVote(room);
  };

  const wipeRoom = (room, reason) => {
    room.epoch += 1;
    room.votes.clear();
    persist();
    broadcast(room, { type: 'history-wipe', epoch: room.epoch, reason });
    broadcast(room, { type: 'vote-update', votes: 0, needed: neededVotes(room), total: room.members.size });
  };

  const neededVotes = (room) => Math.max(1, Math.ceil(room.members.size / 3));

  const checkVote = (room) => {
    if (room.members.size === 0) return;
    const needed = neededVotes(room);
    const votes = [...room.votes].filter((sid) => room.members.has(sid)).length;
    if (votes >= needed) {
      wipeRoom(room, 'vote');
      return;
    }
    broadcast(room, { type: 'vote-update', votes, needed, total: room.members.size });
  };

  const applyIpBansToMembers = (room) => {
    if (!room.ipBanEnabled) return;
    for (const member of [...room.members.values()]) {
      if (isIpBanned(room, member.ip)) kickMember(room, member, 4009, '你的 IP 已被管理员禁止进入该房间');
    }
  };

  const adminAllowed = (conn, room) => {
    if (!conn.sid || !room || !room.admins.has(conn.sid)) {
      fail(conn.ws, 'admin-required', '需要管理员权限');
      return false;
    }
    return true;
  };

  const handleCreate = (conn, msg) => {
    const tag = String(msg.tag || '');
    if (!HEX64_RE.test(tag)) return fail(conn.ws, 'invalid-room', '无效的房间');
    if (rooms.has(tag)) return fail(conn.ws, 'room-exists', '房间已存在');
    if (rooms.size >= MAX_ROOMS) return fail(conn.ws, 'too-many-rooms', '服务器房间数量已达上限');
    if (!validProfile(msg.profile)) return fail(conn.ws, 'invalid-profile', '成员资料无效');
    if (
      !HEX32_RE.test(String(msg.adminSalt1)) ||
      !HEX64_RE.test(String(msg.adminKey1Hash)) ||
      !HEX32_RE.test(String(msg.adminSalt2)) ||
      !HEX64_RE.test(String(msg.adminKey2Hash))
    ) {
      return fail(conn.ws, 'invalid-admin-keys', '管理员密钥数据无效');
    }
    let joinKeyRequired = false;
    let joinKeySalt = null;
    let joinKeyHash = null;
    if (msg.joinKey && typeof msg.joinKey === 'object' && msg.joinKey.required) {
      if (!HEX32_RE.test(String(msg.joinKey.salt)) || !HEX64_RE.test(String(msg.joinKey.hash))) {
        return fail(conn.ws, 'invalid-join-key', '加入密钥数据无效');
      }
      joinKeyRequired = true;
      joinKeySalt = msg.joinKey.salt;
      joinKeyHash = msg.joinKey.hash;
    }
    const room = {
      tag,
      createdAt: nowMs(),
      adminSalt1: msg.adminSalt1,
      adminKey1Hash: msg.adminKey1Hash,
      adminSalt2: msg.adminSalt2,
      adminKey2Hash: msg.adminKey2Hash,
      joinKeyRequired,
      joinKeySalt,
      joinKeyHash,
      adminKeepHistory: true,
      ipBanEnabled: false,
      chatWatermark: 'off',
      onionOnly: false,
      ipBans: [],
      epoch: 1,
      admins: new Set(),
      members: new Map(),
      votes: new Set(),
    };
    rooms.set(tag, room);
    const member = {
      sid: msg.profile.sid,
      profile: msg.profile,
      ip: conn.ip,
      ws: conn.ws,
      conn,
      onion: msg.onion === true,
    };
    if (room.members.size >= MAX_ROOM_MEMBERS) {
      rooms.delete(tag);
      return fail(conn.ws, 'room-full', '房间已满');
    }
    room.members.set(member.sid, member);
    room.admins.add(member.sid);
    conn.sid = member.sid;
    conn.room = room;
    persist();
    send(conn.ws, {
      type: 'joined',
      created: true,
      room: roomView(room),
      self: { sid: member.sid, isAdmin: true, onion: member.onion },
      members: [memberView(member, room)],
    });
    if (debug) console.log(`[room-hub] created ${tag.slice(0, 12)}…`);
  };

  const handleJoin = (conn, msg) => {
    const tag = String(msg.tag || '');
    if (!HEX64_RE.test(tag)) return fail(conn.ws, 'invalid-room', '无效的房间');
    if (!validProfile(msg.profile)) return fail(conn.ws, 'invalid-profile', '成员资料无效');
    if (joinFailBlocked(conn.ip)) return fail(conn.ws, 'too-many-attempts', '尝试次数过多，请稍后再试');
    const room = rooms.get(tag);
    if (!room) {
      incrementJoinFailure(conn.ip);
      return fail(conn.ws, 'room-not-found', '房间不存在或房间口令错误');
    }
    if (room.members.has(msg.profile.sid)) return fail(conn.ws, 'duplicate-sid', '会话 ID 冲突，请重试');
    if (room.members.size >= MAX_ROOM_MEMBERS) return fail(conn.ws, 'room-full', '房间人数已达上限');
    if (isIpBanned(room, conn.ip)) return fail(conn.ws, 'ip-banned', '你的 IP 已被管理员禁止进入该房间');
    if (room.joinKeyRequired) {
      if (typeof msg.joinKey !== 'string' || !msg.joinKey || !room.joinKeySalt || !room.joinKeyHash) {
        incrementJoinFailure(conn.ip);
        return fail(conn.ws, 'join-key-required', '进入该房间需要加入密钥');
      }
      const h = hashSecretForHub(msg.joinKey, room.joinKeySalt);
      if (!timingSafeHexEqual(h, room.joinKeyHash)) {
        incrementJoinFailure(conn.ip);
        return fail(conn.ws, 'join-key-invalid', '加入密钥错误');
      }
    }
    const member = {
      sid: msg.profile.sid,
      profile: msg.profile,
      ip: conn.ip,
      ws: conn.ws,
      conn,
      onion: msg.onion === true,
    };
    room.members.set(member.sid, member);
    conn.sid = member.sid;
    conn.room = room;
    if (conn.joinFailureSinceJoin) clearJoinFailure(conn.ip);
    send(conn.ws, {
      type: 'joined',
      created: false,
      room: roomView(room),
      self: { sid: member.sid, isAdmin: room.admins.has(member.sid), onion: member.onion },
      members: [...room.members.values()].map((m) => memberView(m, room)),
    });
    broadcast(room, { type: 'member-joined', member: memberView(member, room) }, member.sid);
    broadcast(room, { type: 'vote-update', votes: room.votes.size, needed: neededVotes(room), total: room.members.size }, member.sid);
    if (debug) console.log(`[room-hub] joined ${tag.slice(0, 12)}… members=${room.members.size}`);
  };

  const clearJoinFailure = (ip) => joinFailures.delete(ip);

  const handleMessage = (conn, msg) => {
    const op = msg.op;
    if (op === 'ping') return sendJson(conn.ws, { type: 'pong' });
    if (op === 'create') return handleCreate(conn, msg);
    if (op === 'join') return handleJoin(conn, msg);
    const room = conn.room;
    if (!room || !conn.sid) return fail(conn.ws, 'not-joined', '尚未加入房间');
    const member = room.members.get(conn.sid);
    if (!member) return fail(conn.ws, 'not-joined', '尚未加入房间');

    if (op === 'admin-claim') {
      const key = String(msg.key1 ?? '');
      if (!key || key.length > 256) return fail(conn.ws, 'invalid-admin-key', '管理员密钥错误');
      const h = hashSecretForHub(key, room.adminSalt1);
      if (!timingSafeHexEqual(h, room.adminKey1Hash)) return fail(conn.ws, 'invalid-admin-key', '管理员密钥错误');
      const wasAdmin = room.admins.has(member.sid);
      room.admins.add(member.sid);
      sendJson(conn.ws, { type: 'admin-claim-result', ok: true, isAdmin: true });
      if (!wasAdmin) broadcast(room, { type: 'admin-granted', sid: member.sid });
      return;
    }

    if (op === 'admin-key2') {
      if (!adminAllowed(conn, room)) return;
      const key = String(msg.key2 ?? '');
      if (!key || key.length > 256) return fail(conn.ws, 'invalid-admin-key', '密钥 2 错误');
      const h = hashSecretForHub(key, room.adminSalt2);
      if (!timingSafeHexEqual(h, room.adminKey2Hash)) return fail(conn.ws, 'invalid-admin-key', '密钥 2 错误');
      wipeRoom(room, 'admin-key2');
      return;
    }

    if (op === 'vote-wipe') {
      if (room.votes.has(member.sid)) {
        sendJson(conn.ws, { type: 'vote-update', votes: room.votes.size, needed: neededVotes(room), total: room.members.size, alreadyVoted: true });
        return;
      }
      room.votes.add(member.sid);
      sendJson(conn.ws, { type: 'vote-recorded' });
      checkVote(room);
      return;
    }

    if (op === 'set-admin-keep') {
      if (!adminAllowed(conn, room)) return;
      room.adminKeepHistory = Boolean(msg.enabled);
      persist();
      broadcast(room, { type: 'room-config', ...roomView(room) });
      return;
    }

    if (op === 'set-join-key') {
      if (!adminAllowed(conn, room)) return;
      if (msg.enabled) {
        if (msg.salt !== undefined || msg.hash !== undefined) {
          if (!HEX32_RE.test(String(msg.salt)) || !HEX64_RE.test(String(msg.hash))) {
            return fail(conn.ws, 'invalid-join-key', '加入密钥数据无效');
          }
          room.joinKeySalt = msg.salt;
          room.joinKeyHash = msg.hash;
        } else if (!room.joinKeyHash || !room.joinKeySalt) {
          return fail(conn.ws, 'invalid-join-key', '需要提供新的加入密钥');
        }
        room.joinKeyRequired = true;
      } else {
        room.joinKeyRequired = false;
        room.joinKeySalt = null;
        room.joinKeyHash = null;
      }
      persist();
      broadcast(room, { type: 'room-config', ...roomView(room) });
      sendJson(conn.ws, { type: 'join-key-result', ok: true, joinKeyRequired: room.joinKeyRequired });
      return;
    }

    if (op === 'set-chat-watermark') {
      if (!adminAllowed(conn, room)) return;
      if (!['off', 'session', 'network'].includes(msg.mode)) return fail(conn.ws, 'invalid-watermark', '水印模式无效');
      room.chatWatermark = msg.mode;
      persist();
      broadcast(room, { type: 'room-config', ...roomView(room) });
      return;
    }

    if (op === 'set-onion-only') {
      if (!adminAllowed(conn, room)) return;
      room.onionOnly = Boolean(msg.enabled);
      persist();
      broadcast(room, { type: 'room-config', ...roomView(room) });
      return;
    }

    if (op === 'set-ip-ban-enabled') {
      if (!adminAllowed(conn, room)) return;
      room.ipBanEnabled = Boolean(msg.enabled);
      persist();
      broadcast(room, { type: 'room-config', ...roomView(room) });
      if (room.ipBanEnabled) applyIpBansToMembers(room);
      return;
    }

    if (op === 'ban-ip') {
      if (!adminAllowed(conn, room)) return;
      const parsed = validateBanEntry(msg.ip);
      if (!parsed.ok) return fail(conn.ws, 'invalid-ip', parsed.message);
      if (parsed.ip === normalizeIp(conn.ip) || isIpBanned(room, conn.ip)) {
        return fail(conn.ws, 'self-ban', '不能封禁管理员自己当前的 IP');
      }
      if (room.ipBans.length >= MAX_BAN_ENTRIES && !room.ipBans.includes(parsed.entry)) {
        return fail(conn.ws, 'ban-list-full', 'IP 封禁列表已满');
      }
      if (!room.ipBans.includes(parsed.entry)) room.ipBans.push(parsed.entry);
      persist();
      if (room.ipBanEnabled) applyIpBansToMembers(room);
      sendJson(conn.ws, { type: 'ip-bans', enabled: room.ipBanEnabled, bans: room.ipBans.slice() });
      return;
    }

    if (op === 'unban-ip') {
      if (!adminAllowed(conn, room)) return;
      const parsed = validateBanEntry(msg.ip);
      if (!parsed.ok) return fail(conn.ws, 'invalid-ip', parsed.message);
      const idx = room.ipBans.indexOf(parsed.entry);
      if (idx !== -1) room.ipBans.splice(idx, 1);
      persist();
      sendJson(conn.ws, { type: 'ip-bans', enabled: room.ipBanEnabled, bans: room.ipBans.slice() });
      return;
    }

    if (op === 'ban-member') {
      if (!adminAllowed(conn, room)) return;
      const target = room.members.get(String(msg.sid || ''));
      if (!target) return fail(conn.ws, 'member-not-found', '成员不在线');
      if (normalizeIp(target.ip) === normalizeIp(conn.ip)) {
        return fail(conn.ws, 'self-ban', '不能封禁管理员自己当前的 IP');
      }
      const parsed = validateBanEntry(target.ip);
      if (!parsed.ok) return fail(conn.ws, 'invalid-ip', '无法识别该成员的 IP');
      if (room.ipBans.length >= MAX_BAN_ENTRIES && !room.ipBans.includes(parsed.entry)) {
        return fail(conn.ws, 'ban-list-full', 'IP 封禁列表已满');
      }
      if (!room.ipBans.includes(parsed.entry)) room.ipBans.push(parsed.entry);
      persist();
      sendJson(conn.ws, { type: 'ip-bans', enabled: room.ipBanEnabled, bans: room.ipBans.slice() });
      if (room.ipBanEnabled) applyIpBansToMembers(room);
      return;
    }

    if (op === 'list-ip-bans') {
      if (!adminAllowed(conn, room)) return;
      sendJson(conn.ws, { type: 'ip-bans', enabled: room.ipBanEnabled, bans: room.ipBans.slice() });
      return;
    }

    if (op === 'e2e') {
      if (room.onionOnly && !member.onion) {
        return fail(conn.ws, 'onion-required', '管理员已开启仅限洋葱网络聊天，请通过 Tor/SOCKS5 连接后再发送');
      }
      const to = String(msg.to || '');
      if (!SID_RE.test(to)) return fail(conn.ws, 'invalid-target', '目标成员无效');
      const payload = msg.payload;
      if (!payload || typeof payload !== 'object' || typeof payload.type !== 'string') {
        return fail(conn.ws, 'invalid-payload', '密文负载无效');
      }
      const serialized = JSON.stringify(payload);
      if (serialized.length > MAX_E2E_PAYLOAD) return fail(conn.ws, 'payload-too-large', '密文负载过大');
      const target = room.members.get(to);
      if (!target) return fail(conn.ws, 'member-not-found', '成员不在线');
      sendJson(target.ws, { type: 'e2e', from: member.sid, to, payload });
      return;
    }

    if (op === 'leave') {
      room.members.delete(member.sid);
      room.votes.delete(member.sid);
      conn.sid = null;
      conn.room = null;
      sendJson(conn.ws, { type: 'left' });
      broadcast(room, { type: 'member-left', sid: member.sid, reason: 'left' }, null);
      checkVote(room);
      conn.ws.close(1000, 'left');
      return;
    }

    fail(conn.ws, 'unknown-op', '未知操作');
  };

  const onConnection = (ws, req) => {
    if (closed) return ws.terminate();
    const ip = normalizeIp(req.socket.remoteAddress || '');
    if (conns.size >= maxConnections || (ipConnCounts.get(ip) || 0) >= maxConnectionsPerIp) {
      sendJson(ws, { type: 'error', code: 'too-many-connections', message: '连接数过多' });
      try {
        ws.close(4029, 'too many connections');
      } catch {
        // ignore
      }
      return;
    }
    const conn = { ws, ip, sid: null, room: null, messageWindow: [], joinFailureSinceJoin: false };
    conns.add(conn);
    ipConnCounts.set(ip, (ipConnCounts.get(ip) || 0) + 1);

    ws.on('message', (data, isBinary) => {
      if (isBinary) return fail(ws, 'invalid-message', '房间控制通道只接受 JSON');
      const text = typeof data === 'string' ? data : data.toString('utf8');
      const now = nowMs();
      conn.messageWindow = conn.messageWindow.filter((t) => now - t < 10_000);
      if (conn.messageWindow.length >= 400) {
        fail(ws, 'rate-limited', '消息过于频繁');
        try {
          ws.close(4029, 'rate limited');
        } catch {
          // ignore
        }
        return;
      }
      conn.messageWindow.push(now);
      const msg = parseJsonMessage(text);
      if (!msg) return fail(ws, 'invalid-json', '消息格式错误');
      try {
        handleMessage(conn, msg);
      } catch (err) {
        console.error(`[room-hub] handleMessage: ${err.message}`);
        fail(ws, 'internal', '服务器处理失败');
      }
    });

    ws.on('close', () => {
      conns.delete(conn);
      const count = (ipConnCounts.get(ip) || 1) - 1;
      if (count <= 0) ipConnCounts.delete(ip);
      else ipConnCounts.set(ip, count);
      const room = conn.room;
      const sid = conn.sid;
      if (room && sid && room.members.has(sid)) {
        room.members.delete(sid);
        room.votes.delete(sid);
        conn.sid = null;
        conn.room = null;
        broadcast(room, { type: 'member-left', sid, reason: 'disconnected' });
        checkVote(room);
      }
    });

    ws.on('error', () => {});
    ws.on('pong', () => {
      conn.alive = true;
    });
    conn.alive = true;
  };

  const requestAllowed = (req) => {
    const origin = req.headers.origin;
    if (!origin) return true;
    return originAllow.has(origin);
  };

  const attach = (targetServer) => {
    if (wss) return;
    wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });
    targetServer.on('upgrade', (req, socket, head) => {
      let pathname;
      try {
        pathname = new URL(req.url, 'http://localhost').pathname;
      } catch {
        return;
      }
      if (pathname !== hubPath) return;
      if (!requestAllowed(req)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });
    wss.on('connection', onConnection);
    wss.on('error', () => {});
    server = targetServer;
  };

  if (server) {
    attach(server);
  } else if (port !== null) {
    ownServer = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, service: 'whalelink-room-hub', rooms: rooms.size, connections: conns.size }));
      } else {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'not found' }));
      }
    });
    attach(ownServer);
    ownServer.listen(port, host);
  }

  const heartbeat = setInterval(() => {
    for (const conn of conns) {
      if (conn.ws.readyState !== 1) continue;
      if (conn.alive === false) {
        try {
          conn.ws.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      conn.alive = false;
      try {
        conn.ws.ping();
      } catch {
        // ignore
      }
    }
  }, 30_000);
  heartbeat.unref?.();

  return {
    rooms,
    conns,
    get server() {
      return ownServer || server;
    },
    get wss() {
      return wss;
    },
    path: hubPath,
    url(hostOverride) {
      const srv = ownServer || server;
      const addr = srv?.address?.();
      const portNum = addr && typeof addr === 'object' ? addr.port : port;
      const isTls = Boolean(srv && srv instanceof https.Server);
      return `${isTls ? 'wss' : 'ws'}://${hostOverride || host}:${portNum}${hubPath}`;
    },
    close() {
      closed = true;
      clearInterval(heartbeat);
      for (const conn of [...conns]) {
        try {
          conn.ws.close(1001, 'server shutting down');
        } catch {
          // ignore
        }
      }
      try {
        wss?.close();
      } catch {
        // ignore
      }
      if (ownServer) {
        return new Promise((resolve) => ownServer.close(() => resolve()));
      }
      return Promise.resolve();
    },
    roomCount() {
      return rooms.size;
    },
  };
}

export default createRoomHub;
