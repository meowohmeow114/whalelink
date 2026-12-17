// v3 浏览器界面冒烟：通过 Edge DevTools Protocol 打开本地界面、创建安全房间、核对一次性密钥。
// 用法：node scripts/v3-browser-smoke.mjs [debugPort] [url] [screenshotPath]
import fs from 'node:fs';

const port = Number(process.argv[2] || 9333);
const url = process.argv[3] || 'http://127.0.0.1:8787/';
const shotPath = process.argv[4] || 'native/build/v3-browser-smoke.png';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
let target = targets.find((t) => t.type === 'page' && t.url === 'about:blank');
if (!target) target = targets.find((t) => t.type === 'page');
if (!target) throw new Error('没有可用的 Edge 页面目标');

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true });
  ws.addEventListener('error', rej, { once: true });
});
let nextId = 1;
const pending = new Map();
const exceptions = [];
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message));
    else resolve(msg.result);
  } else if (msg.method === 'Runtime.exceptionThrown') {
    exceptions.push(msg.params.exceptionDetails.text || 'exception');
  }
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'evaluate failed');
  return r.result ? r.result.value : undefined;
};
const waitFor = async (expression, label, timeoutMs = 15000) => {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await evaluate(expression)) return;
    await sleep(100);
  }
  throw new Error(`等待超时：${label}`);
};

await send('Page.enable');
await send('Runtime.enable');
await send('Page.navigate', { url });
await waitFor(`document.getElementById('connText') && document.getElementById('connText').textContent.includes('已连接')`, '本地服务连接');

const room = 'smoke-room-' + Math.random().toString(16).slice(2, 8);
const pass = 'browser-smoke-passphrase-2026';
const nick = '冒烟测试';
await evaluate(`(() => {
  const set = (id, v) => { const n = document.getElementById(id); n.value = v; n.dispatchEvent(new Event('input', { bubbles: true })); };
  set('nickInput', ${JSON.stringify(nick)});
  set('v3RoomInput', ${JSON.stringify(room)});
  set('v3PassInput', ${JSON.stringify(pass)});
  set('v3HubInput', 'ws://127.0.0.1:8788/room');
  const c = document.getElementById('v3JoinKeyRequired'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true }));
  document.getElementById('v3CreateBtn').click();
  return true;
})()`);
await waitFor(`!document.getElementById('v3KeysPanel').hidden && document.getElementById('v3Key1Text').textContent.length > 10`, '创建安全房间并展示一次性密钥', 20000);

const result = await evaluate(`(() => {
  const t = (id) => document.getElementById(id).textContent.trim();
  const visible = (id) => { const n = document.getElementById(id); return !!(n && !n.hidden && n.offsetParent !== null); };
  return {
    room: document.getElementById('roomNameTop').textContent.trim(),
    key1Prefix: t('v3Key1Text').slice(0, 5),
    key2Prefix: t('v3Key2Text').slice(0, 5),
    key1Len: t('v3Key1Text').length,
    key2Len: t('v3Key2Text').length,
    joinKeyLen: t('v3JoinKeyText').length,
    joinKeyVisible: visible('v3JoinKeyRow'),
    adminPanelVisible: visible('v3AdminPanel'),
    adminToolsVisible: visible('v3AdminTools'),
    modeBadgeVisible: visible('v3ModeBadge'),
    conn: document.getElementById('connText').textContent.trim(),
    localStorageKeys: Object.keys(localStorage),
  };
})()`);
if (!result.room.includes(room)) throw new Error('房间名显示不符：' + result.room);
if (result.key1Prefix !== 'WLA1_' || result.key2Prefix !== 'WLA2_') throw new Error('管理员密钥格式不符');
if (!result.joinKeyVisible || result.joinKeyLen < 10) throw new Error('加入密钥未展示');
if (!result.adminPanelVisible || !result.adminToolsVisible) throw new Error('管理员面板未展示');
if (result.localStorageKeys.some((k) => k.includes(room))) throw new Error('v3 房间聊天被写入 localStorage');
if (exceptions.length) throw new Error('页面异常：' + exceptions.join('；'));

const shot = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
console.log(JSON.stringify({ ok: true, room, ...result, screenshot: shotPath, exceptions }, null, 2));
ws.close();
