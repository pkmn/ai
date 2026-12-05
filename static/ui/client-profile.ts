import type * as arena from '../../server/arena';

import * as fmt from './format';
import * as prof from './profile';
import * as viewer from './viewer-bridge';

interface ProfileClientLadderData {
  ladderId: string;
  ladderHash?: string;
  optionsHtml: string;
  oppOptionsHtml?: string;
  compareOptionsHtml?: string;
  hasCompare?: boolean;
  multiVersion: boolean;
  oppCounts?: Record<string, Record<string, number>>;
  vstats: Record<string, {
    rank: string;
    elo: string;
    gxe: string;
    peak: string;
    record: string;
    streak: string;
    telemetry: string;
  }>;
  pool?: Record<string, string>;
  reign?: Record<string, string>;
}

interface ProfileBootstrap {
  profileData: Record<string, ProfileClientLadderData>;
  defaultLadderKey: string;
  agentSlug: string;
  agentLinks: Record<string, string>;
}

interface LazyLadderPayload {
  clientData?: ProfileClientLadderData;
  versionsPaneHtml?: string;
  matchupsPaneHtml?: string;
  matchesPaneHtml?: string;
  agentLinks?: Record<string, string>;
}

document.addEventListener('DOMContentLoaded', () => {
  const init = fmt.readJsonScript<ProfileBootstrap>('profile-init');
  if (!init) return;

  const {profileData, agentSlug, agentLinks} = init;
  const resolveHref = fmt.makeMapHrefResolver(agentLinks);
  const ladderRadios = document.querySelectorAll<HTMLInputElement>('input[name="ladder"]');
  const verSelect = document.getElementById('ver-select') as HTMLSelectElement | null;
  const verPicker = document.getElementById('ver-picker');
  const verSep = document.getElementById('ver-sep');
  const oppSelect = document.getElementById('opp-select') as HTMLSelectElement | null;
  const cmpSelect = document.getElementById('cmp-select') as HTMLSelectElement | null;
  const cmpPicker = document.getElementById('cmp-picker');
  const cmpSummary = document.getElementById('cmp-summary');
  const reignWrap = document.querySelector('.table-wrap.reign');
  let reignTbody = document.getElementById('reign-tbody');
  const ensureReignTbody = () => {
    if (reignTbody) return reignTbody;
    const tbl = reignWrap?.querySelector('table');
    if (!tbl) return null;
    const tb = document.createElement('tbody');
    tb.id = 'reign-tbody';
    tbl.appendChild(tb);
    reignTbody = tb;
    return tb;
  };
  const hasOwn = (obj: object, key: string) =>
    Object.prototype.hasOwnProperty.call(obj, key);
  const versionsSec = document.getElementById('versions');
  const matchupsSec = document.getElementById('matchups');
  const matchesSec = document.getElementById('matches');
  const knownLadders = new Set(Array.from(ladderRadios).map(r => r.value));
  const ladderAliases: Record<string, string> = Object.create(null);
  ladderRadios.forEach(r => {
    ladderAliases[r.value] = r.value;
  });
  ladderRadios.forEach(r => {
    const lid = r.dataset.ladderId;
    if (lid && !hasOwn(ladderAliases, lid)) ladderAliases[lid] = r.value;
  });
  ladderRadios.forEach(r => {
    const slot = r.dataset.ladderSlot;
    if (slot && !hasOwn(ladderAliases, slot)) ladderAliases[slot] = r.value;
  });
  const pendingLadderFetches: Record<string, Promise<LazyLadderPayload | null> | undefined> =
    Object.create(null);

  let curLad = init.defaultLadderKey;
  let curVer = 'all';
  let curOpp = 'all';
  let curCmp = 'none';
  let matchPage = 1;
  let matchFetchSeq = 0;
  let compareFetchSeq = 0;
  let ladderSwitchSeq = 0;
  const pageSize = fmt.TABLE_PAGE_SIZE;
  const panePagers = new WeakMap<Element, {reset: () => void}>();
  const initialMatchHtml: Record<string, string> = Object.create(null);
  const initialH2hHtml: Record<string, string> = Object.create(null);

  fmt.initHpPercentToggle();
  viewer.installViewerMessageBridge();

  const renderMatchesList = (
    tbody: HTMLElement | null,
    matches: readonly arena.BattleHistoryEntry[],
    nowSec: number
  ) => {
    if (!tbody) return;
    if (!matches || matches.length === 0) {
      if (curVer !== 'all' || curOpp !== 'all') {
        tbody.innerHTML =
          '<tr class="empty-filter-row"><td colspan="5" class="center muted">' +
          'No matching battles.</td></tr>';
      } else {
        tbody.innerHTML =
          '<tr><td colspan="5" class="center muted">No completed matches yet.</td></tr>';
      }
      return;
    }
    const ladData = profileData[curLad];
    const ladderHash = ladData?.ladderHash || curLad;
    tbody.innerHTML = matches.map(m => String(
      prof.renderProfileMatchRowPair({
        match: m,
        agentSlug,
        activeVersion: curVer,
        ladderHash,
        resolveHref,
        nowSec,
        expanded: false,
      })
    )).join('');
  };

  const wireVersionsOrMatchupsPane = (pane: Element) => {
    const pager = pane.querySelector<HTMLElement>('.pager[data-table-pager]');
    if (!pager) return;
    const ctrl = fmt.bindClientTablePager(pager, {
      pageSize,
      getTbody: () => pane.querySelector('tbody'),
    });
    if (ctrl) panePagers.set(pane, {reset: () => ctrl.apply(true)});
  };

  const wireH2hTable = (table: HTMLTableElement) => {
    fmt.bindSortableTable(table, {
      onSorted: () => {
        const pane = table.closest('.profile-pane');
        if (pane) panePagers.get(pane)?.reset();
      },
    });
  };

  document.querySelectorAll('#versions .profile-pane, #matchups .profile-pane, #tournaments')
    .forEach(wireVersionsOrMatchupsPane);
  document.querySelectorAll<HTMLTableElement>('.h2h-table').forEach(wireH2hTable);

  const captureDefaultH2h = (ladKey: string) => {
    if (initialH2hHtml[ladKey] || !matchupsSec) return;
    const tbl = matchupsSec.querySelector(`.profile-pane[data-ladder="${ladKey}"] .h2h-table`);
    if (tbl) initialH2hHtml[ladKey] = tbl.innerHTML;
  };
  captureDefaultH2h(curLad);

  const applyCompare = async (targetKey: string) => {
    curCmp = targetKey || 'none';
    const seq = ++compareFetchSeq;
    const fetchLad = curLad;
    const ladData = profileData[curLad];
    const pane = matchupsSec?.querySelector(`.profile-pane[data-ladder="${curLad}"]`) ?? null;
    const tbl = pane?.querySelector<HTMLTableElement>('.h2h-table') ?? null;
    if (!tbl || !ladData) {
      if (cmpSummary) {
        cmpSummary.innerHTML = '';
        cmpSummary.classList.add('hide');
      }
      return;
    }
    captureDefaultH2h(curLad);
    if (curCmp === 'none') {
      if (initialH2hHtml[curLad]) {
        tbl.innerHTML = initialH2hHtml[curLad];
        wireH2hTable(tbl);
      }
      if (cmpSummary) {
        cmpSummary.innerHTML = '';
        cmpSummary.classList.add('hide');
      }
      if (pane) panePagers.get(pane)?.reset();
      tbl.querySelectorAll<HTMLElement>('tr.opp-row').forEach(row => {
        row.classList.toggle('active-opp', curOpp !== 'all' && row.dataset.opp === curOpp);
      });
      return;
    }

    let data: prof.ProfileCompareData | undefined;
    try {
      const url =
        `/projects/${encodeURIComponent(agentSlug)}/compare.json?ladder=` +
        `${encodeURIComponent(fetchLad)}&target=${encodeURIComponent(curCmp)}`;
      const res = await fetch(url, {
        cache: 'no-cache',
        headers: {Accept: 'application/json'},
      });
      if (res.ok) data = await res.json() as prof.ProfileCompareData;
    } catch {}
    if (seq !== compareFetchSeq || curLad !== fetchLad || curCmp !== targetKey || !data) {
      return;
    }

    const rendered = prof.renderCompareTable(data, curOpp);
    tbl.innerHTML = rendered.tableInnerHtml;
    wireH2hTable(tbl);
    if (cmpSummary) {
      cmpSummary.innerHTML = rendered.summaryHtml;
      cmpSummary.classList.remove('hide');
    }
    if (pane) panePagers.get(pane)?.reset();
  };

  const applyMatchesPager = async (scrollMatches: boolean) => {
    const ladData = profileData[curLad];
    const activeMatchPane = document.querySelector(
      `#matches .profile-pane[data-ladder="${curLad}"]`
    );
    if (!ladData || !activeMatchPane) return;
    const tbody = activeMatchPane.querySelector<HTMLElement>('tbody');
    const pager = activeMatchPane.querySelector<HTMLElement>('.pager[data-table-pager]');
    const vCounts = ladData.oppCounts?.[curVer] ?? ladData.oppCounts?.all ?? Object.create(null);

    if (oppSelect) {
      Array.from(oppSelect.options).forEach(opt => {
        const count = opt.value === 'all' ? (vCounts.all || 0) : (vCounts[opt.value] || 0);
        const text = opt.textContent || '';
        const idx = text.lastIndexOf(' (');
        if (idx >= 0) opt.textContent = `${text.slice(0, idx)} (${count})`;
      });
    }

    const expectedTotal = curOpp === 'all' ? (vCounts.all || 0) : (vCounts[curOpp] || 0);
    const totalPages = Math.max(1, Math.ceil(expectedTotal / pageSize));
    if (matchPage > totalPages) matchPage = totalPages;
    if (matchPage < 1) matchPage = 1;

    const seq = ++matchFetchSeq;

    if (curVer === 'all' && curOpp === 'all' && matchPage === 1 && initialMatchHtml[curLad]) {
      if (tbody) tbody.innerHTML = initialMatchHtml[curLad];
      fmt.updateTablePager(pager, 1, expectedTotal, pageSize);
      if (scrollMatches && matchesSec) matchesSec.scrollIntoView();
      return;
    }

    if (expectedTotal === 0) {
      renderMatchesList(tbody, [], Math.floor(Date.now() / 1000));
      fmt.updateTablePager(pager, 1, 0, pageSize);
      if (scrollMatches && matchesSec) matchesSec.scrollIntoView();
      return;
    }

    fmt.updateTablePager(pager, matchPage, expectedTotal, pageSize);

    try {
      let qs =
        `?ladder=${encodeURIComponent(ladData.ladderId)}&agent=${encodeURIComponent(agentSlug)}` +
        `&page=${matchPage}&limit=${pageSize}`;
      if (curVer !== 'all') qs += `&version=${encodeURIComponent(curVer)}`;
      if (curOpp !== 'all') qs += `&vs=${encodeURIComponent(curOpp)}`;
      const res = await fetch(`/api/battles.json${qs}`, {
        cache: 'no-cache',
        headers: {Accept: 'application/json'},
      });
      if (!res.ok) return;
      const data = await res.json() as {
        matches?: arena.BattleHistoryEntry[];
        total?: number;
        page?: number;
      };
      if (seq !== matchFetchSeq) return;
      renderMatchesList(tbody, data.matches || [], Math.floor(Date.now() / 1000));
      const total = data.total !== undefined ? data.total : expectedTotal;
      fmt.updateTablePager(pager, data.page || matchPage, total, pageSize);
      if (scrollMatches && matchesSec) matchesSec.scrollIntoView();
    } catch {}
  };

  const wireMatchesPane = (pane: HTMLElement) => {
    const lad = pane.dataset.ladder;
    const tbody = pane.querySelector('tbody');
    if (lad && tbody) initialMatchHtml[lad] = tbody.innerHTML;
    const pager = pane.querySelector('.pager[data-table-pager]');
    if (!pager) return;
    pager.querySelector('[data-pager-prev]')?.addEventListener('click', () => {
      if (matchPage > 1) {
        matchPage--;
        applyMatchesPager(true).catch(() => {});
      }
    });
    pager.querySelector('[data-pager-next]')?.addEventListener('click', () => {
      matchPage++;
      applyMatchesPager(true).catch(() => {});
    });
  };

  document.querySelectorAll<HTMLElement>('#matches .profile-pane').forEach(wireMatchesPane);

  const syncUrl = (hashOverride?: string) => {
    if (!history.replaceState) return;
    const url = new URL(location.href);
    if (curVer && curVer !== 'all') url.searchParams.set('v', curVer);
    else url.searchParams.delete('v');
    if (curOpp && curOpp !== 'all') url.searchParams.set('vs', curOpp);
    else url.searchParams.delete('vs');
    const nextHash = hashOverride !== undefined ? hashOverride : location.hash;
    history.replaceState(null, '', url.pathname + url.search + nextHash);
  };

  const applyStats = (ver: string) => {
    curVer = ver || 'all';
    matchPage = 1;
    const ladData = profileData[curLad];
    if (!ladData) return;
    const s = ladData.vstats[curVer] || ladData.vstats.all;
    const pt = fmt.getPkmnTime();
    if (s) {
      const rankEl = document.getElementById('stat-rank');
      if (rankEl) {
        rankEl.innerHTML = s.rank;
        pt?.localize(rankEl);
      }
      const eloEl = document.getElementById('stat-elo');
      if (eloEl) eloEl.innerHTML = s.elo;
      const gxeEl = document.getElementById('stat-gxe');
      if (gxeEl) gxeEl.innerHTML = s.gxe;
      const peakEl = document.getElementById('stat-peak');
      if (peakEl) {
        peakEl.innerHTML = s.peak;
        pt?.localize(peakEl);
      }
      const recEl = document.getElementById('stat-record');
      if (recEl) recEl.innerHTML = s.record;
      const strEl = document.getElementById('stat-streak');
      if (strEl) strEl.innerHTML = s.streak;
      const telEl = document.getElementById('stat-telemetry');
      if (telEl) telEl.innerHTML = s.telemetry;
    }
    const poolEl = document.getElementById('profile-pool');
    if (poolEl) {
      const poolHtml = ladData.pool
        ? (ladData.pool[curVer] !== undefined ? ladData.pool[curVer] : (ladData.pool.all || ''))
        : '';
      poolEl.innerHTML = poolHtml;
      poolEl.classList.toggle('hide', !poolHtml);
    }
    const reignHtml = ladData.reign
      ? (ladData.reign[curVer] !== undefined ? ladData.reign[curVer] : (ladData.reign.all || ''))
      : '';
    const tbody = reignHtml ? ensureReignTbody() : reignTbody;
    if (tbody) tbody.innerHTML = reignHtml;
    if (reignWrap) reignWrap.classList.toggle('hide', !reignHtml);
    applyMatchesPager(false).catch(() => {});
    if (matchupsSec) {
      matchupsSec.querySelectorAll<HTMLElement>('tr.opp-row').forEach(row => {
        row.classList.toggle('active-opp', curOpp !== 'all' && row.dataset.opp === curOpp);
      });
    }
  };

  const appendPaneHtml = (
    sec: HTMLElement | null,
    html: string | undefined
  ): HTMLElement | null => {
    if (!sec || !html) return null;
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    const pane = tmp.firstElementChild as HTMLElement | null;
    if (!pane) return null;
    sec.appendChild(pane);
    return pane;
  };

  const mountLadderPayload = (ladKey: string, payload: LazyLadderPayload) => {
    if (hasOwn(profileData, ladKey) || !payload.clientData) return;
    if (payload.agentLinks) {
      for (const k of Object.keys(payload.agentLinks)) {
        if (!hasOwn(agentLinks, k)) agentLinks[k] = payload.agentLinks[k];
      }
    }
    profileData[ladKey] = payload.clientData;
    const pt = fmt.getPkmnTime();
    const vPane = appendPaneHtml(versionsSec, payload.versionsPaneHtml);
    if (vPane) {
      pt?.localize(vPane);
      wireVersionsOrMatchupsPane(vPane);
    }
    const hPane = appendPaneHtml(matchupsSec, payload.matchupsPaneHtml);
    if (hPane) {
      pt?.localize(hPane);
      wireVersionsOrMatchupsPane(hPane);
      hPane.querySelectorAll<HTMLTableElement>('.h2h-table').forEach(wireH2hTable);
    }
    const mPane = appendPaneHtml(matchesSec, payload.matchesPaneHtml);
    if (mPane) {
      pt?.localize(mPane);
      wireMatchesPane(mPane);
    }
  };

  const showLadder = (ladKey: string) => {
    const ladData = profileData[ladKey];
    if (!ladData) return;
    curLad = ladKey;
    curVer = 'all';
    curOpp = 'all';
    ladderRadios.forEach(r => { r.checked = r.value === ladKey; });
    document.querySelectorAll<HTMLElement>('.profile-pane').forEach(p => {
      const isCurrent = p.dataset.ladder === ladKey;
      p.classList.toggle('hide', !isCurrent);
      if (isCurrent) panePagers.get(p)?.reset();
    });
    if (matchupsSec) {
      const mp = matchupsSec.querySelector<HTMLElement>(`.profile-pane[data-ladder="${ladKey}"]`);
      matchupsSec.classList.toggle('hide', !mp || mp.dataset.empty === 'true');
    }
    if (verSelect) {
      verSelect.innerHTML = ladData.optionsHtml;
      verSelect.value = 'all';
    }
    if (verPicker) verPicker.classList.toggle('hide', !ladData.multiVersion);
    if (verSep) verSep.classList.toggle('hide', !ladData.multiVersion);
    if (oppSelect && ladData.oppOptionsHtml) {
      oppSelect.innerHTML = ladData.oppOptionsHtml;
      oppSelect.value = 'all';
    }
    curCmp = 'none';
    if (cmpSelect) {
      cmpSelect.innerHTML = ladData.compareOptionsHtml || '<option value="none">None</option>';
      cmpSelect.value = 'none';
    }
    if (cmpPicker) cmpPicker.classList.toggle('hide', !ladData.hasCompare);
    applyCompare('none').catch(() => {});
    applyStats('all');
  };

  const applyLadder = async (ladKey: string): Promise<boolean> => {
    if (!knownLadders.has(ladKey)) return false;
    const seq = ++ladderSwitchSeq;
    if (hasOwn(profileData, ladKey)) {
      showLadder(ladKey);
      return true;
    }
    ladderRadios.forEach(r => { if (r.value === ladKey) r.checked = true; });
    try {
      if (!pendingLadderFetches[ladKey]) {
        const url =
          `/projects/${encodeURIComponent(agentSlug)}/ladders/${encodeURIComponent(ladKey)}.json`;
        pendingLadderFetches[ladKey] = fetch(url, {
          cache: 'no-cache',
          headers: {Accept: 'application/json'},
        }).then(res => (res.ok ? res.json() as Promise<LazyLadderPayload> : null)).finally(() => {
          delete pendingLadderFetches[ladKey];
        });
      }
      const payload = await pendingLadderFetches[ladKey];
      if (payload?.clientData) mountLadderPayload(ladKey, payload);
    } catch {}
    if (seq !== ladderSwitchSeq) return false;
    if (!hasOwn(profileData, ladKey)) {
      ladderRadios.forEach(r => { r.checked = r.value === curLad; });
      return false;
    }
    showLadder(ladKey);
    return true;
  };

  verSelect?.addEventListener('change', () => {
    applyStats(verSelect.value);
    syncUrl();
  });
  oppSelect?.addEventListener('change', () => {
    curOpp = oppSelect.value || 'all';
    applyStats(curVer);
    syncUrl();
  });
  cmpSelect?.addEventListener('change', () => {
    applyCompare(cmpSelect.value || 'none').catch(() => {});
  });
  ladderRadios.forEach(r => r.addEventListener('change', () => {
    applyLadder(r.value).then(ok => {
      if (ok && curLad === r.value) syncUrl(`#${r.value}`);
    }).catch(() => {});
  }));

  const applyHash = async () => {
    if (!location.hash) return;
    let hashKey: string;
    try {
      hashKey = decodeURIComponent(location.hash.slice(1)).toLowerCase();
    } catch {
      return;
    }
    const targetLad = hasOwn(ladderAliases, hashKey) ? ladderAliases[hashKey] : '';
    if (targetLad) await applyLadder(targetLad);
  };
  window.addEventListener('hashchange', () => { applyHash().catch(() => {}); });

  const applyInitParams = () => {
    const params = new URLSearchParams(location.search);
    let changed = false;
    const initVer = params.get('v');
    if (initVer && verSelect) {
      if (Array.from(verSelect.options).some(o => o.value === initVer)) {
        curVer = initVer;
        verSelect.value = initVer;
        changed = true;
      }
    }
    const initVs = params.get('vs');
    if (initVs && oppSelect) {
      if (Array.from(oppSelect.options).some(o => o.value === initVs)) {
        curOpp = initVs;
        oppSelect.value = initVs;
        changed = true;
      }
    }
    if (changed) applyStats(curVer);
  };
  if (location.hash) applyHash().then(applyInitParams).catch(() => {});
  else applyInitParams();

  if (versionsSec) {
    const toggleVersionRow = (row: Element) => {
      const detail = row.nextElementSibling;
      if (!detail?.classList.contains('battle-detail-row')) return;
      const open = !detail.classList.toggle('hide');
      row.classList.toggle('expanded', open);
      row.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    versionsSec.addEventListener('click', ev => {
      const target = ev.target as Element | null;
      if (target?.closest('a,button,th,input,label')) return;
      const row = target?.closest('tr.battle-row[data-vrow]');
      if (row) toggleVersionRow(row);
    });
    versionsSec.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const target = ev.target as Element | null;
      if (target?.closest('a,button,th,input,label')) return;
      const row = target?.closest('tr.battle-row[data-vrow]');
      if (!row) return;
      ev.preventDefault();
      toggleVersionRow(row);
    });
    versionsSec.addEventListener('input', ev => {
      const target = ev.target as Element | null;
      const inp = target?.closest?.<HTMLInputElement>('.precision-ci-input');
      if (!inp) return;
      const line = inp.closest('.precision-custom-line');
      const out = line?.querySelector('.precision-custom-out');
      if (!out) return;
      const ciVal = Number(inp.value);
      if (!Number.isFinite(ciVal) || ciVal < 5 || ciVal > 350) {
        out.innerHTML = '<span class="muted">—</span>';
        return;
      }
      const seNow = Number(inp.dataset.se) || 350;
      const info = Number(inp.dataset.info) || 4.2e-5;
      const rate = Number(inp.dataset.rate) || 0;
      const nowTs = Number(inp.dataset.now) || Math.floor(Date.now() / 1000);
      const seT = Math.max(1, ciVal / 1.96);
      if (seNow <= seT) {
        out.innerHTML = '<span class="yes">Reached</span>';
        return;
      }
      const precT = 1 / (seT * seT);
      let need = 0;
      let estDays: number | undefined;
      const rawCurve = inp.dataset.curve || '';
      const pts = rawCurve
        ? rawCurve.split(';').map(s => {
          const p = s.split(',');
          return {se: Number(p[0]), m: Number(p[1]), d: p[2] === '' ? undefined : Number(p[2])};
        }).filter(pt => Number.isFinite(pt.se) && Number.isFinite(pt.m))
        : [];
      if (pts.length > 1) {
        let hit = false;
        for (let i = 1; i < pts.length; i++) {
          const prev = pts[i - 1];
          const curr = pts[i];
          if (curr.se <= seT) {
            const p0 = 1 / Math.max(1, prev.se * prev.se);
            const p1 = 1 / Math.max(1, curr.se * curr.se);
            const f = p1 > p0 ? Math.max(0, Math.min(1, (precT - p0) / (p1 - p0))) : 1;
            need = Math.max(1, Math.ceil(prev.m + f * (curr.m - prev.m)));
            if (prev.d !== undefined && curr.d !== undefined) {
              estDays = prev.d + f * (curr.d - prev.d);
            }
            hit = true;
            break;
          }
        }
        if (!hit) {
          const last = pts[pts.length - 1];
          const precLast = 1 / Math.max(1, last.se * last.se);
          const extra = precT > precLast
            ? Math.ceil((precT - precLast) / Math.max(1e-6, info))
            : 0;
          need = last.m + extra;
          if (last.d !== undefined && rate > 0) estDays = last.d + extra / rate;
        }
      } else {
        const precNow = 1 / Math.max(1, seNow * seNow);
        need = precT > precNow ? Math.ceil((precT - precNow) / Math.max(1e-6, info)) : 0;
        if (rate > 0 && need > 0) estDays = need / rate;
      }
      if (need <= 0) {
        out.innerHTML = '<span class="yes">Reached</span>';
        return;
      }
      let html = `<strong>+${need}</strong>`;
      if (estDays !== undefined && Number.isFinite(estDays) && estDays > 0) {
        const estEpoch = nowTs + Math.round(estDays * 86400);
        const d = new Date(estEpoch * 1000);
        const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));
        const dateStr = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
        html += ` <span class="muted">(${dateStr})</span>`;
      }
      out.innerHTML = html;
    });
  }

  if (matchupsSec) {
    matchupsSec.addEventListener('click', ev => {
      const target = ev.target as Element | null;
      if (target?.closest('a') || target?.closest('th')) return;
      const row = target?.closest<HTMLElement>('tr.opp-row');
      if (!row?.dataset.opp) return;
      const nextOpp = curOpp === row.dataset.opp ? 'all' : row.dataset.opp;
      curOpp = nextOpp;
      if (oppSelect) oppSelect.value = nextOpp;
      applyStats(curVer);
      syncUrl();
      if (nextOpp !== 'all' && matchesSec) matchesSec.scrollIntoView({behavior: 'smooth'});
    });
  }

  viewer.bindBattleTableInteractions(matchesSec);

  setInterval(() => {
    const nowSec = Math.floor(Date.now() / 1000);
    document.querySelectorAll('td[data-ts]').forEach(el => {
      const ts = Number(el.getAttribute('data-ts'));
      if (ts > 0) el.textContent = fmt.formatRelativeTime(nowSec, ts);
    });
  }, 30000);
});
