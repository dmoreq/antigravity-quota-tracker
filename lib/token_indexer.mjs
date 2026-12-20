import fs from 'node:fs';
import path from 'node:path';
import {
  INDEX_SCHEMA_VERSION,
  PRODUCER_VERSION,
  defaultPaths,
  getHomeDir,
  isUsageDisabled,
} from './constants.mjs';
import { computeStepCost, computeUsdSummary, loadPricing } from './pricing.mjs';
import {
  LockTimeoutError,
  atomicWriteJson,
  logStructuredError,
  quarantineCorruptFile,
  withFileLock,
} from './storage.mjs';
import {
  VALID_CONV_ID_RE,
  parseTranscriptIncremental,
  sanitizeKeyPart,
  validateTranscriptPath,
} from './transcript_parser.mjs';

const COMPACT_DAYS_MS = 32 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function emptyIndex(nowIso = new Date().toISOString()) {
  return {
    schema_version: INDEX_SCHEMA_VERSION,
    producer_version: PRODUCER_VERSION,
    updated_at_utc: nowIso,
    compacted_before_utc: null,
    hot_conversations: {},
    weekly_rollups: {},
    cold_cursors: {},
    diagnostics: {
      sources: {
        desktop: { exists: false, files_discovered: 0, files_indexed: 0, files_unreadable: 0, error: null },
        ide: { exists: false, files_discovered: 0, files_indexed: 0, files_unreadable: 0, error: null },
        cli: { exists: false, files_discovered: 0, files_indexed: 0, files_unreadable: 0, error: null },
      },
      parse: {
        lines_parsed: 0,
        lines_with_usage: 0,
        lines_missing_usage_fields: 0,
        lines_skipped_malformed: 0,
        lines_deferred_partial_eof: 0,
        files_reset_on_truncation: 0,
        invalid_timestamp_records: 0,
      },
      attribution: {
        conversations_mapped: 0,
        conversations_unassigned: 0,
        unassigned_reasons: {
          no_hook_mapping: 0,
          rpc_unavailable: 0,
          stdin_missing_conversation_id: 0,
        },
      },
      hook: {
        last_event: null,
        last_at_utc: null,
        last_status: null,
        last_error_code: null,
        last_duration_ms: 0,
        budget_exceeded_count: 0,
      },
      compaction: {
        last_at_utc: null,
        compacted_conversations: 0,
        last_error: null,
      },
      recovery: {
        recovered_from_corrupt: false,
        corrupt_backup_name: null,
      },
    },
  };
}

function validateCustomDataDir(dirPath, homeDir) {
  if (!path.isAbsolute(dirPath)) return { valid: false, error: 'not_absolute' };
  try {
    const lst = fs.lstatSync(dirPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return { valid: false, error: 'symlink_or_not_dir' };
    const real = fs.realpathSync(dirPath);
    const realHome = fs.realpathSync(homeDir);
    if (real === path.parse(real).root || real === realHome) {
      return { valid: false, error: 'unsafe_root_or_home' };
    }
    if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) {
      return { valid: false, error: 'uid_mismatch' };
    }
    return { valid: true, realPath: real, error: null };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { valid: false, error: 'missing' };
    return { valid: false, error: 'unreadable' };
  }
}

export function discoverRoots(env = process.env) {
  const home = getHomeDir(env);
  const specs = [
    { source: 'desktop', envVar: 'ANTIGRAVITY_APP_DATA_DIR', fallback: path.join(home, '.gemini', 'antigravity') },
    { source: 'ide', envVar: 'ANTIGRAVITY_IDE_DATA_DIR', fallback: path.join(home, '.gemini', 'antigravity-ide') },
    { source: 'cli', envVar: 'ANTIGRAVITY_CLI_DATA_DIR', fallback: path.join(home, '.gemini', 'antigravity-cli') },
  ];

  const roots = {};
  for (const spec of specs) {
    const custom = env[spec.envVar];
    if (custom) {
      const check = validateCustomDataDir(custom, home);
      if (!check.valid) {
        roots[spec.source] = { source: spec.source, exists: false, brainRoot: null, error: check.error };
        continue;
      }
      const brainRoot = path.join(check.realPath, 'brain');
      roots[spec.source] = {
        source: spec.source,
        exists: fs.existsSync(brainRoot),
        brainRoot: fs.existsSync(brainRoot) ? brainRoot : null,
        error: null,
      };
    } else {
      const brainRoot = path.join(spec.fallback, 'brain');
      const exists = fs.existsSync(brainRoot);
      roots[spec.source] = {
        source: spec.source,
        exists,
        brainRoot: exists ? brainRoot : null,
        error: null,
      };
    }
  }
  return roots;
}

export function scanBrainFiles(brainRoot) {
  const results = [];
  if (!brainRoot) return results;
  let entries;
  try {
    entries = fs.readdirSync(brainRoot, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const ent of entries) {
    if (!ent.isDirectory() || !VALID_CONV_ID_RE.test(ent.name)) continue;
    const candidate = path.join(brainRoot, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const lst = fs.lstatSync(candidate);
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      results.push({ convId: ent.name, filePath: candidate, stat: lst });
    } catch {
      continue;
    }
  }
  return results;
}

function readJsonFileSafe(filePath) {
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 512 * 1024) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Discover ground-truth child -> parent mappings from swarm/members.json and subagents/*.json.
 */
export function discoverChildParentMap(allowedRoots = []) {
  const childMap = new Map();
  for (const rootInfo of allowedRoots) {
    const brainRoot = typeof rootInfo === 'string' ? rootInfo : rootInfo?.brainRoot;
    const source = typeof rootInfo === 'string' ? 'desktop' : (rootInfo?.source || 'desktop');
    if (!brainRoot) continue;
    let entries;
    try {
      entries = fs.readdirSync(brainRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || !VALID_CONV_ID_RE.test(ent.name)) continue;
      const parentConvId = ent.name;
      const sysGen = path.join(brainRoot, parentConvId, '.system_generated');

      const membersDoc = readJsonFileSafe(path.join(sysGen, 'swarm', 'members.json'));
      const rawMembers = Array.isArray(membersDoc)
        ? membersDoc
        : (Array.isArray(membersDoc?.members) ? membersDoc.members : (membersDoc && typeof membersDoc === 'object' ? Object.values(membersDoc) : []));
      for (const m of rawMembers) {
        if (!m || typeof m !== 'object') continue;
        const name = String(m.name || m.role || '').trim();
        if (name.toLowerCase() === 'coordinator') continue;
        const childId = String(m.conversation_id || m.conversationId || '').trim();
        if (!childId || !VALID_CONV_ID_RE.test(childId) || childId === parentConvId) continue;
        childMap.set(childId, {
          parentConvId,
          source,
          kind: 'swarm',
          name: sanitizeKeyPart(name || childId.slice(0, 8), 'worker'),
          role: sanitizeKeyPart(m.role || m.type_name || m.typeName || 'swarm', 'swarm'),
          status: m.killed ? 'killed' : (m.wake_mode === 'waiting' ? 'waiting' : 'active'),
        });
      }

      const subDir = path.join(sysGen, 'subagents');
      try {
        if (fs.existsSync(subDir)) {
          for (const subEnt of fs.readdirSync(subDir, { withFileTypes: true })) {
            if (!subEnt.isFile() || !subEnt.name.endsWith('.json')) continue;
            const sub = readJsonFileSafe(path.join(subDir, subEnt.name));
            if (!sub) continue;
            const childId = String(sub.conversationId || sub.conversation_id || path.basename(subEnt.name, '.json')).trim();
            if (!childId || !VALID_CONV_ID_RE.test(childId) || childId === parentConvId) continue;
            if (!childMap.has(childId)) {
              const desc = (sub.subagentDescriptor && typeof sub.subagentDescriptor === 'object') ? sub.subagentDescriptor : {};
              childMap.set(childId, {
                parentConvId,
                source,
                kind: 'subagent',
                name: sanitizeKeyPart(desc.role || sub.role || sub.name || desc.typeName || childId.slice(0, 8), 'subagent'),
                role: sanitizeKeyPart(desc.role || sub.role || desc.typeName || 'subagent', 'subagent'),
                status: sanitizeKeyPart(sub.state || sub.status || 'active', 'active'),
              });
            }
          }
        }
      } catch { /* ignore unreadable subagents dir */ }
    }
  }
  return childMap;
}

export function getUtcIsoWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / DAY_MS) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function addEventToBuckets(buckets, ev, email) {
  const key = `${ev.utc_hour}|${ev.model}|${email}`;
  const b = buckets[key] || { in: 0, cr: 0, out: 0, n: 0 };
  b.in += ev.input_tokens;
  b.cr += ev.cache_read_tokens;
  b.out += ev.output_tokens;
  b.n += 1;
  buckets[key] = b;
}

function compactIndex(index, nowUtc) {
  const cutoffMs = nowUtc.getTime() - COMPACT_DAYS_MS;
  const cutoffIsoWeek = getUtcIsoWeek(new Date(cutoffMs));
  let compactedCount = 0;

  for (const [convKey, conv] of Object.entries(index.hot_conversations)) {
    if (!conv.last_ts_utc) continue;
    const lastMs = Date.parse(conv.last_ts_utc);
    if (!Number.isFinite(lastMs) || lastMs >= cutoffMs) continue;
    const lastWeek = getUtcIsoWeek(new Date(lastMs));
    if (lastWeek >= cutoffIsoWeek) continue;

    for (const [bKey, counts] of Object.entries(conv.buckets || {})) {
      const parts = bKey.split('|');
      if (parts.length < 3) continue;
      const hourStr = parts[0];
      const model = parts[1];
      const account = parts[2];
      const evDate = new Date(`${hourStr}:00:00Z`);
      const weekKey = Number.isNaN(evDate.getTime()) ? lastWeek : getUtcIsoWeek(evDate);
      const rKey = `${weekKey}|${conv.source}|${model}|${account}`;
      const r = index.weekly_rollups[rKey] || { in: 0, cr: 0, out: 0, n: 0 };
      r.in += counts.in || 0;
      r.cr += counts.cr || 0;
      r.out += counts.out || 0;
      r.n += counts.n || 0;
      index.weekly_rollups[rKey] = r;
    }

    index.cold_cursors[convKey] = conv.cursor;
    delete index.hot_conversations[convKey];
    compactedCount += 1;
  }

  if (compactedCount > 0) {
    index.compacted_before_utc = new Date(cutoffMs).toISOString();
    index.diagnostics.compaction.last_at_utc = nowUtc.toISOString();
    index.diagnostics.compaction.compacted_conversations += compactedCount;
  }
}

const MAX_PROJECT_SCAN_BYTES = 128 * 1024;

export function loadKnownProjects(env = process.env) {
  const home = env.HOME || os.homedir();
  const projDir = path.join(home, '.gemini', 'config', 'projects');
  const projects = [];
  try {
    if (!fs.existsSync(projDir)) return projects;
    for (const entry of fs.readdirSync(projDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(projDir, entry.name), 'utf8'));
        const name = typeof data?.name === 'string' && data.name.trim() ? data.name.trim() : null;
        const resources = data?.projectResources?.resources;
        const uri = Array.isArray(resources)
          ? (resources[0]?.gitFolder?.folderUri || resources[0]?.workspaceFolder?.folderUri || '')
          : '';
        const folderPath = typeof uri === 'string' ? uri.replace(/^file:\/\//, '') : '';
        if (name && folderPath) {
          projects.push({ name: sanitizeKeyPart(name, 'unassigned'), path: folderPath });
        }
      } catch { /* ignore malformed project file */ }
    }
  } catch { /* ignore */ }
  return projects;
}

export function detectProjectFromFile(filePath, knownProjects = []) {
  try {
    const fd = fs.openSync(filePath, 'r');
    let text = '';
    try {
      const buf = Buffer.allocUnsafe(MAX_PROJECT_SCAN_BYTES);
      const n = fs.readSync(fd, buf, 0, MAX_PROJECT_SCAN_BYTES, 0);
      text = buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    if (!text) return 'unassigned';

    let bestName = null;
    let bestScore = 0;
    let bestLen = 0;
    for (const proj of knownProjects) {
      let idx = 0;
      let count = 0;
      while ((idx = text.indexOf(proj.path, idx)) !== -1) {
        count += 1;
        idx += proj.path.length;
      }
      if (count > bestScore || (count > 0 && count === bestScore && proj.path.length > bestLen)) {
        bestName = proj.name;
        bestScore = count;
        bestLen = proj.path.length;
      }
    }
    if (bestName) return bestName;

    const repoCounts = Object.create(null);
    const re = /\/(?:Workspace|Projects)\/(?:[^/"'\s\\]+\/)?([^/"'\s\\]+)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const candidate = sanitizeKeyPart(m[1], '');
      if (candidate && candidate !== 'personal' && candidate !== 'work') {
        repoCounts[candidate] = (repoCounts[candidate] || 0) + 1;
      }
    }
    let topRepo = null;
    let topCount = 0;
    for (const [repo, cnt] of Object.entries(repoCounts)) {
      if (cnt > topCount) {
        topRepo = repo;
        topCount = cnt;
      }
    }
    return topRepo || 'unassigned';
  } catch {
    return 'unassigned';
  }
}

function ingestFileIntoIndex(index, { source, convId, filePath, stat, emailForNewDelta, targetProject, knownProjects, timeBudgetMs, attributionReason }) {
  const convKey = `${source}:${convId}`;
  const hot = index.hot_conversations[convKey];
  const cold = index.cold_cursors[convKey];
  const existingCursor = hot ? hot.cursor : cold || null;

  const currentIno = Number(stat.ino);
  const currentMtimeMs = Math.trunc(stat.mtimeMs);
  const currentSize = stat.size;

  if (
    existingCursor &&
    existingCursor.ino === currentIno &&
    existingCursor.mtime_ms === currentMtimeMs &&
    existingCursor.size === currentSize
  ) {
    if (hot && !hot.project) {
      hot.project = targetProject || detectProjectFromFile(filePath, knownProjects);
      return { updated: true, budgetExceeded: false };
    }
    return { updated: false, budgetExceeded: false };
  }

  let startOffset = existingCursor ? existingCursor.offset : 0;
  let savedIno = existingCursor ? existingCursor.ino : null;

  // Cold file with changed inode or truncation must re-read from 0 without subtracting rollups
  const parseRes = parseTranscriptIncremental(filePath, { startOffset, savedIno, timeBudgetMs });

  const parseDiag = index.diagnostics.parse;
  parseDiag.lines_parsed += parseRes.counters.lines_parsed;
  parseDiag.lines_with_usage += parseRes.counters.lines_with_usage;
  parseDiag.lines_missing_usage_fields += parseRes.counters.lines_missing_usage_fields;
  parseDiag.lines_skipped_malformed += parseRes.counters.lines_skipped_malformed;
  parseDiag.lines_deferred_partial_eof += parseRes.counters.lines_deferred_partial_eof;
  parseDiag.invalid_timestamp_records += parseRes.counters.invalid_timestamp_records;
  if (parseRes.wasReset) parseDiag.files_reset_on_truncation += 1;

  let targetHot = hot;
  if (!targetHot || parseRes.wasReset) {
    const preservedEmail = targetHot && targetHot.last_email ? targetHot.last_email : null;
    const preservedProj = targetHot && targetHot.project ? targetHot.project : null;
    targetHot = {
      source,
      conv_id: convId,
      cursor: parseRes.newCursor,
      first_ts_utc: null,
      last_ts_utc: null,
      last_email: preservedEmail,
      project: preservedProj,
      buckets: {},
    };
  }
  if (!targetHot.project || targetHot.project === 'unassigned') {
    targetHot.project = targetProject || detectProjectFromFile(filePath, knownProjects);
  }

  if (cold) {
    delete index.cold_cursors[convKey];
  }

  const deltaEmail = sanitizeKeyPart(
    emailForNewDelta || targetHot.last_email || 'unassigned',
    'unassigned'
  );
  if (emailForNewDelta) {
    targetHot.last_email = sanitizeKeyPart(emailForNewDelta, 'unassigned');
  }

  const trackingSince = index.tracking_since_utc || null;
  const filteredEvents = trackingSince
    ? parseRes.events.filter((ev) => ev.created_at_utc >= trackingSince)
    : parseRes.events;

  if (filteredEvents.length > 0) {
    for (const ev of filteredEvents) {
      if (!targetHot.first_ts_utc || ev.created_at_utc < targetHot.first_ts_utc) {
        targetHot.first_ts_utc = ev.created_at_utc;
      }
      if (!targetHot.last_ts_utc || ev.created_at_utc > targetHot.last_ts_utc) {
        targetHot.last_ts_utc = ev.created_at_utc;
      }
      addEventToBuckets(targetHot.buckets, ev, deltaEmail);
    }
    if (deltaEmail === 'unassigned' && attributionReason && index.diagnostics.attribution.unassigned_reasons[attributionReason] !== undefined) {
      index.diagnostics.attribution.unassigned_reasons[attributionReason] += 1;
    }
  }

  targetHot.cursor = parseRes.newCursor;
  index.hot_conversations[convKey] = targetHot;
  return { updated: true, budgetExceeded: parseRes.budgetExceeded };
}

function recountAttributionStats(index) {
  let mapped = 0;
  let unassigned = 0;
  for (const conv of Object.values(index.hot_conversations)) {
    if (conv.last_email && conv.last_email !== 'unassigned') mapped += 1;
    else unassigned += 1;
  }
  index.diagnostics.attribution.conversations_mapped = mapped;
  index.diagnostics.attribution.conversations_unassigned = unassigned;
}

export function loadIndexSafe(indexPath) {
  try {
    const lst = fs.lstatSync(indexPath);
    if (lst.isSymbolicLink()) {
      return { status: 'corrupt', index: null, error: 'SYMLINK_TARGET' };
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') return { status: 'missing', index: null, error: null };
    return { status: 'corrupt', index: null, error: 'UNREADABLE' };
  }

  try {
    const raw = fs.readFileSync(indexPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'corrupt', index: null, error: 'INVALID_ROOT' };
    }
    if (typeof parsed.schema_version !== 'number') {
      return { status: 'corrupt', index: null, error: 'MISSING_SCHEMA_VERSION' };
    }
    if (parsed.schema_version > INDEX_SCHEMA_VERSION) {
      return { status: 'unsupported_schema', index: parsed, error: 'SCHEMA_UNSUPPORTED' };
    }
    return { status: 'ok', index: parsed, error: null };
  } catch {
    return { status: 'corrupt', index: null, error: 'INVALID_JSON' };
  }
}

export function refreshIndex({
  paths = defaultPaths(),
  env = process.env,
  targetTranscript = null,
  targetConvId = null,
  rootConvId = null,
  activeEmail = null,
  targetProject = null,
  hookEvent = null,
  attributionReason = null,
  timeBudgetMs = null,
  lockTimeoutMs = 2000,
  forceRebuild = false,
  nowUtc = new Date(),
} = {}) {
  if (isUsageDisabled(env)) {
    return { status: 'disabled', error_code: null };
  }

  const startMs = Date.now();
  const roots = discoverRoots(env);
  const allowedRoots = Object.values(roots).filter((r) => r.brainRoot);
  const knownProjects = loadKnownProjects(env);
  const childParentMap = discoverChildParentMap(allowedRoots);

  try {
    return withFileLock(paths.lockFile, { timeoutMs: lockTimeoutMs }, () => {
      const loaded = loadIndexSafe(paths.indexFile);
      if (loaded.status === 'unsupported_schema') {
        return { status: 'unsupported_schema', error_code: 'SCHEMA_UNSUPPORTED', index: loaded.index };
      }

      let index;
      let recoveredFromCorrupt = false;
      let corruptBackupName = null;

      if (loaded.status === 'corrupt') {
        corruptBackupName = quarantineCorruptFile(paths.indexFile, 2);
        recoveredFromCorrupt = true;
        index = emptyIndex(nowUtc.toISOString());
      } else if (loaded.status === 'missing') {
        index = emptyIndex(nowUtc.toISOString());
      } else {
        index = loaded.index;
      }

      if (forceRebuild) {
        const preservedEmails = {};
        for (const [k, c] of Object.entries(index.hot_conversations || {})) {
          if (c.last_email) preservedEmails[k] = c.last_email;
        }
        const rebuilt = emptyIndex(nowUtc.toISOString());
        if (index.tracking_since_utc) rebuilt.tracking_since_utc = index.tracking_since_utc;
        rebuilt._preservedEmails = preservedEmails;
        index = rebuilt;
      }

      const preservedEmails = index._preservedEmails || {};
      delete index._preservedEmails;

      if (recoveredFromCorrupt) {
        index.diagnostics.recovery.recovered_from_corrupt = true;
        index.diagnostics.recovery.corrupt_backup_name = corruptBackupName;
      }

      if (targetTranscript || targetConvId) {
        let resolved = targetTranscript ? validateTranscriptPath(targetTranscript, allowedRoots) : null;
        if (!resolved && targetConvId && VALID_CONV_ID_RE.test(targetConvId)) {
          for (const r of allowedRoots) {
            const cand = path.join(r.brainRoot, targetConvId, '.system_generated', 'logs', 'transcript.jsonl');
            resolved = validateTranscriptPath(cand, [r]);
            if (resolved) break;
          }
        }
        if (resolved) {
          const st = fs.lstatSync(resolved.realPath);
          const childInfo = childParentMap.get(resolved.convId);
          const effectiveParentId = (rootConvId && VALID_CONV_ID_RE.test(rootConvId) && rootConvId !== resolved.convId)
            ? rootConvId
            : (childInfo ? childInfo.parentConvId : null);
          const parentHot = effectiveParentId ? index.hot_conversations[`${resolved.source}:${effectiveParentId}`] : null;
          const effectiveProject = targetProject || (parentHot && parentHot.project && parentHot.project !== 'unassigned' ? parentHot.project : null);
          const res = ingestFileIntoIndex(index, {
            source: resolved.source,
            convId: resolved.convId,
            filePath: resolved.realPath,
            stat: st,
            emailForNewDelta: activeEmail,
            targetProject: effectiveProject,
            knownProjects,
            timeBudgetMs: timeBudgetMs ?? 1500,
            attributionReason: attributionReason || (activeEmail ? null : 'rpc_unavailable'),
          });
          if (effectiveParentId && index.hot_conversations[`${resolved.source}:${resolved.convId}`]) {
            index.hot_conversations[`${resolved.source}:${resolved.convId}`].parent_conv_id = effectiveParentId;
          }
          if (res.budgetExceeded) {
            index.diagnostics.hook.budget_exceeded_count += 1;
          }
        }
        if (hookEvent) {
          index.diagnostics.hook.last_event = hookEvent;
          index.diagnostics.hook.last_at_utc = nowUtc.toISOString();
          index.diagnostics.hook.last_status = 'ok';
          index.diagnostics.hook.last_error_code = null;
          index.diagnostics.hook.last_duration_ms = Date.now() - startMs;
        }
      } else {
        const seenKeys = new Set();
        const discoveredBySource = [];
        for (const [src, rInfo] of Object.entries(roots)) {
          if (!index.diagnostics.sources[src]) {
            index.diagnostics.sources[src] = { exists: false, files_discovered: 0, files_indexed: 0, files_unreadable: 0, error: null };
          }
          const srcDiag = index.diagnostics.sources[src];
          srcDiag.exists = rInfo.exists;
          srcDiag.error = rInfo.error;
          srcDiag.files_discovered = 0;
          srcDiag.files_indexed = 0;
          srcDiag.files_unreadable = 0;
          if (!rInfo.brainRoot) continue;

          const files = scanBrainFiles(rInfo.brainRoot);
          srcDiag.files_discovered = files.length;
          for (const f of files) {
            discoveredBySource.push({ src, f });
          }
        }
        // Index parent/root conversations first so child workers can inherit parent project
        discoveredBySource.sort((a, b) => {
          const aChild = childParentMap.has(a.f.convId) ? 1 : 0;
          const bChild = childParentMap.has(b.f.convId) ? 1 : 0;
          return aChild - bChild;
        });
        for (const { src, f } of discoveredBySource) {
          const srcDiag = index.diagnostics.sources[src];
          const convKey = `${src}:${f.convId}`;
          seenKeys.add(convKey);
          try {
            const fallbackEmail = preservedEmails[convKey] || null;
            const childInfo = childParentMap.get(f.convId);
            const parentHot = childInfo ? index.hot_conversations[`${childInfo.source}:${childInfo.parentConvId}`] : null;
            const inheritedProj = parentHot && parentHot.project && parentHot.project !== 'unassigned' ? parentHot.project : null;
            ingestFileIntoIndex(index, {
              source: src,
              convId: f.convId,
              filePath: f.filePath,
              stat: f.stat,
              emailForNewDelta: fallbackEmail,
              targetProject: inheritedProj,
              knownProjects,
              timeBudgetMs: null,
              attributionReason: 'no_hook_mapping',
            });
            const hotEntry = index.hot_conversations[convKey];
            if (childInfo && hotEntry) {
              hotEntry.parent_conv_id = childInfo.parentConvId;
              if (inheritedProj && (!hotEntry.project || hotEntry.project === 'unassigned')) {
                hotEntry.project = inheritedProj;
              }
            }
            srcDiag.files_indexed += 1;
          } catch {
            srcDiag.files_unreadable += 1;
          }
        }

        // GC cold_cursors for deleted transcripts
        for (const cKey of Object.keys(index.cold_cursors)) {
          if (!seenKeys.has(cKey)) {
            delete index.cold_cursors[cKey];
          }
        }
        compactIndex(index, nowUtc);
      }

      recountAttributionStats(index);
      index.updated_at_utc = nowUtc.toISOString();
      index.producer_version = PRODUCER_VERSION;
      atomicWriteJson(paths.indexFile, index, { compact: true, writeBackup: true });
      return { status: 'ok', error_code: null, index };
    });
  } catch (err) {
    const code = err instanceof LockTimeoutError ? 'LOCK_TIMEOUT' : 'INDEXER_ERROR';
    logStructuredError(paths.logFile, {
      component: hookEvent ? 'hook' : 'indexer',
      stage: 'refresh',
      error_code: code,
      exception_type: err && err.name ? err.name : 'Error',
      duration_ms: Date.now() - startMs,
    });
    return { status: 'error', error_code: code, index: null };
  }
}

function getLocalDayStartUtc(nowUtc, daysBack, tzOffsetMinutes) {
  const offsetMs = (tzOffsetMinutes !== undefined ? tzOffsetMinutes : -nowUtc.getTimezoneOffset()) * 60 * 1000;
  const localNow = new Date(nowUtc.getTime() + offsetMs);
  const localMidnight = Date.UTC(
    localNow.getUTCFullYear(),
    localNow.getUTCMonth(),
    localNow.getUTCDate() - daysBack,
    0, 0, 0, 0
  );
  return new Date(localMidnight - offsetMs);
}

function formatLocalDay(utcDate, tzOffsetMinutes) {
  const offsetMs = (tzOffsetMinutes !== undefined ? tzOffsetMinutes : -utcDate.getTimezoneOffset()) * 60 * 1000;
  const local = new Date(utcDate.getTime() + offsetMs);
  return local.toISOString().slice(0, 10);
}

export function queryUsage(
  indexData,
  {
    window = '7d',
    account = 'all',
    source = 'all',
    project = 'all',
    sessionId = null,
    knownAccounts = [],
    includeUsd = false,
    pricingCatalog = null,
    nowUtc = new Date(),
    tzOffsetMinutes = undefined,
    healthOverride = null,
  } = {}
) {
  const win = window === 'all-time' ? 'all' : window;
  const index = indexData || emptyIndex(nowUtc.toISOString());

  let startUtc = null;
  if (win === 'today') startUtc = getLocalDayStartUtc(nowUtc, 0, tzOffsetMinutes);
  else if (win === '7d') startUtc = getLocalDayStartUtc(nowUtc, 6, tzOffsetMinutes);
  else if (win === '30d') startUtc = getLocalDayStartUtc(nowUtc, 29, tzOffsetMinutes);

  const prevStartUtc = startUtc
    ? new Date(startUtc.getTime() - Math.max(DAY_MS, nowUtc.getTime() - startUtc.getTime()))
    : null;
  const prevCounts = { in: 0, cr: 0, out: 0, n: 0 };

  const accountsSet = new Set();
  for (const ka of knownAccounts || []) {
    if (typeof ka === 'string' && ka && ka !== 'all' && ka !== 'unassigned') {
      accountsSet.add(ka);
    }
  }
  let hasUnassigned = false;

  const modelMap = Object.create(null);
  const periodMap = Object.create(null);
  const accountMap = Object.create(null);
  const projectMap = Object.create(null);
  const sessionMap = Object.create(null);
  const weekdayHour = Array.from({ length: 7 }, () => Array(24).fill(0));
  const heatCutoffMs = nowUtc.getTime() - 28 * DAY_MS;
  const tzOffsetMs = (tzOffsetMinutes !== undefined ? tzOffsetMinutes : -nowUtc.getTimezoneOffset()) * 60 * 1000;

  // Populate 7x24 local weekday x hour heatmap over the last 28 days (independent of window)
  for (const conv of Object.values(index.hot_conversations || {})) {
    if (source !== 'all' && conv.source !== source) continue;
    const convProj = conv.project || 'unassigned';
    if (project !== 'all' && convProj !== project) continue;
    for (const [bk, counts] of Object.entries(conv.buckets || {})) {
      const parts = bk.split('|');
      const hourStr = parts[0];
      const acc = parts[2];
      if (account !== 'all' && acc !== account) continue;
      const bucketDate = new Date(`${hourStr}:00:00Z`);
      const ms = bucketDate.getTime();
      if (Number.isNaN(ms) || ms < heatCutoffMs) continue;
      const local = new Date(ms + tzOffsetMs);
      const dayIdx = (local.getUTCDay() + 6) % 7; // Mon=0..Sun=6
      const hrIdx = local.getUTCHours();
      weekdayHour[dayIdx][hrIdx] += (counts.in || 0) + (counts.cr || 0) + (counts.out || 0);
    }
  }

  function accumulateGroup(map, key, srcName, counts) {
    if (!map[key]) {
      map[key] = {
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        request_count: 0,
        sources: {
          desktop: { input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, request_count: 0 },
          ide: { input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, request_count: 0 },
          cli: { input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, request_count: 0 },
        },
      };
    }
    const g = map[key];
    g.input_tokens += counts.in;
    g.cache_read_tokens += counts.cr;
    g.output_tokens += counts.out;
    g.request_count += counts.n;
    const gs = g.sources[srcName];
    if (gs) {
      gs.input_tokens += counts.in;
      gs.cache_read_tokens += counts.cr;
      gs.output_tokens += counts.out;
      gs.request_count += counts.n;
    }
    return g;
  }

  function addCount(model, periodKey, srcName, accName, projName, counts, sessionInfo = null) {
    accumulateGroup(modelMap, model, srcName, counts);
    accumulateGroup(accountMap, accName || 'unassigned', srcName, counts);
    accumulateGroup(projectMap, projName || 'unassigned', srcName, counts);

    if (sessionInfo) {
      const sk = `${sessionInfo.source}:${sessionInfo.conv_id}`;
      let sEntry = sessionMap[sk];
      if (!sEntry) {
        sEntry = {
          session_id: sessionInfo.conv_id,
          source: sessionInfo.source,
          project: projName || 'unassigned',
          last_ts_utc: sessionInfo.last_ts_utc || null,
          accountsSet: new Set(),
          input_tokens: 0,
          cache_read_tokens: 0,
          output_tokens: 0,
          request_count: 0,
        };
        sessionMap[sk] = sEntry;
      }
      sEntry.input_tokens += counts.in;
      sEntry.cache_read_tokens += counts.cr;
      sEntry.output_tokens += counts.out;
      sEntry.request_count += counts.n;
      if (accName) sEntry.accountsSet.add(accName);
    }

    if (!periodMap[periodKey]) {
      periodMap[periodKey] = { input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, request_count: 0, models: Object.create(null) };
    }
    const p = periodMap[periodKey];
    p.input_tokens += counts.in;
    p.cache_read_tokens += counts.cr;
    p.output_tokens += counts.out;
    p.request_count += counts.n;
    const pm = p.models[model] || { in: 0, cr: 0, out: 0 };
    pm.in += counts.in;
    pm.cr += counts.cr;
    pm.out += counts.out;
    p.models[model] = pm;
  }

  let targetHotEntries = Object.values(index.hot_conversations || {});
  let sessionStatus = null;
  let resolvedSessionId = sessionId || null;
  let sessionLastTsUtc = null;

  if (win === 'session') {
    const filtered = targetHotEntries.filter((c) => {
      if (source !== 'all' && c.source !== source) return false;
      if (account !== 'all') {
        const hasAcc = Object.keys(c.buckets || {}).some((bk) => bk.split('|')[2] === account);
        if (!hasAcc) return false;
      }
      return true;
    });

    let chosen = null;
    if (sessionId) {
      const candidates = filtered.filter((c) => c.conv_id === sessionId);
      chosen = candidates.find((c) => c.source === 'desktop') || candidates[0] || null;
      if (!chosen) {
        const inCold = Object.keys(index.cold_cursors || {}).some((k) => k.endsWith(`:${sessionId}`));
        sessionStatus = inCold ? 'compacted' : 'not_found';
      }
    } else {
      filtered.sort((a, b) => String(b.last_ts_utc || '').localeCompare(String(a.last_ts_utc || '')));
      chosen = filtered[0] || null;
      if (!chosen) sessionStatus = 'not_found';
    }
    if (chosen) {
      resolvedSessionId = chosen.conv_id;
      sessionLastTsUtc = chosen.last_ts_utc || null;
    }
    targetHotEntries = chosen ? [chosen] : [];
  }

  for (const conv of Object.values(index.hot_conversations || {})) {
    for (const bk of Object.keys(conv.buckets || {})) {
      const acc = bk.split('|')[2];
      if (acc === 'unassigned') hasUnassigned = true;
      else if (acc) accountsSet.add(acc);
    }
  }
  for (const rk of Object.keys(index.weekly_rollups || {})) {
    const acc = rk.split('|')[3];
    if (acc === 'unassigned') hasUnassigned = true;
    else if (acc) accountsSet.add(acc);
  }

  for (const conv of targetHotEntries) {
    if (source !== 'all' && conv.source !== source) continue;
    const convProj = conv.project || 'unassigned';
    if (project !== 'all' && convProj !== project) continue;
    for (const [bk, counts] of Object.entries(conv.buckets || {})) {
      const parts = bk.split('|');
      const hourStr = parts[0];
      const model = parts[1];
      const acc = parts[2];
      if (account !== 'all' && acc !== account) continue;

      const bucketDate = new Date(`${hourStr}:00:00Z`);
      if (Number.isNaN(bucketDate.getTime())) continue;
      if (startUtc && bucketDate < startUtc) {
        if (prevStartUtc && bucketDate >= prevStartUtc) {
          prevCounts.in += counts.in;
          prevCounts.cr += counts.cr;
          prevCounts.out += counts.out;
          prevCounts.n += counts.n;
        }
        continue;
      }

      const periodKey = win === 'all' ? getUtcIsoWeek(bucketDate) : formatLocalDay(bucketDate, tzOffsetMinutes);
      addCount(model, periodKey, conv.source, acc, convProj, counts, conv);
    }
  }

  if (win === 'all' && project === 'all') {
    for (const [rk, counts] of Object.entries(index.weekly_rollups || {})) {
      const parts = rk.split('|');
      const weekKey = parts[0];
      const srcName = parts[1];
      const model = parts[2];
      const acc = parts[3];
      if (source !== 'all' && srcName !== source) continue;
      if (account !== 'all' && acc !== account) continue;
      addCount(model, weekKey, srcName, acc, 'archived', counts, null);
    }
  }

  const catalog = includeUsd ? (pricingCatalog || loadPricing()) : null;
  const usdSummary = includeUsd ? computeUsdSummary(modelMap, catalog) : null;

  let sumIn = 0;
  let sumCr = 0;
  let sumOut = 0;
  let sumReq = 0;

  function formatTokenMetrics(c) {
    const tot = c.input_tokens + c.cache_read_tokens + c.output_tokens;
    const denom = c.input_tokens + c.cache_read_tokens;
    return {
      input_tokens: c.input_tokens,
      cache_read_tokens: c.cache_read_tokens,
      output_tokens: c.output_tokens,
      total_tokens: tot,
      request_count: c.request_count,
      cache_hit_pct: denom > 0 ? Math.round((c.cache_read_tokens / denom) * 10000) / 100 : null,
    };
  }

  const byModel = Object.entries(modelMap).map(([model, c]) => {
    sumIn += c.input_tokens;
    sumCr += c.cache_read_tokens;
    sumOut += c.output_tokens;
    sumReq += c.request_count;
    return {
      model,
      ...formatTokenMetrics(c),
      sources: c.sources,
      usd: usdSummary ? usdSummary.per_model_usd[model] ?? null : null,
    };
  });
  byModel.sort((a, b) => b.total_tokens - a.total_tokens);

  const byAccount = Object.entries(accountMap)
    .map(([accName, c]) => ({
      account: accName,
      ...formatTokenMetrics(c),
      sources: c.sources,
    }))
    .sort((a, b) => b.total_tokens - a.total_tokens);

  const byProject = Object.entries(projectMap)
    .map(([projName, c]) => ({
      project: projName,
      ...formatTokenMetrics(c),
      sources: c.sources,
    }))
    .sort((a, b) => b.total_tokens - a.total_tokens);

  const bySession = Object.values(sessionMap)
    .map((s) => ({
      session_id: s.session_id,
      source: s.source,
      project: s.project,
      last_ts_utc: s.last_ts_utc,
      accounts: Array.from(s.accountsSet).sort(),
      ...formatTokenMetrics(s),
    }))
    .sort((a, b) => b.total_tokens - a.total_tokens)
    .slice(0, 25);

  const byPeriod = Object.entries(periodMap)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([period, c]) => {
      let periodUsd = null;
      let periodSavedUsd = null;
      if (includeUsd && catalog && catalog.override_status !== 'invalid') {
        let uSum = 0;
        let sSum = 0;
        let hasPriced = false;
        for (const [mName, mc] of Object.entries(c.models || {})) {
          const sc = computeStepCost(mName, mc.in, mc.cr, mc.out, catalog);
          if (sc.is_priced) {
            hasPriced = true;
            uSum += sc.total_cost;
            sSum += sc.cache_saved;
          }
        }
        if (hasPriced) {
          periodUsd = Math.round(uSum * 10000) / 10000;
          periodSavedUsd = Math.round(sSum * 10000) / 10000;
        }
      }
      return {
        period,
        ...formatTokenMetrics(c),
        ...(includeUsd ? { usd: periodUsd, cache_saved_usd: periodSavedUsd } : {}),
      };
    });

  const sumTot = sumIn + sumCr + sumOut;
  const sumDenom = sumIn + sumCr;
  const accountsAvailable = ['all', ...Array.from(accountsSet).sort()];
  if (hasUnassigned) accountsAvailable.push('unassigned');

  const updatedMs = index.updated_at_utc ? Date.parse(index.updated_at_utc) : NaN;
  const staleSeconds = Number.isFinite(updatedMs) ? Math.max(0, Math.round((nowUtc.getTime() - updatedMs) / 1000)) : null;

  const defaultHealth = {
    refresh_status: indexData ? 'ok' : 'cold_start',
    refresh_error_code: null,
    stale_seconds: staleSeconds,
    recovered_from_corrupt: Boolean(index.diagnostics?.recovery?.recovered_from_corrupt),
    corrupt_backup_name: index.diagnostics?.recovery?.corrupt_backup_name || null,
  };

  return {
    schema_version: INDEX_SCHEMA_VERSION,
    window: win,
    session_status: sessionStatus,
    resolved_range: {
      start_utc: startUtc ? startUtc.toISOString() : null,
      end_utc: nowUtc.toISOString(),
      ...(win === 'session' ? { session_last_ts_utc: sessionLastTsUtc } : {}),
    },
    filters: { account, source, project, session_id: resolvedSessionId },
    summary: {
      input_tokens: sumIn,
      cache_read_tokens: sumCr,
      output_tokens: sumOut,
      total_tokens: sumTot,
      request_count: sumReq,
      cache_hit_pct: sumDenom > 0 ? Math.round((sumCr / sumDenom) * 10000) / 100 : null,
    },
    previous_summary: prevStartUtc
      ? formatTokenMetrics({
          input_tokens: prevCounts.in,
          cache_read_tokens: prevCounts.cr,
          output_tokens: prevCounts.out,
          request_count: prevCounts.n,
        })
      : null,
    by_model: byModel,
    by_account: byAccount,
    by_project: byProject,
    by_session: bySession,
    by_period: byPeriod,
    by_weekday_hour: weekdayHour,
    accounts_available: accountsAvailable,
    pricing: {
      enabled: Boolean(includeUsd),
      label: catalog ? catalog.label : 'Est. API-Equivalent Value (offline)',
      bundled_updated_at: catalog ? catalog.updated_at : null,
      total_usd: usdSummary ? usdSummary.total_usd : null,
      total_cache_saved_usd: usdSummary ? usdSummary.total_cache_saved_usd : null,
      priced_tokens: usdSummary ? usdSummary.priced_tokens : 0,
      total_tokens: sumTot,
      usd_coverage_pct: usdSummary ? usdSummary.usd_coverage_pct : 0,
      is_partial: usdSummary ? usdSummary.is_partial : false,
      unpriced_models: usdSummary ? usdSummary.unpriced_models : [],
      override_status: catalog ? catalog.override_status : 'none',
      override_error: catalog ? catalog.override_error : null,
    },
    health: healthOverride ? { ...defaultHealth, ...healthOverride } : defaultHealth,
    diagnostics: index.diagnostics,
  };
}

export function pruneLegacyUnassigned(paths = defaultPaths(), { sinceUtc = new Date().toISOString() } = {}) {
  return withFileLock(paths.lockFile, { timeoutMs: 2000 }, () => {
    const loaded = loadIndexSafe(paths.indexFile);
    if (loaded.status !== 'ok') {
      return { status: loaded.status, pruned_buckets: 0, tracking_since_utc: sinceUtc };
    }
    const index = loaded.index;
    index.tracking_since_utc = sinceUtc;
    const rollupsRemoved = Object.keys(index.weekly_rollups || {}).length;
    index.weekly_rollups = {};

    let prunedBuckets = 0;
    for (const conv of Object.values(index.hot_conversations || {})) {
      const buckets = conv.buckets || {};
      for (const bk of Object.keys(buckets)) {
        if (bk.endsWith('|unassigned')) {
          delete buckets[bk];
          prunedBuckets += 1;
        }
      }
      if (Object.keys(buckets).length === 0) {
        conv.first_ts_utc = null;
        conv.last_ts_utc = null;
      }
    }

    recountAttributionStats(index);
    if (index.diagnostics?.attribution?.unassigned_reasons) {
      index.diagnostics.attribution.unassigned_reasons.no_hook_mapping = 0;
      index.diagnostics.attribution.unassigned_reasons.rpc_unavailable = 0;
      index.diagnostics.attribution.unassigned_reasons.stdin_missing_conversation_id = 0;
    }
    index.updated_at_utc = new Date().toISOString();
    atomicWriteJson(paths.indexFile, index, { compact: true });
    return { status: 'ok', pruned_buckets: prunedBuckets, rollups_removed: rollupsRemoved, tracking_since_utc: sinceUtc };
  });
}

export function resetIndex(paths = defaultPaths()) {
  const removed = [];
  for (const target of [paths.indexFile, paths.backupFile, paths.logFile]) {
    try {
      if (fs.existsSync(target)) {
        fs.unlinkSync(target);
        removed.push(path.basename(target));
      }
    } catch { /* ignore */ }
  }
  return { status: 'reset', removed };
}

export function runDoctor(paths = defaultPaths(), env = process.env) {
  const roots = discoverRoots(env);
  const loaded = loadIndexSafe(paths.indexFile);
  const pricing = loadPricing({ overridePath: paths.overrideFile });
  let indexMode = null;
  try {
    indexMode = (fs.lstatSync(paths.indexFile).mode & 0o777).toString(8);
  } catch { /* missing */ }

  const issues = [];
  if (loaded.status === 'corrupt') issues.push(`Index corrupt: ${loaded.error}`);
  if (loaded.status === 'unsupported_schema') issues.push('Index schema_version > 1');
  if (indexMode && indexMode !== '600') issues.push(`Index permissions ${indexMode} != 600`);
  if (pricing.override_status === 'invalid') issues.push(`Invalid pricing override: ${pricing.override_error}`);

  return {
    healthy: issues.length === 0,
    issues,
    node_version: process.version,
    kill_switch_active: isUsageDisabled(env),
    index_status: loaded.status,
    index_mode: indexMode,
    roots,
    pricing_override_status: pricing.override_status,
    pricing_override_error: pricing.override_error,
    diagnostics: loaded.index ? loaded.index.diagnostics : null,
  };
}
