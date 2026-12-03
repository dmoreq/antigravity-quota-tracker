import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CTX_CRIT,
  analyzeTranscriptFile,
  computeCostTrend,
  computeOptimumScore,
  createSessionCache,
  findLatestSessionId,
  resolveSessionTranscript,
} from '../lib/session_analyzer.mjs';
import { loadPricing } from '../lib/pricing.mjs';

describe('session_analyzer', () => {
  it('parses multi-turn transcripts, tool calls, errors, unmetered steps, and malformed lines', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sa-'));
    try {
      const desktopDir = path.join(tmp, 'desktop');
      const convId = '11111111-2222-3333-4444-555555555555';
      const transcriptPath = path.join(desktopDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });

      const lines = [
        JSON.stringify({
          type: 'USER_INPUT',
          step_index: 0,
          created_at: '2026-12-03T10:00:00Z',
          content: '<USER_REQUEST>Build session analytics</USER_REQUEST>',
        }),
        '{malformed json line',
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          created_at: '2026-12-03T10:00:05Z',
          model: 'gemini-4-hydrogen-medium',
          input_tokens: 10_000,
          cache_read_tokens: 0,
          output_tokens: 500,
          tool_calls: [{ name: 'read_file', args: { Path: '/tmp/foo.mjs' } }],
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          created_at: '2026-12-03T10:00:12Z',
          model: 'gemini-4-hydrogen-medium',
          input_tokens: 2_000,
          cache_read_tokens: 10_000,
          output_tokens: 300,
          error: 'minor warning',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 3,
          created_at: '2026-12-03T10:00:20Z',
          model: 'custom-executor',
        }),
      ];
      fs.writeFileSync(transcriptPath, lines.join('\n') + '\n');

      const env = { HOME: tmp, ANTIGRAVITY_APP_DATA_DIR: desktopDir, ANTIGRAVITY_CLI_DATA_DIR: path.join(tmp, 'cli') };
      const resolved = resolveSessionTranscript(convId, env);
      assert.ok(resolved);
      assert.equal(resolved.convId, convId);
      assert.equal(findLatestSessionId(env), convId);

      // Reject path traversal
      assert.equal(resolveSessionTranscript('../etc/passwd', env), null);

      const catalog = loadPricing({ overridePath: path.join(tmp, 'none.json') });
      const rep = analyzeTranscriptFile(resolved.realPath, convId, { catalog });

      assert.equal(rep.title, 'Build session analytics');
      assert.equal(rep.user_turn_count, 1);
      assert.equal(rep.token_step_count, 2);
      assert.equal(rep.model_step_count, 3);
      assert.equal(rep.tool_call_count, 1);
      assert.equal(rep.error_count, 1);
      assert.equal(rep.duration_seconds, 20);
      assert.equal(rep.totals.input_tokens, 22_000);
      assert.equal(rep.totals.cached_tokens, 10_000);
      assert.equal(rep.totals.output_tokens, 800);
      assert.ok(rep.totals.cache_saved > 0);
      assert.equal(rep.tools[0].name, 'read_file');
      assert.equal(rep.turns[0].step_count, 3);
      assert.equal(rep.steps[2].has_usage, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('computes Optimum Score states (wait, ok, near, new) and Cost Trend', () => {
    const waitRes = computeOptimumScore(
      [{ input_tokens: 5_000, cached_tokens: 0, uncached_input_tokens: 5_000, cost: 0.01, step_index: 1 }],
      5_000,
      0,
      1
    );
    assert.equal(waitRes.state, 'wait');
    assert.equal(waitRes.score, 100);

    const healthySteps = Array.from({ length: 8 }, (_, i) => ({
      step_index: i + 1,
      input_tokens: 30_000,
      cached_tokens: 28_000,
      uncached_input_tokens: 2_000,
      cost: 0.01,
    }));
    const okRes = computeOptimumScore(healthySteps, 30_000, 93.3, 2);
    assert.equal(okRes.state, 'ok');
    assert.ok(okRes.score >= 55);

    const nearSteps = Array.from({ length: 10 }, (_, i) => ({
      step_index: i + 1,
      input_tokens: 170_000,
      cached_tokens: 120_000,
      uncached_input_tokens: 50_000,
      cost: 0.1 + i * 0.02,
    }));
    const nearRes = computeOptimumScore(nearSteps, 170_000, 70, 4);
    assert.ok(nearRes.state === 'near' || nearRes.state === 'new');

    const critSteps = Array.from({ length: 12 }, (_, i) => ({
      step_index: i + 1,
      input_tokens: CTX_CRIT + 20_000,
      cached_tokens: 10_000,
      uncached_input_tokens: CTX_CRIT + 10_000,
      cost: 0.5,
    }));
    const newRes = computeOptimumScore(critSteps, CTX_CRIT + 20_000, 5, 5);
    assert.equal(newRes.state, 'new');
    assert.ok(newRes.score < 25);

    const trend = computeCostTrend([
      { cost: 0.01 }, { cost: 0.02 }, { cost: 0.05 }, { cost: 0.10 },
    ]);
    assert.equal(trend.trend_state, 'up_fast');
    assert.ok(trend.slope_per_step > 0);
    assert.ok(trend.half_change_pct > 25);
  });

  it('maintains bounded LRU session cache', () => {
    const cache = createSessionCache(2);
    cache.set('a', 's1', { id: 'a' });
    cache.set('b', 's1', { id: 'b' });
    assert.deepEqual(cache.get('a', 's1'), { id: 'a' }); // touch 'a' so 'b' is LRU
    cache.set('c', 's1', { id: 'c' });
    assert.equal(cache.get('b', 's1'), null);
    assert.deepEqual(cache.get('a', 's1'), { id: 'a' });
    assert.equal(cache.get('a', 's2'), null);
  });
});
