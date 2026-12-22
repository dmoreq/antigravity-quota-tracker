import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pruneLegacyUnassigned, queryUsage, refreshIndex, resetIndex, runDoctor } from '../lib/token_indexer.mjs';

function makeTestEnv(rootDir) {
  const desktopDir = path.join(rootDir, 'desktop');
  const ideDir = path.join(rootDir, 'ide');
  const cliDir = path.join(rootDir, 'cli');
  fs.mkdirSync(path.join(desktopDir, 'brain'), { recursive: true });
  fs.mkdirSync(path.join(ideDir, 'brain'), { recursive: true });
  fs.mkdirSync(path.join(cliDir, 'brain'), { recursive: true });
  const stateDir = path.join(rootDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  return {
    env: {
      HOME: rootDir,
      ANTIGRAVITY_APP_DATA_DIR: desktopDir,
      ANTIGRAVITY_IDE_DATA_DIR: ideDir,
      ANTIGRAVITY_CLI_DATA_DIR: cliDir,
    },
    paths: {
      indexFile: path.join(stateDir, 'index.json'),
      backupFile: path.join(stateDir, 'index.json.bak'),
      lockFile: path.join(stateDir, 'index.lock'),
      logFile: path.join(stateDir, 'indexer.log'),
      overrideFile: path.join(stateDir, 'override.json'),
      killSwitchFile: path.join(stateDir, 'disabled'),
    },
    desktopDir,
    ideDir,
    cliDir,
  };
}

describe('token_indexer', () => {
  it('scans Desktop + CLI, excludes transcript_full.jsonl, compacts >32d to weekly, and handles cold delta', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ix-'));
    try {
      const ctx = makeTestEnv(tmp);
      const hotLog = path.join(ctx.desktopDir, 'brain', 'conv-hot', '.system_generated', 'logs', 'transcript.jsonl');
      const dupLog = path.join(ctx.desktopDir, 'brain', 'conv-hot', '.system_generated', 'logs', 'transcript_full.jsonl');
      const oldLog = path.join(ctx.cliDir, 'brain', 'conv-old', '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(hotLog), { recursive: true });
      fs.mkdirSync(path.dirname(oldLog), { recursive: true });

      fs.writeFileSync(hotLog, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-29T10:00:00Z', model: 'gemini-4-hydrogen-medium', input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 500 }) + '\n');
      fs.writeFileSync(dupLog, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-29T10:00:00Z', model: 'gemini-4-hydrogen-medium', input_tokens: 999999, output_tokens: 999999 }) + '\n');
      fs.writeFileSync(oldLog, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-09-01T10:00:00Z', model: 'claude-sonnet-4-6', input_tokens: 200, cache_read_tokens: 800, output_tokens: 100 }) + '\n');

      const now = new Date('2026-11-29T12:00:00Z');
      const res = refreshIndex({ paths: ctx.paths, env: ctx.env, nowUtc: now });
      assert.equal(res.status, 'ok');
      assert.ok(res.index.hot_conversations['desktop:conv-hot']);
      assert.equal(res.index.hot_conversations['cli:conv-old'], undefined);
      assert.ok(res.index.cold_cursors['cli:conv-old']);
      assert.ok(Object.keys(res.index.weekly_rollups).some((k) => k.startsWith('2026-W36|cli|claude-sonnet-4-6|unassigned')));

      // Append new turn to oldLog -> only delta is ingested, no double counting
      fs.appendFileSync(oldLog, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, created_at: '2026-11-29T11:00:00Z', model: 'claude-sonnet-4-6', input_tokens: 50, output_tokens: 25 }) + '\n');
      const res2 = refreshIndex({ paths: ctx.paths, env: ctx.env, nowUtc: now });
      const allView = queryUsage(res2.index, { window: 'all', nowUtc: now, tzOffsetMinutes: 0 });
      assert.equal(allView.summary.input_tokens, 1250);
      assert.equal(allView.summary.cache_read_tokens, 9800);
      assert.equal(allView.summary.output_tokens, 625);
      assert.equal(allView.by_account.length, 1);
      assert.equal(allView.by_account[0].account, 'unassigned');
      assert.equal(allView.by_account[0].input_tokens, 1250);

      // forceRebuild after compaction must not double-count weekly_rollups
      const oldLog2 = path.join(ctx.cliDir, 'brain', 'conv-old2', '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(oldLog2), { recursive: true });
      fs.writeFileSync(oldLog2, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-09-02T10:00:00Z', model: 'claude-sonnet-4-6', input_tokens: 300, output_tokens: 30 }) + '\n');
      refreshIndex({ paths: ctx.paths, env: ctx.env, nowUtc: now });
      const rebuilt = refreshIndex({ paths: ctx.paths, env: ctx.env, forceRebuild: true, nowUtc: now });
      const afterRebuild = queryUsage(rebuilt.index, { window: 'all', nowUtc: now, tzOffsetMinutes: 0 });
      assert.equal(afterRebuild.summary.input_tokens, 1550);

      // Deleting compacted transcript GCs its cold_cursor on next full scan
      fs.unlinkSync(oldLog2);
      const afterGc = refreshIndex({ paths: ctx.paths, env: ctx.env, nowUtc: now });
      assert.equal(afterGc.index.cold_cursors['cli:conv-old2'], undefined);

      // schema_version > 1 is strictly read-only and unmodified
      fs.writeFileSync(ctx.paths.indexFile, JSON.stringify({ schema_version: 2, marker: 'keep' }));
      const guardRes = refreshIndex({ paths: ctx.paths, env: ctx.env, nowUtc: now });
      assert.equal(guardRes.status, 'unsupported_schema');
      assert.equal(JSON.parse(fs.readFileSync(ctx.paths.indexFile, 'utf8')).marker, 'keep');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports delta-level account attribution, corrupt quarantine, kill-switch, and doctor/reset', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ix2-'));
    try {
      const ctx = makeTestEnv(tmp);
      const log = path.join(ctx.desktopDir, 'brain', 'conv-1', '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.writeFileSync(log, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-29T10:00:00Z', model: 'gemini-4-hydrogen-medium', input_tokens: 100, output_tokens: 10 }) + '\n');

      refreshIndex({ paths: ctx.paths, env: ctx.env, targetTranscript: log, activeEmail: 'a@example.com', hookEvent: 'Stop' });
      fs.appendFileSync(log, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, created_at: '2026-11-29T11:00:00Z', model: 'gemini-4-hydrogen-medium', input_tokens: 200, output_tokens: 20 }) + '\n');
      const r2 = refreshIndex({ paths: ctx.paths, env: ctx.env, targetTranscript: log, activeEmail: 'b@example.com', hookEvent: 'Stop' });

      const viewA = queryUsage(r2.index, { window: 'today', account: 'a@example.com', tzOffsetMinutes: 0, nowUtc: new Date('2026-11-29T12:00:00Z') });
      const viewB = queryUsage(r2.index, { window: 'today', account: 'b@example.com', tzOffsetMinutes: 0, nowUtc: new Date('2026-11-29T12:00:00Z') });
      const viewAll = queryUsage(r2.index, { window: 'today', knownAccounts: ['quota@example.com'], tzOffsetMinutes: 0, nowUtc: new Date('2026-11-29T12:00:00Z') });
      assert.equal(viewA.summary.input_tokens, 100);
      assert.equal(viewB.summary.input_tokens, 200);
      assert.equal(viewAll.by_account.length, 2);
      assert.equal(viewAll.by_account[0].account, 'b@example.com');
      assert.equal(viewAll.by_account[0].total_tokens, 220);
      assert.equal(viewAll.by_account[1].account, 'a@example.com');
      assert.equal(viewAll.by_session.length, 1);
      assert.equal(viewAll.by_session[0].session_id, 'conv-1');
      assert.deepEqual(viewAll.by_session[0].accounts, ['a@example.com', 'b@example.com']);
      assert.ok(viewAll.accounts_available.includes('quota@example.com'));
      assert.equal(viewAll.by_project.length, 1);

      // Prune legacy unassigned and set tracking_since_utc baseline
      const pruneRes = pruneLegacyUnassigned(ctx.paths, { sinceUtc: '2026-11-29T10:30:00Z' });
      assert.equal(pruneRes.status, 'ok');
      const afterPrune = queryUsage(refreshIndex({ paths: ctx.paths, env: ctx.env }).index, { window: 'today', tzOffsetMinutes: 0, nowUtc: new Date('2026-11-29T12:00:00Z') });
      assert.equal(afterPrune.by_account.length, 2);

      const sessView = queryUsage(r2.index, { window: 'session', tzOffsetMinutes: 0, nowUtc: new Date('2026-11-29T12:00:00Z') });
      assert.equal(sessView.filters.session_id, 'conv-1');
      assert.equal(sessView.resolved_range.session_last_ts_utc, '2026-11-29T11:00:00.000Z');

      // Corrupt index quarantine
      fs.writeFileSync(ctx.paths.indexFile, '{broken-json');
      const r3 = refreshIndex({ paths: ctx.paths, env: ctx.env });
      assert.equal(r3.index.diagnostics.recovery.recovered_from_corrupt, true);

      // Kill switch
      const rKill = refreshIndex({ paths: ctx.paths, env: { ...ctx.env, ANTIGRAVITY_USAGE_DISABLED: '1' } });
      assert.equal(rKill.status, 'disabled');

      // Doctor & Reset
      const doc = runDoctor(ctx.paths, ctx.env);
      assert.equal(doc.healthy, true);
      assert.equal(resetIndex(ctx.paths).status, 'reset');
      assert.equal(fs.existsSync(ctx.paths.indexFile), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('computes previous_summary period deltas, per-period usd, and total_cache_saved_usd', () => {
    const now = new Date('2026-12-03T12:00:00Z');
    const mockIndex = {
      schema_version: 1,
      updated_at_utc: now.toISOString(),
      hot_conversations: {
        'desktop:c-prev': {
          source: 'desktop',
          conv_id: 'c-prev',
          project: 'agy-quotas',
          last_ts_utc: '2026-11-24T10:00:00Z',
          buckets: {
            '2026-11-24T10|gemini-4-hydrogen-medium|a@test.com': { in: 1000, cr: 1000, out: 100, n: 1 },
          },
        },
        'desktop:c-curr': {
          source: 'desktop',
          conv_id: 'c-curr',
          project: 'agy-quotas',
          last_ts_utc: '2026-12-03T10:00:00Z',
          buckets: {
            '2026-12-03T10|gemini-4-hydrogen-medium|a@test.com': { in: 2000, cr: 8000, out: 200, n: 2 },
          },
        },
      },
      weekly_rollups: {},
      cold_cursors: {},
      diagnostics: {},
    };

    const res = queryUsage(mockIndex, { window: '7d', includeUsd: true, nowUtc: now, tzOffsetMinutes: 0 });
    assert.equal(res.summary.total_tokens, 10_200);
    assert.ok(res.previous_summary);
    assert.equal(res.previous_summary.total_tokens, 2_100);
    assert.equal(res.previous_summary.request_count, 1);
    assert.ok(res.by_period[0].usd > 0);
    assert.ok(res.pricing.total_cache_saved_usd > 0);
    assert.equal(res.by_session[0].project, 'agy-quotas');
  });

  it('indexes Antigravity IDE brain root and inherits parent project for subagents/swarm', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ide-'));
    try {
      const ctx = makeTestEnv(tmp);
      const ideLog = path.join(ctx.ideDir, 'brain', 'ide-conv-1', '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(ideLog), { recursive: true });
      fs.writeFileSync(ideLog, JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-19T08:00:00Z',
        model: 'gemini-4-hydrogen-medium',
        input_tokens: 400,
        cache_read_tokens: 600,
        output_tokens: 100,
      }) + '\n');

      const parentLog = path.join(ctx.desktopDir, 'brain', 'p-1', '.system_generated', 'logs', 'transcript.jsonl');
      const childLog = path.join(ctx.desktopDir, 'brain', 'c-sub-1', '.system_generated', 'logs', 'transcript.jsonl');
      const subDir = path.join(ctx.desktopDir, 'brain', 'p-1', '.system_generated', 'subagents');
      fs.mkdirSync(path.dirname(parentLog), { recursive: true });
      fs.mkdirSync(path.dirname(childLog), { recursive: true });
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, 'c-sub-1.json'), JSON.stringify({ conversationId: 'c-sub-1', role: 'researcher' }));
      fs.writeFileSync(parentLog, JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-19T08:00:00Z',
        model: 'gemini-4-hydrogen-medium',
        input_tokens: 500,
        output_tokens: 50,
        content: '/Users/dev/Workspace/personal/demo-repo/index.js',
      }) + '\n');
      fs.writeFileSync(childLog, JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-19T08:01:00Z',
        model: 'gemini-4-hydrogen-medium',
        input_tokens: 200,
        output_tokens: 20,
      }) + '\n');

      const now = new Date('2026-12-19T12:00:00Z');
      const res = refreshIndex({ paths: ctx.paths, env: ctx.env, nowUtc: now });
      assert.equal(res.status, 'ok');
      assert.ok(res.index.hot_conversations['ide:ide-conv-1']);
      assert.equal(res.index.hot_conversations['desktop:c-sub-1'].parent_conv_id, 'p-1');
      assert.equal(res.index.hot_conversations['desktop:c-sub-1'].project, 'demo-repo');

      const ideOnly = queryUsage(res.index, { window: 'today', source: 'ide', nowUtc: now, tzOffsetMinutes: 0 });
      assert.equal(ideOnly.summary.total_tokens, 1100);
      assert.equal(ideOnly.by_model[0].sources.ide.input_tokens, 400);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
