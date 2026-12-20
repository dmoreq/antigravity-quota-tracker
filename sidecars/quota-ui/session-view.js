'use strict';

(function () {
  const POLL_MS = 4000;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ARC_LEN = 235.6; // 270deg of r=50 circle (2*pi*50*0.75)
  const CIRC_LEN = 314.2;
  const MAX_WHY_BARS = 56;
  const TRIVIAL_TOOLS = new Set(['update_focus', 'update_steps']);
  const DEFAULT_VISIBLE_TURNS = 5;
  const TOOL_LABELS = {
    run_command: 'Ran a command',
    bash: 'Ran a command',
    device_bash: 'Ran a command',
    command_status: 'Checked command',
    send_command_input: 'Sent input',
    read_file: 'Read file',
    view_file: 'Read file',
    view_file_outline: 'Read outline',
    view_code_item: 'Read symbol',
    edit_file: 'Edited file',
    write_file: 'Wrote file',
    grep_search: 'Searched',
    find_by_name: 'Found files',
    search_web: 'Searched web',
    list_dir: 'Listed dir',
    ask_question: 'Asked question',
    invoke_subagent: 'Ran subagent',
    send_message: 'Sent message',
  };

  function elNode(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function svgEl(tag, attrs = {}) {
    const n = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) n.setAttribute(k, String(v));
    }
    return n;
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function modelFamily(rawModel) {
    const lower = String(rawModel || '').toLowerCase();
    if (lower.includes('claude')) return 'Claude';
    if (lower.includes('gemini')) return 'Gemini';
    if (lower.includes('gpt')) return 'GPT';
    return 'Model';
  }

  function describeToolLabel(td) {
    if (!td || !td.name) return 'Used a tool';
    const base = TOOL_LABELS[td.name] || td.name;
    return td.summary ? `${base} · ${td.summary}` : base;
  }

  function buildTurnChildren(rep, turnIndex) {
    const items = [];
    for (const s of rep.steps || []) {
      if ((s.turn_index || 0) !== turnIndex) continue;
      const allTools = Array.isArray(s.tool_details) ? s.tool_details : [];
      const meaningful = allTools.filter((td) => !TRIVIAL_TOOLS.has(td.name));
      // Omit pure bookkeeping steps (update_focus / update_steps only, no preview)
      if (allTools.length > 0 && meaningful.length === 0 && !s.preview) continue;
      items.push({ ...s, _kind: meaningful.length > 0 ? 'tool' : 'ai', _tools: meaningful });
    }
    for (const cp of rep.checkpoints || []) {
      if ((cp.turn_index || 0) === turnIndex && cp.kind === 'checkpoint') {
        items.push({
          step_index: cp.step_index,
          delta_context: 0,
          _kind: 'cp',
          _tools: [],
        });
      }
    }
    items.sort((a, b) => (b.step_index || 0) - (a.step_index || 0));
    return items;
  }

  function isActiveMember(status) {
    const s = String(status || '').toLowerCase();
    return s === 'active' || s === 'running' || s === 'working';
  }

  function buildWhyBars(steps, checkpoints, topSteps) {
    const billed = (steps || []).filter((s) => Number(s.input_tokens || 0) > 0);
    if (!billed.length) return [];

    const cpSet = new Set();
    for (const cp of checkpoints || []) {
      const hit = billed.find((s) => s.step_index >= cp.step_index);
      if (hit) cpSet.add(hit.step_index);
    }
    const badgeMap = new Map();
    (topSteps || []).slice(0, 3).forEach((ts, idx) => {
      badgeMap.set(ts.step_index, String(idx + 1));
    });

    if (billed.length <= MAX_WHY_BARS) {
      return billed.map((s, idx) => ({
        step_index: s.step_index,
        val: Number(s.input_tokens || 0),
        isCp: cpSet.has(s.step_index),
        badge: badgeMap.get(s.step_index) || null,
        isLatest: idx === billed.length - 1,
      }));
    }

    const out = [];
    const stride = billed.length / MAX_WHY_BARS;
    for (let i = 0; i < MAX_WHY_BARS; i++) {
      const start = Math.floor(i * stride);
      const end = Math.min(billed.length, Math.max(start + 1, Math.floor((i + 1) * stride)));
      const slice = billed.slice(start, end);
      let maxVal = 0;
      let isCp = false;
      let badge = null;
      for (const s of slice) {
        if (Number(s.input_tokens || 0) > maxVal) maxVal = Number(s.input_tokens || 0);
        if (cpSet.has(s.step_index)) isCp = true;
        if (!badge && badgeMap.has(s.step_index)) badge = badgeMap.get(s.step_index);
      }
      out.push({
        step_index: slice[slice.length - 1].step_index,
        val: maxVal,
        isCp,
        badge,
        isLatest: i === MAX_WHY_BARS - 1,
      });
    }
    return out;
  }

  window.QuotaSessionView = {
    mount(opts) {
      const ui = window.QuotaUI;
      const state = {
        opts,
        mounted: false,
        loading: false,
        report: null,
        lastSig: '',
        stepListView: 'recent', // 'recent' | 'jumps'
        expandedTurns: new Set(),
        showAllTurns: false,
        customSessionId: null,
        pollTimer: null,
        reqEpoch: 0,
      };

      function renderGauge(pct, cur, crit, memTone) {
        const trackColor = memTone === 'is-green'
          ? 'rgba(59, 125, 58, 0.2)'
          : memTone === 'is-red'
            ? 'rgba(192, 57, 43, 0.2)'
            : 'var(--amber-track)';
        const fillColor = memTone === 'is-green'
          ? 'var(--green-dot)'
          : memTone === 'is-red'
            ? 'var(--red-bar)'
            : 'var(--amber-bar)';
        const dash = ((Math.max(0, Math.min(100, pct)) / 100) * ARC_LEN).toFixed(1);

        const wrap = elNode('div', 'fs-gauge');
        wrap.setAttribute('role', 'img');
        wrap.setAttribute('aria-label', `Memory ${pct}% used, ${ui.fmtTokensShort(cur)} of ${ui.fmtTokensShort(crit)}`);
        const svg = svgEl('svg', { width: '124', height: '124', viewBox: '0 0 120 120', fill: 'none', 'aria-hidden': 'true' });
        svg.appendChild(svgEl('circle', {
          cx: '60', cy: '60', r: '50', stroke: trackColor, 'stroke-width': '10',
          'stroke-linecap': 'round', 'stroke-dasharray': `${ARC_LEN} ${CIRC_LEN}`,
          transform: 'rotate(135 60 60)',
        }));
        svg.appendChild(svgEl('circle', {
          cx: '60', cy: '60', r: '50', stroke: fillColor, 'stroke-width': '10',
          'stroke-linecap': 'round', 'stroke-dasharray': `${dash} ${CIRC_LEN}`,
          transform: 'rotate(135 60 60)',
        }));
        wrap.appendChild(svg);

        const center = elNode('div', 'fs-gauge-center');
        center.appendChild(elNode('span', `fs-gauge-pct num ${memTone}`, `${pct}%`));
        center.appendChild(elNode('span', `fs-gauge-sub num ${memTone}`, `${ui.fmtTokensShort(cur)} / ${ui.fmtTokensShort(crit)}`));
        wrap.appendChild(center);
        return wrap;
      }

      function renderWhyCard(rep) {
        const t = rep.totals || {};
        const crit = Math.max(1, Number(t.ctx_crit || 200_000));
        const warn = Number(t.ctx_warn || Math.round(crit * 0.75));
        const bars = buildWhyBars(rep.steps, rep.checkpoints, rep.top_steps);
        const sources = Array.isArray(rep.context_sources) ? rep.context_sources : [];
        if (!bars.length && !sources.length) return null;

        const card = elNode('section', 'soft-card');
        const head = elNode('div', 'card-head-row');
        head.appendChild(elNode('h2', 'fu-card-title', 'Why it’s getting full'));
        head.appendChild(elNode('span', 'fs-why-hint', `dashed = ${ui.fmtTokensShort(warn)} warning`));
        card.appendChild(head);

        if (bars.length) {
          const maxData = Math.max(warn * 1.12, ...bars.map((b) => b.val), 1);
          const warnTopPct = Math.max(4, Math.min(92, (1 - warn / maxData) * 100));

          const chart = elNode('div', 'fs-why-chart');
          chart.setAttribute('role', 'img');
          chart.setAttribute('aria-label', `Context per step across ${bars.length} steps`);

          const warnLine = elNode('div', 'fs-warn-line');
          warnLine.style.top = `${warnTopPct.toFixed(1)}%`;
          chart.appendChild(warnLine);

          const barsWrap = elNode('div', 'fs-why-bars');
          for (const b of bars) {
            const col = elNode('div', 'fs-why-col');
            col.title = `Step #${b.step_index}: ${ui.fmtTokens(b.val)}${b.isCp ? ' (compacted)' : ''}`;
            if (b.badge) {
              col.appendChild(elNode('span', 'fs-jump-badge', b.badge));
            }
            const cls = b.isCp ? 'is-cp' : (b.badge ? 'is-jump' : (b.isLatest ? 'is-latest' : ''));
            const bar = elNode('div', `fs-why-bar${cls ? ' ' + cls : ''}`);
            const hPct = Math.max(3, Math.min(82, (b.val / maxData) * 82));
            bar.style.height = `${hPct.toFixed(1)}%`;
            col.appendChild(bar);
            barsWrap.appendChild(col);
          }
          chart.appendChild(barsWrap);
          card.appendChild(chart);

          const axis = elNode('div', 'fs-why-axis num');
          axis.appendChild(elNode('span', '', `step ${bars[0].step_index}`));
          const lastCp = Array.isArray(rep.checkpoints) && rep.checkpoints.length
            ? rep.checkpoints[rep.checkpoints.length - 1]
            : null;
          if (lastCp) {
            axis.appendChild(elNode('span', 'fs-why-cp', `▼ compacted at ${lastCp.step_index}`));
          }
          axis.appendChild(elNode('span', '', `${bars[bars.length - 1].step_index} · now`));
          card.appendChild(axis);
        }

        if (sources.length) {
          const srcBar = elNode('div', 'fs-src-bar');
          srcBar.setAttribute('role', 'img');
          srcBar.setAttribute('aria-label', sources.map((s) => `${s.label} ${s.pct}%`).join(', '));
          sources.forEach((s, idx) => {
            const seg = elNode('div', `fs-src-seg tool-${idx % 5}`);
            seg.style.width = `${Math.max(2, s.pct)}%`;
            seg.title = `${s.label}: ${s.pct}% (${ui.fmtTokens(s.tokens)})`;
            srcBar.appendChild(seg);
          });
          card.appendChild(srcBar);

          const legend = elNode('div', 'fs-src-legend');
          sources.forEach((s, idx) => {
            const item = elNode('span', 'fs-src-item');
            item.appendChild(elNode('span', `fs-src-sq tool-${idx % 5}`));
            item.appendChild(document.createTextNode(`${s.label} `));
            item.appendChild(elNode('b', 'num', `${s.pct}%`));
            legend.appendChild(item);
          });
          card.appendChild(legend);
        }

        return card;
      }

      function renderStepListCard(rep) {
        const isJumps = state.stepListView === 'jumps';
        const card = elNode('section', 'soft-card');
        const head = elNode('div', 'card-head-row');
        head.appendChild(elNode('h2', 'fu-card-title', isJumps ? 'What grew it most' : 'What just happened'));

        const seg = elNode('div', 'seg-toggle');
        seg.setAttribute('role', 'group');
        seg.setAttribute('aria-label', 'Step list');
        for (const [id, lbl] of [['recent', 'Recent'], ['jumps', 'Biggest jumps']]) {
          const btn = elNode('button', 'seg-btn', lbl);
          btn.type = 'button';
          btn.setAttribute('aria-pressed', String(state.stepListView === id));
          btn.addEventListener('click', () => {
            if (state.stepListView !== id) {
              state.stepListView = id;
              render();
            }
          });
          seg.appendChild(btn);
        }
        head.appendChild(seg);
        card.appendChild(head);

        const list = elNode('div', 'fs-step-list');
        if (isJumps) {
          const jumps = (rep.top_steps || []).slice(0, 5);
          if (!jumps.length) {
            card.appendChild(elNode('div', 'empty-msg', 'No context jumps recorded in this cycle yet.'));
            return card;
          }
          jumps.forEach((j, idx) => {
            const row = elNode('div', 'fs-step-row');
            row.appendChild(elNode('span', 'fs-step-ic is-jump', String(idx + 1)));
            const main = elNode('div', 'fs-step-main');
            const lbl = elNode('span', 'fs-step-lbl', j.label || `Step #${j.step_index}`);
            lbl.title = j.label || '';
            main.appendChild(lbl);
            const turnPrefix = j.turn_index ? `turn #${j.turn_index} · ` : '';
            main.appendChild(elNode('span', 'fs-step-meta num', `${turnPrefix}step ${j.step_index} · ${j.percent_of_limit}% of window`));
            row.appendChild(main);
            row.appendChild(elNode('span', 'fs-step-delta num', `+${ui.fmtTokens(j.delta_tokens)}`));
            list.appendChild(row);
          });
          card.appendChild(list);
          return card;
        }

        // Group steps by user turn (newest first, all collapsed by default)
        let turns = Array.isArray(rep.turns) && rep.turns.length
          ? [...rep.turns].sort((a, b) => (b.turn_index || 0) - (a.turn_index || 0))
          : [];
        if (!turns.length && (rep.steps || []).length) {
          const steps = rep.steps || [];
          const outSum = steps.reduce((sum, s) => sum + Number(s.output_tokens || 0), 0);
          const toolSum = steps.reduce((sum, s) => sum + (Array.isArray(s.tool_details) ? s.tool_details.length : 0), 0);
          const deltaSum = steps.reduce((sum, s) => sum + Number(s.delta_context || 0), 0);
          turns = [{
            turn_index: 0,
            text: rep.title || 'Current session',
            step_count: steps.length,
            tool_calls: toolSum,
            output_tokens: outSum,
            delta_context: deltaSum,
          }];
        }

        if (!turns.length) {
          card.appendChild(elNode('div', 'empty-msg', 'No turns recorded yet.'));
          return card;
        }

        const visibleTurns = state.showAllTurns ? turns : turns.slice(0, DEFAULT_VISIBLE_TURNS);
        const turnList = elNode('div', 'fs-turn-list');

        for (const tr of visibleTurns) {
          const tIdx = tr.turn_index || 0;
          const isOpen = state.expandedTurns.has(tIdx);
          const item = elNode('div', `fs-turn-item${isOpen ? ' is-open' : ''}`);

          const headBtn = elNode('button', 'fs-turn-head');
          headBtn.type = 'button';
          headBtn.setAttribute('aria-expanded', String(isOpen));
          headBtn.appendChild(elNode('span', 'fs-turn-num num', tIdx > 0 ? `#${tIdx}` : '•'));

          const main = elNode('div', 'fs-step-main');
          const promptTxt = tr.text || '(empty prompt)';
          const lblEl = elNode('span', 'fs-step-lbl', promptTxt);
          lblEl.title = promptTxt;
          main.appendChild(lblEl);
          const stepLbl = tr.step_count === 1 ? 'step' : 'steps';
          const toolLbl = tr.tool_calls === 1 ? 'tool' : 'tools';
          main.appendChild(elNode(
            'span',
            'fs-step-meta num',
            `${tr.step_count || 0} ${stepLbl} · ${tr.tool_calls || 0} ${toolLbl} · ${ui.fmtTokens(tr.output_tokens || 0)} out`
          ));
          headBtn.appendChild(main);

          const right = elNode('div', 'fs-turn-right');
          const dVal = Number(tr.delta_context || 0);
          const dStr = dVal > 0 ? `+${ui.fmtTokens(dVal)}` : (dVal < 0 ? ui.fmtTokens(dVal) : '—');
          right.appendChild(elNode('span', 'fs-step-delta num', dStr));
          right.appendChild(elNode('span', 'fs-turn-chev', isOpen ? '▾' : '▸'));
          headBtn.appendChild(right);

          headBtn.addEventListener('click', () => {
            if (state.expandedTurns.has(tIdx)) state.expandedTurns.delete(tIdx);
            else state.expandedTurns.add(tIdx);
            render();
          });
          item.appendChild(headBtn);

          if (isOpen) {
            const children = buildTurnChildren(rep, tIdx);
            const childWrap = elNode('div', 'fs-turn-children');
            if (!children.length) {
              childWrap.appendChild(elNode('div', 'fs-child-empty', 'No visible steps in this turn.'));
            } else {
              for (const s of children) {
                const kind = s._kind;
                const fam = modelFamily(s.model || rep.primary_model);
                let ic = 'AI';
                let label = s.preview || `${fam} replied`;
                let meta = `${ui.fmtTokens(s.output_tokens)} tokens out · ${s.cache_hit_rate >= 70 ? 'mostly cached' : `${Math.round(s.cache_hit_rate || 0)}% cached`}`;

                if (kind === 'tool') {
                  ic = '⌘';
                  label = describeToolLabel(s._tools[0]);
                  const names = s._tools.map((td) => td.name).join(', ');
                  const dur = s.duration_ms ? ` · ${(s.duration_ms / 1000).toFixed(1)}s` : '';
                  meta = `${names}${dur}`;
                } else if (kind === 'cp') {
                  ic = 'CP';
                  label = 'Saved a checkpoint';
                  meta = 'context snapshot';
                }

                const deltaVal = Number(s.delta_context || 0);
                const deltaStr = deltaVal > 0
                  ? `+${ui.fmtTokens(deltaVal)}`
                  : (deltaVal < 0 ? ui.fmtTokens(deltaVal) : '—');

                const row = elNode('div', 'fs-child-row');
                row.appendChild(elNode('span', `fs-step-ic is-${kind}`, ic));
                const cMain = elNode('div', 'fs-step-main');
                const cLbl = elNode('span', 'fs-step-lbl', label);
                cLbl.title = label;
                cMain.appendChild(cLbl);
                cMain.appendChild(elNode('span', 'fs-step-meta', meta));
                row.appendChild(cMain);
                row.appendChild(elNode('span', 'fs-step-delta num', deltaStr));
                childWrap.appendChild(row);
              }
            }
            item.appendChild(childWrap);
          }

          turnList.appendChild(item);
        }

        card.appendChild(turnList);
        if (turns.length > DEFAULT_VISIBLE_TURNS) {
          const moreBtn = elNode(
            'button',
            'fs-show-more',
            state.showAllTurns ? 'Show less' : `Show all (${turns.length})`
          );
          moreBtn.type = 'button';
          moreBtn.addEventListener('click', () => {
            state.showAllTurns = !state.showAllTurns;
            render();
          });
          card.appendChild(moreBtn);
        }
        return card;
      }

      function render() {
        const root = state.opts.rootEl;
        if (!root) return;
        const prevScroll = root.scrollTop;
        clearNode(root);
        ui.setFooter('');
        ui.setHeaderStatus({
          text: state.customSessionId ? 'Pinned' : 'Live',
          liveDot: true,
          title: 'Refresh (R)',
        });

        if (state.loading && !state.report) {
          ui.setHeaderStatus({ text: 'Reading…', liveDot: true });
          root.appendChild(elNode('div', 'empty-msg', 'Reading active session transcript…'));
          return;
        }
        const rep = state.report;
        if (!rep) return;

        if (rep.error === 'no-conversation') {
          root.appendChild(elNode('div', 'empty-msg', 'Open a conversation in Antigravity to inspect this session.'));
          return;
        }
        if (rep.error === 'no-transcript') {
          root.appendChild(elNode('div', 'empty-msg', 'No transcript recorded for this conversation yet.'));
          return;
        }
        if (rep.error) {
          root.appendChild(elNode('div', 'empty-msg', `Session unavailable: ${rep.message || rep.error}`));
          return;
        }
        if (!rep.user_turn_count && !rep.model_step_count) {
          root.appendChild(elNode('div', 'empty-msg', 'Waiting for the first message in this session…'));
          return;
        }

        const t = rep.totals || {};
        const opt = rep.optimum || {};
        const fc = rep.forecast || {};

        // 1. Conversation Metadata Pills (no prompt title or toggle)
        const tags = elNode('div', 'fs-tags');
        const modelLabel = rep.model_meta?.display_name || ui.humanizeModel(rep.primary_model);
        const isGemini = String(rep.primary_model || '').toLowerCase().includes('gemini');
        if (modelLabel) tags.appendChild(elNode('span', `fs-tag ${isGemini ? 'fs-tag-gemini' : 'fs-tag-model'}`, modelLabel));
        if (rep.account) tags.appendChild(elNode('span', 'fs-tag fs-tag-account', ui.shortEmail(rep.account)));
        if (tags.childNodes.length) {
          const convCard = elNode('section', 'soft-card');
          convCard.appendChild(tags);
          root.appendChild(convCard);
        }

        // 2. Memory Hero Card — 270° Arc Gauge + Stacked KPI Pills
        const cur = Number(t.current_context || 0);
        const crit = Math.max(1, Number(t.ctx_crit || 200_000));
        const pct = Math.max(0, Math.min(100, Math.round(opt.ctx_pct ?? ((cur / crit) * 100))));
        let memTone = 'is-green';
        let memCardCls = 'soft-hero-green';
        let memHeading = 'Plenty of room';
        let memCopy = 'Lots of space left in this chat.';
        if (pct >= 85) {
          memTone = 'is-red';
          memCardCls = 'soft-hero-red';
          memHeading = 'Memory is almost full';
          memCopy = fc.steps_to_limit > 0
            ? `About ${fc.steps_to_limit} turns left. Starting a new chat keeps things sharp.`
            : 'This chat is nearly full. A new chat starts fresh.';
        } else if (pct >= 50) {
          memTone = 'is-amber';
          memCardCls = 'soft-hero-amber';
          memHeading = 'Memory is getting full';
          memCopy = fc.steps_to_warn > 0
            ? `About ${fc.steps_to_warn} more turns before it gets tight. A new chat starts fresh.`
            : 'Getting cozy in here. A new chat starts fresh.';
        } else if (fc.steps_to_warn > 0) {
          memCopy = `About ${fc.steps_to_warn} turns before memory gets tight.`;
        }

        const memCard = elNode('section', `soft-hero ${memCardCls}`);
        memCard.appendChild(elNode('span', `fs-mem-lbl ${memTone}`, memHeading));
        const memRow = elNode('div', 'fs-mem-row');
        memRow.appendChild(renderGauge(pct, cur, crit, memTone));

        const kpiStack = elNode('div', 'fs-kpi-stack');
        for (const [lbl, val] of [
          ['Steps', ui.fmtInt(rep.model_step_count)],
          ['Tokens', ui.fmtTokensShort(t.total_tokens)],
          ['From cache', t.cache_hit_pct != null ? `${Math.round(Number(t.cache_hit_pct))}%` : '—'],
        ]) {
          const pill = elNode('div', 'fs-kpi-pill');
          pill.appendChild(elNode('span', 'fs-kpi-lbl', lbl));
          pill.appendChild(elNode('span', 'fs-kpi-val num', val));
          kpiStack.appendChild(pill);
        }
        memRow.appendChild(kpiStack);
        memCard.appendChild(memRow);
        memCard.appendChild(elNode('span', `fs-mem-note ${memTone}`, memCopy));
        root.appendChild(memCard);

        // 3. Why It's Getting Full Card
        const whyCard = renderWhyCard(rep);
        if (whyCard) root.appendChild(whyCard);

        // 4. Step List Card (Recent | Biggest jumps)
        root.appendChild(renderStepListCard(rep));

        // 5. Subagents & Helpers Working With You
        if (rep.squad && rep.squad.total_count > 0) {
          const card = elNode('section', 'soft-card');
          const head = elNode('div', 'card-head-row');
          head.appendChild(elNode('h2', 'fu-card-title', 'Helpers working with you'));
          head.appendChild(elNode('span', 'fs-why-hint num', `${rep.squad.total_count} · ${ui.fmtTokensShort(rep.squad.total_tokens)} tok`));
          card.appendChild(head);
          card.appendChild(elNode('span', 'fs-helper-sub', 'Background subagents spawned by this chat (tokens counted separately).'));
          const list = elNode('div', 'fs-helper-list');
          for (const m of rep.squad.members || []) {
            const active = isActiveMember(m.status);
            const row = elNode('div', 'fs-helper-row');
            const letter = String(m.name || 'H').charAt(0).toUpperCase();
            row.appendChild(elNode('span', `fs-helper-ic ${active ? 'is-active' : 'is-done'}`, letter));
            const main = elNode('div', 'fs-step-main');
            const nameEl = elNode('span', 'fs-step-lbl', m.name);
            nameEl.title = m.role || m.name;
            main.appendChild(nameEl);
            const typeLbl = m.type_name || m.kind || 'subagent';
            const stLbl = active ? 'working' : (m.status === 'idle' ? 'idle' : 'done');
            main.appendChild(elNode('span', 'fs-step-meta', `${typeLbl} · ${stLbl}`));
            row.appendChild(main);
            row.appendChild(elNode('span', 'fs-helper-tok num', ui.fmtTokensShort(m.tokens)));
            list.appendChild(row);
          }
          card.appendChild(list);
          root.appendChild(card);
        }

        if (prevScroll > 0) root.scrollTop = prevScroll;
      }

      async function fetchSession(force = false) {
        if (!state.mounted) return;
        const myEpoch = ++state.reqEpoch;
        state.loading = true;
        if (!state.report) render();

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
          if (myEpoch !== state.reqEpoch || !state.mounted) return;
          const sig = JSON.stringify({ ...data, updated_at: '' });
          state.opts.clearError();
          if (force || sig !== state.lastSig) {
            state.lastSig = sig;
            state.report = data;
            render();
          }
        } catch (err) {
          if (myEpoch !== state.reqEpoch || !state.mounted) return;
          state.opts.showError(`Session unavailable (${err.message})`);
          ui.setHeaderStatus({ text: 'Error', liveDot: false });
        } finally {
          if (myEpoch === state.reqEpoch) {
            state.loading = false;
            if (!state.report) render();
          }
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
          if (sessionId) state.customSessionId = sessionId;
          fetchSession(true);
          schedulePoll();
        },
        unmount() {
          state.mounted = false;
          clearTimeout(state.pollTimer);
          state.pollTimer = null;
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
          } else if (state.mounted) {
            fetchSession(false);
            schedulePoll();
          }
        },
      };
    },
  };
})();
