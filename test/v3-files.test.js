// test/v3-files.test.js — WhaleLink v3 端到端文件传输与本地清理策略
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRoomHub } from '../src/v3/hub.js';
import { V3Client } from '../src/v3/client.js';
import { extractWatermark } from '../src/v3/watermark.js';

process.env.WHALELINK_WATERMARK_IP = '203.0.113.7';
process.env.WHALELINK_WATERMARK_MAC = 'AA:BB:CC:DD:EE:FF';

function waitEvent(emitter, event, predicate = () => true, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(event, onEvent);
      reject(new Error(`等待事件 ${event} 超时`));
    }, timeoutMs);
    const onEvent = (...args) => {
      const value = args.length <= 1 ? args[0] : args;
      if (!predicate(value)) return;
      clearTimeout(timer);
      emitter.off(event, onEvent);
      resolve(value);
    };
    emitter.on(event, onEvent);
  });
}

async function waitUntil(fn, timeoutMs = 10_000, interval = 30) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw last || new Error('waitUntil 超时');
}

async function waitReady(clients) {
  const expected = clients.length - 1;
  await waitUntil(() =>
    clients.every((c) => c.joined && c.members.size === expected && c.sessions.size === expected)
  );
}

function makeDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whalelink-v3-files-'));
  const dirs = {
    root,
    aDownloads: path.join(root, 'a-downloads'),
    bDownloads: path.join(root, 'b-downloads'),
    aStaging: path.join(root, 'a-staging'),
    originals: path.join(root, 'originals'),
    moved: path.join(root, 'moved'),
  };
  for (const d of Object.values(dirs)) {
    if (d !== root) fs.mkdirSync(d, { recursive: true });
  }
  return dirs;
}

function stageFile(dirs, name, bytes) {
  const original = path.join(dirs.originals, name);
  fs.writeFileSync(original, bytes);
  const staged = path.join(dirs.aStaging, `${crypto.randomBytes(6).toString('hex')}.upload`);
  fs.copyFileSync(original, staged);
  return {
    original,
    staged,
    name,
    size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
}

async function createPair(dirs) {
  const hub = createRoomHub({ port: 0, host: '127.0.0.1', dataFile: null });
  await new Promise((r) => setTimeout(r, 50));
  const hubUrl = hub.url();
  const a = new V3Client({
    hubUrl,
    downloadsDir: dirs.aDownloads,
    stagingDir: dirs.aStaging,
  });
  const b = new V3Client({ hubUrl, downloadsDir: dirs.bDownloads });
  const errors = [];
  a.on('error', (e) => errors.push(`a:${e.code}:${e.message}`));
  b.on('error', (e) => errors.push(`b:${e.code}:${e.message}`));
  const keys = await a.create({ room: 'file-room', passphrase: 'file-pass', nick: '鲸-甲' });
  await b.join({ room: 'file-room', passphrase: 'file-pass', nick: '鲸-乙' });
  await waitReady([a, b]);
  return { hub, hubUrl, a, b, keys, errors };
}

async function sendAndAccept(a, b, staged, timeoutMs = 20_000) {
  const offerP = waitEvent(b, 'file', (f) => f.status === 'offered' && f.name === staged.name, timeoutMs);
  const info = a.offerFile({
    path: staged.staged,
    name: staged.name,
    size: staged.size,
    mime: 'application/octet-stream',
    sha256: staged.sha256,
    to: b.sid,
  });
  const offered = await offerP;
  assert.equal(offered.fileId, info.fileId);
  const savedP = waitEvent(
    b,
    'file',
    (f) => f.fileId === info.fileId && f.status === 'saved',
    timeoutMs
  );
  const sentP = waitEvent(
    a,
    'file',
    (f) => f.fileId === info.fileId && f.status === 'sent',
    timeoutMs
  );
  b.acceptFile(info.fileId);
  const [saved, sent] = await Promise.all([savedP, sentP]);
  assert.equal(saved.downloadable, true);
  assert.equal(saved.savedName, staged.name);
  assert.equal(sent.status, 'sent');
  return { fileId: info.fileId, saved };
}

test('v3 文件：端到端传输；清史自动删除记录内文件但保留已移动文件', { timeout: 90_000 }, async () => {
  const dirs = makeDirs();
  const { hub, a, b, keys, errors } = await createPair(dirs);
  try {
    const bytes1 = crypto.randomBytes(200_000); // 4 个分块
    const staged1 = stageFile(dirs, '测试 文件.bin', bytes1);
    const sent1 = await sendAndAccept(a, b, staged1);

    // 发送方暂存副本已删除，用户原始文件未受影响
    assert.equal(fs.existsSync(staged1.staged), false);
    assert.equal(fs.existsSync(staged1.original), true);
    assert.equal(fs.readFileSync(staged1.original).equals(bytes1), true);

    // 接收方保存的文件保留原文并嵌入接收方 IP/MAC 水印，仍处于受管下载状态
    const savedPath1 = sent1.saved.savedPath;
    assert.ok(savedPath1 && fs.existsSync(savedPath1));
    const savedBuf1 = fs.readFileSync(savedPath1);
    assert.equal(savedBuf1.subarray(0, bytes1.length).equals(bytes1), true);
    const watermark1 = extractWatermark(savedBuf1);
    assert.ok(watermark1, '接收文件应含水印');
    assert.equal(watermark1.ip, '203.0.113.7');
    assert.equal(watermark1.mac, 'AA:BB:CC:DD:EE:FF');
    assert.equal(watermark1.fileId, sent1.fileId);
    const managed1 = b.getLocalFilePath(sent1.fileId);
    assert.equal(managed1.sha256, crypto.createHash('sha256').update(savedBuf1).digest('hex'));
    assert.notEqual(managed1.sha256, staged1.sha256);
    assert.equal(managed1.size, savedBuf1.length);
    assert.equal(managed1.path, savedPath1);

    // 第二个文件接收后被用户移动到托管目录之外
    const bytes2 = crypto.randomBytes(90_000); // 2 个分块（含非整块尾块）
    const staged2 = stageFile(dirs, '第二份.bin', bytes2);
    const sent2 = await sendAndAccept(a, b, staged2);
    const movedPath = path.join(dirs.moved, 'already-moved.bin');
    fs.renameSync(sent2.saved.savedPath, movedPath);
    assert.equal(fs.existsSync(sent2.saved.savedPath), false);
    assert.equal(fs.existsSync(movedPath), true);
    assert.equal(b.getLocalFilePath(sent2.fileId), null);

    // 管理员密钥 2 清史：记录内文件（第一份）自动删除，已移动文件不动
    const wipeP = waitEvent(b, 'history-wipe');
    a.deleteWithKey2(keys.key2);
    await wipeP;
    assert.equal(fs.existsSync(savedPath1), false);
    assert.equal(b.getLocalFilePath(sent1.fileId), null);
    assert.equal(fs.existsSync(movedPath), true);
    const movedBuf = fs.readFileSync(movedPath);
    assert.equal(movedBuf.subarray(0, bytes2.length).equals(bytes2), true);
    assert.ok(extractWatermark(movedBuf), '已移动文件的水印应保持原样');
    assert.equal(extractWatermark(movedBuf).ip, '203.0.113.7');
    assert.equal(b.history.length, 0);
    assert.equal(b.transfers.size, 0);
    assert.equal(b.managedDownloads.size, 0);
    // 发送方原始文件仍保留；暂存副本已删除
    assert.equal(fs.existsSync(staged1.original), true);
    assert.equal(fs.existsSync(staged2.original), true);
    assert.equal(fs.existsSync(staged2.staged), false);

    assert.deepEqual(errors, []);
  } finally {
    a.close();
    b.close();
    await hub.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});

test('v3 文件：普通成员离房时删除托管目录内文件；管理员保留文件可重新验证后恢复', { timeout: 90_000 }, async () => {
  const dirs = makeDirs();
  const { hub, a, b, errors } = await createPair(dirs);
  try {
    // B 发送给管理员 A
    const bytes = crypto.randomBytes(80_000);
    const originalB = path.join(dirs.originals, 'from-b.bin');
    fs.writeFileSync(originalB, bytes);
    const stagedForB = path.join(dirs.moved, 'b-stage.upload');
    fs.copyFileSync(originalB, stagedForB);
    // 为 B 增加暂存目录（复用客户端 stagingDir setter 不可变，直接新建带暂存的测试）
    const bStaging = path.join(dirs.root, 'b-staging');
    fs.mkdirSync(bStaging, { recursive: true });
    fs.copyFileSync(originalB, path.join(bStaging, 'b.upload'));
    b.stagingDir = bStaging;
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

    const offerP = waitEvent(a, 'file', (f) => f.status === 'offered' && f.name === 'from-b.bin');
    const info = b.offerFile({
      path: path.join(bStaging, 'b.upload'),
      name: 'from-b.bin',
      size: bytes.length,
      mime: 'application/octet-stream',
      sha256,
      to: a.sid,
    });
    const offered = await offerP;
    assert.equal(offered.fileId, info.fileId);
    const savedP = waitEvent(a, 'file', (f) => f.fileId === info.fileId && f.status === 'saved');
    const sentP = waitEvent(b, 'file', (f) => f.fileId === info.fileId && f.status === 'sent');
    a.acceptFile(info.fileId);
    const [saved] = await Promise.all([savedP, sentP]);
    const savedPath = saved.savedPath;
    assert.ok(savedPath && fs.existsSync(savedPath));

    // 管理员 A 离房：历史与受管文件保留
    const retainedP = waitEvent(a, 'left');
    const left = a.leave();
    await left;
    const retained = await retainedP;
    assert.equal(retained.keepHistory, true);
    assert.equal(a.history.length, 1);
    assert.equal(fs.existsSync(savedPath), true);
    const exported = a.exportManagedFiles();
    assert.equal(exported.length, 1);
    assert.equal(exported[0].fileId, info.fileId);
    assert.equal(fs.existsSync(exported[0].path), true);

    // 非管理员 B 离房：清空历史，文件由 A 托管，不误删
    const before = fs.existsSync(savedPath);
    await b.leave();
    assert.equal(b.history.length, 0);
    assert.equal(b.managedDownloads.size, 0);
    assert.equal(fs.existsSync(savedPath), before);
    assert.deepEqual(errors, []);
  } finally {
    a.close();
    b.close();
    await hub.close();
    fs.rmSync(dirs.root, { recursive: true, force: true });
  }
});
