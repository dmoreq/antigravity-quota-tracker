import fs from 'node:fs';
import path from 'node:path';
import { parseIsoOrEpoch, stripTerminalControls } from './storage.mjs';

export const VALID_CONV_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const MAX_LINE_BYTES = 8 * 1024 * 1024;
const CHUNK_SIZE = 64 * 1024;

function isSubPath(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Validate transcriptPath via canonical realpath containment inside allowed <root>/brain/<id>/.system_generated/logs/transcript.jsonl.
 */
export function validateTranscriptPath(filePath, allowedRoots) {
  if (typeof filePath !== 'string' || !filePath) return null;
  let realFile;
  try {
    realFile = fs.realpathSync(filePath);
  } catch {
    return null;
  }
  if (path.basename(realFile) !== 'transcript.jsonl') return null;

  for (const rootInfo of allowedRoots) {
    const rootPath = typeof rootInfo === 'string' ? rootInfo : rootInfo.brainRoot;
    if (!rootPath) continue;
    let realBrain;
    try {
      realBrain = fs.realpathSync(rootPath);
    } catch {
      continue;
    }
    if (!isSubPath(realFile, realBrain)) continue;
    const rel = path.relative(realBrain, realFile);
    const parts = rel.split(path.sep);
    if (
      parts.length === 4 &&
      VALID_CONV_ID_RE.test(parts[0]) &&
      parts[1] === '.system_generated' &&
      parts[2] === 'logs' &&
      parts[3] === 'transcript.jsonl'
    ) {
      return {
        realPath: realFile,
        convId: parts[0],
        source: typeof rootInfo === 'string' ? 'desktop' : rootInfo.source,
      };
    }
  }
  return null;
}

function isNonNegInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

export function sanitizeKeyPart(value, fallback = 'unknown') {
  const clean = stripTerminalControls(String(value ?? '')).trim().replace(/\|/g, '_');
  return clean || fallback;
}

function toUtcHourKey(date) {
  return date.toISOString().slice(0, 13); // YYYY-MM-DDTHH
}

function parseUsageLine(rawLine, counters, seenTuples) {
  counters.lines_parsed += 1;
  let obj;
  try {
    obj = JSON.parse(rawLine);
  } catch {
    counters.lines_skipped_malformed += 1;
    return null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    counters.lines_skipped_malformed += 1;
    return null;
  }

  const hasIn = obj.input_tokens !== undefined && obj.input_tokens !== null;
  const hasOut = obj.output_tokens !== undefined && obj.output_tokens !== null;
  const recType = String(obj.type || '');
  if (!hasIn && !hasOut) {
    if (recType === 'PLANNER_RESPONSE' || recType === 'CHECKPOINT') {
      counters.lines_missing_usage_fields += 1;
    }
    return null;
  }

  const inTok = hasIn ? obj.input_tokens : 0;
  const outTok = hasOut ? obj.output_tokens : 0;
  const crTok = obj.cache_read_tokens !== undefined && obj.cache_read_tokens !== null ? obj.cache_read_tokens : 0;

  if (!isNonNegInt(inTok) || !isNonNegInt(outTok) || !isNonNegInt(crTok)) {
    counters.lines_skipped_malformed += 1;
    return null;
  }

  const dt = parseIsoOrEpoch(obj.created_at);
  if (!dt) {
    counters.invalid_timestamp_records += 1;
    return null;
  }

  const stepIdx = Number.isInteger(obj.step_index) ? obj.step_index : null;
  const createdIso = dt.toISOString();
  const dedupKey = `${stepIdx}|${createdIso}|${inTok}|${crTok}|${outTok}`;
  if (seenTuples.has(dedupKey)) return null;
  seenTuples.add(dedupKey);

  counters.lines_with_usage += 1;
  return {
    utc_hour: toUtcHourKey(dt),
    created_at_utc: createdIso,
    model: sanitizeKeyPart(obj.model, 'unknown'),
    input_tokens: inTok,
    cache_read_tokens: crTok,
    output_tokens: outTok,
  };
}

/**
 * Incrementally stream transcript.jsonl from startOffset with O_NOFOLLOW, partial-EOF deferral, and truncation reset.
 */
export function parseTranscriptIncremental(filePath, { startOffset = 0, savedIno = null, timeBudgetMs = null } = {}) {
  const nofollow = fs.constants.O_NOFOLLOW || 0;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | nofollow);
  const startTime = Date.now();

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('Transcript is not a regular file');

    const currentIno = Number(st.ino);
    const size = st.size;
    const mtimeMs = Math.trunc(st.mtimeMs);

    let offset = startOffset;
    let wasReset = false;
    if (size < startOffset || (savedIno !== null && currentIno !== savedIno)) {
      offset = 0;
      wasReset = true;
    }

    const events = [];
    const counters = {
      lines_parsed: 0,
      lines_with_usage: 0,
      lines_missing_usage_fields: 0,
      lines_skipped_malformed: 0,
      lines_deferred_partial_eof: 0,
      invalid_timestamp_records: 0,
    };
    const seenTuples = new Set();

    if (offset >= size) {
      return {
        events,
        newCursor: { ino: currentIno, mtime_ms: mtimeMs, size, offset },
        wasReset,
        budgetExceeded: false,
        counters,
      };
    }

    let readPos = offset;
    let committedOffset = offset;
    let carry = Buffer.alloc(0);
    let skippingOversized = false;
    let budgetExceeded = false;
    const buf = Buffer.allocUnsafe(CHUNK_SIZE);

    while (readPos < size) {
      if (timeBudgetMs !== null && Date.now() - startTime >= timeBudgetMs) {
        budgetExceeded = true;
        break;
      }
      const bytesRead = fs.readSync(fd, buf, 0, Math.min(CHUNK_SIZE, size - readPos), readPos);
      if (bytesRead <= 0) break;
      readPos += bytesRead;

      let sliceStart = 0;
      const chunk = buf.subarray(0, bytesRead);

      while (sliceStart < chunk.length) {
        const nlIdx = chunk.indexOf(0x0a, sliceStart);
        if (nlIdx === -1) {
          const tail = chunk.subarray(sliceStart);
          if (!skippingOversized) {
            if (carry.length + tail.length > MAX_LINE_BYTES) {
              skippingOversized = true;
              carry = Buffer.alloc(0);
              counters.lines_skipped_malformed += 1;
            } else {
              carry = carry.length ? Buffer.concat([carry, tail]) : Buffer.from(tail);
            }
          }
          break;
        }

        const segment = chunk.subarray(sliceStart, nlIdx);
        const lineByteLen = carry.length + segment.length + 1;
        sliceStart = nlIdx + 1;
        const nextCommittedOffset = (readPos - bytesRead) + sliceStart;

        if (skippingOversized) {
          skippingOversized = false;
          carry = Buffer.alloc(0);
          committedOffset = nextCommittedOffset;
          continue;
        }

        if (lineByteLen > MAX_LINE_BYTES) {
          carry = Buffer.alloc(0);
          counters.lines_skipped_malformed += 1;
          committedOffset = nextCommittedOffset;
          continue;
        }

        const fullBuf = carry.length ? Buffer.concat([carry, segment]) : segment;
        carry = Buffer.alloc(0);

        if (fullBuf.includes('"input_tokens"') || fullBuf.includes('"output_tokens"') || fullBuf.includes('"PLANNER_RESPONSE"') || fullBuf.includes('"CHECKPOINT"')) {
          const ev = parseUsageLine(fullBuf.toString('utf8'), counters, seenTuples);
          if (ev) events.push(ev);
        } else if (fullBuf.length > 0) {
          counters.lines_parsed += 1;
        }
        committedOffset = nextCommittedOffset;
      }
    }

    if (carry.length > 0 && !budgetExceeded) {
      // Unterminated trailing line at EOF — defer until next pass without advancing offset
      counters.lines_deferred_partial_eof += 1;
    }

    return {
      events,
      newCursor: { ino: currentIno, mtime_ms: mtimeMs, size, offset: committedOffset },
      wasReset,
      budgetExceeded,
      counters,
    };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}
