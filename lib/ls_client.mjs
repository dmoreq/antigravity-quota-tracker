import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { parseIsoOrEpoch } from './storage.mjs';

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@.]+\.[^\s@]{1,189}$/;

export function validateEmail(value) {
  if (typeof value !== 'string') return null;
  if (/[\x00-\x1f\x7f-\x9f]/.test(value)) return null;
  const clean = value.trim();
  if (!clean || clean.length > 254 || !EMAIL_RE.test(clean)) return null;
  return clean;
}

export function validateLoopbackAddress(address) {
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

export function queryLsRpc(address, csrfToken, method, { timeoutMs = 2500, maxBytes = 2 * 1024 * 1024 } = {}) {
  const parsed = validateLoopbackAddress(address);
  if (!parsed || !method) return Promise.resolve(null);

  const isHttps = parsed.port === 443 || /^https:\/\//i.test(String(address));
  const transport = isHttps ? https : http;

  return new Promise((resolve) => {
    const req = transport.request(
      {
        hostname: parsed.host,
        port: parsed.port,
        path: `/exa.language_server_pb.LanguageServerService/${method}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': String(csrfToken || ''),
          'Content-Length': 2,
        },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          req.destroy();
          resolve(null);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        let total = 0;
        const chunks = [];
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            resolve(null);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(null);
    });
    req.write('{}');
    req.end();
  });
}

export function parsePsOutputForLs(stdout) {
  const candidates = [];
  for (const line of String(stdout || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.toLowerCase().includes('language_server')) continue;
    const match = trimmed.match(/^(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const cmd = match[2];
    const csrfMatch = cmd.match(/--csrf_token(?:=|\s+)([^\s]+)/);
    candidates.push({ pid, csrf: csrfMatch ? csrfMatch[1] : '' });
  }
  return candidates;
}

export function parseLsofForLoopbackPort(stdout) {
  for (const line of String(stdout || '').split('\n')) {
    const m = line.match(/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)\s+\(LISTEN\)/i);
    if (m) return Number(m[1]);
  }
  return null;
}

function execWithFallback(bins, args, opts) {
  for (const bin of bins) {
    if (bin.startsWith('/') && !fs.existsSync(bin)) continue;
    try {
      return execFileSync(bin, args, opts);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
  }
  throw Object.assign(new Error(`Command not found: ${bins[0]}`), { code: 'ENOENT' });
}

export function findActiveLs(env = process.env) {
  const addr = env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = env.ANTIGRAVITY_CSRF_TOKEN;
  if (addr && csrf && validateLoopbackAddress(addr)) {
    return { address: addr, csrf };
  }

  try {
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '';
    const psArgs = uid ? ['-u', uid, '-o', 'pid=,command='] : ['-ax', '-o', 'pid=,command='];
    const psOut = execWithFallback(['ps', '/bin/ps', '/usr/bin/ps'], psArgs, { encoding: 'utf8', timeout: 3000, maxBuffer: 1024 * 1024 });
    for (const { pid, csrf: foundCsrf } of parsePsOutputForLs(psOut)) {
      try {
        const lsofOut = execWithFallback(
          ['lsof', '/usr/sbin/lsof', '/usr/bin/lsof'],
          ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', String(pid)],
          { encoding: 'utf8', timeout: 3000, maxBuffer: 512 * 1024 }
        );
        const port = parseLsofForLoopbackPort(lsofOut);
        if (port) return { address: `127.0.0.1:${port}`, csrf: foundCsrf };
      } catch {
        continue;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function readBucketFraction(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  const raw = bucket.remaining && bucket.remaining.case === 'remainingFraction'
    ? bucket.remaining.value
    : bucket.remainingFraction;
  if (raw === null || raw === undefined) return null;
  const num = Number(raw);
  return Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : null;
}

function mapSummaryBucketKey(grpName, bktId, win) {
  if (grpName.includes('claude') || bktId.includes('3p')) {
    return (win.includes('5h') || bktId.includes('5h')) ? 'claude_5h' : 'claude_weekly';
  }
  if (grpName.includes('gemini')) {
    return (win.includes('5h') || bktId.includes('5h')) ? 'gemini_5h' : 'gemini_weekly';
  }
  return bktId || grpName;
}

export function extractSnapshot(rawStatus, rawSummary) {
  const userStatus = (rawStatus && rawStatus.userStatus) || rawStatus || {};
  const email = validateEmail(userStatus.email || userStatus.name);
  if (!email) return null;

  const plan = (userStatus.userTier && userStatus.userTier.name)
    || (userStatus.planStatus && userStatus.planStatus.planInfo && userStatus.planStatus.planInfo.planName)
    || 'Pro';

  const pools = {};
  const groups = (rawSummary && rawSummary.response && rawSummary.response.groups)
    || (rawSummary && rawSummary.groups)
    || [];

  for (const grp of groups) {
    const grpName = String(grp.displayName || '').toLowerCase();
    for (const bkt of grp.buckets || []) {
      const bktId = String(bkt.bucketId || '').toLowerCase();
      const win = String(bkt.window || '').toLowerCase();
      const frac = readBucketFraction(bkt);
      if (frac === null) continue;
      const resetDt = parseIsoOrEpoch(bkt.resetTime);
      const key = mapSummaryBucketKey(grpName, bktId, win);
      pools[key] = {
        remaining_fraction: frac,
        reset_time: resetDt ? resetDt.toISOString() : null,
        display_name: bkt.displayName || grp.displayName || key,
        window: win || (key.includes('5h') ? '5h' : 'weekly'),
      };
    }
  }

  if (Object.keys(pools).length === 0) {
    const configs = (userStatus.cascadeModelConfigData && userStatus.cascadeModelConfigData.clientModelConfigs)
      || userStatus.clientModelConfigs
      || [];
    for (const cfg of configs) {
      const label = String(cfg.label || (cfg.modelOrAlias && cfg.modelOrAlias.model) || '');
      const lblLower = label.toLowerCase();
      if (['autocomplete', 'lite', 'embedding', 'tab'].some((k) => lblLower.includes(k))) continue;

      let key;
      if (lblLower.includes('claude') || lblLower.includes('sonnet') || lblLower.includes('opus')) {
        key = 'claude_5h';
      } else if (lblLower.includes('flash')) {
        key = 'gemini_flash';
      } else if (lblLower.includes('gemini')) {
        key = 'gemini_5h';
      } else {
        continue;
      }

      const q = cfg.quotaInfo || {};
      const frac = q.remainingFraction !== undefined && q.remainingFraction !== null
        ? Math.max(0, Math.min(1, Number(q.remainingFraction)))
        : 0;
      const resetDt = parseIsoOrEpoch(q.resetTime);
      const existing = pools[key];
      if (!existing || frac < existing.remaining_fraction) {
        pools[key] = {
          remaining_fraction: Number.isFinite(frac) ? frac : 0,
          reset_time: resetDt ? resetDt.toISOString() : null,
          display_name: label,
          window: key.includes('5h') ? '5h' : 'weekly',
        };
      }
    }
  }

  return {
    email,
    plan: String(plan),
    last_seen_utc: new Date().toISOString(),
    pools,
  };
}
