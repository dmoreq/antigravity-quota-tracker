import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { defaultPaths } from './constants.mjs';

const BUNDLED_PRICING_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pricing.json');
const MAX_OVERRIDE_BYTES = 256 * 1024;
const MAX_OVERRIDE_MODELS = 500;
const MAX_KEY_LEN = 128;
const ALLOWED_TOP_KEYS = new Set(['schema_version', 'label', 'models']);
const ALLOWED_RATE_KEYS = ['input_per_1m_usd', 'cache_read_per_1m_usd', 'output_per_1m_usd'];
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function validateRateValue(val, fieldName) {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 10000) {
    throw new Error(`Invalid rate for ${fieldName}`);
  }
  return val;
}

function parseOverrideFile(overridePath, bundledModels) {
  const nofollow = fs.constants.O_NOFOLLOW || 0;
  let fd = -1;
  let raw = '';
  try {
    fd = fs.openSync(overridePath, fs.constants.O_RDONLY | nofollow);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { status: 'invalid', error: 'override path is not a regular file', models: null };
    if (st.size > MAX_OVERRIDE_BYTES) return { status: 'invalid', error: 'override file exceeds 256 KiB', models: null };
    raw = fs.readFileSync(fd, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { status: 'none', error: null, models: null };
    return { status: 'invalid', error: `cannot open override: ${err.code || err.message}`, models: null };
  } finally {
    if (fd >= 0) try { fs.closeSync(fd); } catch { /* ignore */ }
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'invalid', error: 'malformed JSON in pricing override', models: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'invalid', error: 'override root must be a JSON object', models: null };
  }
  for (const key of Object.keys(parsed)) {
    if (FORBIDDEN_KEYS.has(key) || !ALLOWED_TOP_KEYS.has(key)) {
      return { status: 'invalid', error: `unsupported top-level key: ${key}`, models: null };
    }
  }
  if (parsed.schema_version !== undefined && parsed.schema_version !== 1) {
    return { status: 'invalid', error: `unsupported schema_version: ${parsed.schema_version}`, models: null };
  }
  if (!parsed.models || typeof parsed.models !== 'object' || Array.isArray(parsed.models)) {
    return { status: 'invalid', error: 'override must include a "models" object', models: null };
  }

  const entries = Object.entries(parsed.models);
  if (entries.length > MAX_OVERRIDE_MODELS) {
    return { status: 'invalid', error: `too many override models (>${MAX_OVERRIDE_MODELS})`, models: null };
  }

  const safeModels = Object.create(null);
  for (const [modelId, rates] of entries) {
    if (FORBIDDEN_KEYS.has(modelId) || !modelId || modelId.length > MAX_KEY_LEN) {
      return { status: 'invalid', error: `invalid model key: ${String(modelId).slice(0, 32)}`, models: null };
    }
    if (!rates || typeof rates !== 'object' || Array.isArray(rates)) {
      return { status: 'invalid', error: `model "${modelId}" rates must be an object`, models: null };
    }
    for (const rk of Object.keys(rates)) {
      if (FORBIDDEN_KEYS.has(rk) || !ALLOWED_RATE_KEYS.includes(rk)) {
        return { status: 'invalid', error: `unknown rate key "${rk}" in model "${modelId}"`, models: null };
      }
    }
    const base = bundledModels[modelId.toLowerCase()] || null;
    if (!base && !ALLOWED_RATE_KEYS.every((k) => rates[k] !== undefined)) {
      return { status: 'invalid', error: `unbundled model "${modelId}" must specify all 3 rate keys`, models: null };
    }
    try {
      const merged = Object.create(null);
      for (const rk of ALLOWED_RATE_KEYS) {
        merged[rk] = rates[rk] !== undefined ? validateRateValue(rates[rk], `${modelId}.${rk}`) : base[rk];
      }
      safeModels[modelId.toLowerCase()] = merged;
    } catch (err) {
      return { status: 'invalid', error: err.message, models: null };
    }
  }

  return { status: 'ok', error: null, label: typeof parsed.label === 'string' ? parsed.label : null, models: safeModels };
}

export function loadPricing({ bundledPath = BUNDLED_PRICING_PATH, overridePath = defaultPaths().overrideFile } = {}) {
  const raw = JSON.parse(fs.readFileSync(bundledPath, 'utf8'));
  const bundledModels = Object.create(null);
  for (const [k, v] of Object.entries(raw.models || {})) {
    bundledModels[k.toLowerCase()] = { ...v };
  }

  const override = overridePath ? parseOverrideFile(overridePath, bundledModels) : { status: 'none', error: null, models: null };
  return {
    bundled_version: raw.schema_version || 1,
    updated_at: raw.updated_at || '',
    label: override.label || raw.label || 'Est. API-Equivalent Value (offline)',
    bundled_models: bundledModels,
    override_models: override.models,
    override_status: override.status,
    override_error: override.error,
  };
}

function matchFromMap(keyLower, modelMap) {
  if (!modelMap) return null;
  if (Object.hasOwn(modelMap, keyLower)) return modelMap[keyLower];
  let bestPrefix = '';
  for (const prefix of Object.keys(modelMap)) {
    if (keyLower === prefix || keyLower.startsWith(`${prefix}-`)) {
      if (prefix.length > bestPrefix.length) bestPrefix = prefix;
    }
  }
  return bestPrefix ? modelMap[bestPrefix] : null;
}

export function resolveModelRate(modelId, catalog) {
  if (!modelId || !catalog || catalog.override_status === 'invalid') return null;
  const key = String(modelId).trim().toLowerCase();
  if (!key || key === 'unknown') return null;
  return matchFromMap(key, catalog.override_models) || matchFromMap(key, catalog.bundled_models);
}

/**
 * Compute per-step USD cost breakdown and prompt-cache savings for a single model invocation.
 */
export function computeStepCost(modelId, uncachedIn, cachedIn, outTok, catalog) {
  const rate = resolveModelRate(modelId, catalog);
  if (!rate) {
    return {
      input_cost: 0,
      cache_cost: 0,
      output_cost: 0,
      total_cost: 0,
      cache_saved: 0,
      is_priced: false,
    };
  }
  const inputCost = (uncachedIn / 1_000_000) * rate.input_per_1m_usd;
  const cacheCost = (cachedIn / 1_000_000) * rate.cache_read_per_1m_usd;
  const outputCost = (outTok / 1_000_000) * rate.output_per_1m_usd;
  const cacheSaved = (cachedIn / 1_000_000) * Math.max(0, rate.input_per_1m_usd - rate.cache_read_per_1m_usd);
  return {
    input_cost: inputCost,
    cache_cost: cacheCost,
    output_cost: outputCost,
    total_cost: inputCost + cacheCost + outputCost,
    cache_saved: cacheSaved,
    is_priced: true,
  };
}

export function computeUsdSummary(modelTotals, catalog) {
  const totalTokens = Object.values(modelTotals).reduce(
    (acc, c) => acc + c.input_tokens + c.cache_read_tokens + c.output_tokens,
    0
  );

  if (!catalog || catalog.override_status === 'invalid') {
    return {
      total_usd: null,
      total_cache_saved_usd: null,
      per_model_usd: {},
      priced_tokens: 0,
      total_tokens: totalTokens,
      usd_coverage_pct: 0,
      is_partial: totalTokens > 0,
      unpriced_models: Object.keys(modelTotals).sort(),
    };
  }

  let totalUsd = 0;
  let totalCacheSaved = 0;
  let pricedTokens = 0;
  const perModelUsd = {};
  const unpriced = [];

  for (const [model, c] of Object.entries(modelTotals)) {
    const tokens = c.input_tokens + c.cache_read_tokens + c.output_tokens;
    const rate = resolveModelRate(model, catalog);
    if (!rate) {
      perModelUsd[model] = null;
      if (tokens > 0) unpriced.push(model);
      continue;
    }
    const usd = (
      c.input_tokens * rate.input_per_1m_usd +
      c.cache_read_tokens * rate.cache_read_per_1m_usd +
      c.output_tokens * rate.output_per_1m_usd
    ) / 1_000_000;
    const saved = (c.cache_read_tokens / 1_000_000) * Math.max(0, rate.input_per_1m_usd - rate.cache_read_per_1m_usd);
    const rounded = Math.round(usd * 10000) / 10000;
    perModelUsd[model] = rounded;
    totalUsd += usd;
    totalCacheSaved += saved;
    pricedTokens += tokens;
  }

  unpriced.sort();
  const coveragePct = totalTokens > 0 ? Math.round((pricedTokens / totalTokens) * 1000) / 10 : 0;

  return {
    total_usd: pricedTokens > 0 ? Math.round(totalUsd * 10000) / 10000 : null,
    total_cache_saved_usd: pricedTokens > 0 ? Math.round(totalCacheSaved * 10000) / 10000 : null,
    per_model_usd: perModelUsd,
    priced_tokens: pricedTokens,
    total_tokens: totalTokens,
    usd_coverage_pct: coveragePct,
    is_partial: unpriced.length > 0,
    unpriced_models: unpriced,
  };
}
