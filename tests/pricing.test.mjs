import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeStepCost, computeUsdSummary, loadPricing, resolveModelRate } from '../lib/pricing.mjs';

describe('pricing', () => {
  it('resolves boundary-aware prefix matches and computes partial USD coverage', () => {
    const catalog = loadPricing({ overridePath: path.join(os.tmpdir(), 'nonexistent-override.json') });
    assert.equal(catalog.override_status, 'none');
    assert.ok(resolveModelRate('gemini-4-hydrogen-medium', catalog));
    assert.equal(resolveModelRate('gemini-4-hydrogenx', catalog), null);
    assert.equal(resolveModelRate('unknown', catalog), null);

    const summary = computeUsdSummary({
      'gemini-4-hydrogen-medium': { input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0 },
      unknown: { input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0 },
    }, catalog);
    assert.equal(summary.total_usd, 1.5);
    assert.equal(summary.usd_coverage_pct, 50);
    assert.equal(summary.is_partial, true);
    assert.deepEqual(summary.unpriced_models, ['unknown']);

    const stepCost = computeStepCost('gemini-4-hydrogen-medium', 100_000, 1_000_000, 10_000, catalog);
    assert.equal(stepCost.is_priced, true);
    assert.ok(Math.abs(stepCost.input_cost - 0.15) < 1e-9);
    assert.ok(Math.abs(stepCost.cache_cost - 0.075) < 1e-9);
    assert.ok(Math.abs(stepCost.output_cost - 0.075) < 1e-9);
    assert.ok(Math.abs(stepCost.cache_saved - 1.425) < 1e-9);
  });

  it('fails closed on invalid override JSON, negative rates, and prototype pollution keys', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pr-'));
    try {
      const ov = path.join(tmp, 'override.json');

      fs.writeFileSync(ov, '{bad json');
      let cat = loadPricing({ overridePath: ov });
      assert.equal(cat.override_status, 'invalid');
      assert.equal(resolveModelRate('gemini-4-hydrogen', cat), null);

      fs.writeFileSync(ov, JSON.stringify({ models: { 'gemini-4-hydrogen': { input_per_1m_usd: -1 } } }));
      cat = loadPricing({ overridePath: ov });
      assert.equal(cat.override_status, 'invalid');

      fs.writeFileSync(ov, '{"models":{"__proto__":{"input_per_1m_usd":1,"cache_read_per_1m_usd":1,"output_per_1m_usd":1}}}');
      cat = loadPricing({ overridePath: ov });
      assert.equal(cat.override_status, 'invalid');

      // Valid partial override on bundled model
      fs.writeFileSync(ov, JSON.stringify({ schema_version: 1, models: { 'gemini-4-hydrogen': { input_per_1m_usd: 2.5 } } }));
      cat = loadPricing({ overridePath: ov });
      assert.equal(cat.override_status, 'ok');
      assert.equal(resolveModelRate('gemini-4-hydrogen-high', cat).input_per_1m_usd, 2.5);
      assert.equal(resolveModelRate('gemini-4-hydrogen-high', cat).output_per_1m_usd, 7.5);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
