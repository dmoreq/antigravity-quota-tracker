import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class LockTimeoutError extends Error {
  constructor(message = 'Timed out waiting for index lock') {
    super(message);
    this.name = 'LockTimeoutError';
    this.code = 'LOCK_TIMEOUT';
  }
}

function sleepSync(ms) {
  if (ms <= 0) return;
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function tryClearStaleLock(lockPath, staleMs) {
  try {
    const st = fs.lstatSync(lockPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const ageMs = Date.now() - st.mtimeMs;
    if (ageMs < staleMs) return false;
    let pid = null;
    try {
      const raw = fs.readFileSync(lockPath, 'utf8');
      const parsed = JSON.parse(raw);
      pid = parsed && Number.isInteger(parsed.pid) ? parsed.pid : null;
    } catch {
      // Corrupt or empty lock older than staleMs can be cleared safely
    }
    if (pid !== null && isProcessAlive(pid)) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Acquire an exclusive lockfile via O_CREAT | O_EXCL | O_RDWR (0600) with stale-lock recovery.
 */
export function withFileLock(lockPath, { timeoutMs = 2000, staleMs = 10000 } = {}, fn) {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR;
  let fd = -1;

  while (true) {
    try {
      fd = fs.openSync(lockPath, flags, 0o600);
      const meta = JSON.stringify({ pid: process.pid, ts: Date.now() });
      fs.writeSync(fd, meta, 0, 'utf8');
      break;
    } catch (err) {
      if (err && err.code !== 'EEXIST') throw err;
      if (tryClearStaleLock(lockPath, staleMs)) continue;
      if (Date.now() >= deadline) {
        throw new LockTimeoutError(`Lock busy: ${path.basename(lockPath)}`);
      }
      const jitter = 10 + Math.floor(Math.random() * 20);
      sleepSync(Math.min(jitter, Math.max(1, deadline - Date.now())));
    }
  }

  try {
    return fn();
  } finally {
    try {
      if (fd >= 0) fs.closeSync(fd);
    } catch { /* ignore */ }
    try {
      fs.unlinkSync(lockPath);
    } catch { /* ignore */ }
  }
}

function assertNotSymlink(targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink target: ${path.basename(targetPath)}`);
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
}

/**
 * Rename src to dst with bounded retry for transient EPERM/EBUSY errors (e.g., Windows AV/indexers).
 */
export function renameWithRetrySync(src, dst, { maxAttempts = 5, baseDelayMs = 15, renameFn = fs.renameSync } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      renameFn(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      const code = err && err.code;
      if ((code !== 'EPERM' && code !== 'EBUSY') || attempt === maxAttempts) {
        throw err;
      }
      sleepSync(baseDelayMs * attempt);
    }
  }
  throw lastErr;
}

/**
 * Atomically write JSON with 0600 permissions created upfront via O_EXCL | O_NOFOLLOW.
 */
export function atomicWriteJson(targetPath, payload, { compact = true, writeBackup = false } = {}) {
  assertNotSymlink(targetPath);
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const json = compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2);
  if (typeof json !== 'string') {
    throw new Error('Failed to serialize JSON payload');
  }

  const nofollow = fs.constants.O_NOFOLLOW || 0;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | nofollow;
  const tmpName = `${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);

  const fd = fs.openSync(tmpPath, flags, 0o600);
  try {
    fs.writeFileSync(fd, json, 'utf8');
    fs.fsyncSync(fd);
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
  fs.closeSync(fd);

  try {
    if (writeBackup && fs.existsSync(targetPath)) {
      const bakPath = `${targetPath}.bak`;
      try {
        assertNotSymlink(bakPath);
        const bakTmp = path.join(dir, `${path.basename(bakPath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
        const bfd = fs.openSync(bakTmp, flags, 0o600);
        try {
          fs.writeFileSync(bfd, fs.readFileSync(targetPath));
          fs.fsyncSync(bfd);
        } finally {
          fs.closeSync(bfd);
        }
        renameWithRetrySync(bakTmp, bakPath);
      } catch { /* best-effort backup */ }
    }
    renameWithRetrySync(tmpPath, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Quarantine a corrupt JSON file with 0600 permissions and retain at most maxBackups.
 */
export function quarantineCorruptFile(targetPath, maxBackups = 2) {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch {
    return null;
  }
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const backupName = `${base}.corrupt.${ts}`;
  const backupPath = path.join(dir, backupName);
  fs.renameSync(targetPath, backupPath);
  try { fs.chmodSync(backupPath, 0o600); } catch { /* ignore */ }

  try {
    const prefix = `${base}.corrupt.`;
    const existing = fs.readdirSync(dir)
      .filter((name) => name.startsWith(prefix))
      .sort()
      .reverse();
    for (const old of existing.slice(maxBackups)) {
      try { fs.unlinkSync(path.join(dir, old)); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  return backupName;
}

const LOG_MAX_BYTES = 256 * 1024;

/**
 * Append a structural-only JSON error record (no emails, conversationIds, or paths) with 256KB rotation.
 */
export function logStructuredError(logPath, record) {
  try {
    assertNotSymlink(logPath);
    try {
      const st = fs.statSync(logPath);
      if (st.size >= LOG_MAX_BYTES) {
        const rotated = `${logPath}.1`;
        try { fs.renameSync(logPath, rotated); } catch { /* ignore */ }
        try { fs.chmodSync(rotated, 0o600); } catch { /* ignore */ }
      }
    } catch { /* file does not exist yet */ }

    const safeRecord = {
      ts: new Date().toISOString(),
      component: String(record.component || ''),
      stage: String(record.stage || ''),
      error_code: String(record.error_code || ''),
      exception_type: String(record.exception_type || ''),
      duration_ms: Number.isFinite(record.duration_ms) ? Math.round(record.duration_ms) : null,
    };
    const nofollow = fs.constants.O_NOFOLLOW || 0;
    const fd = fs.openSync(logPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | nofollow, 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(safeRecord) + '\n', 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch { /* logging must never crash caller */ }
}

/**
 * Parse ISO-8601 string or numeric/string Unix epoch seconds into a UTC Date, or null.
 */
export function parseIsoOrEpoch(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    const d = new Date(value * 1000);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    if (/^\d+$/.test(text)) {
      const sec = Number(text);
      if (!Number.isFinite(sec) || sec <= 0) return null;
      const d = new Date(sec * 1000);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(text);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/**
 * Strip OSC, CSI, and C0/C1 control sequences before terminal rendering.
 */
export function stripTerminalControls(value) {
  return String(value ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}
