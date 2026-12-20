import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LockTimeoutError,
  atomicWriteJson,
  logStructuredError,
  parseIsoOrEpoch,
  quarantineCorruptFile,
  renameWithRetrySync,
  stripTerminalControls,
  withFileLock,
} from '../lib/storage.mjs';

describe('storage', () => {
  it('writes JSON atomically with 0600 permissions and rejects symlinks', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-st-'));
    try {
      const target = path.join(tmp, 'index.json');
      atomicWriteJson(target, { ok: true }, { compact: true, writeBackup: true });
      assert.equal(fs.lstatSync(target).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { ok: true });

      // Second write creates .bak
      atomicWriteJson(target, { ok: 2 }, { compact: true, writeBackup: true });
      assert.deepEqual(JSON.parse(fs.readFileSync(`${target}.bak`, 'utf8')), { ok: true });

      const linkPath = path.join(tmp, 'link.json');
      fs.symlinkSync(target, linkPath);
      assert.throws(() => atomicWriteJson(linkPath, { bad: true }), /symlink/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('acquires exclusive lock and recovers stale lock with dead PID', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lk-'));
    try {
      const lockPath = path.join(tmp, 'test.lock');
      const result = withFileLock(lockPath, { timeoutMs: 500 }, () => 42);
      assert.equal(result, 42);
      assert.equal(fs.existsSync(lockPath), false);

      // Simulate active lock held by current process -> times out
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ts: Date.now() }), { mode: 0o600 });
      assert.throws(() => withFileLock(lockPath, { timeoutMs: 60 }, () => 1), LockTimeoutError);
      fs.unlinkSync(lockPath);

      // Simulate stale lock with dead PID -> recovered
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 9999999, ts: Date.now() - 20000 }), { mode: 0o600 });
      const past = new Date(Date.now() - 20000);
      fs.utimesSync(lockPath, past, past);
      assert.equal(withFileLock(lockPath, { timeoutMs: 200, staleMs: 5000 }, () => 99), 99);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('quarantines corrupt files and retains at most maxBackups', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qr-'));
    try {
      const target = path.join(tmp, 'idx.json');
      for (let i = 0; i < 3; i++) {
        fs.writeFileSync(target, `{bad-${i}`, { mode: 0o600 });
        const name = quarantineCorruptFile(target, 2);
        assert.ok(name && name.startsWith('idx.json.corrupt.'));
      }
      const backups = fs.readdirSync(tmp).filter((n) => n.startsWith('idx.json.corrupt.'));
      assert.ok(backups.length <= 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('logs structural JSON without paths/PII and strips OSC/CSI controls', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lg-'));
    try {
      const logPath = path.join(tmp, 'indexer.log');
      logStructuredError(logPath, { component: 'hook', stage: 'lock', error_code: 'LOCK_TIMEOUT', exception_type: 'LockTimeoutError', duration_ms: 12 });
      const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
      assert.equal(lines.length, 1);
      assert.equal(JSON.parse(lines[0]).error_code, 'LOCK_TIMEOUT');

      const dirty = 'hello\x1b]0;evil\x07\x1b[31mworld\x1b[0m\x00!';
      assert.equal(stripTerminalControls(dirty), 'helloworld!');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('parses ISO and epoch timestamps', () => {
    assert.equal(parseIsoOrEpoch(null), null);
    assert.equal(parseIsoOrEpoch(0), null);
    assert.equal(parseIsoOrEpoch(-5), null);
    assert.equal(parseIsoOrEpoch(1700000000).getUTCFullYear(), 2023);
    assert.equal(parseIsoOrEpoch('1700000000').getUTCFullYear(), 2023);
    assert.equal(parseIsoOrEpoch('2026-11-01T12:00:00Z').getUTCHours(), 12);
    assert.equal(parseIsoOrEpoch('2026-11-01T19:00:00+07:00').getUTCHours(), 12);
    assert.equal(parseIsoOrEpoch('invalid'), null);
  });

  it('retries renameWithRetrySync on transient EPERM/EBUSY errors', () => {
    let attempts = 0;
    renameWithRetrySync('a', 'b', {
      maxAttempts: 4,
      baseDelayMs: 1,
      renameFn: () => {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error('busy');
          err.code = attempts === 1 ? 'EPERM' : 'EBUSY';
          throw err;
        }
      },
    });
    assert.equal(attempts, 3);

    assert.throws(() => {
      renameWithRetrySync('a', 'b', {
        maxAttempts: 2,
        baseDelayMs: 1,
        renameFn: () => {
          const err = new Error('perm');
          err.code = 'ENOENT';
          throw err;
        },
      });
    }, /perm/);
  });
});
