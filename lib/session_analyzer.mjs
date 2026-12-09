import fs from 'node:fs';
import path from 'node:path';
import { computeStepCost, loadPricing } from './pricing.mjs';
import { parseIsoOrEpoch, stripTerminalControls } from './storage.mjs';
import { discoverRoots, scanBrainFiles } from './token_indexer.mjs';
import { MAX_LINE_BYTES, VALID_CONV_ID_RE, sanitizeKeyPart, validateTranscriptPath } from './transcript_parser.mjs';

export const CTX_WARN = 150_000;
export const CTX_CRIT = 200_000;
const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function collapseWs(text) {
  return stripTerminalControls(String(text ?? '')).replace(/\s+/g, ' ').trim();
}

function truncate(text, maxLen = 120) {
  if (!text) return '';
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 3).trimEnd()}...`;
}

function fmtNum(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function fmtUsd(v) {
  if (v >= 1) return `$${v.toFixed(2)}`;
  if (v >= 0.01) return `$${v.toFixed(3)}`;
  return `$${v.toFixed(4)}`;
}

function extractUserRequest(content) {
  if (content === null || content === undefined) return '';
  const raw = typeof content === 'string' ? content : JSON.stringify(content);
  const m = USER_REQUEST_RE.exec(raw);
  return collapseWs(m ? m[1] : raw);
}

function extractToolDetails(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  const out = [];
  for (const tc of toolCalls) {
    if (tc && typeof tc === 'object' && !Array.isArray(tc)) {
      const name = tc.name || tc.tool_name || tc.function?.name;
      if (!name) continue;
      let rawArgs = tc.args || tc.arguments || tc.function?.arguments;
      if (typeof rawArgs === 'string') {
        try { rawArgs = JSON.parse(rawArgs); } catch { rawArgs = null; }
      }
      let summary = '';
      if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
        if (rawArgs.toolSummary) summary = String(rawArgs.toolSummary);
        else if (rawArgs.focus) summary = String(rawArgs.focus);
        else if (rawArgs.Role) summary = `${rawArgs.TypeName || ''}: ${rawArgs.Role}`.replace(/^:\s*/, '');
        else if (rawArgs.Path) summary = path.basename(String(rawArgs.Path).replace(/\\/g, '/')) || String(rawArgs.Path);
        else if (rawArgs.ToolName) summary = `${rawArgs.ServerName || ''}.${rawArgs.ToolName}`.replace(/^\./, '');
        else if (rawArgs.query) summary = String(rawArgs.query);
        else if (rawArgs.CommandLine) summary = collapseWs(String(rawArgs.CommandLine));
      }
      out.push({ name: sanitizeKeyPart(name, 'tool'), summary: truncate(collapseWs(summary), 80) });
    } else if (typeof tc === 'string' && tc) {
      out.push({ name: sanitizeKeyPart(tc, 'tool'), summary: '' });
    }
  }
  return out;
}

/**
 * Compute session health score (0-100) and actionable recommendation from per-step telemetry.
 */
export function computeOptimumScore(tokenSteps, peakCtx, overallCachePct, userTurns) {
  const n = tokenSteps.length;
  const costs = n > 0 ? tokenSteps.map((s) => s.cost) : [0];
  let cCurr = peakCtx;
  if (n >= 2) cCurr = Math.max(tokenSteps[n - 1].input_tokens, tokenSteps[n - 2].input_tokens);
  else if (n === 1) cCurr = tokenSteps[0].input_tokens;

  const w = n > 0 ? Math.max(3, Math.round(n / 4)) : 1;
  const totalCost = costs.reduce((a, b) => a + b, 0);
  const meanCost = n > 0 ? totalCost / n : 0;
  const recentCosts = costs.slice(-w);
  const marginal = recentCosts.reduce((a, b) => a + b, 0) / Math.max(1, recentCosts.length);
  const ctxPct = (cCurr || peakCtx || 0) / CTX_CRIT;

  if (n < 4 || (n < 6 && cCurr < 50_000)) {
    const turnTxt = userTurns > 0 ? ` (${userTurns} turns)` : '';
    return {
      state: 'wait',
      label: 'Just started',
      score: 100,
      current_context: cCurr,
      ctx_pct: Math.round(ctxPct * 1000) / 10,
      marginal_cost: marginal,
      mean_cost: meanCost,
      recent_cache_pct: Math.round(overallCachePct * 10) / 10,
      delta_uncached: 0,
      reason: `Only ${n} steps${turnTxt}, context ${fmtNum(cCurr)} — plenty of headroom.`,
    };
  }

  const wSer = Math.min(n, Math.max(3, Math.round(n / 4)));
  const startIdx = Math.max(n > 1 ? 1 : 0, n - wSer);
  const recent = tokenSteps.slice(startIdx);
  const sumIn = recent.reduce((a, s) => a + s.input_tokens, 0);
  const sumCached = recent.reduce((a, s) => a + s.cached_tokens, 0);
  const sumUncached = recent.reduce((a, s) => a + s.uncached_input_tokens, 0);
  const rCache = sumIn > 0 ? clamp(sumCached / sumIn, 0, 1) : clamp(overallCachePct / 100, 0, 1);
  const deltaU = sumUncached / Math.max(1, recent.length);
  const recentCachePct = rCache * 100;

  const u = clamp((cCurr - 20_000) / (CTX_CRIT - 20_000), 0, 1.2);
  const pCtx = clamp(u ** 1.7, 0, 1);
  const pMiss = clamp((0.92 - rCache) / 0.52, 0, 1);
  const pCreep = clamp((deltaU - 4_000) / 36_000, 0, 1);
  const sCtx = cCurr <= 25_000 ? 0 : clamp(cCurr / 50_000, 0.2, 1);
  const pEcon = sCtx * (0.55 * pMiss + 0.45 * pCreep);
  const pDepth = clamp((n - 30) / 120, 0, 1);

  const ratio = meanCost > 0 ? marginal / meanCost : 1;
  const pCost = sCtx * clamp((ratio - 1.3) / 1.2, 0, 1);

  let resetStep = 0;
  let pReset = 0;
  const tail = tokenSteps.slice(-3).reverse();
  for (let age = 0; age < tail.length; age++) {
    const s = tail[age];
    if (s.input_tokens > 30_000 && s.cached_tokens < 0.2 * s.input_tokens) {
      pReset = [1.0, 0.7, 0.4][age];
      resetStep = s.step_index || 0;
      break;
    }
  }
  pReset *= sCtx;

  const wTotal = 0.38 * pCtx + 0.22 * pEcon + 0.15 * pCost + 0.12 * pReset + 0.13 * pDepth;
  const pTotal = Math.max(wTotal, pCtx ** 1.15);
  const score = Math.max(0, Math.round(100 * (1 - clamp(pTotal, 0, 1))));

  let state = 'new';
  let label = 'Start fresh';
  if (score >= 55) {
    state = 'ok';
    label = 'Continue';
  } else if (score >= 25) {
    state = 'near';
    label = 'Near limit';
  }

  const why = [];
  if (cCurr >= CTX_CRIT) {
    why.push(`Context ${fmtNum(cCurr)} exceeded ${fmtNum(CTX_CRIT)} limit`);
  } else if (cCurr >= CTX_WARN) {
    why.push(`Context ${fmtNum(cCurr)} (${Math.round(ctxPct * 100)}% of ${fmtNum(CTX_CRIT)}), nearing ceiling`);
  } else {
    why.push(`Context ${fmtNum(cCurr)} (${Math.round(ctxPct * 100)}% of ${fmtNum(CTX_CRIT)})`);
  }

  if (deltaU >= 25_000 || (cCurr > 40_000 && recentCachePct < 65)) {
    why.push(`recent cache low (${recentCachePct.toFixed(0)}%, +${fmtNum(deltaU)} new tok/step)`);
  } else if (recentCachePct >= 90 && deltaU <= 6_000) {
    why.push(`strong cache (${recentCachePct.toFixed(0)}%, +${fmtNum(deltaU)} new tok/step)`);
  } else {
    why.push(`recent cache ${recentCachePct.toFixed(0)}% (+${fmtNum(deltaU)} new tok/step)`);
  }

  if (pReset > 0) why.push(`cache dropped at step #${resetStep}`);
  why.push(`marginal ${fmtUsd(marginal)}/step vs avg ${fmtUsd(meanCost)}/step (${ratio.toFixed(1)}x)`);

  return {
    state,
    label,
    score,
    current_context: cCurr,
    ctx_pct: Math.round(ctxPct * 1000) / 10,
    marginal_cost: marginal,
    mean_cost: meanCost,
    recent_cache_pct: Math.round(recentCachePct * 10) / 10,
    delta_uncached: Math.round(deltaU),
    reason: `${why.join('; ')}.`,
  };
}

/**
 * Compute per-step cost linear regression slope, volatility (CV%), and half-session drift.
 */
export function computeCostTrend(tokenSteps) {
  const costs = tokenSteps.map((s) => Number(s.cost || 0));
  const n = costs.length;
  if (n === 0) {
    return {
      min_cost: 0, max_cost: 0, range_cost: 0, mean_cost: 0, std_cost: 0, cv_pct: 0,
      volatility_label: 'No data',
      slope_per_step: 0, slope_per_10: 0,
      first_half_avg: 0, second_half_avg: 0, half_change_pct: 0,
      trend_state: 'flat', trend_label: 'Not enough steps',
      summary: 'No metered model steps yet.',
    };
  }

  const minC = Math.min(...costs);
  const maxC = Math.max(...costs);
  const rangeC = maxC - minC;
  const meanC = costs.reduce((a, b) => a + b, 0) / n;
  const varC = costs.reduce((a, c) => a + ((c - meanC) ** 2), 0) / n;
  const stdC = Math.sqrt(varC);
  const cvPct = meanC > 1e-12 ? Math.round((stdC / meanC) * 1000) / 10 : 0;

  let volLabel = 'High variance';
  if (n < 3) volLabel = 'Not enough steps';
  else if (cvPct < 35) volLabel = 'Steady';
  else if (cvPct < 75) volLabel = 'Moderate variance';

  let slope = 0;
  if (n >= 2) {
    const xMean = (n - 1) / 2;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      num += (i - xMean) * (costs[i] - meanC);
      den += (i - xMean) ** 2;
    }
    slope = den > 0 ? num / den : 0;
  }

  const mid = Math.max(1, Math.floor(n / 2));
  const firstSlice = costs.slice(0, mid);
  const secondSlice = costs.slice(mid);
  const firstAvg = firstSlice.reduce((a, b) => a + b, 0) / firstSlice.length;
  const secondAvg = (secondSlice.length ? secondSlice : costs).reduce((a, b) => a + b, 0) /
    (secondSlice.length || costs.length);
  const halfChangePct = firstAvg > 1e-12 ? Math.round(((secondAvg - firstAvg) / firstAvg) * 1000) / 10 : 0;

  let tState = 'flat';
  let tLabel = 'Flat';
  if (n < 4) {
    tLabel = 'Not enough steps';
  } else if (halfChangePct >= 25 && slope > 0) {
    tState = 'up_fast';
    tLabel = 'Rising fast';
  } else if (halfChangePct >= 10 && slope > 0) {
    tState = 'up';
    tLabel = 'Rising';
  } else if (halfChangePct <= -15 && slope < 0) {
    tState = 'down';
    tLabel = 'Decreasing';
  }

  const sign = slope >= 0 ? '+' : '-';
  const pctSign = halfChangePct >= 0 ? '+' : '';
  return {
    min_cost: minC,
    max_cost: maxC,
    range_cost: rangeC,
    mean_cost: meanC,
    std_cost: stdC,
    cv_pct: cvPct,
    volatility_label: volLabel,
    slope_per_step: slope,
    slope_per_10: slope * 10,
    first_half_avg: firstAvg,
    second_half_avg: secondAvg,
    half_change_pct: halfChangePct,
    trend_state: tState,
    trend_label: tLabel,
    summary: `2nd half vs 1st half ${pctSign}${halfChangePct.toFixed(0)}% (${sign}${fmtUsd(Math.abs(slope))}/step); ${volLabel.toLowerCase()}.`,
  };
}

/**
 * Resolve and validate transcript.jsonl path for a conversation ID across Desktop and CLI roots.
 */
export function resolveSessionTranscript(sessionId, env = process.env) {
  if (!sessionId || !VALID_CONV_ID_RE.test(sessionId)) return null;
  const roots = discoverRoots(env);
  const allowedRoots = Object.values(roots).filter((r) => r.brainRoot);
  for (const r of allowedRoots) {
    const candidate = path.join(r.brainRoot, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
    const validated = validateTranscriptPath(candidate, [r]);
    if (validated) return validated;
  }
  return null;
}

/**
 * Return the most recently modified conversationId across Desktop and CLI brain roots.
 */
export function findLatestSessionId(env = process.env) {
  const roots = discoverRoots(env);
  let latest = null;
  for (const r of Object.values(roots)) {
    if (!r.brainRoot) continue;
    for (const f of scanBrainFiles(r.brainRoot)) {
      if (!latest || f.stat.mtimeMs > latest.mtimeMs) {
        latest = { convId: f.convId, mtimeMs: f.stat.mtimeMs };
      }
    }
  }
  return latest ? latest.convId : null;
}

/**
 * Analyze a single transcript.jsonl file into per-step, per-turn, model, tool, and health metrics.
 */
export function analyzeTranscriptFile(filePath, sessionId, { catalog = null } = {}) {
  const pricingCatalog = catalog || loadPricing();
  const nofollow = fs.constants.O_NOFOLLOW || 0;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | nofollow);
  let rawText = '';
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('Transcript is not a regular file');
    rawText = fs.readFileSync(fd, 'utf8');
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }

  const lines = rawText.split('\n');

  let title = '';
  let lastPrompt = '';
  let userTurnCount = 0;
  let toolCallCount = 0;
  let errorCount = 0;
  let firstTs = 0;
  let lastTs = 0;
  let lastTokenTs = 0;
  let lastModel = '';
  let prevDtMs = null;
  let prevCtx = 0;

  let totalUncachedIn = 0;
  let totalCachedIn = 0;
  let totalOut = 0;
  let peakCtx = 0;

  let totalInputCost = 0;
  let totalCacheCost = 0;
  let totalOutputCost = 0;
  let totalCost = 0;
  let totalSaved = 0;
  let cumCost = 0;

  const modelsMap = Object.create(null);
  const toolsMap = Object.create(null);
  const turnsMap = new Map();
  const steps = [];
  const tokenSteps = [];
  const modelSteps = [];

  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    const rawLine = lines[lineNo].trim();
    if (!rawLine || Buffer.byteLength(rawLine, 'utf8') > MAX_LINE_BYTES) continue;

    let step;
    try {
      step = JSON.parse(rawLine);
    } catch {
      continue;
    }
    if (!step || typeof step !== 'object' || Array.isArray(step)) continue;

    const stepIdx = Number.isInteger(step.step_index) ? step.step_index : lineNo;
    const stepType = String(step.type || '');
    const statusStr = String(step.status || 'DONE').toUpperCase();
    const errRaw = step.error;
    const errText = typeof errRaw === 'string'
      ? errRaw
      : (errRaw !== undefined && errRaw !== null ? JSON.stringify(errRaw) : '');
    if (statusStr === 'ERROR' || errText) errorCount += 1;

    const rawModel = String(step.model || '').trim();
    if (rawModel) lastModel = rawModel;
    const modelUsed = sanitizeKeyPart(rawModel || lastModel, 'unknown');

    const stepDt = parseIsoOrEpoch(step.created_at);
    const tsSec = stepDt ? Math.floor(stepDt.getTime() / 1000) : 0;
    if (tsSec > 0) {
      if (firstTs === 0 || tsSec < firstTs) firstTs = tsSec;
      if (tsSec > lastTs) lastTs = tsSec;
    }

    let durationMs = 0;
    if (stepDt && prevDtMs !== null) {
      const diff = stepDt.getTime() - prevDtMs;
      if (diff > 0 && diff <= 600_000) durationMs = diff;
    }
    if (stepDt) prevDtMs = stepDt.getTime();

    const toolDetails = extractToolDetails(step.tool_calls);
    if (toolDetails.length > 0) {
      toolCallCount += toolDetails.length;
      for (const td of toolDetails) {
        toolsMap[td.name] = (toolsMap[td.name] || 0) + 1;
      }
    }

    let preview = '';
    if (stepType === 'USER_INPUT') {
      userTurnCount += 1;
      const promptText = extractUserRequest(step.content);
      if (promptText) {
        if (!title) title = truncate(promptText, 120);
        lastPrompt = promptText;
      }
      turnsMap.set(userTurnCount, {
        turn_index: userTurnCount,
        step_index: stepIdx,
        timestamp: tsSec,
        text: truncate(promptText, 200),
        step_count: 0,
        input_tokens: 0,
        cached_tokens: 0,
        output_tokens: 0,
        cost: 0,
        tool_calls: 0,
      });
      preview = truncate(promptText, 160);
    } else if (step.content !== undefined && step.content !== null) {
      const rawPreview = typeof step.content === 'string' ? step.content : JSON.stringify(step.content);
      preview = truncate(collapseWs(rawPreview), 160);
    }

    const uncachedIn = Number.isInteger(step.input_tokens) && step.input_tokens >= 0 ? step.input_tokens : 0;
    const cachedIn = Number.isInteger(step.cache_read_tokens) && step.cache_read_tokens >= 0 ? step.cache_read_tokens : 0;
    const outTok = Number.isInteger(step.output_tokens) && step.output_tokens >= 0 ? step.output_tokens : 0;
    const totalIn = uncachedIn + cachedIn;
    const totalTok = totalIn + outTok;

    let deltaCtx = 0;
    if (totalTok > 0) {
      deltaCtx = prevCtx > 0 ? totalIn - prevCtx : totalIn;
      prevCtx = totalIn;
      if (totalIn > peakCtx) peakCtx = totalIn;
    }

    const cb = totalTok > 0
      ? computeStepCost(modelUsed, uncachedIn, cachedIn, outTok, pricingCatalog)
      : { input_cost: 0, cache_cost: 0, output_cost: 0, total_cost: 0, cache_saved: 0, is_priced: false };
    cumCost += cb.total_cost;

    if (totalTok > 0) {
      if (tsSec > lastTokenTs) lastTokenTs = tsSec;
      totalUncachedIn += uncachedIn;
      totalCachedIn += cachedIn;
      totalOut += outTok;
      totalInputCost += cb.input_cost;
      totalCacheCost += cb.cache_cost;
      totalOutputCost += cb.output_cost;
      totalCost += cb.total_cost;
      totalSaved += cb.cache_saved;
    }

    const isModelStep = totalTok > 0 || (stepType === 'PLANNER_RESPONSE' && Boolean(rawModel));
    if (isModelStep) {
      if (!modelsMap[modelUsed]) {
        modelsMap[modelUsed] = {
          model: modelUsed,
          steps: 0,
          input_tokens: 0,
          cached_tokens: 0,
          output_tokens: 0,
          cost: 0,
          unmetered_steps: 0,
        };
      }
      const m = modelsMap[modelUsed];
      m.steps += 1;
      if (totalTok > 0) {
        m.input_tokens += totalIn;
        m.cached_tokens += cachedIn;
        m.output_tokens += outTok;
        m.cost += cb.total_cost;
      } else {
        m.unmetered_steps += 1;
      }

      if (turnsMap.has(userTurnCount)) {
        const t = turnsMap.get(userTurnCount);
        t.step_count += 1;
        t.tool_calls += toolDetails.length;
        if (totalTok > 0) {
          t.input_tokens += totalIn;
          t.cached_tokens += cachedIn;
          t.output_tokens += outTok;
          t.cost += cb.total_cost;
        }
      }
    }

    const stepObj = {
      step_index: stepIdx,
      turn_index: userTurnCount,
      timestamp: tsSec,
      type: stepType,
      status: statusStr,
      model: modelUsed,
      has_usage: totalTok > 0,
      input_tokens: totalIn,
      uncached_input_tokens: uncachedIn,
      cached_tokens: cachedIn,
      output_tokens: outTok,
      total_tokens: totalTok,
      delta_context: deltaCtx,
      cache_hit_rate: totalIn > 0 ? Math.round((cachedIn / totalIn) * 1000) / 10 : 0,
      duration_ms: durationMs,
      cost: cb.total_cost,
      input_cost: cb.input_cost,
      cache_cost: cb.cache_cost,
      output_cost: cb.output_cost,
      cache_saved: cb.cache_saved,
      cum_cost: cumCost,
      tool_details: toolDetails,
      preview,
      error: errText ? truncate(collapseWs(errText), 240) : '',
    };
    steps.push(stepObj);
    if (totalTok > 0) tokenSteps.push(stepObj);
    if (isModelStep) modelSteps.push(stepObj);
  }

  const totalInAll = totalUncachedIn + totalCachedIn;
  const totalAll = totalInAll + totalOut;
  const cacheHitPct = totalInAll > 0 ? Math.round((totalCachedIn / totalInAll) * 1000) / 10 : 0;
  const modelsList = Object.values(modelsMap).sort((a, b) => (b.cost - a.cost) || (b.steps - a.steps));
  const primaryModel = modelsList.length ? modelsList[0].model : (lastModel || 'unknown');
  const toolsList = Object.entries(toolsMap)
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .map(([name, count]) => ({ name, count }));
  const turnsList = Array.from(turnsMap.values()).sort((a, b) => a.turn_index - b.turn_index);

  const optimum = computeOptimumScore(tokenSteps, peakCtx, cacheHitPct, userTurnCount);
  const costTrend = computeCostTrend(tokenSteps);

  return {
    session_id: sessionId,
    title: title || `Session ${sessionId.slice(0, 8)}`,
    last_prompt: truncate(lastPrompt, 160),
    primary_model: primaryModel,
    last_model: lastModel || primaryModel,
    first_timestamp: firstTs,
    last_timestamp: lastTs,
    last_step_timestamp: lastTokenTs || lastTs,
    duration_seconds: firstTs && lastTs ? Math.max(0, lastTs - firstTs) : 0,
    user_turn_count: userTurnCount,
    token_step_count: tokenSteps.length,
    model_step_count: modelSteps.length,
    total_step_count: steps.length,
    tool_call_count: toolCallCount,
    error_count: errorCount,
    totals: {
      input_tokens: totalInAll,
      uncached_input_tokens: totalUncachedIn,
      cached_tokens: totalCachedIn,
      output_tokens: totalOut,
      total_tokens: totalAll,
      cache_hit_pct: cacheHitPct,
      peak_context: peakCtx,
      current_context: optimum.current_context,
      ctx_crit: CTX_CRIT,
      total_cost: totalCost,
      input_cost: totalInputCost,
      cache_cost: totalCacheCost,
      output_cost: totalOutputCost,
      cache_saved: totalSaved,
      cost_per_turn: userTurnCount > 0 ? totalCost / userTurnCount : totalCost,
    },
    optimum,
    cost_trend: costTrend,
    models: modelsList,
    tools: toolsList,
    turns: turnsList,
    steps: modelSteps,
  };
}

/**
 * Create a bounded LRU cache keyed by sessionId + file stamp (ino:mtimeMs:size + overrideMtime).
 */
export function createSessionCache(maxEntries = 20) {
  const cache = new Map();
  return {
    get(sessionId, stamp) {
      const hit = cache.get(sessionId);
      if (!hit || hit.stamp !== stamp) return null;
      // Refresh LRU position
      cache.delete(sessionId);
      cache.set(sessionId, hit);
      return hit.report;
    },
    set(sessionId, stamp, report) {
      if (cache.has(sessionId)) cache.delete(sessionId);
      cache.set(sessionId, { stamp, report });
      if (cache.size > maxEntries) {
        cache.delete(cache.keys().next().value);
      }
    },
    clear() {
      cache.clear();
    },
  };
}
