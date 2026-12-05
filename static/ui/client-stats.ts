import {escapeHtml} from '../dom';

import * as fmt from './format';

interface LadderEntry {
  slot: string;
  name: string;
  color: string;
}

interface DailyPoint {
  daySeconds: number;
  byLadder: Record<string, {matches: number; wallSeconds: number}>;
}

interface AgentStatsRow {
  name: string;
  version: string;
  href?: string;
  elo?: number;
  eloCi?: number;
  matches: number;
  wallSeconds: number;
  sharePercent: number;
  thinkSeconds: number;
  thinkPercent: number;
  meanTurnMillis: number;
  avgTurns: number;
  brier?: number;
  brierDelta?: number;
  cleanPercent: number;
  secondary?: boolean;
  provisional?: boolean;
}

interface ArenaStatsPayload {
  rankedMaxSe: number;
  ladders: LadderEntry[];
  daily: DailyPoint[];
  agentsByScope: Record<string, AgentStatsRow[]>;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

(() => {
  const data = fmt.readJsonScript<ArenaStatsPayload>('arena-stats-data');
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

  const fmtDay = (sec: number) => {
    const d = new Date(sec * 1000);
    return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
  };

  let tpMetric = 'matches';
  let tpRange = 30;
  const renderThroughput = () => {
    const el = document.getElementById('throughput-svg');
    if (!el) return;
    const daily = data.daily || [];
    const ladders = data.ladders || [];
    if (daily.length === 0) {
      el.innerHTML = '<p class="muted empty-state">No matches recorded yet.</p>';
      return;
    }
    const slice = tpRange > 0 ? daily.slice(-tpRange) : daily;
    const valOf = (day: DailyPoint, slot: string) => {
      const c = day.byLadder[slot];
      if (!c) return 0;
      return tpMetric === 'hours' ? c.wallSeconds / 3600 : c.matches;
    };
    const totals = slice.map(d => ladders.reduce((s, l) => s + valOf(d, l.slot), 0));
    const peak = Math.max(0, ...totals);
    const rawMax = Math.max(tpMetric === 'hours' ? 0.4 : 1, peak) * 1.12;
    const useDecimalHours = tpMetric === 'hours' && rawMax <= 3.6;
    const maxVal = tpMetric === 'hours'
      ? (useDecimalHours
        ? Math.ceil(rawMax / 0.4) * 0.4
        : peak <= 24
          ? Math.min(24, Math.ceil(rawMax / 4) * 4)
          : Math.ceil(peak / 4) * 4)
      : Math.max(1, Math.ceil(rawMax / 4)) * 4;
    const W = 780;
    const H = 175;
    const padL = 40;
    const padR = 10;
    const padT = 10;
    const padB = 24;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const step = plotW / slice.length;
    const barW = Math.max(4, Math.min(28, step - 3));

    let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily throughput">`;
    for (let t = 0; t <= 4; t++) {
      const val = (maxVal / 4) * t;
      const y = padT + plotH - (val / maxVal) * plotH;
      const op = t === 0 ? '0.2' : '0.1';
      const dash = t === 0 ? '' : ' stroke-dasharray="3,3"';
      svg += `<line x1="${padL}" x2="${W - padR}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" ` +
        `stroke="currentColor" stroke-opacity="${op}"${dash} />`;
      const lbl = tpMetric === 'hours'
        ? (t === 0 ? '0h' : useDecimalHours ? `${val.toFixed(1)}h` : `${Math.round(val)}h`)
        : String(Math.round(val));
      svg += `<text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" ` +
        `font-size="11" fill="currentColor" fill-opacity="0.55">${lbl}</text>`;
    }
    const labelEvery = Math.max(1, Math.ceil(slice.length / 7));
    const stackOrder = [...ladders].reverse();
    slice.forEach((d, idx) => {
      const x = padL + idx * step + (step - barW) / 2;
      const segs: Array<{l: LadderEntry; v: number}> = [];
      for (const l of stackOrder) {
        const v = valOf(d, l.slot);
        if (v > 0) segs.push({l, v});
      }
      let cum = 0;
      segs.forEach((seg, sIdx) => {
        const h = Math.max(0.8, (seg.v / maxVal) * plotH);
        const y = padT + plotH - ((cum + seg.v) / maxVal) * plotH;
        cum += seg.v;
        if (sIdx === segs.length - 1) {
          const r = Math.min(2.5, barW / 2, h);
          const x0 = x;
          const x1 = x + barW;
          const y0 = y;
          const y1 = y + h;
          const path = `M${x0.toFixed(1)},${y1.toFixed(1)} V${(y0 + r).toFixed(1)} ` +
            `A${r.toFixed(1)},${r.toFixed(1)} 0 0 1 ${(x0 + r).toFixed(1)},${y0.toFixed(1)} ` +
            `H${(x1 - r).toFixed(1)} ` +
            `A${r.toFixed(1)},${r.toFixed(1)} 0 0 1 ${x1.toFixed(1)},${(y0 + r).toFixed(1)} ` +
            `V${y1.toFixed(1)} Z`;
          svg += `<path d="${path}" fill="${seg.l.color}" opacity="0.88" data-day="${idx}" ` +
            'class="tp-bar" />';
        } else {
          svg += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" ` +
            `height="${h.toFixed(1)}" fill="${seg.l.color}" opacity="0.88" data-day="${idx}" ` +
            'class="tp-bar" />';
        }
      });
      if (
        idx === slice.length - 1 ||
        (idx % labelEvery === 0 && (slice.length - 1 - idx) * step >= 46)
      ) {
        svg += `<text x="${(x + barW / 2).toFixed(1)}" y="${H - 5}" text-anchor="middle" ` +
          `font-size="11" fill="currentColor" fill-opacity="0.55">${fmtDay(d.daySeconds)}</text>`;
      }
    });
    svg += '</svg>';
    el.innerHTML = svg;
    el.querySelectorAll('.tp-bar').forEach(bar => {
      bar.addEventListener('mousemove', ev => {
        const d = slice[Number(bar.getAttribute('data-day'))];
        const tot = ladders.reduce((s, l) => s + valOf(d, l.slot), 0);
        const totTxt = tpMetric === 'hours' ? `${tot.toFixed(1)}h` : `${Math.round(tot)} matches`;
        const head = `<strong>${fmtDay(d.daySeconds)}</strong> · ${totTxt}`;
        const lines = ladders.map(l => {
          const v = valOf(d, l.slot);
          if (v <= 0) return '';
          const vTxt = tpMetric === 'hours' ? `${v.toFixed(1)}h` : String(Math.round(v));
          return '<div class="tip-row"><span><i class="swatch" style="background:' +
            `${l.color}"></i>${escapeHtml(l.name)}</span><span>${vTxt}</span></div>`;
        }).join('');
        showTip(ev as MouseEvent, `<div class="tip-head">${head}</div>${lines}`);
      });
      bar.addEventListener('mouseleave', hideTip);
    });
  };

  document.querySelectorAll<HTMLInputElement>('input[name="tp-metric"]').forEach(r => {
    r.addEventListener('change', () => {
      tpMetric = r.value;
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
  let sortKey: keyof AgentStatsRow = 'elo';
  let sortDir = -1;

  const renderScatter = (rows: AgentStatsRow[]) => {
    const el = document.getElementById('scatter-svg');
    if (!el) return;
    if (scope === 'all') {
      el.innerHTML = '';
      el.classList.add('hide');
      return;
    }
    const pts = rows.filter(
      (r): r is AgentStatsRow & {elo: number} => typeof r.elo === 'number' && r.meanTurnMillis > 0
    );
    if (pts.length === 0) {
      el.innerHTML = '';
      el.classList.add('hide');
      return;
    }
    el.classList.remove('hide');
    const ladder = (data.ladders || []).find(l => l.slot === scope);
    const frontierColor = ladder?.color || 'var(--hl-symbol)';
    const dotColor = `color-mix(in oklab, ${frontierColor} 45%, var(--bg-color))`;
    const W = 780;
    const H = 195;
    const padL = 44;
    const padR = 24;
    const padT = 14;
    const padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const minMillis = Math.max(0.7, Math.min(...pts.map(p => p.meanTurnMillis)) * 0.7);
    const maxMillis = Math.max(minMillis * 4, Math.max(...pts.map(p => p.meanTurnMillis)) * 1.35);
    const minLog = Math.log10(minMillis);
    const maxLog = Math.log10(maxMillis);
    const elos = pts.map(p => p.elo);
    const minElo = Math.floor((Math.min(...elos) - 60) / 100) * 100;
    const maxElo = Math.ceil((Math.max(...elos) + 60) / 100) * 100;
    const logSpan = Math.max(0.01, maxLog - minLog);
    const eloSpan = Math.max(1, maxElo - minElo);
    const xOf = (ms: number) => {
      const frac = (Math.log10(Math.max(minMillis, ms)) - minLog) / logSpan;
      return Math.max(padL, Math.min(padL + plotW, padL + frac * plotW));
    };
    const yOf = (elo: number) => padT + plotH - ((elo - minElo) / eloSpan) * plotH;

    const bySpeed = [...pts].sort(
      (a, b) => a.meanTurnMillis - b.meanTurnMillis || b.elo - a.elo
    );
    const pareto: typeof pts = [];
    let best = -Infinity;
    for (const p of bySpeed) {
      if (p.elo > best) {
        pareto.push(p);
        best = p.elo;
      }
    }
    const maxWall = Math.max(1, ...pts.map(p => p.wallSeconds));

    let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Elo vs turn latency">`;
    const eloStep = maxElo - minElo > 600 ? 200 : 100;
    for (let e = minElo; e <= maxElo; e += eloStep) {
      const y = yOf(e);
      const op = e === 1500 ? '0.24' : '0.1';
      const dash = e === 1500 ? '4,3' : '2,3';
      svg += `<line x1="${padL}" x2="${W - padR}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" ` +
        `stroke="currentColor" stroke-opacity="${op}" stroke-dasharray="${dash}" />`;
      svg += `<text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" ` +
        `font-size="11" fill="currentColor" fill-opacity="0.55">${e}</text>`;
    }
    [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]
      .filter(v => v >= minMillis && v <= maxMillis)
      .forEach(ms => {
        const x = xOf(ms);
        svg += `<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${padT}" ` +
          `y2="${padT + plotH}" stroke="currentColor" stroke-opacity="0.08" />`;
        svg += `<text x="${x.toFixed(1)}" y="${H - 5}" text-anchor="middle" font-size="11" ` +
          `fill="currentColor" fill-opacity="0.55">${ms}ms</text>`;
      });
    if (pareto.length > 1) {
      const poly = pareto.map(
        p => `${xOf(p.meanTurnMillis).toFixed(1)},${yOf(p.elo).toFixed(1)}`
      ).join(' ');
      svg += `<polyline points="${poly}" fill="none" stroke="${frontierColor}" ` +
        'stroke-width="1.5" stroke-dasharray="4,3" opacity="0.8" />';
    }
    const placed = pts.map(p => {
      const cx = xOf(p.meanTurnMillis);
      const cy = yOf(p.elo);
      const r = 4 + Math.sqrt(p.wallSeconds / maxWall) * 5;
      return {x: cx - r - 2, y: cy - r - 2, w: (r + 2) * 2, h: (r + 2) * 2};
    });
    const overlaps = (x1: number, y1: number, w1: number, h1: number) => placed.some(
      b => !(x1 + w1 < b.x || x1 > b.x + b.w || y1 + h1 < b.y || y1 > b.y + b.h)
    );
    const nameCounts = new Map<string, number>();
    for (const p of pts) nameCounts.set(p.name, (nameCounts.get(p.name) || 0) + 1);
    pts.forEach((p, idx) => {
      const cx = xOf(p.meanTurnMillis);
      const cy = yOf(p.elo);
      const r = 4 + Math.sqrt(p.wallSeconds / maxWall) * 5;
      const isPareto = pareto.includes(p);
      const fill = isPareto ? frontierColor : dotColor;
      svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" ` +
        `fill="${fill}" fill-opacity="${isPareto ? '0.95' : '0.92'}" stroke="var(--bg-color)" ` +
        `stroke-width="1.5" class="sc-dot" data-idx="${idx}" />`;
      const label = (nameCounts.get(p.name) || 0) > 1 ? `${p.name} ${p.version}` : p.name;
      const lw = label.length * 6.6 + 6;
      const lh = 14;
      const cands = [
        {tx: cx + r + 5, ty: cy + 3.5, anchor: 'start', bx: cx + r + 5, by: cy - 7},
        {tx: cx - r - 5, ty: cy + 3.5, anchor: 'end', bx: cx - r - 5 - lw, by: cy - 7},
        {tx: cx, ty: cy - r - 5, anchor: 'middle', bx: cx - lw / 2, by: cy - r - 16},
        {tx: cx, ty: cy + r + 13, anchor: 'middle', bx: cx - lw / 2, by: cy + r + 2},
        {tx: cx + r + 5, ty: cy - r - 3, anchor: 'start', bx: cx + r + 5, by: cy - r - 14},
        {tx: cx - r - 5, ty: cy - r - 3, anchor: 'end', bx: cx - r - 5 - lw, by: cy - r - 14},
        {tx: cx + r + 5, ty: cy + r + 12, anchor: 'start', bx: cx + r + 5, by: cy + r + 1},
        {tx: cx - r - 5, ty: cy + r + 12, anchor: 'end', bx: cx - r - 5 - lw, by: cy + r + 1},
      ].filter(c => c.bx >= padL && c.bx + lw <= W - 4 && c.by >= 2 && c.by + lh <= H - 18);
      const fallbackBx = Math.max(padL, Math.min(W - 4 - lw, cx + r + 4));
      const pick = cands.find(c => !overlaps(c.bx, c.by, lw, lh)) || cands[0] || {
        tx: fallbackBx, ty: cy + 3.5, anchor: 'start', bx: fallbackBx, by: cy - 6,
      };
      placed.push({x: pick.bx, y: pick.by, w: lw, h: lh});
      svg += `<text x="${pick.tx.toFixed(1)}" y="${pick.ty.toFixed(1)}" ` +
        `text-anchor="${pick.anchor}" font-size="11" fill="currentColor" fill-opacity="0.85">` +
        `${escapeHtml(label)}</text>`;
    });
    svg += '</svg>';
    el.innerHTML = svg;
    el.querySelectorAll('.sc-dot').forEach(dot => {
      dot.addEventListener('mousemove', ev => {
        const p = pts[Number(dot.getAttribute('data-idx'))];
        const eloText = typeof p.eloCi === 'number' ? `${p.elo} ±${p.eloCi}` : String(p.elo);
        showTip(
          ev as MouseEvent,
          `<div class="tip-head"><strong>${escapeHtml(p.name)}</strong> ` +
            `<code>${escapeHtml(p.version)}</code></div>` +
            `<div class="tip-row"><span>Elo</span><span>${eloText}</span></div>` +
            `<div class="tip-row"><span>Turn</span><span>${p.meanTurnMillis}ms</span></div>` +
            '<div class="tip-row"><span>Wall / Think</span><span>' +
            `${fmt.formatHours(p.wallSeconds)} / ${fmt.formatHours(p.thinkSeconds)}</span></div>`
        );
      });
      dot.addEventListener('mouseleave', hideTip);
    });
  };

  const renderAgents = () => {
    const tbody = document.getElementById('stats-agents-body');
    if (!tbody) return;
    const rows = data.agentsByScope?.[scope] || [];
    renderScatter(rows);
    if (rows.length === 0) {
      tbody.innerHTML =
        '<tr><td colspan="10" class="muted empty-state">No matches recorded yet.</td></tr>';
      return;
    }
    const sorted = [...rows].sort((a, b) => {
      if (sortKey === 'name') {
        return (a.name.localeCompare(b.name) || a.version.localeCompare(b.version)) * sortDir;
      }
      const av = a[sortKey];
      const bv = b[sortKey];
      const na = typeof av === 'number' ? av : (sortDir > 0 ? 1e9 : -1e9);
      const nb = typeof bv === 'number' ? bv : (sortDir > 0 ? 1e9 : -1e9);
      return (na - nb) * sortDir || a.name.localeCompare(b.name) ||
        a.version.localeCompare(b.version);
    });
    tbody.innerHTML = sorted.map(a => {
      const isSecondary = Boolean(a.secondary);
      const isProvisional = Boolean(a.provisional);
      const bold = !isSecondary && !isProvisional;
      const rowClasses: string[] = [];
      if (isProvisional) rowClasses.push('provisional');
      if (isSecondary) rowClasses.push('secondary');
      const trAttrs =
        (rowClasses.length > 0 ? ` class="${rowClasses.join(' ')}"` : '') +
        (isProvisional ? ` title="Provisional (SE &gt; ${rankedMaxSe} Elo)"` : '');
      const nameInner = bold ? `<strong>${escapeHtml(a.name)}</strong>` : escapeHtml(a.name);
      const nameHtml = a.href
        ? `<a href="${escapeHtml(a.href)}" class="subtle">${nameInner}</a>`
        : nameInner;
      const cleanCls = isSecondary ? '' : (a.cleanPercent >= 99 ? 'yes' : 'warn');
      const eloCell = typeof a.elo === 'number'
        ? (bold ? `<strong>${a.elo}</strong>` : String(a.elo)) + (
          typeof a.eloCi === 'number' ? ` <span class="muted">±${a.eloCi}</span>` : ''
        )
        : '<span class="muted">—</span>';
      const wallVal = bold
        ? `<strong>${fmt.formatHours(a.wallSeconds)}</strong>`
        : fmt.formatHours(a.wallSeconds);
      const brierCell = typeof a.brier === 'number'
        ? a.brier.toFixed(3)
        : '<span class="muted">—</span>';
      const brierDeltaCell = typeof a.brierDelta === 'number'
        ? fmt.formatSignedBrier(a.brierDelta)
        : '<span class="muted">—</span>';
      return `<tr${trAttrs}>` +
        `<td>${nameHtml} <span class="agent-ver"><code class="muted">` +
          `${escapeHtml(a.version)}</code></span></td>` +
        `<td class="num">${eloCell}</td>` +
        `<td class="num">${a.matches.toLocaleString('en-US')}</td>` +
        `<td class="num">${wallVal} ` +
          `<span class="muted">(${a.sharePercent.toFixed(1)}%)</span></td>` +
        `<td class="num">${fmt.formatHours(a.thinkSeconds)} ` +
          `<span class="muted">(${Math.round(a.thinkPercent)}%)</span></td>` +
        `<td class="num">${a.meanTurnMillis}ms</td>` +
        `<td class="num">${a.avgTurns.toFixed(1)}</td>` +
        `<td class="num">${brierCell}</td>` +
        `<td class="num">${brierDeltaCell}</td>` +
        `<td class="num ${cleanCls}">${a.cleanPercent.toFixed(1)}%</td>` +
      '</tr>';
    }).join('');
  };

  document.querySelectorAll<HTMLInputElement>('input[name="agent-scope"]').forEach(r => {
    r.addEventListener('change', () => {
      scope = r.value;
      renderAgents();
    });
  });
  document.querySelectorAll('th[data-sort]').forEach(th => {
    th.addEventListener('click', () => {
      const k = (th.getAttribute('data-sort') || 'elo') as keyof AgentStatsRow;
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
