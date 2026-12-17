// src/v3/files.js — v3 端到端文件传输的本地文件辅助
//
// 这里只处理本机路径与受管文件；文件内容加密/分块在 client.js 中完成。
// 删除策略：只删除仍在 WhaleLink 托管目录内、且内容与记录匹配的文件；
// 用户已经移动/改名的文件不在托管路径上，因此不会被追删。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MAX_FILE_SIZE = 512 * 1024 * 1024; // 512 MiB
export const FILE_CHUNK_SIZE = 64 * 1024; // 64 KiB

/** 去掉路径分隔符、Windows 保留字符与设备名，返回可安全落盘的文件名。 */
export function sanitizeFileName(raw, fallback = 'file.bin') {
  let name = String(raw ?? '').replace(/\\/g, '/');
  name = name.split('/').pop() || '';
  name = name
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (name.length > 180) {
    const ext = path.extname(name).slice(0, 24);
    const base = name.slice(0, Math.max(1, 180 - ext.length));
    name = `${base}${ext}`;
  }
  if (!name || name === '.' || name === '..') name = fallback;
  const baseName = name.split('.')[0].toUpperCase();
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(baseName)) name = `_${name}`;
  return name || fallback;
}

/** target 是否是 root 目录内的普通路径（不含 root 本身）。 */
export function isPathInside(rootDir, targetPath) {
  if (!rootDir || !targetPath) return false;
  const root = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  const rel = path.relative(root, target);
  return !!rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function sha256FileSync(filePath) {
  const fd = fs.openSync(filePath, 'r');
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** 选择一个不会覆盖已有文件的落盘路径。 */
export function uniqueDestination(dir, rawName) {
  const safe = sanitizeFileName(rawName);
  const ext = path.extname(safe);
  const base = safe.slice(0, safe.length - ext.length) || 'file';
  let candidate = path.join(dir, safe);
  let n = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${n})${ext}`);
    n++;
    if (n > 100000) throw new Error('无法为接收文件生成唯一路径');
  }
  return candidate;
}

/** 文件是否仍在 root 目录内且大小、SHA-256 与记录一致。 */
export function fileMatchesDescriptor(filePath, rootDir, { size, sha256 }) {
  try {
    if (!isPathInside(rootDir, filePath)) return false;
    const st = fs.lstatSync(filePath);
    if (!st.isFile()) return false;
    if (Number(size) >= 0 && st.size !== Number(size)) return false;
    if (sha256 && sha256FileSync(filePath) !== sha256) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * 删除一个受管文件。返回 true 表示确实删除了；文件已被移动/删除/替换时返回 false，
 * 不尝试在别处查找或删除。
 */
export function deleteManagedFile(descriptor, rootDir) {
  if (!descriptor || !descriptor.path) return false;
  if (!fileMatchesDescriptor(descriptor.path, rootDir, descriptor)) return false;
  try {
    fs.unlinkSync(descriptor.path);
    return true;
  } catch {
    return false;
  }
}
