import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  formatPoolCell,
  loadSnapshots,
  parseArgs,
  renderQuotaDashboard,
  runCli,
  saveSnapshots,
} from '../bin/quota_tracker.mjs';

describe('quota_tracker CLI', () => {
  it('formats pool cells across healthy, warning, critical, and replenished states', () => {
    const now = new Date();
    assert.match(formatPoolCell(null, now)[0], /Không có/);

    const past = new Date(now.getTime() - 600_000).toISOString();
    const [repTxt, repFrac] = formatPoolCell({ remaining_fraction: 0.1, reset_time: past }, now);
    assert.match(repTxt, /100%/);
    assert.equal(repFrac, 1.0);

    const future = new Date(now.getTime() + 9000_000).toISOString();
    assert.match(formatPoolCell({ remaining_fraction: 0.85, reset_time: future }, now)[0], /🟢/);
    assert.match(formatPoolCell({ remaining_fraction: 0.35, reset_time: null }, now)[0], /🟡/);
    assert.match(formatPoolCell({ remaining_fraction: 0.05, reset_time: null }, now)[0], /🔴/);
  });

  it('saves and loads snapshots with 0600 permissions and renders Quota dashboard', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qt-'));
    try {
      const snapFile = path.join(tmp, 'snaps.json');
      assert.deepEqual(loadSnapshots(snapFile), { accounts: {} });
      saveSnapshots({ accounts: { 'a@example.com': { email: 'a@example.com', plan: 'Pro', pools: { gemini_5h: { remaining_fraction: 0.8 }, claude_5h: { remaining_fraction: 0.5 }, gemini_weekly: { remaining_fraction: 0.9 }, claude_weekly: { remaining_fraction: 0.7 } } } } }, snapFile);
      assert.equal(fs.statSync(snapFile).mode & 0o777, 0o600);

      const lines = [];
      renderQuotaDashboard(loadSnapshots(snapFile), 'a@example.com', { full: false, write: (s) => lines.push(s) });
      assert.ok(lines.some((l) => l.includes('Gemini 5h')));
      const fullLines = [];
      renderQuotaDashboard(loadSnapshots(snapFile), 'a@example.com', { full: true, write: (s) => fullLines.push(s) });
      assert.ok(fullLines.some((l) => l.includes('Gemini Wk')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects invalid flag combinations with exit code 2 and runs --usage --json', async () => {
    assert.throws(() => parseArgs(['--window', '7d']), /require --usage/);
    assert.throws(() => parseArgs(['--usage', '--full']), /cannot be combined/);
    assert.throws(() => parseArgs(['--usage', '--watch']), /cannot be combined/);

    const helpOut = execFileSync(process.execPath, ['bin/quota_tracker.mjs', '--help'], { encoding: 'utf8' });
    assert.match(helpOut, /Usage Options/);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-'));
    try {
      const desktopDir = path.join(tmp, 'desktop');
      const stateDir = path.join(tmp, 'state');
      fs.mkdirSync(stateDir, { recursive: true });
      const log = path.join(desktopDir, 'brain', 'c1', '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.writeFileSync(log, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: new Date().toISOString(), model: 'gemini-4-hydrogen-medium', input_tokens: 500, output_tokens: 50 }) + '\n');

      const paths = {
        snapshotFile: path.join(stateDir, 'snap.json'),
        indexFile: path.join(stateDir, 'index.json'),
        backupFile: path.join(stateDir, 'index.json.bak'),
        lockFile: path.join(stateDir, 'index.lock'),
        logFile: path.join(stateDir, 'indexer.log'),
        overrideFile: path.join(stateDir, 'override.json'),
        killSwitchFile: path.join(stateDir, 'disabled'),
      };
      const env = { HOME: tmp, ANTIGRAVITY_APP_DATA_DIR: desktopDir, ANTIGRAVITY_CLI_DATA_DIR: path.join(tmp, 'cli') };

      const code = await runCli(['--usage', '--window', '7d', '--json'], { paths, env });
      assert.equal(code, 0);
      assert.equal(await runCli(['--window', '7d'], { paths, env }), 2);
      assert.equal(await runCli(['--set', 'a@b.com', '--gemini', 'abc'], { paths, env }), 2);

      fs.writeFileSync(paths.overrideFile, '{bad');
      assert.equal(await runCli(['--usage', '--usd'], { paths, env }), 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
