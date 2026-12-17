// src/v3/socks.js — 最小 SOCKS5（无认证）CONNECT 代理，用于经 Tor 的 SOCKS5 端口连接 .onion Hub。
//
// 用法：
//   new V3Client({ hubUrl: 'ws://xxxx.onion/room', proxyUrl: 'socks5://127.0.0.1:9050' })
// 或设置环境变量 WHALELINK_SOCKS5_PROXY=socks5h://127.0.0.1:9050。
// 目标域名始终交给代理解析（适合 .onion）；不支持 SOCKS5 用户名/密码认证。
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';

function parseProxy(proxyUrl) {
  let raw = String(proxyUrl || '').trim();
  if (!raw) throw new Error('SOCKS5 代理地址不能为空');
  if (!/^socks5h?:\/\//i.test(raw)) raw = `socks5://${raw}`;
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('SOCKS5 代理地址格式无效');
  }
  if (u.protocol !== 'socks5:' && u.protocol !== 'socks5h:') {
    throw new Error('仅支持 socks5:// 或 socks5h:// 代理');
  }
  return { host: u.hostname || '127.0.0.1', port: Number(u.port || 1080) };
}

/** 通过 SOCKS5 代理建立到 targetHost:targetPort 的 TCP 连接，返回已连接的 net.Socket。 */
export function socks5Connect(proxyUrl, targetHost, targetPort) {
  const proxy = parseProxy(proxyUrl);
  const hostBuf = Buffer.from(String(targetHost), 'utf8');
  if (!hostBuf.length || hostBuf.length > 255) {
    return Promise.reject(new Error('目标主机名长度无效（1–255 字节）'));
  }
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    socket.setNoDelay(true);
    let buffer = Buffer.alloc(0);
    let stage = 'greeting';
    let settled = false;

    const cleanup = () => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };
    const onError = (err) => fail(new Error(`SOCKS5 代理连接失败：${err.message}`));
    const onClose = () => fail(new Error('SOCKS5 代理在握手完成前关闭了连接'));

    const sendConnect = () => {
      const port = Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]);
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, hostBuf.length]), hostBuf, port]));
      stage = 'connect';
    };

    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 'greeting') {
        if (buffer.length < 2) return;
        if (buffer[0] !== 5 || buffer[1] !== 0) {
          fail(new Error('SOCKS5 代理不接受无认证方式'));
          return;
        }
        buffer = buffer.subarray(2);
        sendConnect();
      }
      if (stage !== 'connect' || buffer.length < 4) return;
      if (buffer[0] !== 5) {
        fail(new Error('SOCKS5 握手响应版本错误'));
        return;
      }
      const rep = buffer[1];
      const atyp = buffer[3];
      if (rep !== 0) {
        const reasons = {
          1: '通用 SOCKS 服务器错误',
          2: '代理规则不允许连接',
          3: '网络不可达',
          4: '主机不可达',
          5: '连接被拒绝',
          6: 'TTL 过期',
          7: '不支持的命令',
          8: '不支持的地址类型',
        };
        fail(new Error(`SOCKS5 CONNECT 失败：${reasons[rep] || rep}`));
        return;
      }
      let total;
      if (atyp === 1) total = 10;
      else if (atyp === 3) {
        if (buffer.length < 5) return;
        total = 7 + buffer[4];
      } else if (atyp === 4) total = 22;
      else {
        fail(new Error('SOCKS5 握手返回了未知地址类型'));
        return;
      }
      if (buffer.length < total) return;
      const leftover = buffer.subarray(total);
      if (settled) return;
      settled = true;
      cleanup();
      if (leftover.length) socket.unshift(leftover);
      resolve(socket);
    };

    socket.on('error', onError);
    socket.on('close', onClose);
    socket.on('data', onData);
    socket.once('connect', () => {
      // 无认证：版本 5，1 种方法，0x00
      socket.write(Buffer.from([5, 1, 0]));
    });
  });
}

class Socks5HttpAgent extends http.Agent {
  constructor(proxyUrl) {
    super({ keepAlive: false });
    this.proxyUrl = proxyUrl;
  }
  createConnection(options, callback) {
    const host = options.host || options.hostname || '127.0.0.1';
    const port = Number(options.port || 80);
    socks5Connect(this.proxyUrl, host, port).then(
      (socket) => callback(null, socket),
      (err) => callback(err)
    );
    return undefined;
  }
}

class Socks5HttpsAgent extends https.Agent {
  constructor(proxyUrl) {
    super({ keepAlive: false });
    this.proxyUrl = proxyUrl;
  }
  createConnection(options, callback) {
    const host = options.host || options.hostname || '127.0.0.1';
    const port = Number(options.port || 443);
    socks5Connect(this.proxyUrl, host, port).then(
      (raw) => {
        const tlsSocket = tls.connect({
          socket: raw,
          servername: options.servername || host,
          rejectUnauthorized: options.rejectUnauthorized !== false,
          ALPNProtocols: ['http/1.1'],
        });
        let done = false;
        const finish = (err) => {
          if (done) return;
          done = true;
          callback(err, err ? undefined : tlsSocket);
        };
        tlsSocket.once('secureConnect', () => finish(null));
        tlsSocket.once('error', (err) => finish(err));
      },
      (err) => callback(err)
    );
    return undefined;
  }
}

/** 创建可交给 ws 的 SOCKS5 Agent：ws 使用 http，wss 使用 https + TLS 校验。 */
export function createSocksAgent(proxyUrl, { secure = false } = {}) {
  return secure ? new Socks5HttpsAgent(proxyUrl) : new Socks5HttpAgent(proxyUrl);
}
