/* eslint-disable */
'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const { pathToFileURL } = require('node:url');

const STATIC_DIR = __dirname;
const SNAPSHOT_FILE = path.join(os.homedir(), '.antigravity_quota_snapshots.json');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const ALLOWED_STATIC = new Set([
  'index.html',
  'styles.css',
  'app.js',
  'theme-init.js',
  'usage-view.js',
  'session-view.js',
  'icon.svg',
]);

const VALID_WINDOWS = new Set(['today', '7d', '30d', 'all', 'all-time', 'session']);
const VALID_SOURCES = new Set(['all', 'desktop', 'ide', 'cli']);
const VALID_SESSION_RE = /^[A-Za-z0-9_-]{1,128}$/;

function resolveLibDir() {
  const candidates = [
    path.join(STATIC_DIR, 'lib'),
    path.resolve(STATIC_DIR, '..', '..', 'lib'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'token_indexer.mjs'))) return c;
  }
  return null;
}

function validateLoopbackAddress(address) {
  if (typeof address !== 'string') return null;
  const trimmed = address.trim().replace(/^https?:\/\//i, '');
  let host = '';
  let portStr = '';
  if (trimmed.startsWith('[')) {
    const idx = trimmed.indexOf(']:');
    if (idx < 0) return null;
    host = trimmed.slice(0, idx + 1).toLowerCase();
    portStr = trimmed.slice(idx + 2);
  } else {
    const parts = trimmed.split(':');
    if (parts.length !== 2) return null;
    host = parts[0].toLowerCase();
    portStr = parts[1];
  }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return null;
  if (!/^\d+$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: host === '[::1]' ? '::1' : host, port };
}

function createServer(options = {}) {
  const lsAddress = options.lsAddress ?? (process.env.ANTIGRAVITY_LS_ADDRESS || '');
  const csrfToken = options.csrfToken ?? (process.env.ANTIGRAVITY_CSRF_TOKEN || '');
  const snapshotFile = options.snapshotFile || SNAPSHOT_FILE;
  const sidecarToken = options.sidecarToken || crypto.randomBytes(32).toString('hex');
  const libDir = options.libDir || resolveLibDir();
  const logger = options.logger || ((msg) => console.log(msg));

  let boundPort = 0;
  let libPromise = null;
  let refreshInFlight = null;
  let lastRefreshAt = 0;
  let lastRefreshError = null;
  let queryCache = { key: '', payload: null };
  let sessionCache = null;

  async function getLib() {
    if (!libDir) throw new Error('LIB_DIR_NOT_FOUND');
    if (!libPromise) {
      libPromise = Promise.all([
        import(pathToFileURL(path.join(libDir, 'constants.mjs')).href),
        import(pathToFileURL(path.join(libDir, 'token_indexer.mjs')).href),
        import(pathToFileURL(path.join(libDir, 'pricing.mjs')).href),
        import(pathToFileURL(path.join(libDir, 'session_analyzer.mjs')).href),
      ]).then(([constants, indexer, pricing, sessionAnalyzer]) => ({ constants, indexer, pricing, sessionAnalyzer }));
    }
    return libPromise;
  }

  function rpcPost(method, cb) {
    let settled = false;
    const done = (val) => {
      if (!settled) {
        settled = true;
        cb(null, val);
      }
    };
    const parsed = validateLoopbackAddress(lsAddress);
    if (!parsed) return done(null);
    const transport = (parsed.port === 443 || /^https:\/\//i.test(lsAddress)) ? https : http;
    const req = transport.request(
      {
        hostname: parsed.host,
        port: parsed.port,
        path: `/exa.language_server_pb.LanguageServerService/${method}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': csrfToken,
          'Content-Length': 2,
        },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          req.destroy();
          return done(null);
        }
        let total = 0;
        const chunks = [];
        res.on('data', (d) => {
          total += d.length;
          if (total > 2 * 1024 * 1024) {
            req.destroy();
            return done(null);
          }
          chunks.push(d);
        });
        res.on('end', () => {
          if (settled) return;
          try { done(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { done(null); }
        });
      }
    );
    req.on('error', () => done(null));
    req.setTimeout(3000, () => { req.destroy(); done(null); });
    req.write('{}');
    req.end();
  }

  function loadSnapshot() {
    try { return JSON.parse(fs.readFileSync(snapshotFile, 'utf8')); }
    catch { return { accounts: {} }; }
  }

  function saveSnapshot(data) {
    const nofollow = fs.constants.O_NOFOLLOW || 0;
    const tmp = `${snapshotFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | nofollow, 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, snapshotFile);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  function getAntigravityTheme() {
    const candidates = [
      path.join(os.homedir(), 'Library/Application Support/Antigravity/app_storage.json'),
      path.join(os.homedir(), '.config/Antigravity/app_storage.json'),
      path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData/Roaming'), 'Antigravity/app_storage.json'),
    ];
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) {
          const data = JSON.parse(fs.readFileSync(p, 'utf8'));
          return {
            preset_dark: data['theme-preset-dark'] || 'One Dark Pro',
            preset_light: data['theme-preset-light'] || 'Default Light',
          };
        }
      } catch { /* ignore */ }
    }
    return { preset_dark: 'One Dark Pro', preset_light: 'Default Light' };
  }

  function computePoolStatus(pct, resetIso) {
    if (resetIso && new Date(resetIso) <= new Date()) return 'replenished';
    if (pct > 40) return 'ok';
    if (pct > 15) return 'warning';
    return 'critical';
  }

  function countdown(resetIso) {
    if (!resetIso) return null;
    const diff = Math.max(0, new Date(resetIso) - Date.now());
    if (diff === 0) return '✓ Ready';
    const totalMin = Math.floor(diff / 60_000);
    const d = Math.floor(totalMin / 1440);
    const h = Math.floor((totalMin % 1440) / 60);
    const m = totalMin % 60;
    if (d > 0) return `${d}d ${h}h ${String(m).padStart(2, '0')}m`;
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
    return `${m}m`;
  }

  function formatLocalTime(isoStr) {
    if (!isoStr) return null;
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime()) || d <= new Date()) return null;
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function extractLivePools(statusData, summaryData) {
    const userStatus = (statusData || {}).userStatus || statusData || {};
    const email = userStatus.email || userStatus.name;
    if (!email) return null;

    const plan = userStatus.userTier?.name || 'Pro';
    const pools = {};
    const groups = summaryData?.response?.groups || summaryData?.groups || [];
    for (const grp of groups) {
      const grpName = String(grp.displayName || '').toLowerCase();
      for (const bkt of grp.buckets || []) {
        const bktId = String(bkt.bucketId || '').toLowerCase();
        const win = String(bkt.window || '').toLowerCase();
        const frac = bkt.remaining?.case === 'remainingFraction' ? bkt.remaining.value : bkt.remainingFraction;
        const reset = bkt.resetTime;

        let key;
        if (grpName.includes('claude') || bktId.includes('3p')) {
          key = (win.includes('5h') || bktId.includes('5h')) ? 'claude_5h' : 'claude_weekly';
        } else if (grpName.includes('gemini')) {
          key = (win.includes('5h') || bktId.includes('5h')) ? 'gemini_5h' : 'gemini_weekly';
        } else {
          key = bktId || grpName;
        }

        if (frac != null) {
          pools[key] = {
            remaining_fraction: Math.max(0, Math.min(1, parseFloat(frac))),
            reset_time: reset || null,
            display_name: bkt.displayName || grp.displayName,
            window: win || (key.includes('5h') ? '5h' : 'weekly'),
          };
        }
      }
    }
    return { email, plan, pools, last_seen_utc: new Date().toISOString() };
  }

  function buildQuotaResponse(snapshot, activeEmail) {
    const accounts = Object.values(snapshot.accounts || {}).map((acc) => {
      const pools = {};
      for (const [key, pool] of Object.entries(acc.pools || {})) {
        const frac = pool.remaining_fraction;
        const reset = pool.reset_time;
        const pct = (reset && new Date(reset) <= new Date()) ? 100 : Math.round(frac * 100);
        pools[key] = {
          pct,
          reset_time: reset || null,
          status: computePoolStatus(pct, reset),
          reset_local: formatLocalTime(reset),
          countdown: pct >= 100 ? '✓ Ready' : countdown(reset),
          display_name: pool.display_name || key,
          window: pool.window || (key.includes('5h') ? '5h' : 'weekly'),
        };
      }

      const isActive = acc.email === activeEmail;
      const fiveHourPcts = ['gemini_5h', 'gemini_flash', 'claude_5h', 'claude_gpt']
        .map((k) => pools[k]?.pct).filter((v) => v != null);
      const weeklyPcts = ['gemini_weekly', 'claude_weekly']
        .map((k) => pools[k]?.pct).filter((v) => v != null);
      const min5h = fiveHourPcts.length ? Math.min(...fiveHourPcts) : null;
      const minWk = weeklyPcts.length ? Math.min(...weeklyPcts) : null;

      let statusLabel;
      if (isActive) statusLabel = 'active';
      else if (min5h === null && minWk === null) statusLabel = 'unknown';
      else if ((min5h ?? 100) >= 50 && (minWk ?? 100) >= 10) statusLabel = 'ready';
      else if ((min5h ?? 0) > 5) statusLabel = 'low';
      else statusLabel = 'exhausted';

      return {
        email: acc.email,
        plan: acc.plan || 'Pro',
        is_active: isActive,
        last_seen_utc: acc.last_seen_utc,
        status: statusLabel,
        pools,
        pool_history: acc.pool_history || {},
      };
    });

    const order = { active: 0, ready: 1, low: 2, unknown: 3, exhausted: 4 };
    accounts.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));

    return {
      updated_at: new Date().toISOString(),
      active_email: activeEmail,
      rpc_ok: activeEmail !== null,
      accounts,
      switch_recommendations: accounts.filter((a) => a.status === 'ready' && !a.is_active).map((a) => a.email),
      theme: getAntigravityTheme(),
    };
  }

  function refreshLiveQuota(cb) {
    rpcPost('GetUserStatus', (_, statusData) => {
      rpcPost('RetrieveUserQuotaSummary', (_, summaryData) => {
        if (!statusData && !summaryData) return cb(null);
        const live = extractLivePools(statusData, summaryData);
        if (!live) return cb(null);
        const snapshot = loadSnapshot();
        snapshot.accounts = snapshot.accounts || {};
        const prevAcc = snapshot.accounts[live.email] || {};
        const prevHist = (prevAcc.pool_history && typeof prevAcc.pool_history === 'object') ? { ...prevAcc.pool_history } : {};
        const nowMs = Date.now();
        for (const [key, pool] of Object.entries(live.pools || {})) {
          const pct = Math.round(pool.remaining_fraction * 100);
          const resetMs = pool.reset_time ? Date.parse(pool.reset_time) : 0;
          const prevReset = prevAcc.pools?.[key]?.reset_time ? Date.parse(prevAcc.pools[key].reset_time) : 0;
          const windowChanged = prevReset > 0 && resetMs > 0 && Math.abs(resetMs - prevReset) > 10 * 60_000;
          let arr = (!windowChanged && Array.isArray(prevHist[key])) ? prevHist[key].slice() : [];
          if (pool.window === '5h' && resetMs > 0) {
            const winStartMs = resetMs - 5 * 3600_000;
            arr = arr.filter((pt) => pt && pt.ts >= winStartMs && pt.ts <= nowMs + 60_000);
          }
          const last = arr[arr.length - 1];
          if (!last || last.pct !== pct || (nowMs - last.ts) >= 2 * 60_000) {
            arr.push({ ts: nowMs, pct });
          }
          if (arr.length > 24) arr = arr.slice(-24);
          prevHist[key] = arr;
        }
        snapshot.accounts[live.email] = { ...live, pool_history: prevHist };
        snapshot.active_email = live.email;
        snapshot.active_at_utc = new Date().toISOString();
        saveSnapshot(snapshot);
        cb(live.email);
      });
    });
  }

  function validateHostAndOrigin(req, res, isApi) {
    const host = String(req.headers.host || '').toLowerCase();
    const hostName = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
    const allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]', 'quota-cache', 'quota-ui', 'quota-cache--quota-ui']);
    if (!allowedHosts.has(hostName)) {
      logger(`[quota-ui] rejected host=${hostName}`);
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid Host header' }));
      return false;
    }

    if (!isApi) return true;

    const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (secFetchSite === 'cross-site') {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Cross-site request rejected' }));
      return false;
    }

    const origin = req.headers.origin;
    if (origin) {
      const originLower = String(origin).toLowerCase();
      const isAllowedOrigin =
        originLower.startsWith('sidecar://') ||
        originLower.startsWith('vscode-webview://') ||
        originLower.startsWith('http://127.0.0.1') ||
        originLower.startsWith('http://localhost') ||
        originLower.startsWith('https://127.0.0.1') ||
        originLower.startsWith('https://localhost');
      if (!isAllowedOrigin) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Invalid Origin' }));
        return false;
      }
    }

    const reqToken = req.headers['x-quota-ui-token'];
    if (reqToken !== sidecarToken) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return false;
    }
    return true;
  }

  function applySecurityHeaders(res) {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'"
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }

  function serveStatic(res, filename) {
    if (!ALLOWED_STATIC.has(filename)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const filepath = path.join(STATIC_DIR, filename);
    const ext = path.extname(filename);
    try {
      let content = fs.readFileSync(filepath);
      res.setHeader('Cache-Control', 'no-store');
      if (filename === 'index.html') {
        const ts = Date.now();
        const themeInfo = getAntigravityTheme();
        const slug = (themeInfo.preset_dark || 'One Dark Pro')
          .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
        let html = content.toString('utf8');
        html = html.replace('/styles.css', `/styles.css?t=${ts}`);
        html = html.replace('/theme-init.js', `/theme-init.js?t=${ts}`);
        html = html.replace('/usage-view.js', `/usage-view.js?t=${ts}`);
        html = html.replace('/session-view.js', `/session-view.js?t=${ts}`);
        html = html.replace('/app.js', `/app.js?t=${ts}`);
        html = html.replace('data-theme="one-dark-pro"', `data-theme="${slug}"`);
        html = html.replace('<meta name="sidecar-token" content="">', `<meta name="sidecar-token" content="${sidecarToken}">`);
        content = Buffer.from(html, 'utf8');
      }
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'text/plain' });
      res.end(content);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  }

  async function handleUsageApi(parsedUrl, res) {
    const win = parsedUrl.searchParams.get('window') || '7d';
    const account = parsedUrl.searchParams.get('account') || 'all';
    const source = parsedUrl.searchParams.get('source') || 'all';
    const project = parsedUrl.searchParams.get('project') || 'all';
    const sessionId = parsedUrl.searchParams.get('session_id') || null;
    const usd = parsedUrl.searchParams.get('usd') || '0';
    const refresh = parsedUrl.searchParams.get('refresh') || '0';

    if (!VALID_WINDOWS.has(win)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid window', valid_values: Array.from(VALID_WINDOWS) }));
      return;
    }
    if (!VALID_SOURCES.has(source)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid source', valid_values: Array.from(VALID_SOURCES) }));
      return;
    }
    if (sessionId && !VALID_SESSION_RE.test(sessionId)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid session_id' }));
      return;
    }
    if (!['0', '1'].includes(usd) || !['0', '1'].includes(refresh)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid boolean flag (expected 0 or 1)' }));
      return;
    }

    try {
      const { constants, indexer, pricing } = await getLib();
      const indexPaths = options.indexPaths || constants.defaultPaths();
      const env = options.env || process.env;

      if (constants.isUsageDisabled(env)) {
        const disabled = indexer.queryUsage(null, {
          window: win, account, source, sessionId, includeUsd: false,
          healthOverride: { refresh_status: 'disabled', refresh_error_code: null },
        });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(disabled));
        return;
      }

      const loaded = indexer.loadIndexSafe(indexPaths.indexFile);
      const shouldRefresh = (refresh === '1' || loaded.status === 'missing' || (Date.now() - lastRefreshAt > 15_000)) &&
        loaded.status !== 'unsupported_schema';

      if (shouldRefresh && !refreshInFlight) {
        refreshInFlight = new Promise((resolve) => {
          setImmediate(() => {
            try {
              const r = indexer.refreshIndex({ paths: indexPaths, env });
              lastRefreshAt = Date.now();
              lastRefreshError = r.status === 'error' ? r.error_code : null;
              queryCache = { key: '', payload: null };
            } catch {
              lastRefreshError = 'INDEXER_ERROR';
            } finally {
              refreshInFlight = null;
              resolve();
            }
          });
        });
      }

      let indexMtime = 0;
      try { indexMtime = Math.trunc(fs.statSync(indexPaths.indexFile).mtimeMs); } catch { /* missing */ }
      let overrideMtime = 0;
      if (usd === '1') {
        try { overrideMtime = Math.trunc(fs.statSync(indexPaths.overrideFile).mtimeMs); } catch { /* missing */ }
      }
      const cacheKey = `${indexMtime}|${overrideMtime}|${win}|${account}|${source}|${project}|${sessionId || ''}|${usd}`;

      let payload;
      if (queryCache.key === cacheKey && queryCache.payload) {
        payload = queryCache.payload;
      } else {
        const catalog = usd === '1' ? pricing.loadPricing({ overridePath: indexPaths.overrideFile }) : null;
        const healthOverride = loaded.status === 'unsupported_schema'
          ? { refresh_status: 'unsupported_schema', refresh_error_code: 'SCHEMA_UNSUPPORTED' }
          : (refreshInFlight ? { refresh_status: 'refreshing', refresh_error_code: lastRefreshError }
            : (lastRefreshError ? { refresh_status: 'error', refresh_error_code: lastRefreshError } : null));

        const knownAccounts = Object.keys(loadSnapshot().accounts || {});
        payload = indexer.queryUsage(loaded.index, {
          window: win,
          account,
          source,
          project,
          sessionId,
          knownAccounts,
          includeUsd: usd === '1',
          pricingCatalog: catalog,
          healthOverride,
        });
        queryCache = { key: cacheKey, payload };
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(payload));
    } catch {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'Internal usage error' }));
    }
  }

  async function handleSessionApi(parsedUrl, res) {
    let conversationId = parsedUrl.searchParams.get('conversationId') || parsedUrl.searchParams.get('session_id') || '';
    const allowLatest = parsedUrl.searchParams.get('latest') === '1';

    if (conversationId && !VALID_SESSION_RE.test(conversationId)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid conversationId' }));
      return;
    }

    try {
      const { constants, indexer, pricing, sessionAnalyzer } = await getLib();
      const indexPaths = options.indexPaths || constants.defaultPaths();
      const env = options.env || process.env;

      if (!conversationId && allowLatest) {
        conversationId = sessionAnalyzer.findLatestSessionId(env) || '';
      }
      if (!conversationId) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'no-conversation' }));
        return;
      }

      const resolved = sessionAnalyzer.resolveSessionTranscript(conversationId, env);
      if (!resolved) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'no-transcript', session_id: conversationId }));
        return;
      }

      if (!sessionCache) sessionCache = sessionAnalyzer.createSessionCache(20);
      const st = fs.lstatSync(resolved.realPath);
      let overrideMtime = 0;
      try { overrideMtime = Math.trunc(fs.statSync(indexPaths.overrideFile).mtimeMs); } catch { /* missing */ }
      const stamp = `${Number(st.ino)}:${Math.trunc(st.mtimeMs)}:${st.size}:${overrideMtime}`;

      let payload = sessionCache.get(conversationId, stamp);
      if (!payload) {
        const catalog = pricing.loadPricing({ overridePath: indexPaths.overrideFile });
        const overrideStamp = String(overrideMtime);
        const incState = sessionCache.getState ? (sessionCache.getState(conversationId, overrideStamp) || {}) : {};
        const analyzed = sessionAnalyzer.analyzeTranscriptFile(resolved.realPath, conversationId, {
          catalog,
          prevState: incState,
        });

        const loadedIdx = indexer.loadIndexSafe(indexPaths.indexFile);
        const hot = loadedIdx.index?.hot_conversations?.[`${resolved.source}:${conversationId}`] || null;
        let resolvedProject = (hot?.project && hot.project !== 'unassigned') ? hot.project : null;
        if (!resolvedProject) {
          const detected = indexer.detectProjectFromFile(resolved.realPath, indexer.loadKnownProjects(env));
          resolvedProject = (detected && detected !== 'unassigned') ? detected : null;
        }
        let resolvedAccount = (hot?.last_email && hot.last_email !== 'unassigned') ? hot.last_email : null;
        if (!resolvedAccount && (allowLatest || conversationId === sessionAnalyzer.findLatestSessionId(env))) {
          resolvedAccount = loadSnapshot().active_email || null;
        }

        payload = {
          ...analyzed,
          source: resolved.source,
          project: resolvedProject,
          account: resolvedAccount,
          updated_at: new Date().toISOString(),
        };
        sessionCache.set(conversationId, stamp, payload, incState, overrideStamp);
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(payload));
    } catch {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'Internal session error' }));
    }
  }

  const server = http.createServer((req, res) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url, 'http://127.0.0.1');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Malformed URL' }));
      return;
    }
    const pathname = parsedUrl.pathname;
    logger(`[quota-ui] ${req.method} ${pathname}`);
    applySecurityHeaders(res);

    const isApi = pathname.startsWith('/api/');
    if (!validateHostAndOrigin(req, res, isApi)) return;

    if (req.method === 'GET' && pathname === '/api/quota') {
      refreshLiveQuota((activeEmail) => {
        const payload = buildQuotaResponse(loadSnapshot(), activeEmail);
        res.setHeader('Cache-Control', 'no-store');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/usage') {
      void handleUsageApi(parsedUrl, res);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/session') {
      void handleSessionApi(parsedUrl, res);
      return;
    }

    if (req.method === 'GET') {
      const filename = (pathname === '/' || pathname === '') ? 'index.html' : pathname.replace(/^\//, '');
      serveStatic(res, filename);
      return;
    }

    res.writeHead(405);
    res.end();
  });

  server.on('listening', () => {
    const addr = server.address();
    if (addr && typeof addr === 'object') boundPort = addr.port;
    if (lsAddress && csrfToken) {
      refreshLiveQuota(() => {});
    }
  });

  return { server, sidecarToken };
}

function getPort(cb) {
  const injected = parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || '0', 10);
  if (injected > 0) return cb(injected);
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1', () => {
    const p = srv.address().port;
    srv.close(() => cb(p));
  });
}

if (require.main === module) {
  const { server } = createServer();
  getPort((port) => {
    server.listen(port, '127.0.0.1', () => {
      console.log(`[quota-ui] server listening on http://127.0.0.1:${port}`);
    });
  });
  server.on('error', (err) => { console.error(`[quota-ui] server error: ${err.stack || err}`); process.exit(1); });
  process.on('uncaughtException', (err) => console.error(`[quota-ui] uncaught: ${err.stack || err}`));
  process.on('unhandledRejection', (err) => console.error(`[quota-ui] unhandled rejection: ${err}`));
}

module.exports = { createServer, validateLoopbackAddress };
