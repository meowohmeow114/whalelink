// v3 文件互传浏览器端到端冒烟：两个 headless Edge 页面 + 两个本地守护进程 + 一个中继。
// 用法：node scripts/v3-browser-file-smoke.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const RELAY_PORT = 28878;
const PORT_A = 28787;
const PORT_B = 28788;
const DEBUG_A = 29333;
const DEBUG_B = 29334;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whalelink-v3-browser-files-'));
const children = [];
function start(command, args, options = {}) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
  let output = '';
  child.stdout?.on('data', (d) => { output += d.toString(); });
  child.stderr?.on('data', (d) => { output += d.toString(); });
  child.on('error', () => {});
  children.push(child);
  return { child, getOutput: () => output };
}
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}
async function waitHttp(url, label, timeoutMs = 30000) {
  const until = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < until) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (e) {
      lastError = e;
    }
    await sleep(150);
  }
  throw new Error(`等待 ${label} 超时：${lastError?.message || ''}`);
}

class Page {
  constructor(wsUrl, name) {
    this.name = name;
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.exceptions = [];
  }
  async open() {
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(msg.params.exceptionDetails.text || 'exception');
      } else if (msg.method === 'Page.javascriptDialogOpening') {
        // UI 的密钥2清史有 window.confirm 二次确认；自动接受以便测试继续。
        this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      }
    });
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await sleep(250);
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`${this.name} CDP 调用超时：${method} ${JSON.stringify(params).slice(0, 200)}`));
      }, 20000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`${this.name} evaluate failed: ${r.exceptionDetails.text}`);
    return r.result ? r.result.value : undefined;
  }
  async waitFor(expression, label, timeoutMs = 20000) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (await this.eval(expression)) return;
      await sleep(150);
    }
    let diag = '';
    try {
      diag = JSON.stringify(await this.eval(`(() => ({ url: location.href, title: document.title, conn: document.getElementById('connText') ? document.getElementById('connText').textContent : null, body: document.body ? document.body.innerText.slice(0, 300) : null }))()`));
    } catch (e) {
      diag = String(e?.message || e);
    }
    throw new Error(`${this.name} 等待超时：${label}；诊断=${diag}；异常=${JSON.stringify(this.exceptions)}`);
  }
  async navigate(url) {
    await this.send('Page.navigate', { url });
    await sleep(400);
    await this.waitFor(`document.readyState === 'complete' && location.href.startsWith(${JSON.stringify(url)}) && document.getElementById('connText') && document.getElementById('connText').textContent.includes('已连接')`, '本地服务连接');
  }
  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}
async function connectPage(debugPort, name) {
  const until = Date.now() + 30000;
  let target;
  while (Date.now() < until) {
    try {
      // 用 /json/new 新建独立 about:blank 标签页，避免选中 Edge 的同步确认等 edge:// 页面。
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
      if (res.ok) {
        target = await res.json();
        if (target && target.webSocketDebuggerUrl) break;
      }
    } catch { /* retry */ }
    await sleep(200);
  }
  if (!target || !target.webSocketDebuggerUrl) throw new Error(`没有找到 Edge 页面目标（${name}）`);
  const page = new Page(target.webSocketDebuggerUrl, name);
  await page.open();
  return page;
}
function pageFillAndCreate(page, { nick, room, pass, hub }) {
  return page.eval(`(() => {
    const set = (id, v) => { const n = document.getElementById(id); n.value = v; n.dispatchEvent(new Event('input', { bubbles: true })); };
    set('nickInput', ${JSON.stringify(nick)});
    set('v3RoomInput', ${JSON.stringify(room)});
    set('v3PassInput', ${JSON.stringify(pass)});
    set('v3HubInput', ${JSON.stringify(hub)});
    document.getElementById('v3CreateBtn').click();
    return true;
  })()`);
}
function pageFillAndJoin(page, { nick, room, pass, hub }) {
  return page.eval(`(() => {
    const set = (id, v) => { const n = document.getElementById(id); n.value = v; n.dispatchEvent(new Event('input', { bubbles: true })); };
    set('nickInput', ${JSON.stringify(nick)});
    set('v3RoomInput', ${JSON.stringify(room)});
    set('v3PassInput', ${JSON.stringify(pass)});
    set('v3HubInput', ${JSON.stringify(hub)});
    document.getElementById('v3JoinBtn').click();
    return true;
  })()`);
}

let pageA, pageB;
let edgeA, edgeB, relay, daemonA, daemonB;
try {
  relay = start(process.execPath, [path.join(ROOT, 'src/relay-cli.js'), '--port', String(RELAY_PORT), '--host', '127.0.0.1', '--data', path.join(tempRoot, 'hub')], { cwd: ROOT });
  await waitHttp(`http://127.0.0.1:${RELAY_PORT}/health`, '中继');

  const env = { ...process.env, WHALELINK_HUB: `ws://127.0.0.1:${RELAY_PORT}/room` };
  daemonA = start(process.execPath, [path.join(ROOT, 'src/index.js'), '--port', String(PORT_A), '--host', '127.0.0.1', '--data', path.join(tempRoot, 'data-a'), '--downloads', path.join(tempRoot, 'downloads-a'), '--bootstrap', '127.0.0.1:1'], { cwd: ROOT, env });
  daemonB = start(process.execPath, [path.join(ROOT, 'src/index.js'), '--port', String(PORT_B), '--host', '127.0.0.1', '--data', path.join(tempRoot, 'data-b'), '--downloads', path.join(tempRoot, 'downloads-b'), '--bootstrap', '127.0.0.1:1'], { cwd: ROOT, env });
  await waitHttp(`http://127.0.0.1:${PORT_A}/`, '守护进程 A');
  await waitHttp(`http://127.0.0.1:${PORT_B}/`, '守护进程 B');

  const commonEdgeArgs = ['--headless=new', '--disable-gpu', '--disable-sync', '--no-first-run', '--no-default-browser-check', '--disable-features=msEdgeSidebarV2', '--remote-allow-origins=*'];
  edgeA = start(EDGE, [...commonEdgeArgs, `--remote-debugging-port=${DEBUG_A}`, `--user-data-dir=${path.join(tempRoot, 'edge-a')}`, 'about:blank']);
  edgeB = start(EDGE, [...commonEdgeArgs, `--remote-debugging-port=${DEBUG_B}`, `--user-data-dir=${path.join(tempRoot, 'edge-b')}`, 'about:blank']);
  console.error('[smoke] 服务已启动，连接浏览器');
  pageA = await connectPage(DEBUG_A, 'A');
  pageB = await connectPage(DEBUG_B, 'B');
  console.error('[smoke] 已连接两个浏览器页面，开始导航');
  await pageA.navigate(`http://127.0.0.1:${PORT_A}/`);
  console.error('[smoke] 页面 A 已连接本地服务');
  await pageB.navigate(`http://127.0.0.1:${PORT_B}/`);
  console.error('[smoke] 页面 B 已连接本地服务');

  const room = 'browser-file-' + Math.random().toString(16).slice(2, 8);
  const pass = 'browser-file-smoke-passphrase-2026';
  const hub = `ws://127.0.0.1:${RELAY_PORT}/room`;
  await pageFillAndCreate(pageA, { nick: 'Alice', room, pass, hub });
  await pageA.waitFor(`!document.getElementById('v3KeysPanel').hidden && document.getElementById('v3Key1Text').textContent.length > 10`, '页面 A 创建房间并显示密钥');
  const key2 = await pageA.eval(`document.getElementById('v3Key2Text').textContent.trim()`);
  if (!key2.startsWith('WLA2_')) throw new Error('页面 A 未拿到管理员密钥2');

  await pageFillAndJoin(pageB, { nick: 'Bob', room, pass, hub });
  await pageB.waitFor(`document.getElementById('roomNameTop').textContent.includes(${JSON.stringify(room)})`, '页面 B 加入房间');
  await pageA.waitFor(`document.querySelectorAll('#peerList li').length >= 2`, '页面 A 看到 Bob');
  await pageB.waitFor(`document.querySelectorAll('#peerList li').length >= 2`, '页面 B 看到 Alice');
  await pageA.waitFor(`document.getElementById('v3FileTarget').querySelectorAll('option').length >= 2`, '页面 A 选择文件接收人');
  await pageB.waitFor(`document.getElementById('v3FileTarget').querySelectorAll('option').length >= 2`, '页面 B 选择文件接收人');
  await sleep(500); // 让 v3 握手完成（peer-ready）后再发文件

  const expected = 'WhaleLink v3 browser file smoke payload\n'.repeat(300);
  const fileName = 'browser-smoke.txt';
  const targetResult = await pageA.eval(`(() => {
    const sel = document.getElementById('v3FileTarget');
    const opt = [...sel.options].find((o) => o.textContent.includes('Bob'));
    if (!opt) return { ok: false, reason: 'no Bob option' };
    sel.value = opt.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const dt = new DataTransfer();
    dt.items.add(new File([${JSON.stringify(expected)}], ${JSON.stringify(fileName)}, { type: 'text/plain' }));
    const input = document.getElementById('fileInput');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, target: opt.textContent };
  })()`);
  if (!targetResult.ok) throw new Error('无法选择接收人：' + targetResult.reason);

  await pageB.waitFor(`[...document.querySelectorAll('#messageList .v3-file-card')].some((c) => c.textContent.includes(${JSON.stringify(fileName)}) && [...c.querySelectorAll('button')].some((b) => b.textContent.trim() === '接受'))`, '页面 B 出现文件接受按钮', 25000);
  await pageB.eval(`(() => {
    const card = [...document.querySelectorAll('#messageList .v3-file-card')].find((c) => c.textContent.includes(${JSON.stringify(fileName)}));
    const btn = card && [...card.querySelectorAll('button')].find((b) => b.textContent.trim() === '接受');
    btn.click();
    return true;
  })()`);
  await pageB.waitFor(`[...document.querySelectorAll('#messageList .v3-file-card')].some((c) => c.textContent.includes(${JSON.stringify(fileName)}) && c.textContent.includes('已接收并校验通过'))`, '页面 B 接收完成', 30000);
  await pageA.waitFor(`[...document.querySelectorAll('#messageList .v3-file-card')].some((c) => c.textContent.includes(${JSON.stringify(fileName)}) && c.textContent.includes('已发送并校验通过'))`, '页面 A 发送完成', 30000);

  const downloadsB = path.join(tempRoot, 'downloads-b');
  const savedFiles = fs.readdirSync(downloadsB).filter((f) => f.endsWith('.txt'));
  if (!savedFiles.length) throw new Error('页面 B 托管下载目录没有收到文件');
  const savedPath = path.join(downloadsB, savedFiles[0]);
  const actual = fs.readFileSync(savedPath, 'utf8');
  if (actual !== expected) throw new Error('页面 B 收到的文件内容不一致');

  const shot = await pageB.send('Page.captureScreenshot', { format: 'png' });
  const shotPath = path.join(ROOT, 'native', 'build', 'v3-file-browser-smoke.png');
  fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));

  // 将文件移出托管目录：清史时应保留这个已移动文件。
  const movedPath = path.join(tempRoot, 'moved-by-user.txt');
  fs.renameSync(savedPath, movedPath);

  await pageA.eval(`(() => {
    const input = document.getElementById('v3Key2Input');
    input.value = ${JSON.stringify(key2)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('v3DeleteKey2Btn').click();
    return true;
  })()`);
  await pageA.waitFor(`document.querySelectorAll('#messageList .v3-file-card').length === 0`, '页面 A 清史移除文件卡片');
  await pageB.waitFor(`document.querySelectorAll('#messageList .v3-file-card').length === 0`, '页面 B 清史移除文件卡片');
  await pageB.waitFor(`document.getElementById('messageList').textContent.includes('强制删除')`, '页面 B 显示清史提示');
  if (fs.existsSync(savedPath)) throw new Error('清史后托管目录中的文件仍存在');
  if (!fs.existsSync(movedPath)) throw new Error('清史时移动过的文件被误删');
  if (fs.readFileSync(movedPath, 'utf8') !== expected) throw new Error('已移动文件内容被改动');
  if (pageA.exceptions.length) throw new Error('页面 A 异常：' + pageA.exceptions.join('；'));
  if (pageB.exceptions.length) throw new Error('页面 B 异常：' + pageB.exceptions.join('；'));

  console.log(JSON.stringify({
    ok: true,
    room,
    file: fileName,
    bytes: Buffer.byteLength(expected),
    key2Prefix: key2.slice(0, 5),
    screenshot: shotPath,
    savedPathDeletedAfterWipe: !fs.existsSync(savedPath),
    movedFilePreserved: fs.existsSync(movedPath),
    exceptions: [...pageA.exceptions, ...pageB.exceptions],
  }, null, 2));
} finally {
  try { pageA?.close(); } catch { /* ignore */ }
  try { pageB?.close(); } catch { /* ignore */ }
  for (const c of children.reverse()) killTree(c);
  await sleep(500);
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}
