// public/app.js — WhaleLink 前端：通过本地 WebSocket 与 P2P 节点通信

const $ = (id) => document.getElementById(id);

const els = {
  nickInput: $('nickInput'),
  peerIdText: $('peerIdText'),
  joinPanel: $('joinPanel'),
  roomPanel: $('roomPanel'),
  roomInput: $('roomInput'),
  passInput: $('passInput'),
  joinBtn: $('joinBtn'),
  leaveBtn: $('leaveBtn'),
  roomName: $('roomName'),
  roomNameTop: $('roomNameTop'),
  peerCount: $('peerCount'),
  peerList: $('peerList'),
  connDot: $('connDot'),
  connText: $('connText'),
  emptyState: $('emptyState'),
  roomView: $('roomView'),
  transfersSection: $('transfersSection'),
  transferCount: $('transferCount'),
  transferList: $('transferList'),
  messageList: $('messageList'),
  dropOverlay: $('dropOverlay'),
  sendFileBtn: $('sendFileBtn'),
  fileInput: $('fileInput'),
  v3FileTarget: $('v3FileTarget'),
  msgInput: $('msgInput'),
  sendBtn: $('sendBtn'),
  toast: $('toast'),
  downloadsInfo: $('downloadsInfo'),
  relayInfo: $('relayInfo'),
  v3JoinPanel: $('v3JoinPanel'),
  v3RoomInput: $('v3RoomInput'),
  v3PassInput: $('v3PassInput'),
  v3HubInput: $('v3HubInput'),
  v3JoinKeyRequired: $('v3JoinKeyRequired'),
  v3JoinKeyInput: $('v3JoinKeyInput'),
  v3CreateBtn: $('v3CreateBtn'),
  v3JoinBtn: $('v3JoinBtn'),
  v3KeysPanel: $('v3KeysPanel'),
  v3Key1Text: $('v3Key1Text'),
  v3Key2Text: $('v3Key2Text'),
  v3JoinKeyRow: $('v3JoinKeyRow'),
  v3JoinKeyText: $('v3JoinKeyText'),
  v3DismissKeys: $('v3DismissKeys'),
  v3AdminPanel: $('v3AdminPanel'),
  v3ClaimBox: $('v3ClaimBox'),
  v3Key1Input: $('v3Key1Input'),
  v3ClaimBtn: $('v3ClaimBtn'),
  v3VoteBtn: $('v3VoteBtn'),
  v3AdminTools: $('v3AdminTools'),
  v3Key2Input: $('v3Key2Input'),
  v3DeleteKey2Btn: $('v3DeleteKey2Btn'),
  v3KeepToggle: $('v3KeepToggle'),
  v3JoinKeyToggle: $('v3JoinKeyToggle'),
  v3NewJoinKeyBtn: $('v3NewJoinKeyBtn'),
  v3JoinKeyCreated: $('v3JoinKeyCreated'),
  v3JoinKeyCreatedText: $('v3JoinKeyCreatedText'),
  v3OnionToggle: $('v3OnionToggle'),
  v3OnionStatus: $('v3OnionStatus'),
  v3IpBanToggle: $('v3IpBanToggle'),
  v3BanIpInput: $('v3BanIpInput'),
  v3BanIpBtn: $('v3BanIpBtn'),
  v3UnbanIpBtn: $('v3UnbanIpBtn'),
  v3BanList: $('v3BanList'),
  v3ModeBadge: $('v3ModeBadge'),
};

let ws = null;
let currentRoom = null;
let toastTimer = null;
let v3BansRequestedFor = null;
const transfers = new Map();
// v3 安全房间：文件卡片按 fileId 更新；待上传项按本地 uploadId 跟踪。
const v3FileCards = new Map();
const v3PendingUploads = new Map();
let v3UploadSeq = 0;
const V3_MAX_FILE_SIZE = 512 * 1024 * 1024;

const server = {
  peerId: '',
  defaultNick: '',
  nick: '',
  joined: false,
  mode: null,
  room: null,
  peers: [],
  relays: [],
  downloadsDir: '',
  hubUrl: '',
  v3: null,
  ipBans: { enabled: false, bans: [] },
};

// ---------- 小工具 ----------

function wsSend(obj) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

function toast(text) {
  els.toast.textContent = text;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, 3200);
}

function fmtSize(n) {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function scrollToBottom() {
  els.messageList.scrollTop = els.messageList.scrollHeight;
}

function saveNick(n) {
  try {
    localStorage.setItem('whalelink:nick', n);
  } catch {
    /* ignore */
  }
}

function loadNick() {
  try {
    return localStorage.getItem('whalelink:nick') || '';
  } catch {
    return '';
  }
}

function historyKey(room) {
  return `whalelink:history:v1:${room}`;
}

function loadHistory(room) {
  try {
    const arr = JSON.parse(localStorage.getItem(historyKey(room)) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function pushHistory(room, m) {
  const arr = loadHistory(room);
  arr.push({ self: !!m.self, nick: m.nick, text: m.text, ts: m.ts, from: m.from });
  while (arr.length > 300) arr.shift();
  try {
    localStorage.setItem(historyKey(room), JSON.stringify(arr));
  } catch {
    /* ignore */
  }
}

function setConn(ok, text) {
  els.connDot.className = 'dot ' + (ok ? 'ok' : 'bad');
  els.connText.textContent = text;
}

// ---------- 消息渲染 ----------

function appendMessage(m, save = false) {
  if (!m || typeof m.text !== 'string') return;
  const row = el('div', 'msg' + (m.self ? ' self' : ''));
  const from = m.from ? ` · ${String(m.from).slice(0, 6)}` : '';
  row.appendChild(el('div', 'meta', `${m.nick || '匿名'} · ${fmtTime(m.ts)}${from}`));
  row.appendChild(el('div', 'bubble', m.text));
  els.messageList.appendChild(row);
  if (save && currentRoom) pushHistory(currentRoom, m);
  scrollToBottom();
}

function appendSystem(text) {
  els.messageList.appendChild(el('div', 'sys', text));
  scrollToBottom();
}

function appendV3Message(m) {
  if (!m || typeof m.text !== 'string') return;
  const row = el('div', 'msg' + (m.self ? ' self' : ''));
  row.appendChild(el('div', 'meta', `${m.nick || '匿名'} · ${fmtTime(m.ts)}`));
  row.appendChild(el('div', 'bubble', m.text));
  els.messageList.appendChild(row);
  scrollToBottom();
}

// ---------- v3 文件卡片与上传 ----------

function resetV3FileUi() {
  for (const entry of v3PendingUploads.values()) {
    if (entry.xhr) {
      try { entry.xhr.abort(); } catch { /* ignore */ }
    }
  }
  v3PendingUploads.clear();
  v3FileCards.clear();
}

function renderV3FileTargets() {
  const sel = els.v3FileTarget;
  if (!sel) return;
  const active = isV3();
  sel.hidden = !active;
  if (!active) {
    sel.innerHTML = '';
    return;
  }
  const members = (server.v3 && server.v3.members) || [];
  const previous = sel.value;
  sel.innerHTML = '';
  const placeholder = el('option', '', members.length ? '发送给…' : '暂无其他成员');
  placeholder.value = '';
  sel.appendChild(placeholder);
  for (const m of members) {
    const opt = el('option', '', `${m.nick || '匿名'}${m.isAdmin ? '（管理员）' : ''}`);
    opt.value = m.sid;
    sel.appendChild(opt);
  }
  if (members.some((m) => m.sid === previous)) sel.value = previous;
  else if (members.length === 1) sel.value = members[0].sid;
  else sel.value = '';
  sel.disabled = members.length === 0;
}

function getV3TargetMember() {
  const sid = els.v3FileTarget ? els.v3FileTarget.value : '';
  return ((server.v3 && server.v3.members) || []).find((m) => m.sid === sid) || null;
}

function upsertV3FileCard(info) {
  if (!info || typeof info.fileId !== 'string' || !info.fileId) return;
  const old = v3FileCards.get(info.fileId);
  if (old) {
    old.info = { ...old.info, ...info };
    renderV3FileCard(old);
    return old;
  }
  const row = el('div', 'msg v3-file-msg' + (info.mine ? ' self' : ''));
  const meta = el('div', 'meta');
  row.appendChild(meta);
  const card = el('div', 'transfer v3-file-card');
  const head = el('div', 'transfer-head');
  const name = el('div', 'transfer-name', info.name || '未命名文件');
  const size = el('div', 'transfer-size', fmtSize(info.size || 0));
  head.appendChild(name);
  head.appendChild(size);
  card.appendChild(head);
  const status = el('div', 'transfer-meta');
  card.appendChild(status);
  const progress = el('div', 'progress');
  const bar = el('div', 'bar');
  progress.appendChild(bar);
  card.appendChild(progress);
  const actions = el('div', 'transfer-actions');
  card.appendChild(actions);
  row.appendChild(card);
  els.messageList.appendChild(row);
  const entry = { row, meta, name, size, status, bar, actions, info: { ...info } };
  v3FileCards.set(info.fileId, entry);
  renderV3FileCard(entry);
  scrollToBottom();
  return entry;
}

function renderV3FileCard(entry) {
  const info = entry.info || {};
  const direction = info.direction === 'out' || info.mine ? 'out' : 'in';
  const who = direction === 'out'
    ? `我${info.peerNick ? ` → ${info.peerNick}` : ''}`
    : (info.nick || info.peerNick || '匿名');
  entry.meta.textContent = `${who} · ${fmtTime(info.ts)}`;
  entry.name.textContent = info.name || '未命名文件';
  entry.size.textContent = fmtSize(info.size || 0);

  const status = info.status || '';
  const transferred = Number.isFinite(Number(info.transferred)) ? Number(info.transferred) : 0;
  const size = Number(info.size) || 0;
  let pct = size > 0 ? Math.floor((transferred / size) * 100) : 0;
  let text = '';
  let tone = '';
  if (status === 'offering') {
    text = '等待对方接受文件…';
    tone = 'st-wait';
  } else if (status === 'accepted') {
    text = direction === 'out' ? '对方已接受，开始发送…' : '已接受，等待对方开始发送…';
    tone = 'st-wait';
  } else if (status === 'offered') {
    text = direction === 'out' ? '等待对方接受文件…' : '对方发来文件，等待你接受';
    tone = 'st-wait';
  } else if (status === 'sending') {
    text = `发送中 ${pct}% · ${fmtSize(transferred)} / ${fmtSize(size)}`;
  } else if (status === 'sent') {
    pct = 100;
    text = '已发送并校验通过';
    tone = 'st-done';
  } else if (status === 'receiving') {
    text = `接收中 ${pct}% · ${fmtSize(transferred)} / ${fmtSize(size)}`;
  } else if (status === 'saved') {
    pct = 100;
    text = '已接收并校验通过，保存在本机托管目录';
    tone = 'st-done';
  } else if (status === 'rejected') {
    text = direction === 'out' ? '对方拒绝接收' : '已拒绝接收';
    tone = 'st-error';
  } else if (status === 'cancelled') {
    text = '传输已取消';
    tone = 'st-error';
  } else if (status === 'failed') {
    text = `传输失败${info.error ? `：${info.error}` : ''}`;
    tone = 'st-error';
  } else if (status === 'interrupted') {
    text = '传输已中断（记录仍保留）';
    tone = 'st-wait';
  } else if (status === 'missing') {
    text = '文件已不在托管目录（可能已移动或删除）';
    tone = 'st-wait';
  } else {
    text = status || '文件';
  }
  entry.status.innerHTML = '';
  entry.status.appendChild(el('span', tone, text));
  if (info.sha256 && (status === 'saved' || status === 'sent')) {
    entry.status.appendChild(el('span', '', `SHA-256 ${String(info.sha256).slice(0, 12)}…`));
  }
  entry.bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;

  const actions = entry.actions;
  actions.innerHTML = '';
  if (status === 'offered' && direction === 'in') {
    const accept = el('button', 'btn ok small', '接受');
    const reject = el('button', 'btn danger small', '拒绝');
    accept.addEventListener('click', () => {
      if (!wsSend({ op: 'v3-file-accept', fileId: info.fileId })) toast('本地服务尚未连接');
    });
    reject.addEventListener('click', () => {
      if (!wsSend({ op: 'v3-file-reject', fileId: info.fileId })) toast('本地服务尚未连接');
    });
    actions.appendChild(accept);
    actions.appendChild(reject);
  }
  if (status === 'saved') {
    const download = el('button', 'btn ok small', '下载');
    download.addEventListener('click', () => downloadV3File(info));
    actions.appendChild(download);
  }
  if (['offering', 'accepted', 'sending', 'receiving'].includes(status)) {
    const cancel = el('button', 'btn danger small', '取消');
    cancel.addEventListener('click', () => {
      if (!wsSend({ op: 'v3-file-cancel', fileId: info.fileId })) toast('本地服务尚未连接');
    });
    actions.appendChild(cancel);
  }
}

async function downloadV3File(info) {
  if (!isV3()) {
    toast('请先加入安全房间');
    return;
  }
  try {
    const res = await fetch(`/api/v3/download?fileId=${encodeURIComponent(info.fileId)}`, {
      headers: { 'X-WhaleLink-Token': window.__WHALELINK_TOKEN__ || '' },
      cache: 'no-store',
    });
    if (!res.ok) {
      let message = `下载失败（HTTP ${res.status}）`;
      try {
        const data = await res.json();
        if (data && data.error) message = data.error;
      } catch { /* ignore */ }
      toast(message);
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = info.name || 'file.bin';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    toast(`已下载：${info.name || '文件'}`);
  } catch (e) {
    toast(`下载失败：${(e && e.message) || '网络错误'}`);
  }
}

function removePendingV3Upload(uploadId) {
  for (const [key, entry] of [...v3PendingUploads]) {
    if (entry.uploadId === uploadId) {
      entry.row.remove();
      v3PendingUploads.delete(key);
    }
  }
}

function makeV3UploadCard(file, targetNick) {
  const row = el('div', 'msg v3-file-msg self');
  row.appendChild(el('div', 'meta', `我 → ${targetNick || '对方'} · 上传中`));
  const card = el('div', 'transfer v3-file-card');
  const head = el('div', 'transfer-head');
  head.appendChild(el('div', 'transfer-name', file.name || '未命名文件'));
  head.appendChild(el('div', 'transfer-size', fmtSize(file.size || 0)));
  card.appendChild(head);
  const status = el('div', 'transfer-meta');
  status.appendChild(el('span', 'st-wait', '准备上传到本机节点…'));
  card.appendChild(status);
  const progress = el('div', 'progress');
  const bar = el('div', 'bar');
  progress.appendChild(bar);
  card.appendChild(progress);
  row.appendChild(card);
  return { row, status, bar };
}

function v3UploadAndSend(file, targetSid, targetNick) {
  const localKey = `v3-up-${++v3UploadSeq}`;
  const card = makeV3UploadCard(file, targetNick);
  els.messageList.appendChild(card.row);
  scrollToBottom();
  const entry = { ...card, xhr: null, uploadId: null };
  v3PendingUploads.set(localKey, entry);

  const fail = (message) => {
    if (!v3PendingUploads.has(localKey)) return;
    entry.status.innerHTML = '';
    entry.status.appendChild(el('span', 'st-error', `上传失败：${message}`));
    entry.bar.style.width = '0%';
    v3PendingUploads.delete(localKey);
    toast(message);
  };

  let xhr;
  try {
    xhr = new XMLHttpRequest();
    entry.xhr = xhr;
    xhr.open(
      'POST',
      `/api/v3/upload?name=${encodeURIComponent(file.name || 'file.bin')}&mime=${encodeURIComponent(file.type || 'application/octet-stream')}`
    );
    xhr.setRequestHeader('X-WhaleLink-Token', window.__WHALELINK_TOKEN__ || '');
    xhr.upload.onprogress = (e) => {
      if (!v3PendingUploads.has(localKey)) return;
      const pct = e.lengthComputable && e.total > 0 ? Math.floor((e.loaded / e.total) * 100) : 0;
      entry.status.innerHTML = '';
      entry.status.appendChild(el('span', 'st-wait', `上传到本机节点 ${pct}% · ${fmtSize(e.loaded)} / ${fmtSize(file.size || 0)}`));
      entry.bar.style.width = `${pct}%`;
    };
    xhr.onerror = () => fail('网络错误，无法上传到本机节点');
    xhr.onabort = () => {
      v3PendingUploads.delete(localKey);
    };
    xhr.onload = () => {
      if (!v3PendingUploads.has(localKey)) return;
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status < 200 || xhr.status >= 300) {
        fail(String((data && data.error) || `HTTP ${xhr.status}`));
        return;
      }
      if (!isV3()) {
        fail('已离开安全房间，文件已丢弃');
        return;
      }
      entry.uploadId = data.uploadId;
      entry.status.innerHTML = '';
      entry.status.appendChild(el('span', '', '上传完成，正在发起端到端加密传输…'));
      entry.bar.style.width = '100%';
      if (!wsSend({ op: 'v3-send-file', uploadId: data.uploadId, to: targetSid })) {
        fail('本地服务尚未连接');
      }
    };
    xhr.send(file);
  } catch (e) {
    fail((e && e.message) || '无法发送文件');
  }
}

function handleV3FileSelection(files) {
  if (!isV3()) return;
  const target = getV3TargetMember();
  if (!target) {
    toast((server.v3 && server.v3.members && server.v3.members.length)
      ? '请先在输入区选择文件接收人'
      : '房间内暂无其他成员');
    return;
  }
  for (const file of files) {
    if (!file) continue;
    if (file.size > V3_MAX_FILE_SIZE) {
      toast(`文件超过 512 MiB 上限：${file.name || '未命名文件'}`);
      continue;
    }
    v3UploadAndSend(file, target.sid, target.nick || '');
  }
}

// ---------- v3 安全房间 ----------

function isV3() {
  return server.mode === 'v3' && !!(server.v3 && server.v3.joined);
}

function clearV3Keys() {
  for (const key of ['v3Key1Text', 'v3Key2Text', 'v3JoinKeyText', 'v3JoinKeyCreatedText']) {
    const node = $(key);
    if (node) node.textContent = '';
  }
  els.v3KeysPanel.hidden = true;
  els.v3JoinKeyCreated.hidden = true;
  els.v3Key1Input.value = '';
  els.v3Key2Input.value = '';
}

function displayV3Keys(key1, key2, joinKey) {
  if (key1) els.v3Key1Text.textContent = key1;
  if (key2) els.v3Key2Text.textContent = key2;
  els.v3JoinKeyRow.hidden = !joinKey;
  els.v3JoinKeyText.textContent = joinKey || '';
  els.v3KeysPanel.hidden = !(key1 || key2 || joinKey);
}

function renderBanList() {
  els.v3BanList.innerHTML = '';
  const bans = server.ipBans.bans || [];
  if (bans.length === 0) {
    els.v3BanList.appendChild(el('li', 'empty', '封禁列表为空'));
    return;
  }
  for (const entry of bans) {
    const li = el('li');
    li.appendChild(el('span', '', entry));
    els.v3BanList.appendChild(li);
  }
}

// 每次切换模式或会话时替换对象，过期的异步结果不能解除新遮罩。
let watermark = null;
const watermarkLayer = $('v3WatermarkLayer');
const watermarkAgree = $('v3WatermarkAgree');
const networkNotice = '同意后，本地服务会读取本机网卡 IP 和 MAC，并作为水印显示在聊天区。缺失项显示 ?。水印信息不发往 Hub，也不写日志；截图或共享屏幕可能泄露这些信息。';

function lockChat(locked) {
  els.roomView.classList.toggle('watermark-locked', locked);
  els.messageList.hidden = locked;
  $('v3WatermarkConsent').hidden = !locked;
  if (locked) els.toast.hidden = true;
}

async function showChatPattern(entry) {
  watermarkAgree.disabled = true;
  try {
    let label = entry.sid;
    if (entry.mode === 'network') {
      const response = await fetch('/api/v3/chat-watermark', {
        method: 'POST', cache: 'no-store', redirect: 'error', signal: entry.controller.signal,
        headers: { 'X-WhaleLink-Token': window.__WHALELINK_TOKEN__, 'X-WhaleLink-Consent': 'network' },
      });
      if (!response.ok) throw new Error();
      ({ label } = await response.json());
      if (entry !== watermark) return;
    }
    if (!label) throw new Error();
    const tile = document.createElement('canvas');
    tile.width = tile.height = 320;
    // 本页固定深色主题，不跟随操作系统配色。
    window.drawChatPattern(tile.getContext('2d'), entry.mode, label, false);
    const image = new Image();
    image.src = tile.toDataURL();
    await image.decode();
    if (entry !== watermark) return;
    watermarkLayer.style.backgroundImage = `url("${image.src}")`;
    watermarkLayer.hidden = false;
    $('v3WatermarkStatus').textContent = entry.mode === 'network' ? '水印：本机 IP | MAC' : '水印：会话 ID';
    lockChat(false);
    scrollToBottom();
  } catch {
    if (entry !== watermark) return;
    $('v3WatermarkNotice').textContent = '水印加载失败，聊天仍被遮住。' + (entry.mode === 'network' ? networkNotice : '请重新加入房间。');
    watermarkAgree.disabled = false;
  }
}

function renderChatWatermark(active) {
  const sid = active ? server.v3.self?.sid : null;
  const mode = active ? server.v3.room?.chatWatermark ?? 'off' : 'off';
  $('v3WatermarkStatus').hidden = !active;
  $('v3ChatWatermark').value = mode;
  if (watermark && watermark.sid === sid && watermark.mode === mode) return;
  watermark?.controller.abort();
  watermark = { sid, mode, controller: new AbortController() };
  watermarkLayer.hidden = true;
  watermarkLayer.style.backgroundImage = '';
  lockChat(mode !== 'off');
  watermarkAgree.hidden = mode !== 'network';
  watermarkAgree.disabled = false;
  $('v3WatermarkNotice').textContent = mode === 'network' ? networkNotice : '正在加载聊天水印…';
  $('v3WatermarkStatus').textContent = mode === 'off' ? '水印：关闭' : mode === 'network' ? '网络水印：待同意' : '水印：会话 ID';
  if (mode === 'session') showChatPattern(watermark);
  if (mode === 'off') scrollToBottom();
}

watermarkAgree.addEventListener('click', () => {
  if (watermark?.mode === 'network' && els.messageList.hidden) showChatPattern(watermark);
});
$('v3WatermarkLeave').addEventListener('click', () => els.leaveBtn.click());
$('v3ChatWatermark').addEventListener('change', (event) => {
  if (isV3() && server.v3.self?.isAdmin) wsSend({ op: 'v3-set-chat-watermark', mode: event.target.value });
  event.target.value = watermark.mode; // 等待 Hub 广播，不提前取消遮罩。
});

function renderV3Ui() {
  const active = isV3();
  renderChatWatermark(active);
  const selfAdmin = !!(active && server.v3.self && server.v3.self.isAdmin);
  els.v3ModeBadge.hidden = !active;
  els.v3AdminPanel.hidden = !active;
  els.v3ClaimBox.hidden = !active || selfAdmin;
  els.v3AdminTools.hidden = !active || !selfAdmin;
  if (active) {
    const room = server.v3.room || {};
    els.v3KeepToggle.checked = !!room.adminKeepHistory;
    els.v3JoinKeyToggle.checked = !!room.joinKeyRequired;
    els.v3OnionToggle.checked = !!room.onionOnly;
    els.v3IpBanToggle.checked = !!room.ipBanEnabled;
    const onion = !!server.v3.onion;
    const onionOnly = !!room.onionOnly;
    els.v3OnionStatus.textContent = onion
      ? `当前通过 Tor/SOCKS5 连接${onionOnly ? '，洋葱模式已开启' : ''}`
      : onionOnly
        ? '当前未通过洋葱网络连接：可以接收消息，但不能发送消息或文件。'
        : '当前未通过 Tor/SOCKS5 连接；管理员开启洋葱模式后本机将无法发送。';
    renderBanList();
  }
  const onionBlocked = active && !!(server.v3.room?.onionOnly) && !server.v3.onion;
  els.sendBtn.disabled = onionBlocked;
  els.sendFileBtn.disabled = onionBlocked;
  els.msgInput.placeholder = onionBlocked
    ? '管理员已开启洋葱网络模式：请通过 Tor/SOCKS5 连接后再发送'
    : '输入消息，Enter 发送';
  renderV3FileTargets();
  els.sendFileBtn.hidden = false;
  els.sendFileBtn.title = active ? '选择文件并加密发送给所选成员' : '发送文件';
  if (active) {
    els.transfersSection.hidden = true;
    els.dropOverlay.hidden = true;
  } else {
    els.transfersSection.hidden = transfers.size === 0;
  }
}

// ---------- 成员列表 ----------

function renderPeers() {
  els.peerList.innerHTML = '';
  if (isV3()) {
    const self = server.v3.self || {};
    const members = [
      { sid: self.sid, nick: server.nick || '我', isAdmin: !!self.isAdmin, self: true },
      ...(server.v3.members || []),
    ];
    els.peerCount.textContent = String(server.v3.members.length + 1);
    const amAdmin = !!self.isAdmin;
    for (const m of members) {
      const li = el('li');
      li.appendChild(el('span', 'dot ok'));
      li.appendChild(el('span', '', `${m.nick || '匿名'}${m.self ? '（我）' : ''}`));
      if (m.isAdmin) li.appendChild(el('span', 'badge', '管理员'));
      if (m.onion) li.appendChild(el('span', 'badge', '洋葱'));
      if (amAdmin && !m.self) {
        const btn = el('button', 'btn tiny', '发历史');
        btn.title = '把本机保存的历史记录单独发送给该成员';
        btn.addEventListener('click', () => {
          wsSend({ op: 'v3-send-history', sid: m.sid });
        });
        li.appendChild(btn);
      }
      if (!m.self) {
        const fileBtn = el('button', 'btn tiny', '发文件');
        fileBtn.title = '选择文件并加密发送给该成员';
        fileBtn.addEventListener('click', () => {
          if (els.v3FileTarget) els.v3FileTarget.value = m.sid;
          els.fileInput.click();
        });
        li.appendChild(fileBtn);
      }
      els.peerList.appendChild(li);
    }
    return;
  }
  els.peerCount.textContent = String(server.peers.length);
  if (server.peers.length === 0) {
    const li = el('li', 'empty', '还没有其他成员，等待同伴加入…');
    els.peerList.appendChild(li);
    return;
  }
  for (const p of server.peers) {
    const li = el('li');
    li.appendChild(el('span', 'dot ok'));
    li.appendChild(el('span', '', p.nick || '匿名'));
    li.appendChild(el('span', 'id', String(p.peerId || '').slice(0, 8)));
    els.peerList.appendChild(li);
  }
}

function renderRelays() {
  if (!els.relayInfo) return;
  if (!server.relays.length) {
    els.relayInfo.hidden = true;
    els.relayInfo.textContent = '';
    return;
  }
  const connected = server.relays.filter((r) => r.connected).length;
  els.relayInfo.hidden = false;
  els.relayInfo.textContent = `中继通道: ${connected}/${server.relays.length} 已连接`;
  els.relayInfo.title = server.relays.map((r) => `${r.connected ? '✓' : '✗'} ${r.url}`).join('\n');
}

// ---------- 状态 ----------

function onState(msg) {
  if (msg.peerId) server.peerId = msg.peerId;
  server.defaultNick = msg.defaultNick || '';
  server.nick = msg.nick || '';
  server.joined = !!msg.joined;
  server.room = msg.room || null;
  server.mode = msg.mode || null;
  server.v3 = msg.v3 || null;
  server.hubUrl = msg.hubUrl || server.hubUrl || '';
  server.peers = Array.isArray(msg.peers) ? msg.peers : [];
  server.relays = Array.isArray(msg.relays) ? msg.relays : [];
  server.downloadsDir = msg.downloadsDir || '';
  renderRelays();

  if (!els.nickInput.value) {
    els.nickInput.value = loadNick() || msg.nick || msg.defaultNick || '';
  }
  if (!els.v3HubInput.value) {
    els.v3HubInput.value = msg.hubUrl || 'ws://127.0.0.1:8788/room';
  }
  if (msg.peerId) {
    els.peerIdText.textContent = `${msg.peerId.slice(0, 8)}…${msg.peerId.slice(-6)}`;
    els.peerIdText.title = msg.peerId;
  } else if (msg.mode === 'v3') {
    els.peerIdText.textContent = '匿名会话（无持久 ID）';
    els.peerIdText.title = 'v3 安全房间每次入房生成一次性临时身份';
  }
  els.joinBtn.disabled = false;
  els.v3CreateBtn.disabled = false;
  els.v3JoinBtn.disabled = false;

  if (server.joined && server.room) {
    const roomKey = server.mode === 'v3' ? `v3:${server.room}` : server.room;
    if (currentRoom !== roomKey) {
      currentRoom = roomKey;
      els.messageList.innerHTML = '';
      transfers.clear();
      resetV3FileUi();
      if (server.mode === 'v3') {
        // 安全房间：不读取、不保留浏览器端历史；旧版本遗留的同名历史也立即删除。
        try {
          localStorage.removeItem(historyKey(server.room));
        } catch {
          /* ignore */
        }
        appendSystem('已加入安全房间。匿名会话，新成员看不到旧消息；聊天记录只保留在本次页面内。');
      } else {
        for (const m of loadHistory(server.room)) appendMessage(m, false);
      }
      els.roomName.textContent = server.room;
      els.roomNameTop.textContent = server.room;
      els.downloadsInfo.textContent =
        server.mode === 'v3'
          ? `端到端加密 · 匿名会话${server.v3?.epoch ? ` · epoch ${server.v3.epoch}` : ''}`
          : server.downloadsDir
            ? `接收目录：${server.downloadsDir}`
            : '';
      renderBanList();
    } else if (server.mode === 'v3') {
      els.downloadsInfo.textContent = `端到端加密 · 匿名会话${server.v3?.epoch ? ` · epoch ${server.v3.epoch}` : ''}`;
    }
    els.joinPanel.hidden = true;
    els.v3JoinPanel.hidden = true;
    els.roomPanel.hidden = false;
    els.emptyState.hidden = true;
    els.roomView.hidden = false;
    renderPeers();
    renderV3Ui();
    renderTransfers();
    if (server.mode === 'v3' && server.v3.self && server.v3.self.isAdmin && v3BansRequestedFor !== roomKey) {
      v3BansRequestedFor = roomKey;
      wsSend({ op: 'v3-list-ip-bans' });
    }
    if (server.mode !== 'v3') v3BansRequestedFor = null;
  } else {
    if (currentRoom !== null) {
      currentRoom = null;
      els.messageList.innerHTML = '';
      transfers.clear();
      resetV3FileUi();
    }
    clearV3Keys();
    els.joinPanel.hidden = false;
    els.v3JoinPanel.hidden = false;
    els.roomPanel.hidden = true;
    els.emptyState.hidden = false;
    els.roomView.hidden = true;
    renderV3Ui();
    renderTransfers();
  }
}

// ---------- 传输数据模型 ----------

function ensureOutItem(offerId, name = '', size = 0) {
  let t = transfers.get(offerId);
  if (!t || t.direction !== 'out') {
    t = { key: offerId, offerId, direction: 'out', name, size, recipients: new Map() };
    transfers.set(offerId, t);
  } else {
    if (!t.name) t.name = name;
    if (!t.size) t.size = size;
  }
  return t;
}

function ensureInItem(peerId, offerId, base = {}) {
  const key = `${peerId}:${offerId}`;
  let t = transfers.get(key);
  if (!t || t.direction !== 'in') {
    t = {
      key,
      offerId,
      peerId,
      direction: 'in',
      name: base.name || '',
      size: base.size || 0,
      fromNick: base.nick || '',
      status: 'receiving',
      transferred: 0,
      savedPath: null,
      error: null,
      pendingAction: null,
    };
    transfers.set(key, t);
  }
  return t;
}

function onFileOffer(msg) {
  const key = `${msg.from}:${msg.offerId}`;
  transfers.set(key, {
    key,
    offerId: msg.offerId,
    peerId: msg.from,
    direction: 'in',
    name: msg.name,
    size: msg.size,
    mime: msg.mime,
    fromNick: msg.nick || '匿名',
    status: 'pending',
    transferred: 0,
    savedPath: null,
    error: null,
    pendingAction: null,
  });
  renderTransfers();
  toast(`收到 ${msg.nick || '匿名'} 发来的文件：${msg.name}`);
}

function onFileOffered(msg) {
  if (msg.uploadId) {
    for (const [k, t] of [...transfers]) {
      if (t.direction === 'upload' && t.uploadId === msg.uploadId) transfers.delete(k);
    }
  }
  const t = ensureOutItem(msg.offerId, msg.name, msg.size);
  t.name = msg.name;
  t.size = msg.size;
  for (const r of msg.recipients || []) {
    const existing = t.recipients.get(r.peerId);
    if (!existing) {
      t.recipients.set(r.peerId, { nick: r.nick, status: 'waiting', transferred: 0, error: null });
    } else {
      existing.nick = r.nick;
    }
  }
  renderTransfers();
}

function onFileAccepted(msg) {
  if (msg.direction === 'out') {
    const t = ensureOutItem(msg.offerId, msg.name, msg.size);
    const r = t.recipients.get(msg.peerId) || { nick: msg.nick, status: 'waiting', transferred: 0, error: null };
    r.nick = msg.nick;
    r.status = 'sending';
    t.recipients.set(msg.peerId, r);
  } else {
    const t = ensureInItem(msg.peerId, msg.offerId, { name: msg.name, size: msg.size, nick: msg.nick });
    t.name = t.name || msg.name;
    t.size = t.size || msg.size;
    t.fromNick = t.fromNick || msg.nick;
    t.status = 'receiving';
    t.pendingAction = null;
  }
  renderTransfers();
}

function onFileProgress(msg) {
  if (msg.direction === 'out') {
    const t = transfers.get(msg.offerId);
    if (t && t.direction === 'out') {
      const r = t.recipients.get(msg.peerId);
      if (r) {
        r.status = 'sending';
        r.transferred = msg.transferred;
        renderTransfers();
      }
    }
  } else {
    const t = transfers.get(`${msg.peerId}:${msg.offerId}`);
    if (t && t.direction === 'in') {
      t.status = 'receiving';
      t.transferred = msg.transferred;
      renderTransfers();
    }
  }
}

function onFileDone(msg) {
  if (msg.direction === 'out') {
    const t = transfers.get(msg.offerId);
    if (t && t.direction === 'out') {
      const r = t.recipients.get(msg.peerId);
      if (r) {
        r.status = msg.ok ? 'done' : 'error';
        if (msg.ok) r.transferred = t.size;
        if (!msg.ok) r.error = msg.error || '发送失败';
        renderTransfers();
      }
    }
    if (msg.ok) toast(`文件已发送给 ${msg.nick || '对方'}：${msg.name}`);
    else toast(`发送失败（${msg.nick || '对方'}）：${msg.error || '未知错误'}`);
  } else {
    const t = ensureInItem(msg.peerId, msg.offerId, { name: msg.name, size: msg.size, nick: msg.nick });
    t.name = t.name || msg.name;
    t.size = t.size || msg.size;
    if (msg.ok) {
      t.status = 'done';
      t.transferred = t.size;
      t.savedPath = msg.savedPath;
      t.error = null;
      toast(`已收到文件：${msg.name}`);
    } else {
      t.status = 'error';
      t.error = msg.error || '接收失败';
      toast(`接收失败：${t.error}`);
    }
    t.pendingAction = null;
    renderTransfers();
  }
}

function onFileRejected(msg) {
  if (msg.direction === 'out') {
    const t = transfers.get(msg.offerId);
    if (t && t.direction === 'out') {
      const r = t.recipients.get(msg.peerId);
      if (r) {
        r.status = 'rejected';
        r.error = msg.reason || null;
        renderTransfers();
      }
    }
    toast(`${msg.nick || '对方'} 拒绝接收：${msg.name}`);
  } else {
    const t = transfers.get(`${msg.peerId}:${msg.offerId}`);
    if (t && t.direction === 'in') {
      t.status = 'rejected';
      t.error = msg.reason || null;
      t.pendingAction = null;
      renderTransfers();
    }
  }
}

function onUploadError(msg) {
  for (const t of transfers.values()) {
    if (t.direction === 'upload' && t.uploadId === msg.uploadId) {
      t.status = 'error';
      t.error = msg.message || '发送失败';
    }
  }
  for (const [key, entry] of [...v3PendingUploads]) {
    if (entry.uploadId && entry.uploadId === msg.uploadId) {
      entry.status.innerHTML = '';
      entry.status.appendChild(el('span', 'st-error', `发送失败：${msg.message || '未知错误'}`));
      entry.bar.style.width = '0%';
      v3PendingUploads.delete(key);
    }
  }
  renderTransfers();
  toast(msg.message || '发送失败');
}

// ---------- 传输渲染 ----------

function buildTransferNode(t) {
  const node = el('div', 'transfer');
  const head = el('div', 'transfer-head');
  head.appendChild(el('div', 'transfer-name', t.name || '未命名文件'));
  head.appendChild(el('div', 'transfer-size', fmtSize(t.size || 0)));
  node.appendChild(head);

  const meta = el('div', 'transfer-meta');
  node.appendChild(meta);

  const progress = el('div', 'progress');
  const bar = el('div', 'bar');
  progress.appendChild(bar);
  node.appendChild(progress);

  const actions = el('div', 'transfer-actions');
  node.appendChild(actions);

  let pct = 0;

  if (t.direction === 'upload') {
    if (t.status === 'uploading') {
      pct = t.size > 0 ? Math.floor((t.transferred / t.size) * 100) : 0;
      meta.appendChild(el('span', 'st-wait', `上传到本地节点 ${pct}% · ${fmtSize(t.transferred)} / ${fmtSize(t.size)}`));
    } else if (t.status === 'error') {
      meta.appendChild(el('span', 'st-error', `上传失败：${t.error || '未知错误'}`));
    } else {
      meta.appendChild(el('span', '', '上传完成，正在发送…'));
    }
  } else if (t.direction === 'out') {
    const recs = [...t.recipients.values()];
    meta.appendChild(el('span', '', `发送 · ${recs.length} 位成员`));
    let allDone = recs.length > 0;
    let total = 0;
    let doneBytes = 0;
    for (const r of recs) {
      total += t.size;
      if (r.status === 'waiting') {
        allDone = false;
        settled = false;
        meta.appendChild(el('span', 'st-wait', `等待 ${r.nick || '对方'} 接受…`));
      } else if (r.status === 'sending') {
        allDone = false;
        settled = false;
        doneBytes += Math.min(r.transferred || 0, t.size);
        const p = t.size > 0 ? Math.floor((Math.min(r.transferred || 0, t.size) / t.size) * 100) : 0;
        meta.appendChild(el('span', '', `${r.nick || '对方'} ${p}% · ${fmtSize(r.transferred || 0)} / ${fmtSize(t.size)}`));
      } else if (r.status === 'done') {
        doneBytes += t.size;
        meta.appendChild(el('span', 'st-done', `✓ ${r.nick || '对方'} 已完成`));
      } else if (r.status === 'rejected') {
        allDone = false;
        meta.appendChild(el('span', 'st-error', `✕ ${r.nick || '对方'} 已拒绝`));
      } else {
        allDone = false;
        meta.appendChild(el('span', 'st-error', `✕ ${r.nick || '对方'} 失败${r.error ? '：' + r.error : ''}`));
      }
    }
    pct = total > 0 ? Math.floor((doneBytes / total) * 100) : allDone ? 100 : 0;
  } else {
    // 入站
    const who = `${t.fromNick || '匿名'} (${String(t.peerId || '').slice(0, 6)})`;
    if (t.status === 'pending') {
      meta.appendChild(el('span', 'st-wait', `来自 ${who} · 文件请求`));
      if (t.pendingAction === 'accept') {
        actions.appendChild(el('span', '', '已接受，等待对方开始发送…'));
      } else if (t.pendingAction === 'reject') {
        actions.appendChild(el('span', '', '已拒绝'));
      } else {
        const acceptBtn = el('button', 'btn ok small', '接受');
        const rejectBtn = el('button', 'btn danger small', '拒绝');
        acceptBtn.addEventListener('click', () => {
          t.pendingAction = 'accept';
          wsSend({ op: 'accept-file', peerId: t.peerId, offerId: t.offerId });
          renderTransfers();
        });
        rejectBtn.addEventListener('click', () => {
          t.pendingAction = 'reject';
          wsSend({ op: 'reject-file', peerId: t.peerId, offerId: t.offerId });
          renderTransfers();
        });
        actions.appendChild(acceptBtn);
        actions.appendChild(rejectBtn);
      }
    } else if (t.status === 'receiving') {
      pct = t.size > 0 ? Math.floor((t.transferred / t.size) * 100) : 0;
      meta.appendChild(el('span', '', `来自 ${who} · 接收中 ${pct}% · ${fmtSize(t.transferred)} / ${fmtSize(t.size)}`));
    } else if (t.status === 'done') {
      pct = 100;
      meta.appendChild(el('span', 'st-done', `来自 ${who} · 已接收并校验通过`));
      if (t.savedPath) actions.appendChild(el('div', 'saved-path', `已保存：${t.savedPath}`));
    } else if (t.status === 'rejected') {
      meta.appendChild(el('span', '', `来自 ${who} · 已拒绝`));
    } else if (t.status === 'error') {
      meta.appendChild(el('span', 'st-error', `来自 ${who} · 失败：${t.error || '未知错误'}`));
    }
  }

  bar.style.width = Math.max(0, Math.min(100, pct)) + '%';
  return node;
}

function renderTransfers() {
  const items = [...transfers.values()];
  els.transfersSection.hidden = items.length === 0;
  els.transferCount.textContent = String(items.length);
  els.transferList.innerHTML = '';
  // 最新的排在前面
  for (let i = items.length - 1; i >= 0; i--) {
    els.transferList.appendChild(buildTransferNode(items[i]));
  }
}

// ---------- 上传与发送 ----------

function uploadAndSend(file) {
  if (!server.joined) {
    toast('请先加入房间');
    return;
  }
  if (server.peers.length === 0) {
    toast('房间内暂无其他在线成员');
    return;
  }
  const localId = `up-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  const key = `upload:${localId}`;
  transfers.set(key, {
    key,
    direction: 'upload',
    name: file.name,
    size: file.size,
    transferred: 0,
    status: 'uploading',
    uploadId: null,
    error: null,
  });
  renderTransfers();

  const xhr = new XMLHttpRequest();
  xhr.open(
    'POST',
    `/api/upload?name=${encodeURIComponent(file.name)}&mime=${encodeURIComponent(file.type || 'application/octet-stream')}`
  );
  xhr.setRequestHeader('X-WhaleLink-Token', window.__WHALELINK_TOKEN__ || '');
  xhr.responseType = 'json';
  xhr.upload.onprogress = (e) => {
    const t = transfers.get(key);
    if (t && e.lengthComputable) {
      t.transferred = e.loaded;
      renderTransfers();
    }
  };
  xhr.onload = () => {
    const t = transfers.get(key);
    if (xhr.status !== 200) {
      const message = (xhr.response && xhr.response.error) || `上传失败 (${xhr.status})`;
      if (t) {
        t.status = 'error';
        t.error = message;
      }
      renderTransfers();
      toast(message);
      return;
    }
    const info = xhr.response || {};
    if (t) {
      t.uploadId = info.uploadId;
      t.transferred = t.size;
    }
    renderTransfers();
    if (!wsSend({ op: 'send-file', uploadId: info.uploadId })) {
      if (t) {
        t.status = 'error';
        t.error = '与本地服务的连接已断开';
      }
      renderTransfers();
    }
  };
  xhr.onerror = () => {
    const t = transfers.get(key);
    if (t) {
      t.status = 'error';
      t.error = '上传失败：网络错误';
    }
    renderTransfers();
  };
  xhr.send(file);
}

// ---------- 事件分发 ----------

function handleEvent(msg) {
  switch (msg.event) {
    case 'state':
      onState(msg);
      break;
    case 'peer': {
      if (!server.peers.some((p) => p.peerId === msg.peerId)) {
        server.peers.push({ peerId: msg.peerId, nick: msg.nick });
      }
      renderPeers();
      appendSystem(`${msg.nick || '匿名'} 加入了房间`);
      break;
    }
    case 'peer-leave': {
      server.peers = server.peers.filter((p) => p.peerId !== msg.peerId);
      renderPeers();
      appendSystem(`${msg.nick || '匿名'} 离开了房间`);
      break;
    }
    case 'chat':
      if (msg && typeof msg.text === 'string') {
        appendMessage(
          { self: !!msg.self, nick: msg.nick, text: msg.text, ts: msg.ts, from: msg.from },
          true
        );
      }
      break;
    case 'file-offer':
      onFileOffer(msg);
      break;
    case 'file-offered':
      onFileOffered(msg);
      break;
    case 'file-accepted':
      onFileAccepted(msg);
      break;
    case 'file-progress':
      onFileProgress(msg);
      break;
    case 'file-done':
      onFileDone(msg);
      break;
    case 'file-rejected':
      onFileRejected(msg);
      break;
    case 'upload-error':
      onUploadError(msg);
      break;
    // ---------- v3 安全房间 ----------
    case 'v3-created':
      displayV3Keys(msg.key1, msg.key2, msg.joinKey);
      toast('安全房间已创建：请立即保存三把密钥，关闭后无法再次获取');
      break;
    case 'v3-state':
      if (msg.state) server.v3 = msg.state;
      renderPeers();
      renderV3Ui();
      break;
    case 'v3-member-joined':
      if (msg.member) appendSystem(`${msg.member.nick || '匿名'} 加入了房间${msg.member.isAdmin ? '（管理员）' : ''}`);
      break;
    case 'v3-member-left':
      appendSystem(`${msg.nick || '匿名'} 离开了房间${msg.reason === 'ip-banned' ? '（被管理员移出）' : ''}`);
      break;
    case 'v3-chat':
      appendV3Message({ self: !!msg.mine, nick: msg.nick, text: msg.text, ts: msg.ts });
      break;
    case 'v3-file': {
      if (!isV3()) break;
      const prevStatus = v3FileCards.get(msg.fileId)?.info?.status;
      upsertV3FileCard(msg);
      if (els.messageList.hidden) break;
      if (msg.direction === 'in' && msg.status === 'offered' && prevStatus !== 'offered') {
        toast(`${msg.peerNick || '对方'} 发来文件：${msg.name || '未命名文件'}`);
      } else if (msg.status === 'saved' && prevStatus !== 'saved') {
        toast(`已收到文件：${msg.name || '文件'}`);
      } else if (msg.status === 'sent' && prevStatus !== 'sent') {
        toast(`文件已发送给 ${msg.peerNick || '对方'}：${msg.name || '文件'}`);
      } else if (msg.status === 'failed' && prevStatus !== 'failed') {
        toast(`文件传输失败：${msg.error || msg.name || ''}`);
      } else if (msg.status === 'rejected' && prevStatus !== 'rejected' && msg.direction === 'out') {
        toast(`${msg.peerNick || '对方'} 拒绝接收：${msg.name || '文件'}`);
      }
      break;
    }
    case 'v3-file-offered':
      removePendingV3Upload(msg.uploadId);
      break;
    case 'v3-history': {
      appendSystem(`${msg.nick || '管理员'} 向你发送了历史记录`);
      for (const item of Array.isArray(msg.items) ? msg.items : []) {
        if (item && item.kind === 'file') {
          upsertV3FileCard({ ...item, mine: false, direction: 'in', peerNick: item.nick || item.peerNick || '' });
        } else {
          appendV3Message({ self: false, nick: item.nick, text: item.text, ts: item.ts });
        }
      }
      break;
    }
    case 'v3-retained-history': {
      appendSystem('已恢复管理员保存在本机的历史记录');
      for (const item of Array.isArray(msg.items) ? msg.items : []) {
        if (item && item.kind === 'file') {
          upsertV3FileCard({ ...item, historical: true });
        } else {
          appendV3Message({ self: !!item.mine, nick: item.nick, text: item.text, ts: item.ts });
        }
      }
      break;
    }
    case 'v3-wipe':
      resetV3FileUi();
      els.messageList.innerHTML = '';
      appendSystem(`该房间全部历史记录已被强制删除（epoch ${msg.epoch ?? ''}，${msg.reason === 'vote' ? '成员投票' : '管理员密钥2'}）`);
      if (server.v3) server.v3.epoch = msg.epoch;
      break;
    case 'v3-vote':
      appendSystem(`删除历史投票：${msg.votes}/${msg.needed}（房间共 ${msg.total} 人）${msg.alreadyVoted ? '，你已投票' : ''}`);
      break;
    case 'v3-admin-claim-result':
      if (msg.ok) toast('管理员身份验证成功');
      else toast(msg.message || '管理员密钥错误');
      break;
    case 'v3-admin-granted':
      if (server.v3 && msg.sid === server.v3.self?.sid) {
        server.v3.self.isAdmin = true;
      }
      if (server.v3) {
        const m = (server.v3.members || []).find((x) => x.sid === msg.sid);
        if (m) m.isAdmin = true;
      }
      renderPeers();
      renderV3Ui();
      break;
    case 'v3-config':
      if (server.v3) server.v3.room = { ...(server.v3.room || {}), ...(msg.config || {}) };
      renderV3Ui();
      renderPeers();
      break;
    case 'v3-ip-bans':
      server.ipBans = { enabled: !!msg.enabled, bans: Array.isArray(msg.bans) ? msg.bans : [] };
      if (server.v3?.room) server.v3.room.ipBanEnabled = !!msg.enabled;
      renderV3Ui();
      break;
    case 'v3-join-key-created':
      if (server.v3?.room) server.v3.room.joinKeyRequired = true;
      els.v3JoinKeyCreatedText.textContent = msg.key || '';
      els.v3JoinKeyCreated.hidden = !msg.key;
      renderV3Ui();
      toast('加入密钥已生成，只显示这一次，请立即复制');
      break;
    case 'v3-join-key-result':
      if (server.v3?.room) server.v3.room.joinKeyRequired = !!msg.joinKeyRequired;
      renderV3Ui();
      toast(msg.ok ? '加入密钥设置已生效' : '加入密钥验证失败');
      break;
    case 'v3-history-sent':
      toast(`已向 ${msg.to || '成员'} 发送 ${msg.sent || 0} 条历史记录`);
      break;
    case 'v3-left':
      clearV3Keys();
      resetV3FileUi();
      currentRoom = null;
      els.messageList.innerHTML = '';
      if (server.v3) server.v3.joined = false;
      renderChatWatermark(false);
      toast(msg.keepHistory ? '已离开安全房间（管理员历史保留在本机内存，重新加入并验证管理员后恢复）' : '已离开安全房间，本机历史已清空');
      break;
    case 'v3-closed':
      clearV3Keys();
      resetV3FileUi();
      currentRoom = null;
      els.messageList.innerHTML = '';
      if (server.v3) server.v3.joined = false;
      renderChatWatermark(false);
      toast('与安全房间的连接已断开');
      break;
    case 'v3-error':
      els.v3CreateBtn.disabled = false;
      els.v3JoinBtn.disabled = false;
      toast(msg.message || '安全房间操作失败');
      break;
    case 'error': {
      toast(msg.message || '出错了');
      // 重置卡在等待状态的入站请求按钮
      let changed = false;
      for (const t of transfers.values()) {
        if (t.direction === 'in' && t.status === 'pending' && t.pendingAction) {
          t.pendingAction = null;
          changed = true;
        }
      }
      if (changed) renderTransfers();
      break;
    }
    default:
      break;
  }
}

// ---------- WebSocket 连接 ----------

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(window.__WHALELINK_TOKEN__ || '')}`);

  ws.onopen = () => {
    setConn(true, '已连接本地节点');
  };
  ws.onclose = () => {
    if (isV3()) {
      els.roomView.hidden = true;
      renderChatWatermark(false);
    }
    setConn(false, '与本地服务的连接已断开，正在重连…');
    setTimeout(connect, 1500);
  };
  ws.onerror = () => {
    /* onclose 会触发重连 */
  };
  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg && typeof msg === 'object') handleEvent(msg);
  };
}

// ---------- 交互绑定 ----------

function joinRoom() {
  const room = els.roomInput.value.trim();
  if (!room) {
    toast('请输入房间名');
    return;
  }
  const nick = els.nickInput.value.trim() || server.defaultNick || '匿名';
  saveNick(nick);
  els.joinBtn.disabled = true;
  if (!wsSend({ op: 'join', room, passphrase: els.passInput.value, nick })) {
    els.joinBtn.disabled = false;
    toast('本地服务尚未连接，请稍候再试');
  }
  setTimeout(() => {
    els.joinBtn.disabled = false;
  }, 4000);
}

function createV3Room() {
  const room = els.v3RoomInput.value.trim();
  if (!room) {
    toast('请输入安全房间名');
    return;
  }
  const nick = els.nickInput.value.trim();
  const payload = {
    op: 'v3-create',
    room,
    passphrase: els.v3PassInput.value,
    nick,
    joinKeyRequired: els.v3JoinKeyRequired.checked,
  };
  const hub = els.v3HubInput.value.trim();
  if (hub) payload.hubUrl = hub;
  els.v3CreateBtn.disabled = true;
  els.v3JoinBtn.disabled = true;
  if (!wsSend(payload)) {
    els.v3CreateBtn.disabled = false;
    els.v3JoinBtn.disabled = false;
    toast('本地服务尚未连接，请稍候再试');
  }
}

function joinV3Room() {
  const room = els.v3RoomInput.value.trim();
  if (!room) {
    toast('请输入安全房间名');
    return;
  }
  const payload = {
    op: 'v3-join',
    room,
    passphrase: els.v3PassInput.value,
    nick: els.nickInput.value.trim(),
    joinKey: els.v3JoinKeyInput.value.trim(),
  };
  const hub = els.v3HubInput.value.trim();
  if (hub) payload.hubUrl = hub;
  els.v3CreateBtn.disabled = true;
  els.v3JoinBtn.disabled = true;
  if (!wsSend(payload)) {
    els.v3CreateBtn.disabled = false;
    els.v3JoinBtn.disabled = false;
    toast('本地服务尚未连接，请稍候再试');
  }
}

async function copyFromElement(id) {
  const node = $(id);
  const text = node ? node.textContent : '';
  if (!text) {
    toast('没有可复制的内容');
    return;
  }
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = el('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('已复制');
  } catch {
    toast('复制失败，请手动选择复制');
  }
}

function sendChat() {
  const text = els.msgInput.value;
  if (!text.trim()) return;
  if (!server.joined) {
    toast('请先加入房间');
    return;
  }
  if (isV3()) {
    if (!wsSend({ op: 'v3-chat', text })) {
      toast('本地服务尚未连接');
      return;
    }
    els.msgInput.value = '';
    autoResize();
    return;
  }
  if (!wsSend({ op: 'chat', text })) {
    toast('本地服务尚未连接');
    return;
  }
  els.msgInput.value = '';
  autoResize();
}

function autoResize() {
  els.msgInput.style.height = 'auto';
  els.msgInput.style.height = Math.min(els.msgInput.scrollHeight, 140) + 'px';
}

els.joinBtn.addEventListener('click', joinRoom);
els.roomInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') joinRoom();
});
els.passInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') joinRoom();
});
els.v3CreateBtn.addEventListener('click', createV3Room);
els.v3JoinBtn.addEventListener('click', joinV3Room);
els.v3RoomInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') joinV3Room();
});
els.v3PassInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') joinV3Room();
});
els.v3JoinKeyInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') joinV3Room();
});
document.addEventListener('click', (e) => {
  const target = e.target.closest ? e.target.closest('[data-copy]') : null;
  if (target) copyFromElement(target.getAttribute('data-copy'));
});
els.v3DismissKeys.addEventListener('click', () => {
  for (const key of ['v3Key1Text', 'v3Key2Text', 'v3JoinKeyText']) $(key).textContent = '';
  els.v3KeysPanel.hidden = true;
});
els.v3ClaimBtn.addEventListener('click', () => {
  const key = els.v3Key1Input.value.trim();
  if (!key) {
    toast('请输入管理员密钥 1');
    return;
  }
  wsSend({ op: 'v3-claim-admin', key1: key });
  els.v3Key1Input.value = '';
});
els.v3VoteBtn.addEventListener('click', () => {
  wsSend({ op: 'v3-vote' });
  toast('已提交删除历史投票');
});
els.v3DeleteKey2Btn.addEventListener('click', () => {
  const key = els.v3Key2Input.value.trim();
  if (!key) {
    toast('请输入管理员密钥 2');
    return;
  }
  // 二次确认：该操作会清空所有设备上的房间历史，且不可恢复。
  if (!window.confirm('输入管理员密钥2将立即删除所有设备上该房间的全部历史记录，且不可恢复。继续？')) return;
  wsSend({ op: 'v3-key2', key2: key });
  els.v3Key2Input.value = '';
});
els.v3KeepToggle.addEventListener('change', () => {
  wsSend({ op: 'v3-set-admin-keep', enabled: els.v3KeepToggle.checked });
});
els.v3JoinKeyToggle.addEventListener('change', () => {
  wsSend({ op: els.v3JoinKeyToggle.checked ? 'v3-join-key-enable' : 'v3-join-key-disable' });
});
els.v3NewJoinKeyBtn.addEventListener('click', () => {
  wsSend({ op: 'v3-join-key-enable' });
});
els.v3OnionToggle.addEventListener('change', () => {
  wsSend({ op: 'v3-set-onion-only', enabled: els.v3OnionToggle.checked });
});
els.v3IpBanToggle.addEventListener('change', () => {
  wsSend({ op: 'v3-set-ip-ban-enabled', enabled: els.v3IpBanToggle.checked });
});
els.v3BanIpBtn.addEventListener('click', () => {
  const ip = els.v3BanIpInput.value.trim();
  if (!ip) {
    toast('请输入要封禁的 IP 或 CIDR');
    return;
  }
  wsSend({ op: 'v3-ban-ip', ip });
  els.v3BanIpInput.value = '';
});
els.v3UnbanIpBtn.addEventListener('click', () => {
  const ip = els.v3BanIpInput.value.trim();
  if (!ip) {
    toast('请输入要解除封禁的 IP 或 CIDR');
    return;
  }
  wsSend({ op: 'v3-unban-ip', ip });
  els.v3BanIpInput.value = '';
});
els.leaveBtn.addEventListener('click', () => {
  wsSend({ op: 'leave' });
});
els.nickInput.addEventListener('change', () => {
  const v = els.nickInput.value.trim();
  if (v) saveNick(v);
});
els.sendBtn.addEventListener('click', sendChat);
els.msgInput.addEventListener('input', autoResize);
els.msgInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendChat();
  }
});
els.sendFileBtn.addEventListener('click', () => {
  if (isV3() && !getV3TargetMember()) {
    const count = (server.v3 && server.v3.members) ? server.v3.members.length : 0;
    toast(count ? '请先在输入区选择文件接收人' : '房间内暂无其他成员');
    return;
  }
  els.fileInput.click();
});
els.fileInput.addEventListener('change', () => {
  const files = [...els.fileInput.files];
  els.fileInput.value = '';
  if (isV3()) {
    handleV3FileSelection(files);
    return;
  }
  for (const f of files) uploadAndSend(f);
});

// 拖拽发送
let dragDepth = 0;
const hasFiles = (e) => {
  if (!e.dataTransfer) return false;
  return [...(e.dataTransfer.types || [])].includes('Files');
};
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  if (server.joined) els.dropOverlay.hidden = false;
});
window.addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
});
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) els.dropOverlay.hidden = true;
});
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  els.dropOverlay.hidden = true;
  const files = [...e.dataTransfer.files];
  if (!server.joined) {
    toast('请先加入房间');
    return;
  }
  if (isV3()) {
    handleV3FileSelection(files);
    return;
  }
  for (const f of files) uploadAndSend(f);
});

// 初始化
els.nickInput.value = loadNick();
connect();
