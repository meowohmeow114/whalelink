// test/v3-watermark.test.js — v3 接收文件 IP/MAC 水印单元测试
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyWatermark, embedWatermark, extractWatermark } from '../src/v3/watermark.js';

const META = { v: 1, ip: '198.51.100.23', mac: 'AA:BB:CC:DD:EE:FF', fileId: '0123456789abcdef0123456789abcdef', receivedAt: '2026-12-16T00:00:00.000Z' };

test('水印：通用尾部嵌入与提取', () => {
  const src = Buffer.from('hello watermark\n'.repeat(10), 'utf8');
  const result = applyWatermark(src, { ip: META.ip, mac: META.mac, fileId: META.fileId, receivedAt: META.receivedAt });
  assert.equal(result.kind, 'trailer');
  assert.ok(result.buffer.subarray(0, src.length).equals(src));
  assert.ok(result.buffer.length > src.length);
  const found = extractWatermark(result.buffer);
  assert.deepEqual(found, { ...META, kind: 'trailer' });
});

test('水印：PNG tEXt、JPEG COM、ZIP 注释、PDF 注释', () => {
  // 1x1 透明 PNG
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  const pngOut = embedWatermark(png, META);
  assert.equal(pngOut.kind, 'png');
  assert.equal(extractWatermark(pngOut.buffer).kind, 'png');
  assert.equal(extractWatermark(pngOut.buffer).ip, META.ip);
  assert.ok(pngOut.buffer.subarray(0, 8).equals(png.subarray(0, 8)));
  // 再次嵌入应替换旧水印而不是叠加
  const pngAgain = embedWatermark(pngOut.buffer, { ...META, ip: '198.51.100.99' });
  const pngText = extractWatermark(pngAgain.buffer);
  assert.equal(pngText.ip, '198.51.100.99');
  assert.equal(pngAgain.buffer.toString('latin1').split('tEXt').length - 1, 1); // 重复嵌入替换旧水印，只保留一个 tEXt

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xff, 0xd9]);
  const jpgOut = embedWatermark(jpeg, META);
  assert.equal(jpgOut.kind, 'jpeg');
  assert.equal(extractWatermark(jpgOut.buffer).kind, 'jpeg');
  assert.equal(extractWatermark(jpgOut.buffer).mac, META.mac);

  const zip = Buffer.alloc(22);
  zip.writeUInt32LE(0x06054b50, 0);
  const zipOut = embedWatermark(zip, META);
  assert.equal(zipOut.kind, 'zip');
  assert.equal(extractWatermark(zipOut.buffer).kind, 'zip');
  assert.equal(extractWatermark(zipOut.buffer).ip, META.ip);

  const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'latin1');
  const pdfOut = embedWatermark(pdf, META);
  assert.equal(pdfOut.kind, 'pdf');
  const pdfFound = extractWatermark(pdfOut.buffer);
  assert.equal(pdfFound.kind, 'pdf');
  assert.equal(pdfFound.fileId, META.fileId);
});
