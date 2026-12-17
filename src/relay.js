// src/relay.js — 盲中继服务器：给被防火墙限制 UDP/DHT 的节点提供 TCP/WebSocket（也可 WSS/TLS）
// 转发通道。中继只按 topic 分组并转发二进制密文，不持有房间口令、不能解密 Noise/AES-GCM 载荷。

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { createRoomHub } from './v3/hub.js';

const HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_CLIENTS_PER_TOPIC = 128;
const MAX_TOTAL_CLIENTS = 4096;
const MAX_CLIENTS_PER_IP = 32;
const MAX_INVALID_CONTROL = 10;
const HANDSHAKE_TIMEOUT_MS = 15000;
const MESSAGE_BURST = 400;
const MESSAGE_RATE_PER_MS = 150 / 1000;
const DIAL_BURST = 60;
const DIAL_RATE_PER_MS = 20 / 1000;
const DEBUG = !!process.env.WHALELINK_DEBUG_RELAY;
const dbg = (...args) => { if (DEBUG) console.log('[relay]', ...args); };

function parseOrigins(value) {
  if (!value) return new Set();
  const list = Array.isArray(value) ? value : String(value).split(',');
  return new Set(list.map((s) => s.trim()).filter(Boolean));
}

export async function createRelayServer({
  port = 8788,
  host = '127.0.0.1',
  cert,
  key,
  maxPayload = 4 * 1024 * 1024,
  allowedOrigins = process.env.WHALELINK_RELAY_ORIGINS,
  maxClientsPerIp = MAX_CLIENTS_PER_IP,
  v3Hub = true,
  dataDir = null,
} = {}) {
  const tls = !!(cert && key);
  const originAllowlist = parseOrigins(allowedOrigins);
  const payloadLimit = Math.min(Math.max(Number(maxPayload) || 0, 1024), 8 * 1024 * 1024);
  const server = tls
    ? https.createServer({
        cert: fs.readFileSync(cert),
        key: fs.readFileSync(key),
        minVersion: 'TLSv1.2',
      })
    : http.createServer();
  const ipCounts = new Map();
  let activeConnections = 0;

  const topics = new Map(); // topicHex -> Map(peerIdHex -> ws)

  const countPeers = () => {
    let n = 0;
    for (const group of topics.values()) n += group.size;
    return n;
  };

  server.on('request', (req, res) => {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
      const body = Buffer.from(
        JSON.stringify({ ok: true, service: 'whalelink-relay', topics: topics.size, peers: countPeers() }),
        'utf8'
      );
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      res.end(body);
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  const wss = new WebSocketServer({
    noServer: true,
    path: '/relay',
    maxPayload: payloadLimit,
    verifyClient: (info, done) => {
      const origin = info.req.headers.origin;
      if (origin && !originAllowlist.has(origin)) {
        done(false, 403, 'Origin not allowed');
        return;
      }
      const ip = info.req.socket.remoteAddress || 'unknown';
      if ((ipCounts.get(ip) || 0) >= maxClientsPerIp || activeConnections >= MAX_TOTAL_CLIENTS) {
        done(false, 429, 'Too many connections');
        return;
      }
      done(true);
    },
  });

  const sendJson = (ws, obj) => {
    if (ws && ws.readyState === 1) {
      try {
        ws.send(JSON.stringify(obj));
      } catch {
        /* ignore */
      }
    }
  };

  // 与 /room 共用同一个 HTTP(S) server：各自只处理升级请求，不能用 server 模式的
  // WebSocketServer 自动挂 upgrade（它会把非 /relay 路径直接 400 掉）。
  server.on('upgrade', (req, socket, head) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      return;
    }
    if (pathname !== '/relay') return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws, req) => {
    const ip = req.socket.remoteAddress || 'unknown';
    activeConnections++;
    ipCounts.set(ip, (ipCounts.get(ip) || 0) + 1);
    const state = {
      topic: null,
      peerId: null,
      msgTokens: MESSAGE_BURST,
      msgLast: Date.now(),
      dialTokens: DIAL_BURST,
      dialLast: Date.now(),
      invalid: 0,
    };
    const handshakeTimer = setTimeout(() => {
      if (!state.topic) {
        try { ws.close(4002, 'hello timeout'); } catch { /* ignore */ }
      }
    }, HANDSHAKE_TIMEOUT_MS);
    if (typeof handshakeTimer.unref === 'function') handshakeTimer.unref();

    ws.on('error', () => {
      /* close 统一清理 */
    });

    ws.on('message', (data, isBinary) => {
      // 每条连接的整体消息速率（令牌桶）
      const now = Date.now();
      state.msgTokens = Math.min(MESSAGE_BURST, state.msgTokens + (now - state.msgLast) * MESSAGE_RATE_PER_MS);
      state.msgLast = now;
      if (state.msgTokens < 1) {
        try { ws.close(4008, 'rate limit'); } catch { /* ignore */ }
        return;
      }
      state.msgTokens -= 1;
      // ---------- 未注册：只接受 hello ----------
      if (!state.topic) {
        if (isBinary) return;
        let msg;
        try {
          msg = JSON.parse(data.toString('utf8'));
        } catch {
          return;
        }
        if (
          !msg ||
          msg.type !== 'hello' ||
          !HEX64_RE.test(String(msg.topic)) ||
          !HEX64_RE.test(String(msg.peerId))
        ) {
          sendJson(ws, { type: 'error', message: 'invalid hello' });
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          return;
        }
        let group = topics.get(msg.topic);
        if (!group) {
          group = new Map();
          topics.set(msg.topic, group);
        }
        if (group.size >= MAX_CLIENTS_PER_TOPIC && !group.has(msg.peerId)) {
          sendJson(ws, { type: 'error', message: 'topic full' });
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          return;
        }
        const old = group.get(msg.peerId);
        if (old && old !== ws) {
          try {
            old.close(4001, 'replaced');
          } catch {
            /* ignore */
          }
        }
        state.topic = msg.topic;
        state.peerId = msg.peerId;
        clearTimeout(handshakeTimer);
        group.set(state.peerId, ws);

        const others = [...group.keys()].filter((id) => id !== state.peerId);
        dbg('hello', state.peerId.slice(0, 12), 'topic', state.topic.slice(0, 12), 'others', others.length);
        sendJson(ws, { type: 'peers', peers: others });
        for (const id of others) sendJson(group.get(id), { type: 'peer-joined', peerId: state.peerId });
        return;
      }

      const group = topics.get(state.topic);
      if (!group || group.get(state.peerId) !== ws) return;

      // ---------- JSON 控制：配对 ----------
      if (!isBinary) {
        let msg;
        try {
          msg = JSON.parse(data.toString('utf8'));
        } catch {
          return;
        }
        if (msg && msg.type === 'dial' && HEX64_RE.test(String(msg.target)) && msg.target !== state.peerId) {
          const now = Date.now();
          state.dialTokens = Math.min(DIAL_BURST, state.dialTokens + (now - state.dialLast) * DIAL_RATE_PER_MS);
          state.dialLast = now;
          if (state.dialTokens < 1) {
            try { ws.close(4008, 'rate limit'); } catch { /* ignore */ }
            return;
          }
          state.dialTokens -= 1;
          dbg('dial', state.peerId.slice(0, 12), '->', String(msg.target).slice(0, 12));
          const target = group.get(msg.target);
          if (!target || target.readyState !== 1) {
            sendJson(ws, { type: 'dial-failed', peerId: msg.target });
            return;
          }
          sendJson(ws, { type: 'dial-ok', peerId: msg.target });
          sendJson(target, { type: 'incoming', peerId: state.peerId });
        } else if (++state.invalid > MAX_INVALID_CONTROL) {
          try { ws.close(1008, 'invalid control message'); } catch { /* ignore */ }
        }
        return;
      }

      // ---------- 二进制：前 64 字节是目标 peerId（ascii），其余是端到端密文 ----------
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (buf.length <= 64) { dbg('binary too short', buf.length); return; }
      const targetId = buf.subarray(0, 64).toString('ascii');
      if (!HEX64_RE.test(targetId)) return;
      const target = group.get(targetId);
      dbg('binary', state.peerId.slice(0, 12), '->', targetId.slice(0, 12), 'len', buf.length - 64, 'target?', !!target);
      if (!target || target.readyState !== 1) return;
      const out = Buffer.concat([Buffer.from(state.peerId, 'ascii'), buf.subarray(64)]);
      try {
        target.send(out, { binary: true });
      } catch {
        /* ignore */
      }
    });

    ws.on('close', () => {
      clearTimeout(handshakeTimer);
      activeConnections = Math.max(0, activeConnections - 1);
      const left = (ipCounts.get(ip) || 0) - 1;
      if (left > 0) ipCounts.set(ip, left);
      else ipCounts.delete(ip);
      if (!state.topic) return;
      const group = topics.get(state.topic);
      if (!group) return;
      if (group.get(state.peerId) === ws) {
        group.delete(state.peerId);
        for (const other of group.values()) sendJson(other, { type: 'peer-left', peerId: state.peerId });
        if (group.size === 0) topics.delete(state.topic);
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', (e) => {
      reject(e.code === 'EADDRINUSE' ? new Error(`端口 ${port} 已被占用`) : e);
    });
    server.listen(port, host, () => resolve());
  });
  const actualPort = server.address().port;
  const scheme = tls ? 'wss' : 'ws';
  // URL 里 0.0.0.0 不适合做客户端目标地址，展示/测试通常用 127.0.0.1 或实际域名
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const url = `${scheme}://${displayHost}:${actualPort}/relay`;

  // v3 房间控制面与 /relay 共用监听端口和 TLS 配置，路径为 /room。
  // Hub 只保存密钥哈希/封禁列表/epoch，不保存聊天内容。
  let roomHub = null;
  if (v3Hub) {
    roomHub = createRoomHub({
      server,
      host: displayHost,
      path: '/room',
      dataFile: dataDir ? path.join(dataDir, 'v3-rooms.json') : null,
      allowOrigins: [...originAllowlist],
    });
  }
  const hubUrl = `${scheme}://${displayHost}:${actualPort}/room`;

  async function close() {
    if (roomHub) {
      try {
        await roomHub.close();
      } catch {
        /* ignore */
      }
      roomHub = null;
    }
    for (const group of topics.values()) {
      for (const ws of group.values()) {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }
    }
    topics.clear();
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { url, port: actualPort, host, tls, close, server, hub: roomHub, hubUrl, rooms: roomHub?.rooms || null };
}
