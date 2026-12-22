import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getModelContextWindow, getModelMeta, inferBaseContextWindow, normalizeModelId } from '../lib/model_meta.mjs';

describe('model_meta', () => {
  it('strips provider prefixes, date suffixes, and effort qualifiers', () => {
    const n1 = normalizeModelId('publishers/google/models/gemini-4-neon-20261101-xhigh');
    assert.equal(n1.baseId, 'gemini-4-neon');
    assert.equal(n1.effort, 'XHigh');
    assert.equal(n1.displayName, 'Gemini 4 Neon (XHigh)');

    const n2 = normalizeModelId('claude-sonnet-4-6-preview-10-01');
    assert.equal(n2.baseId, 'claude-sonnet-4-6');
    assert.equal(n2.effort, '');
    assert.equal(n2.displayName, 'Claude Sonnet 4.6');

    const n3 = normalizeModelId('openai/gpt-5-high');
    assert.equal(n3.baseId, 'gpt-5');
    assert.equal(n3.effort, 'High');
    assert.equal(n3.displayName, 'GPT 5 (High)');
  });

  it('infers calibrated family ceilings and applies 1.18x adaptive guard', () => {
    assert.equal(inferBaseContextWindow('gemini-4-neon-high'), 512_000);
    assert.equal(inferBaseContextWindow('gemini-4-hydrogen-medium'), 512_000);
    assert.equal(inferBaseContextWindow('gemini-3.8-flash'), 1_048_576);
    assert.equal(inferBaseContextWindow('gpt-5-medium'), 400_000);
    assert.equal(inferBaseContextWindow('claude-sonnet-4-6'), 200_000);
    assert.equal(inferBaseContextWindow('claude-opus-4-6-1m'), 1_048_576);

    // Minor pre-compaction overshoot must NOT double 512K -> 1M
    assert.equal(getModelContextWindow('gemini-4-neon', 512_013), 512_000);
    assert.equal(getModelContextWindow('gemini-4-neon', 600_000), 512_000);
    // Substantial overflow (> 1.18x) expands to the next tier
    assert.equal(getModelContextWindow('gemini-4-neon', 620_000), 1_048_576);

    const meta = getModelMeta('gemini-4-carbon-low', 50_000);
    assert.equal(meta.context_window, 512_000);
    assert.equal(meta.effort, 'Low');
  });
});
