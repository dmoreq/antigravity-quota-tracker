'use strict';

(function () {
  const WINDOWS = [
    { id: 'today', label: '1d' },
    { id: '7d', label: '7d' },
    { id: '30d', label: '30d' },
    { id: 'all', label: 'All' },
  ];
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function fmtTokens(n) {
    const num = Number(n || 0);
    if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(2)}B`;
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
    if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
    return String(Math.round(num));
  }

  function fmtAxisTokens(n) {
    const num = Number(n || 0);
    if (num <= 0) return '0';
    if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
    if (num >= 1_000) return `${(num / 1_000).toFixed(num >= 10_000 ? 0 : 1).replace(/\.0$/, '')}K`;
    return String(Math.round(num));
  }

  function fmtPeriodLabel(period, isAll, multiYear) {
    const str = String(period || '');
    if (isAll) {
      const m = /^(\d{4})-(W\d{2})$/.exec(str);
      if (m) return multiYear ? `${m[1].slice(2)}-${m[2]}` : m[2];
    }
    return str.length >= 10 ? str.slice(5) : str;
  }

  function fmtUsd(v) {
    const num = Number(v || 0);
    if (num >= 100) return `$${num.toFixed(0)}`;
    if (num >= 1) return `$${num.toFixed(2)}`;
    if (num >= 0.01) return `$${num.toFixed(3)}`;
    return `$${num.toFixed(4)}`;
  }

  function elNode(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function svgEl(tag, attrs = {}, text = null) {
    const n = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) n.setAttribute(k, String(v));
    }
    if (text !== null) n.textContent = String(text);
    return n;
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function computeDeltaInfo(curr, prev, { isPts = false, lowerIsBetter = false } = {}) {
    if (prev === null || prev === undefined) return null;
    if (isPts) {
      if (curr === null || curr === undefined) return null;
      const diff = Math.round((curr - prev) * 10) / 10;
      const sign = diff > 0 ? '+' : '';
      return {
        text: `${sign}${diff.toFixed(1)} pts`,
        cls: diff === 0 ? 'is-flat' : (diff > 0 ? 'is-up' : 'is-down'),
      };
    }
    if (prev === 0 && curr === 0) return null;
    if (prev < 5) {
      return { text: `was ${fmtTokens(prev)}`, cls: 'is-flat' };
    }
    const pct = ((curr - prev) / prev) * 100;
    const sign = pct > 0 ? '+' : '';
    const favorable = lowerIsBetter ? pct < 0 : pct > 0;
    const cls = Math.abs(pct) < 1 ? 'is-flat' : (favorable ? 'is-up' : 'is-down');
    return { text: `${sign}${pct.toFixed(0)}%`, cls };
  }

  window.QuotaUsageView = {
    mount(opts) {
      const state = {
        opts,
        window: '7d',
        account: 'all',
        source: 'all',
        project: 'all',
        breakdownTab: 'models',
        expandedModel: null,
        customSessionId: null,
        usd: true,
        chartMode: 'tokens',
        selectedPeriod: null,
        mounted: false,
        loading: false,
        data: null,
        pollTimer: null,
        tooltipEl: null,
        chartRenderers: [],
        resizeObserver: null,
        resizeRaf: null,
      };

      function ensureResizeObserver() {
        if (state.resizeObserver || typeof ResizeObserver === 'undefined' || !state.opts.rootEl) return;
        state.resizeObserver = new ResizeObserver(() => {
          if (state.resizeRaf) cancelAnimationFrame(state.resizeRaf);
          state.resizeRaf = requestAnimationFrame(() => {
            state.resizeRaf = null;
            for (const entry of state.chartRenderers) {
              const w = Math.floor(entry.slot.clientWidth);
              if (w >= 200 && Math.abs(w - Number(entry.slot.dataset.chartW || 0)) >= 4) {
                entry.slot.dataset.chartW = String(w);
                clearNode(entry.slot);
                entry.slot.appendChild(entry.build(w));
              }
            }
          });
        });
        state.resizeObserver.observe(state.opts.rootEl);
      }

      function ensureTooltip() {
        if (!state.tooltipEl) {
          let tip = document.getElementById('usage-chart-tooltip');
          if (!tip) {
            tip = elNode('div', 'sess-tooltip');
            tip.id = 'usage-chart-tooltip';
            document.body.appendChild(tip);
          }
          state.tooltipEl = tip;
        }
        return state.tooltipEl;
      }

      function hideTooltip() {
        if (state.tooltipEl) state.tooltipEl.style.display = 'none';
      }

      function showPeriodTooltip(e, p) {
        const tip = ensureTooltip();
        clearNode(tip);
        tip.appendChild(elNode('div', 'sess-tt-head', p.period));
        const rows = [
          ['Total', fmtTokens(p.total_tokens)],
          ['New In', fmtTokens(p.input_tokens)],
          ['Cache Read', fmtTokens(p.cache_read_tokens)],
          ['Output', fmtTokens(p.output_tokens)],
          ['Cache Hit', p.cache_hit_pct !== null ? `${p.cache_hit_pct.toFixed(1)}%` : '—'],
          ['Requests', String(p.request_count || 0)],
        ];
        if (state.usd && p.usd !== null && p.usd !== undefined) {
          rows.push(['Est. USD', fmtUsd(p.usd)]);
        }
        for (const [k, v] of rows) {
          const r = elNode('div', 'sess-tt-row');
          r.appendChild(elNode('span', '', k));
          r.appendChild(elNode('strong', '', v));
          tip.appendChild(r);
        }
        tip.style.display = 'block';
        const tw = tip.offsetWidth || 200;
        const th = tip.offsetHeight || 140;
        const left = e.clientX + 12 + tw > window.innerWidth
          ? Math.max(6, e.clientX - tw - 10)
          : e.clientX + 12;
        const top = Math.max(6, Math.min(window.innerHeight - th - 8, e.clientY + 12));
        tip.style.left = `${left}px`;
        tip.style.top = `${top}px`;
      }

      function exportCsv() {
        const data = state.data;
        if (!data) return;
        const periods = data.by_period || [];
        const head = ['period', 'input_tokens', 'cache_read_tokens', 'output_tokens', 'total_tokens', 'request_count', 'cache_hit_pct', 'est_usd'];
        const rows = periods.map((p) => [
          p.period, p.input_tokens, p.cache_read_tokens, p.output_tokens,
          p.total_tokens, p.request_count, p.cache_hit_pct ?? '',
          p.usd !== null && p.usd !== undefined ? p.usd.toFixed(4) : '',
        ].join(','));
        const blob = new Blob([`\uFEFF${[head.join(','), ...rows].join('\n')}`], { type: 'text/csv;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `usage-${state.window}.csv`;
        a.click();
        URL.revokeObjectURL(a.href);
      }

      function buildActivitySvg(periods, width) {
        const W = Math.max(220, Math.floor(width || 310));
        const H = 156;
        const useUsd = state.chartMode === 'usd' && state.usd;
        const padL = 54;
        const padR = useUsd ? 14 : 34;
        const padT = 16;
        const padB = 24;
        const plotW = W - padL - padR;
        const plotH = H - padT - padB;
        const maxVal = useUsd
          ? Math.max(0.0001, ...periods.map((p) => Number(p.usd || 0)))
          : Math.max(1, ...periods.map((p) => Number(p.total_tokens || 0)));

        const svg = svgEl('svg', {
          class: 'sess-chart-svg',
          width: W,
          height: H,
          viewBox: `0 0 ${W} ${H}`,
          role: 'img',
          'aria-label': `${state.window === 'all' ? 'Weekly' : 'Daily'} ${useUsd ? 'estimated USD' : 'token usage and cache hit rate'} trend`,
        });

        for (let i = 0; i <= 3; i++) {
          const r = i / 3;
          const y = padT + plotH - r * plotH;
          svg.appendChild(svgEl('line', {
            x1: padL, y1: y.toFixed(1), x2: W - padR, y2: y.toFixed(1),
            stroke: 'var(--border)', 'stroke-dasharray': '3,3',
          }));
          svg.appendChild(svgEl('text', {
            x: padL - 6, y: (y + 4).toFixed(1),
            'text-anchor': 'end', fill: 'var(--fg-muted)', 'font-size': '11',
            class: 'sess-num', 'aria-hidden': 'true',
          }, useUsd ? fmtUsd(maxVal * r) : fmtAxisTokens(maxVal * r)));
        }

        if (!useUsd) {
          for (const [r, lbl] of [[0, '0%'], [0.5, '50%'], [1, '100%']]) {
            const y = padT + plotH - r * plotH;
            svg.appendChild(svgEl('text', {
              x: W - padR + 5, y: (y + 4).toFixed(1),
              'text-anchor': 'start', fill: 'var(--fg-muted)', 'font-size': '11',
              class: 'sess-num', 'aria-hidden': 'true',
            }, lbl));
          }
        }

        const n = periods.length;
        const slotW = plotW / Math.max(n, 1);
        const barW = slotW <= 2.5
          ? Math.max(1, slotW * 0.85)
          : Math.min(24, Math.max(1.5, slotW * 0.65));

        const isAll = state.window === 'all';
        const years = new Set(periods.map((p) => String(p.period || '').slice(0, 4)));
        const multiYear = years.size > 1;
        const labels = periods.map((p) => fmtPeriodLabel(p.period, isAll, multiYear));
        const maxChars = Math.max(1, ...labels.map((s) => s.length));
        const estLblW = maxChars * 6.8 + 10;
        const minGap = Math.max(44, estLblW);
        const maxLabels = Math.max(2, Math.floor(plotW / minGap));
        const lblStep = Math.max(1, Math.ceil(n / maxLabels));
        const hitPts = [];

        periods.forEach((p, idx) => {
          const cx = padL + idx * slotW + slotW / 2;
          let curY = padT + plotH;

          if (useUsd) {
            const val = Number(p.usd || 0);
            if (val > 0) {
              const h = Math.min(plotH, Math.max(2, (val / maxVal) * plotH));
              curY -= h;
              svg.appendChild(svgEl('rect', {
                x: (cx - barW / 2).toFixed(1), y: curY.toFixed(1),
                width: barW.toFixed(1), height: h.toFixed(1),
                fill: 'var(--c-ok)', rx: '1.2',
              }));
            }
          } else {
            const rawSegs = [
              [Number(p.cache_read_tokens || 0), 'var(--c-ok)'],
              [Number(p.input_tokens || 0), 'var(--c-active)'],
              [Number(p.output_tokens || 0), 'var(--c-warn)'],
            ].filter(([val]) => val > 0);
            const heights = rawSegs.map(([val]) => Math.max(1.2, (val / maxVal) * plotH));
            const sumH = heights.reduce((a, b) => a + b, 0);
            const scale = sumH > plotH ? plotH / sumH : 1;

            rawSegs.forEach(([, col], sIdx) => {
              const h = heights[sIdx] * scale;
              curY -= h;
              svg.appendChild(svgEl('rect', {
                x: (cx - barW / 2).toFixed(1), y: curY.toFixed(1),
                width: barW.toFixed(1), height: h.toFixed(1),
                fill: col, rx: '1.2',
              }));
            });
            if (p.cache_hit_pct !== null && p.cache_hit_pct !== undefined) {
              const cyHit = padT + plotH - (Math.min(100, Math.max(0, p.cache_hit_pct)) / 100) * plotH;
              hitPts.push(`${cx.toFixed(1)},${cyHit.toFixed(1)}`);
            }
          }

          if (state.selectedPeriod === p.period) {
            svg.appendChild(svgEl('rect', {
              x: (cx - barW / 2 - 1.5).toFixed(1), y: padT,
              width: (barW + 3).toFixed(1), height: plotH,
              rx: '2', fill: 'none', stroke: 'var(--fg)', 'stroke-width': '1.2',
            }));
          }

          const showLbl = idx === 0
            || (n > 1 && idx === n - 1)
            || (idx % lblStep === 0 && idx * slotW >= minGap * 0.85 && (n - 1 - idx) * slotW >= minGap * 0.85);
          if (showLbl) {
            const lbl = labels[idx];
            let lx = cx;
            let anchor = 'middle';
            if (cx - estLblW / 2 < padL) {
              lx = padL;
              anchor = 'start';
            } else if (cx + estLblW / 2 > W - padR) {
              lx = W - padR;
              anchor = 'end';
            }
            svg.appendChild(svgEl('text', {
              x: lx.toFixed(1), y: H - 6,
              'text-anchor': anchor, fill: 'var(--fg-muted)', 'font-size': '11',
              class: 'sess-num', 'aria-hidden': 'true',
            }, lbl));
          }

          const hit = svgEl('rect', {
            class: 'sess-chart-hit',
            x: (padL + idx * slotW).toFixed(1), y: padT,
            width: Math.max(1, slotW).toFixed(1), height: plotH,
            fill: 'transparent',
          });
          hit.addEventListener('mousemove', (e) => showPeriodTooltip(e, p));
          hit.addEventListener('mouseleave', hideTooltip);
          hit.addEventListener('click', () => {
            state.selectedPeriod = state.selectedPeriod === p.period ? null : p.period;
            render();
          });
          svg.appendChild(hit);
        });

        if (!useUsd && hitPts.length > 1) {
          svg.appendChild(svgEl('polyline', {
            fill: 'none', stroke: 'var(--fg)', 'stroke-width': '1.5',
            'stroke-dasharray': '4,3', opacity: '0.8',
            points: hitPts.join(' '), 'pointer-events': 'none',
          }));
        }
        return svg;
      }

      function buildInlineModelDetail(modelRow, data) {
        const wrap = elNode('div', 'usage-inline-detail');
        const grid = elNode('div', 'usage-inline-grid');
        const dTok = modelRow.sources?.desktop
          ? (modelRow.sources.desktop.input_tokens || 0) + (modelRow.sources.desktop.cache_read_tokens || 0) + (modelRow.sources.desktop.output_tokens || 0)
          : 0;
        const cTok = modelRow.sources?.cli
          ? (modelRow.sources.cli.input_tokens || 0) + (modelRow.sources.cli.cache_read_tokens || 0) + (modelRow.sources.cli.output_tokens || 0)
          : 0;
        const items = [
          ['New Input', fmtTokens(modelRow.input_tokens)],
          ['Cache Read', fmtTokens(modelRow.cache_read_tokens)],
          ['Output', fmtTokens(modelRow.output_tokens)],
          ['Requests', String(modelRow.request_count || 0)],
          ['Desktop', fmtTokens(dTok)],
          ['CLI', fmtTokens(cTok)],
        ];
        if (data.pricing?.enabled) {
          items.push(['Est. USD', modelRow.usd !== null ? fmtUsd(modelRow.usd) : '—']);
        }
        for (const [k, v] of items) {
          const item = elNode('div', 'usage-inline-item');
          item.appendChild(elNode('span', '', k));
          item.appendChild(elNode('span', '', v));
          grid.appendChild(item);
        }
        wrap.appendChild(grid);
        return wrap;
      }

      function render() {
        const root = state.opts.rootEl;
        if (!root) return;
        state.chartRenderers = [];
        clearNode(root);

        // Compact single-row filter bar
        const bar = elNode('div', 'usage-bar');
        const winSel = elNode('select', 'usage-select');
        winSel.setAttribute('aria-label', 'Time window');
        for (const w of WINDOWS) {
          const opt = elNode('option', '', w.label);
          opt.value = w.id;
          if (state.window === w.id) opt.selected = true;
          winSel.appendChild(opt);
        }
        if (state.window === 'session') {
          const opt = elNode('option', '', 'Session');
          opt.value = 'session';
          opt.selected = true;
          winSel.appendChild(opt);
        }
        winSel.value = state.window;
        winSel.addEventListener('change', () => {
          state.window = winSel.value;
          state.selectedPeriod = null;
          if (state.window !== 'session') state.customSessionId = null;
          fetchUsage(false);
        });
        bar.appendChild(winSel);

        const controls = elNode('div', 'usage-controls');
        const accSel = elNode('select', 'usage-select');
        accSel.setAttribute('aria-label', 'Filter account');
        const accounts = [...(state.data?.accounts_available || ['all'])];
        if (state.account !== 'all' && !accounts.includes(state.account)) {
          accounts.push(state.account);
        }
        for (const acc of accounts) {
          const opt = elNode('option', '', acc === 'all' ? 'All Accts' : (acc === 'unassigned' ? 'Unassigned' : acc));
          opt.value = acc;
          if (acc === state.account) opt.selected = true;
          accSel.appendChild(opt);
        }
        accSel.value = state.account;
        accSel.addEventListener('change', () => {
          state.account = accSel.value;
          fetchUsage(false);
        });
        controls.appendChild(accSel);

        const srcSel = elNode('select', 'usage-select');
        srcSel.setAttribute('aria-label', 'Filter source');
        for (const [val, lbl] of [['all', 'All Src'], ['desktop', 'Desktop'], ['cli', 'CLI']]) {
          const opt = elNode('option', '', lbl);
          opt.value = val;
          if (val === state.source) opt.selected = true;
          srcSel.appendChild(opt);
        }
        srcSel.value = state.source;
        srcSel.addEventListener('change', () => {
          state.source = srcSel.value;
          fetchUsage(false);
        });
        controls.appendChild(srcSel);

        const usdBtn = elNode('button', `tab-btn usd-toggle${state.usd ? ' active' : ''}`, 'USD');
        usdBtn.type = 'button';
        usdBtn.setAttribute('aria-pressed', String(state.usd));
        usdBtn.title = 'Toggle offline Est. API-Equivalent USD';
        usdBtn.addEventListener('click', () => {
          state.usd = !state.usd;
          if (!state.usd) state.chartMode = 'tokens';
          fetchUsage(false);
        });
        controls.appendChild(usdBtn);

        const csvBtn = elNode('button', 'tab-btn', 'CSV');
        csvBtn.type = 'button';
        csvBtn.title = 'Export period usage to CSV';
        csvBtn.addEventListener('click', exportCsv);
        controls.appendChild(csvBtn);

        bar.appendChild(controls);
        root.appendChild(bar);

        if (state.loading && !state.data) {
          root.appendChild(elNode('div', 'empty-msg', 'Indexing local transcripts (first scan)...'));
          return;
        }

        const data = state.data;
        if (!data) return;

        if (data.health?.refresh_status === 'disabled') {
          root.appendChild(elNode('div', 'empty-msg', 'Token usage tracking is disabled via kill-switch.'));
          return;
        }

        // Active Project / Session filter pills
        if (state.project !== 'all') {
          const projPill = elNode('div', 'usage-session-pill', `Project: ${state.project} (click to clear)`);
          projPill.style.cursor = 'pointer';
          projPill.addEventListener('click', () => {
            state.project = 'all';
            fetchUsage(false);
          });
          root.appendChild(projPill);
        }

        // 2x2 Analytics KPI Strip with Period-over-Period Deltas
        const s = data.summary || {};
        const prev = data.previous_summary || null;
        const avgTokPerReq = s.request_count > 0 ? Math.round((s.total_tokens || 0) / s.request_count) : 0;

        let fourthLabel = 'Output';
        let fourthVal = fmtTokens(s.output_tokens);
        let fourthSub = s.input_tokens > 0 ? `Out ${(s.output_tokens / Math.max(1, s.total_tokens) * 100).toFixed(1)}%` : null;
        let fourthDelta = null;

        if (state.usd) {
          fourthLabel = 'Est. Value';
          if (data.pricing?.override_status === 'invalid') fourthVal = 'Err';
          else if (data.pricing?.total_usd !== null && data.pricing?.total_usd !== undefined) {
            fourthVal = `${fmtUsd(data.pricing.total_usd)}${data.pricing.is_partial ? '+' : ''}`;
          } else {
            fourthVal = '—';
          }
          if (data.pricing?.total_cache_saved_usd > 0) {
            fourthSub = `+${fmtUsd(data.pricing.total_cache_saved_usd)} cache saved`;
          }
        } else {
          fourthDelta = prev ? computeDeltaInfo(s.output_tokens, prev.output_tokens) : null;
        }

        const kpiSpecs = [
          {
            label: 'Total Tokens',
            value: fmtTokens(s.total_tokens),
            delta: prev ? computeDeltaInfo(s.total_tokens, prev.total_tokens) : null,
            sub: prev ? `vs prev ${state.window}` : null,
          },
          {
            label: 'Cache Hit',
            value: s.cache_hit_pct !== null && s.cache_hit_pct !== undefined ? `${s.cache_hit_pct.toFixed(1)}%` : '—',
            delta: prev ? computeDeltaInfo(s.cache_hit_pct, prev.cache_hit_pct, { isPts: true }) : null,
            sub: s.cache_hit_pct !== null && s.cache_hit_pct < 50 && (s.total_tokens || 0) > 10_000 ? 'Low cache efficiency' : null,
            warn: s.cache_hit_pct !== null && s.cache_hit_pct < 50 && (s.total_tokens || 0) > 10_000,
          },
          {
            label: 'Requests',
            value: String(s.request_count || 0),
            delta: prev ? computeDeltaInfo(s.request_count, prev.request_count) : null,
            sub: avgTokPerReq > 0 ? `${fmtTokens(avgTokPerReq)}/req` : null,
          },
          {
            label: fourthLabel,
            value: fourthVal,
            delta: fourthDelta,
            sub: fourthSub,
          },
        ];

        const kpis = elNode('div', 'kpi-grid');
        for (const kpi of kpiSpecs) {
          const card = elNode('div', 'kpi-card');
          card.appendChild(elNode('div', 'kpi-label', kpi.label));
          const valRow = elNode('div', 'kpi-val-row');
          const valEl = elNode('span', `kpi-value${kpi.warn ? ' is-warn' : ''}`, kpi.value);
          valRow.appendChild(valEl);
          if (kpi.delta) {
            valRow.appendChild(elNode('span', `kpi-delta ${kpi.delta.cls}`, kpi.delta.text));
          }
          card.appendChild(valRow);
          if (kpi.sub) {
            card.appendChild(elNode('div', `kpi-sub${kpi.warn ? ' is-warn' : ''}`, kpi.sub));
          }
          kpis.appendChild(card);
        }
        root.appendChild(kpis);

        // Token Composition Strip (Input / Cache Read / Output)
        const totalTok = Number(s.total_tokens || 0);
        if (totalTok > 0) {
          const inPct = Math.round(((s.input_tokens || 0) / totalTok) * 1000) / 10;
          const crPct = Math.round(((s.cache_read_tokens || 0) / totalTok) * 1000) / 10;
          const outPct = Math.max(0, Math.round((100 - inPct - crPct) * 10) / 10);

          const compWrap = elNode('div', 'comp-wrap');
          const compBar = elNode('div', 'comp-bar');
          compBar.setAttribute('aria-label', `New Input ${inPct}%, Cache Read ${crPct}%, Output ${outPct}%`);
          const segIn = elNode('div', 'comp-seg comp-in');
          segIn.style.width = `${inPct}%`;
          const segCr = elNode('div', 'comp-seg comp-cr');
          segCr.style.width = `${crPct}%`;
          const segOut = elNode('div', 'comp-seg comp-out');
          segOut.style.width = `${outPct}%`;
          compBar.appendChild(segIn);
          compBar.appendChild(segCr);
          compBar.appendChild(segOut);
          compWrap.appendChild(compBar);

          const legend = elNode('div', 'comp-legend');
          for (const [cls, lbl, val] of [
            ['comp-in', 'New', fmtTokens(s.input_tokens)],
            ['comp-cr', 'Cache', fmtTokens(s.cache_read_tokens)],
            ['comp-out', 'Out', fmtTokens(s.output_tokens)],
          ]) {
            const item = elNode('span', 'comp-item');
            item.appendChild(elNode('span', `comp-dot ${cls}`));
            item.appendChild(document.createTextNode(`${lbl} ${val}`));
            legend.appendChild(item);
          }
          compWrap.appendChild(legend);
          root.appendChild(compWrap);
        }

        // Interactive SVG Activity Chart (skip redundant 1-bar chart in 1d view)
        const showActivityChart = data.by_period && data.by_period.length > 0
          && !(state.window === 'today' && data.by_period.length <= 1);
        if (showActivityChart) {
          const chartBox = elNode('div', 'sess-chart-box');
          const chartHdr = elNode('div', 'sess-chart-hdr');
          chartHdr.appendChild(elNode('span', 'sess-chart-title', state.window === 'all' ? 'Weekly Trend' : 'Daily Trend'));
          if (state.usd) {
            const modeWrap = elNode('div', 'usage-chart-modes');
            for (const [mId, mLbl] of [['tokens', 'Tokens'], ['usd', 'USD']]) {
              const btn = elNode('button', `tab-btn usage-mode-btn${state.chartMode === mId ? ' active' : ''}`, mLbl);
              btn.type = 'button';
              btn.addEventListener('click', () => {
                if (state.chartMode !== mId) {
                  state.chartMode = mId;
                  render();
                }
              });
              modeWrap.appendChild(btn);
            }
            chartHdr.appendChild(modeWrap);
          }
          chartBox.appendChild(chartHdr);

          const useUsdMode = state.chartMode === 'usd' && state.usd;
          const legend = elNode('div', 'sess-chart-legend');
          if (useUsdMode) {
            const item = elNode('span', 'comp-item');
            item.appendChild(elNode('span', 'comp-dot comp-cr'));
            item.appendChild(document.createTextNode('Est. USD'));
            legend.appendChild(item);
          } else {
            for (const [cls, lbl] of [['comp-cr', 'Cache'], ['comp-in', 'New'], ['comp-out', 'Out']]) {
              const item = elNode('span', 'comp-item');
              item.appendChild(elNode('span', `comp-dot ${cls}`));
              item.appendChild(document.createTextNode(lbl));
              legend.appendChild(item);
            }
            const hitItem = elNode('span', 'comp-item');
            hitItem.appendChild(elNode('span', 'legend-line is-dashed is-hit'));
            hitItem.appendChild(document.createTextNode('Cache Hit %'));
            legend.appendChild(hitItem);
          }
          chartBox.appendChild(legend);

          const slot = elNode('div', 'sess-chart-slot');
          chartBox.appendChild(slot);
          root.appendChild(chartBox);

          const slotW = Math.max(220, Math.floor(slot.clientWidth) || 310);
          slot.dataset.chartW = String(slotW);
          slot.appendChild(buildActivitySvg(data.by_period, slotW));
          state.chartRenderers.push({
            slot,
            build: (w) => buildActivitySvg(data.by_period, w),
          });

          if (state.selectedPeriod) {
            const selP = data.by_period.find((p) => p.period === state.selectedPeriod);
            if (selP) {
              const pInfo = elNode(
                'div',
                'usage-period-pin sess-num',
                `${selP.period}: ${fmtTokens(selP.total_tokens)} tok · ${selP.cache_hit_pct !== null ? `${selP.cache_hit_pct.toFixed(1)}% hit` : '—'} · ${selP.request_count} reqs${state.usd && selP.usd != null ? ` · ${fmtUsd(selP.usd)}` : ''}`
              );
              chartBox.appendChild(pInfo);
            }
          }
        }

        const models = data.by_model || [];
        const accRows = data.by_account || [];
        const projRows = data.by_project || [];
        const sessRows = data.by_session || [];
        const activeRows = state.breakdownTab === 'accounts'
          ? accRows
          : (state.breakdownTab === 'projects'
            ? projRows
            : (state.breakdownTab === 'sessions' ? sessRows : models));

        if (models.length === 0 && accRows.length === 0 && projRows.length === 0 && sessRows.length === 0) {
          const empty = elNode('div', 'empty-msg');
          const emptyText = state.account !== 'all' && state.account !== 'unassigned'
            ? `No tokens attributed to ${state.account} in this window yet.`
            : 'No token usage matched the selected filters.';
          empty.appendChild(elNode('div', '', emptyText));
          if (state.window === 'today' || state.account !== 'all' || state.source !== 'all' || state.project !== 'all') {
            const resetBtn = elNode('button', 'tab-btn active usage-reset-btn', 'Reset filters');
            resetBtn.type = 'button';
            resetBtn.addEventListener('click', () => {
              state.window = '7d';
              state.account = 'all';
              state.source = 'all';
              state.project = 'all';
              state.customSessionId = null;
              fetchUsage(false);
            });
            empty.appendChild(resetBtn);
          }
          root.appendChild(empty);
        } else {
          const bdTabs = elNode('div', 'usage-breakdown-tabs');
          bdTabs.setAttribute('role', 'tablist');
          bdTabs.setAttribute('aria-label', 'Breakdown dimension');
          for (const [id, lbl, count] of [
            ['models', 'Models', models.length],
            ['accounts', 'Accounts', accRows.length],
            ['projects', 'Projects', projRows.length],
            ['sessions', 'Sessions', sessRows.length],
          ]) {
            const btn = elNode('button', `tab-btn${state.breakdownTab === id ? ' active' : ''}`, `${lbl} (${count})`);
            btn.type = 'button';
            btn.setAttribute('role', 'tab');
            btn.setAttribute('aria-selected', String(state.breakdownTab === id));
            btn.addEventListener('click', () => {
              if (state.breakdownTab !== id) {
                state.breakdownTab = id;
                render();
              }
            });
            bdTabs.appendChild(btn);
          }
          root.appendChild(bdTabs);

          if (activeRows.length === 0) {
            const msg = state.breakdownTab === 'sessions' && state.window === 'all'
              ? 'Hot sessions (<=32d) empty for current filters.'
              : 'No rows for this breakdown.';
            root.appendChild(elNode('div', 'empty-msg', msg));
          } else {
            const list = elNode('div', 'usage-model-list');
            for (const row of activeRows) {
              const rowWrap = elNode('div', 'usage-row-wrap');
              const isSelected = (state.breakdownTab === 'accounts' && state.account === row.account) ||
                (state.breakdownTab === 'projects' && state.project === row.project) ||
                (state.breakdownTab === 'models' && state.expandedModel === row.model);
              const item = elNode('button', `usage-model-row${isSelected ? ' is-active' : ''}`);
              item.type = 'button';

              const content = elNode('span', 'usage-model-content');
              const nameWrap = elNode('span', 'usage-model-name');
              if (state.breakdownTab === 'accounts') {
                nameWrap.textContent = row.account === 'unassigned' ? 'Unassigned (pre-hook)' : row.account;
              } else if (state.breakdownTab === 'projects') {
                nameWrap.textContent = row.project === 'unassigned' ? 'Unassigned (no workspace)' : row.project;
              } else if (state.breakdownTab === 'sessions') {
                const shortSid = row.session_id.length > 10 ? `${row.session_id.slice(0, 10)}…` : row.session_id;
                nameWrap.textContent = `${shortSid} `;
                nameWrap.appendChild(elNode('span', 'usage-badge', row.source));
                if (row.project && row.project !== 'unassigned') {
                  nameWrap.appendChild(elNode('span', 'sess-tool-tag', row.project));
                }
              } else {
                nameWrap.textContent = row.model;
              }

              const lowCache = row.cache_hit_pct !== null && row.cache_hit_pct < 50 &&
                ((row.input_tokens || 0) + (row.cache_read_tokens || 0)) >= 10_000;
              if (lowCache) {
                nameWrap.appendChild(elNode('span', 'usage-anom-badge', 'Low cache'));
              }
              content.appendChild(nameWrap);

              const hitStr = row.cache_hit_pct !== null ? `${row.cache_hit_pct.toFixed(0)}%` : '—';
              const rightText = state.breakdownTab === 'models' && state.usd && row.usd !== null
                ? `${fmtTokens(row.total_tokens)} · ${hitStr} · ${fmtUsd(row.usd)}`
                : `${fmtTokens(row.total_tokens)} · ${hitStr}`;
              content.appendChild(elNode('span', 'usage-model-val', rightText));
              item.appendChild(content);

              const sharePct = totalTok > 0 ? Math.max(2, Math.round((row.total_tokens / totalTok) * 100)) : 0;
              const track = elNode('span', 'bar-track');
              const fill = elNode('span', `bar-fill ${lowCache ? 'bar-warn' : 'bar-ok'}`);
              fill.style.width = `${sharePct}%`;
              fill.style.display = 'block';
              track.appendChild(fill);
              item.appendChild(track);

              item.addEventListener('click', () => {
                if (state.breakdownTab === 'accounts') {
                  state.account = state.account === row.account ? 'all' : row.account;
                  fetchUsage(false);
                } else if (state.breakdownTab === 'projects') {
                  state.project = state.project === row.project ? 'all' : row.project;
                  fetchUsage(false);
                } else if (state.breakdownTab === 'sessions') {
                  if (typeof state.opts.onOpenSession === 'function') {
                    state.opts.onOpenSession(row.session_id);
                  } else {
                    state.customSessionId = row.session_id;
                    state.window = 'session';
                    state.breakdownTab = 'models';
                    fetchUsage(false);
                  }
                } else {
                  state.expandedModel = state.expandedModel === row.model ? null : row.model;
                  render();
                }
              });

              rowWrap.appendChild(item);
              if (state.breakdownTab === 'models' && state.expandedModel === row.model) {
                rowWrap.appendChild(buildInlineModelDetail(row, data));
              }
              list.appendChild(rowWrap);
            }
            root.appendChild(list);
          }
        }

        // Footnotes
        if (state.usd && data.pricing) {
          const note = data.pricing.is_partial
            ? `${data.pricing.label}: ${data.pricing.usd_coverage_pct}% priced. Unpriced: ${data.pricing.unpriced_models.join(', ')}`
            : `${data.pricing.label} (updated ${data.pricing.bundled_updated_at || 'static'})`;
          root.appendChild(elNode('div', 'usage-footnote', note));
        }
      }

      async function fetchUsage(forceRefresh) {
        state.loading = true;
        if (!state.data) render();
        state.opts.onStatus('loading');
        try {
          const params = new URLSearchParams({
            window: state.window,
            account: state.account,
            source: state.source,
            project: state.project,
            usd: state.usd ? '1' : '0',
            refresh: forceRefresh ? '1' : '0',
          });
          const convId = state.customSessionId || state.opts.getConversationId();
          if (state.window === 'session' && convId) {
            params.set('session_id', convId);
          }
          const fetchFn = window.sidecar?.fetch || window.fetch;
          const res = await fetchFn(`/api/usage?${params.toString()}`, {
            cache: 'no-store',
            headers: { 'X-Quota-Ui-Token': state.opts.getToken() },
          });
          if (res.status === 404) {
            state.opts.showError('Restart sidecar to enable Usage tab');
            state.opts.onStatus('error');
            return;
          }
          const contentType = res.headers.get('content-type') || '';
          if (!contentType.includes('application/json')) {
            state.opts.showError('Restart sidecar to enable Usage tab');
            state.opts.onStatus('error');
            return;
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          state.data = data;
          if (data.pricing?.override_status === 'invalid') {
            state.opts.showError(`Invalid ~/.antigravity_pricing_override.json: ${data.pricing.override_error}`);
          } else if (data.health?.refresh_status === 'error') {
            state.opts.showError(`Index refresh warning: ${data.health.refresh_error_code || 'error'}`);
          } else {
            state.opts.clearError();
          }
          const isRefreshing = data.health?.refresh_status === 'refreshing';
          state.opts.onStatus(isRefreshing ? 'refreshing' : 'ok');
          render();
          if (state.pollTimer) {
            clearTimeout(state.pollTimer);
            state.pollTimer = null;
          }
          if (isRefreshing && state.mounted) {
            state.refreshRetries = (state.refreshRetries || 0) + 1;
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
          state.opts.showError(`Usage unavailable (${err.message})`);
          state.opts.onStatus('error');
        } finally {
          state.loading = false;
          if (!state.data) render();
        }
      }

      return {
        mount() {
          state.mounted = true;
          ensureResizeObserver();
          fetchUsage(false);
        },
        unmount() {
          state.mounted = false;
          hideTooltip();
          if (state.pollTimer) {
            clearTimeout(state.pollTimer);
            state.pollTimer = null;
          }
          if (state.resizeRaf) {
            cancelAnimationFrame(state.resizeRaf);
            state.resizeRaf = null;
          }
          if (state.resizeObserver) {
            state.resizeObserver.disconnect();
            state.resizeObserver = null;
          }
        },
        refresh(force = false) {
          if (state.mounted) fetchUsage(force);
        },
      };
    },
  };
})();
