// src/server.js — 本地守护进程：静态页面 + WebSocket 桥 + 文件上传 + 一个 P2P 房间节点

import http from 'node:http';
import { networkInterfaces } from 'node:os';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import HyperDHT from 'hyperdht';
import { RoomNode, validateRoom, sanitizeNick, normalizeRoom } from './room.js';
import { V3Client } from './v3/client.js';
import { sanitizeFileName, deleteManagedFile } from './v3/files.js';
import {
  validateRoomName as validateV3RoomName,
  normalizeRoomName as normalizeV3RoomName,
  sanitizeNick as sanitizeV3Nick,
  generateAnonymousNick,
} from './v3/crypto.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const MAX_UPLOAD_BYTES = 512 * 1024 * 1024; // 与 RoomNode 文件上限一致
const MAX_CONCURRENT_UPLOADS = 4;
const MAX_LOCAL_CLIENTS = 32;
const UPLOAD_TTL_MS = 60 * 60 * 1000;
const SESSION_TOKEN = crypto.randomBytes(32).toString('hex');
const V3_ACTIVE_FILE_STATUSES = new Set(['offering', 'offered', 'accepted', 'sending', 'receiving']);

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/chat-pattern.js': ['chat-pattern.js', 'text/javascript; charset=utf-8'],
};

function localChatLabel() {
  try {
    const interfaces = Object.values(networkInterfaces()).flat().filter((i) => i && !i.internal);
    const nic = interfaces.find((i) => i.family === 'IPv4') || interfaces[0];
    const mac = nic?.mac && !/^00(:00){5}$/.test(nic.mac) ? nic.mac : '?';
    return `${nic?.address || '?'}|${mac}`;
  } catch {
    return '?|?';
  }
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function loadOrCreateSeed(dataDir) {
  const file = path.join(dataDir, 'identity.json');
  if (fs.existsSync(file)) {
    try {
      const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
      const seed = Buffer.from(obj.seed, 'hex');
      if (seed.length === 32) return seed;
    } catch {
      /* fallthrough: regenerate */
    }
  }
  const seed = crypto.randomBytes(32);
  fs.writeFileSync(file, JSON.stringify({ seed: seed.toString('hex'), createdAt: new Date().toISOString() }, null, 2));
  return seed;
}

export async function createWhaleLinkServer({
  port = 8787,
  host = '127.0.0.1',
  dataDir = path.join(PROJECT_ROOT, 'data'),
  downloadsDir = path.join(PROJECT_ROOT, 'downloads'),
  bootstrap,
  relays,
  hubUrl = process.env.WHALELINK_HUB || 'ws://127.0.0.1:8788/room',
  publicDir = path.join(PROJECT_ROOT, 'public'),
} = {}) {
  dataDir = path.resolve(dataDir);
  downloadsDir = path.resolve(downloadsDir);
  const uploadsDir = path.join(dataDir, 'uploads');
  const v3UploadsDir = path.join(dataDir, 'v3-uploads');
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.mkdir(uploadsDir, { recursive: true });
  await fsp.mkdir(v3UploadsDir, { recursive: true });
  await fsp.mkdir(downloadsDir, { recursive: true });
  // v3 暂存区只存放本机浏览器上传的临时副本；启动时清掉上一次异常退出留下的文件。
  for (const entry of fs.readdirSync(v3UploadsDir)) {
    try {
      fs.rmSync(path.join(v3UploadsDir, entry), { force: true });
    } catch {
      /* ignore */
    }
  }

  const seed = loadOrCreateSeed(dataDir);
  const peerId = HyperDHT.keyPair(seed).publicKey.toString('hex');
  const defaultNick = `whale-${peerId.slice(0, 4)}`;

  // ---------- 运行时状态 ----------
  let room = null; // RoomNode（v2）
  let v3 = null; // V3Client（v3 安全房间；同一时刻只允许一个模式）
  // 管理员离开/断线后保留在本机内存里的历史（不落盘）；epoch 变化时立即作废。
  let retainedAdminHistory = null; // { room, epoch, items }
  let activeNick = defaultNick;
  let activePassphrase = null; // 当前房间口令（内存中，不落盘）
  let joining = false;
  const uploads = new Map(); // v2 uploadId -> meta
  const v3Uploads = new Map(); // v3 uploadId -> meta
  const clients = new Set(); // ws clients
  let actualPort = 0;
  let uploading = 0;
  const allowedHostNames = new Set(['127.0.0.1', 'localhost', '::1']);
  if (host && host !== '0.0.0.0' && host !== '::') allowedHostNames.add(host.replace(/^\[|\]$/g, ''));

  // 本地页面会拿到随机 token；这挡住恶意网页的 CSRF / DNS rebinding。
  function isAllowedHost(req) {
    try {
      const u = new URL(`http://${req.headers.host || ''}`);
      const name = u.hostname.replace(/^\[|\]$/g, '');
      return actualPort > 0 && allowedHostNames.has(name) && Number(u.port || 80) === actualPort;
    } catch {
      return false;
    }
  }

  function isAllowedOrigin(req) {
    if (!req.headers.origin) return true;
    try {
      const u = new URL(req.headers.origin);
      return (
        u.protocol === 'http:' &&
        actualPort > 0 &&
        allowedHostNames.has(u.hostname.replace(/^\[|\]$/g, '')) &&
        Number(u.port || 80) === actualPort
      );
    } catch {
      return false;
    }
  }

  function tokenMatches(req, url, allowQuery) {
    const given = req.headers['x-whalelink-token'] || (allowQuery ? url.searchParams.get('token') : '');
    if (typeof given !== 'string' || given.length !== SESSION_TOKEN.length) return false;
    return crypto.timingSafeEqual(Buffer.from(given, 'utf8'), Buffer.from(SESSION_TOKEN, 'utf8'));
  }

  function requestAllowed(req, url, { allowQueryToken = false } = {}) {
    return isAllowedHost(req) && isAllowedOrigin(req) && tokenMatches(req, url, allowQueryToken);
  }

  function currentState() {
    if (v3 && v3.joined) {
      const vs = v3.publicState();
      return {
        event: 'state',
        mode: 'v3',
        peerId: '',
        defaultNick,
        nick: v3.nick,
        joined: true,
        room: v3.roomName,
        hubUrl: v3.hubUrl,
        v3: vs,
        peers: [],
        relays: [],
        downloadsDir,
      };
    }
    const joined = !!(room && room.joined);
    return {
      event: 'state',
      mode: room ? 'v2' : null,
      peerId,
      defaultNick,
      nick: activeNick,
      joined,
      room: joined ? room.roomName : null,
      peers: joined ? room.listPeers() : [],
      relays: joined ? room.relayStates() : [],
      hubUrl,
      downloadsDir,
    };
  }

  function broadcast(obj) {
    const text = JSON.stringify(obj);
    for (const ws of clients) {
      if (ws.readyState === 1) {
        try {
          ws.send(text);
        } catch {
          /* ignore */
        }
      }
    }
  }

  function sendTo(ws, obj) {
    if (ws.readyState === 1) {
      try {
        ws.send(JSON.stringify(obj));
      } catch {
        /* ignore */
      }
    }
  }

  function broadcastState() {
    broadcast(currentState());
  }

  function findUploadByOfferId(offerId) {
    for (const meta of uploads.values()) {
      if (meta.offerId === offerId) return meta;
    }
    return null;
  }

  function cleanupUpload(meta) {
    if (!meta || meta.cleaned) return;
    meta.cleaned = true;
    uploads.delete(meta.uploadId);
    try {
      fs.unlinkSync(meta.path);
    } catch {
      /* ignore */
    }
  }

  function cleanupAllUploads() {
    for (const meta of [...uploads.values()]) cleanupUpload(meta);
  }

  function cleanupV3Upload(meta) {
    if (!meta || meta.cleaned) return;
    meta.cleaned = true;
    v3Uploads.delete(meta.uploadId);
    try {
      if (meta.path) fs.unlinkSync(meta.path);
    } catch {
      /* ignore */
    }
  }

  function cleanupAllV3Uploads() {
    for (const meta of [...v3Uploads.values()]) cleanupV3Upload(meta);
  }

  function cleanupV3StagingDir() {
    cleanupAllV3Uploads();
    for (const entry of fs.readdirSync(v3UploadsDir)) {
      try {
        fs.rmSync(path.join(v3UploadsDir, entry), { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  function settleOutbound(offerId, peerIdOfPeer) {
    const meta = findUploadByOfferId(offerId);
    if (!meta) return;
    meta.settled.add(peerIdOfPeer);
    if (meta.remaining) {
      meta.remaining.delete(peerIdOfPeer);
      if (meta.remaining.size === 0) cleanupUpload(meta);
    }
  }

  // ---------- RoomNode 事件 → 浏览器 ----------

  function attachRoomEvents(node) {
    node.on('error', (e) => {
      console.error('[room error]', e?.message || e);
      broadcast({ event: 'error', message: e?.message || '房间出错' });
    });
    node.on('peer', (data) => {
      broadcast({ event: 'peer', ...data });
      broadcastState();
    });
    node.on('peer-leave', (data) => {
      broadcast({ event: 'peer-leave', ...data });
      broadcastState();
    });
    node.on('relays', () => broadcastState());
    node.on('chat', (data) => broadcast({ event: 'chat', ...data }));
    node.on('file-offer', (data) => broadcast({ event: 'file-offer', ...data }));
    node.on('file-offered', (data) => {
      const meta = findUploadByOfferId(data.offerId);
      broadcast({ event: 'file-offered', ...data, uploadId: meta?.uploadId });
      if (meta) {
        meta.remaining = new Set(data.recipients.map((r) => r.peerId));
        meta.offerSent = true;
        // 处理在 file-offered 之前就已到达的结果（极快拒绝/断开）
        for (const p of meta.settled) meta.remaining.delete(p);
        if (meta.remaining.size === 0) cleanupUpload(meta);
      }
    });
    node.on('file-accepted', (data) => broadcast({ event: 'file-accepted', ...data }));
    node.on('file-progress', (data) => broadcast({ event: 'file-progress', ...data }));
    node.on('file-rejected', (data) => {
      broadcast({ event: 'file-rejected', ...data });
      if (data.direction === 'out') settleOutbound(data.offerId, data.peerId);
    });
    node.on('file-done', (data) => {
      broadcast({ event: 'file-done', ...data });
      if (data.direction === 'out') settleOutbound(data.offerId, data.peerId);
    });
  }

  // ---------- v3 事件 → 浏览器 ----------

  function snapshotAdminHistory(client) {
    if (!client || !client.isAdmin || !client.room?.adminKeepHistory) return null;
    const items = [];
    for (const m of Array.isArray(client.history) ? client.history : []) {
      if (!m) continue;
      if (m.kind === 'file') {
        if (typeof m.fileId !== 'string') continue;
        let status = typeof m.status === 'string' && m.status ? m.status : 'interrupted';
        if (V3_ACTIVE_FILE_STATUSES.has(status)) status = 'interrupted';
        items.push({
          kind: 'file',
          id: typeof m.id === 'string' ? m.id : undefined,
          fileId: m.fileId,
          from: typeof m.from === 'string' ? m.from : '',
          nick: m.nick || '匿名',
          peerNick: m.peerNick ? m.peerNick : '',
          peerSid: typeof m.peerSid === 'string' ? m.peerSid : '',
          mine: !!m.mine,
          direction: m.direction === 'out' ? 'out' : 'in',
          name: typeof m.name === 'string' ? m.name : 'file.bin',
          size: Number(m.size) || 0,
          mime: typeof m.mime === 'string' ? m.mime : 'application/octet-stream',
          sha256: typeof m.sha256 === 'string' ? m.sha256 : '',
          ts: m.ts,
          status,
        });
        continue;
      }
      if (typeof m.text !== 'string' || m.text.length === 0) continue;
      items.push({
        id: typeof m.id === 'string' ? m.id : undefined,
        from: typeof m.from === 'string' ? m.from : '',
        nick: m.nick || '匿名',
        text: m.text,
        ts: m.ts,
        mine: !!m.mine,
      });
    }
    if (!items.length) return null;
    const files =
      typeof client.exportManagedFiles === 'function' ? client.exportManagedFiles() : [];
    return { room: client.roomName, epoch: Number(client.epoch) || 1, items, files };
  }

  // 删除保留快照里仍处于本机托管目录、且校验匹配的文件；已移动/改名的文件不碰。
  function deleteRetainedFiles(ret) {
    if (!ret || !Array.isArray(ret.files)) return;
    for (const f of ret.files) {
      if (!f || typeof f.path !== 'string') continue;
      try {
        deleteManagedFile(
          { path: f.path, size: Number(f.size), sha256: String(f.sha256 || '') },
          downloadsDir
        );
      } catch {
        /* ignore */
      }
    }
  }

  function discardRetainedAdminHistory() {
    const ret = retainedAdminHistory;
    retainedAdminHistory = null;
    deleteRetainedFiles(ret);
  }

  function retainAdminHistory(client) {
    if (!client) return;
    const snapshot = snapshotAdminHistory(client);
    if (
      retainedAdminHistory &&
      (!snapshot ||
        retainedAdminHistory.room !== snapshot.room ||
        Number(retainedAdminHistory.epoch) !== Number(snapshot.epoch))
    ) {
      discardRetainedAdminHistory();
    }
    if (snapshot) retainedAdminHistory = snapshot;
    else if (retainedAdminHistory && retainedAdminHistory.room === client.roomName) {
      discardRetainedAdminHistory();
    }
  }

  function clearRetainedAdminHistory() {
    discardRetainedAdminHistory();
  }

  // 只有在本机客户端重新证明管理员身份、且 Hub epoch 没变、保留设置仍开启时，
  // 才把管理员离开前保留的历史放回该客户端（用于它之后手动转发给其他成员）。
  function maybeRestoreRetainedHistory(client) {
    const ret = retainedAdminHistory;
    if (!ret || !client || client !== v3 || !client.joined) return;
    if (
      ret.room !== client.roomName ||
      Number(ret.epoch) !== Number(client.epoch) ||
      client.room?.adminKeepHistory === false
    ) {
      if (ret.room === client.roomName) discardRetainedAdminHistory();
      return;
    }
    if (!client.isAdmin) return;
    try {
      const count = client.restoreAdminHistory(ret.items, ret.files || []);
      retainedAdminHistory = null;
      if (count > 0) {
        broadcast({ event: 'v3-retained-history', items: ret.items, count });
      }
    } catch (e) {
      discardRetainedAdminHistory();
      broadcast({ event: 'v3-error', code: 'restore-history', message: e?.message || '恢复管理员历史失败' });
    }
  }

  function attachV3Events(client) {
    client.on('joined', (state) => {
      if (
        retainedAdminHistory &&
        (retainedAdminHistory.room !== client.roomName ||
          Number(retainedAdminHistory.epoch) !== Number(client.epoch))
      ) {
        discardRetainedAdminHistory();
      }
      broadcast({ event: 'v3-state', state });
      broadcastState();
      maybeRestoreRetainedHistory(client);
    });
    client.on('error', (err) => {
      broadcast({ event: 'v3-error', code: err?.code || 'error', message: err?.message || 'v3 操作失败' });
    });
    client.on('member-joined', (member) => {
      broadcast({ event: 'v3-member-joined', member });
      broadcastState();
    });
    client.on('member-left', (member) => {
      broadcast({ event: 'v3-member-left', ...member });
      broadcastState();
    });
    client.on('peer-ready', (data) => {
      broadcast({ event: 'v3-peer-ready', sid: data.sid, nick: data.nick });
    });
    client.on('chat', (data) => {
      broadcast({ event: 'v3-chat', ...data });
    });
    client.on('history', (data) => {
      broadcast({ event: 'v3-history', ...data });
    });
    client.on('file', (data) => {
      broadcast({ event: 'v3-file', ...data });
    });
    client.on('history-wipe', (data) => {
      discardRetainedAdminHistory();
      broadcast({ event: 'v3-wipe', epoch: data.epoch, reason: data.reason });
      broadcastState();
    });
    client.on('vote-update', (data) => broadcast({ event: 'v3-vote', ...data }));
    client.on('vote-recorded', () => broadcast({ event: 'v3-vote-recorded' }));
    client.on('admin-claim-result', (data) => {
      broadcast({ event: 'v3-admin-claim-result', ...data });
      if (data?.ok) maybeRestoreRetainedHistory(client);
    });
    client.on('admin-granted', (data) => {
      broadcast({ event: 'v3-admin-granted', ...data });
      broadcastState();
      if (data?.sid === client.sid) maybeRestoreRetainedHistory(client);
    });
    client.on('room-config', (config) => {
      if (config && config.adminKeepHistory === false) clearRetainedAdminHistory(client);
      broadcast({ event: 'v3-config', config });
      broadcastState();
    });
    client.on('ip-bans', (data) => broadcast({ event: 'v3-ip-bans', ...data }));
    client.on('join-key-result', (data) => broadcast({ event: 'v3-join-key-result', ...data }));
    client.on('left', (data) => {
      if (data?.keepHistory) retainAdminHistory(client);
      else clearRetainedAdminHistory();
      if (v3 === client) v3 = null;
      cleanupV3StagingDir();
      broadcast({ event: 'v3-left', keepHistory: !!data?.keepHistory, reason: 'left' });
      broadcastState();
    });
    client.on('closed', (data) => {
      if (data?.keepHistory) retainAdminHistory(client);
      else clearRetainedAdminHistory();
      if (v3 === client) v3 = null;
      cleanupV3StagingDir();
      broadcast({ event: 'v3-closed', keepHistory: !!data?.keepHistory });
      broadcastState();
    });
  }

  async function leaveV3(reason = '离开房间', { notify = true, keepHistory = null } = {}) {
    const client = v3;
    if (!client) return { keepHistory: false };
    v3 = null;
    const keep = keepHistory === null ? Boolean(client.isAdmin && client.room?.adminKeepHistory) : !!keepHistory;
    if (keep) retainAdminHistory(client);
    else clearRetainedAdminHistory();
    client.removeAllListeners();
    try {
      await client.leave();
    } catch (e) {
      console.error('[v3 leave]', e?.message || e);
    }
    cleanupV3StagingDir();
    if (notify) {
      broadcast({ event: 'v3-left', keepHistory: keep, reason });
      broadcastState();
    }
    return { keepHistory: keep };
  }

  async function leaveCurrent(reason = '离开房间') {
    // 切换房间/关闭服务时静默离开 v3；界面切换由随后的 state 事件驱动。
    if (v3) await leaveV3(reason, { notify: false });
    const old = room;
    room = null;
    activePassphrase = null;
    cleanupAllUploads();
    if (old) {
      old.removeAllListeners();
      try {
        await old.destroy(reason);
      } catch (e) {
        console.error('[leave]', e?.message || e);
      }
    }
  }

  async function handleJoin(ws, msg) {
    if (joining) {
      sendTo(ws, { event: 'error', message: '正在切换房间，请稍候' });
      return;
    }
    const roomErr = validateRoom(msg.room);
    if (roomErr) {
      sendTo(ws, { event: 'error', message: roomErr });
      return;
    }
    const normalized = normalizeRoom(msg.room);
    const passphrase = String(msg.passphrase ?? '');
    if (passphrase.length > 128) {
      sendTo(ws, { event: 'error', message: '房间口令最多 128 个字符' });
      return;
    }
    const nick = sanitizeNick(msg.nick || defaultNick || activeNick);

    if (
      room &&
      room.joined &&
      room.roomName === normalized &&
      activePassphrase === passphrase &&
      room.nickname === nick
    ) {
      sendTo(ws, currentState());
      return;
    }

    joining = true;
    try {
      await leaveCurrent('切换房间');
      activeNick = nick;
      const node = new RoomNode({
        seed,
        nickname: nick,
        downloadsDir,
        bootstrap,
        relays,
      });
      attachRoomEvents(node);
      room = node;
      activePassphrase = passphrase;
      await node.join({ room: normalized, passphrase });
      broadcastState();
    } catch (e) {
      console.error('[join]', e?.message || e);
      if (room) {
        room.removeAllListeners();
        await room.destroy('加入失败').catch(() => {});
        room = null;
      }
      sendTo(ws, { event: 'error', message: e?.message || '加入房间失败' });
      broadcastState();
    } finally {
      joining = false;
    }
  }

  async function handleV3Create(ws, msg) {
    if (joining) {
      sendTo(ws, { event: 'v3-error', message: '正在切换房间，请稍候' });
      return;
    }
    const roomErr = validateV3RoomName(msg.room);
    if (roomErr) {
      sendTo(ws, { event: 'v3-error', message: roomErr });
      return;
    }
    const passphrase = String(msg.passphrase ?? '');
    if (passphrase.length > 128) {
      sendTo(ws, { event: 'v3-error', message: '房间口令最多 128 个字符' });
      return;
    }
    let nick = sanitizeV3Nick(msg.nick || '');
    if (!nick) nick = generateAnonymousNick();
    const targetHub = msg.hubUrl ? String(msg.hubUrl) : hubUrl;
    joining = true;
    let client = null;
    try {
      await leaveCurrent('切换安全房间');
      client = new V3Client({ hubUrl: targetHub, downloadsDir, stagingDir: v3UploadsDir });
      attachV3Events(client);
      v3 = client;
      const keys = await client.create({
        room: normalizeV3RoomName(msg.room),
        passphrase,
        nick,
        joinKeyRequired: !!msg.joinKeyRequired,
      });
      // 仅向发起创建的本地页面发送一次明文密钥；不写日志、不持久化。
      sendTo(ws, { event: 'v3-created', key1: keys.key1, key2: keys.key2, joinKey: keys.joinKey });
      broadcastState();
    } catch (e) {
      if (client) {
        client.removeAllListeners();
        try {
          client.close();
        } catch {
          /* ignore */
        }
        if (v3 === client) v3 = null;
      }
      sendTo(ws, { event: 'v3-error', message: e?.message || '创建房间失败' });
      broadcastState();
    } finally {
      joining = false;
    }
  }

  async function handleV3Join(ws, msg) {
    if (joining) {
      sendTo(ws, { event: 'v3-error', message: '正在切换房间，请稍候' });
      return;
    }
    const roomErr = validateV3RoomName(msg.room);
    if (roomErr) {
      sendTo(ws, { event: 'v3-error', message: roomErr });
      return;
    }
    const passphrase = String(msg.passphrase ?? '');
    if (passphrase.length > 128) {
      sendTo(ws, { event: 'v3-error', message: '房间口令最多 128 个字符' });
      return;
    }
    let nick = sanitizeV3Nick(msg.nick || '');
    if (!nick) nick = generateAnonymousNick();
    const targetHub = msg.hubUrl ? String(msg.hubUrl) : hubUrl;
    const joinKey = String(msg.joinKey ?? '');
    if (joinKey.length > 512) {
      sendTo(ws, { event: 'v3-error', message: '加入密钥过长' });
      return;
    }
    joining = true;
    let client = null;
    try {
      await leaveCurrent('切换安全房间');
      client = new V3Client({ hubUrl: targetHub, downloadsDir, stagingDir: v3UploadsDir });
      attachV3Events(client);
      v3 = client;
      await client.join({
        room: normalizeV3RoomName(msg.room),
        passphrase,
        nick,
        joinKey,
      });
      broadcastState();
    } catch (e) {
      if (client) {
        client.removeAllListeners();
        try {
          client.close();
        } catch {
          /* ignore */
        }
        if (v3 === client) v3 = null;
      }
      sendTo(ws, { event: 'v3-error', message: e?.message || '加入房间失败' });
      broadcastState();
    } finally {
      joining = false;
    }
  }

  async function handleV3Upload(req, res, url) {
    if (!v3 || !v3.joined) {
      sendJson(res, 409, { error: '请先加入安全房间' });
      req.resume();
      return;
    }
    if (uploading >= MAX_CONCURRENT_UPLOADS) {
      sendJson(res, 429, { error: '同时上传的文件太多，请稍后再试' });
      req.resume();
      return;
    }
    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BYTES) {
      sendJson(res, 413, { error: '文件超过 512 MiB 上限' });
      req.resume();
      return;
    }
    const rawName = url.searchParams.get('name') || 'file';
    const rawMime = url.searchParams.get('mime') || 'application/octet-stream';
    const name = sanitizeFileName(rawName) || 'file.bin';
    const mime =
      String(rawMime).replace(/[\r\n\u0000-\u001f\u007f]/g, '').slice(0, 120) ||
      'application/octet-stream';
    const uploadId = crypto.randomUUID();
    const tmpPath = path.join(v3UploadsDir, `${uploadId}.upload`);
    const hash = crypto.createHash('sha256');
    let size = 0;
    let tooLarge = false;

    const hasher = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length;
        if (size > MAX_UPLOAD_BYTES) {
          tooLarge = true;
          cb(new Error('文件超过 512 MiB 上限'));
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });

    uploading++;
    try {
      await pipeline(req, hasher, fs.createWriteStream(tmpPath, { flags: 'wx' }));
    } catch (e) {
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
      if (!res.writableEnded) {
        sendJson(res, tooLarge ? 413 : 400, { error: tooLarge ? '文件超过 512 MiB 上限' : `上传失败：${e.message}` });
      }
      return;
    } finally {
      uploading--;
    }
    if (!v3 || !v3.joined) {
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
      sendJson(res, 409, { error: '已离开安全房间，上传文件已丢弃' });
      return;
    }
    const meta = {
      uploadId,
      path: tmpPath,
      name,
      mime,
      size,
      sha256: hash.digest('hex'),
      createdAt: Date.now(),
      cleaned: false,
    };
    v3Uploads.set(uploadId, meta);
    sendJson(res, 200, { uploadId, name: meta.name, mime: meta.mime, size, sha256: meta.sha256 });
  }

  async function handleUpload(req, res, url) {
    if (v3 && v3.joined) {
      sendJson(res, 409, { error: 'v3 安全房间请使用 /api/v3/upload' });
      req.resume();
      return;
    }
    if (!room || !room.joined) {
      sendJson(res, 409, { error: '请先加入房间' });
      req.resume();
      return;
    }
    if (room.listPeers().length === 0) {
      sendJson(res, 409, { error: '房间内暂无其他在线成员' });
      req.resume();
      return;
    }
    if (uploading >= MAX_CONCURRENT_UPLOADS) {
      sendJson(res, 429, { error: '同时上传的文件太多，请稍后再试' });
      req.resume();
      return;
    }
    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BYTES) {
      sendJson(res, 413, { error: '文件超过 512 MiB 上限' });
      req.resume();
      return;
    }
    const rawName = url.searchParams.get('name') || 'file';
    const rawMime = url.searchParams.get('mime') || 'application/octet-stream';
    const uploadId = crypto.randomUUID();
    const tmpPath = path.join(uploadsDir, `${uploadId}.part`);
    const hash = crypto.createHash('sha256');
    let size = 0;
    let tooLarge = false;

    const hasher = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length;
        if (size > MAX_UPLOAD_BYTES) {
          tooLarge = true;
          cb(new Error('文件超过 512 MiB 上限'));
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });

    uploading++;
    try {
      await pipeline(req, hasher, fs.createWriteStream(tmpPath));
    } catch (e) {
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
      if (!res.writableEnded) {
        sendJson(res, tooLarge ? 413 : 400, { error: tooLarge ? '文件超过 512 MiB 上限' : `上传失败：${e.message}` });
      }
      return;
    } finally {
      uploading--;
    }

    const meta = {
      uploadId,
      path: tmpPath,
      name: String(rawName).slice(0, 255),
      mime: String(rawMime).slice(0, 120),
      size,
      sha256: hash.digest('hex'),
      offerId: null,
      remaining: null,
      settled: new Set(),
      offerSent: false,
      createdAt: Date.now(),
      cleaned: false,
    };
    uploads.set(uploadId, meta);
    sendJson(res, 200, { uploadId, name: meta.name, size, sha256: meta.sha256 });
  }

  // ---------- HTTP ----------

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (!isAllowedHost(req)) {
        sendJson(res, 403, { error: 'host not allowed' });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v3/chat-watermark') {
        req.resume();
        const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
        if (!local || !requestAllowed(req, url) || req.headers['x-whalelink-consent'] !== 'network') {
          return sendJson(res, 403, { error: 'forbidden' });
        }
        if (!v3?.joined || v3.room?.chatWatermark !== 'network') {
          return sendJson(res, 409, { error: '当前房间未启用网络水印' });
        }
        return sendJson(res, 200, { label: localChatLabel() });
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        if (!requestAllowed(req, url)) {
          sendJson(res, 403, { error: 'forbidden' });
          return;
        }
        sendJson(res, 200, currentState());
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/upload') {
        if (!requestAllowed(req, url)) {
          sendJson(res, 403, { error: 'forbidden' });
          req.resume();
          return;
        }
        await handleUpload(req, res, url);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v3/upload') {
        if (!requestAllowed(req, url)) {
          sendJson(res, 403, { error: 'forbidden' });
          req.resume();
          return;
        }
        await handleV3Upload(req, res, url);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v3/download') {
        if (!requestAllowed(req, url)) {
          sendJson(res, 403, { error: 'forbidden' });
          return;
        }
        if (!v3 || !v3.joined) {
          sendJson(res, 409, { error: '请先加入安全房间' });
          return;
        }
        const entry = v3.getLocalFilePath(String(url.searchParams.get('fileId') || ''));
        if (!entry) {
          sendJson(res, 404, { error: '文件不在托管目录内，或已被移动/修改' });
          return;
        }
        const safeMime =
          String(entry.mime || 'application/octet-stream')
            .replace(/[\r\n\u0000-\u001f\u007f]/g, '')
            .slice(0, 120) || 'application/octet-stream';
        const asciiName = String(entry.name || 'file.bin')
          .replace(/[^\x20-\x7e]/g, '_')
          .replace(/["\\]/g, '_');
        const encodedName = encodeURIComponent(String(entry.name || 'file.bin')).replace(
          /['()*]/g,
          (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
        );
        res.writeHead(200, {
          'Content-Type': safeMime,
          'Content-Length': entry.size,
          'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        const stream = fs.createReadStream(entry.path);
        stream.on('error', () => {
          if (!res.headersSent) sendJson(res, 500, { error: '读取文件失败' });
          else res.destroy();
        });
        stream.pipe(res);
        return;
      }
      if (req.method === 'GET' && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        let data = await fsp.readFile(path.join(publicDir, file));
        if (file === 'index.html') {
          const inject = `<script>window.__WHALELINK_TOKEN__=${JSON.stringify(SESSION_TOKEN)};</script>`;
          data = Buffer.from(data.toString('utf8').replace('</head>', `${inject}</head>`), 'utf8');
        }
        res.writeHead(200, {
          'Content-Type': type,
          'Content-Length': data.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(data);
        return;
      }
      sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      if (!res.headersSent) sendJson(res, 500, { error: e?.message || 'server error' });
      else res.end();
    }
  });

  // ---------- WebSocket ----------

  const wss = new WebSocketServer({
    server: httpServer,
    path: '/ws',
    maxPayload: 1024 * 1024,
    verifyClient: (info, done) => {
      let url;
      try {
        url = new URL(info.req.url, 'http://localhost');
      } catch {
        done(false, 400, 'Bad Request');
        return;
      }
      if (!requestAllowed(info.req, url, { allowQueryToken: true })) {
        done(false, 403, 'Forbidden');
        return;
      }
      done(true);
    },
  });

  wss.on('connection', (ws) => {
    if (clients.size >= MAX_LOCAL_CLIENTS) {
      try { ws.close(1013, 'too many clients'); } catch { /* ignore */ }
      return;
    }
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
    ws.on('error', () => clients.delete(ws));
    ws.on('message', async (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      try {
        switch (msg.op) {
          case 'join':
            await handleJoin(ws, msg);
            break;
          case 'leave':
            if (!joining) {
              if (v3) {
                await leaveV3('离开房间', { notify: true });
              } else {
                await leaveCurrent('离开房间');
                broadcastState();
              }
            }
            break;
          // ---------- v3 安全房间 ----------
          case 'v3-create':
            await handleV3Create(ws, msg);
            break;
          case 'v3-join':
            await handleV3Join(ws, msg);
            break;
          case 'v3-leave':
            if (!joining && v3) await leaveV3('离开房间', { notify: true });
            break;
          case 'v3-chat':
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            v3.sendChat(msg.text);
            break;
          case 'v3-claim-admin':
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            v3.claimAdmin(msg.key1);
            break;
          case 'v3-key2':
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            v3.deleteWithKey2(msg.key2);
            break;
          case 'v3-vote':
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            v3.voteWipe();
            break;
          case 'v3-set-admin-keep':
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            v3.setAdminKeepHistory(!!msg.enabled);
            break;
          case 'v3-join-key-enable': {
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            const key = v3.enableJoinKey();
            sendTo(ws, { event: 'v3-join-key-created', key });
            break;
          }
          case 'v3-join-key-disable':
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            v3.disableJoinKey();
            break;
          case 'v3-set-chat-watermark':
            if (!v3?.joined) throw new Error('请先加入安全房间');
            v3.setChatWatermark(msg.mode);
            break;
          case 'v3-set-onion-only':
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            v3.setOnionOnly(!!msg.enabled);
            break;
          case 'v3-set-ip-ban-enabled':
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            v3.setIpBanEnabled(!!msg.enabled);
            break;
          case 'v3-ban-ip':
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            v3.banIp(msg.ip);
            break;
          case 'v3-unban-ip':
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            v3.unbanIp(msg.ip);
            break;
          case 'v3-ban-member':
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            v3.banMember(msg.sid);
            break;
          case 'v3-list-ip-bans':
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            v3.listIpBans();
            break;
          case 'v3-send-history': {
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            const result = v3.sendHistoryTo(msg.sid);
            sendTo(ws, { event: 'v3-history-sent', ...result });
            break;
          }
          case 'v3-send-file': {
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            const meta = v3Uploads.get(String(msg.uploadId ?? ''));
            if (!meta) {
              sendTo(ws, { event: 'upload-error', uploadId: String(msg.uploadId ?? ''), message: '上传已失效，请重新选择文件' });
              break;
            }
            try {
              const info = v3.offerFile({
                path: meta.path,
                name: meta.name,
                size: meta.size,
                mime: meta.mime,
                sha256: meta.sha256,
                to: String(msg.to ?? msg.sid ?? ''),
              });
              // 暂存文件已交给 V3Client 管理：发送结束/失败/取消时由它删除。
              v3Uploads.delete(meta.uploadId);
              sendTo(ws, { event: 'v3-file-offered', uploadId: meta.uploadId, fileId: info.fileId });
            } catch (e) {
              cleanupV3Upload(meta);
              sendTo(ws, { event: 'upload-error', uploadId: meta.uploadId, message: e?.message || '发送失败' });
            }
            break;
          }
          case 'v3-file-accept':
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            v3.acceptFile(String(msg.fileId ?? ''));
            break;
          case 'v3-file-reject':
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            v3.rejectFile(String(msg.fileId ?? ''));
            break;
          case 'v3-file-cancel':
            if (!v3 || !v3.joined) throw new Error('请先加入安全房间');
            v3.cancelFile(String(msg.fileId ?? ''));
            break;
          case 'chat':
            if (!room || !room.joined) throw new Error('请先加入房间');
            room.sendChat(msg.text);
            break;
          case 'send-file': {
            if (!room || !room.joined) throw new Error('请先加入房间');
            const meta = uploads.get(String(msg.uploadId ?? ''));
            if (!meta) throw new Error('上传已失效，请重新发送');
            if (room.listPeers().length === 0) {
              cleanupUpload(meta);
              sendTo(ws, { event: 'upload-error', uploadId: meta.uploadId, message: '房间内暂无其他在线成员' });
              break;
            }
            const offerId = crypto.randomBytes(4).toString('hex');
            meta.offerId = offerId;
            // 注意：file-offered 事件在 offerFile 内部同步发出，届时通过 offerId 找到 meta
            room
              .offerFile({
                path: meta.path,
                name: meta.name,
                size: meta.size,
                mime: meta.mime,
                sha256: meta.sha256,
                offerId,
              })
              .catch((e) => {
                broadcast({ event: 'upload-error', uploadId: meta.uploadId, message: e?.message || '发送失败' });
                cleanupUpload(meta);
              });
            break;
          }
          case 'accept-file':
            if (!room || !room.joined) throw new Error('请先加入房间');
            room.respondFile(String(msg.peerId ?? ''), String(msg.offerId ?? ''), true);
            break;
          case 'reject-file':
            if (!room || !room.joined) throw new Error('请先加入房间');
            room.respondFile(String(msg.peerId ?? ''), String(msg.offerId ?? ''), false);
            break;
          default:
            break;
        }
      } catch (e) {
        sendTo(ws, { event: 'error', message: e?.message || '操作失败' });
      }
    });
    sendTo(ws, currentState());
  });

  // 定时清理超时未发送的上传临时文件
  const uploadTimer = setInterval(() => {
    const now = Date.now();
    for (const meta of [...uploads.values()]) {
      if (!meta.offerSent && now - meta.createdAt > UPLOAD_TTL_MS) cleanupUpload(meta);
    }
    for (const meta of [...v3Uploads.values()]) {
      if (now - meta.createdAt > UPLOAD_TTL_MS) cleanupV3Upload(meta);
    }
  }, 5 * 60 * 1000);
  if (typeof uploadTimer.unref === 'function') uploadTimer.unref();

  // ---------- 启动 / 关闭 ----------

  await new Promise((resolve, reject) => {
    httpServer.once('error', (e) => {
      if (e.code === 'EADDRINUSE') reject(new Error(`端口 ${port} 已被占用，请用 --port 指定其他端口`));
      else reject(e);
    });
    httpServer.listen(port, host, () => resolve());
  });
  actualPort = httpServer.address().port;

  async function close() {
    clearInterval(uploadTimer);
    for (const ws of clients) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    clients.clear();
    await leaveCurrent('服务关闭');
    cleanupV3StagingDir();
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => httpServer.close(() => resolve()));
  }

  return {
    url: `http://${host}:${actualPort}`,
    port: actualPort,
    peerId,
    defaultNick,
    token: SESSION_TOKEN,
    hubUrl,
    currentState,
    close,
  };
}
