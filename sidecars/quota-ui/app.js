'use strict';

(function () {
  const POLL_MS = 15_000;
  const TICK_MS = 1_000;
  const FIVE_H_MS = 5 * 3600_000;
  const API = '/api/quota';

  /* ── Shared Utilities & Formatting ─────────────────────────────── */
  function el(id) {
    return document.getElementById(id);
  }

  function esc(str) {
    if (str == null) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtTokens(n) {
    const num = Number(n || 0);
    if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(2)}B`;
    if (num >= 1_000_000) {
      const m = num / 1_000_000;
      return `${m >= 100 ? m.toFixed(0) : m >= 10 ? m.toFixed(1) : m.toFixed(2)}M`;
    }
    if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
    return String(Math.round(num));
  }

  function fmtTokensShort(n) {
    const num = Number(n || 0);
    if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
    if (num >= 1_000) return `${Math.round(num / 1_000)}k`;
    return String(Math.round(num));
  }

  function fmtInt(n) {
    return Math.round(Number(n || 0)).toLocaleString('en-US');
  }

  function fmtUsd(v) {
    const num = Number(v || 0);
    if (num >= 100) return `$${num.toFixed(0)}`;
    if (num >= 1) return `$${num.toFixed(2)}`;
    if (num >= 0.01) return `$${num.toFixed(3)}`;
    return `$${num.toFixed(4)}`;
  }

  function fmtHHMM(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '—';
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function fmtDiffShort(ms) {
    if (!ms || Number.isNaN(ms) || ms <= 0) return 'ready';
    const totalMin = Math.floor(ms / 60_000);
    const d = Math.floor(totalMin / 1440);
    const h = Math.floor((totalMin % 1440) / 60);
    const m = totalMin % 60;
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m`;
    return `${Math.max(1, Math.floor(ms / 1_000))}s`;
  }

  function humanizeModel(rawModel) {
    const raw = String(rawModel || '').trim();
    if (!raw || raw === 'unknown') return 'Older chats (unknown)';
    const withoutProvider = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
    const stripped = withoutProvider
      .replace(/-(?:preview-)?(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{2}-\d{2})$/i, '')
      .replace(/-(xhigh|high|medium|low|max|thinking|minimal)$/i, '');
    return stripped
      .replace(/(\d)-(\d)/g, '$1.$2')
      .split('-')
      .filter(Boolean)
      .map((tok) => {
        const lower = tok.toLowerCase();
        if (lower === 'gpt') return 'GPT';
        if (lower === 'deepseek') return 'DeepSeek';
        if (/^\d/.test(tok)) return tok;
        return lower.charAt(0).toUpperCase() + lower.slice(1);
      })
      .join(' ');
  }

  function emailInitials(email) {
    const local = String(email || '').split('@')[0] || '';
    const parts = local.split(/[._-]+/).filter(Boolean);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return local.slice(0, 2).toUpperCase() || '?';
  }

  function shortEmail(email) {
    if (!email) return '';
    const str = String(email);
    const at = str.indexOf('@');
    return at > 0 ? str.slice(0, at) : str;
  }

  async function copyToClipboard(text) {
    if (!text) return false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* fallback */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  /* ── Theme Bus (One Light ↔ One Dark Pro) ──────────────────────── */
  function getTheme() {
    return document.documentElement.getAttribute('data-ui-theme') === 'dark' ? 'dark' : 'light';
  }

  function syncToggleLabels() {
    const isDark = getTheme() === 'dark';
    const themeBtn = el('theme-toggle');
    if (themeBtn) {
      const label = isDark
        ? 'Theme: One Dark Pro · switch to One Light'
        : 'Theme: One Light · switch to One Dark Pro';
      themeBtn.setAttribute('aria-label', label);
      themeBtn.title = label;
    }
  }

  function setHeaderStatus({ text = '', liveDot = false, title = 'Refresh (R)' } = {}) {
    const btn = el('header-status');
    if (!btn) return;
    btn.title = title;
    btn.textContent = '';
    if (liveDot) {
      const dot = document.createElement('span');
      dot.className = 'live-dot';
      dot.setAttribute('aria-hidden', 'true');
      btn.appendChild(dot);
    }
    btn.appendChild(document.createTextNode(text));
  }

  function setFooter(text) {
    const foot = el('footer');
    if (foot) foot.textContent = text || '';
  }

  window.QuotaUI = {
    getTheme,
    setHeaderStatus,
    setFooter,
    fmtTokens,
    fmtTokensShort,
    fmtInt,
    fmtUsd,
    fmtHHMM,
    fmtDiffShort,
    humanizeModel,
    emailInitials,
    shortEmail,
    copyToClipboard,
    esc,
  };

  /* ── App State ─────────────────────────────────────────────────── */
  let lastData = null;
  let quotaFilter = 'all'; // 'all' | 'gemini' | 'claude'
  let pollingTimer = null;
  let activeTab = 'quota';
  let usageController = null;
  let sessionController = null;

  function getSidecarToken() {
    return document.querySelector('meta[name="sidecar-token"]')?.getAttribute('content') || '';
  }

  function getConversationId() {
    if (window.sidecar && window.sidecar.conversationId) {
      return String(window.sidecar.conversationId);
    }
    try {
      return new URLSearchParams(window.location.search).get('conversationId') || '';
    } catch {
      return '';
    }
  }

  function getPoolPair(acc, modelId) {
    if (!acc || !acc.pools) return { p5: null, pw: null, histKey: null };
    if (modelId === 'gemini') {
      const k5 = acc.pools.gemini_5h ? 'gemini_5h' : (acc.pools.gemini_flash ? 'gemini_flash' : null);
      return {
        p5: k5 ? acc.pools[k5] : null,
        pw: acc.pools.gemini_weekly || acc.pools.gemini_pro || null,
        histKey: k5,
      };
    }
    const k5 = acc.pools.claude_5h ? 'claude_5h' : (acc.pools.claude_gpt ? 'claude_gpt' : null);
    return {
      p5: k5 ? acc.pools[k5] : null,
      pw: acc.pools.claude_weekly || null,
      histKey: k5,
    };
  }

  function parsePlanBadge(plan) {
    const raw = String(plan || '').trim();
    const lower = raw.toLowerCase();
    if (lower.includes('ultra')) return { label: 'Ultra', short: 'Ultra', cls: 'plan-ultra' };
    if (lower.includes('premium')) return { label: 'Prem', short: 'Premium', cls: 'plan-prem' };
    if (lower.includes('teams') || lower.includes('team')) {
      return { label: 'Prem', short: lower.includes('standard') ? 'Standard' : 'Teams', cls: 'plan-prem' };
    }
    if (lower.includes('enterprise')) return { label: 'Ent', short: 'Enterprise', cls: 'plan-prem' };
    if (lower.includes('pro')) return { label: 'Pro', short: 'Pro', cls: 'plan-pro' };
    if (lower.includes('starter') || lower.includes('free')) {
      return { label: 'Start', short: lower.includes('free') ? 'Free' : 'Starter', cls: 'plan-start' };
    }
    return { label: raw.slice(0, 5) || 'Plan', short: raw || 'Pro', cls: 'plan-start' };
  }

  function statusLabel(status) {
    if (status === 'active') return 'Active';
    if (status === 'ready') return 'Ready';
    if (status === 'low') return 'Low';
    if (status === 'exhausted') return 'Resting';
    return 'Unknown';
  }

  /* ── Runway SVG Projection Card ────────────────────────────────── */
  function buildRunwayCard(data) {
    const accounts = data?.accounts || [];
    if (!accounts.length) return '';

    const targetModel = quotaFilter === 'claude' ? 'claude' : 'gemini';
    const altModel = targetModel === 'gemini' ? 'claude' : 'gemini';
    const active = accounts.find((a) => a && a.is_active) || accounts[0];
    let modelId = targetModel;
    let pair = getPoolPair(active, targetModel);
    if (!pair.p5 && quotaFilter === 'all') {
      const pa = getPoolPair(active, altModel);
      if (pa.p5) {
        modelId = altModel;
        pair = pa;
      }
    }

    const modelName = modelId === 'gemini' ? 'Gemini' : 'Claude';
    const backup = accounts.find((a) => {
      if (!a || a.email === active.email) return false;
      const bp = getPoolPair(a, modelId);
      return (bp.p5?.pct ?? 0) >= 80;
    });
    const backupText = backup
      ? ` <b>${esc(shortEmail(backup.email))}</b> has a full ${modelName} pool.`
      : '';

    if (!pair.p5) {
      const planLabel = active.plan || 'Pro';
      const shortPlan = parsePlanBadge(planLabel).short;
      return `
        <section class="rw-card" aria-label="${modelName} runway">
          <div class="rw-head">
            <h2 class="rw-title"><span class="model-sq is-${modelId}"></span>${modelName} runway</h2>
            <span class="rw-chip is-${modelId}" title="${esc(planLabel)}">${esc(shortEmail(active.email))} · ${esc(shortPlan)}</span>
          </div>
          <div class="rw-caption">Quota is managed by your workspace administrator (${esc(planLabel)}) — no 5-hour pool to project.${backupText}</div>
        </section>`;
    }

    const isGem = modelId === 'gemini';
    const pool = pair.p5;
    const now = Date.now();
    const currentPct = Math.max(0, Math.min(100, Number(pool.pct ?? 100)));
    const resetMs = pool.reset_time ? new Date(pool.reset_time).getTime() : (now + 2 * 3600_000);
    const hasValidReset = Number.isFinite(resetMs) && resetMs > now;
    const effResetMs = hasValidReset ? resetMs : (now + 3 * 3600_000);
    const winStartMs = effResetMs - FIVE_H_MS;
    const effNowMs = Math.max(winStartMs + 60_000, Math.min(effResetMs - 60_000, now));
    const spanMs = Math.max(1, effResetMs - winStartMs);

    const X = (ms) => ((ms - winStartMs) / spanMs) * 100;
    const Y = (q) => 100 - Math.max(0, Math.min(100, q));

    // Gather observed samples inside the current 5h window
    const rawHist = (pair.histKey && active.pool_history && Array.isArray(active.pool_history[pair.histKey]))
      ? active.pool_history[pair.histKey]
      : [];
    const pts = [[winStartMs, 100]];
    for (const h of rawHist) {
      if (!h || typeof h.ts !== 'number' || typeof h.pct !== 'number') continue;
      if (h.ts > winStartMs && h.ts < effNowMs) {
        pts.push([h.ts, Math.max(0, Math.min(100, h.pct))]);
      }
    }
    pts.push([effNowMs, currentPct]);
    pts.sort((a, b) => a[0] - b[0]);

    const actualD = pts.map(([t, q], i) => `${i ? 'L' : 'M'}${X(t).toFixed(2)} ${Y(q).toFixed(2)}`).join(' ');
    const areaD = `${actualD} L${X(effNowMs).toFixed(2)} 100 L${X(winStartMs).toFixed(2)} 100 Z`;

    const elapsedHrs = Math.max(0.15, (effNowMs - winStartMs) / 3600_000);
    const burned = Math.max(0, 100 - currentPct);
    const ratePerHr = burned > 0 ? burned / elapsedHrs : 0;

    let emptyMs = null;
    if (ratePerHr > 0.5 && currentPct > 0) {
      emptyMs = effNowMs + (currentPct / ratePerHr) * 3600_000;
    } else if (currentPct === 0) {
      emptyMs = effNowMs;
    }

    const runsOutEarly = emptyMs !== null && emptyMs < effResetMs;
    const projEndMs = runsOutEarly ? emptyMs : effResetMs;
    const projEndPct = runsOutEarly ? 0 : Math.max(0, currentPct - ratePerHr * ((effResetMs - effNowMs) / 3600_000));
    const projD = `M${X(effNowMs).toFixed(2)} ${Y(currentPct).toFixed(2)} L${X(projEndMs).toFixed(2)} ${Y(projEndPct).toFixed(2)}`;

    const nowPct = X(effNowMs);
    const nowTopPct = Y(currentPct);
    const nowFrac = nowPct / 100;
    const midMs = winStartMs + spanMs * 0.45;
    const gapMin = runsOutEarly ? Math.max(1, Math.round((effResetMs - emptyMs) / 60_000)) : 0;

    const strokeColor = isGem ? 'var(--blue-bar)' : 'var(--claude-bar)';
    const tintColor = isGem ? 'var(--blue-bg)' : 'var(--claude-bg)';
    const projStroke = runsOutEarly ? 'var(--red-bar)' : strokeColor;
    const pctSide = nowPct > 78 ? 'is-left' : 'is-right';
    const pctTopPct = Math.max(12, Math.min(86, nowTopPct - 8));

    let captionHtml = '';
    if (currentPct >= 100 && ratePerHr < 0.5) {
      captionHtml = `${modelName} 5-hour pool is full.${backupText}`;
    } else if (runsOutEarly) {
      captionHtml = `At ${Math.round(ratePerHr)}%/h it runs out <b class="is-danger">~${esc(fmtHHMM(emptyMs))}</b>.${backupText}`;
    } else if (ratePerHr >= 0.5) {
      captionHtml = `At ~${Math.round(ratePerHr)}%/h it lasts past the <b class="is-ok">${esc(fmtHHMM(effResetMs))}</b> reset.${backupText}`;
    } else {
      captionHtml = `Holding steady at <b>${currentPct}%</b> until reset at ${esc(fmtHHMM(effResetMs))}.${backupText}`;
    }

    const emptyPct = runsOutEarly ? X(emptyMs) : 100;
    const gapRect = runsOutEarly
      ? `<rect x="${emptyPct.toFixed(2)}" y="0" width="${Math.max(0.5, 100 - emptyPct).toFixed(2)}" height="100" fill="var(--red-bg)"></rect>`
      : '';
    const gapLabel = runsOutEarly
      ? `<span class="rw-gap-lbl" style="right:${Math.max(2, 100 - emptyPct + 2).toFixed(2)}%">${gapMin}m empty</span>`
      : '';

    const showStart = nowFrac > 0.14;
    const showMid = Math.abs(nowFrac - 0.45) > 0.16 && nowFrac < 0.78;
    const showNow = nowFrac < 0.78;

    return `
      <section class="rw-card" aria-label="${modelName} runway">
        <div class="rw-head">
          <h2 class="rw-title"><span class="model-sq is-${modelId}"></span>${modelName} runway</h2>
          <span class="rw-chip is-${modelId}" title="${esc(shortEmail(active.email))} · 5-hour">${esc(shortEmail(active.email))} · 5-hour</span>
        </div>
        <div class="rw-chart" role="img" aria-label="${modelName} 5-hour pool at ${currentPct}%">
          <div class="rw-y-axis num" aria-hidden="true">
            <span style="top:0%">100</span>
            <span style="top:50%">50</span>
            <span style="top:100%">0</span>
          </div>
          <div class="rw-plot" aria-hidden="true">
            <svg class="rw-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
              ${gapRect}
              <line x1="0" y1="0" x2="100" y2="0" stroke="var(--surface-2)" stroke-width="1" vector-effect="non-scaling-stroke"></line>
              <line x1="0" y1="50" x2="100" y2="50" stroke="var(--surface-2)" stroke-width="1" vector-effect="non-scaling-stroke"></line>
              <line x1="0" y1="100" x2="100" y2="100" stroke="var(--surface-3)" stroke-width="1" vector-effect="non-scaling-stroke"></line>
              <path d="${areaD}" fill="${tintColor}"></path>
              <path d="${actualD}" fill="none" stroke="${strokeColor}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"></path>
              <path d="${projD}" fill="none" stroke="${projStroke}" stroke-width="2" stroke-dasharray="4 4" stroke-linecap="round" vector-effect="non-scaling-stroke"></path>
              <line x1="${nowPct.toFixed(2)}" y1="-4" x2="${nowPct.toFixed(2)}" y2="104" stroke="var(--fg-muted-2)" stroke-width="1" stroke-dasharray="2 3" vector-effect="non-scaling-stroke"></line>
              <line x1="100" y1="-4" x2="100" y2="104" stroke="var(--green-dot)" stroke-width="1.5" vector-effect="non-scaling-stroke"></line>
            </svg>
            ${gapLabel}
            <span class="rw-dot" style="left:${nowPct.toFixed(2)}%;top:${nowTopPct.toFixed(2)}%;background:${strokeColor}"></span>
            <span class="rw-pct num ${pctSide}" style="left:${nowPct.toFixed(2)}%;top:${pctTopPct.toFixed(2)}%">${currentPct}%</span>
          </div>
          <div class="rw-x-axis num" aria-hidden="true">
            ${showStart ? `<span class="rw-x-start">${esc(fmtHHMM(winStartMs))}</span>` : ''}
            ${showMid ? `<span class="rw-x-mid" style="left:45%">${esc(fmtHHMM(midMs))}</span>` : ''}
            ${showNow ? `<span class="rw-x-now" style="left:${nowPct.toFixed(2)}%">now</span>` : ''}
            <span class="rw-x-reset">reset ${esc(fmtHHMM(effResetMs))}</span>
          </div>
        </div>
        <div class="rw-caption">${captionHtml}</div>
      </section>`;
  }

  /* ── Grouped Model Quota Cards ─────────────────────────────────── */
  function renderPoolCell(pool, modelId) {
    if (!pool) {
      return `
        <div class="fq-pool-cell">
          <div class="fq-pool-top"><span class="fq-pool-pct num">—</span><span class="fq-pool-cd num"></span></div>
          <div class="fq-track"></div>
        </div>`;
    }
    const pct = Math.max(0, Math.min(100, Number(pool.pct ?? 0)));
    const width = Math.max(pct, 2);
    const fillCls = pct < 15 ? 'is-crit' : (modelId === 'gemini' ? 'is-gemini' : 'is-claude');
    const resetMs = pool.reset_time ? new Date(pool.reset_time).getTime() : NaN;
    const hasFuture = pct < 100 && Number.isFinite(resetMs) && resetMs > Date.now();
    const cdHtml = hasFuture
      ? `<span class="fq-pool-cd num" data-reset-at="${esc(pool.reset_time)}">${esc(fmtDiffShort(resetMs - Date.now()))}</span>`
      : `<span class="fq-pool-cd num">${pct >= 100 ? 'ready' : ''}</span>`;

    return `
      <div class="fq-pool-cell">
        <div class="fq-pool-top"><span class="fq-pool-pct num">${pct}%</span>${cdHtml}</div>
        <div class="fq-track"><div class="fq-fill ${fillCls}" style="width:${width}%"></div></div>
      </div>`;
  }

  function renderQuota(data) {
    if (activeTab !== 'quota') return;
    setFooter('Stays on this computer');

    const container = el('cards');
    if (!container) return;

    if (!data) {
      container.innerHTML = '<div class="empty-msg">Loading quotas…</div>';
      return;
    }

    const accounts = data.accounts || [];
    if (!accounts.length) {
      container.innerHTML = '<div class="empty-msg">No accounts yet.<br>Open a chat in Antigravity to record your first snapshot.</div>';
      return;
    }

    const runwayHtml = buildRunwayCard(data);
    const filterPills = [
      ['all', 'Both', 'fq-pill-both'],
      ['gemini', 'Gemini', 'fq-pill-gemini'],
      ['claude', 'Claude', 'fq-pill-claude'],
    ].map(([id, lbl, cls]) => `
      <button type="button" class="fq-pill ${cls}" data-qfilter="${id}" aria-pressed="${quotaFilter === id}">${lbl}</button>
    `).join('');

    const groups = quotaFilter === 'gemini'
      ? [{ id: 'gemini', title: 'Gemini' }]
      : quotaFilter === 'claude'
        ? [{ id: 'claude', title: 'Claude' }]
        : [{ id: 'gemini', title: 'Gemini' }, { id: 'claude', title: 'Claude' }];

    const groupsHtml = groups.map((g) => {
      const rowsHtml = accounts.map((acc) => {
        const pair = getPoolPair(acc, g.id);
        const st = acc.status || 'unknown';
        const plan = parsePlanBadge(acc.plan);
        return `
          <div class="fq-acct-row">
            <button type="button" class="fq-acct-btn" data-copy-email="${esc(acc.email)}" title="Copy ${esc(acc.email)} · ${esc(acc.plan || 'Pro')}">
              <span class="fq-plan-badge ${esc(plan.cls)}">${esc(plan.label)}</span>
              <span class="fq-acct-meta">
                <span class="fq-acct-name">${esc(shortEmail(acc.email))}</span>
                <span class="fq-acct-status is-${esc(st)}">${esc(statusLabel(st))}</span>
              </span>
            </button>
            ${renderPoolCell(pair.p5, g.id)}
            ${renderPoolCell(pair.pw, g.id)}
          </div>`;
      }).join('');

      return `
        <section class="fq-group-card" aria-label="${esc(g.title)} quota">
          <div class="fq-group-head">
            <h2 class="fq-group-title"><span class="model-sq is-${esc(g.id)}"></span>${esc(g.title)}</h2>
            <span class="fq-col-lbl">5-hour</span>
            <span class="fq-col-lbl">This week</span>
          </div>
          ${rowsHtml}
        </section>`;
    }).join('');

    container.innerHTML = `
      ${runwayHtml}
      <div class="fq-pills" role="group" aria-label="Model pools">${filterPills}</div>
      ${groupsHtml}
    `;
  }

  /* ── Error Handling & Live Countdown Ticker ────────────────────── */
  function showError(msg) {
    const banner = el('error-banner');
    if (banner) banner.innerHTML = `<div class="banner">${esc(msg)}</div>`;
  }

  function clearError() {
    const banner = el('error-banner');
    if (banner) banner.innerHTML = '';
  }

  function tickCountdowns() {
    const now = Date.now();
    const nodes = document.querySelectorAll('[data-reset-at]');
    for (const node of nodes) {
      const iso = node.getAttribute('data-reset-at');
      const ms = new Date(iso).getTime();
      if (Number.isNaN(ms)) continue;
      node.textContent = fmtDiffShort(ms - now);
    }
  }

  /* ── Data Fetch & Polling ──────────────────────────────────────── */
  async function fetchQuota() {
    if (activeTab !== 'quota') return;
    try {
      const fetchFn = window.sidecar?.fetch || window.fetch;
      const res = await fetchFn(API, {
        cache: 'no-store',
        headers: { 'X-Quota-Ui-Token': getSidecarToken() },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      lastData = data;
      clearError();
      if (activeTab === 'quota') renderQuota(data);
    } catch (err) {
      if (activeTab === 'quota') {
        showError(`Failed to load (${err.message})`);
        if (lastData) renderQuota(lastData);
      }
    }
  }

  function scheduleRefresh() {
    clearTimeout(pollingTimer);
    pollingTimer = null;
    if (activeTab !== 'quota' || document.hidden) return;
    pollingTimer = setTimeout(async () => {
      await fetchQuota();
      scheduleRefresh();
    }, POLL_MS);
  }

  /* ── Tab Switching ─────────────────────────────────────────────── */
  function switchViewTab(nextTab, sessionOverrideId = null) {
    if (nextTab === activeTab && !sessionOverrideId) return;
    activeTab = nextTab;
    document.body.dataset.tab = activeTab;

    const isQuota = activeTab === 'quota';
    const isUsage = activeTab === 'usage';
    const isSession = activeTab === 'session';

    for (const [id, active] of [['quota', isQuota], ['usage', isUsage], ['session', isSession]]) {
      const btn = el(`tab-${id}`);
      if (!btn) continue;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
      btn.setAttribute('tabindex', active ? '0' : '-1');
    }

    const cardsEl = el('cards');
    const usageEl = el('usage-root');
    const sessionEl = el('session-root');
    if (cardsEl) cardsEl.hidden = !isQuota;
    if (usageEl) usageEl.hidden = !isUsage;
    if (sessionEl) sessionEl.hidden = !isSession;

    clearError();

    if (isQuota) {
      usageController?.unmount();
      sessionController?.unmount();
      if (lastData) renderQuota(lastData);
      fetchQuota();
      scheduleRefresh();
    } else if (isUsage) {
      clearTimeout(pollingTimer);
      pollingTimer = null;
      sessionController?.unmount();
      if (!usageController && window.QuotaUsageView) {
        usageController = window.QuotaUsageView.mount({
          rootEl: usageEl,
          getToken: getSidecarToken,
          getConversationId,
          showError,
          clearError,
          onOpenSession(sid) {
            switchViewTab('session', sid);
          },
          onStatus() {},
        });
      }
      usageController?.mount();
    } else {
      clearTimeout(pollingTimer);
      pollingTimer = null;
      usageController?.unmount();
      if (!sessionController && window.QuotaSessionView) {
        sessionController = window.QuotaSessionView.mount({
          rootEl: sessionEl,
          getToken: getSidecarToken,
          getConversationId,
          showError,
          clearError,
          onStatus() {},
        });
      }
      sessionController?.mount(sessionOverrideId);
    }
  }

  function refreshActiveTab() {
    if (activeTab === 'quota') {
      fetchQuota();
      scheduleRefresh();
    } else if (activeTab === 'usage') {
      usageController?.refresh(true);
    } else {
      sessionController?.refresh(true);
    }
  }

  /* ── Events ────────────────────────────────────────────────────── */
  el('cards')?.addEventListener('click', async (e) => {
    const filterBtn = e.target.closest('[data-qfilter]');
    if (filterBtn) {
      quotaFilter = filterBtn.getAttribute('data-qfilter') || 'all';
      if (lastData) renderQuota(lastData);
      return;
    }
    const copyBtn = e.target.closest('[data-copy-email]');
    if (copyBtn) {
      const email = copyBtn.getAttribute('data-copy-email') || '';
      const ok = await copyToClipboard(email);
      const statusEl = copyBtn.querySelector('.fq-acct-status');
      if (ok && statusEl) {
        const orig = statusEl.textContent;
        statusEl.textContent = 'Copied';
        setTimeout(() => {
          if (document.contains(statusEl)) statusEl.textContent = orig;
        }, 1200);
      }
    }
  });

  el('refresh-btn')?.addEventListener('click', refreshActiveTab);
  el('header-status')?.addEventListener('click', refreshActiveTab);

  el('theme-toggle')?.addEventListener('click', () => {
    const next = getTheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-ui-theme', next);
    try { localStorage.setItem('agy_ui_theme', next); } catch { /* ignore */ }
    syncToggleLabels();
  });

  el('tab-quota')?.addEventListener('click', () => switchViewTab('quota'));
  el('tab-usage')?.addEventListener('click', () => switchViewTab('usage'));
  el('tab-session')?.addEventListener('click', () => switchViewTab('session'));

  el('view-tabs')?.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const order = ['quota', 'usage', 'session'];
      const cur = order.indexOf(activeTab);
      const dir = e.key === 'ArrowRight' ? 1 : -1;
      const next = order[(cur + dir + order.length) % order.length];
      switchViewTab(next);
      el(`tab-${next}`)?.focus();
    }
  });

  document.addEventListener('keydown', (e) => {
    const isInput = document.activeElement &&
      ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName);
    if (isInput || e.metaKey || e.ctrlKey) return;

    if (e.key === '[' || e.key === ']') {
      e.preventDefault();
      const order = ['quota', 'usage', 'session'];
      const cur = order.indexOf(activeTab);
      const dir = e.key === ']' ? 1 : -1;
      switchViewTab(order[(cur + dir + order.length) % order.length]);
      return;
    }

    if (e.key.toLowerCase() === 'r') {
      refreshActiveTab();
      return;
    }

    if (activeTab === 'quota') {
      if (e.key === '0') { quotaFilter = 'all'; if (lastData) renderQuota(lastData); }
      else if (e.key === '1') { quotaFilter = 'gemini'; if (lastData) renderQuota(lastData); }
      else if (e.key === '2') { quotaFilter = 'claude'; if (lastData) renderQuota(lastData); }
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(pollingTimer);
      pollingTimer = null;
    } else if (activeTab === 'quota') {
      scheduleRefresh();
    }
    sessionController?.onVisibilityChange(document.hidden);
  });

  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (ev) => {
      let saved = null;
      try { saved = localStorage.getItem('agy_ui_theme'); } catch { /* ignore */ }
      if (!saved) {
        document.documentElement.setAttribute('data-ui-theme', ev.matches ? 'dark' : 'light');
        syncToggleLabels();
      }
    });
  } catch { /* ignore */ }

  /* ── Init ──────────────────────────────────────────────────────── */
  syncToggleLabels();
  setFooter('Stays on this computer');
  el('cards').innerHTML = '<div class="empty-msg">Loading quotas…</div>';
  fetchQuota();
  scheduleRefresh();
  setInterval(tickCountdowns, TICK_MS);
})();
