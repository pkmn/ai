import * as fmt from './format';
import * as statsUi from './stats';

(() => {
  const data = fmt.readJsonScript<statsUi.ArenaStatsPayload>('arena-stats-data');
  if (!data) return;

  const rankedMaxSe = data.rankedMaxSe || 35;
  const tip = document.getElementById('stats-tooltip');
  let activeTipEl: Element | undefined;
  let hoverTipEl: Element | undefined;
  let hoverTipWidth = 0;
  let hoverTipHeight = 0;
  let lastPtr = '';
  const showTipAt = (x: number, y: number, el: Element, renderHtml: () => string | undefined) => {
    if (!tip) return;
    if (hoverTipEl !== el || tip.classList.contains('hide')) {
      const html = renderHtml();
      if (!html) return;
      tip.innerHTML = html;
      tip.style.left = '0px';
      tip.style.top = '0px';
      tip.classList.remove('hide');
      const r = tip.getBoundingClientRect();
      hoverTipWidth = r.width;
      hoverTipHeight = r.height;
      hoverTipEl = el;
    }
    const pad = 12;
    let left = x + pad;
    let top = y + pad;
    if (left + hoverTipWidth > window.innerWidth - 8) left = x - hoverTipWidth - pad;
    if (top + hoverTipHeight > window.innerHeight - 8) top = y - hoverTipHeight - pad;
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${Math.max(8, top)}px`;
  };
  const showTipForEl = (el: Element, html: string) => {
    if (!tip) return;
    hoverTipEl = undefined;
    tip.innerHTML = html;
    tip.style.left = '0px';
    tip.style.top = '0px';
    tip.classList.remove('hide');
    const rect = el.getBoundingClientRect();
    const r = tip.getBoundingClientRect();
    const pad = 8;
    const gap = 8;
    const left = Math.max(
      pad,
      Math.min(window.innerWidth - r.width - pad, rect.left + rect.width / 2 - r.width / 2)
    );
    let top = rect.top - r.height - gap;
    if (top < pad) top = rect.bottom + gap;
    if (top + r.height > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - r.height - pad);
    }
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
    activeTipEl = el;
  };
  const hideTip = () => {
    activeTipEl = undefined;
    hoverTipEl = undefined;
    if (tip) tip.classList.add('hide');
  };
  window.addEventListener('scroll', hideTip, {capture: true, passive: true});
  window.addEventListener('resize', hideTip, {passive: true});
  document.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') hideTip();
  });
  document.addEventListener('pointerdown', ev => {
    lastPtr = ev.pointerType;
    const target = ev.target as Element | null;
    if (!target?.closest('.tp-bar, .sc-dot')) hideTip();
  });

  const bindTooltipTrigger = (el: Element, renderHtml: () => string | undefined) => {
    el.addEventListener('pointermove', ev => {
      const pe = ev as PointerEvent;
      if (pe.pointerType !== 'mouse') return;
      showTipAt(pe.clientX, pe.clientY, el, renderHtml);
    });
    el.addEventListener('click', () => {
      if (lastPtr === 'mouse') return;
      if (activeTipEl === el && tip && !tip.classList.contains('hide')) {
        hideTip();
        return;
      }
      const html = renderHtml();
      if (html) showTipForEl(el, html);
    });
    el.addEventListener('pointerleave', ev => {
      if ((ev as PointerEvent).pointerType === 'mouse') hideTip();
    });
  };

  let tpMetric: 'matches' | 'hours' = 'matches';
  let tpRange = 30;
  const renderThroughput = () => {
    hideTip();
    const el = document.getElementById('throughput-svg');
    if (!el) return;
    const ladders = data.ladders || [];
    const {node, slice} = statsUi.renderThroughputChartNode({
      daily: data.daily || [],
      ladders,
      metric: tpMetric,
      range: tpRange,
    });
    el.innerHTML = String(node);
    el.querySelectorAll('.tp-bar').forEach(bar => {
      bindTooltipTrigger(bar, () => {
        const d = slice[Number(bar.getAttribute('data-day'))];
        return d ? String(statsUi.renderThroughputTooltipNode(d, ladders, tpMetric)) : undefined;
      });
    });
  };

  document.querySelectorAll<HTMLInputElement>('input[name="tp-metric"]').forEach(r => {
    r.addEventListener('change', () => {
      tpMetric = r.value === 'hours' ? 'hours' : 'matches';
      renderThroughput();
    });
  });
  document.querySelectorAll<HTMLInputElement>('input[name="tp-range"]').forEach(r => {
    r.addEventListener('change', () => {
      tpRange = Number(r.value);
      renderThroughput();
    });
  });

  let scope = 'all';
  let agentView: 'compute' | 'records' = 'compute';
  let sortKey: keyof statsUi.StatsAgentRow = 'elo';
  let sortDir = -1;
  let recSortKey: statsUi.AgentRecordSortKey = 'peakElo';
  let recSortDir = -1;
  let recordScope = 'all';

  const renderMatchRecords = () => {
    const tbody = document.getElementById('stats-records-body');
    if (!tbody) return;
    const showLadder = recordScope === 'all';
    const lastCol = document.getElementById('records-last-col');
    if (lastCol) lastCol.textContent = showLadder ? 'Ladder' : 'Date';
    const highlights = data.highlightsByScope?.[recordScope] || [];
    tbody.innerHTML = String(statsUi.renderMatchRecordsRowsNode({highlights, showLadder}));
  };

  document.querySelectorAll<HTMLInputElement>('input[name="record-scope"]').forEach(r => {
    r.addEventListener('change', () => {
      recordScope = r.value;
      renderMatchRecords();
    });
  });

  const renderScatter = (rows: statsUi.StatsAgentRow[]) => {
    hideTip();
    const el = document.getElementById('scatter-svg');
    if (!el) return;
    if (agentView !== 'compute') {
      el.classList.add('hide');
      return;
    }
    const {node, points} = statsUi.renderScatterChartNode({
      rows,
      ladders: data.ladders || [],
      scope,
    });
    if (!node) {
      el.innerHTML = '';
      el.classList.add('hide');
      return;
    }
    el.classList.remove('hide');
    el.innerHTML = String(node);
    el.querySelectorAll('.sc-dot').forEach(dot => {
      bindTooltipTrigger(dot, () => {
        const p = points[Number(dot.getAttribute('data-idx'))];
        return p ? String(statsUi.renderScatterTooltipNode(p)) : undefined;
      });
    });
  };

  const renderAgentsTable = () => {
    const tbody = document.getElementById('stats-agents-body');
    if (!tbody) return;
    const rows = data.agentsByScope?.[scope] || [];
    tbody.innerHTML = String(
      statsUi.renderStatsAgentRowsNode({rows, sortKey, sortDir, rankedMaxSe})
    );
  };

  const renderAgentRecordsTable = () => {
    const tbody = document.getElementById('stats-agent-records-body');
    if (!tbody) return;
    const showLadder = scope === 'all';
    const ladderTh = document.getElementById('rec-ladder-th');
    if (ladderTh) ladderTh.classList.toggle('hide', !showLadder);
    const rows = data.recordsByScope?.[scope] || [];
    tbody.innerHTML = String(
      statsUi.renderAgentRecordRowsNode({
        rows,
        sortKey: recSortKey,
        sortDir: recSortDir,
        showLadder,
        includeMatches: true,
      })
    );
  };

  const renderAgents = () => {
    const computeWrap = document.getElementById('stats-agents-compute');
    const recordsWrap = document.getElementById('stats-agents-records');
    if (computeWrap) computeWrap.classList.toggle('hide', agentView !== 'compute');
    if (recordsWrap) recordsWrap.classList.toggle('hide', agentView !== 'records');
    const rows = data.agentsByScope?.[scope] || [];
    renderScatter(rows);
    if (agentView === 'compute') {
      renderAgentsTable();
    } else {
      renderAgentRecordsTable();
    }
  };

  document.querySelectorAll<HTMLInputElement>('input[name="agent-view"]').forEach(r => {
    r.addEventListener('change', () => {
      agentView = r.value === 'records' ? 'records' : 'compute';
      renderAgents();
    });
  });
  document.querySelectorAll<HTMLInputElement>('input[name="agent-scope"]').forEach(r => {
    r.addEventListener('change', () => {
      scope = r.value;
      renderAgents();
    });
  });
  document.querySelectorAll('th[data-sort]').forEach(th => {
    th.addEventListener('click', () => {
      const k = (th.getAttribute('data-sort') || 'elo') as keyof statsUi.StatsAgentRow;
      if (sortKey === k) {
        sortDir *= -1;
      } else {
        sortKey = k;
        sortDir = (
          k === 'name' || k === 'brier' || k === 'brierDelta' || k === 'meanTurnMillis'
        ) ? 1 : -1;
      }
      renderAgentsTable();
    });
  });
  document.querySelectorAll('th[data-rec-sort]').forEach(th => {
    th.addEventListener('click', () => {
      const k = (th.getAttribute('data-rec-sort') || 'peakElo') as statsUi.AgentRecordSortKey;
      if (recSortKey === k) {
        recSortDir *= -1;
      } else {
        recSortKey = k;
        recSortDir = (k === 'name' || k === 'bestRank') ? 1 : -1;
      }
      renderAgentRecordsTable();
    });
  });

  const laddersTable = document.getElementById('stats-ladders-table') as HTMLTableElement | null;
  if (laddersTable) fmt.bindSortableTable(laddersTable);

  renderThroughput();
  renderMatchRecords();
  renderAgents();
})();
