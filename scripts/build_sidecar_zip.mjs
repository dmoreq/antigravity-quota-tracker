#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIDECAR_DIR = path.join(REPO_ROOT, 'sidecars', 'quota-ui');
const LIB_DIR = path.join(REPO_ROOT, 'lib');
const OUT_ZIP = path.join(REPO_ROOT, 'sidecars', 'quota-ui.zip');

const SIDECAR_FILES = [
  'app.js',
  'icon.svg',
  'index.html',
  'server.cjs',
  'session-view.js',
  'sidecar.json',
  'styles.css',
  'theme-init.js',
  'usage-view.js',
];

const LIB_FILES = [
  'constants.mjs',
  'model_meta.mjs',
  'pricing.json',
  'pricing.mjs',
  'session_analyzer.mjs',
  'storage.mjs',
  'token_indexer.mjs',
  'transcript_parser.mjs',
];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildDeterministicZip(entries) {
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  // Fixed DOS time/date: 1980-01-01 00:00:00 -> time=0, date=0x0021
  const dosTime = 0;
  const dosDate = 0x0021;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = entry.data;
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    const crc = crc32(raw);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // Deflate
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, compressed);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function collectEntries() {
  const entries = [];
  for (const f of SIDECAR_FILES) {
    entries.push({ name: `quota-ui/${f}`, data: fs.readFileSync(path.join(SIDECAR_DIR, f)) });
  }
  for (const f of LIB_FILES) {
    entries.push({ name: `quota-ui/lib/${f}`, data: fs.readFileSync(path.join(LIB_DIR, f)) });
  }
  return entries;
}

// Compare by content (name, CRC32, size) instead of raw bytes: deflate output
// differs across Node/zlib builds, so byte equality fails across platforms.
function readZipManifest(buf) {
  const eocd = buf.length - 22;
  if (eocd < 0 || buf.readUInt32LE(eocd) !== 0x06054b50) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return null;
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    out.push(`${buf.toString('utf8', p + 46, p + 46 + nameLen)}:${buf.readUInt32LE(p + 16)}:${buf.readUInt32LE(p + 24)}`);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out.join('\n');
}

const isCheck = process.argv.includes('--check');
const zipBuf = buildDeterministicZip(collectEntries());

if (isCheck) {
  if (!fs.existsSync(OUT_ZIP)) {
    process.stderr.write('sidecars/quota-ui.zip is missing\n');
    process.exit(1);
  }
  const existing = fs.readFileSync(OUT_ZIP);
  if (readZipManifest(existing) !== readZipManifest(zipBuf)) {
    process.stderr.write('sidecars/quota-ui.zip is out of date. Run: node scripts/build_sidecar_zip.mjs\n');
    process.exit(1);
  }
  process.stdout.write('sidecars/quota-ui.zip is up to date.\n');
} else {
  fs.writeFileSync(OUT_ZIP, zipBuf);
  process.stdout.write(`Built ${OUT_ZIP} (${zipBuf.length} bytes)\n`);
}
