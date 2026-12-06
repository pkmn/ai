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
      const renderHtml = () => {
        const d = slice[Number(bar.getAttribute('data-day'))];
        return d ? String(statsUi.renderThroughputTooltipNode(d, ladders, tpMetric)) : undefined;
      };
      bar.addEventListener('pointermove', ev => {
        const pe = ev as PointerEvent;
        if (pe.pointerType !== 'mouse') return;
        showTipAt(pe.clientX, pe.clientY, bar, renderHtml);
      });
      bar.addEventListener('click', () => {
        if (lastPtr === 'mouse') return;
        if (activeTipEl === bar && tip && !tip.classList.contains('hide')) {
          hideTip();
          return;
        }
        const html = renderHtml();
        if (html) showTipForEl(bar, html);
      });
      bar.addEventListener('pointerleave', ev => {
        if ((ev as PointerEvent).pointerType === 'mouse') hideTip();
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
  let sortKey: keyof statsUi.StatsAgentRow = 'elo';
  let sortDir = -1;

  const renderScatter = (rows: statsUi.StatsAgentRow[]) => {
    hideTip();
    const el = document.getElementById('scatter-svg');
    if (!el) return;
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
      const renderHtml = () => {
        const p = points[Number(dot.getAttribute('data-idx'))];
        return p ? String(statsUi.renderScatterTooltipNode(p)) : undefined;
      };
      dot.addEventListener('pointermove', ev => {
        const pe = ev as PointerEvent;
        if (pe.pointerType !== 'mouse') return;
        showTipAt(pe.clientX, pe.clientY, dot, renderHtml);
      });
      dot.addEventListener('click', () => {
        if (lastPtr === 'mouse') return;
        if (activeTipEl === dot && tip && !tip.classList.contains('hide')) {
          hideTip();
          return;
        }
        const html = renderHtml();
        if (html) showTipForEl(dot, html);
      });
      dot.addEventListener('pointerleave', ev => {
        if ((ev as PointerEvent).pointerType === 'mouse') hideTip();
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

  const renderAgents = () => {
    const rows = data.agentsByScope?.[scope] || [];
    renderScatter(rows);
    renderAgentsTable();
  };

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

  const laddersTable = document.getElementById('stats-ladders-table') as HTMLTableElement | null;
  if (laddersTable) fmt.bindSortableTable(laddersTable);

  renderThroughput();
  renderAgents();
})();
