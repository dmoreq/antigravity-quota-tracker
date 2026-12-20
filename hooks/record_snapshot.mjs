#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { defaultPaths, isUsageDisabled } from '../lib/constants.mjs';
import { extractSnapshot, findActiveLs, queryLsRpc, validateEmail } from '../lib/ls_client.mjs';
import { atomicWriteJson, logStructuredError } from '../lib/storage.mjs';
import { refreshIndex } from '../lib/token_indexer.mjs';

const MAX_STDIN_BYTES = 64 * 1024;

function readBoundedStdin() {
  try {
    if (process.stdin.isTTY) return {};
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(4096);
    while (total < MAX_STDIN_BYTES) {
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(0, buf, 0, Math.min(4096, MAX_STDIN_BYTES - total), null);
      } catch (err) {
        if (err && err.code === 'EAGAIN') continue;
        break;
      }
      if (bytesRead <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      total += bytesRead;
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readRecentActiveEmail(snapshotFile, maxAgeMs = 15 * 60 * 1000) {
  try {
    if (!fs.existsSync(snapshotFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
    const email = validateEmail(parsed?.active_email);
    const ts = parsed?.active_at_utc ? Date.parse(parsed.active_at_utc) : NaN;
    if (!email || !Number.isFinite(ts)) return null;
    if (Date.now() - ts > maxAgeMs) return null;
    return email;
  } catch {
    return null;
  }
}

function saveQuotaSnapshot(snapshotFile, snapshot) {
  if (!snapshot || !snapshot.email) return;
  let store = { accounts: {} };
  try {
    if (fs.existsSync(snapshotFile)) {
      const parsed = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        store = parsed;
      }
    }
  } catch {
    store = { accounts: {} };
  }
  if (!store.accounts || typeof store.accounts !== 'object') store.accounts = {};
  store.accounts[snapshot.email] = snapshot;
  atomicWriteJson(snapshotFile, store, { compact: false });
}

export async function runHook({ paths = defaultPaths(), env = process.env, stdinPayload = null } = {}) {
  const payload = stdinPayload || readBoundedStdin();
  const convId = payload.conversationId || payload.conversation_id || null;
  const rootConvId = payload.rootConversationId || payload.root_conversation_id || null;
  const transcriptPath = payload.transcriptPath || payload.transcript_path || null;
  const hookEvent = payload.hookEventName || payload.hook_event_name || payload.event || 'Stop';

  let activeEmail = null;
  let rpcUnavailable = false;

  // Phase A: Isolated Quota Snapshot Capture
  try {
    const ls = findActiveLs(env);
    if (ls) {
      const [statusData, summaryData] = await Promise.all([
        queryLsRpc(ls.address, ls.csrf, 'GetUserStatus', { timeoutMs: 2500 }),
        queryLsRpc(ls.address, ls.csrf, 'RetrieveUserQuotaSummary', { timeoutMs: 2500 }),
      ]);
      if (statusData || summaryData) {
        const snapshot = extractSnapshot(statusData, summaryData);
        if (snapshot) {
          activeEmail = snapshot.email;
          saveQuotaSnapshot(paths.snapshotFile, snapshot);
        }
      } else {
        rpcUnavailable = true;
      }
    } else {
      rpcUnavailable = true;
    }
  } catch (err) {
    rpcUnavailable = true;
    logStructuredError(paths.logFile, {
      component: 'hook',
      stage: 'quota_capture',
      error_code: 'QUOTA_HOOK_ERROR',
      exception_type: err && err.name ? err.name : 'Error',
    });
  }

  if (!activeEmail) {
    const cachedEmail = readRecentActiveEmail(paths.snapshotFile);
    if (cachedEmail) {
      activeEmail = cachedEmail;
      rpcUnavailable = false;
    }
  }

  // Phase B: Isolated Single-File Token Delta Indexing (<= 1.5s budget)
  if (!isUsageDisabled(env) && (transcriptPath || convId)) {
    try {
      const reason = !convId && !transcriptPath
        ? 'stdin_missing_conversation_id'
        : (!activeEmail && rpcUnavailable ? 'rpc_unavailable' : 'no_hook_mapping');
      const rawWs = payload.cwd || payload.workspace || (Array.isArray(payload.workspace_roots) ? payload.workspace_roots[0] : null);
      const targetProject = typeof rawWs === 'string' && rawWs.trim() ? path.basename(rawWs.trim()) : null;
      refreshIndex({
        paths,
        env,
        targetTranscript: typeof transcriptPath === 'string' ? transcriptPath : null,
        targetConvId: typeof convId === 'string' ? convId : null,
        rootConvId: typeof rootConvId === 'string' ? rootConvId : null,
        activeEmail,
        targetProject,
        hookEvent: String(hookEvent),
        attributionReason: reason,
        timeBudgetMs: 1500,
        lockTimeoutMs: 250,
      });
    } catch (err) {
      logStructuredError(paths.logFile, {
        component: 'hook',
        stage: 'token_delta',
        error_code: 'TOKEN_HOOK_ERROR',
        exception_type: err && err.name ? err.name : 'Error',
      });
    }
  }
}

const isDirectRun = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname);
if (isDirectRun) {
  runHook()
    .catch(() => {})
    .finally(() => {
      process.stdout.write('{}\n');
      process.exit(0);
    });
}
