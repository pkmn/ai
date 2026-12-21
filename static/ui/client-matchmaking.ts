import * as ratings from '../../server/ratings';

import * as client from './client';
import * as fmt from './format';
import * as mm from './matchmaking';

const STEPS = 10;

(() => {
  const data = client.readJsonScript<mm.MatchmakingClientPayload>('mm-data');
  if (!data || !Array.isArray(data.ladders) || data.ladders.length === 0) return;

  let scope = data.initialScope || 'all';
  const overrides: mm.QueueOutcomeMode[] = new Array<mm.QueueOutcomeMode>(STEPS).fill('E');
  const expanded = new Set<number>();

  const matchmakingRoot = document.getElementById('matchmaking');
  const readEloShift = (): number => Number(matchmakingRoot?.dataset.anchorShift) || 0;
  const resetBtn = document.getElementById('mm-reset');
  let activeTab = 'queue';
  let lastOverrideCount = 0;
  const syncResetVisibility = () => {
    resetBtn?.classList.toggle('hide', lastOverrideCount === 0 || activeTab !== 'queue');
  };

  const renderQueue = () => {
    const showCross = data.page === 'battles' && scope === 'all';
    const crossSchedule = showCross
      ? ratings.resolveCrossLadderSchedule(
        data.ladders.filter(l => l.matchmakingWeight !== 0),
        {
          ladderWeightEpoch: data.ladderWeightEpoch ?? 0,
          configuredLadderWeightTotal: data.configuredLadderWeightTotal,
          hasAnyLadderWeight: data.hasAnyLadderWeight,
        }
      )
      : undefined;
    const showAging = showCross && (
      !crossSchedule?.hasWeights || crossSchedule.effectiveNormalWeight > 0
    );
    const res = mm.projectClientMatchmakingQueue(data, scope, overrides, STEPS);
    const tbody = document.getElementById('mm-queue-tbody');
    if (!tbody) return;

    document.getElementById('mm-cross-wrap')?.classList.toggle('hide', !showCross);
    document.getElementById('mm-ladder-th')?.classList.toggle('hide', !showCross);
    document.getElementById('mm-age-th')?.classList.toggle('hide', !showAging);
    const heading = document.getElementById('mm-queue-heading');
    if (heading) {
      const scoped = data.ladders.find(l => l.id === scope);
      heading.textContent = showCross ? 'Queue' : (scoped ? `${scoped.name} Queue` : 'Queue');
    }
    document.querySelectorAll('.mm-aging-term, .mm-aging-def').forEach(el => {
      el.classList.toggle('hide', !showAging);
    });

    lastOverrideCount = res.overrideCount;
    syncResetVisibility();

    const summaryEl = document.getElementById('mm-summary');
    if (summaryEl) {
      if (res.schedule[0]) {
        const first = res.schedule[0];
        summaryEl.innerHTML = String(
          mm.renderMatchmakingSummary({
            showCross,
            ladderName: first.ladderName,
            agentA: first.p1.agent,
            agentB: first.p2.agent,
          })
        );
      } else {
        summaryEl.textContent = '';
      }
    }

    const eloShift = readEloShift();
    tbody.innerHTML = res.schedule
      .map(row => String(
        mm.renderQueueRowPair({
          row,
          showCross,
          showAging,
          expanded: expanded.has(row.step),
          eloShift,
        })
      ))
      .join('');
  };

  matchmakingRoot?.addEventListener('pkmn-anchor-change', () => {
    if (lastOverrideCount > 0) {
      renderQueue();
      return;
    }
    const shift = readEloShift();
    matchmakingRoot.querySelectorAll<HTMLElement>('[data-mm-elo]').forEach(el => {
      el.textContent = String(Math.round(Number(el.dataset.mmElo) + shift));
    });
  });

  const queueTbody = document.getElementById('mm-queue-tbody');
  if (queueTbody) {
    queueTbody.addEventListener('click', ev => {
      const target = ev.target as Element | null;
      const wtlBtn = target?.closest<HTMLElement>('button[data-wtl]');
      if (!wtlBtn) return;
      ev.stopPropagation();
      const s = Number(wtlBtn.dataset.wtlStep);
      overrides[s] = (wtlBtn.dataset.wtl as mm.QueueOutcomeMode) || 'E';
      for (let k = s + 1; k < STEPS; k++) overrides[k] = 'E';
      renderQueue();
    });
    client.bindExpandableRows(queueTbody, {
      rowSelector: 'tr.battle-row[data-mm-step]',
      ignoreSelector: 'a, button',
      onToggle: tr => {
        const s = Number(tr.dataset.mmStep);
        const det = queueTbody.querySelector(`tr[data-mm-detail="${s}"]`);
        const open = !expanded.has(s);
        if (open) expanded.add(s);
        else expanded.delete(s);
        tr.classList.toggle('expanded', open);
        tr.setAttribute('aria-expanded', open ? 'true' : 'false');
        det?.classList.toggle('hide', !open);
      },
    });
  }

  resetBtn?.addEventListener('click', () => {
    overrides.fill('E');
    renderQueue();
  });

  document.querySelectorAll<HTMLInputElement>('input[name="mmscope"]').forEach(r => {
    r.addEventListener('change', () => {
      scope = r.value;
      overrides.fill('E');
      expanded.clear();
      renderQueue();
    });
  });

  document.querySelectorAll<HTMLInputElement>('input[name="mmtab"]').forEach(r => {
    r.addEventListener('change', () => {
      activeTab = r.value;
      for (const name of ['queue', 'entrants', 'pairs']) {
        document.getElementById(`mm-pane-${name}`)?.classList.toggle('hide', name !== r.value);
      }
      syncResetVisibility();
    });
  });

  const pairFilter = document.getElementById('mm-pair-filter') as HTMLSelectElement | null;
  const pairsTbody = document.getElementById('mm-pairs-tbody');
  const pairsPager = document.getElementById('mm-pairs-pager');
  if (pairsTbody && data.ladders[0]) {
    const ladder = data.ladders[0];
    const pairPageSize = Number(pairsPager?.dataset.pageSize) || fmt.TABLE_PAGE_SIZE;
    let allScored: {pairs: ratings.ScoredPair[]; elos: Float64Array} | undefined;
    let pairsPage = 1;

    const getAllPairs = () => {
      if (!allScored) {
        const built = mm.buildClientProjectionEntry({
          spec: ladder,
          pairs: ladder.pairs,
          lastMatchNumber: ladder.lastMatchNumber,
          exploit: data.exploit,
          hasResidency: data.hasResidency,
        });
        const evalRes = ratings.evaluateLadderMatchmaking(built.entry.state, data.exploit);
        allScored = {pairs: evalRes.pairs, elos: built.elos};
      }
      return allScored;
    };

    const applyPairsPage = () => {
      const {pairs, elos} = getAllPairs();
      const v = pairFilter ? pairFilter.value : 'all';
      const idxFilter = v === 'all' ? -1 : Number(v);
      const matching = idxFilter < 0
        ? pairs
        : pairs.filter(p => p.agentI === idxFilter || p.agentJ === idxFilter);
      const state = client.updateTablePager(pairsPager, pairsPage, matching.length, pairPageSize);
      pairsPage = state.page;
      const start = (pairsPage - 1) * pairPageSize;
      pairsTbody.innerHTML = matching.slice(start, start + pairPageSize).map((p, k) => String(
        mm.renderPairRow({
          rankNum: start + k + 1,
          agentA: ladder.agents[p.agentI],
          agentB: ladder.agents[p.agentJ],
          diffElo: Math.abs(Math.round(elos[p.agentI] - elos[p.agentJ])),
          pair: p,
        })
      )).join('');
    };

    pairFilter?.addEventListener('change', () => {
      pairsPage = 1;
      applyPairsPage();
    });
    pairsPager?.querySelector('[data-pager-prev]')?.addEventListener('click', () => {
      if (pairsPage > 1) {
        pairsPage--;
        applyPairsPage();
      }
    });
    pairsPager?.querySelector('[data-pager-next]')?.addEventListener('click', () => {
      pairsPage++;
      applyPairsPage();
    });
  }

  let lastPtr = '';
  let activeTermCls: string | undefined;
  const clearTermHighlight = () => {
    if (!activeTermCls) return;
    const cls = activeTermCls;
    activeTermCls = undefined;
    document.querySelectorAll('.mm-table').forEach(tbl => tbl.classList.remove(cls));
  };
  document.addEventListener('pointerdown', ev => {
    lastPtr = ev.pointerType;
    const target = ev.target as Element | null;
    if (!target?.closest('.mm-term')) clearTermHighlight();
  }, true);
  window.addEventListener('scroll', clearTermHighlight, {capture: true, passive: true});
  window.addEventListener('resize', clearTermHighlight, {passive: true});
  document.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') clearTermHighlight();
  });

  document.querySelectorAll<HTMLElement>('.mm-term').forEach(term => {
    const cls = `hl-${term.dataset.hl ?? ''}`;
    term.addEventListener('pointerenter', ev => {
      if (ev.pointerType !== 'mouse') return;
      document.querySelectorAll('.mm-table').forEach(tbl => tbl.classList.add(cls));
    });
    term.addEventListener('pointerleave', ev => {
      if (ev.pointerType !== 'mouse') return;
      document.querySelectorAll('.mm-table').forEach(tbl => tbl.classList.remove(cls));
    });
    term.addEventListener('click', () => {
      if (lastPtr !== 'touch' && lastPtr !== 'pen') return;
      if (activeTermCls === cls) {
        clearTermHighlight();
        return;
      }
      clearTermHighlight();
      activeTermCls = cls;
      document.querySelectorAll('.mm-table').forEach(tbl => tbl.classList.add(cls));
    });
  });

  client.bindAllClientTablePagers(matchmakingRoot ?? document);
})();
