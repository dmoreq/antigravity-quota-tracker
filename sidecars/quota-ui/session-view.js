'use strict';

(function () {
  const POLL_MS = 4000;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function fmtTok(n) {
    const num = Number(n || 0);
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
    if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
    return String(Math.round(num));
  }

  function fmtAxisTok(n) {
    const num = Number(n || 0);
    if (num <= 0) return '0';
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
    if (num >= 1_000) return `${(num / 1_000).toFixed(num >= 10_000 ? 0 : 1).replace(/\.0$/, '')}K`;
    return String(Math.round(num));
  }

  function fmtUsd(v) {
    const num = Number(v || 0);
    if (num >= 1) return `$${num.toFixed(2)}`;
    if (num >= 0.01) return `$${num.toFixed(3)}`;
    return `$${num.toFixed(4)}`;
  }

  function fmtDur(sec) {
    const s = Math.max(0, Math.floor(Number(sec || 0)));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    if (m < 60) return `${m}m ${rem}s`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
  }

  function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts * 1000);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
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

  window.QuotaSessionView = {
    mount(opts) {
      const state = {
        opts,
        mounted: false,
        loading: false,
        report: null,
        lastSig: '',
        activeSubTab: 'steps',
        expandedStep: null,
        highlightStep: null,
        heroOpen: false,
        trendOpen: false,
        customSessionId: null,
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
          let tip = document.getElementById('session-chart-tooltip');
          if (!tip) {
            tip = elNode('div', 'sess-tooltip');
            tip.id = 'session-chart-tooltip';
            document.body.appendChild(tip);
          }
          state.tooltipEl = tip;
        }
        return state.tooltipEl;
      }

      function hideTooltip() {
        if (state.tooltipEl) state.tooltipEl.style.display = 'none';
      }

      function showTooltip(e, step, avgSoFar, topCost) {
        const tip = ensureTooltip();
        clearNode(tip);
        const isTop = topCost > 0 && Number(step.cost || 0) >= topCost - 1e-12;
        const head = elNode(
          'div',
          'sess-tt-head',
          `Step #${step.step_index} · Turn #${step.turn_index || 1}${isTop ? ' (Peak)' : ''}`
        );
        tip.appendChild(head);
        tip.appendChild(elNode('div', 'sess-tt-sub', step.model || 'unknown'));

        const rows = [
          ['Step Cost', fmtUsd(step.cost)],
          ['New In', fmtUsd(step.input_cost)],
          ['Cache', fmtUsd(step.cache_cost)],
          ['Output', fmtUsd(step.output_cost)],
          ['Cumulative', fmtUsd(step.cum_cost)],
          ['Running Avg', `${fmtUsd(avgSoFar)}/step`],
          ['Context', `${fmtTok(step.input_tokens)} (${step.cache_hit_rate}%)`],
        ];
        for (const [k, v] of rows) {
          const row = elNode('div', 'sess-tt-row');
          row.appendChild(elNode('span', '', k));
          row.appendChild(elNode('strong', '', v));
          tip.appendChild(row);
        }
        const tools = (step.tool_details || []).map((td) => td.name).slice(0, 4);
        if (tools.length) {
          tip.appendChild(elNode('div', 'sess-tt-tools', `Tools: ${tools.join(', ')}`));
        }
        tip.appendChild(elNode('div', 'sess-tt-hint', 'Click bar to inspect step invoice'));

        tip.style.display = 'block';
        const tw = tip.offsetWidth || 230;
        const th = tip.offsetHeight || 150;
        const left = e.clientX + 12 + tw > window.innerWidth
          ? Math.max(6, e.clientX - tw - 10)
          : e.clientX + 12;
        const top = Math.max(6, Math.min(window.innerHeight - th - 8, e.clientY + 12));
        tip.style.left = `${left}px`;
        tip.style.top = `${top}px`;
      }

      function attachChartBarEvents(hitRect, step, avgSoFar, topCost) {
        hitRect.addEventListener('mousemove', (e) => showTooltip(e, step, avgSoFar, topCost));
        hitRect.addEventListener('mouseleave', hideTooltip);
        hitRect.addEventListener('click', () => {
          hideTooltip();
          state.activeSubTab = 'steps';
          state.expandedStep = step.step_index;
          state.highlightStep = step.step_index;
          render();
          const target = state.opts.rootEl?.querySelector(`.sess-step-item[data-step="${step.step_index}"]`);
          if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
      }

      function buildStepCostChart(steps, stepMetaMap, topCost, width) {
        if (!steps.length) {
          return elNode('div', 'empty-msg', 'No metered step cost data yet.');
        }
        const W = Math.max(220, Math.floor(width || 310));
        const H = 164;
        const padL = 54;
        const padR = 14;
        const padT = 18;
        const padB = 24;
        const plotW = W - padL - padR;
        const plotH = H - padT - padB;
        const maxStep = Math.max(...steps.map((s) => Number(s.cost || 0)), 0.0001);
        const maxCum = Math.max(Number(steps[steps.length - 1].cum_cost || 0), 0.0001);

        const svg = svgEl('svg', {
          class: 'sess-chart-svg',
          width: W,
          height: H,
          viewBox: `0 0 ${W} ${H}`,
          role: 'img',
          'aria-label': `Cost per step across ${steps.length} metered steps`,
        });
        for (let i = 0; i <= 4; i++) {
          const r = i / 4;
          const y = padT + plotH - r * plotH;
          svg.appendChild(svgEl('line', {
            x1: padL, y1: y.toFixed(1), x2: W - padR, y2: y.toFixed(1),
            stroke: 'var(--border)', 'stroke-dasharray': '3,3',
          }));
          svg.appendChild(svgEl('text', {
            x: padL - 6, y: (y + 4).toFixed(1),
            'text-anchor': 'end', fill: 'var(--fg-muted)', 'font-size': '11',
            class: 'sess-num', 'aria-hidden': 'true',
          }, fmtUsd(maxStep * r)));
        }

        const n = steps.length;
        const slotW = plotW / Math.max(n, 1);
        const barW = slotW <= 2.5
          ? Math.max(1, slotW * 0.85)
          : Math.min(22, Math.max(1.5, slotW * 0.65));
        const maxChars = Math.max(2, ...steps.map((s) => `#${s.step_index}`.length));
        const estLblW = maxChars * 6.8 + 10;
        const minGap = Math.max(36, estLblW);
        const maxLabels = Math.max(2, Math.floor(plotW / minGap));
        const lblStep = Math.max(1, Math.ceil(n / maxLabels));
        const cumPts = [];
        const avgPts = [];
        let lastAvgPt = null;

        steps.forEach((s, idx) => {
          const cx = padL + idx * slotW + slotW / 2;
          let curY = padT + plotH;
          const rawSegs = [
            [Number(s.input_cost || 0), 'var(--c-active)'],
            [Number(s.cache_cost || 0), 'var(--c-ok)'],
            [Number(s.output_cost || 0), 'var(--c-warn)'],
          ].filter(([val]) => val > 0);
          const heights = rawSegs.map(([val]) => Math.max(1.2, (val / maxStep) * plotH));
          const sumH = heights.reduce((a, b) => a + b, 0);
          const scale = sumH > plotH ? plotH / sumH : 1;
          const hasBar = rawSegs.length > 0;

          rawSegs.forEach(([, col], sIdx) => {
            const h = heights[sIdx] * scale;
            curY -= h;
            svg.appendChild(svgEl('rect', {
              x: (cx - barW / 2).toFixed(1), y: curY.toFixed(1),
              width: barW.toFixed(1), height: h.toFixed(1),
              fill: col, rx: '1.2',
            }));
          });
          if (state.highlightStep === s.step_index && hasBar) {
            svg.appendChild(svgEl('rect', {
              x: (cx - barW / 2 - 1.5).toFixed(1), y: (curY - 1.5).toFixed(1),
              width: (barW + 3).toFixed(1), height: (padT + plotH - curY + 3).toFixed(1),
              rx: '2.5', fill: 'none', stroke: 'var(--fg)', 'stroke-width': '1.4',
            }));
          }
          if (topCost > 0 && Number(s.cost || 0) >= topCost - 1e-12) {
            svg.appendChild(svgEl('circle', {
              cx: cx.toFixed(1), cy: Math.max(6, curY - 6).toFixed(1),
              r: '3', fill: 'var(--c-crit)',
            }));
          }

          const meta = stepMetaMap.get(s.step_index);
          const cyCum = padT + plotH - (Number(s.cum_cost || 0) / maxCum) * plotH;
          cumPts.push(`${cx.toFixed(1)},${cyCum.toFixed(1)}`);

          const avgSoFar = meta ? meta.avgSoFar : 0;
          const cyAvg = padT + plotH - Math.min(1, avgSoFar / maxStep) * plotH;
          avgPts.push(`${cx.toFixed(1)},${cyAvg.toFixed(1)}`);
          if (avgSoFar > 0) lastAvgPt = { x: cx, y: cyAvg };

          const showLbl = idx === 0
            || (n > 1 && idx === n - 1)
            || (idx % lblStep === 0 && idx * slotW >= minGap * 0.85 && (n - 1 - idx) * slotW >= minGap * 0.85);
          if (showLbl) {
            const lbl = `#${s.step_index}`;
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
          attachChartBarEvents(hit, s, avgSoFar, topCost);
          svg.appendChild(hit);
        });

        if (cumPts.length > 1) {
          svg.appendChild(svgEl('polyline', {
            fill: 'none', stroke: 'var(--fg-muted)', 'stroke-width': '1.4',
            'stroke-dasharray': '4,3', 'stroke-linejoin': 'round', opacity: '0.85',
            points: cumPts.join(' '), 'pointer-events': 'none',
          }));
        }
        if (avgPts.length > 1 && lastAvgPt) {
          svg.appendChild(svgEl('polyline', {
            fill: 'none', stroke: 'var(--fg)', 'stroke-width': '1.7',
            'stroke-linejoin': 'round', 'stroke-linecap': 'round', opacity: '0.92',
            points: avgPts.join(' '), 'pointer-events': 'none',
          }));
          svg.appendChild(svgEl('circle', {
            cx: lastAvgPt.x.toFixed(1), cy: lastAvgPt.y.toFixed(1),
            r: '2.8', fill: 'var(--fg)', stroke: 'var(--bg-subtle)', 'stroke-width': '1',
            'pointer-events': 'none',
          }));
        }
        return svg;
      }

      function buildContextChart(steps, ctxCrit, stepMetaMap, topCost, width) {
        if (!steps.length) {
          return elNode('div', 'empty-msg', 'No context growth data yet.');
        }
        const W = Math.max(220, Math.floor(width || 310));
        const H = 156;
        const padL = 54;
        const padR = 14;
        const padT = 16;
        const padB = 24;
        const plotW = W - padL - padR;
        const plotH = H - padT - padB;
        const totals = steps.map((s) =>
          Number(s.cached_tokens || 0) + Number(s.uncached_input_tokens || 0) + Number(s.output_tokens || 0)
        );
        const maxV = Math.max(...totals, 1);
        const crit = Number(ctxCrit || 200000);
        const warn = Math.round(crit * 0.75);

        const svg = svgEl('svg', {
          class: 'sess-chart-svg',
          width: W,
          height: H,
          viewBox: `0 0 ${W} ${H}`,
          role: 'img',
          'aria-label': `Context growth across ${steps.length} metered steps`,
        });
        for (let i = 0; i <= 4; i++) {
          const r = i / 4;
          const y = padT + plotH - r * plotH;
          svg.appendChild(svgEl('line', {
            x1: padL, y1: y.toFixed(1), x2: W - padR, y2: y.toFixed(1),
            stroke: 'var(--border)', 'stroke-dasharray': '3,3',
          }));
          svg.appendChild(svgEl('text', {
            x: padL - 6, y: (y + 4).toFixed(1),
            'text-anchor': 'end', fill: 'var(--fg-muted)', 'font-size': '11',
            class: 'sess-num', 'aria-hidden': 'true',
          }, fmtAxisTok(maxV * r)));
        }

        const n = steps.length;
        const slotW = plotW / Math.max(n, 1);
        const barW = slotW <= 2.5
          ? Math.max(1, slotW * 0.85)
          : Math.min(22, Math.max(1.5, slotW * 0.65));
        const maxChars = Math.max(2, ...steps.map((s) => `#${s.step_index}`.length));
        const estLblW = maxChars * 6.8 + 10;
        const minGap = Math.max(36, estLblW);
        const maxLabels = Math.max(2, Math.floor(plotW / minGap));
        const lblStep = Math.max(1, Math.ceil(n / maxLabels));

        steps.forEach((s, idx) => {
          const cx = padL + idx * slotW + slotW / 2;
          let curY = padT + plotH;
          const rawSegs = [
            [Number(s.cached_tokens || 0), 'var(--c-ok)'],
            [Number(s.uncached_input_tokens || 0), 'var(--c-active)'],
            [Number(s.output_tokens || 0), 'var(--c-warn)'],
          ].filter(([val]) => val > 0);
          const heights = rawSegs.map(([val]) => Math.max(1.2, (val / maxV) * plotH));
          const sumH = heights.reduce((a, b) => a + b, 0);
          const scale = sumH > plotH ? plotH / sumH : 1;
          const hasBar = rawSegs.length > 0;

          rawSegs.forEach(([, col], sIdx) => {
            const h = heights[sIdx] * scale;
            curY -= h;
            svg.appendChild(svgEl('rect', {
              x: (cx - barW / 2).toFixed(1), y: curY.toFixed(1),
              width: barW.toFixed(1), height: h.toFixed(1),
              fill: col, rx: '1.2',
            }));
          });
          if (state.highlightStep === s.step_index && hasBar) {
            svg.appendChild(svgEl('rect', {
              x: (cx - barW / 2 - 1.5).toFixed(1), y: (curY - 1.5).toFixed(1),
              width: (barW + 3).toFixed(1), height: (padT + plotH - curY + 3).toFixed(1),
              rx: '2.5', fill: 'none', stroke: 'var(--fg)', 'stroke-width': '1.4',
            }));
          }

          const showLbl = idx === 0
            || (n > 1 && idx === n - 1)
            || (idx % lblStep === 0 && idx * slotW >= minGap * 0.85 && (n - 1 - idx) * slotW >= minGap * 0.85);
          if (showLbl) {
            const lbl = `#${s.step_index}`;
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
          const meta = stepMetaMap.get(s.step_index);
          const hit = svgEl('rect', {
            class: 'sess-chart-hit',
            x: (padL + idx * slotW).toFixed(1), y: padT,
            width: Math.max(1, slotW).toFixed(1), height: plotH,
            fill: 'transparent',
          });
          attachChartBarEvents(hit, s, meta ? meta.avgSoFar : 0, topCost);
          svg.appendChild(hit);
        });

        if (maxV >= warn * 0.73) {
          const thresholds = [[warn, 'var(--c-warn)', fmtAxisTok(warn)], [crit, 'var(--c-crit)', fmtAxisTok(crit)]]
            .filter(([lvl]) => lvl <= maxV * 1.05)
            .map(([lvl, col, lbl]) => {
              const y = padT + plotH - Math.min(1, lvl / maxV) * plotH;
              return { y, col, lbl };
            });

          const placedBoxes = [];
          for (const th of thresholds) {
            svg.appendChild(svgEl('line', {
              x1: padL, y1: th.y.toFixed(1), x2: W - padR, y2: th.y.toFixed(1),
              stroke: th.col, 'stroke-width': '1.2', 'stroke-dasharray': '4,3',
              opacity: '0.85', 'pointer-events': 'none',
            }));
            const bw = th.lbl.length * 6.6 + 8;
            const bh = 15;
            const rx = W - padR - bw - 2;
            let by = th.y - bh - 1;
            if (by < padT) by = th.y + 2;
            for (const prevBy of placedBoxes) {
              if (Math.abs(by - prevBy) < bh + 2) {
                by = Math.min(padT + plotH - bh, prevBy + bh + 2);
              }
            }
            placedBoxes.push(by);

            svg.appendChild(svgEl('rect', {
              x: rx.toFixed(1), y: by.toFixed(1),
              width: bw.toFixed(1), height: bh,
              rx: '2.5', fill: 'var(--bg-subtle)', 'fill-opacity': '0.92',
              stroke: th.col, 'stroke-width': '0.75', 'pointer-events': 'none',
            }));
            svg.appendChild(svgEl('text', {
              x: (rx + bw / 2).toFixed(1), y: (by + 11).toFixed(1),
              'text-anchor': 'middle', fill: th.col, 'font-size': '10.5',
              class: 'sess-num', 'pointer-events': 'none', 'aria-hidden': 'true',
            }, th.lbl));
          }
        }

        return svg;
      }

      function exportCsv() {
        const rep = state.report;
        if (!rep || !Array.isArray(rep.steps)) return;
        const head = [
          'step_index', 'turn_index', 'model', 'input_tokens', 'uncached_input',
          'cached_tokens', 'output_tokens', 'cache_hit_pct', 'delta_context',
          'cost_usd', 'cum_cost_usd', 'tools',
        ];
        const rows = rep.steps.map((s) => [
          s.step_index, s.turn_index, `"${String(s.model || '').replace(/"/g, '""')}"`,
          s.input_tokens, s.uncached_input_tokens, s.cached_tokens, s.output_tokens,
          s.cache_hit_rate, s.delta_context, Number(s.cost || 0).toFixed(6),
          Number(s.cum_cost || 0).toFixed(6),
          `"${(s.tool_details || []).map((t) => t.name).join('; ').replace(/"/g, '""')}"`,
        ].join(','));
        const blob = new Blob([`\uFEFF${[head.join(','), ...rows].join('\n')}`], { type: 'text/csv;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `session-${String(rep.session_id || 'unknown').slice(0, 8)}.csv`;
        a.click();
        URL.revokeObjectURL(a.href);
      }

      function renderSubTabBody(rep) {
        const wrap = elNode('div', 'sess-tab-body');
        if (state.activeSubTab === 'steps') {
          const rev = [...(rep.steps || [])].reverse();
          if (!rev.length) {
            wrap.appendChild(elNode('div', 'empty-msg', 'No model steps recorded yet.'));
            return wrap;
          }
          for (const s of rev) {
            const unmetered = s.has_usage === false || !Number(s.total_tokens || 0);
            const lost = !unmetered && s.input_tokens > 20_000 && s.cache_hit_rate < 30;
            const isOpen = state.expandedStep === s.step_index;
            const isHl = state.highlightStep === s.step_index;
            const item = elNode('div', `sess-step-item${isHl ? ' is-hl' : ''}${lost ? ' is-lost' : ''}`);
            item.dataset.step = String(s.step_index);

            const top = elNode('div', 'sess-step-top');
            top.appendChild(elNode(
              'span',
              'sess-step-id sess-num',
              `#${s.step_index} · turn ${s.turn_index || 1}${s.duration_ms ? ` · ${(s.duration_ms / 1000).toFixed(1)}s` : ''}`
            ));
            top.appendChild(elNode(
              'span',
              'sess-step-cost sess-num',
              unmetered ? '—' : `${fmtUsd(s.cost)} (Σ ${fmtUsd(s.cum_cost)})`
            ));
            item.appendChild(top);

            if (unmetered) {
              const meta = elNode('div', 'sess-step-meta');
              meta.appendChild(elNode('span', 'usage-badge', s.model));
              for (const td of (s.tool_details || []).slice(0, 4)) {
                meta.appendChild(elNode('span', 'sess-tool-tag', td.name));
              }
              item.appendChild(meta);
            } else {
              const chips = elNode('div', 'sess-chip-row sess-num');
              chips.appendChild(elNode('span', 'sess-chip chip-in', `In ${fmtTok(s.uncached_input_tokens)}`));
              chips.appendChild(elNode(
                'span',
                `sess-chip chip-ca${lost ? ' is-lost' : ''}`,
                `${lost ? '! ' : ''}Cache ${fmtTok(s.cached_tokens)} · ${s.cache_hit_rate}%`
              ));
              chips.appendChild(elNode('span', 'sess-chip chip-out', `Out ${fmtTok(s.output_tokens)}`));
              item.appendChild(chips);

              const deltaStr = s.delta_context >= 0 ? `+${fmtTok(s.delta_context)}` : fmtTok(s.delta_context);
              const meta = elNode('div', 'sess-step-meta sess-num');
              meta.appendChild(elNode('span', 'sess-ctx-line', `Ctx ${fmtTok(s.input_tokens)} (${deltaStr})`));
              for (const td of (s.tool_details || []).slice(0, 4)) {
                const tag = elNode('span', 'sess-tool-tag', td.name);
                if (td.summary) tag.title = td.summary;
                meta.appendChild(tag);
              }
              item.appendChild(meta);
            }

            if (isOpen) {
              const detail = elNode('div', 'usage-inline-detail');
              detail.appendChild(elNode(
                'div',
                'sess-detail-hdr',
                `Step #${s.step_index} (${s.model}) · Turn #${s.turn_index || 1} · ${fmtTime(s.timestamp)}`
              ));
              if (!unmetered) {
                const grid = elNode('div', 'usage-inline-grid');
                for (const [k, v] of [
                  ['New Input', `${fmtTok(s.uncached_input_tokens)} (${fmtUsd(s.input_cost)})`],
                  ['Cache Read', `${fmtTok(s.cached_tokens)} (${fmtUsd(s.cache_cost)})`],
                  ['Output', `${fmtTok(s.output_tokens)} (${fmtUsd(s.output_cost)})`],
                  ['Cache Saved', `+${fmtUsd(s.cache_saved)}`],
                ]) {
                  const row = elNode('div', 'usage-inline-item');
                  row.appendChild(elNode('span', '', k));
                  row.appendChild(elNode('span', '', v));
                  grid.appendChild(row);
                }
                detail.appendChild(grid);
              } else {
                detail.appendChild(elNode('div', 'sess-detail-note', 'No token usage reported for this step.'));
              }
              if (s.preview) detail.appendChild(elNode('div', 'sess-detail-preview', `"${s.preview}"`));
              if (s.error) detail.appendChild(elNode('div', 'sess-detail-err', `Error: ${s.error}`));
              item.appendChild(detail);
            }

            item.addEventListener('click', () => {
              state.expandedStep = isOpen ? null : s.step_index;
              state.highlightStep = state.expandedStep;
              render();
            });
            wrap.appendChild(item);
          }
          return wrap;
        }

        if (state.activeSubTab === 'turns') {
          const turns = [...(rep.turns || [])].reverse();
          if (!turns.length) {
            wrap.appendChild(elNode('div', 'empty-msg', 'No user turns recorded yet.'));
            return wrap;
          }
          for (const tr of turns) {
            const row = elNode('div', 'sess-list-row');
            const left = elNode('div', 'sess-list-main');
            left.appendChild(elNode('div', 'sess-list-title', `#${tr.turn_index}: ${tr.text || '(empty)'}`));
            left.appendChild(elNode(
              'div',
              'sess-list-sub sess-num',
              `${tr.step_count} steps · ${tr.tool_calls} tools · Out ${fmtTok(tr.output_tokens)} · ${fmtTime(tr.timestamp)}`
            ));
            row.appendChild(left);
            row.appendChild(elNode('div', 'sess-list-val sess-num', fmtUsd(tr.cost)));
            wrap.appendChild(row);
          }
          return wrap;
        }

        // Models & Tools
        const models = rep.models || [];
        for (const m of models) {
          const row = elNode('div', 'sess-list-row');
          const left = elNode('div', 'sess-list-main');
          left.appendChild(elNode('div', 'sess-list-title', m.model));
          const noUsage = (m.unmetered_steps || 0) > 0 && !m.input_tokens && !m.output_tokens;
          const sub = noUsage
            ? `${m.steps} steps · unmetered`
            : `${m.steps} steps · In ${fmtTok(m.input_tokens)} (Cache ${fmtTok(m.cached_tokens)}) · Out ${fmtTok(m.output_tokens)}`;
          left.appendChild(elNode('div', 'sess-list-sub sess-num', sub));
          row.appendChild(left);
          row.appendChild(elNode('div', 'sess-list-val sess-num', noUsage ? '—' : fmtUsd(m.cost)));
          wrap.appendChild(row);
        }

        if ((rep.tools || []).length) {
          wrap.appendChild(elNode('div', 'sess-section-lbl', `Tools called (${rep.tool_call_count})`));
          const tags = elNode('div', 'sess-tools-wrap');
          for (const tl of rep.tools) {
            tags.appendChild(elNode('span', 'sess-tool-tag', `${tl.name} ×${tl.count}`));
          }
          wrap.appendChild(tags);
        }
        return wrap;
      }

      function render() {
        const root = state.opts.rootEl;
        if (!root) return;
        state.chartRenderers = [];
        clearNode(root);

        if (state.loading && !state.report) {
          root.appendChild(elNode('div', 'empty-msg', 'Analyzing active session transcript…'));
          return;
        }

        const rep = state.report;
        if (!rep) return;

        if (rep.error === 'no-conversation') {
          root.appendChild(elNode('div', 'empty-msg', 'Open a conversation in Antigravity to inspect live session analytics.'));
          return;
        }
        if (rep.error === 'no-transcript') {
          return;
        }
        if (rep.error) {
          root.appendChild(elNode('div', 'empty-msg', `Session unavailable: ${rep.message || rep.error}`));
          return;
        }
        if (!rep.user_turn_count) return;

        const t = rep.totals;
        const opt = rep.optimum;

        // Custom session clear pill if drilled down from Usage
        if (state.customSessionId) {
          const pill = elNode('div', 'usage-session-pill', `Inspecting: ${state.customSessionId.slice(0, 12)}… (click for active)`);
          pill.style.cursor = 'pointer';
          pill.addEventListener('click', () => {
            state.customSessionId = null;
            fetchSession(true);
          });
          root.appendChild(pill);
        }

        const meta = elNode('div', 'sess-meta-row sess-num');
        meta.appendChild(elNode('span', 'usage-badge', rep.primary_model));
        meta.appendChild(elNode('span', 'sess-id-pill', rep.session_id.slice(0, 8)));
        const durTxt = rep.duration_seconds ? ` · ${fmtDur(rep.duration_seconds)}` : '';
        meta.appendChild(elNode('span', 'sess-meta-stats', `${rep.user_turn_count} turns · ${rep.model_step_count} steps · ${rep.tool_call_count} tools${durTxt}`));
        const csvBtn = elNode('button', 'tab-btn', 'CSV');
        csvBtn.type = 'button';
        csvBtn.title = 'Export steps to CSV';
        csvBtn.style.marginLeft = 'auto';
        csvBtn.addEventListener('click', exportCsv);
        meta.appendChild(csvBtn);
        root.appendChild(meta);

        // Optimum Score Hero
        const scoreColor = opt.state === 'ok'
          ? 'var(--c-ok)'
          : opt.state === 'near'
            ? 'var(--c-warn)'
            : opt.state === 'new'
              ? 'var(--c-crit)'
              : 'var(--fg-subtle)';
        const hero = elNode('div', 'sess-hero');
        const r = 22;
        const circ = 2 * Math.PI * r;
        const dash = circ * (1 - opt.score / 100);
        const ringWrap = elNode('div', 'sess-ring-wrap');
        const ringSvg = svgEl('svg', { width: 54, height: 54, viewBox: '0 0 54 54' });
        ringSvg.appendChild(svgEl('circle', {
          cx: 27, cy: 27, r, fill: 'none', stroke: 'var(--border)', 'stroke-width': 5,
        }));
        ringSvg.appendChild(svgEl('circle', {
          cx: 27, cy: 27, r, fill: 'none', stroke: scoreColor, 'stroke-width': 5,
          'stroke-dasharray': circ.toFixed(1), 'stroke-dashoffset': dash.toFixed(1),
          'stroke-linecap': 'round', transform: 'rotate(-90 27 27)',
        }));
        ringWrap.appendChild(ringSvg);
        const ringVal = elNode('div', 'sess-ring-val sess-num', String(opt.score));
        ringVal.style.color = scoreColor;
        ringWrap.appendChild(ringVal);
        hero.appendChild(ringWrap);

        const heroInfo = elNode('div', 'sess-hero-info');
        const optTop = elNode('div', 'sess-opt-top');
        const optBadge = elNode('span', `sess-opt-badge opt-${opt.state}`, opt.label);
        optTop.appendChild(optBadge);
        optTop.appendChild(elNode('span', 'sess-marginal sess-num', `Marginal ${fmtUsd(opt.marginal_cost)}/step`));
        heroInfo.appendChild(optTop);

        const parts = String(opt.reason || '').replace(/\.$/, '').split('; ');
        heroInfo.appendChild(elNode('div', 'sess-opt-reason', `${parts[0]}.`));
        if (parts.length > 1) {
          const det = elNode('details', 'sess-opt-more');
          det.open = state.heroOpen;
          det.appendChild(elNode('summary', '', 'Details'));
          det.appendChild(elNode('div', 'sess-opt-reason', parts.slice(1).join(' · ')));
          det.addEventListener('toggle', () => { state.heroOpen = det.open; });
          heroInfo.appendChild(det);
        }
        hero.appendChild(heroInfo);
        root.appendChild(hero);

        // 2x2 KPI Strip (2-tier structure matching Usage tab)
        const kpis = elNode('div', 'kpi-grid');
        const kpiItems = [
          {
            label: 'Est. Cost',
            value: fmtUsd(t.total_cost),
            sub: t.cache_saved > 0 ? `+${fmtUsd(t.cache_saved)} saved` : null,
          },
          {
            label: 'Context',
            value: fmtTok(t.current_context),
            sub: `${opt.ctx_pct}% of ${fmtTok(t.ctx_crit)}`,
            warn: opt.ctx_pct >= 75,
          },
          {
            label: 'Tokens',
            value: fmtTok(t.total_tokens),
            sub: `${t.cache_hit_pct}% cache hit`,
          },
          {
            label: 'Avg / Step',
            value: fmtUsd(opt.mean_cost),
            sub: `${fmtUsd(t.cost_per_turn)} / turn`,
          },
        ];
        for (const kpi of kpiItems) {
          const card = elNode('div', 'kpi-card');
          card.appendChild(elNode('div', 'kpi-label', kpi.label));
          card.appendChild(elNode('div', `kpi-value${kpi.warn ? ' is-warn' : ''}`, kpi.value));
          if (kpi.sub) {
            card.appendChild(elNode('div', `kpi-sub${kpi.warn ? ' is-warn' : ''}`, kpi.sub));
          }
          kpis.appendChild(card);
        }
        root.appendChild(kpis);

        // Cost Breakdown Strip
        const totCostSafe = Math.max(t.total_cost, 1e-9);
        const pIn = (t.input_cost / totCostSafe) * 100;
        const pCa = (t.cache_cost / totCostSafe) * 100;
        const pOut = Math.max(0, 100 - pIn - pCa);
        if (t.total_cost > 0) {
          const compWrap = elNode('div', 'comp-wrap');
          const compBar = elNode('div', 'comp-bar');
          const segIn = elNode('div', 'comp-seg comp-in');
          segIn.style.width = `${pIn.toFixed(1)}%`;
          const segCr = elNode('div', 'comp-seg comp-cr');
          segCr.style.width = `${pCa.toFixed(1)}%`;
          const segOut = elNode('div', 'comp-seg comp-out');
          segOut.style.width = `${pOut.toFixed(1)}%`;
          compBar.appendChild(segIn);
          compBar.appendChild(segCr);
          compBar.appendChild(segOut);
          compWrap.appendChild(compBar);

          const legend = elNode('div', 'comp-legend');
          for (const [cls, lbl, val] of [
            ['comp-in', 'New', fmtUsd(t.input_cost)],
            ['comp-cr', 'Cache', fmtUsd(t.cache_cost)],
            ['comp-out', 'Out', fmtUsd(t.output_cost)],
          ]) {
            const item = elNode('span', 'comp-item');
            item.appendChild(elNode('span', `comp-dot ${cls}`));
            item.appendChild(document.createTextNode(`${lbl} ${val}`));
            legend.appendChild(item);
          }
          compWrap.appendChild(legend);
          root.appendChild(compWrap);
        }

        // Charts
        const stepsArr = rep.steps || [];
        const billedSteps = stepsArr.filter((s) => s.has_usage !== false && Number(s.total_tokens || 0) > 0);
        let runSum = 0;
        const stepMetaMap = new Map(billedSteps.map((s, idx) => {
          runSum += Number(s.cost || 0);
          return [s.step_index, { avgSoFar: runSum / (idx + 1) }];
        }));
        const topCost = billedSteps.length ? Math.max(...billedSteps.map((s) => Number(s.cost || 0)), 0) : 0;

        const buildCostLegend = () => {
          const leg = elNode('div', 'sess-chart-legend');
          for (const [cls, lbl] of [['comp-in', 'New'], ['comp-cr', 'Cache'], ['comp-out', 'Out']]) {
            const item = elNode('span', 'comp-item');
            item.appendChild(elNode('span', `comp-dot ${cls}`));
            item.appendChild(document.createTextNode(lbl));
            leg.appendChild(item);
          }
          for (const [cls, lbl] of [['is-avg', 'Avg'], ['is-dashed is-cum', 'Cum']]) {
            const item = elNode('span', 'comp-item');
            item.appendChild(elNode('span', `legend-line ${cls}`));
            item.appendChild(document.createTextNode(lbl));
            leg.appendChild(item);
          }
          const peakItem = elNode('span', 'comp-item');
          peakItem.appendChild(elNode('span', 'comp-dot is-peak'));
          peakItem.appendChild(document.createTextNode('Peak'));
          leg.appendChild(peakItem);
          return leg;
        };

        const costBox = elNode('div', 'sess-chart-box');
        const costHdr = elNode('div', 'sess-chart-hdr');
        costHdr.appendChild(elNode('span', 'sess-chart-title', 'Cost per Step'));
        if (t.total_cost > 0) {
          costHdr.appendChild(elNode('span', 'sess-chart-sub sess-num', `Σ ${fmtUsd(t.total_cost)}`));
        }
        costBox.appendChild(costHdr);
        costBox.appendChild(buildCostLegend());
        const costSlot = elNode('div', 'sess-chart-slot');
        costBox.appendChild(costSlot);

        const ct = rep.cost_trend;
        if (ct && rep.token_step_count > 0) {
          const pctSign = ct.half_change_pct >= 0 ? '+' : '';
          const det = elNode('details', 'sess-trend-fold');
          det.open = state.trendOpen;
          det.appendChild(elNode('summary', 'sess-num', `${ct.trend_label} (${pctSign}${ct.half_change_pct}%) · ${ct.volatility_label}`));
          det.appendChild(elNode(
            'div',
            'sess-trend-sub sess-num',
            `Range ${fmtUsd(ct.min_cost)}–${fmtUsd(ct.max_cost)} · 1st ${fmtUsd(ct.first_half_avg)} → 2nd ${fmtUsd(ct.second_half_avg)}`
          ));
          det.addEventListener('toggle', () => { state.trendOpen = det.open; });
          costBox.appendChild(det);
        }
        root.appendChild(costBox);

        const costW = Math.max(220, Math.floor(costSlot.clientWidth) || 310);
        costSlot.dataset.chartW = String(costW);
        costSlot.appendChild(buildStepCostChart(billedSteps, stepMetaMap, topCost, costW));
        state.chartRenderers.push({
          slot: costSlot,
          build: (w) => buildStepCostChart(billedSteps, stepMetaMap, topCost, w),
        });

        const ctxCritVal = Number(t.ctx_crit || 200000);
        const ctxWarnVal = Math.round(ctxCritVal * 0.75);
        const ctxBox = elNode('div', 'sess-chart-box');
        const ctxHdr = elNode('div', 'sess-chart-hdr');
        ctxHdr.appendChild(elNode('span', 'sess-chart-title', 'Context Growth'));
        ctxHdr.appendChild(elNode('span', 'sess-chart-sub sess-num', `${fmtAxisTok(ctxWarnVal)} / ${fmtAxisTok(ctxCritVal)}`));
        ctxBox.appendChild(ctxHdr);

        const ctxLeg = elNode('div', 'sess-chart-legend');
        for (const [cls, lbl] of [['comp-cr', 'Cache'], ['comp-in', 'New'], ['comp-out', 'Out']]) {
          const item = elNode('span', 'comp-item');
          item.appendChild(elNode('span', `comp-dot ${cls}`));
          item.appendChild(document.createTextNode(lbl));
          ctxLeg.appendChild(item);
        }
        ctxBox.appendChild(ctxLeg);

        const ctxSlot = elNode('div', 'sess-chart-slot');
        ctxBox.appendChild(ctxSlot);
        root.appendChild(ctxBox);

        const ctxW = Math.max(220, Math.floor(ctxSlot.clientWidth) || 310);
        ctxSlot.dataset.chartW = String(ctxW);
        ctxSlot.appendChild(buildContextChart(billedSteps, t.ctx_crit, stepMetaMap, topCost, ctxW));
        state.chartRenderers.push({
          slot: ctxSlot,
          build: (w) => buildContextChart(billedSteps, t.ctx_crit, stepMetaMap, topCost, w),
        });

        // Sub-tabs
        const subTabs = elNode('div', 'usage-breakdown-tabs');
        subTabs.setAttribute('role', 'tablist');
        for (const [id, lbl] of [
          ['steps', `Steps (${rep.model_step_count})`],
          ['turns', `Turns (${rep.user_turn_count})`],
          ['models', 'Models & Tools'],
        ]) {
          const btn = elNode('button', `tab-btn${state.activeSubTab === id ? ' active' : ''}`, lbl);
          btn.type = 'button';
          btn.setAttribute('role', 'tab');
          btn.setAttribute('aria-selected', String(state.activeSubTab === id));
          btn.addEventListener('click', () => {
            if (state.activeSubTab !== id) {
              state.activeSubTab = id;
              render();
            }
          });
          subTabs.appendChild(btn);
        }
        root.appendChild(subTabs);
        root.appendChild(renderSubTabBody(rep));
      }

      async function fetchSession(force = false) {
        if (!state.mounted) return;
        state.loading = true;
        if (!state.report) render();
        state.opts.onStatus('loading');

        try {
          const convId = state.customSessionId || state.opts.getConversationId();
          const params = new URLSearchParams();
          if (convId) params.set('conversationId', convId);
          else params.set('latest', '1');

          const fetchFn = window.sidecar?.fetch || window.fetch;
          const res = await fetchFn(`/api/session?${params.toString()}`, {
            cache: 'no-store',
            headers: { 'X-Quota-Ui-Token': state.opts.getToken() },
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          const sig = JSON.stringify({ ...data, updated_at: '' });
          state.opts.clearError();
          state.opts.onStatus('ok');
          if (force || sig !== state.lastSig) {
            state.lastSig = sig;
            state.report = data;
            render();
          }
        } catch (err) {
          state.opts.showError(`Session unavailable (${err.message})`);
          state.opts.onStatus('error');
        } finally {
          state.loading = false;
          if (!state.report) render();
        }
      }

      function schedulePoll() {
        clearTimeout(state.pollTimer);
        state.pollTimer = null;
        if (!state.mounted || document.hidden) return;
        state.pollTimer = setTimeout(async () => {
          await fetchSession(false);
          schedulePoll();
        }, POLL_MS);
      }

      return {
        mount(sessionId = null) {
          state.mounted = true;
          ensureResizeObserver();
          if (sessionId) state.customSessionId = sessionId;
          fetchSession(true);
          schedulePoll();
        },
        unmount() {
          state.mounted = false;
          hideTooltip();
          clearTimeout(state.pollTimer);
          state.pollTimer = null;
          if (state.resizeRaf) {
            cancelAnimationFrame(state.resizeRaf);
            state.resizeRaf = null;
          }
          if (state.resizeObserver) {
            state.resizeObserver.disconnect();
            state.resizeObserver = null;
          }
        },
        refresh(force = true) {
          if (state.mounted) {
            fetchSession(force);
            schedulePoll();
          }
        },
        onVisibilityChange(hidden) {
          if (hidden) {
            clearTimeout(state.pollTimer);
            state.pollTimer = null;
            hideTooltip();
          } else if (state.mounted) {
            fetchSession(false);
            schedulePoll();
          }
        },
      };
    },
  };
})();
