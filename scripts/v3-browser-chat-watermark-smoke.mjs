// v3 聊天水印浏览器端到端冒烟：会话 ID 自动加载、网络水印先遮挡再明确同意、关闭清理。
// 用法：node scripts/v3-browser-chat-watermark-smoke.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const RELAY_PORT = 28879;
const PORT = 28789;
const DEBUG_PORT = 29335;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whalelink-v3-chat-watermark-'));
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
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
}
async function waitHttp(url, label, timeoutMs = 30000) {
  const until = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < until) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (e) { lastError = e; }
    await sleep(150);
  }
  throw new Error(`等待 ${label} 超时：${lastError?.message || ''}`);
}

class Page {
  constructor(wsUrl) {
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
      }
    });
    await this.send('Page.enable');
    await this.send('Runtime.enable');
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('evaluate failed: ' + r.exceptionDetails.text);
    return r.result ? r.result.value : undefined;
  }
  async waitFor(expression, label, timeoutMs = 20000) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (await this.eval(expression)) return;
      await sleep(120);
    }
    const diag = await this.eval(`(() => ({
      watermarkHidden: document.getElementById('v3WatermarkLayer')?.hidden,
      watermarkBg: document.getElementById('v3WatermarkLayer')?.style.backgroundImage?.slice(0, 60),
      consentHidden: document.getElementById('v3WatermarkConsent')?.hidden,
      messageHidden: document.getElementById('messageList')?.hidden,
      notice: document.getElementById('v3WatermarkNotice')?.textContent,
      select: document.getElementById('v3ChatWatermark')?.value,
      room: document.getElementById('roomNameTop')?.textContent
    }))()`).catch((e) => ({ error: String(e) }));
    throw new Error(`等待超时：${label}；诊断=${JSON.stringify(diag)}；页面异常=${JSON.stringify(this.exceptions)}`);
  }
  async screenshot(file) {
    const shot = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}
async function connectPage() {
  const until = Date.now() + 30000;
  let target;
  while (Date.now() < until) {
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?about:blank`, { method: 'PUT' });
      if (res.ok) {
        target = await res.json();
        if (target && target.webSocketDebuggerUrl) break;
      }
    } catch { /* retry */ }
    await sleep(200);
  }
  if (!target?.webSocketDebuggerUrl) throw new Error('没有找到 Edge 页面目标');
  const page = new Page(target.webSocketDebuggerUrl);
  await page.open();
  return page;
}

let page, edge, relay, daemon;
try {
  relay = start(process.execPath, [path.join(ROOT, 'src/relay-cli.js'), '--port', String(RELAY_PORT), '--host', '127.0.0.1', '--data', path.join(tempRoot, 'hub')], { cwd: ROOT });
  await waitHttp(`http://127.0.0.1:${RELAY_PORT}/health`, '中继');
  const env = { ...process.env, WHALELINK_HUB: `ws://127.0.0.1:${RELAY_PORT}/room` };
  daemon = start(process.execPath, [path.join(ROOT, 'src/index.js'), '--port', String(PORT), '--host', '127.0.0.1', '--data', path.join(tempRoot, 'data'), '--downloads', path.join(tempRoot, 'downloads'), '--bootstrap', '127.0.0.1:1'], { cwd: ROOT, env });
  await waitHttp(`http://127.0.0.1:${PORT}/`, '本地服务');
  edge = start(EDGE, ['--headless=new', '--disable-gpu', '--disable-sync', '--no-first-run', '--no-default-browser-check', '--disable-features=msEdgeSidebarV2', '--remote-allow-origins=*', `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${path.join(tempRoot, 'edge')}`, 'about:blank']);
  page = await connectPage();
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  await page.waitFor(`document.readyState === 'complete' && document.getElementById('connText') && document.getElementById('connText').textContent.includes('已连接')`, '页面连接本地服务');

  const room = 'browser-watermark-' + Math.random().toString(16).slice(2, 8);
  const pass = 'browser-watermark-passphrase-2026';
  const hub = `ws://127.0.0.1:${RELAY_PORT}/room`;
  await page.eval(`(() => {
    const set = (id, v) => { const n = document.getElementById(id); n.value = v; n.dispatchEvent(new Event('input', { bubbles: true })); };
    set('nickInput', 'Alice'); set('v3RoomInput', ${JSON.stringify(room)});
    set('v3PassInput', ${JSON.stringify(pass)}); set('v3HubInput', ${JSON.stringify(hub)});
    document.getElementById('v3CreateBtn').click();
    return true;
  })()`);
  await page.waitFor(`!document.getElementById('v3KeysPanel').hidden && document.getElementById('v3Key1Text').textContent.length > 10`, '创建房间');
  await page.waitFor(`document.getElementById('v3ChatWatermark').offsetParent !== null`, '管理员水印下拉框可见');

  // 1) 会话 ID 水印：管理员切换后自动显示，无需同意。
  await page.eval(`(() => { const s = document.getElementById('v3ChatWatermark'); s.value = 'session'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await page.waitFor(`!document.getElementById('v3WatermarkLayer').hidden && document.getElementById('v3WatermarkLayer').style.backgroundImage.startsWith('url("data:image/png')`, '会话 ID 水印层显示');
  const sessionState = await page.eval(`(() => {
    const layer = document.getElementById('v3WatermarkLayer');
    const chat = layer.parentElement.getBoundingClientRect();
    const rect = layer.getBoundingClientRect();
    const style = getComputedStyle(layer);
    return {
      consentHidden: document.getElementById('v3WatermarkConsent').hidden,
      messageHidden: document.getElementById('messageList').hidden,
      status: document.getElementById('v3WatermarkStatus').textContent.trim(),
      backgroundRepeat: style.backgroundRepeat,
      backgroundSize: style.backgroundSize,
      rect: { w: rect.width, h: rect.height },
      chat: { w: chat.width, h: chat.height },
      coversChat: Math.abs(rect.width - chat.width) < 2 && Math.abs(rect.height - chat.height) < 2 && rect.width > 200 && rect.height > 200
    };
  })()`);
  if (!sessionState.consentHidden || sessionState.messageHidden) throw new Error('会话水印不应遮挡聊天：' + JSON.stringify(sessionState));
  if (sessionState.status !== '水印：会话 ID') throw new Error('会话水印状态文字不符：' + sessionState.status);
  if (sessionState.backgroundRepeat !== 'repeat' || sessionState.backgroundSize !== '320px 320px' || !sessionState.coversChat) throw new Error('水印未按 320px 平铺覆盖聊天区：' + JSON.stringify(sessionState));
  await page.screenshot(path.join(ROOT, 'native/build/v3-browser-watermark-session.png'));

  // 2) 网络水印：切换后先遮罩，未同意前不读取本机网卡信息、不显示水印。
  await page.eval(`(() => { const s = document.getElementById('v3ChatWatermark'); s.value = 'network'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await page.waitFor(`!document.getElementById('v3WatermarkConsent').hidden && document.getElementById('messageList').hidden`, '网络水印同意前遮挡');
  const lockedState = await page.eval(`(() => ({
    layerHidden: document.getElementById('v3WatermarkLayer').hidden,
    agreeVisible: document.getElementById('v3WatermarkAgree').offsetParent !== null,
    composerHidden: getComputedStyle(document.querySelector('.composer')).display === 'none',
    notice: document.getElementById('v3WatermarkNotice').textContent,
    backgroundImage: document.getElementById('v3WatermarkLayer').style.backgroundImage
  }))()`);
  if (!lockedState.layerHidden || lockedState.backgroundImage || !lockedState.agreeVisible || !lockedState.composerHidden) throw new Error('未同意的网络水印遮罩不完整：' + JSON.stringify(lockedState));
  if (!lockedState.notice.includes('不写日志') || !lockedState.notice.includes('?')) throw new Error('同意说明不完整');
  await page.screenshot(path.join(ROOT, 'native/build/v3-browser-watermark-consent.png'));

  // 3) 明确点击同意后，才 POST 本机接口并显示水印、解除遮挡。
  await page.eval(`document.getElementById('v3WatermarkAgree').click()`);
  await page.waitFor(`!document.getElementById('v3WatermarkLayer').hidden && document.getElementById('v3WatermarkLayer').style.backgroundImage.startsWith('url("data:image/png') && document.getElementById('v3WatermarkConsent').hidden && !document.getElementById('messageList').hidden`, '同意后网络水印显示并解除遮挡');
  const networkState = await page.eval(`(() => ({
    status: document.getElementById('v3WatermarkStatus').textContent.trim(),
    agreeHidden: document.getElementById('v3WatermarkConsent').hidden,
    composerVisible: getComputedStyle(document.querySelector('.composer')).display !== 'none',
    backgroundRepeat: getComputedStyle(document.getElementById('v3WatermarkLayer')).backgroundRepeat,
    backgroundSize: getComputedStyle(document.getElementById('v3WatermarkLayer')).backgroundSize
  }))()`);
  if (networkState.status !== '水印：本机 IP | MAC' || !networkState.agreeHidden || !networkState.composerVisible) throw new Error('同意后的网络水印状态不符：' + JSON.stringify(networkState));
  if (networkState.backgroundRepeat !== 'repeat' || networkState.backgroundSize !== '320px 320px') throw new Error('网络水印未按 320px 平铺');
  await page.screenshot(path.join(ROOT, 'native/build/v3-browser-watermark-network.png'));

  // 4) 关闭水印：层清理、遮罩解除、下拉恢复 off。
  await page.eval(`(() => { const s = document.getElementById('v3ChatWatermark'); s.value = 'off'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await page.waitFor(`document.getElementById('v3WatermarkLayer').hidden && document.getElementById('v3WatermarkLayer').style.backgroundImage === '' && !document.getElementById('messageList').hidden && document.getElementById('v3WatermarkConsent').hidden`, '关闭后清理水印');
  if (page.exceptions.length) throw new Error('页面异常：' + page.exceptions.join('；'));

  console.log(JSON.stringify({
    ok: true,
    room,
    sessionState,
    lockedState: { ...lockedState, backgroundImage: undefined },
    networkState,
    screenshots: ['native/build/v3-browser-watermark-session.png', 'native/build/v3-browser-watermark-consent.png', 'native/build/v3-browser-watermark-network.png'],
    exceptions: page.exceptions
  }, null, 2));
} catch (error) {
  if (page?.exceptions?.length) console.error('页面异常：' + JSON.stringify(page.exceptions));
  console.error(error?.stack || String(error));
  if (daemon?.getOutput()) console.error('daemon:\n' + daemon.getOutput().slice(-1500));
  process.exitCode = 1;
} finally {
  try { page?.close(); } catch { /* ignore */ }
  for (const child of children.reverse()) killTree(child);
  await sleep(400);
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* Edge 可能仍占用目录 */ }
}
