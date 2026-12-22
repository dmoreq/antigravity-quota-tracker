import fs from 'node:fs';
import path from 'node:path';
import { getModelMeta } from './model_meta.mjs';
import { computeStepCost, loadPricing } from './pricing.mjs';
import { parseIsoOrEpoch, stripTerminalControls } from './storage.mjs';
import { discoverChildParentMap, discoverRoots, scanBrainFiles } from './token_indexer.mjs';
import { MAX_LINE_BYTES, VALID_CONV_ID_RE, sanitizeKeyPart, validateTranscriptPath } from './transcript_parser.mjs';

export const CTX_WARN = 150_000;
export const CTX_CRIT = 200_000;
const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i;
const TRIVIAL_TOOLS = new Set(['update_focus', 'update_steps']);
const IMPLICIT_DROP_MIN_CTX = 60_000;
const IMPLICIT_DROP_RATIO = 0.65;
const FINGERPRINT_BYTES = 256;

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
export function computeOptimumScore(tokenSteps, peakCtx, overallCachePct, userTurns, options = {}) {
  const ctxCrit = Number(options.ctxCrit || CTX_CRIT);
  const ctxWarn = Number(options.ctxWarn || Math.round(ctxCrit * 0.75));
  const awaitingPostCheckpoint = Boolean(options.awaitingPostCheckpoint);
  const activeSteps = Array.isArray(tokenSteps) ? tokenSteps.filter((s) => Number(s.input_tokens || 0) > 0) : [];
  const evalSteps = activeSteps.length > 0 ? activeSteps : tokenSteps;
  const n = evalSteps.length;
  const costs = n > 0 ? evalSteps.map((s) => s.cost) : [0];
  let cCurr = peakCtx;
  if (awaitingPostCheckpoint) {
    cCurr = 0;
  } else if (n >= 2) {
    cCurr = Math.max(evalSteps[n - 1].input_tokens, evalSteps[n - 2].input_tokens);
  } else if (n === 1) {
    cCurr = evalSteps[0].input_tokens;
  }

  const w = n > 0 ? Math.max(3, Math.round(n / 4)) : 1;
  const totalCost = costs.reduce((a, b) => a + b, 0);
  const meanCost = n > 0 ? totalCost / n : 0;
  const recentCosts = costs.slice(-w);
  const marginal = recentCosts.reduce((a, b) => a + b, 0) / Math.max(1, recentCosts.length);
  const ctxPct = ctxCrit > 0 ? (cCurr || 0) / ctxCrit : 0;

  if (awaitingPostCheckpoint || n < 4 || (n < 6 && cCurr < 50_000)) {
    const turnTxt = userTurns > 0 ? ` (${userTurns} turns)` : '';
    const reason = awaitingPostCheckpoint
      ? 'Compacted via CHECKPOINT — waiting for next model measurement.'
      : `Only ${n} steps${turnTxt}, context ${fmtNum(cCurr)} — plenty of headroom.`;
    return {
      state: 'wait',
      label: awaitingPostCheckpoint ? 'Compacted' : 'Just started',
      score: 100,
      current_context: cCurr,
      ctx_pct: Math.round(ctxPct * 1000) / 10,
      marginal_cost: marginal,
      mean_cost: meanCost,
      recent_cache_pct: Math.round(overallCachePct * 10) / 10,
      delta_uncached: 0,
      reason,
    };
  }

  const wSer = Math.min(n, Math.max(3, Math.round(n / 4)));
  const startIdx = Math.max(n > 1 ? 1 : 0, n - wSer);
  const recent = evalSteps.slice(startIdx);
  const sumIn = recent.reduce((a, s) => a + s.input_tokens, 0);
  const sumCached = recent.reduce((a, s) => a + s.cached_tokens, 0);
  const sumUncached = recent.reduce((a, s) => a + s.uncached_input_tokens, 0);
  const rCache = sumIn > 0 ? clamp(sumCached / sumIn, 0, 1) : clamp(overallCachePct / 100, 0, 1);
  const deltaU = sumUncached / Math.max(1, recent.length);
  const recentCachePct = rCache * 100;

  const ctxFloor = Math.min(20_000, Math.round(ctxCrit * 0.1));
  const u = clamp((cCurr - ctxFloor) / Math.max(1, ctxCrit - ctxFloor), 0, 1.2);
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
  for (let age = 0; age < Math.min(3, evalSteps.length); age++) {
    const idx = evalSteps.length - 1 - age;
    const s = evalSteps[idx];
    const prev = idx > 0 ? evalSteps[idx - 1] : null;
    // Do not penalize legitimate intra-turn orchestrator handoffs (planner -> executor)
    const isIntraTurnModelSwitch = prev && s.model && prev.model && s.model !== prev.model && s.turn_index === prev.turn_index;
    if (isIntraTurnModelSwitch) continue;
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
  if (cCurr >= ctxCrit) {
    why.push(`Context ${fmtNum(cCurr)} exceeded ${fmtNum(ctxCrit)} limit`);
  } else if (cCurr >= ctxWarn) {
    why.push(`Context ${fmtNum(cCurr)} (${Math.round(ctxPct * 100)}% of ${fmtNum(ctxCrit)}), nearing ceiling`);
  } else {
    why.push(`Context ${fmtNum(cCurr)} (${Math.round(ctxPct * 100)}% of ${fmtNum(ctxCrit)})`);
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
 * Return the most recently modified root conversationId across Desktop, IDE, and CLI brain roots.
 */
export function findLatestSessionId(env = process.env) {
  const roots = discoverRoots(env);
  const allowedRoots = Object.values(roots).filter((r) => r.brainRoot);
  const childParentMap = discoverChildParentMap(allowedRoots);
  let latestRoot = null;
  let latestAny = null;
  for (const r of allowedRoots) {
    for (const f of scanBrainFiles(r.brainRoot)) {
      if (!latestAny || f.stat.mtimeMs > latestAny.mtimeMs) {
        latestAny = { convId: f.convId, mtimeMs: f.stat.mtimeMs };
      }
      if (!childParentMap.has(f.convId) && (!latestRoot || f.stat.mtimeMs > latestRoot.mtimeMs)) {
        latestRoot = { convId: f.convId, mtimeMs: f.stat.mtimeMs };
      }
    }
  }
  const chosen = latestRoot || latestAny;
  return chosen ? chosen.convId : null;
}

const squadTokenCache = new Map();

function readFileSliceFingerprint(fd, offset, len) {
  if (len <= 0) return '';
  const buf = Buffer.allocUnsafe(len);
  const read = fs.readSync(fd, buf, 0, len, offset);
  return buf.subarray(0, read).toString('latin1');
}

function quickChildTokenSum(transcriptPath) {
  try {
    const lst = fs.lstatSync(transcriptPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return 0;
    const stamp = `${Number(lst.ino)}:${Math.trunc(lst.mtimeMs)}:${lst.size}`;
    const hit = squadTokenCache.get(transcriptPath);
    if (hit && hit.stamp === stamp) {
      squadTokenCache.delete(transcriptPath);
      squadTokenCache.set(transcriptPath, hit);
      return hit.tokens;
    }
    const raw = fs.readFileSync(transcriptPath, 'utf8');
    let total = 0;
    for (const line of raw.split('\n')) {
      if (!line || (!line.includes('"input_tokens"') && !line.includes('"output_tokens"'))) continue;
      try {
        const obj = JSON.parse(line);
        const inp = Number.isInteger(obj.input_tokens) && obj.input_tokens >= 0 ? obj.input_tokens : 0;
        const cr = Number.isInteger(obj.cache_read_tokens) && obj.cache_read_tokens >= 0 ? obj.cache_read_tokens : 0;
        const out = Number.isInteger(obj.output_tokens) && obj.output_tokens >= 0 ? obj.output_tokens : 0;
        total += inp + cr + out;
      } catch { /* skip malformed line */ }
    }
    squadTokenCache.set(transcriptPath, { stamp, tokens: total });
    if (squadTokenCache.size > 32) {
      squadTokenCache.delete(squadTokenCache.keys().next().value);
    }
    return total;
  } catch {
    return 0;
  }
}

/**
 * Inspect subagents and /swarm workers owned by a conversation directory.
 */
export function inspectSessionSquad(convBrainDir) {
  const empty = { total_count: 0, active_count: 0, total_tokens: 0, members: [] };
  if (!convBrainDir) return empty;
  const sysGen = path.join(convBrainDir, '.system_generated');
  const membersById = new Map();

  const readSafe = (p) => {
    try {
      const lst = fs.lstatSync(p);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 512 * 1024) return null;
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  };

  const swarmDoc = readSafe(path.join(sysGen, 'swarm', 'members.json'));
  const swarmArr = Array.isArray(swarmDoc)
    ? swarmDoc
    : (Array.isArray(swarmDoc?.members) ? swarmDoc.members : (swarmDoc && typeof swarmDoc === 'object' ? Object.values(swarmDoc) : []));
  for (const m of swarmArr) {
    if (!m || typeof m !== 'object') continue;
    const name = String(m.name || m.role || '').trim();
    if (name.toLowerCase() === 'coordinator') continue;
    const childId = String(m.conversation_id || m.conversationId || '').trim();
    if (!childId || !VALID_CONV_ID_RE.test(childId)) continue;
    membersById.set(childId, {
      id: childId,
      kind: 'swarm',
      name: sanitizeKeyPart(name || childId.slice(0, 8), 'worker'),
      role: sanitizeKeyPart(m.role || m.type_name || m.typeName || 'swarm', 'swarm'),
      status: m.killed ? 'killed' : (m.wake_mode === 'waiting' ? 'waiting' : 'active'),
    });
  }

  const subDir = path.join(sysGen, 'subagents');
  try {
    if (fs.existsSync(subDir)) {
      for (const ent of fs.readdirSync(subDir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
        const sub = readSafe(path.join(subDir, ent.name));
        if (!sub) continue;
        const childId = String(sub.conversationId || sub.conversation_id || path.basename(ent.name, '.json')).trim();
        if (!childId || !VALID_CONV_ID_RE.test(childId) || membersById.has(childId)) continue;
        const desc = (sub.subagentDescriptor && typeof sub.subagentDescriptor === 'object') ? sub.subagentDescriptor : {};
        const rawState = String(sub.state || sub.status || 'active').toUpperCase();
        const status = (rawState === 'SUBAGENT_STATE_RUNNING' || rawState === 'RUNNING' || rawState === 'WORKING' || rawState === 'ACTIVE')
          ? 'active'
          : (rawState === 'SUBAGENT_STATE_ALIVE' || rawState === 'WAITING' || rawState === 'IDLE')
            ? 'idle'
            : 'done';
        membersById.set(childId, {
          id: childId,
          kind: 'subagent',
          name: sanitizeKeyPart(desc.role || sub.role || sub.name || desc.typeName || childId.slice(0, 8), 'subagent'),
          type_name: sanitizeKeyPart(desc.typeName || sub.typeName || 'subagent', 'subagent'),
          role: sanitizeKeyPart(desc.role || sub.role || desc.typeName || 'subagent', 'subagent'),
          status,
        });
      }
    }
  } catch { /* ignore unreadable subagents dir */ }

  if (membersById.size === 0) return empty;
  const brainRoot = path.dirname(convBrainDir);
  let activeCount = 0;
  let totalTokens = 0;
  const members = [];
  for (const m of membersById.values()) {
    const childTranscript = path.join(brainRoot, m.id, '.system_generated', 'logs', 'transcript.jsonl');
    const tokens = quickChildTokenSum(childTranscript);
    if (m.status === 'active' || m.status === 'running' || m.status === 'working') activeCount += 1;
    totalTokens += tokens;
    members.push({ ...m, tokens });
  }
  return {
    total_count: members.length,
    active_count: activeCount,
    total_tokens: totalTokens,
    members,
  };
}

function buildForecast(cycleSteps, currentCtx, ctxWarn, ctxCrit) {
  const deltas = cycleSteps
    .map((s) => Number(s.delta_context || 0))
    .filter((d) => d > 0)
    .slice(-8);
  if (deltas.length === 0) {
    return { sample_steps: 0, avg_delta_per_step: 0, steps_to_warn: null, steps_to_limit: null };
  }
  const sorted = [...deltas].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const trimmed = sorted.length >= 4 ? sorted.slice(1, -1) : sorted;
  const trimmedMean = trimmed.reduce((a, b) => a + b, 0) / trimmed.length;
  const avgDelta = Math.round((median + trimmedMean) / 2);
  if (avgDelta <= 0) {
    return { sample_steps: deltas.length, avg_delta_per_step: 0, steps_to_warn: null, steps_to_limit: null };
  }
  return {
    sample_steps: deltas.length,
    avg_delta_per_step: avgDelta,
    steps_to_warn: currentCtx >= ctxWarn ? 0 : Math.ceil((ctxWarn - currentCtx) / avgDelta),
    steps_to_limit: currentCtx >= ctxCrit ? 0 : Math.ceil((ctxCrit - currentCtx) / avgDelta),
  };
}

function buildTopSteps(cycleSteps, ctxCrit) {
  return cycleSteps
    .filter((s) => Number(s.delta_context || 0) > 0)
    .sort((a, b) => b.delta_context - a.delta_context)
    .slice(0, 5)
    .map((s) => {
      const meaningfulTool = (s.tool_details || []).find((td) => !TRIVIAL_TOOLS.has(td.name));
      const label = meaningfulTool
        ? `${meaningfulTool.name}${meaningfulTool.summary ? `: ${meaningfulTool.summary}` : ''}`
        : (s.preview || `Step #${s.step_index}`);
      return {
        step_index: s.step_index,
        turn_index: s.turn_index || 0,
        delta_tokens: s.delta_context,
        context_after: s.input_tokens,
        percent_of_limit: ctxCrit > 0 ? Math.round((s.delta_context / ctxCrit) * 1000) / 10 : 0,
        label: truncate(label, 96),
        timestamp: s.timestamp,
      };
    });
}

function createInitialSessionState(sessionId) {
  return {
    sessionId,
    title: '',
    lastPrompt: '',
    userTurnCount: 0,
    toolCallCount: 0,
    errorCount: 0,
    firstTs: 0,
    lastTs: 0,
    lastTokenTs: 0,
    lastModel: '',
    prevDtMs: null,
    prevCtx: 0,
    prevTurnIdx: -1,
    prevModelUsed: '',
    handoffs: 0,
    awaitingPostCheckpoint: false,
    cycleStartStepLen: 0,
    totalUncachedIn: 0,
    totalCachedIn: 0,
    totalOut: 0,
    peakCtx: 0,
    totalInputCost: 0,
    totalCacheCost: 0,
    totalOutputCost: 0,
    totalCost: 0,
    totalSaved: 0,
    cumCost: 0,
    lineNo: 0,
    modelsMap: Object.create(null),
    toolsMap: Object.create(null),
    turnsMap: new Map(),
    steps: [],
    tokenSteps: [],
    modelSteps: [],
    checkpoints: [],
  };
}

function processTranscriptLines(st, lines, pricingCatalog) {
  for (let i = 0; i < lines.length; i++) {
    const lineNo = st.lineNo++;
    const rawLine = lines[i].trim();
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
    if (statusStr === 'ERROR' || errText) st.errorCount += 1;

    const rawModel = String(step.model || '').trim();
    if (rawModel) st.lastModel = rawModel;
    const modelUsed = sanitizeKeyPart(rawModel || st.lastModel, 'unknown');

    const stepDt = parseIsoOrEpoch(step.created_at);
    const tsSec = stepDt ? Math.floor(stepDt.getTime() / 1000) : 0;
    if (tsSec > 0) {
      if (st.firstTs === 0 || tsSec < st.firstTs) st.firstTs = tsSec;
      if (tsSec > st.lastTs) st.lastTs = tsSec;
    }

    let durationMs = 0;
    if (stepDt && st.prevDtMs !== null) {
      const diff = stepDt.getTime() - st.prevDtMs;
      if (diff > 0 && diff <= 600_000) durationMs = diff;
    }
    if (stepDt) st.prevDtMs = stepDt.getTime();

    const toolDetails = extractToolDetails(step.tool_calls);
    if (toolDetails.length > 0) {
      st.toolCallCount += toolDetails.length;
      for (const td of toolDetails) {
        st.toolsMap[td.name] = (st.toolsMap[td.name] || 0) + 1;
      }
    }

    let preview = '';
    if (stepType === 'USER_INPUT') {
      st.userTurnCount += 1;
      const promptText = extractUserRequest(step.content);
      if (promptText) {
        if (!st.title) st.title = truncate(promptText, 120);
        st.lastPrompt = promptText;
      }
      st.turnsMap.set(st.userTurnCount, {
        turn_index: st.userTurnCount,
        step_index: stepIdx,
        timestamp: tsSec,
        text: truncate(promptText, 200),
        step_count: 0,
        input_tokens: 0,
        cached_tokens: 0,
        output_tokens: 0,
        cost: 0,
        tool_calls: 0,
        delta_context: 0,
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

    if (stepType === 'CHECKPOINT') {
      st.checkpoints.push({
        step_index: stepIdx,
        turn_index: st.userTurnCount,
        timestamp: tsSec,
        before_tokens: st.prevCtx,
        after_tokens: null,
        kind: 'checkpoint',
      });
      st.prevCtx = 0;
      st.awaitingPostCheckpoint = true;
      st.cycleStartStepLen = st.tokenSteps.length;
    }

    let deltaCtx = 0;
    if (totalIn > 0) {
      if (st.awaitingPostCheckpoint) {
        const lastCp = st.checkpoints[st.checkpoints.length - 1];
        if (lastCp && lastCp.after_tokens === null) lastCp.after_tokens = totalIn;
        st.awaitingPostCheckpoint = false;
        deltaCtx = totalIn;
      } else if (st.prevCtx >= IMPLICIT_DROP_MIN_CTX && totalIn < st.prevCtx * IMPLICIT_DROP_RATIO) {
        st.checkpoints.push({
          step_index: stepIdx,
          turn_index: st.userTurnCount,
          timestamp: tsSec,
          before_tokens: st.prevCtx,
          after_tokens: totalIn,
          kind: 'implicit_drop',
        });
        st.cycleStartStepLen = st.tokenSteps.length;
        deltaCtx = totalIn;
      } else {
        deltaCtx = st.prevCtx > 0 ? totalIn - st.prevCtx : totalIn;
      }
      st.prevCtx = totalIn;
      if (totalIn > st.peakCtx) st.peakCtx = totalIn;
    }

    const cb = totalTok > 0
      ? computeStepCost(modelUsed, uncachedIn, cachedIn, outTok, pricingCatalog)
      : { input_cost: 0, cache_cost: 0, output_cost: 0, total_cost: 0, cache_saved: 0, is_priced: false };
    st.cumCost += cb.total_cost;

    if (totalTok > 0) {
      if (tsSec > st.lastTokenTs) st.lastTokenTs = tsSec;
      st.totalUncachedIn += uncachedIn;
      st.totalCachedIn += cachedIn;
      st.totalOut += outTok;
      st.totalInputCost += cb.input_cost;
      st.totalCacheCost += cb.cache_cost;
      st.totalOutputCost += cb.output_cost;
      st.totalCost += cb.total_cost;
      st.totalSaved += cb.cache_saved;
    }

    const isModelStep = totalTok > 0 || (stepType === 'PLANNER_RESPONSE' && Boolean(rawModel));
    if (isModelStep) {
      if (rawModel && st.prevTurnIdx === st.userTurnCount && st.prevModelUsed && st.prevModelUsed !== modelUsed) {
        st.handoffs += 1;
      }
      if (rawModel) {
        st.prevTurnIdx = st.userTurnCount;
        st.prevModelUsed = modelUsed;
      }

      if (!st.modelsMap[modelUsed]) {
        st.modelsMap[modelUsed] = {
          model: modelUsed,
          steps: 0,
          input_tokens: 0,
          cached_tokens: 0,
          output_tokens: 0,
          cost: 0,
          unmetered_steps: 0,
        };
      }
      const m = st.modelsMap[modelUsed];
      m.steps += 1;
      if (totalTok > 0) {
        m.input_tokens += totalIn;
        m.cached_tokens += cachedIn;
        m.output_tokens += outTok;
        m.cost += cb.total_cost;
      } else {
        m.unmetered_steps += 1;
      }

      if (st.turnsMap.has(st.userTurnCount)) {
        const t = st.turnsMap.get(st.userTurnCount);
        t.step_count += 1;
        t.tool_calls += toolDetails.length;
        if (totalTok > 0) {
          t.input_tokens += totalIn;
          t.cached_tokens += cachedIn;
          t.output_tokens += outTok;
          t.cost += cb.total_cost;
          t.delta_context = (t.delta_context || 0) + deltaCtx;
        }
      }
    }

    const stepObj = {
      step_index: stepIdx,
      turn_index: st.userTurnCount,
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
      cum_cost: st.cumCost,
      tool_details: toolDetails,
      preview,
      error: errText ? truncate(collapseWs(errText), 240) : '',
    };
    st.steps.push(stepObj);
    if (totalTok > 0) st.tokenSteps.push(stepObj);
    if (isModelStep) st.modelSteps.push(stepObj);
  }
}

function buildContextSources(cycleSteps, primaryModel) {
  const cmdTools = new Set(['run_command', 'bash', 'device_bash', 'command_status', 'send_command_input']);
  const readTools = new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item']);
  const searchTools = new Set(['grep_search', 'find_by_name', 'search_web', 'list_dir', 'search', 'context', 'callers', 'callees']);
  const lowerModel = String(primaryModel || '').toLowerCase();
  const fam = lowerModel.includes('claude') ? 'Claude' : (lowerModel.includes('gemini') ? 'Gemini' : 'Model');
  const buckets = {
    command: { key: 'command', label: 'Command output', tokens: 0 },
    read: { key: 'read', label: 'File reads', tokens: 0 },
    reply: { key: 'reply', label: `${fam} replies`, tokens: 0 },
    search: { key: 'search', label: 'Search', tokens: 0 },
    other: { key: 'other', label: 'Other', tokens: 0 },
  };
  let total = 0;
  for (const s of cycleSteps) {
    const delta = Number(s.delta_context || 0);
    if (delta <= 0) continue;
    total += delta;
    const meaningful = (s.tool_details || []).filter((td) => !TRIVIAL_TOOLS.has(td.name));
    if (!meaningful.length) {
      buckets.reply.tokens += delta;
      continue;
    }
    const name = String(meaningful[0].name || '').toLowerCase();
    if (cmdTools.has(name)) buckets.command.tokens += delta;
    else if (readTools.has(name)) buckets.read.tokens += delta;
    else if (searchTools.has(name) || name.includes('search')) buckets.search.tokens += delta;
    else buckets.other.tokens += delta;
  }
  if (total <= 0) return [];
  const items = Object.values(buckets)
    .filter((b) => b.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
    .map((b) => ({ ...b, pct: Math.round((b.tokens / total) * 100) }));
  const pctSum = items.reduce((sum, b) => sum + b.pct, 0);
  if (items.length > 0 && pctSum !== 100) {
    items[0].pct = Math.max(0, items[0].pct + (100 - pctSum));
  }
  return items;
}

function finalizeSessionReport(st, filePath) {
  const totalInAll = st.totalUncachedIn + st.totalCachedIn;
  const totalAll = totalInAll + st.totalOut;
  const cacheHitPct = totalInAll > 0 ? Math.round((st.totalCachedIn / totalInAll) * 1000) / 10 : 0;
  const modelsList = Object.values(st.modelsMap).sort((a, b) => (b.cost - a.cost) || (b.steps - a.steps));
  const primaryModel = modelsList.length ? modelsList[0].model : (st.lastModel || 'unknown');
  const effectiveModel = st.lastModel || primaryModel;
  const toolsList = Object.entries(st.toolsMap)
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .map(([name, count]) => ({ name, count }));
  const turnsList = Array.from(st.turnsMap.values()).sort((a, b) => a.turn_index - b.turn_index);

  const modelMeta = getModelMeta(effectiveModel, st.peakCtx);
  const ctxCrit = modelMeta.context_window;
  const ctxWarn = Math.round(ctxCrit * 0.75);
  const cycleSteps = st.tokenSteps.slice(st.cycleStartStepLen);

  const optimum = computeOptimumScore(cycleSteps, st.peakCtx, cacheHitPct, st.userTurnCount, {
    ctxCrit,
    ctxWarn,
    awaitingPostCheckpoint: st.awaitingPostCheckpoint,
  });
  const costTrend = computeCostTrend(st.tokenSteps);
  const forecast = buildForecast(cycleSteps, optimum.current_context, ctxWarn, ctxCrit);
  const topSteps = buildTopSteps(cycleSteps, ctxCrit);
  const contextSources = buildContextSources(cycleSteps, primaryModel);
  const isCompositeOrch = effectiveModel.toLowerCase().includes('orchestrator');
  const orchestrator = {
    active: st.handoffs > 0 || isCompositeOrch,
    handoffs: st.handoffs,
    models: modelsList.map((m) => m.model),
  };

  let squad = { total_count: 0, active_count: 0, total_tokens: 0, members: [] };
  if (filePath) {
    // filePath is <brainRoot>/<convId>/.system_generated/logs/transcript.jsonl
    const convBrainDir = path.dirname(path.dirname(path.dirname(filePath)));
    squad = inspectSessionSquad(convBrainDir);
  }

  const recentEvents = st.steps
    .filter((s) => s.type !== 'USER_INPUT' && (
      s.type === 'PLANNER_RESPONSE' ||
      s.type === 'CHECKPOINT' ||
      (Array.isArray(s.tool_details) && s.tool_details.length > 0) ||
      Number(s.total_tokens || 0) > 0
    ))
    .slice(-15)
    .map((s) => ({
      ...s,
      user_prompt: st.turnsMap.get(s.turn_index)?.text || '',
    }));

  return {
    session_id: st.sessionId,
    title: st.title || `Session ${st.sessionId.slice(0, 8)}`,
    last_prompt: truncate(st.lastPrompt, 160),
    primary_model: primaryModel,
    last_model: effectiveModel,
    model_meta: modelMeta,
    first_timestamp: st.firstTs,
    last_timestamp: st.lastTs,
    last_step_timestamp: st.lastTokenTs || st.lastTs,
    duration_seconds: st.firstTs && st.lastTs ? Math.max(0, st.lastTs - st.firstTs) : 0,
    user_turn_count: st.userTurnCount,
    token_step_count: st.tokenSteps.length,
    model_step_count: st.modelSteps.length,
    total_step_count: st.steps.length,
    tool_call_count: st.toolCallCount,
    error_count: st.errorCount,
    totals: {
      input_tokens: totalInAll,
      uncached_input_tokens: st.totalUncachedIn,
      cached_tokens: st.totalCachedIn,
      output_tokens: st.totalOut,
      total_tokens: totalAll,
      cache_hit_pct: cacheHitPct,
      peak_context: st.peakCtx,
      current_context: optimum.current_context,
      ctx_warn: ctxWarn,
      ctx_crit: ctxCrit,
      total_cost: st.totalCost,
      input_cost: st.totalInputCost,
      cache_cost: st.totalCacheCost,
      output_cost: st.totalOutputCost,
      cache_saved: st.totalSaved,
      cost_per_turn: st.userTurnCount > 0 ? st.totalCost / st.userTurnCount : st.totalCost,
    },
    optimum,
    cost_trend: costTrend,
    forecast,
    top_steps: topSteps,
    context_sources: contextSources,
    checkpoints: st.checkpoints,
    orchestrator,
    squad,
    models: modelsList,
    tools: toolsList,
    turns: turnsList,
    steps: st.modelSteps,
    recent_events: recentEvents,
  };
}

function readTranscriptWithCheck(filePath, prevEntry = null) {
  const nofollow = fs.constants.O_NOFOLLOW || 0;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | nofollow);
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) throw new Error('Transcript is not a regular file');
    const ino = Number(fstat.ino);
    const size = fstat.size;

    let startOffset = 0;
    let canAppend = false;
    if (prevEntry && prevEntry.ino === ino && size >= prevEntry.offset && prevEntry.offset > 0) {
      const tailOffset = Math.max(0, prevEntry.offset - FINGERPRINT_BYTES);
      const tailLen = prevEntry.offset - tailOffset;
      const midOffset = Math.floor(prevEntry.offset / 2);
      const midLen = Math.min(FINGERPRINT_BYTES, prevEntry.offset - midOffset);
      const tailFp = readFileSliceFingerprint(fd, tailOffset, tailLen);
      const midFp = readFileSliceFingerprint(fd, midOffset, midLen);
      if (tailFp === prevEntry.tailFingerprint && midFp === prevEntry.midFingerprint) {
        startOffset = prevEntry.offset;
        canAppend = true;
      }
    }

    const toRead = Math.max(0, size - startOffset);
    let chunkBuf = Buffer.alloc(0);
    if (toRead > 0) {
      chunkBuf = Buffer.allocUnsafe(toRead);
      fs.readSync(fd, chunkBuf, 0, toRead, startOffset);
    }

    // Defer trailing partial line without newline
    const lastNl = chunkBuf.lastIndexOf(0x0a);
    let committedOffset = startOffset;
    let lines = [];
    if (lastNl >= 0) {
      committedOffset = startOffset + lastNl + 1;
      lines = chunkBuf.subarray(0, lastNl).toString('utf8').split('\n');
    } else if (!canAppend && chunkBuf.length > 0 && chunkBuf[chunkBuf.length - 1] !== 0x0a) {
      // Single-line file without trailing newline (common in tests)
      committedOffset = startOffset + chunkBuf.length;
      lines = [chunkBuf.toString('utf8')];
    }

    const tailOffset = Math.max(0, committedOffset - FINGERPRINT_BYTES);
    const tailLen = committedOffset - tailOffset;
    const midOffset = Math.floor(committedOffset / 2);
    const midLen = Math.min(FINGERPRINT_BYTES, committedOffset - midOffset);

    return {
      ino,
      size,
      committedOffset,
      canAppend,
      lines,
      tailFingerprint: readFileSliceFingerprint(fd, tailOffset, tailLen),
      midFingerprint: readFileSliceFingerprint(fd, midOffset, midLen),
    };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * Analyze a single transcript.jsonl file into per-step, per-turn, model, tool, checkpoint, and health metrics.
 */
export function analyzeTranscriptFile(filePath, sessionId, { catalog = null, prevState = null } = {}) {
  const pricingCatalog = catalog || loadPricing();
  const read = readTranscriptWithCheck(filePath, prevState);
  const st = read.canAppend && prevState?.state ? prevState.state : createInitialSessionState(sessionId);
  if (read.lines.length > 0) {
    processTranscriptLines(st, read.lines, pricingCatalog);
  }
  const report = finalizeSessionReport(st, filePath);
  if (prevState && typeof prevState === 'object') {
    prevState.ino = read.ino;
    prevState.offset = read.committedOffset;
    prevState.tailFingerprint = read.tailFingerprint;
    prevState.midFingerprint = read.midFingerprint;
    prevState.state = st;
  }
  return report;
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
      cache.delete(sessionId);
      cache.set(sessionId, hit);
      return hit.report;
    },
    getState(sessionId, overrideStamp = '') {
      const hit = cache.get(sessionId);
      if (!hit || hit.overrideStamp !== overrideStamp) return null;
      return hit.incState || null;
    },
    set(sessionId, stamp, report, incState = null, overrideStamp = '') {
      if (cache.has(sessionId)) cache.delete(sessionId);
      cache.set(sessionId, { stamp, report, incState, overrideStamp });
      if (cache.size > maxEntries) {
        cache.delete(cache.keys().next().value);
      }
    },
    clear() {
      cache.clear();
    },
  };
}
