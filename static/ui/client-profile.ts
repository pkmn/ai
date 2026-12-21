import type * as arena from '../../server/arena';
import {evaluatePrecisionCurve, parsePrecisionCurve} from '../../server/ratings';

import * as client from './client';
import * as fmt from './format';
import * as prof from './profile';
import * as viewer from './viewer-bridge';

interface ProfileClientLadderData {
  ladderId: string;
  slotScope?: string;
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

interface ProfileSeasonOption {
  key: string;
  id: string;
  name: string;
  status: string;
}

interface ProfileBootstrap {
  profileData: Record<string, ProfileClientLadderData>;
  defaultLadderKey: string;
  slotSeasons: Record<string, ProfileSeasonOption[]>;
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
  const init = client.readJsonScript<ProfileBootstrap>('profile-init');
  if (!init) return;

  const {profileData, slotSeasons, agentSlug, agentLinks} = init;
  const resolveHref = fmt.makeMapHrefResolver(agentLinks);
  const slotRadios = document.querySelectorAll<HTMLInputElement>('input[name="slot"]');
  const seasonSelect = document.getElementById('season-select') as HTMLSelectElement | null;
  const seasonPicker = document.getElementById('season-picker');
  const controlsPickers = document.getElementById('controls-pickers');
  const verSelect = document.getElementById('ver-select') as HTMLSelectElement | null;
  const verPicker = document.getElementById('ver-picker');
  const oppSelect = document.getElementById('opp-select') as HTMLSelectElement | null;
  const cmpSelect = document.getElementById('cmp-select') as HTMLSelectElement | null;
  const cmpPicker = document.getElementById('cmp-picker');
  const cmpSummary = document.getElementById('cmp-summary');
  const peakWrap = document.getElementById('profile-peak');
  const peakTbody = document.getElementById('peak-tbody');
  const careerGrid = document.getElementById('profile-career-grid');
  const streaksWrap = document.getElementById('profile-streaks');
  const streaksTbody = document.getElementById('streaks-tbody');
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
  const knownLadders = new Set<string>();
  const slotByKey: Record<string, string> = Object.create(null);
  const ladderAliases: Record<string, string> = Object.create(null);
  for (const [slot, seasons] of Object.entries(slotSeasons)) {
    for (const s of seasons) {
      knownLadders.add(s.key);
      slotByKey[s.key] = slot;
      ladderAliases[s.key] = s.key;
    }
  }
  for (const seasons of Object.values(slotSeasons)) {
    for (const s of seasons) {
      const lid = s.id.toLowerCase();
      if (!hasOwn(ladderAliases, lid)) ladderAliases[lid] = s.key;
    }
  }
  for (const [slot, seasons] of Object.entries(slotSeasons)) {
    if (seasons.length > 0 && !hasOwn(ladderAliases, slot)) {
      ladderAliases[slot] = seasons[0].key;
    }
  }
  const pendingLadderFetches: Record<
    string,
    Promise<LazyLadderPayload | undefined> | undefined
  > = Object.create(null);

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

  client.initHpPercentToggle();
  viewer.installViewerMessageBridge();

  const renderMatchesList = (
    tbody: HTMLElement | null,
    matches: readonly arena.BattleHistoryEntry[],
    nowSeconds: number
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
        nowSeconds,
        expanded: false,
      })
    )).join('');
  };

  const wireVersionsOrMatchupsPane = (pane: Element) => {
    const pager = pane.querySelector<HTMLElement>('.pager[data-table-pager]');
    if (!pager) return;
    const ctrl = client.bindClientTablePager(pager, {
      pageSize,
      getTbody: () => pane.querySelector('tbody'),
    });
    if (ctrl) panePagers.set(pane, {reset: () => ctrl.apply(true)});
  };

  const wireH2hTable = (table: HTMLTableElement) => {
    client.bindSortableTable(table, {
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
    const tbl = matchupsSec.querySelector(
      `.profile-pane[data-ladder="${client.escapeAttr(ladKey)}"] .h2h-table`
    );
    if (tbl) initialH2hHtml[ladKey] = tbl.innerHTML;
  };
  captureDefaultH2h(curLad);

  const applyCompare = async (targetKey: string) => {
    curCmp = targetKey || 'none';
    const seq = ++compareFetchSeq;
    const fetchLad = curLad;
    const ladData = profileData[curLad];
    const pane = matchupsSec?.querySelector(
      `.profile-pane[data-ladder="${client.escapeAttr(curLad)}"]`
    );
    const tbl = pane?.querySelector<HTMLTableElement>('.h2h-table');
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
      `#matches .profile-pane[data-ladder="${client.escapeAttr(curLad)}"]`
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

    if (
      (curVer === 'all' || !ladData.multiVersion) &&
      curOpp === 'all' &&
      matchPage === 1 &&
      initialMatchHtml[curLad]
    ) {
      if (tbody) tbody.innerHTML = initialMatchHtml[curLad];
      client.updateTablePager(pager, 1, expectedTotal, pageSize);
      if (scrollMatches && matchesSec) matchesSec.scrollIntoView();
      return;
    }

    if (expectedTotal === 0) {
      renderMatchesList(tbody, [], Math.floor(Date.now() / 1000));
      client.updateTablePager(pager, 1, 0, pageSize);
      if (scrollMatches && matchesSec) matchesSec.scrollIntoView();
      return;
    }

    client.updateTablePager(pager, matchPage, expectedTotal, pageSize);

    try {
      const scopeParam = ladData.slotScope
        ? `slot=${encodeURIComponent(ladData.slotScope)}`
        : `ladder=${encodeURIComponent(ladData.ladderId)}`;
      let qs =
        `?${scopeParam}&agent=${encodeURIComponent(agentSlug)}` +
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
      client.updateTablePager(pager, data.page || matchPage, total, pageSize);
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
    let hasStreaks = false;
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
      const recEl = document.getElementById('stat-record');
      if (recEl) recEl.innerHTML = s.record;
      const telEl = document.getElementById('stat-telemetry');
      if (telEl) telEl.innerHTML = s.telemetry;
      if (peakTbody) {
        peakTbody.innerHTML = s.peak;
        pt?.localize(peakTbody);
      }
      if (peakWrap) peakWrap.classList.toggle('hide', !s.peak);
      if (streaksTbody) streaksTbody.innerHTML = s.streak;
      hasStreaks = Boolean(s.streak);
      if (streaksWrap) streaksWrap.classList.toggle('hide', !hasStreaks);
    }
    const poolSec = document.getElementById('pool');
    const poolEl = document.getElementById('profile-pool');
    if (poolEl) {
      const poolHtml = ladData.pool
        ? (ladData.pool[curVer] !== undefined ? ladData.pool[curVer] : (ladData.pool.all || ''))
        : '';
      poolEl.innerHTML = poolHtml;
      (poolSec || poolEl).classList.toggle('hide', !poolHtml);
    }
    const reignHtml = ladData.reign
      ? (ladData.reign[curVer] !== undefined ? ladData.reign[curVer] : (ladData.reign.all || ''))
      : '';
    const tbody = reignHtml ? ensureReignTbody() : reignTbody;
    if (tbody) tbody.innerHTML = reignHtml;
    const hasReign = Boolean(reignHtml);
    if (reignWrap) reignWrap.classList.toggle('hide', !hasReign);
    if (careerGrid) {
      careerGrid.classList.toggle('hide', !hasStreaks && !hasReign);
      careerGrid.classList.toggle('two-col', hasStreaks && hasReign);
    }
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
  ): HTMLElement | undefined => {
    if (!sec || !html) return undefined;
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    const pane = tmp.firstElementChild as HTMLElement | null;
    if (!pane) return undefined;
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

  const syncPickersWrap = () => {
    if (!controlsPickers) return;
    const hasVisible =
      Boolean(seasonPicker && !seasonPicker.classList.contains('hide')) ||
      Boolean(verPicker && !verPicker.classList.contains('hide'));
    controlsPickers.classList.toggle('hide', !hasVisible);
  };

  const syncSlotAndSeason = (ladKey: string) => {
    const slot = slotByKey[ladKey];
    slotRadios.forEach(r => { r.checked = r.value === slot; });
    const seasons = slot ? (slotSeasons[slot] || []) : [];
    const showSeason =
      seasons.length > 1 ||
      (seasons.length === 1 && seasons[0].name.toLowerCase() !== slot);
    if (seasonSelect) {
      seasonSelect.replaceChildren(...seasons.map(s => {
        const opt = document.createElement('option');
        opt.value = s.key;
        opt.textContent = s.name;
        return opt;
      }));
      seasonSelect.value = ladKey;
    }
    if (seasonPicker) seasonPicker.classList.toggle('hide', !showSeason);
    syncPickersWrap();
  };

  const showLadder = (ladKey: string) => {
    const ladData = profileData[ladKey];
    if (!ladData) return;
    curLad = ladKey;
    curVer = 'all';
    curOpp = 'all';
    syncSlotAndSeason(ladKey);
    document.querySelectorAll<HTMLElement>('.profile-pane').forEach(p => {
      const isCurrent = p.dataset.ladder === ladKey;
      p.classList.toggle('hide', !isCurrent);
      if (isCurrent) panePagers.get(p)?.reset();
    });
    if (matchupsSec) {
      const mp = matchupsSec.querySelector<HTMLElement>(
        `.profile-pane[data-ladder="${client.escapeAttr(ladKey)}"]`
      );
      matchupsSec.classList.toggle('hide', !mp || mp.dataset.empty === 'true');
    }
    if (verSelect) {
      verSelect.innerHTML = ladData.optionsHtml;
      verSelect.value = 'all';
    }
    if (verPicker) verPicker.classList.toggle('hide', !ladData.multiVersion);
    syncPickersWrap();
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
    syncSlotAndSeason(ladKey);
    try {
      if (!pendingLadderFetches[ladKey]) {
        const url =
          `/projects/${encodeURIComponent(agentSlug)}/ladders/${encodeURIComponent(ladKey)}.json`;
        pendingLadderFetches[ladKey] = fetch(url, {
          cache: 'no-cache',
          headers: {Accept: 'application/json'},
        }).then(
          res => (res.ok ? res.json() as Promise<LazyLadderPayload> : undefined)
        ).finally(() => {
          delete pendingLadderFetches[ladKey];
        });
      }
      const payload = await pendingLadderFetches[ladKey];
      if (payload?.clientData) mountLadderPayload(ladKey, payload);
    } catch {}
    if (seq !== ladderSwitchSeq) return false;
    if (!hasOwn(profileData, ladKey)) {
      syncSlotAndSeason(curLad);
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
  slotRadios.forEach(r => r.addEventListener('change', () => {
    const target = slotSeasons[r.value]?.[0]?.key;
    if (!target) return;
    applyLadder(target).then(ok => {
      if (ok && curLad === target) syncUrl(`#${target}`);
    }).catch(() => {});
  }));
  client.bindHorizontalArrowNav(
    document.querySelector('.controls-bar > nav[aria-label="Format"]')
  );
  seasonSelect?.addEventListener('change', () => {
    const target = seasonSelect.value;
    applyLadder(target).then(ok => {
      if (ok && curLad === target) syncUrl(`#${target}`);
    }).catch(() => {});
  });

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
    client.bindExpandableRows(versionsSec, {
      rowSelector: 'tr.battle-row[data-vrow]',
      ignoreSelector: 'a, button, th, input, label',
      onToggle: row => {
        const detail = row.nextElementSibling;
        if (!detail?.classList.contains('battle-detail-row')) return;
        const open = !detail.classList.toggle('hide');
        row.classList.toggle('expanded', open);
        row.setAttribute('aria-expanded', open ? 'true' : 'false');
      },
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
      const rawRate = inp.dataset.rate ? Number(inp.dataset.rate) : undefined;
      const rate = rawRate !== undefined && Number.isFinite(rawRate) && rawRate > 0
        ? rawRate
        : undefined;
      const nowTs = Number(inp.dataset.now) || Math.floor(Date.now() / 1000);
      const parsedCurve = parsePrecisionCurve(inp.dataset.curve);
      const evaluated = evaluatePrecisionCurve(
        {
          se: seNow,
          infoPerMatch: info,
          matchesPerDay: rate,
          curve: parsedCurve.length > 1 ? parsedCurve : undefined,
          tailInfoPerMatch: info,
          tailMatchesPerDay: rate,
        },
        ciVal,
        nowTs
      );
      if (evaluated.matchesNeeded <= 0) {
        out.innerHTML = '<span class="yes">Reached</span>';
        return;
      }
      let html = `<strong>+${evaluated.matchesNeeded}</strong>`;
      if (evaluated.estimatedAt !== undefined && Number.isFinite(evaluated.estimatedAt)) {
        const d = new Date(evaluated.estimatedAt * 1000);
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
    client.refreshRelativeTimestamps(document);
  }, 30000);
});
