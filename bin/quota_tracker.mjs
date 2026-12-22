#!/usr/bin/env node
import fs from 'node:fs';
import { defaultPaths, isUsageDisabled } from '../lib/constants.mjs';
import { extractSnapshot, findActiveLs, queryLsRpc } from '../lib/ls_client.mjs';
import { loadPricing } from '../lib/pricing.mjs';
import { analyzeTranscriptFile, resolveSessionTranscript } from '../lib/session_analyzer.mjs';
import { atomicWriteJson, parseIsoOrEpoch, stripTerminalControls } from '../lib/storage.mjs';
import { pruneLegacyUnassigned, queryUsage, refreshIndex, resetIndex, runDoctor } from '../lib/token_indexer.mjs';

const VALID_WINDOWS = new Set(['today', '7d', '30d', 'all', 'all-time', 'session']);
const VALID_SOURCES = new Set(['all', 'desktop', 'ide', 'cli']);

export function parseArgs(argv) {
  const opts = {
    help: false,
    full: false,
    watch: null,
    json: false,
    setEmail: null,
    gemini: 100.0,
    claude: 100.0,
    removeEmail: null,
    usage: false,
    window: '7d',
    account: 'all',
    source: 'all',
    session: null,
    usd: false,
    rebuild: false,
    reset: false,
    clearLegacy: false,
    doctor: false,
    _usageFlagsSeen: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const nextVal = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };

    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--full' || arg === '-f') opts.full = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--watch') {
      const peek = argv[i + 1];
      if (peek && /^\d+$/.test(peek)) {
        opts.watch = Number(argv[++i]);
      } else {
        opts.watch = 15;
      }
    } else if (arg === '--set') opts.setEmail = nextVal();
    else if (arg === '--gemini') {
      const v = Number(nextVal());
      if (!Number.isFinite(v)) throw new Error('Invalid numeric value for --gemini');
      opts.gemini = v;
    } else if (arg === '--claude') {
      const v = Number(nextVal());
      if (!Number.isFinite(v)) throw new Error('Invalid numeric value for --claude');
      opts.claude = v;
    } else if (arg === '--remove') opts.removeEmail = nextVal();
    else if (arg === '--usage') opts.usage = true;
    else if (arg === '--window') {
      opts.window = nextVal();
      opts._usageFlagsSeen.push('--window');
    } else if (arg === '--account') {
      opts.account = nextVal();
      opts._usageFlagsSeen.push('--account');
    } else if (arg === '--source') {
      opts.source = nextVal();
      opts._usageFlagsSeen.push('--source');
    } else if (arg === '--session') {
      opts.session = nextVal();
      opts._usageFlagsSeen.push('--session');
    } else if (arg === '--usd') {
      opts.usd = true;
      opts._usageFlagsSeen.push('--usd');
    } else if (arg === '--rebuild') {
      opts.rebuild = true;
      opts._usageFlagsSeen.push('--rebuild');
    } else if (arg === '--reset') {
      opts.reset = true;
      opts._usageFlagsSeen.push('--reset');
    } else if (arg === '--clear-legacy') {
      opts.clearLegacy = true;
      opts._usageFlagsSeen.push('--clear-legacy');
    } else if (arg === '--doctor') {
      opts.doctor = true;
      opts._usageFlagsSeen.push('--doctor');
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.usage && opts._usageFlagsSeen.length > 0) {
    throw new Error(`Usage flags (${opts._usageFlagsSeen.join(', ')}) require --usage`);
  }
  if (opts.usage && (opts.setEmail || opts.removeEmail || opts.full || opts.watch !== null)) {
    throw new Error('--usage cannot be combined with --set, --remove, --full, or --watch');
  }
  if (!VALID_WINDOWS.has(opts.window)) {
    throw new Error(`Invalid --window "${opts.window}". Valid: ${Array.from(VALID_WINDOWS).join(', ')}`);
  }
  if (!VALID_SOURCES.has(opts.source)) {
    throw new Error(`Invalid --source "${opts.source}". Valid: ${Array.from(VALID_SOURCES).join(', ')}`);
  }
  return opts;
}

export function printHelp(out = process.stdout) {
  out.write(`Antigravity Multi-Account Quota & Token Usage Tracker (Node.js)

Quota Options:
  --full, -f              Show Gemini & Claude 5h + Weekly pools
  --watch [SEC]           Auto-refresh every SEC seconds (default: 15)
  --json                  Output raw JSON
  --set EMAIL             Add or update an account in quota cache
  --gemini PCT            Gemini % (0-100) for --set
  --claude PCT            Claude % (0-100) for --set
  --remove EMAIL          Remove an account from quota cache

Usage Options (require --usage):
  --usage                 Show local token usage statistics
  --window WIN            today | 7d | 30d | all | session (default: 7d)
  --account EMAIL         all | unassigned | <email> (default: all)
  --source SRC            all | desktop | ide | cli (default: all)
  --session ID            Conversation ID for --window session
  --usd                   Include offline Est. API-Equivalent USD (off by default)
  --rebuild               Re-index all transcripts from offset 0
  --reset                 Remove token index, backup, and log files
  --doctor                Print diagnostics & health checks
  --help, -h              Show this help message
`);
}

export function loadSnapshots(snapshotFile = defaultPaths().snapshotFile) {
  try {
    if (!fs.existsSync(snapshotFile)) return { accounts: {} };
    const parsed = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : { accounts: {} };
  } catch {
    return { accounts: {} };
  }
}

export function saveSnapshots(data, snapshotFile = defaultPaths().snapshotFile) {
  atomicWriteJson(snapshotFile, data, { compact: false });
}

export async function fetchLiveSnapshot(env = process.env) {
  const conn = findActiveLs(env);
  if (!conn) return null;
  const [statusData, summaryData] = await Promise.all([
    queryLsRpc(conn.address, conn.csrf, 'GetUserStatus', { timeoutMs: 2500 }),
    queryLsRpc(conn.address, conn.csrf, 'RetrieveUserQuotaSummary', { timeoutMs: 2500 }),
  ]);
  if (!statusData && !summaryData) return null;
  return extractSnapshot(statusData, summaryData);
}

export function formatPoolCell(pool, nowUtc = new Date()) {
  if (!pool) return ['⚪ Không có', -1.0];
  const rawFrac = Number(pool.remaining_fraction ?? 1.0);
  const resetDt = parseIsoOrEpoch(pool.reset_time);

  if (resetDt && nowUtc >= resetDt) {
    return ['🟢 100% (Đã hồi đầy)', 1.0];
  }

  const pct = Math.round(rawFrac * 100);
  const icon = pct > 50 ? '🟢' : pct >= 15 ? '🟡' : '🔴';

  if (resetDt && nowUtc < resetDt) {
    const diffSec = Math.max(0, Math.floor((resetDt.getTime() - nowUtc.getTime()) / 1000));
    const hours = Math.floor(diffSec / 3600);
    const mins = Math.floor((diffSec % 3600) / 60);
    const pad = (n) => String(n).padStart(2, '0');
    const localT = `${pad(resetDt.getHours())}:${pad(resetDt.getMinutes())}`;
    return [`${icon} ${String(pct).padStart(3)}% (hồi sau ${hours}h${pad(mins)}m @ ${localT})`, rawFrac];
  }
  return [`${icon} ${String(pct).padStart(3)}%`, rawFrac];
}

export function renderQuotaDashboard(store, activeEmail, { full = false, nowUtc = new Date(), write = (s) => process.stdout.write(s + '\n') } = {}) {
  const pad = (n) => String(n).padStart(2, '0');
  const nowStr = `${nowUtc.getFullYear()}-${pad(nowUtc.getMonth() + 1)}-${pad(nowUtc.getDate())} ${pad(nowUtc.getHours())}:${pad(nowUtc.getMinutes())}:${pad(nowUtc.getSeconds())}`;
  const accounts = store.accounts || {};
  const width = full ? 119 : 112;

  write('='.repeat(width));
  write(` 📊 BẢNG THEO DÕI QUOTA ANTIGRAVITY PRO (100% LOCAL CACHE) | ${nowStr}`);
  write('='.repeat(width));

  if (activeEmail) {
    write(` ✅ Đang kết nối Official App (127.0.0.1) — Account Active: ${stripTerminalControls(activeEmail)}`);
  } else {
    write(' ℹ️  Official App không mở hoặc đang idle. Đang đọc từ cache snapshot cục bộ.');
  }
  write('-'.repeat(width));

  const entries = Object.entries(accounts);
  if (entries.length === 0) {
    write(' (Chưa có dữ liệu snapshot nào trong cache ~/.antigravity_quota_snapshots.json)');
    write('='.repeat(width));
    return;
  }

  if (!full) {
    write(` ${'Tài khoản (Email)'.padEnd(28)} | ${'Trạng thái'.padEnd(14)} | ${'Gemini 5h'.padEnd(28)} | ${'Claude / GPT 5h'.padEnd(28)}`);
  } else {
    write(` ${'Tài khoản (Email)'.padEnd(24)} | ${'Gemini 5h'.padEnd(22)} | ${'Claude 5h'.padEnd(22)} | ${'Gemini Wk'.padEnd(20)} | ${'Claude Wk'.padEnd(20)}`);
  }
  write('-'.repeat(width));

  const switchRecommendations = [];
  for (const [rawEmail, info] of entries) {
    const email = stripTerminalControls(rawEmail);
    const isActive = rawEmail === activeEmail;
    const pools = info.pools || {};
    const [gemStr, gemFrac] = formatPoolCell(pools.gemini_5h || pools.gemini_pro, nowUtc);
    const [claudeStr, claudeFrac] = formatPoolCell(pools.claude_5h || pools.claude_gpt, nowUtc);

    if (!full) {
      let status;
      if (isActive) status = '🔵 ACTIVE';
      else {
        const avail = [gemFrac, claudeFrac].filter((f) => f >= 0);
        const minFrac = avail.length ? Math.min(...avail) : 1.0;
        if (minFrac >= 0.5) {
          status = '🟢 SẴN SÀNG';
          switchRecommendations.push(email);
        } else if (minFrac > 0.05) {
          status = '🟡 CÒN ÍT';
        } else {
          status = '⏳ ĐANG HỒI';
        }
      }
      const shortEmail = email.length <= 28 ? email : email.slice(0, 25) + '...';
      write(` ${shortEmail.padEnd(28)} | ${status.padEnd(14)} | ${gemStr.padEnd(28)} | ${claudeStr.padEnd(28)}`);
    } else {
      const tag = isActive ? '🔵 ' : '   ';
      const label = tag + email;
      const shortEmail = label.length <= 24 ? label : label.slice(0, 21) + '...';
      const [gemWkStr] = formatPoolCell(pools.gemini_weekly, nowUtc);
      const [claudeWkStr] = formatPoolCell(pools.claude_weekly, nowUtc);
      write(` ${shortEmail.padEnd(24)} | ${gemStr.padEnd(22)} | ${claudeStr.padEnd(22)} | ${gemWkStr.padEnd(20)} | ${claudeWkStr.padEnd(20)}`);
    }
  }

  write('-'.repeat(width));
  if (switchRecommendations.length > 0) {
    write(` 💡 Gợi ý Switch tiếp theo: ${switchRecommendations.join(', ')}`);
  }
  write(' 🔒 An toàn 100%: Chỉ giao tiếp với 127.0.0.1 của Antigravity; không lưu token hay mật khẩu.');
  write('='.repeat(width));
}

export function formatCompactTokens(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(2)}B`;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

export function renderUsageDashboard(data, { write = (s) => process.stdout.write(s + '\n') } = {}) {
  const width = 96;
  const s = data.summary;
  const cacheStr = s.cache_hit_pct !== null ? `${s.cache_hit_pct.toFixed(1)}%` : '—';

  write('='.repeat(width));
  write(` ANTIGRAVITY TOKEN USAGE | Window: ${data.window} | Account: ${stripTerminalControls(data.filters.account)} | Source: ${data.filters.source}`);
  write('='.repeat(width));
  write(
    ` Total: ${formatCompactTokens(s.total_tokens)} | Input: ${formatCompactTokens(s.input_tokens)} | ` +
    `Cache Read: ${formatCompactTokens(s.cache_read_tokens)} | Output: ${formatCompactTokens(s.output_tokens)} | ` +
    `Hit: ${cacheStr} | Reqs: ${s.request_count}`
  );

  if (data.pricing.enabled) {
    if (data.pricing.override_status === 'invalid') {
      write(` USD: Disabled (invalid override ~/.antigravity_pricing_override.json: ${data.pricing.override_error})`);
    } else if (data.pricing.total_usd !== null) {
      const partialNote = data.pricing.is_partial ? `+ (partial: ${data.pricing.usd_coverage_pct}% tokens priced)` : '';
      write(` ${data.pricing.label}: $${data.pricing.total_usd.toFixed(4)}${partialNote}`);
    } else {
      write(` ${data.pricing.label}: — (0% priced)`);
    }
  }
  write('-'.repeat(width));

  if (data.by_model.length === 0) {
    write(' No token usage matched the selected filters. Try widening --window (e.g. 30d or all).');
    write('='.repeat(width));
    return;
  }

  const usdCol = data.pricing.enabled ? ' | Est. USD' : '';
  write(` ${'Model'.padEnd(32)} | ${'Total'.padStart(9)} | ${'Input'.padStart(8)} | ${'Cache'.padStart(9)} | ${'Out'.padStart(8)} | ${'Hit%'.padStart(6)}${usdCol}`);
  write('-'.repeat(width));

  for (const m of data.by_model) {
    const name = stripTerminalControls(m.model);
    const shortName = name.length <= 32 ? name : name.slice(0, 29) + '...';
    const hit = m.cache_hit_pct !== null ? `${m.cache_hit_pct.toFixed(1)}%` : '—';
    const usdStr = data.pricing.enabled ? ` | ${(m.usd !== null ? `$${m.usd.toFixed(3)}` : '—').padStart(8)}` : '';
    write(
      ` ${shortName.padEnd(32)} | ${formatCompactTokens(m.total_tokens).padStart(9)} | ` +
      `${formatCompactTokens(m.input_tokens).padStart(8)} | ${formatCompactTokens(m.cache_read_tokens).padStart(9)} | ` +
      `${formatCompactTokens(m.output_tokens).padStart(8)} | ${hit.padStart(6)}${usdStr}`
    );
  }
  write('-'.repeat(width));
  if (data.accounts_available.includes('unassigned')) {
    write(' Note: "unassigned" holds pre-hook / legacy transcripts without account attribution.');
  }
  if (data.pricing.enabled && data.pricing.unpriced_models.length > 0) {
    write(` Unpriced models (use ~/.antigravity_pricing_override.json): ${data.pricing.unpriced_models.join(', ')}`);
  }
  write('='.repeat(width));
}

export async function runCli(argv = process.argv.slice(2), { paths = defaultPaths(), env = process.env } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    return 2;
  }

  if (opts.help) {
    printHelp();
    return 0;
  }

  if (opts.usage) {
    if (opts.reset) {
      const res = resetIndex(paths);
      if (opts.json) process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      else process.stdout.write(`Reset complete. Removed: ${res.removed.join(', ') || 'none'}\n`);
      return 0;
    }

    if (opts.clearLegacy) {
      const res = pruneLegacyUnassigned(paths);
      if (opts.json) process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      else process.stdout.write(`Pruned ${res.pruned_buckets} legacy buckets (tracking since ${res.tracking_since_utc})\n`);
      return 0;
    }

    if (opts.doctor) {
      const doc = runDoctor(paths, env);
      process.stdout.write(JSON.stringify(doc, null, 2) + '\n');
      return doc.healthy ? 0 : 1;
    }

    if (isUsageDisabled(env)) {
      const disabledPayload = { status: 'disabled', message: 'Token usage tracking is disabled via kill-switch.' };
      if (opts.json) process.stdout.write(JSON.stringify(disabledPayload, null, 2) + '\n');
      else process.stdout.write('Token usage tracking is disabled (ANTIGRAVITY_USAGE_DISABLED=1 or ~/.antigravity_usage_disabled).\n');
      return 0;
    }

    const pricingCatalog = opts.usd ? loadPricing({ overridePath: paths.overrideFile }) : null;
    if (opts.usd && pricingCatalog.override_status === 'invalid') {
      process.stderr.write(`Error in ~/.antigravity_pricing_override.json: ${pricingCatalog.override_error}\n`);
      if (!opts.json) return 1;
    }

    if (process.stderr.isTTY && !fs.existsSync(paths.indexFile)) {
      process.stderr.write('Indexing local transcripts (first scan)...\n');
    }

    const refreshed = refreshIndex({ paths, env, forceRebuild: opts.rebuild });
    if (refreshed.status === 'error') {
      process.stderr.write(`Error refreshing token index: ${refreshed.error_code}\n`);
      return 1;
    }

    const data = queryUsage(refreshed.index, {
      window: opts.window,
      account: opts.account,
      source: opts.source,
      sessionId: opts.session,
      includeUsd: opts.usd,
      pricingCatalog,
      healthOverride: refreshed.status === 'unsupported_schema'
        ? { refresh_status: 'unsupported_schema', refresh_error_code: 'SCHEMA_UNSUPPORTED' }
        : null,
    });

    if (opts.account !== 'all' && !data.accounts_available.includes(opts.account)) {
      process.stderr.write(`Account "${opts.account}" not found. Available: ${data.accounts_available.join(', ')}\n`);
    }

    if (opts.window === 'session' && data.filters?.session_id) {
      const resolved = resolveSessionTranscript(data.filters.session_id, env);
      if (resolved) {
        const rep = analyzeTranscriptFile(resolved.realPath, data.filters.session_id, {
          catalog: pricingCatalog || loadPricing({ overridePath: paths.overrideFile }),
        });
        data.session_analytics = {
          title: rep.title,
          optimum: rep.optimum,
          cost_trend: rep.cost_trend,
          peak_context: rep.totals.peak_context,
          cache_saved_usd: Math.round(rep.totals.cache_saved * 10000) / 10000,
          user_turn_count: rep.user_turn_count,
          model_step_count: rep.model_step_count,
          tool_call_count: rep.tool_call_count,
          top_tools: rep.tools.slice(0, 5),
        };
      }
    }

    if (opts.json) {
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    } else {
      renderUsageDashboard(data);
      if (data.session_analytics) {
        const sa = data.session_analytics;
        process.stdout.write(
          ` Session Health : ${sa.optimum.score}/100 (${sa.optimum.label}) · Context ${fmtTokens(sa.optimum.current_context)}/${fmtTokens(200_000)} (${sa.optimum.ctx_pct}%)\n`
        );
        process.stdout.write(
          ` Session Stats  : ${sa.user_turn_count} turns · ${sa.model_step_count} steps · ${sa.tool_call_count} tools · Cache saved $${sa.cache_saved_usd.toFixed(4)}\n\n`
        );
      }
    }
    return 0;
  }

  // Standard Quota CLI
  const store = loadSnapshots(paths.snapshotFile);
  if (!store.accounts) store.accounts = {};

  if (opts.removeEmail) {
    if (Object.hasOwn(store.accounts, opts.removeEmail)) {
      delete store.accounts[opts.removeEmail];
      saveSnapshots(store, paths.snapshotFile);
      process.stdout.write(`✅ Đã xóa ${opts.removeEmail} khỏi cache.\n`);
    } else {
      process.stdout.write(`ℹ️ Không tìm thấy ${opts.removeEmail}.\n`);
    }
    return 0;
  }

  if (opts.setEmail) {
    store.accounts[opts.setEmail] = {
      email: opts.setEmail,
      plan: 'Pro',
      last_seen_utc: new Date().toISOString(),
      pools: {
        gemini_5h: { remaining_fraction: Math.max(0, Math.min(1, opts.gemini / 100)), window: '5h' },
        claude_5h: { remaining_fraction: Math.max(0, Math.min(1, opts.claude / 100)), window: '5h' },
      },
    };
    saveSnapshots(store, paths.snapshotFile);
    process.stdout.write(`✅ Đã lưu: ${opts.setEmail}\n`);
    return 0;
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify(store, null, 2) + '\n');
    return 0;
  }

  const liveSnap = await fetchLiveSnapshot(env);
  let activeEmail = null;
  if (liveSnap) {
    activeEmail = liveSnap.email;
    store.accounts[activeEmail] = liveSnap;
    saveSnapshots(store, paths.snapshotFile);
  }

  if (opts.watch !== null) {
    const intervalSec = Math.max(3, opts.watch);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let running = true;
    process.on('SIGINT', () => { running = false; });
    while (running) {
      process.stdout.write('\x1b[2J\x1b[H');
      const curStore = loadSnapshots(paths.snapshotFile);
      const curLive = await fetchLiveSnapshot(env);
      let curActive = null;
      if (curLive) {
        curActive = curLive.email;
        if (!curStore.accounts) curStore.accounts = {};
        curStore.accounts[curActive] = curLive;
        saveSnapshots(curStore, paths.snapshotFile);
      }
      renderQuotaDashboard(curStore, curActive, { full: opts.full });
      process.stdout.write(` ⏱️ Đang tự động cập nhật mỗi ${intervalSec}s (Ctrl+C để thoát)...\n`);
      await sleep(intervalSec * 1000);
    }
    return 0;
  }

  renderQuotaDashboard(store, activeEmail, { full: opts.full });
  return 0;
}

const isDirectRun = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname);
if (isDirectRun) {
  runCli().then((code) => process.exit(code));
}
