import crypto from 'node:crypto';
import os from 'node:os';

// 数字水印：在接收方最终落盘前嵌入接收者本机 IP/MAC 与 fileId。
// PNG 用 tEXt 元数据、JPEG 用 COM 段、ZIP 用 EOCD 注释、PDF 用末尾注释，
// 其他文件追加可见的 WhaleLink trailer。水印是嵌入式标记，不是 DRM。
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_KEYWORD = 'WhaleLink';
const COM_PREFIX = 'WhaleLink-Watermark: ';
const ZIP_MARK = 'WhaleLink-Watermark: ';
const TRAILER_START = '\n-----WHALELINK-WATERMARK-----\n';
const TRAILER_END = '\n-----END-WHALELINK-WATERMARK-----\n';

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function normalizeMac(mac) {
  const hex = String(mac || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
  if (hex.length !== 12) return '00:00:00:00:00:00';
  return hex.match(/.{2}/g).join(':');
}

function normalizeIp(ip) {
  return String(ip || '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/^::ffff:/i, '') || '0.0.0.0';
}

export function getLocalWatermarkInfo() {
  const envIp = process.env.WHALELINK_WATERMARK_IP;
  const envMac = process.env.WHALELINK_WATERMARK_MAC;
  if (envIp || envMac) {
    return { ip: normalizeIp(envIp || '127.0.0.1'), mac: normalizeMac(envMac) };
  }
  const ifaces = os.networkInterfaces();
  let fallback = null;
  for (const entries of Object.values(ifaces)) {
    for (const item of entries || []) {
      if (!item || !item.mac || item.mac === '00:00:00:00:00:00') continue;
      if (item.family === 'IPv4' && !item.internal) {
        return { ip: normalizeIp(item.address), mac: normalizeMac(item.mac) };
      }
      if (!fallback) fallback = { ip: normalizeIp(item.address), mac: normalizeMac(item.mac) };
    }
  }
  if (fallback) return fallback;
  return { ip: '127.0.0.1', mac: '00:00:00:00:00:00' };
}

export function createWatermarkMeta({ fileId = '', ip, mac, receivedAt } = {}) {
  const local = getLocalWatermarkInfo();
  return {
    v: 1,
    ip: normalizeIp(ip ?? local.ip),
    mac: normalizeMac(mac ?? local.mac),
    fileId: String(fileId || ''),
    receivedAt: receivedAt || new Date().toISOString(),
  };
}

function mergePng(buf, payload) {
  const textData = Buffer.concat([Buffer.from(PNG_KEYWORD, 'latin1'), Buffer.from([0]), Buffer.from(payload, 'utf8')]);
  const type = Buffer.from('tEXt', 'latin1');
  const chunk = Buffer.alloc(12 + textData.length);
  chunk.writeUInt32BE(textData.length, 0);
  type.copy(chunk, 4);
  textData.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([type, textData])), 8 + textData.length);
  const parts = [PNG_SIG];
  let offset = 8;
  let inserted = false;
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const end = offset + 12 + len;
    if (end > buf.length) throw new Error('PNG 结构损坏');
    const name = buf.subarray(offset + 4, offset + 8).toString('latin1');
    const data = buf.subarray(offset + 8, offset + 8 + len);
    const isOld = name === 'tEXt' && data.subarray(0, PNG_KEYWORD.length + 1).equals(Buffer.from(`${PNG_KEYWORD}\0`, 'latin1'));
    if (name === 'IEND' && !inserted) {
      parts.push(chunk);
      inserted = true;
    }
    if (!isOld) parts.push(buf.subarray(offset, end));
    offset = end;
  }
  if (!inserted) throw new Error('PNG 缺少 IEND');
  return Buffer.concat(parts);
}

function mergeJpeg(buf, payload) {
  const body = Buffer.from(COM_PREFIX + payload, 'utf8');
  const seg = Buffer.alloc(4 + body.length);
  seg[0] = 0xff;
  seg[1] = 0xfe;
  seg.writeUInt16BE(body.length + 2, 2);
  body.copy(seg, 4);
  // 保留原文件；重复嵌入时会出现多个 COM 段，extract 取最后一个。
  return Buffer.concat([buf.subarray(0, 2), seg, buf.subarray(2)]);
}

function findZipEocd(buf) {
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

function mergeZip(buf, payload) {
  const eocd = findZipEocd(buf);
  if (eocd < 0) throw new Error('ZIP 缺少 EOCD');
  const oldLen = buf.readUInt16LE(eocd + 20);
  const oldComment = buf.subarray(eocd + 22, eocd + 22 + oldLen).toString('utf8');
  const withoutOld = oldComment
    .split(/\r?\n/)
    .filter((line) => !line.startsWith(ZIP_MARK))
    .join('\n')
    .trim();
  const nextComment = `${withoutOld ? `${withoutOld}\n` : ''}${ZIP_MARK}${payload}`;
  const commentBuf = Buffer.from(nextComment, 'utf8');
  if (commentBuf.length > 0xffff) throw new Error('ZIP 注释过长');
  const out = Buffer.concat([buf.subarray(0, eocd + 22), commentBuf]);
  out.writeUInt16LE(commentBuf.length, eocd + 20);
  return out;
}

export function embedWatermark(buf, meta) {
  const payload = JSON.stringify(meta || createWatermarkMeta());
  if (payload.length > 4000) throw new Error('水印过大');
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) {
    return { buffer: mergePng(buf, payload), kind: 'png' };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { buffer: mergeJpeg(buf, payload), kind: 'jpeg' };
  }
  if (buf.length >= 22 && buf[0] === 0x50 && buf[1] === 0x4b && findZipEocd(buf) >= 0) {
    try {
      return { buffer: mergeZip(buf, payload), kind: 'zip' };
    } catch {
      // 无法写 ZIP 注释时退回通用尾部水印。
    }
  }
  if (buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-') {
    const text = `\n% ${COM_PREFIX}${payload}\n`;
    return { buffer: Buffer.concat([buf, Buffer.from(text, 'utf8')]), kind: 'pdf' };
  }
  const trailer = `${TRAILER_START}${payload}${TRAILER_END}`;
  return { buffer: Buffer.concat([buf, Buffer.from(trailer, 'utf8')]), kind: 'trailer' };
}

function parsePayload(text) {
  try {
    const obj = JSON.parse(String(text || '').trim());
    if (!obj || obj.v !== 1 || typeof obj.ip !== 'string' || typeof obj.mac !== 'string') return null;
    return obj;
  } catch {
    return null;
  }
}

function extractPng(buf) {
  let offset = 8;
  let result = null;
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const end = offset + 12 + len;
    if (end > buf.length) break;
    const name = buf.subarray(offset + 4, offset + 8).toString('latin1');
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (name === 'tEXt') {
      const nul = data.indexOf(0);
      if (nul > 0 && data.subarray(0, nul).toString('latin1') === PNG_KEYWORD) {
        const parsed = parsePayload(data.subarray(nul + 1).toString('utf8'));
        if (parsed) result = parsed;
      }
    }
    offset = end;
    if (name === 'IEND') break;
  }
  return result;
}

function extractJpeg(buf) {
  let offset = 2;
  let result = null;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) break;
    const marker = buf[offset + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker >= 0xd0 && marker <= 0xd7) {
      offset += 2;
      continue;
    }
    const len = buf.readUInt16BE(offset + 2);
    if (len < 2 || offset + 2 + len > buf.length) break;
    if (marker === 0xfe) {
      const text = buf.subarray(offset + 4, offset + 2 + len).toString('utf8');
      if (text.startsWith(COM_PREFIX)) {
        const parsed = parsePayload(text.slice(COM_PREFIX.length));
        if (parsed) result = parsed;
      }
    }
    offset += 2 + len;
  }
  return result;
}

function extractZip(buf) {
  const eocd = findZipEocd(buf);
  if (eocd < 0) return null;
  const len = buf.readUInt16LE(eocd + 20);
  const comment = buf.subarray(eocd + 22, eocd + 22 + len).toString('utf8');
  for (const line of comment.split(/\r?\n/).reverse()) {
    if (!line.startsWith(ZIP_MARK)) continue;
    const parsed = parsePayload(line.slice(ZIP_MARK.length));
    if (parsed) return parsed;
  }
  return null;
}

function extractText(buf) {
  const text = buf.toString('utf8');
  const marker = `% ${COM_PREFIX}`;
  let idx = text.lastIndexOf(marker);
  if (idx !== -1) {
    const line = text.slice(idx + marker.length).split(/\r?\n/)[0];
    const parsed = parsePayload(line);
    if (parsed) return parsed;
  }
  const start = text.lastIndexOf(TRAILER_START);
  const end = text.lastIndexOf(TRAILER_END);
  if (start !== -1 && end !== -1 && end > start) {
    const parsed = parsePayload(text.slice(start + TRAILER_START.length, end));
    if (parsed) return parsed;
  }
  return null;
}

export function extractWatermark(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  try {
    if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) {
      const found = extractPng(buf);
      if (found) return { ...found, kind: 'png' };
    }
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      const found = extractJpeg(buf);
      if (found) return { ...found, kind: 'jpeg' };
    }
    if (buf.length >= 22 && buf[0] === 0x50 && buf[1] === 0x4b) {
      const found = extractZip(buf);
      if (found) return { ...found, kind: 'zip' };
    }
  } catch {
    /* 继续尝试文本末尾 */
  }
  const found = extractText(buf);
  return found ? { ...found, kind: buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-' ? 'pdf' : 'trailer' } : null;
}

/** 对给定文件内容嵌入水印，返回新的缓冲区、字节数与 SHA-256。 */
export function applyWatermark(buf, { fileId = '', ip, mac, receivedAt } = {}) {
  const meta = createWatermarkMeta({ fileId, ip, mac, receivedAt });
  const { buffer, kind } = embedWatermark(buf, meta);
  return {
    buffer,
    kind,
    meta,
    size: buffer.length,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
  };
}

export default {
  getLocalWatermarkInfo,
  createWatermarkMeta,
  embedWatermark,
  extractWatermark,
  applyWatermark,
};
