// src/relay-cli.js — 中继服务器命令行入口
// 例：node src/relay-cli.js --port 8788 --host 0.0.0.0
// TLS（推荐给防火墙只放行 TCP/443 的场景）：node src/relay-cli.js --port 443 --host 0.0.0.0 --cert cert.pem --key key.pem

import path from 'node:path';
import { createRelayServer } from './relay.js';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') out.port = Number(argv[++i]);
    else if (a === '--host') out.host = argv[++i];
    else if (a === '--cert') out.cert = path.resolve(argv[++i]);
    else if (a === '--key') out.key = path.resolve(argv[++i]);
    else if (a === '--allow-origin') out.allowedOrigins = argv[++i];
    else if (a === '--data') out.dataDir = path.resolve(argv[++i]);
    else if (a === '--no-v3') out.v3Hub = false;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`WhaleLink Relay — 盲中继服务器（给节点提供 TCP/WSS 绕行通道）

用法: node src/relay-cli.js [选项]

选项:
  --port, -p <n>   监听端口（默认 8788，TLS 场景常配 443）
  --host <ip>      绑定地址（默认 0.0.0.0）
  --cert <pem>     TLS 证书（与 --key 同时提供时启用 wss://）
  --key <pem>      TLS 私钥
  --allow-origin <origins>  允许携带 Origin 头的浏览器来源（逗号分隔；默认拒绝带 Origin 的连接）
  --data <dir>              持久化 v3 房间密钥哈希/封禁列表/epoch（默认仅内存）
  --no-v3                   不挂载 /room v3 房间 Hub
`);
  process.exit(0);
}

const port = Number(args.port ?? process.env.WHALELINK_RELAY_PORT ?? 8788);
const host = args.host ?? process.env.WHALELINK_RELAY_HOST ?? '0.0.0.0';
const cert = args.cert ?? process.env.WHALELINK_RELAY_CERT;
const key = args.key ?? process.env.WHALELINK_RELAY_KEY;

try {
  const relay = await createRelayServer({
    port,
    host,
    cert,
    key,
    allowedOrigins: args.allowedOrigins,
    v3Hub: args.v3Hub !== false,
    dataDir: args.dataDir,
  });
  console.log('WhaleLink 中继已启动');
  console.log(`  WebSocket 地址: ${relay.url}`);
  if (relay.hubUrl) console.log(`  v3 房间 Hub: ${relay.hubUrl}`);
  console.log(`  协议: ${relay.tls ? 'wss (TLS)' : 'ws (未加密，建议放在 TLS 反代后或加 --cert/--key)'}`);
  console.log('  客户端用法: 在节点启动参数中加 --relay <上面的 WebSocket 地址>');
  console.log('  v3 客户端可在界面的“房间 Hub 地址”填入上面的 v3 房间 Hub 地址。');
  console.log('  中继只转发密文，不解密聊天或文件内容。');

  const shutdown = async () => {
    try {
      await relay.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} catch (e) {
  console.error(`中继启动失败: ${e?.message || e}`);
  process.exit(1);
}
