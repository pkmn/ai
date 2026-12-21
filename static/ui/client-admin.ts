import {
  EligibilityLadderInfo,
  buildChipTitle,
  buildEligibilityReasonTitle,
  buildRefundButtonTitle,
  formatAdminReason,
  formatAge,
  parseRefundTargets,
  serializeRefundTargets,
} from './admin-format';
import * as ai from './ai-panel';
import * as client from './client';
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

  const errorMessage = (err: unknown, fallback: string): string =>
    (err instanceof Error && err.message ? err.message : fallback);

  const confirmDialog = document.getElementById('admin-confirm-dialog') as HTMLDialogElement | null;
  const confirmForm = confirmDialog?.querySelector<HTMLFormElement>('.admin-confirm-form') ?? null;
  const confirmTitleEl = document.getElementById('admin-confirm-title');
  const confirmBodyEl = document.getElementById('admin-confirm-body');
  const confirmReasonField = document.getElementById('admin-confirm-reason-field');
  const confirmReasonInput =
    document.getElementById('admin-confirm-reason') as HTMLInputElement | null;
  const confirmPromptEl = document.getElementById('admin-confirm-prompt');
  const confirmInput = document.getElementById('admin-confirm-input') as HTMLInputElement | null;
  const confirmSubmitBtn =
    document.getElementById('admin-confirm-submit') as HTMLButtonElement | null;
  const confirmCancelBtn =
    document.getElementById('admin-confirm-cancel') as HTMLButtonElement | null;

  let activeConfirm: {
    matchValue: (raw: string) => string | undefined;
    onConfirm: (matched: string, reason?: string) => Promise<void>;
    hasReason: boolean;
    fallbackError: string;
    busy: boolean;
  } | undefined;

  const setConfirmControlsDisabled = (disabled: boolean) => {
    if (confirmReasonInput) confirmReasonInput.disabled = disabled;
    if (confirmInput) confirmInput.disabled = disabled;
    if (confirmSubmitBtn) confirmSubmitBtn.disabled = disabled;
    if (confirmCancelBtn) confirmCancelBtn.disabled = disabled;
  };

  if (confirmDialog && confirmForm && confirmInput && confirmSubmitBtn && confirmCancelBtn) {
    confirmInput.addEventListener('input', () => {
      if (!activeConfirm || activeConfirm.busy) return;
      confirmSubmitBtn.disabled = activeConfirm.matchValue(confirmInput.value) === undefined;
    });

    confirmCancelBtn.addEventListener('click', () => {
      if (activeConfirm?.busy) return;
      confirmDialog.close();
    });

    confirmDialog.addEventListener('click', ev => {
      if (ev.target === confirmDialog && !activeConfirm?.busy) {
        confirmDialog.close();
      }
    });

    confirmDialog.addEventListener('cancel', ev => {
      if (activeConfirm?.busy) ev.preventDefault();
    });

    confirmDialog.addEventListener('close', () => {
      if (!activeConfirm?.busy) {
        activeConfirm = undefined;
        setConfirmControlsDisabled(false);
      }
    });

    confirmForm.addEventListener('submit', ev => {
      ev.preventDefault();
      if (!activeConfirm || activeConfirm.busy) return;
      const matched = activeConfirm.matchValue(confirmInput.value);
      if (matched === undefined) return;
      const reason = activeConfirm.hasReason && confirmReasonInput
        ? (confirmReasonInput.value.trim() || undefined)
        : undefined;
      const pending = activeConfirm;
      pending.busy = true;
      setConfirmControlsDisabled(true);
      const finish = () => {
        pending.busy = false;
        activeConfirm = undefined;
        setConfirmControlsDisabled(false);
        if (confirmDialog.open) confirmDialog.close();
      };
      pending.onConfirm(matched, reason).then(finish, err => {
        finish();
        showFeedback(errorMessage(err, pending.fallbackError), true);
      });
    });
  }

  const openConfirmDialog = (opts: {
    title: string;
    bodyNodes: Node[];
    prompt: string;
    placeholder: string;
    reasonPlaceholder?: string;
    submitLabel: string;
    submitClass?: string;
    matchValue: (raw: string) => string | undefined;
    fallbackError: string;
    onConfirm: (matched: string, reason?: string) => Promise<void>;
  }) => {
    if (
      !confirmDialog || !confirmTitleEl || !confirmBodyEl || !confirmPromptEl ||
      !confirmInput || !confirmSubmitBtn
    ) return;
    if (confirmDialog.open) confirmDialog.close();
    confirmTitleEl.textContent = opts.title;
    confirmBodyEl.replaceChildren(...opts.bodyNodes);
    const hasReason = Boolean(opts.reasonPlaceholder && confirmReasonField && confirmReasonInput);
    if (confirmReasonField && confirmReasonInput) {
      confirmReasonField.classList.toggle('hide', !hasReason);
      confirmReasonInput.value = '';
      confirmReasonInput.disabled = false;
      if (opts.reasonPlaceholder) confirmReasonInput.placeholder = opts.reasonPlaceholder;
    }
    confirmPromptEl.textContent = opts.prompt;
    confirmInput.value = '';
    confirmInput.placeholder = opts.placeholder;
    confirmInput.disabled = false;
    confirmSubmitBtn.textContent = opts.submitLabel;
    confirmSubmitBtn.className = opts.submitClass ?? 'btn-sm btn-danger';
    confirmSubmitBtn.disabled = true;
    if (confirmCancelBtn) confirmCancelBtn.disabled = false;
    activeConfirm = {
      matchValue: opts.matchValue,
      onConfirm: opts.onConfirm,
      hasReason,
      fallbackError: opts.fallbackError,
      busy: false,
    };
    confirmDialog.showModal();
    if (hasReason && confirmReasonInput) confirmReasonInput.focus();
    else confirmInput.focus();
  };

  const makeParagraph = (text: string): HTMLParagraphElement => {
    const p = document.createElement('p');
    p.textContent = text;
    return p;
  };

  const openProjectConfirm = (opts: {
    agentName: string;
    title: string;
    body: string;
    reasonPlaceholder?: string;
    submitLabel: string;
    submitClass?: string;
    fallbackError: string;
    onConfirm: (reason?: string) => Promise<void>;
  }) => {
    const expected = opts.agentName.toLowerCase();
    openConfirmDialog({
      title: opts.title,
      bodyNodes: [makeParagraph(opts.body)],
      prompt: `Type ${opts.agentName} to confirm:`,
      placeholder: opts.agentName,
      reasonPlaceholder: opts.reasonPlaceholder,
      submitLabel: opts.submitLabel,
      submitClass: opts.submitClass,
      matchValue: raw => (raw.trim().toLowerCase() === expected ? opts.agentName : undefined),
      fallbackError: opts.fallbackError,
      onConfirm: (_matched, reason) => opts.onConfirm(reason),
    });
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
      st: SubmissionStatusPayload | undefined,
      ladderStatuses?: readonly EligibilityLadderInfo[]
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
        const reasonTitle = buildEligibilityReasonTitle(st, ladderStatuses);
        reasonEl.textContent = formatAdminReason(reasonText);
        if ('title' in reasonTitle && reasonTitle.title) {
          reasonEl.title = reasonTitle.title;
        } else {
          reasonEl.removeAttribute('title');
        }
        reasonEl.removeAttribute('data-title-tmpl');
        reasonEl.removeAttribute('data-title-epochs');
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
            refundBtn.dataset.agentName = row.dataset.agentName || slug;
            refundBtn.textContent = 'Refund';
            const limitBtn = actions.querySelector('button[data-action="smoke-limit"]');
            actions.insertBefore(refundBtn, limitBtn || null);
          }
          refundBtn.dataset.refundTargets = serializeRefundTargets(st, ladderStatuses);
          const refundTitle = buildRefundButtonTitle(st, ladderStatuses);
          if ('title' in refundTitle && refundTitle.title) {
            refundBtn.title = refundTitle.title;
          } else {
            refundBtn.removeAttribute('title');
          }
          refundBtn.removeAttribute('data-title-tmpl');
          refundBtn.removeAttribute('data-title-epochs');
        } else if (refundBtn) {
          refundBtn.remove();
          if (actions?.children.length === 0) {
            actions.remove();
          }
        }
      }
      if (ladderStatuses) {
        const statusByLadder = new Map<string, EligibilityLadderInfo>();
        for (const ls of ladderStatuses) {
          if (ls.ladderId) statusByLadder.set(ls.ladderId, ls);
        }
        row.querySelectorAll<HTMLElement>('.chip[data-chip-ladder]').forEach(chip => {
          const lid = chip.dataset.chipLadder || '';
          const ver = chip.dataset.chipVersion || '';
          const tip = chip.dataset.chipTip || '';
          if (!lid || !tip) return;
          const nextAttrs = buildChipTitle(tip, ver, statusByLadder.get(lid));
          chip.title = nextAttrs.title;
          chip.removeAttribute('data-title-tmpl');
          chip.removeAttribute('data-title-epochs');
        });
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
          const data = await client.postJson(
            `/api/admin/agents/${encodeURIComponent(slug)}/ladders`,
            {slot, qualified}
          );
          updateRowStatus(
            cb.closest('tr'),
            slug,
            data.submissionStatus as SubmissionStatusPayload | undefined,
            data.ladderStatuses as EligibilityLadderInfo[] | undefined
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
        const resolveAgentName = (btn: HTMLButtonElement, slug: string): string => {
          if (btn.dataset.agentName) return btn.dataset.agentName;
          const row = btn.closest<HTMLTableRowElement>('tr[data-agent-row]') ??
            projectsTbody.querySelector<HTMLTableRowElement>(
              `tr[data-agent-row="${client.escapeAttr(slug)}"]`
            );
          return row?.dataset.agentName || slug;
        };
        if (action === 'refund') {
          const slug = actionBtn.dataset.agent || '';
          const agentName = resolveAgentName(actionBtn, slug);
          const targets = parseRefundTargets(actionBtn.dataset.refundTargets);
          const ladderTargets = targets.filter(t => t.target !== 'smoke');
          if (ladderTargets.length > 0) {
            const byInput = new Map<string, string>();
            for (const t of ladderTargets) {
              byInput.set(t.target.toLowerCase(), t.target);
              byInput.set(t.label.toLowerCase(), t.target);
            }
            const labels = ladderTargets.map(t => t.label);
            const bodyNodes: Node[] = [];
            if (ladderTargets.length === 1) {
              const t = ladderTargets[0];
              const verText = t.version ? ` (${t.version})` : '';
              bodyNodes.push(makeParagraph(
                `Waive the 14-day ${t.label}${verText} cooldown for ${agentName} ` +
                `(currently eligible ${fmt.formatDisplayTime(t.nextEligibleAt, 'timestamp')})? ` +
                'Other ladders and the 24h diagnostic limit are unaffected.'
              ));
            } else {
              bodyNodes.push(makeParagraph(
                `Choose which ladder cooldown to waive for ${agentName}. ` +
                'Only the specified ladder will be refunded:'
              ));
              const list = document.createElement('ul');
              list.className = 'admin-confirm-list';
              for (const t of ladderTargets) {
                const li = document.createElement('li');
                const code = document.createElement('code');
                code.textContent = t.label;
                li.appendChild(code);
                const verText = t.version ? ` (${t.version})` : '';
                li.appendChild(document.createTextNode(
                  `${verText} — eligible ${fmt.formatDisplayTime(t.nextEligibleAt, 'timestamp')}`
                ));
                list.appendChild(li);
              }
              bodyNodes.push(list);
            }
            openConfirmDialog({
              title: `Refund cooldown — ${agentName}`,
              bodyNodes,
              prompt: ladderTargets.length === 1
                ? `Type ${labels[0]} to confirm:`
                : `Type a ladder to refund (${labels.join(', ')}):`,
              placeholder: labels.join(' / '),
              submitLabel: 'Confirm refund',
              submitClass: 'btn-sm btn-danger',
              matchValue: raw => byInput.get(raw.trim().toLowerCase()),
              fallbackError: 'Failed refunding cooldown.',
              onConfirm: async matchedTarget => {
                await client.postJson(
                  `/api/admin/agents/${encodeURIComponent(slug)}/refund-cooldown`,
                  {target: matchedTarget}
                );
                window.location.reload();
              },
            });
          } else {
            const smokeTarget = targets[0];
            const eligSuffix = smokeTarget
              ? ' (retry eligible ' +
                `${fmt.formatDisplayTime(smokeTarget.nextEligibleAt, 'timestamp')})`
              : '';
            openProjectConfirm({
              agentName,
              title: `Reset 24h diagnostic limit — ${agentName}`,
              body:
                `Reset the 3-per-24h failed/discarded diagnostic rate limit for ${agentName}` +
                `${eligSuffix}? Active 14-day ladder cooldowns are unaffected.`,
              submitLabel: 'Reset limit',
              fallbackError: 'Failed resetting 24h diagnostic limit.',
              onConfirm: async () => {
                await client.postJson(
                  `/api/admin/agents/${encodeURIComponent(slug)}/refund-cooldown`,
                  {target: 'smoke'}
                );
                window.location.reload();
              },
            });
          }
          return;
        }
        if (action === 'smoke-limit') {
          const slug = actionBtn.dataset.agent || '';
          const agentName = resolveAgentName(actionBtn, slug);
          const nextUnlimited = actionBtn.dataset.unlimited !== 'true';
          const limitAction = nextUnlimited ? 'Disable' : 'Re-enable';
          openProjectConfirm({
            agentName,
            title: `${limitAction} 3/24h diagnostic limit — ${agentName}`,
            body: nextUnlimited
              ? `Remove the 3-per-24h failed/discarded diagnostic rate limit for ${agentName}?`
              : `Restore the 3-per-24h failed/discarded diagnostic rate limit for ${agentName}?`,
            submitLabel: nextUnlimited ? 'Enable unlimited' : 'Re-enable limit',
            submitClass: nextUnlimited ? 'btn-sm btn-warn' : 'btn-sm',
            fallbackError: 'Failed updating 3/24h diagnostic limit.',
            onConfirm: async () => {
              const data = await client.postJson(
                `/api/admin/agents/${encodeURIComponent(slug)}/smoke-limit`,
                {unlimited: nextUnlimited}
              );
              const agent = data.agent as {unlimitedSmokeTests?: boolean} | undefined;
              const unlimited = Boolean(agent?.unlimitedSmokeTests);
              const row = projectsTbody.querySelector<HTMLTableRowElement>(
                `tr[data-agent-row="${slug}"]`
              ) ?? actionBtn.closest('tr');
              const liveBtn = row?.querySelector<HTMLButtonElement>(
                'button[data-action="smoke-limit"]'
              ) ?? actionBtn;
              liveBtn.dataset.unlimited = unlimited ? 'true' : 'false';
              liveBtn.className = unlimited ? 'btn-sm btn-warn' : 'btn-sm';
              liveBtn.textContent = unlimited ? 'Unlimited' : 'Limited';
              liveBtn.title = unlimited
                ? 'Re-enable the 3-per-24h failed/discarded diagnostic rate limit'
                : 'Disable the 3-per-24h failed/discarded diagnostic rate limit';
              if (row) {
                updateRowStatus(
                  row,
                  slug,
                  data.submissionStatus as SubmissionStatusPayload | undefined,
                  data.ladderStatuses as EligibilityLadderInfo[] | undefined
                );
              }
              showFeedback(
                `${unlimited ? 'Disabled ' : 'Re-enabled '}3/24h diagnostic limit for ${slug}.`,
                false
              );
            },
          });
          return;
        }
        if (action === 'unquarantine') {
          const slug = actionBtn.dataset.agent || '';
          const agentName = resolveAgentName(actionBtn, slug);
          const version = actionBtn.dataset.version || '';
          openProjectConfirm({
            agentName,
            title: `Unquarantine ${version} — ${agentName}`,
            body: `Restore ${agentName} version ${version} to active ladder rotation?`,
            submitLabel: 'Confirm unquarantine',
            submitClass: 'btn-sm btn-warn',
            fallbackError: 'Failed unquarantining version.',
            onConfirm: async () => {
              await client.postJson(
                `/api/admin/versions/${encodeURIComponent(slug)}/` +
                  `${encodeURIComponent(version)}/unquarantine`,
                {}
              );
              window.location.reload();
            },
          });
          return;
        }
        if (action === 'retire') {
          const slug = actionBtn.dataset.agent || '';
          const agentName = resolveAgentName(actionBtn, slug);
          const ladderId = actionBtn.dataset.ladder || '';
          const ladderName = actionBtn.dataset.ladderName || ladderId;
          const version = actionBtn.dataset.version || '';
          openProjectConfirm({
            agentName,
            title: `Retire ${version} on ${ladderName} — ${agentName}`,
            body:
              `Retire ${agentName} version ${version} from ${ladderName}? ` +
              'Rating history is preserved; the version stops receiving new matches.',
            submitLabel: 'Confirm retire',
            fallbackError: 'Failed retiring entry.',
            onConfirm: async () => {
              await client.postJson(
                `/api/admin/ladders/${encodeURIComponent(ladderId)}/` +
                  `entries/${encodeURIComponent(slug)}/${encodeURIComponent(version)}/retire`,
                {}
              );
              window.location.reload();
            },
          });
          return;
        }
        if (action === 'discard') {
          const slug = actionBtn.dataset.agent || '';
          const agentName = resolveAgentName(actionBtn, slug);
          const version = actionBtn.dataset.version || '';
          const verIdEnc = encodeURIComponent(actionBtn.dataset.versionId || '');
          openProjectConfirm({
            agentName,
            title: `Discard ${version} — ${agentName}`,
            body:
              `Discard staged version ${version} for ${agentName}? ` +
              'The version label becomes reusable.',
            submitLabel: 'Confirm discard',
            fallbackError: 'Failed discarding staged version.',
            onConfirm: async () => {
              await client.postJson(`/api/admin/versions/${verIdEnc}/discard`, {});
              window.location.reload();
            },
          });
          return;
        }
        if (action === 'wipe' || action === 'wipe-pool') {
          const slug = actionBtn.dataset.agent || '';
          const agentName = resolveAgentName(actionBtn, slug);
          const isPool = action === 'wipe-pool';
          const ladderId = actionBtn.dataset.ladder || '';
          const ladderName = actionBtn.dataset.ladderName || ladderId;
          const version = actionBtn.dataset.version || '';
          const url = isPool
            ? `/api/admin/agents/${encodeURIComponent(slug)}/pools/` +
              `${encodeURIComponent(ladderId)}/wipe`
            : `/api/admin/versions/${encodeURIComponent(actionBtn.dataset.versionId || '')}/wipe`;
          openProjectConfirm({
            agentName,
            title: isPool
              ? `Wipe saved ${ladderName} teams — ${agentName}`
              : `Wipe ${version} — ${agentName}`,
            body: isPool
              ? `Permanently wipe saved ${ladderName} team pool for ${agentName}?`
              : `Permanently wipe unplayed version ${version} for ${agentName} ` +
                'from SQLite and runner archives?',
            submitLabel: 'Confirm wipe',
            fallbackError: isPool ? 'Failed wiping saved teams.' : 'Failed wiping version.',
            onConfirm: async () => {
              await client.postJson(url, {});
              window.location.reload();
            },
          });
          return;
        }
        if (action === 'quarantine') {
          const slug = actionBtn.dataset.agent || '';
          const agentName = resolveAgentName(actionBtn, slug);
          const version = actionBtn.dataset.version || '';
          openProjectConfirm({
            agentName,
            title: `Quarantine ${version} — ${agentName}`,
            body:
              `Suspend ${agentName} version ${version} across all ladders and recompute ratings?`,
            reasonPlaceholder: 'Reason (optional)',
            submitLabel: 'Confirm quarantine',
            fallbackError: 'Failed quarantining version.',
            onConfirm: async reason => {
              await client.postJson(
                `/api/admin/versions/${encodeURIComponent(slug)}/` +
                  `${encodeURIComponent(version)}/quarantine`,
                {reason}
              );
              window.location.reload();
            },
          });
          return;
        }
      }
    });

    client.bindExpandableRows(projectsTbody, {
      rowSelector: 'tr.project-row',
      ignoreSelector: 'a, button, input, label',
      onToggle: toggleProjectRow,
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
        const state = client.updateTablePager(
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
          if (ct.className !== nt.className) ct.className = nt.className;
          if (ct.innerHTML !== nt.innerHTML) ct.innerHTML = nt.innerHTML;
        }
        const curDetail = existing.detail;
        if (curDetail && nextDetail) {
          if (!curDetail.querySelector('tr.battle-row.expanded')) {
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

  const sysCards = document.getElementById('system-cards');
  const laddersTotalEl = document.getElementById('ladders-total');
  const laddersTbody = document.getElementById('ladders-tbody') as HTMLTableSectionElement | null;
  const smokeSection = document.getElementById('smoke-queue');
  const regSection = document.getElementById('registrations');

  let lastHbAt = sysCards?.dataset.heartbeatAt ? Number(sysCards.dataset.heartbeatAt) : NaN;
  let lastAuditAt = sysCards?.dataset.auditAt ? Number(sysCards.dataset.auditAt) : NaN;
  let lastRegAt = regSection?.dataset.checkedAt ? Number(regSection.dataset.checkedAt) : NaN;
  let clockOffsetSeconds = sysCards?.dataset.generatedAt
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
    const nowSeconds = Math.floor(Date.now() / 1000) + clockOffsetSeconds;
    const hbEl = document.getElementById('admin-hb-age');
    if (hbEl && Number.isFinite(lastHbAt)) {
      const ageSeconds = Math.max(0, nowSeconds - lastHbAt);
      hbEl.textContent = `${formatAge(ageSeconds)} ago`;
      hbEl.className = ageSeconds > 900 ? 'no' : 'yes';
    }
    const auditEl = document.getElementById('admin-audit-age');
    if (auditEl && Number.isFinite(lastAuditAt)) {
      const ageSeconds = Math.max(0, nowSeconds - lastAuditAt);
      auditEl.textContent = `${formatAge(ageSeconds)} ago`;
    }
    const regEl = document.getElementById('admin-reg-age');
    if (regEl && Number.isFinite(lastRegAt)) {
      const ageSeconds = Math.max(0, nowSeconds - lastRegAt);
      regEl.textContent = `${formatAge(ageSeconds)} ago`;
    }
    if (liveMeta && laddersTbody) {
      const livePanel = laddersTbody.querySelector(
        'tr.ladder-live-detail:not(.hide) .live-panel'
      );
      if (livePanel) {
        const liveHbEl = livePanel.querySelector('#hb-age');
        if (liveHbEl && typeof liveMeta.updatedAt === 'number') {
          liveHbEl.textContent = `${Math.max(0, nowSeconds - liveMeta.updatedAt)}s`;
        }
        const liveElapsedEl = livePanel.querySelector('#live-elapsed');
        if (liveElapsedEl && typeof liveMeta.startedAt === 'number' && liveMeta.startedAt > 0) {
          liveElapsedEl.textContent = fmt.formatElapsedSeconds(
            Math.max(0, nowSeconds - liveMeta.startedAt)
          );
        }
        if (liveMeta.activeSlot) {
          const key = liveMeta.activeSlot;
          const dt = Math.max(0, nowSeconds - liveMeta.turnStartedAt);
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
        el.textContent = `${formatAge(Math.max(0, nowSeconds - epoch))}${suffix}`;
      });
    }
  };

  const toggleLadderRow = (row: HTMLTableRowElement) => {
    const id = row.dataset.ladderId;
    if (!id || !laddersTbody || !row.classList.contains('ladder-row')) return;
    const detailRow = laddersTbody.querySelector<HTMLTableRowElement>(
      `tr[data-ladder-detail="${client.escapeAttr(id)}"]`
    );
    if (!detailRow) return;
    const open = detailRow.classList.contains('hide');
    detailRow.classList.toggle('hide', !open);
    row.classList.toggle('expanded', open);
    row.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) tickAges();
  };

  client.initHpPercentToggle();

  if (laddersTbody) {
    const confirmFocus100 = (ladderId: string, ladderName: string, otherIds: string[]) => {
      const expected = ladderId.toLowerCase();
      openConfirmDialog({
        title: `Focus 100% matchmaking on ${ladderName}`,
        bodyNodes: [makeParagraph(
          `Assign 100% of arena matches exclusively to ${ladderName} (${ladderId})? ` +
          'All other ladders will be paused until you adjust or clear this share.'
        )],
        prompt: `Type ${ladderId} to confirm:`,
        placeholder: ladderId,
        submitLabel: 'Confirm 100%',
        submitClass: 'btn-sm btn-warn',
        matchValue: raw => (raw.trim().toLowerCase() === expected ? ladderId : undefined),
        fallbackError: 'Failed updating ladder share.',
        onConfirm: async () => {
          const weights: Record<string, number | null> = {};
          for (const oid of otherIds) weights[oid] = null;
          weights[ladderId] = 100;
          await client.postJson('/api/admin/ladders/weights', {weights});
          window.location.reload();
        },
      });
    };

    const commitLadderWeight = (
      weightInput: HTMLInputElement,
      saveBtn?: HTMLButtonElement | null
    ) => {
      const ladderId = weightInput.dataset.ladderWeight || '';
      const ladderName = weightInput.dataset.ladderName || ladderId;
      const raw = weightInput.value.trim();
      let weight: number | null;
      if (weightInput.validity.badInput) {
        showFeedback('Ladder share must be an integer between 0 and 100 (or blank).', true);
        weightInput.value = weightInput.dataset.initialWeight ?? weightInput.defaultValue;
        return;
      }
      if (raw === '') {
        weight = null;
      } else {
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) {
          showFeedback('Ladder share must be an integer between 0 and 100 (or blank).', true);
          weightInput.value = weightInput.dataset.initialWeight ?? weightInput.defaultValue;
          return;
        }
        weight = parsed;
      }
      if (weight === 100) {
        const otherIds = (weightInput.dataset.otherWeighted || '')
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);
        confirmFocus100(ladderId, ladderName, otherIds);
        return;
      }
      weightInput.disabled = true;
      weightInput.dataset.saving = '1';
      if (saveBtn) saveBtn.disabled = true;
      void client.postJson('/api/admin/ladders/weights', {weights: {[ladderId]: weight}}).then(
        () => window.location.reload(),
        (err: unknown) => {
          weightInput.disabled = false;
          delete weightInput.dataset.saving;
          if (saveBtn) saveBtn.disabled = false;
          weightInput.value = weightInput.dataset.initialWeight ?? weightInput.defaultValue;
          showFeedback(
            err instanceof Error ? err.message : 'Failed updating ladder share.',
            true
          );
        }
      );
    };

    laddersTbody.addEventListener('click', ev => {
      const target = ev.target as Element | null;
      const saveLadderBtn = target?.closest<HTMLButtonElement>('button[data-ladder-weight-save]');
      if (saveLadderBtn) {
        ev.stopPropagation();
        const slot = saveLadderBtn.closest<HTMLElement>('.ladder-meta-slot');
        const weightInput = slot?.querySelector<HTMLInputElement>('input[data-ladder-weight]');
        if (weightInput) commitLadderWeight(weightInput, saveLadderBtn);
        return;
      }

      const presetBtn = target?.closest<HTMLButtonElement>('button[data-ladder-weight-preset]');
      if (presetBtn) {
        ev.stopPropagation();
        const preset = presetBtn.dataset.ladderWeightPreset || '';
        const ladderId = presetBtn.dataset.ladderId || '';
        const ladderName = presetBtn.dataset.ladderName || ladderId;
        if (preset === '100') {
          const otherIds = (presetBtn.dataset.otherWeighted || '')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean);
          confirmFocus100(ladderId, ladderName, otherIds);
        } else {
          presetBtn.disabled = true;
          presetBtn.dataset.saving = '1';
          void client.postJson('/api/admin/ladders/weights', {weights: {[ladderId]: null}}).then(
            () => window.location.reload(),
            (err: unknown) => {
              presetBtn.disabled = false;
              delete presetBtn.dataset.saving;
              showFeedback(
                err instanceof Error ? err.message : 'Failed clearing ladder share.',
                true
              );
            }
          );
        }
        return;
      }

      const saveAgentsBtn = target?.closest<HTMLButtonElement>('button[data-agent-weights-save]');
      if (saveAgentsBtn) {
        ev.stopPropagation();
        const ladderId = saveAgentsBtn.dataset.agentWeightsSave || '';
        const slot = saveAgentsBtn.closest<HTMLElement>('.ladder-weights-slot');
        const errEl = slot?.querySelector<HTMLElement>('.weight-error');
        const setErr = (msg?: string) => {
          if (!errEl) return;
          errEl.textContent = msg || '';
          errEl.classList.toggle('hide', !msg);
        };
        const inputs = slot
          ? Array.from(slot.querySelectorAll<HTMLInputElement>('input[data-agent-weight-input]'))
          : [];
        const weights: Record<string, number | null> = {};
        let sum = 0;
        for (const inp of inputs) {
          const vid = inp.dataset.agentWeightInput || '';
          const raw = inp.value.trim();
          if (inp.validity.badInput) {
            setErr('Entrant shares must be integers 0–100 (or blank for auto).');
            return;
          }
          if (raw === '') {
            weights[vid] = null;
          } else {
            const parsed = Number(raw);
            if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) {
              setErr('Entrant shares must be integers 0–100 (or blank for auto).');
              return;
            }
            sum += parsed;
            weights[vid] = parsed;
          }
        }
        if (sum > 100) {
          setErr(`Total entrant shares would be ${sum}% (max 100%).`);
          return;
        }
        setErr(undefined);
        saveAgentsBtn.disabled = true;
        saveAgentsBtn.dataset.saving = '1';
        void client.postJson(
          `/api/admin/ladders/${encodeURIComponent(ladderId)}/agent-weights`,
          {weights}
        ).then(
          () => window.location.reload(),
          (err: unknown) => {
            saveAgentsBtn.disabled = false;
            delete saveAgentsBtn.dataset.saving;
            setErr(err instanceof Error ? err.message : 'Failed updating entrant shares.');
          }
        );
        return;
      }

      const clearAgentsBtn = target?.closest<HTMLButtonElement>('button[data-agent-weights-clear]');
      if (clearAgentsBtn) {
        ev.stopPropagation();
        const ladderId = clearAgentsBtn.dataset.agentWeightsClear || '';
        clearAgentsBtn.disabled = true;
        clearAgentsBtn.dataset.saving = '1';
        void client.postJson(
          `/api/admin/ladders/${encodeURIComponent(ladderId)}/agent-weights`,
          {clearAll: true}
        ).then(
          () => window.location.reload(),
          (err: unknown) => {
            clearAgentsBtn.disabled = false;
            delete clearAgentsBtn.dataset.saving;
            showFeedback(
              err instanceof Error ? err.message : 'Failed clearing entrant shares.',
              true
            );
          }
        );
        return;
      }
      const statusBtn = target?.closest<HTMLButtonElement>('button[data-ladder-status-action]');
      if (statusBtn) {
        ev.stopPropagation();
        const nextStatus = statusBtn.dataset.ladderStatusAction || '';
        const ladderId = statusBtn.dataset.ladderId || '';
        const ladderName = statusBtn.dataset.ladderName || ladderId;
        const isArchive = nextStatus === 'archived';
        const expected = ladderId.toLowerCase();
        openConfirmDialog({
          title: isArchive ? `Archive ${ladderName}` : `Activate ${ladderName}`,
          bodyNodes: [makeParagraph(
            isArchive
              ? `Archive ${ladderName} (${ladderId})? All active entries will be retired, ` +
                'reign clocks closed, and no further matches will be scheduled.'
              : `Activate ${ladderName} (${ladderId}) for live matchmaking?`
          )],
          prompt: `Type ${ladderId} to confirm:`,
          placeholder: ladderId,
          submitLabel: isArchive ? 'Confirm archive' : 'Confirm activate',
          submitClass: isArchive ? 'btn-sm btn-danger' : 'btn-sm',
          matchValue: raw => (raw.trim().toLowerCase() === expected ? ladderId : undefined),
          fallbackError: `Failed updating ${ladderName} status.`,
          onConfirm: async () => {
            await client.postJson(
              `/api/admin/ladders/${encodeURIComponent(ladderId)}/status`,
              {status: nextStatus}
            );
            window.location.reload();
          },
        });
        return;
      }
      if (target?.closest('.hp-orbs')) return;
      if (target?.closest('a, button, input, label, summary, details')) return;
      const row = target?.closest<HTMLTableRowElement>('tr.ladder-row');
      if (row) toggleLadderRow(row);
    });
    laddersTbody.addEventListener('keydown', ev => {
      const target = ev.target as Element | null;
      const ladderInput = target?.closest<HTMLInputElement>('input[data-ladder-weight]');
      if (ladderInput) {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          ev.stopPropagation();
          const saveBtn = ladderInput
            .closest<HTMLElement>('.ladder-meta-slot')
            ?.querySelector<HTMLButtonElement>('button[data-ladder-weight-save]');
          commitLadderWeight(ladderInput, saveBtn);
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          ladderInput.value = ladderInput.dataset.initialWeight ?? ladderInput.defaultValue;
          ladderInput.blur();
        }
        return;
      }
      const agentInput = target?.closest<HTMLInputElement>('input[data-agent-weight-input]');
      if (agentInput) {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          ev.stopPropagation();
          agentInput
            .closest<HTMLElement>('.ladder-weights-slot')
            ?.querySelector<HTMLButtonElement>('button[data-agent-weights-save]')
            ?.click();
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          agentInput.value = agentInput.dataset.initialWeight ?? '';
          agentInput.blur();
        }
        return;
      }
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      if (target?.closest('.hp-orbs')) return;
      if (target?.closest('a, button, input, label, summary, details')) return;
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
          : Math.floor(Date.now() / 1000) + clockOffsetSeconds,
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
          curRow.classList.toggle('secondary', nextRow.classList.contains('secondary'));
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
          const escId = client.escapeAttr(id);
          const curDetail = laddersTbody.querySelector(`tr[data-ladder-detail="${escId}"]`);
          const nextDetail = tmp.querySelector(`tr[data-ladder-detail="${escId}"]`);
          if (curDetail && nextDetail) {
            const activeEl = document.activeElement;
            const curMeta = curDetail.querySelector('.ladder-meta-slot');
            const nextMeta = nextDetail.querySelector('.ladder-meta-slot');
            const metaBusy = Boolean(
              curMeta && (
                (activeEl && curMeta.contains(activeEl)) ||
                curMeta.querySelector('[data-saving]') ||
                Array.from(
                  curMeta.querySelectorAll<HTMLInputElement>('input[data-ladder-weight]')
                ).some(
                  inp => inp.value !== (inp.dataset.initialWeight ?? '') || inp.validity.badInput
                )
              )
            );
            if (!metaBusy && curMeta && nextMeta && curMeta.innerHTML !== nextMeta.innerHTML) {
              curMeta.innerHTML = nextMeta.innerHTML;
            }
            const curWeights = curDetail.querySelector('.ladder-weights-slot');
            const nextWeights = nextDetail.querySelector('.ladder-weights-slot');
            const weightsBusy = Boolean(
              curWeights && (
                (activeEl && curWeights.contains(activeEl)) ||
                curWeights.querySelector('[data-saving], .weight-error:not(.hide)') ||
                Array.from(
                  curWeights.querySelectorAll<HTMLInputElement>('input[data-agent-weight-input]')
                ).some(
                  inp => inp.value !== (inp.dataset.initialWeight ?? '') || inp.validity.badInput
                )
              )
            );
            if (!weightsBusy) {
              if (curWeights && nextWeights) {
                const wasOpen = curWeights.querySelector('details')?.hasAttribute('open') ?? false;
                const nextDet = nextWeights.querySelector('details');
                if (nextDet) nextDet.toggleAttribute('open', wasOpen);
                if (curWeights.innerHTML !== nextWeights.innerHTML) {
                  curWeights.innerHTML = nextWeights.innerHTML;
                }
              } else if (!curWeights && nextWeights) {
                curDetail.querySelector('td')?.appendChild(nextWeights.cloneNode(true));
              } else if (curWeights && !nextWeights) {
                curWeights.remove();
              }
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
          const escId = client.escapeAttr(id);
          const r = laddersTbody.querySelector(`tr[data-ladder-id="${escId}"]`);
          const d = laddersTbody.querySelector(`tr[data-ladder-detail="${escId}"]`);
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
      const detailRow = laddersTbody.querySelector(
        `tr[data-ladder-detail="${client.escapeAttr(id)}"]`
      );
      const liveSlot = detailRow?.querySelector('.ladder-live-slot');
      if (liveSlot) {
        const nextLive = isLive ? (liveBattleHtml || '') : '';
        if (liveSlot.innerHTML !== nextLive) {
          const activeMetric = liveSlot.querySelector<HTMLElement>('.ai-panel')?.dataset.aiMetric;
          liveSlot.innerHTML = nextLive;
          if (isLive) {
            localizeNode(liveSlot);
            if (activeMetric) {
              const btn = liveSlot.querySelector<HTMLButtonElement>(
                `.ai-metric-btn[data-ai-metric="${client.escapeAttr(activeMetric)}"]`
              );
              btn?.click();
            }
          }
        }
        if (isLive && row.classList.contains('expanded')) tickAges();
      }
    });
  };

  setInterval(tickAges, 1000);
  client.bindAllClientTablePagers();

  let lastSmokeQueueHtml = smokeSection?.innerHTML ?? '';
  const applySmokeQueue = (innerHtml?: string, queueLineHtml?: string) => {
    if (smokeSection && typeof innerHtml === 'string' && innerHtml !== lastSmokeQueueHtml) {
      lastSmokeQueueHtml = innerHtml;
      smokeSection.innerHTML = innerHtml;
      localizeNode(smokeSection);
      client.bindAllClientTablePagers(smokeSection);
    }
    if (typeof queueLineHtml === 'string') {
      const queueLine = document.getElementById('admin-queue-line');
      if (queueLine) queueLine.outerHTML = queueLineHtml;
    }
  };

  const applyRegistrations = (payload: AdminRegistrationsPayload) => {
    if (!regSection) return;
    if (typeof payload.generatedAt === 'number') {
      clockOffsetSeconds = payload.generatedAt - Math.floor(Date.now() / 1000);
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
      client.bindAllClientTablePagers(regSection);
    }
  };

  if (sysCards) {
    client.connectVisibilitySse('/api/admin/stream', es => {
      client.onJsonEvent<AdminSystemEventPayload>(es, 'system', payload => {
        if (typeof payload.generatedAt === 'number') {
          clockOffsetSeconds = payload.generatedAt - Math.floor(Date.now() / 1000);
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
      });
      client.onJsonEvent<AdminSmokeQueuePayload>(es, 'smoke-queue', payload => {
        if (typeof payload.generatedAt === 'number') {
          clockOffsetSeconds = payload.generatedAt - Math.floor(Date.now() / 1000);
        }
        applySmokeQueue(payload.innerHtml, payload.queueLineHtml);
      });
      client.onJsonEvent<AdminRegistrationsPayload>(es, 'registrations', applyRegistrations);
      es.addEventListener('projects', () => {
        if (projectsPager) projectsPager.refresh().catch(() => {});
      });
    });
  }
});
