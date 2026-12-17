// src/index.js — 命令行入口
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWhaleLinkServer } from './server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') out.port = Number(argv[++i]);
    else if (a === '--host') out.host = argv[++i];
    else if (a === '--data') out.dataDir = path.resolve(argv[++i]);
    else if (a === '--downloads') out.downloadsDir = path.resolve(argv[++i]);
    else if (a === '--bootstrap') {
      out.bootstrap = String(argv[++i])
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
          const idx = s.lastIndexOf(':');
          return { host: s.slice(0, idx) || '127.0.0.1', port: Number(s.slice(idx + 1)) };
        });
    } else if (a === '--relay') {
      out.relays = String(argv[++i])
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`WhaleLink — 去中心化聊天与文件传输

用法: node src/index.js [选项]

选项:
  --port <n>         本地界面端口（默认 8787）
  --host <ip>        本地界面监听地址（默认 127.0.0.1）
  --data <dir>       数据目录（身份、上传临时文件，默认 ./data）
  --downloads <dir>  接收文件保存目录（默认 ./downloads）
  --bootstrap <hp>   自定义 DHT bootstrap 节点，host:port 逗号分隔
  --relay <urls>     中继服务器地址（ws:// 或 wss://，逗号分隔），用于 UDP/DHT 被拦截时绕行
`);
  process.exit(0);
}

const port = Number(args.port ?? process.env.WHALELINK_PORT ?? 8787);
const host = args.host ?? process.env.WHALELINK_HOST ?? '127.0.0.1';
const dataDir = args.dataDir ?? process.env.WHALELINK_DATA ?? path.join(PROJECT_ROOT, 'data');
const downloadsDir = args.downloadsDir ?? process.env.WHALELINK_DOWNLOADS ?? path.join(PROJECT_ROOT, 'downloads');
const envBootstrap = process.env.WHALELINK_BOOTSTRAP
  ? process.env.WHALELINK_BOOTSTRAP.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        const idx = s.lastIndexOf(':');
        return { host: s.slice(0, idx) || '127.0.0.1', port: Number(s.slice(idx + 1)) };
      })
  : undefined;

const envRelays = process.env.WHALELINK_RELAY
  ? process.env.WHALELINK_RELAY.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  : undefined;

try {
  const app = await createWhaleLinkServer({
    port,
    host,
    dataDir,
    downloadsDir,
    bootstrap: args.bootstrap ?? envBootstrap,
    relays: args.relays ?? envRelays,
  });
  console.log('WhaleLink 已启动');
  console.log(`  本地界面: ${app.url}`);
  console.log(`  节点身份: ${app.peerId}`);
  console.log(`  接收文件: ${downloadsDir}`);
  if (args.relays ?? envRelays) console.log(`  中继通道: ${(args.relays ?? envRelays).join(', ')}`);

  const shutdown = async () => {
    try {
      await app.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} catch (e) {
  console.error(`启动失败: ${e?.message || e}`);
  process.exit(1);
}
