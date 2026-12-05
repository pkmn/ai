import {formatAdminReason, formatAge} from './admin-format';
import * as ai from './ai-panel';
import * as fmt from './format';
import * as viewer from './viewer-bridge';

interface AdminLiveMeta {
  updatedAt?: number;
  format?: string;
  phase?: string;
  activeSlot?: 'p1' | 'p2';
  startedAt?: number;
  turnStartedAt: number;
  p1Bank?: number;
  p2Bank?: number;
}

interface AdminLiveBattlePayload {
  ladderId: string;
  game?: number;
  format?: string;
  phase?: string;
  activeSlot?: 'p1' | 'p2';
  startedAt?: number;
  turnStartedAt: number;
  p1: {bankSeconds?: number};
  p2: {bankSeconds?: number};
}

interface SubmissionStatusPayload {
  label: string;
  reason?: string;
  nextEligibleAt?: number;
}

interface AdminPagerPayload {
  page?: number;
  total?: number;
  pageSize?: number;
  rowsHtml?: string;
  metaHtml?: string;
}

interface AdminRegistrationsPayload {
  generatedAt?: number;
  checkedAt?: number;
  innerHtml?: string;
}

interface AdminSystemEventPayload {
  generatedAt?: number;
  lastHeartbeatAt?: number;
  arena?: {audit?: {completedAt?: number}};
  auditMetaHtml?: string;
  cardsHtml?: string;
  liveBattle?: AdminLiveBattlePayload;
  liveUpdatedAt?: number;
  liveBattleHtml?: string;
  laddersRowsHtml?: string;
  laddersMetaHtml?: string;
  smokeQueueHtml?: string;
}

interface AdminSmokeQueuePayload {
  generatedAt?: number;
  innerHtml?: string;
  queueLineHtml?: string;
}

ai.installAiChartInteraction();

document.addEventListener('DOMContentLoaded', () => {
  const feedback = document.getElementById('admin-feedback');
  const showFeedback = (msg: string, isError: boolean) => {
    if (!feedback) return;
    feedback.textContent = msg;
    feedback.className = isError ? 'admin-feedback no' : 'admin-feedback';
  };

  const localizeNode = (el: Element) => {
    fmt.getPkmnTime()?.localize(el);
  };

  const localizeText = (text: string): string => {
    const pt = fmt.getPkmnTime();
    return pt ? pt.text(text) : text;
  };

  const postJson = async (url: string, body: Record<string, unknown>) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({})) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(
        typeof data.error === 'string' ? data.error : `Request failed (${res.status})`
      );
    }
    return data;
  };

  const projectsTbody = document.getElementById('projects-tbody') as HTMLTableSectionElement | null;

  const toggleProjectRow = (row: HTMLTableRowElement) => {
    const slug = row.dataset.agentRow;
    if (!slug || !projectsTbody) return;
    const detailRow = projectsTbody.querySelector<HTMLTableRowElement>(
      `tr[data-detail-for="${slug}"]`
    );
    if (!detailRow) return;
    const open = detailRow.classList.contains('hide');
    detailRow.classList.toggle('hide', !open);
    row.classList.toggle('expanded', open);
    row.setAttribute('aria-expanded', open ? 'true' : 'false');
  };

  if (projectsTbody) {
    const updateRowStatus = (
      row: HTMLTableRowElement | null,
      slug: string,
      st: SubmissionStatusPayload | undefined
    ) => {
      if (!row || !st) return;
      const labelEl = row.querySelector<HTMLElement>('.status-label');
      const reasonEl = row.querySelector<HTMLElement>('.status-reason');
      if (labelEl) {
        labelEl.textContent = st.label;
        labelEl.className = `status-label ${
          st.label === 'Eligible' ? 'yes' : st.label === 'Ineligible' ? 'no' : 'muted'
        }`;
      }
      if (reasonEl) {
        const reasonText = localizeText(st.reason || '');
        reasonEl.textContent = formatAdminReason(reasonText);
        reasonEl.title = reasonText;
        reasonEl.classList.toggle('hide', !st.reason);
      }
      const head = row.querySelector<HTMLElement>('.status-head');
      if (head) {
        let actions = head.querySelector<HTMLElement>('.status-actions');
        let refundBtn = head.querySelector<HTMLButtonElement>('button[data-action="refund"]');
        if (st.nextEligibleAt !== undefined) {
          if (!refundBtn) {
            if (!actions) {
              actions = document.createElement('span');
              actions.className = 'status-actions';
              head.appendChild(actions);
            }
            refundBtn = document.createElement('button');
            refundBtn.type = 'button';
            refundBtn.className = 'btn-sm';
            refundBtn.dataset.action = 'refund';
            refundBtn.dataset.agent = slug;
            refundBtn.textContent = 'Refund';
            const limitBtn = actions.querySelector('button[data-action="smoke-limit"]');
            actions.insertBefore(refundBtn, limitBtn || null);
          }
        } else if (refundBtn) {
          refundBtn.remove();
          if (actions?.children.length === 0) {
            actions.remove();
          }
        }
      }
    };

    projectsTbody.addEventListener('change', ev => {
      const target = ev.target as Element | null;
      const cb = target?.closest<HTMLInputElement>('input.ladder-toggle');
      if (!cb) return;
      (async () => {
        const slug = cb.dataset.agent || '';
        const slot = cb.dataset.slot || '';
        const qualified = cb.checked;
        cb.disabled = true;
        cb.dataset.pending = '1';
        try {
          const data = await postJson(
            `/api/admin/agents/${encodeURIComponent(slug)}/ladders`,
            {slot, qualified}
          );
          updateRowStatus(
            cb.closest('tr'),
            slug,
            data.submissionStatus as SubmissionStatusPayload | undefined
          );
          showFeedback(
            `${qualified ? 'Enabled ' : 'Disabled '}${slot.toUpperCase()} for ${slug}.`,
            false
          );
        } catch (err) {
          cb.checked = !qualified;
          showFeedback(
            err instanceof Error && err.message
              ? err.message
              : 'Failed updating ladder eligibility.',
            true
          );
        } finally {
          delete cb.dataset.pending;
          cb.disabled = false;
        }
      })().catch(() => {});
    });

    projectsTbody.addEventListener('click', ev => {
      const target = ev.target as Element | null;
      const actionBtn = target?.closest<HTMLButtonElement>('button[data-action]');
      if (actionBtn) {
        const action = actionBtn.dataset.action;
        if (action === 'refund') {
          const slug = actionBtn.dataset.agent || '';
          actionBtn.disabled = true;
          postJson(`/api/admin/agents/${encodeURIComponent(slug)}/refund-cooldown`, {})
            .then(() => { window.location.reload(); })
            .catch(err => {
              actionBtn.disabled = false;
              showFeedback(
                err instanceof Error && err.message ? err.message : 'Failed refunding cooldown.',
                true
              );
            });
          return;
        }
        if (action === 'smoke-limit') {
          const slug = actionBtn.dataset.agent || '';
          const nextUnlimited = actionBtn.dataset.unlimited !== 'true';
          actionBtn.disabled = true;
          postJson(
            `/api/admin/agents/${encodeURIComponent(slug)}/smoke-limit`,
            {unlimited: nextUnlimited}
          ).then(data => {
            const agent = data.agent as {unlimitedSmokeTests?: boolean} | undefined;
            const unlimited = Boolean(agent?.unlimitedSmokeTests);
            actionBtn.dataset.unlimited = unlimited ? 'true' : 'false';
            actionBtn.className = unlimited ? 'btn-sm btn-warn' : 'btn-sm';
            actionBtn.textContent = unlimited ? 'Unlimited' : 'Limited';
            actionBtn.title = unlimited
              ? 'Re-enable the 3-per-24h failed/discarded diagnostic rate limit'
              : 'Disable the 3-per-24h failed/discarded diagnostic rate limit';
            const row = actionBtn.closest('tr');
            if (row) {
              updateRowStatus(
                row,
                slug,
                data.submissionStatus as SubmissionStatusPayload | undefined
              );
            }
            showFeedback(
              `${unlimited ? 'Disabled ' : 'Re-enabled '}3/24h diagnostic limit for ${slug}.`,
              false
            );
          }).catch(err => {
            showFeedback(
              err instanceof Error && err.message
                ? err.message
                : 'Failed updating 3/24h diagnostic limit.',
              true
            );
          }).finally(() => {
            actionBtn.disabled = false;
          });
          return;
        }
        if (action === 'unquarantine') {
          const slug = actionBtn.dataset.agent || '';
          const version = actionBtn.dataset.version || '';
          actionBtn.disabled = true;
          postJson(
            `/api/admin/versions/${encodeURIComponent(slug)}/` +
              `${encodeURIComponent(version)}/unquarantine`,
            {}
          ).then(() => { window.location.reload(); }).catch(err => {
            actionBtn.disabled = false;
            showFeedback(
              err instanceof Error && err.message
                ? err.message
                : 'Failed unquarantining version.',
              true
            );
          });
          return;
        }
        if (action === 'retire') {
          const group = actionBtn.closest('.action-group');
          if (!group || group.querySelector('.confirm-retire')) return;
          actionBtn.classList.add('hide');

          const confirmBtn = document.createElement('button');
          confirmBtn.type = 'button';
          confirmBtn.className = 'btn-sm btn-danger inline-confirm confirm-retire';
          confirmBtn.textContent = 'Confirm retire';

          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'btn-sm';
          cancelBtn.textContent = 'Cancel';

          const cleanup = () => {
            confirmBtn.remove();
            cancelBtn.remove();
            actionBtn.classList.remove('hide');
          };

          cancelBtn.addEventListener('click', cleanup);
          confirmBtn.addEventListener('click', () => {
            confirmBtn.disabled = true;
            cancelBtn.disabled = true;
            const ladderEnc = encodeURIComponent(actionBtn.dataset.ladder || '');
            const agentEnc = encodeURIComponent(actionBtn.dataset.agent || '');
            const verEnc = encodeURIComponent(actionBtn.dataset.version || '');
            postJson(`/api/admin/ladders/${ladderEnc}/entries/${agentEnc}/${verEnc}/retire`, {})
              .then(() => { window.location.reload(); })
              .catch(err => {
                cleanup();
                showFeedback(
                  err instanceof Error && err.message ? err.message : 'Failed retiring entry.',
                  true
                );
              });
          });

          group.appendChild(confirmBtn);
          group.appendChild(cancelBtn);
          return;
        }
        if (action === 'discard') {
          const group = actionBtn.closest('.action-group');
          if (!group || group.querySelector('.confirm-discard')) return;
          const siblings = Array.from(group.querySelectorAll('button'));
          siblings.forEach(b => b.classList.add('hide'));

          const confirmBtn = document.createElement('button');
          confirmBtn.type = 'button';
          confirmBtn.className = 'btn-sm btn-danger inline-confirm confirm-discard';
          confirmBtn.textContent = 'Confirm discard';

          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'btn-sm';
          cancelBtn.textContent = 'Cancel';

          const cleanup = () => {
            confirmBtn.remove();
            cancelBtn.remove();
            siblings.forEach(b => b.classList.remove('hide'));
          };

          cancelBtn.addEventListener('click', cleanup);
          confirmBtn.addEventListener('click', () => {
            confirmBtn.disabled = true;
            cancelBtn.disabled = true;
            const verIdEnc = encodeURIComponent(actionBtn.dataset.versionId || '');
            postJson(`/api/admin/versions/${verIdEnc}/discard`, {})
              .then(() => { window.location.reload(); })
              .catch(err => {
                cleanup();
                showFeedback(
                  err instanceof Error && err.message
                    ? err.message
                    : 'Failed discarding staged version.',
                  true
                );
              });
          });

          group.appendChild(confirmBtn);
          group.appendChild(cancelBtn);
          return;
        }
        if (action === 'wipe' || action === 'wipe-pool') {
          const group = actionBtn.closest('.action-group');
          if (!group || group.querySelector('.confirm-wipe')) return;
          const siblings = Array.from(group.querySelectorAll('button'));
          siblings.forEach(b => b.classList.add('hide'));

          const confirmBtn = document.createElement('button');
          confirmBtn.type = 'button';
          confirmBtn.className = 'btn-sm btn-danger inline-confirm confirm-wipe';
          confirmBtn.textContent = 'Confirm wipe';

          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'btn-sm';
          cancelBtn.textContent = 'Cancel';

          const cleanup = () => {
            confirmBtn.remove();
            cancelBtn.remove();
            siblings.forEach(b => b.classList.remove('hide'));
          };

          cancelBtn.addEventListener('click', cleanup);
          confirmBtn.addEventListener('click', () => {
            confirmBtn.disabled = true;
            cancelBtn.disabled = true;
            const url = action === 'wipe-pool'
              ? `/api/admin/agents/${encodeURIComponent(actionBtn.dataset.agent || '')}/pools/` +
                `${encodeURIComponent(actionBtn.dataset.ladder || '')}/wipe`
              : `/api/admin/versions/${encodeURIComponent(actionBtn.dataset.versionId || '')}/wipe`;
            const errMsg = action === 'wipe-pool'
              ? 'Failed wiping saved teams.'
              : 'Failed wiping version.';
            postJson(url, {})
              .then(() => { window.location.reload(); })
              .catch(err => {
                cleanup();
                showFeedback(err instanceof Error && err.message ? err.message : errMsg, true);
              });
          });

          group.appendChild(confirmBtn);
          group.appendChild(cancelBtn);
          return;
        }
        if (action === 'quarantine') {
          const group = actionBtn.closest('.action-group');
          if (!group || group.querySelector('.confirm-quarantine')) return;
          const siblings = Array.from(group.querySelectorAll('button'));
          siblings.forEach(b => b.classList.add('hide'));

          const input = document.createElement('input');
          input.type = 'text';
          input.className = 'reason-input';
          input.placeholder = 'Reason (optional)';
          input.maxLength = 240;

          const confirmBtn = document.createElement('button');
          confirmBtn.type = 'button';
          confirmBtn.className = 'btn-sm btn-danger inline-confirm confirm-quarantine';
          confirmBtn.textContent = 'Confirm';

          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'btn-sm';
          cancelBtn.textContent = 'Cancel';

          const cleanup = () => {
            input.remove();
            confirmBtn.remove();
            cancelBtn.remove();
            siblings.forEach(b => b.classList.remove('hide'));
          };

          cancelBtn.addEventListener('click', cleanup);
          confirmBtn.addEventListener('click', () => {
            confirmBtn.disabled = true;
            cancelBtn.disabled = true;
            input.disabled = true;
            postJson(
              `/api/admin/versions/${encodeURIComponent(actionBtn.dataset.agent || '')}/` +
                `${encodeURIComponent(actionBtn.dataset.version || '')}/quarantine`,
              {reason: input.value.trim() || undefined}
            ).then(() => { window.location.reload(); }).catch(err => {
              cleanup();
              showFeedback(
                err instanceof Error && err.message ? err.message : 'Failed quarantining version.',
                true
              );
            });
          });

          group.appendChild(input);
          group.appendChild(confirmBtn);
          group.appendChild(cancelBtn);
          input.focus();
          return;
        }
      }

      if (target?.closest('a, button, input, label')) return;
      const row = target?.closest<HTMLTableRowElement>('tr.project-row');
      if (row) toggleProjectRow(row);
    });

    projectsTbody.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const target = ev.target as Element | null;
      if (target?.closest('a, button, input, label')) return;
      const row = target?.closest<HTMLTableRowElement>('tr.project-row');
      if (row) {
        ev.preventDefault();
        toggleProjectRow(row);
      }
    });
  }

  viewer.mountDiagnosticReplayController({
    apiPrefix: '/api/admin/diagnostics',
    rowSelector: 'tr.battle-row[data-diag-ids]',
  });

  const wireServerPager = (opts: {
    pagerId: string;
    tbodyId: string;
    sectionId: string;
    endpoint: string;
    errorMsg: string;
    onData?: (data: AdminPagerPayload) => void;
    onRefresh?: (data: AdminPagerPayload, tbody: HTMLElement) => void;
  }) => {
    const pager = document.getElementById(opts.pagerId);
    const tbody = document.getElementById(opts.tbodyId);
    if (!pager || !tbody) return undefined;
    const prevBtn = pager.querySelector<HTMLButtonElement>('[data-pager-prev]');
    const nextBtn = pager.querySelector<HTMLButtonElement>('[data-pager-next]');
    const pageSize = Number(pager.dataset.pageSize) || fmt.TABLE_PAGE_SIZE;
    let currentPage = 1;
    let fetchSeq = 0;
    let navigating = false;
    let refreshing = false;
    let pendingRefresh = false;

    const loadPage = async (targetPage: number, background = false) => {
      const seq = ++fetchSeq;
      if (!background) {
        navigating = true;
        if (prevBtn) prevBtn.disabled = true;
        if (nextBtn) nextBtn.disabled = true;
      }
      let clampedRetry = false;
      try {
        const res = await fetch(`${opts.endpoint}?page=${targetPage}&limit=${pageSize}`, {
          cache: 'no-cache',
          headers: {Accept: 'application/json'},
        });
        if (!res.ok) throw new Error(`Request failed (${res.status})`);
        const data = await res.json() as AdminPagerPayload;
        if (seq !== fetchSeq) return;
        const state = fmt.updateTablePager(
          pager,
          data.page || targetPage,
          data.total || 0,
          data.pageSize || pageSize
        );
        currentPage = state.page;
        if (state.page !== targetPage) {
          clampedRetry = true;
          await loadPage(state.page, background);
          return;
        }
        if (background && opts.onRefresh) {
          opts.onRefresh(data, tbody);
        } else if (typeof data.rowsHtml === 'string') {
          tbody.innerHTML = data.rowsHtml;
          localizeNode(tbody);
        }
        if (opts.onData) opts.onData(data);
        if (!background) {
          const sec = document.getElementById(opts.sectionId);
          if (sec) sec.scrollIntoView();
        }
      } catch (err) {
        if (seq !== fetchSeq) return;
        if (!background) {
          showFeedback(err instanceof Error && err.message ? err.message : opts.errorMsg, true);
          if (prevBtn) prevBtn.disabled = currentPage <= 1;
          if (nextBtn) nextBtn.disabled = false;
        }
      } finally {
        if (!background && !clampedRetry && seq === fetchSeq) {
          navigating = false;
          if (pendingRefresh) refresh().catch(() => {});
        }
      }
    };

    if (prevBtn) {
      prevBtn.addEventListener('click', () => {
        if (currentPage > 1) loadPage(currentPage - 1).catch(() => {});
      });
    }
    if (nextBtn) {
      nextBtn.addEventListener('click', () => {
        loadPage(currentPage + 1).catch(() => {});
      });
    }

    const isNavigating = () => navigating;
    const refresh = async () => {
      if (refreshing || navigating) {
        pendingRefresh = true;
        return;
      }
      refreshing = true;
      try {
        do {
          pendingRefresh = false;
          await loadPage(currentPage, true);
        } while (pendingRefresh && !isNavigating());
      } finally {
        refreshing = false;
      }
    };

    return {refresh};
  };

  const projectsTotalEl = document.getElementById('projects-total');
  const syncProjectsMeta = (data: AdminPagerPayload) => {
    if (projectsTotalEl && typeof data.total === 'number') {
      projectsTotalEl.textContent = String(data.total);
    }
    if (typeof data.metaHtml === 'string' && data.metaHtml) {
      const curMeta = document.getElementById('projects-meta');
      if (curMeta && curMeta.outerHTML !== data.metaHtml) {
        curMeta.outerHTML = data.metaHtml;
      }
    }
  };

  const patchProjectsTbody = (data: AdminPagerPayload, tbody: HTMLElement) => {
    if (typeof data.rowsHtml !== 'string') return;
    const tmp = document.createElement('tbody');
    tmp.innerHTML = data.rowsHtml;
    localizeNode(tmp);
    const curMap = new Map<
      string,
      {row: HTMLTableRowElement; detail: HTMLTableRowElement | null}
    >();
    tbody.querySelectorAll<HTMLTableRowElement>('tr[data-agent-row]').forEach(r => {
      const slug = r.dataset.agentRow;
      if (slug) {
        curMap.set(slug, {
          row: r,
          detail: tbody.querySelector<HTMLTableRowElement>(`tr[data-detail-for="${slug}"]`),
        });
      }
    });
    const nextRows = Array.from(tmp.querySelectorAll<HTMLTableRowElement>('tr[data-agent-row]'));
    const seen = new Set<string>();
    let cursor: Element | null = tbody.firstElementChild;
    for (const nextRow of nextRows) {
      const slug = nextRow.dataset.agentRow || '';
      const nextDetail = tmp.querySelector<HTMLTableRowElement>(`tr[data-detail-for="${slug}"]`);
      seen.add(slug);
      const existing = curMap.get(slug);
      let targetRow: HTMLTableRowElement = nextRow;
      let targetDetail: HTMLTableRowElement | null = nextDetail;
      if (existing) {
        const curRow = existing.row;
        const expanded = curRow.classList.contains('expanded');
        const nextClass = expanded ? `${nextRow.className} expanded` : nextRow.className;
        if (curRow.className !== nextClass) curRow.className = nextClass;
        const curCells = curRow.cells;
        const nextCells = nextRow.cells;
        for (let c = 0; c < curCells.length && c < nextCells.length; c++) {
          const ct = curCells[c];
          const nt = nextCells[c];
          if (c === 2) {
            const curChecks = ct.querySelectorAll<HTMLInputElement>('input.ladder-toggle');
            const nextChecks = nt.querySelectorAll<HTMLInputElement>('input.ladder-toggle');
            if (curChecks.length === nextChecks.length) {
              for (let k = 0; k < curChecks.length; k++) {
                const cc = curChecks[k];
                const nc = nextChecks[k];
                if (cc.dataset.pending) continue;
                if (cc.checked !== nc.checked) cc.checked = nc.checked;
                if (cc.disabled !== nc.disabled) cc.disabled = nc.disabled;
                const cl = cc.parentElement;
                const nl = nc.parentElement;
                if (cl && nl && cl.className !== nl.className) cl.className = nl.className;
              }
              continue;
            }
          }
          if (c === 3 && ct.querySelector('button:disabled')) continue;
          if (ct.className !== nt.className) ct.className = nt.className;
          if (ct.innerHTML !== nt.innerHTML) ct.innerHTML = nt.innerHTML;
        }
        const curDetail = existing.detail;
        if (curDetail && nextDetail) {
          if (!curDetail.querySelector(
            '.inline-confirm, button[data-action="unquarantine"]:disabled, tr.battle-row.expanded'
          )) {
            const curCell = curDetail.cells[0];
            const nextCell = nextDetail.cells[0];
            if (curCell && nextCell && curCell.innerHTML !== nextCell.innerHTML) {
              curCell.innerHTML = nextCell.innerHTML;
            }
          }
        }
        targetRow = curRow;
        targetDetail = curDetail || nextDetail;
      }
      if (targetRow !== cursor) tbody.insertBefore(targetRow, cursor);
      else cursor = cursor.nextElementSibling;
      if (targetDetail) {
        if (targetDetail !== cursor) tbody.insertBefore(targetDetail, cursor);
        else cursor = cursor.nextElementSibling;
      }
    }
    curMap.forEach((existing, slug) => {
      if (!seen.has(slug)) {
        existing.row.remove();
        if (existing.detail) existing.detail.remove();
      }
    });
  };

  const projectsPager = wireServerPager({
    pagerId: 'projects-pager',
    tbodyId: 'projects-tbody',
    sectionId: 'projects',
    endpoint: '/api/admin/projects.json',
    errorMsg: 'Failed loading projects page.',
    onData: syncProjectsMeta,
    onRefresh: patchProjectsTbody,
  });

  wireServerPager({
    pagerId: 'wiki-pager',
    tbodyId: 'wiki-tbody',
    sectionId: 'wiki',
    endpoint: '/api/admin/wiki-edits.json',
    errorMsg: 'Failed loading wiki edits page.',
  });

  const sysHead = document.getElementById('system-head');
  const sysCards = document.getElementById('system-cards');
  const laddersTotalEl = document.getElementById('ladders-total');
  const laddersTbody = document.getElementById('ladders-tbody') as HTMLTableSectionElement | null;
  const smokeSection = document.getElementById('smoke-queue');
  const regSection = document.getElementById('registrations');

  let lastHbAt = sysCards?.dataset.heartbeatAt ? Number(sysCards.dataset.heartbeatAt) : NaN;
  let lastAuditAt = sysCards?.dataset.auditAt ? Number(sysCards.dataset.auditAt) : NaN;
  let lastRegAt = regSection?.dataset.checkedAt ? Number(regSection.dataset.checkedAt) : NaN;
  let clockOffsetSec = sysCards?.dataset.generatedAt
    ? Number(sysCards.dataset.generatedAt) - Math.floor(Date.now() / 1000)
    : 0;
  let liveMeta: AdminLiveMeta | undefined;

  if (laddersTbody) {
    const initialLiveDetail = laddersTbody.querySelector<HTMLElement>('tr[data-live-meta]');
    if (initialLiveDetail?.dataset.liveMeta) {
      try {
        liveMeta = JSON.parse(initialLiveDetail.dataset.liveMeta) as AdminLiveMeta;
      } catch {}
    }
  }

  const tickAges = () => {
    const nowSec = Math.floor(Date.now() / 1000) + clockOffsetSec;
    const hbEl = document.getElementById('admin-hb-age');
    if (hbEl && Number.isFinite(lastHbAt)) {
      const ageSec = Math.max(0, nowSec - lastHbAt);
      hbEl.textContent = `${formatAge(ageSec)} ago`;
      hbEl.className = ageSec > 900 ? 'no' : 'yes';
    }
    const auditEl = document.getElementById('admin-audit-age');
    if (auditEl && Number.isFinite(lastAuditAt)) {
      const ageSec = Math.max(0, nowSec - lastAuditAt);
      auditEl.textContent = `${formatAge(ageSec)} ago`;
    }
    const regEl = document.getElementById('admin-reg-age');
    if (regEl && Number.isFinite(lastRegAt)) {
      const ageSec = Math.max(0, nowSec - lastRegAt);
      regEl.textContent = `${formatAge(ageSec)} ago`;
    }
    if (liveMeta && laddersTbody) {
      const livePanel = laddersTbody.querySelector(
        'tr.ladder-live-detail:not(.hide) .live-panel'
      );
      if (livePanel) {
        const liveHbEl = livePanel.querySelector('#hb-age');
        if (liveHbEl && typeof liveMeta.updatedAt === 'number') {
          liveHbEl.textContent = `${Math.max(0, nowSec - liveMeta.updatedAt)}s`;
        }
        const liveElapsedEl = livePanel.querySelector('#live-elapsed');
        if (liveElapsedEl && typeof liveMeta.startedAt === 'number' && liveMeta.startedAt > 0) {
          liveElapsedEl.textContent = fmt.formatElapsedSeconds(
            Math.max(0, nowSec - liveMeta.startedAt)
          );
        }
        if (liveMeta.activeSlot) {
          const key = liveMeta.activeSlot;
          const dt = Math.max(0, nowSec - liveMeta.turnStartedAt);
          const turnEl = livePanel.querySelector(`#turn-${key}`);
          const bankEl = livePanel.querySelector(`#bank-${key}`);
          const isVgcPreview =
            liveMeta.phase === 'preview' &&
            fmt.timerSettingsForFormat(liveMeta.format || '').timeoutAutoChoose;
          if (turnEl) turnEl.textContent = `${dt}s`;
          const bankBase = key === 'p1' ? liveMeta.p1Bank : liveMeta.p2Bank;
          if (
            bankEl &&
            liveMeta.phase !== 'init' &&
            !isVgcPreview &&
            typeof bankBase === 'number'
          ) {
            bankEl.textContent = `${Math.max(0, Math.round(bankBase - dt))}s`;
          }
        }
      }
    }
    if (smokeSection) {
      smokeSection.querySelectorAll<HTMLElement>('[data-age-epoch]').forEach(el => {
        const epoch = Number(el.dataset.ageEpoch);
        if (!Number.isFinite(epoch)) return;
        const suffix = el.dataset.ageSuffix || '';
        el.textContent = `${formatAge(Math.max(0, nowSec - epoch))}${suffix}`;
      });
    }
  };

  const toggleLadderRow = (row: HTMLTableRowElement) => {
    const id = row.dataset.ladderId;
    if (!id || !laddersTbody || !row.classList.contains('ladder-row')) return;
    const detailRow = laddersTbody.querySelector<HTMLTableRowElement>(
      `tr[data-ladder-detail="${id}"]`
    );
    if (!detailRow) return;
    const open = detailRow.classList.contains('hide');
    detailRow.classList.toggle('hide', !open);
    row.classList.toggle('expanded', open);
    row.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) tickAges();
  };

  fmt.initHpPercentToggle();

  if (laddersTbody) {
    laddersTbody.addEventListener('click', ev => {
      const target = ev.target as Element | null;
      if (target?.closest('.hp-orbs')) return;
      if (target?.closest('a, button, input, label')) return;
      const row = target?.closest<HTMLTableRowElement>('tr.ladder-row');
      if (row) toggleLadderRow(row);
    });
    laddersTbody.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const target = ev.target as Element | null;
      if (target?.closest('a, button, input, label')) return;
      const row = target?.closest<HTMLTableRowElement>('tr.ladder-row');
      if (row) {
        ev.preventDefault();
        toggleLadderRow(row);
      }
    });
  }

  const applyLadders = (
    liveBattle: AdminLiveBattlePayload | undefined,
    liveUpdatedAt: number | undefined,
    liveBattleHtml: string | undefined,
    laddersRowsHtml: string | undefined,
    laddersMetaHtml: string | undefined
  ) => {
    if (
      laddersTotalEl &&
      typeof laddersMetaHtml === 'string' &&
      laddersTotalEl.innerHTML !== laddersMetaHtml
    ) {
      laddersTotalEl.innerHTML = laddersMetaHtml;
    }
    if (!laddersTbody) return;
    const activeLadderId = liveBattle && liveBattleHtml ? liveBattle.ladderId : '';
    const swapped = liveBattle?.game === 2;
    const seatActive = swapped
      ? (liveBattle.activeSlot === 'p1'
        ? 'p2'
        : liveBattle.activeSlot === 'p2'
          ? 'p1'
          : liveBattle.activeSlot)
      : liveBattle?.activeSlot;
    liveMeta = activeLadderId && liveBattle
      ? {
        updatedAt: typeof liveUpdatedAt === 'number'
          ? liveUpdatedAt
          : Math.floor(Date.now() / 1000) + clockOffsetSec,
        format: liveBattle.format,
        phase: liveBattle.phase,
        activeSlot: seatActive,
        startedAt: liveBattle.startedAt,
        turnStartedAt: liveBattle.turnStartedAt,
        p1Bank: swapped ? liveBattle.p2.bankSeconds : liveBattle.p1.bankSeconds,
        p2Bank: swapped ? liveBattle.p1.bankSeconds : liveBattle.p2.bankSeconds,
      }
      : undefined;
    if (typeof laddersRowsHtml === 'string') {
      const tmp = document.createElement('tbody');
      tmp.innerHTML = laddersRowsHtml;
      const curRows = Array.from(
        laddersTbody.querySelectorAll<HTMLTableRowElement>('tr[data-ladder-id]')
      );
      const nextRows = Array.from(
        tmp.querySelectorAll<HTMLTableRowElement>('tr[data-ladder-id]')
      );
      const sameOrder = curRows.length === nextRows.length && curRows.every((r, i) =>
        r.dataset.ladderId === nextRows[i].dataset.ladderId);
      if (sameOrder) {
        for (let i = 0; i < curRows.length; i++) {
          const curRow = curRows[i];
          const nextRow = nextRows[i];
          const id = curRow.dataset.ladderId || '';
          const isLive = Boolean(activeLadderId && id === activeLadderId);
          curRow.classList.toggle('ladder-live-row', isLive);
          const curCells = curRow.cells;
          const nextCells = nextRow.cells;
          for (let c = 0; c < curCells.length && c < nextCells.length; c++) {
            const ct = curCells[c];
            const nt = nextCells[c];
            if (ct.className !== nt.className) ct.className = nt.className;
            if (ct.title !== nt.title) {
              if (nt.title) ct.title = nt.title;
              else ct.removeAttribute('title');
            }
            if (ct.innerHTML !== nt.innerHTML) ct.innerHTML = nt.innerHTML;
          }
          const curDetail = laddersTbody.querySelector(`tr[data-ladder-detail="${id}"]`);
          const nextDetail = tmp.querySelector(`tr[data-ladder-detail="${id}"]`);
          if (curDetail && nextDetail) {
            const curMeta = curDetail.querySelector('.ladder-meta-slot');
            const nextMeta = nextDetail.querySelector('.ladder-meta-slot');
            if (curMeta && nextMeta && curMeta.innerHTML !== nextMeta.innerHTML) {
              curMeta.innerHTML = nextMeta.innerHTML;
            }
          }
        }
      } else {
        const expandedIds = new Set(
          curRows
            .filter(r => r.classList.contains('expanded'))
            .map(r => r.dataset.ladderId || '')
        );
        laddersTbody.innerHTML = laddersRowsHtml;
        expandedIds.forEach(id => {
          if (!id) return;
          const r = laddersTbody.querySelector(`tr[data-ladder-id="${id}"]`);
          const d = laddersTbody.querySelector(`tr[data-ladder-detail="${id}"]`);
          if (r && d) {
            r.classList.add('expanded');
            r.setAttribute('aria-expanded', 'true');
            d.classList.remove('hide');
          }
        });
      }
    }
    laddersTbody.querySelectorAll<HTMLTableRowElement>('tr[data-ladder-id]').forEach(row => {
      const id = row.dataset.ladderId || '';
      const isLive = Boolean(activeLadderId && id === activeLadderId);
      const detailRow = laddersTbody.querySelector(`tr[data-ladder-detail="${id}"]`);
      const liveSlot = detailRow?.querySelector('.ladder-live-slot');
      if (liveSlot) {
        const nextLive = isLive ? (liveBattleHtml || '') : '';
        if (liveSlot.innerHTML !== nextLive) {
          liveSlot.innerHTML = nextLive;
          if (isLive) localizeNode(liveSlot);
        }
        if (isLive && row.classList.contains('expanded')) tickAges();
      }
    });
  };

  setInterval(tickAges, 1000);
  fmt.bindAllClientTablePagers();

  const applySmokeQueue = (innerHtml?: string, queueLineHtml?: string) => {
    if (smokeSection && typeof innerHtml === 'string') {
      smokeSection.innerHTML = innerHtml;
      localizeNode(smokeSection);
      fmt.bindAllClientTablePagers(smokeSection);
    }
    if (typeof queueLineHtml === 'string') {
      const queueLine = document.getElementById('admin-queue-line');
      if (queueLine) queueLine.outerHTML = queueLineHtml;
    }
  };

  const applyRegistrations = (payload: AdminRegistrationsPayload) => {
    if (!regSection) return;
    if (typeof payload.generatedAt === 'number') {
      clockOffsetSec = payload.generatedAt - Math.floor(Date.now() / 1000);
    }
    if (typeof payload.checkedAt === 'number') {
      lastRegAt = payload.checkedAt;
      regSection.dataset.checkedAt = String(lastRegAt);
    } else if ('checkedAt' in payload) {
      lastRegAt = NaN;
      regSection.dataset.checkedAt = '';
    }
    if (typeof payload.innerHtml === 'string') {
      regSection.innerHTML = payload.innerHtml;
      localizeNode(regSection);
      fmt.bindAllClientTablePagers(regSection);
    }
  };

  if (typeof EventSource !== 'undefined' && sysCards) {
    const es = new EventSource('/api/admin/stream');
    es.addEventListener('system', ev => {
      try {
        const payload = JSON.parse((ev).data) as AdminSystemEventPayload;
        if (typeof payload.generatedAt === 'number') {
          clockOffsetSec = payload.generatedAt - Math.floor(Date.now() / 1000);
        }
        if (typeof payload.lastHeartbeatAt === 'number') {
          lastHbAt = payload.lastHeartbeatAt;
          sysCards.dataset.heartbeatAt = String(lastHbAt);
        }
        const auditAt = payload.arena?.audit?.completedAt;
        if (typeof auditAt === 'number') {
          lastAuditAt = auditAt;
          sysCards.dataset.auditAt = String(lastAuditAt);
        } else {
          lastAuditAt = NaN;
          sysCards.dataset.auditAt = '';
        }
        if (typeof payload.auditMetaHtml === 'string') {
          const existing = document.getElementById('admin-audit-meta');
          if (payload.auditMetaHtml) {
            if (existing) existing.outerHTML = payload.auditMetaHtml;
            else if (sysHead) sysHead.insertAdjacentHTML('beforeend', payload.auditMetaHtml);
            const updated = document.getElementById('admin-audit-meta');
            if (updated) localizeNode(updated);
          } else if (existing) {
            existing.remove();
          }
        }
        if (typeof payload.cardsHtml === 'string') {
          sysCards.innerHTML = payload.cardsHtml;
          localizeNode(sysCards);
        }
        if (typeof payload.liveBattleHtml === 'string') {
          applyLadders(
            payload.liveBattle,
            payload.liveUpdatedAt,
            payload.liveBattleHtml,
            payload.laddersRowsHtml,
            payload.laddersMetaHtml
          );
        }
        if (typeof payload.smokeQueueHtml === 'string') {
          applySmokeQueue(payload.smokeQueueHtml);
        }
      } catch {}
    });
    es.addEventListener('smoke-queue', ev => {
      try {
        const payload = JSON.parse((ev).data) as AdminSmokeQueuePayload;
        if (typeof payload.generatedAt === 'number') {
          clockOffsetSec = payload.generatedAt - Math.floor(Date.now() / 1000);
        }
        applySmokeQueue(payload.innerHtml, payload.queueLineHtml);
      } catch {}
    });
    es.addEventListener('registrations', ev => {
      try {
        applyRegistrations(JSON.parse((ev).data) as AdminRegistrationsPayload);
      } catch {}
    });
    es.addEventListener('projects', () => {
      if (projectsPager) projectsPager.refresh().catch(() => {});
    });
  }
});
