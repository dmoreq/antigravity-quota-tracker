'use strict';

(function () {
  const WINDOWS = [
    { id: 'today', label: '1d' },
    { id: '7d', label: '7d' },
    { id: '30d', label: '30d' },
    { id: 'all', label: 'All' },
  ];

  function fmtTokens(n) {
    const num = Number(n || 0);
    if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(2)}B`;
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
    if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
    return String(num);
  }

  function elNode(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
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
        usd: false,
        mounted: false,
        loading: false,
        data: null,
        pollTimer: null,
      };

      function clearNode(node) {
        while (node.firstChild) node.removeChild(node.firstChild);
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
          ['Input', fmtTokens(modelRow.input_tokens)],
          ['Cache', fmtTokens(modelRow.cache_read_tokens)],
          ['Output', fmtTokens(modelRow.output_tokens)],
          ['Reqs', String(modelRow.request_count || 0)],
          ['Desktop', fmtTokens(dTok)],
          ['CLI', fmtTokens(cTok)],
        ];
        if (data.pricing?.enabled) {
          items.push(['USD', modelRow.usd !== null ? `$${modelRow.usd.toFixed(4)}` : '—']);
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
          fetchUsage(false);
        });
        controls.appendChild(usdBtn);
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

        // Active Project filter pill
        if (state.project !== 'all') {
          const projPill = elNode('div', 'usage-session-pill');
          projPill.textContent = `Project: ${state.project} (click to clear)`;
          projPill.style.cursor = 'pointer';
          projPill.addEventListener('click', () => {
            state.project = 'all';
            fetchUsage(false);
          });
          root.appendChild(projPill);
        }

        // Session Pill (when viewing single session)
        if (state.window === 'session') {
          const sessPill = elNode('div', 'usage-session-pill');
          sessPill.style.cursor = 'pointer';
          if (data.filters?.session_id) {
            const shortId = data.filters.session_id.length > 14 ? data.filters.session_id.slice(0, 14) + '…' : data.filters.session_id;
            const tsText = data.resolved_range?.session_last_ts_utc
              ? ` · ${new Date(data.resolved_range.session_last_ts_utc).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
              : '';
            sessPill.textContent = `Session: ${shortId}${tsText} (click to clear)`;
          } else {
            sessPill.textContent = data.session_status === 'compacted'
              ? 'Session already compacted (>32d) (click to clear)'
              : 'No matching session found (click to clear)';
          }
          sessPill.addEventListener('click', () => {
            state.window = '7d';
            state.customSessionId = null;
            fetchUsage(false);
          });
          root.appendChild(sessPill);
        }

        // 2x2 KPI Strip
        const s = data.summary || {};
        const kpis = elNode('div', 'kpi-grid');
        const kpiItems = [
          ['Total Tokens', fmtTokens(s.total_tokens)],
          ['Cache Hit', s.cache_hit_pct !== null && s.cache_hit_pct !== undefined ? `${s.cache_hit_pct.toFixed(1)}%` : '—'],
          ['Requests', String(s.request_count || 0)],
        ];
        if (state.usd) {
          let usdText = '—';
          if (data.pricing?.override_status === 'invalid') usdText = 'Err';
          else if (data.pricing?.total_usd !== null && data.pricing?.total_usd !== undefined) {
            usdText = `$${data.pricing.total_usd.toFixed(2)}${data.pricing.is_partial ? '+' : ''}`;
          }
          kpiItems.push(['Est. USD', usdText]);
        } else {
          kpiItems.push(['Output', fmtTokens(s.output_tokens)]);
        }
        for (const [label, value] of kpiItems) {
          const card = elNode('div', 'kpi-card');
          card.appendChild(elNode('div', 'kpi-label', label));
          card.appendChild(elNode('div', 'kpi-value', value));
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
          compBar.setAttribute('aria-label', `Input ${inPct}%, Cache Read ${crPct}%, Output ${outPct}%`);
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
            ['comp-in', 'In', fmtTokens(s.input_tokens)],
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

        // Activity Timeline (by_period)
        if (data.by_period && data.by_period.length > 1) {
          const chartWrap = elNode('div', 'period-wrap');
          const header = elNode('div', 'period-header');
          header.appendChild(elNode('span', 'period-title', state.window === 'all' ? 'Weekly Activity' : 'Daily Activity'));
          header.appendChild(elNode('span', 'period-sub', `${data.by_period[0].period} → ${data.by_period[data.by_period.length - 1].period}`));
          chartWrap.appendChild(header);

          const chart = elNode('div', 'period-chart');
          const maxTok = Math.max(1, ...data.by_period.map((p) => p.total_tokens || 0));
          for (const p of data.by_period) {
            const col = elNode('div', 'period-col');
            const hPct = Math.max(8, Math.round(((p.total_tokens || 0) / maxTok) * 100));
            const barEl = elNode('div', 'period-bar');
            barEl.style.height = `${hPct}%`;
            const hitText = p.cache_hit_pct !== null ? `${p.cache_hit_pct.toFixed(0)}% hit` : '—';
            const tip = `${p.period}: ${fmtTokens(p.total_tokens)} tokens (${hitText})`;
            barEl.title = tip;
            col.setAttribute('aria-label', tip);
            col.appendChild(barEl);
            chart.appendChild(col);
          }
          chartWrap.appendChild(chart);
          root.appendChild(chartWrap);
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
            ? `No tokens attributed to ${state.account} in this window yet. Legacy transcripts before hook activation live under Unassigned; new turns will appear here automatically.`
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
                const shortSid = row.session_id.length > 14 ? `${row.session_id.slice(0, 14)}…` : row.session_id;
                nameWrap.textContent = `${shortSid} `;
                nameWrap.appendChild(elNode('span', 'usage-badge', row.source));
              } else {
                nameWrap.textContent = row.model;
              }
              content.appendChild(nameWrap);

              const rightText = state.breakdownTab === 'models' && state.usd && row.usd !== null
                ? `${fmtTokens(row.total_tokens)} · $${row.usd.toFixed(2)}`
                : `${fmtTokens(row.total_tokens)} · ${row.cache_hit_pct !== null ? `${row.cache_hit_pct.toFixed(0)}%` : '—'}`;
              content.appendChild(elNode('span', 'usage-model-val', rightText));
              item.appendChild(content);

              const sharePct = totalTok > 0 ? Math.max(2, Math.round((row.total_tokens / totalTok) * 100)) : 0;
              const track = elNode('span', 'bar-track');
              const fill = elNode('span', 'bar-fill bar-ok');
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
                  state.customSessionId = row.session_id;
                  state.window = 'session';
                  state.breakdownTab = 'models';
                  fetchUsage(false);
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
            ? `${data.pricing.label}: ${data.pricing.usd_coverage_pct}% priced. Unpriced: ${data.pricing.unpriced_models.join(', ')} (override: ~/.antigravity_pricing_override.json)`
            : `${data.pricing.label} (updated ${data.pricing.bundled_updated_at || 'static'})`;
          root.appendChild(elNode('div', 'usage-footnote', note));
        }
        if (data.accounts_available?.includes('unassigned')) {
          root.appendChild(elNode('div', 'usage-footnote', 'Unassigned = pre-hook / legacy transcripts.'));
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
          fetchUsage(false);
        },
        unmount() {
          state.mounted = false;
          if (state.pollTimer) {
            clearTimeout(state.pollTimer);
            state.pollTimer = null;
          }
        },
        refresh(force = false) {
          if (state.mounted) fetchUsage(force);
        },
      };
    },
  };
})();
