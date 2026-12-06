import * as fmt from './format';
import * as statsUi from './stats';

(() => {
  const data = fmt.readJsonScript<statsUi.ArenaStatsPayload>('arena-stats-data');
  if (!data) return;

  const rankedMaxSe = data.rankedMaxSe || 35;
  const tip = document.getElementById('stats-tooltip');
  const showTip = (ev: MouseEvent, html: string) => {
    if (!tip) return;
    tip.innerHTML = html;
    tip.classList.remove('hide');
    const pad = 12;
    let x = ev.clientX + pad;
    let y = ev.clientY + pad;
    const r = tip.getBoundingClientRect();
    if (x + r.width > window.innerWidth - 8) x = ev.clientX - r.width - pad;
    if (y + r.height > window.innerHeight - 8) y = ev.clientY - r.height - pad;
    tip.style.left = `${Math.max(8, x)}px`;
    tip.style.top = `${Math.max(8, y)}px`;
  };
  const hideTip = () => {
    if (tip) tip.classList.add('hide');
  };
  window.addEventListener('scroll', hideTip, {passive: true});
  document.addEventListener('pointerdown', ev => {
    const target = ev.target as Element | null;
    if (!target?.closest('.tp-bar, .sc-dot')) hideTip();
  });

  let tpMetric: 'matches' | 'hours' = 'matches';
  let tpRange = 30;
  const renderThroughput = () => {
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
      bar.addEventListener('mousemove', ev => {
        const d = slice[Number(bar.getAttribute('data-day'))];
        if (!d) return;
        showTip(
          ev as MouseEvent,
          String(statsUi.renderThroughputTooltipNode(d, ladders, tpMetric))
        );
      });
      bar.addEventListener('mouseleave', hideTip);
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
      dot.addEventListener('mousemove', ev => {
        const p = points[Number(dot.getAttribute('data-idx'))];
        if (!p) return;
        showTip(ev as MouseEvent, String(statsUi.renderScatterTooltipNode(p)));
      });
      dot.addEventListener('mouseleave', hideTip);
    });
  };

  const renderAgents = () => {
    const tbody = document.getElementById('stats-agents-body');
    if (!tbody) return;
    const rows = data.agentsByScope?.[scope] || [];
    renderScatter(rows);
    tbody.innerHTML = String(
      statsUi.renderStatsAgentRowsNode({rows, sortKey, sortDir, rankedMaxSe})
    );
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
      renderAgents();
    });
  });

  const laddersTable = document.getElementById('stats-ladders-table') as HTMLTableElement | null;
  if (laddersTable) fmt.bindSortableTable(laddersTable);

  renderThroughput();
  renderAgents();
})();
