// Regression tests for the WhaleLink watermark scanner EXE.
// Run: node scanner/tests/test-scanner.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const scannerRoot = path.resolve(here, '..');
const fixtures = path.join(here, 'fixtures');
const distExe = path.join(scannerRoot, 'dist', 'WhaleLinkWatermarkScanner', 'WhaleLinkWatermarkScanner.exe');
const binExe = path.join(scannerRoot, 'dist', 'bin', 'WhaleLinkWatermarkScanner.exe');
const exe = fs.existsSync(distExe) ? distExe : binExe;
assert.ok(fs.existsSync(exe), `scanner executable not found: ${exe}`);

// Keep the report path under the project: os.tmpdir() may return an 8.3 short
// path (C:\Users\MEOWOH~1\...), which Qt 5's QFile cannot open on this machine.
const tmp = fs.mkdtempSync(path.join(here, '.tmp-'));

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function scan(file) {
  const report = path.join(tmp, 'report.json');
  fs.rmSync(report, { force: true });
  const result = spawnSync(exe, ['--scan', file, '--report', report], { stdio: 'ignore' });
  assert.equal(result.error, undefined, `failed to launch scanner: ${result.error}`);
  const deadline = Date.now() + 20000;
  while (!fs.existsSync(report) && Date.now() < deadline) sleep(50);
  assert.ok(fs.existsSync(report), `scanner did not produce a report for ${path.basename(file)}`);
  return JSON.parse(fs.readFileSync(report, 'utf8'));
}

const network = { mode: 'network', ip: '10.26.14.87', mac: '0C:91:60:7E:20:18' };
const session = '2883c29f0dee18c07d1e0976ecf49254';
const fileMeta = {
  fileId: '0123456789abcdef0123456789abcdef',
  ip: '198.51.100.42',
  mac: 'AA:BB:CC:DD:EE:FF',
  receivedAt: '2026-12-17T06:00:00.000Z',
};
const cases = [
  {
    name: 'network screenshot at 1x',
    fixture: 'network_original.png',
    check(r) {
      assert.equal(r.ok, true);
      assert.equal(r.chat.found, true);
      assert.equal(r.chat.mode, 'network');
      assert.equal(r.chat.ip, network.ip);
      assert.equal(r.chat.mac, network.mac);
      assert.equal(r.chat.label, `${network.ip}|${network.mac}`);
      assert.equal(r.chat.shiftCol, 18);
      assert.equal(r.chat.shiftRow, 3);
      assert.ok(r.chat.confidence > 20);
    },
  },
  {
    name: 'session-only screenshot',
    fixture: 'session_original.png',
    check(r) {
      assert.equal(r.ok, true);
      assert.equal(r.chat.found, true);
      assert.equal(r.chat.mode, 'session');
      assert.equal(r.chat.sessionId, session);
      assert.equal(r.chat.ip, '');
      assert.equal(r.chat.mac, '');
    },
  },
  {
    name: 'arbitrary screenshot scale 0.83',
    fixture: 'network_0.83.png',
    check(r) {
      assert.equal(r.ok, true);
      assert.equal(r.chat.mode, 'network');
      assert.equal(r.chat.ip, network.ip);
      assert.equal(r.chat.mac, network.mac);
      assert.ok(Math.abs(r.chat.scale - 0.83) < 0.01);
    },
  },
  {
    name: 'arbitrary screenshot scale 2.3',
    fixture: 'network_2.3.png',
    check(r) {
      assert.equal(r.ok, true);
      assert.equal(r.chat.mode, 'network');
      assert.equal(r.chat.ip, network.ip);
      assert.equal(r.chat.mac, network.mac);
      assert.ok(Math.abs(r.chat.scale - 2.3) < 0.02);
    },
  },
  {
    name: 'resized JPEG screenshot',
    fixture: 'network_1.5.jpg',
    check(r) {
      assert.equal(r.ok, true);
      assert.equal(r.chat.mode, 'network');
      assert.equal(r.chat.ip, network.ip);
      assert.equal(r.chat.mac, network.mac);
    },
  },
  {
    name: 'PNG chat + embedded file watermark',
    fixture: 'file-png-png.png',
    check(r) {
      assert.equal(r.ok, true);
      assert.equal(r.chat.mode, 'network');
      assert.equal(r.chat.ip, network.ip);
      assert.equal(r.chat.mac, network.mac);
      assert.equal(r.file.found, true);
      assert.equal(r.file.format, 'PNG tEXt');
      assert.deepEqual(
        { fileId: r.file.fileId, ip: r.file.ip, mac: r.file.mac, receivedAt: r.file.receivedAt },
        fileMeta,
      );
    },
  },
  {
    name: 'JPEG file watermark',
    fixture: 'file-jpg-jpeg.jpg',
    check(r) {
      assert.equal(r.ok, true);
      assert.equal(r.file.found, true);
      assert.equal(r.file.format, 'JPEG COM');
      assert.equal(r.file.ip, fileMeta.ip);
      assert.equal(r.file.mac, fileMeta.mac);
    },
  },
  {
    name: 'ZIP file watermark',
    fixture: 'file-zip-zip.zip',
    check(r) {
      assert.equal(r.ok, true);
      assert.equal(r.file.found, true);
      assert.equal(r.file.format, 'ZIP 注释');
      assert.equal(r.file.fileId, fileMeta.fileId);
      assert.equal(r.file.receivedAt, fileMeta.receivedAt);
    },
  },
  {
    name: 'PDF file watermark',
    fixture: 'file-pdf-pdf.pdf',
    check(r) {
      assert.equal(r.ok, true);
      assert.equal(r.file.found, true);
      assert.equal(r.file.format, 'PDF 注释');
      assert.equal(r.file.ip, fileMeta.ip);
      assert.equal(r.file.mac, fileMeta.mac);
    },
  },
  {
    name: 'generic trailer file watermark',
    fixture: 'file-txt-trailer.txt',
    check(r) {
      assert.equal(r.ok, true);
      assert.equal(r.chat.found, false);
      assert.equal(r.file.found, true);
      assert.equal(r.file.format, 'trailer');
      assert.equal(r.file.fileId, fileMeta.fileId);
      assert.equal(r.file.ip, fileMeta.ip);
    },
  },
  {
    name: 'image without watermark',
    fixture: 'plain.png',
    check(r) {
      assert.equal(r.ok, false);
      assert.equal(r.chat.found, false);
      assert.equal(r.file.found, false);
    },
  },
  {
    name: 'random noise is not a watermark',
    fixture: 'noise.png',
    check(r) {
      assert.equal(r.ok, false);
      assert.equal(r.chat.found, false);
      assert.equal(r.file.found, false);
    },
  },
];

let failed = 0;
for (const testCase of cases) {
  const fixture = path.join(fixtures, testCase.fixture);
  try {
    assert.ok(fs.existsSync(fixture), `missing fixture: ${testCase.fixture}`);
    const report = scan(fixture);
    testCase.check(report);
    const detail = report.chat.found
      ? `${report.chat.mode} scale=${report.chat.scale}${report.file.found ? ` + ${report.file.format}` : ''}`
      : (report.file.found ? report.file.format : 'no watermark');
    console.log(`ok ${testCase.name} (${detail})`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${testCase.name}: ${err.message}`);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${cases.length - failed}/${cases.length} scanner tests passed`);
process.exit(failed ? 1 : 0);
