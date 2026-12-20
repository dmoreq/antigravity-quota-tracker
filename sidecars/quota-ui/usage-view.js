'use strict';

(function () {
  const WINDOWS = [
    { id: 'today', label: 'Today' },
    { id: '7d', label: 'Week' },
    { id: '30d', label: 'Month' },
    { id: 'all', label: 'All' },
  ];

  const DAY_SHORT_3 = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const HEAT_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const ACCT_TONES = ['is-blue', 'is-green', 'is-amber', 'is-violet'];

  function elNode(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function formatLocalIsoDay(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function buildSeries(win, byPeriod) {
    const arr = Array.isArray(byPeriod) ? byPeriod : [];
    const map = new Map();
    for (const p of arr) map.set(p.period, Number(p.total_tokens || 0));

    if (win === '7d') {
      const out = [];
      const today = new Date();
      for (let i = 6; i >= 0; i--) {
        const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
        const key = formatLocalIsoDay(d);
        out.push({ key, label: DAY_SHORT_3[d.getDay()], val: map.get(key) || 0, isLatest: i === 0 });
      }
      return { items: out, dense: false };
    }

    if (win === 'today') {
      const val = arr.reduce((sum, p) => sum + Number(p.total_tokens || 0), 0);
      return { items: [{ key: formatLocalIsoDay(new Date()), label: 'Today', val, isLatest: true }], dense: false };
    }

    const items = arr.map((p, idx) => ({
      key: p.period,
      label: String(p.period || '').length >= 10 ? String(p.period).slice(5) : String(p.period || ''),
      val: Number(p.total_tokens || 0),
      isLatest: idx === arr.length - 1,
    }));
    return { items, dense: items.length > 10 };
  }

  function modelDotClass(rawModel) {
    const lower = String(rawModel || '').toLowerCase();
    if (lower.includes('claude')) return 'fu-dot-claude';
    if (lower.includes('gemini') && lower.includes('flash')) return 'fu-dot-gemini-flash';
    if (lower.includes('gemini')) return 'fu-dot-gemini';
    return 'fu-dot-other';
  }

  function summarizeHeatmap(matrix) {
    let total = 0;
    const daySums = Array(7).fill(0);
    const blockSums = Array(6).fill(0); // 4-hour blocks: 00-04, 04-08, ...
    for (let d = 0; d < 7; d++) {
      for (let h = 0; h < 24; h++) {
        const v = Number(matrix[d]?.[h] || 0);
        total += v;
        daySums[d] += v;
        blockSums[Math.floor(h / 4)] += v;
      }
    }
    if (total <= 0) return null;
    let bestDay = 0;
    for (let d = 1; d < 7; d++) if (daySums[d] > daySums[bestDay]) bestDay = d;
    let bestBlock = 0;
    for (let b = 1; b < 6; b++) if (blockSums[b] > blockSums[bestBlock]) bestBlock = b;
    const hStart = String(bestBlock * 4).padStart(2, '0');
    const hEnd = String((bestBlock + 1) * 4).padStart(2, '0');
    const pct = Math.round((blockSums[bestBlock] / total) * 100);
    return {
      day: HEAT_DAYS[bestDay],
      range: `${hStart}:00–${hEnd}:00`,
      pct,
    };
  }

  window.QuotaUsageView = {
    mount(opts) {
      const ui = window.QuotaUI;
      const state = {
        opts,
        window: '7d',
        account: 'all',
        usd: false,
        activityView: 'days', // 'days' | 'hours'
        mounted: false,
        loading: false,
        data: null,
        pollTimer: null,
        reqEpoch: 0,
        refreshRetries: 0,
      };

      function getPeriodDays(win, data) {
        if (win === 'today') return 1;
        if (win === '7d') return 7;
        if (win === '30d') return 30;
        return Math.max(1, (data?.by_period || []).length * 7);
      }

      function renderActivityCard(data) {
        const isDays = state.activityView === 'days';
        const card = elNode('section', 'soft-card');
        const head = elNode('div', 'card-head-row');
        head.appendChild(elNode(
          'h2',
          'fu-card-title',
          isDays ? (state.window === 'all' ? 'Each week' : 'Each day') : 'When you work'
        ));

        const seg = elNode('div', 'seg-toggle');
        seg.setAttribute('role', 'group');
        seg.setAttribute('aria-label', 'Activity view');
        for (const [id, lbl] of [['days', 'Days'], ['hours', 'Hours']]) {
          const btn = elNode('button', 'seg-btn', lbl);
          btn.type = 'button';
          btn.setAttribute('aria-pressed', String(state.activityView === id));
          btn.addEventListener('click', () => {
            if (state.activityView !== id) {
              state.activityView = id;
              render();
            }
          });
          seg.appendChild(btn);
        }
        head.appendChild(seg);
        card.appendChild(head);

        if (isDays) {
          const { items, dense } = buildSeries(state.window, data.by_period);
          const maxVal = Math.max(1, ...items.map((it) => it.val));
          const barsWrap = elNode('div', `fu-bars${dense ? ' is-dense' : ''}`);
          barsWrap.setAttribute('role', 'img');
          barsWrap.setAttribute('aria-label', `Daily tokens across ${items.length} periods`);
          for (const it of items) {
            const bar = elNode('div', `fu-bar${it.isLatest ? ' is-latest' : ''}`);
            const pct = it.val > 0 ? Math.max(5, (it.val / maxVal) * 100) : 4;
            bar.style.height = `${pct.toFixed(1)}%`;
            bar.title = `${it.key}: ${ui.fmtTokens(it.val)} tokens`;
            barsWrap.appendChild(bar);
          }
          card.appendChild(barsWrap);

          const labelsWrap = elNode('div', `fu-bar-labels num${dense ? ' is-dense' : ''}`);
          if (dense && items.length > 2) {
            labelsWrap.appendChild(elNode('span', '', items[0].label));
            labelsWrap.appendChild(elNode('span', '', items[Math.floor(items.length / 2)].label));
            labelsWrap.appendChild(elNode('span', 'is-latest', items[items.length - 1].label));
          } else {
            for (const it of items) {
              labelsWrap.appendChild(elNode('span', `fu-bar-lbl${it.isLatest ? ' is-latest' : ''}`, it.label));
            }
          }
          card.appendChild(labelsWrap);
          return card;
        }

        // 7x24 Weekday x Hour Heatmap (last 4 weeks, local time)
        const matrix = Array.isArray(data.by_weekday_hour)
          ? data.by_weekday_hour
          : Array.from({ length: 7 }, () => Array(24).fill(0));
        let maxCell = 0;
        for (let d = 0; d < 7; d++) {
          for (let h = 0; h < 24; h++) {
            const v = Number(matrix[d]?.[h] || 0);
            if (v > maxCell) maxCell = v;
          }
        }

        const heat = elNode('div', 'fu-heat');
        heat.setAttribute('role', 'img');
        heat.setAttribute('aria-label', 'Token use by weekday and hour over the last 4 weeks');
        for (let d = 0; d < 7; d++) {
          const row = elNode('div', 'fu-heat-row');
          row.appendChild(elNode('span', 'fu-heat-day', HEAT_DAYS[d]));
          for (let h = 0; h < 24; h++) {
            const v = Number(matrix[d]?.[h] || 0);
            let lvl = 0;
            if (v > 0 && maxCell > 0) {
              const r = v / maxCell;
              if (r >= 0.75) lvl = 4;
              else if (r >= 0.45) lvl = 3;
              else if (r >= 0.2) lvl = 2;
              else lvl = 1;
            }
            const cell = elNode('span', `fu-heat-cell heat-${lvl}`);
            cell.title = `${HEAT_DAYS[d]} ${String(h).padStart(2, '0')}:00 · ${ui.fmtTokens(v)} tokens`;
            row.appendChild(cell);
          }
          heat.appendChild(row);
        }
        const axis = elNode('div', 'fu-heat-axis num');
        axis.appendChild(elNode('span', '', ''));
        for (const hr of ['00', '06', '12', '18']) {
          axis.appendChild(elNode('span', '', hr));
        }
        heat.appendChild(axis);
        card.appendChild(heat);

        const legend = elNode('div', 'fu-heat-legend');
        const ramp = elNode('span', 'fu-heat-ramp');
        ramp.appendChild(document.createTextNode('Less '));
        for (let i = 0; i <= 4; i++) {
          ramp.appendChild(elNode('span', `fu-heat-swatch heat-${i}`));
        }
        ramp.appendChild(document.createTextNode(' More'));
        legend.appendChild(ramp);
        legend.appendChild(elNode('span', '', 'last 4 weeks · local time'));
        card.appendChild(legend);

        const peak = summarizeHeatmap(matrix);
        const note = elNode('span', 'fu-heat-note');
        if (peak) {
          note.appendChild(document.createTextNode('Busiest around '));
          note.appendChild(elNode('b', '', `${peak.day}, ${peak.range}`));
          note.appendChild(document.createTextNode(` (${peak.pct}% of tokens in that block).`));
        } else {
          note.textContent = 'No hourly activity recorded in the last 4 weeks yet.';
        }
        card.appendChild(note);
        return card;
      }

      function render() {
        const root = state.opts.rootEl;
        if (!root) return;
        const prevScroll = root.scrollTop;
        clearNode(root);
        ui.setFooter('');

        if (state.loading && !state.data) {
          root.appendChild(elNode('div', 'empty-msg', 'Indexing local transcripts…'));
          return;
        }
        const data = state.data;
        if (!data) return;
        if (data.health?.refresh_status === 'disabled') {
          root.appendChild(elNode('div', 'empty-msg', 'Token usage tracking is disabled via kill-switch.'));
          return;
        }

        const wins = elNode('div', 'fq-pills');
        wins.setAttribute('role', 'group');
        wins.setAttribute('aria-label', 'Time window');
        for (const w of WINDOWS) {
          const btn = elNode('button', 'fq-pill fq-pill-win', w.label);
          btn.type = 'button';
          btn.setAttribute('aria-pressed', String(state.window === w.id));
          btn.addEventListener('click', () => {
            if (state.window !== w.id) {
              state.window = w.id;
              fetchUsage(false);
            }
          });
          wins.appendChild(btn);
        }
        root.appendChild(wins);

        const s = data.summary || {};
        const heroTitle = state.window === 'today'
          ? 'Today so far'
          : (state.window === '7d' ? 'This week' : (state.window === '30d' ? 'This month' : 'Since you started'));
        const hero = elNode('section', 'soft-hero soft-hero-violet');
        hero.appendChild(elNode('span', 'fu-hero-lbl', heroTitle));
        const valWrap = elNode('span', 'fu-hero-val num');
        valWrap.appendChild(document.createTextNode(`${ui.fmtTokens(s.total_tokens)} `));
        valWrap.appendChild(elNode('span', 'fu-hero-unit', 'tokens'));
        hero.appendChild(valWrap);
        const hitPct = s.cache_hit_pct;
        let hitCopy = 'No cached turns in this window yet.';
        if (hitPct != null) {
          const rounded = Math.round(hitPct);
          if (hitPct >= 80) hitCopy = `${rounded}% came straight from cache — nicely efficient.`;
          else if (hitPct >= 50) hitCopy = `${rounded}% from cache — steady reuse.`;
          else hitCopy = `${rounded}% from cache — mostly fresh context.`;
        }
        hero.appendChild(elNode('span', 'fu-hero-sub', hitCopy));
        root.appendChild(hero);

        const kpis = elNode('div', 'fu-kpis');
        const reqCard = elNode('div', 'fu-kpi');
        reqCard.appendChild(elNode('span', 'fu-kpi-lbl', 'Requests'));
        reqCard.appendChild(elNode('span', 'fu-kpi-val num', ui.fmtInt(s.request_count)));
        const avgPerDay = Math.round(Number(s.request_count || 0) / getPeriodDays(state.window, data));
        reqCard.appendChild(elNode('span', 'fu-kpi-sub', `about ${ui.fmtInt(avgPerDay)} a day`));
        kpis.appendChild(reqCard);

        const usdCard = elNode('div', 'fu-kpi');
        usdCard.appendChild(elNode('span', 'fu-kpi-lbl', 'Est. API value'));
        if (!state.usd) {
          usdCard.appendChild(elNode('span', 'fu-kpi-val is-off', 'Off'));
          const onBtn = elNode('button', 'fu-usd-btn', 'Turn on');
          onBtn.type = 'button';
          onBtn.addEventListener('click', () => {
            state.usd = true;
            fetchUsage(false);
          });
          usdCard.appendChild(onBtn);
        } else {
          let valTxt = '—';
          if (data.pricing?.override_status === 'invalid') valTxt = 'Err';
          else if (data.pricing?.total_usd != null) {
            valTxt = `${ui.fmtUsd(data.pricing.total_usd)}${data.pricing.is_partial ? '+' : ''}`;
          }
          usdCard.appendChild(elNode('span', 'fu-kpi-val num', valTxt));
          const offBtn = elNode('button', 'fu-usd-btn', 'Turn off');
          offBtn.type = 'button';
          offBtn.addEventListener('click', () => {
            state.usd = false;
            fetchUsage(false);
          });
          usdCard.appendChild(offBtn);
        }
        kpis.appendChild(usdCard);
        root.appendChild(kpis);

        root.appendChild(renderActivityCard(data));

        const models = data.by_model || [];
        if (models.length) {
          const card = elNode('section', 'soft-card');
          card.appendChild(elNode('h2', 'fu-card-title', 'Models you used'));
          for (const m of models) {
            const row = elNode('div', 'fu-model-row');
            row.appendChild(elNode('span', `fu-dot ${modelDotClass(m.model)}`));
            const meta = elNode('div', 'fu-model-meta');
            meta.appendChild(elNode('span', 'fu-model-name', ui.humanizeModel(m.model)));
            const cacheStr = m.cache_hit_pct != null ? `${Math.round(m.cache_hit_pct)}% from cache` : 'no cache data';
            meta.appendChild(elNode('span', 'fu-model-sub', cacheStr));
            row.appendChild(meta);
            row.appendChild(elNode('span', 'fu-model-tok num', ui.fmtTokens(m.total_tokens)));
            card.appendChild(row);
          }
          root.appendChild(card);
        }

        const accs = data.by_account || [];
        if (accs.length) {
          const card = elNode('section', 'soft-card');
          card.appendChild(elNode('h2', 'fu-card-title', 'By account'));
          const pills = elNode('div', 'fu-acct-pills');
          let toneIdx = 0;
          let hasUnassigned = false;
          for (const a of accs) {
            const isUn = a.account === 'unassigned';
            if (isUn) hasUnassigned = true;
            const toneCls = isUn ? 'is-muted' : ACCT_TONES[toneIdx++ % ACCT_TONES.length];
            const isSel = state.account === a.account;
            const label = isUn
              ? `not sure · ${ui.fmtTokens(a.total_tokens)}`
              : `${ui.shortEmail(a.account)} · ${ui.fmtTokens(a.total_tokens)}`;
            const pill = elNode('button', `fu-acct-pill ${toneCls}${isSel ? ' is-selected' : ''}`, label);
            pill.type = 'button';
            pill.addEventListener('click', () => {
              state.account = isSel ? 'all' : a.account;
              fetchUsage(false);
            });
            pills.appendChild(pill);
          }
          card.appendChild(pills);
          if (hasUnassigned) {
            card.appendChild(elNode(
              'span',
              'fu-acct-note',
              '“Not sure” is older chats from before tracking started, or turns while Antigravity wasn’t answering.'
            ));
          }
          root.appendChild(card);
        }

        if (prevScroll > 0) root.scrollTop = prevScroll;
      }

      async function fetchUsage(forceRefresh) {
        const myEpoch = ++state.reqEpoch;
        state.loading = true;
        if (!state.data) render();

        try {
          const params = new URLSearchParams({
            window: state.window,
            account: state.account,
            source: 'all',
            project: 'all',
            usd: state.usd ? '1' : '0',
            refresh: forceRefresh ? '1' : '0',
          });
          const fetchFn = window.sidecar?.fetch || window.fetch;
          const res = await fetchFn(`/api/usage?${params.toString()}`, {
            cache: 'no-store',
            headers: { 'X-Quota-Ui-Token': state.opts.getToken() },
          });
          if (myEpoch !== state.reqEpoch || !state.mounted) return;
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          if (myEpoch !== state.reqEpoch || !state.mounted) return;
          state.data = data;
          if (data.pricing?.override_status === 'invalid') {
            state.opts.showError(`Invalid ~/.antigravity_pricing_override.json: ${data.pricing.override_error}`);
          } else if (data.health?.refresh_status === 'error') {
            state.opts.showError(`Index refresh warning: ${data.health.refresh_error_code || 'error'}`);
          } else {
            state.opts.clearError();
          }
          render();

          clearTimeout(state.pollTimer);
          state.pollTimer = null;
          if (data.health?.refresh_status === 'refreshing' && state.mounted) {
            state.refreshRetries += 1;
            if (state.refreshRetries <= 3) {
              state.pollTimer = setTimeout(() => {
                state.pollTimer = null;
                if (state.mounted) fetchUsage(false);
              }, 800);
            }
          } else {
            state.refreshRetries = 0;
          }
        } catch (err) {
          if (myEpoch !== state.reqEpoch || !state.mounted) return;
          state.opts.showError(`Usage unavailable (${err.message})`);
        } finally {
          if (myEpoch === state.reqEpoch) {
            state.loading = false;
            if (!state.data) render();
          }
        }
      }

      return {
        mount() {
          state.mounted = true;
          fetchUsage(false);
        },
        unmount() {
          state.mounted = false;
          clearTimeout(state.pollTimer);
          state.pollTimer = null;
        },
        refresh(force = false) {
          if (state.mounted) fetchUsage(force);
        },
      };
    },
  };
})();
