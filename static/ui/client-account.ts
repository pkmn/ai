import type * as arena from '../../server/arena';

import * as ai from './ai-panel';
import * as diag from './diagnostic';
import * as fmt from './format';
import * as viewer from './viewer-bridge';

interface LiveLinesPayload {
  lines: string[];
  p1Lines?: string[];
  p2Lines?: string[];
}

document.addEventListener('DOMContentLoaded', () => {
  const unlinkBtn = document.getElementById('discord-unlink-btn');
  if (unlinkBtn) {
    unlinkBtn.addEventListener('click', ev => {
      ev.preventDefault();
      (async () => {
        const res = await fetch('/api/account/discord/unlink', {
          method: 'POST',
          headers: {Accept: 'application/json'},
        });
        if (res.ok) window.location.reload();
      })().catch(() => {});
    });
  }

  const tokenBanner = document.getElementById('api-token-banner');
  const tokenView = document.getElementById('api-token-view');
  const bindTokenButtons = () => {
    const genBtn = document.getElementById('api-token-gen-btn') as HTMLButtonElement | null;
    const revokeBtn = document.getElementById('api-token-revoke-btn') as HTMLButtonElement | null;
    if (genBtn) {
      genBtn.addEventListener('click', () => {
        (async () => {
          const isRotate = genBtn.getAttribute('data-has-token') === 'true';
          if (isRotate && !window.confirm(
            'Rotate your Submission API token? The existing token will stop working immediately.'
          )) {
            return;
          }
          genBtn.disabled = true;
          try {
            const res = await fetch('/api/account/token', {
              method: 'POST',
              headers: {Accept: 'application/json'},
            });
            const data = await res.json().catch(() => ({})) as {
              token?: string;
              prefix?: string;
              error?: string;
            };
            if (!res.ok || !data.token) {
              if (tokenBanner) {
                tokenBanner.classList.remove('hide');
                tokenBanner.textContent = data.error || `Failed to generate token (${res.status})`;
              }
              genBtn.disabled = false;
              return;
            }
            if (tokenView) {
              tokenView.textContent = '';
              const tt = document.createElement('tt');
              tt.id = 'api-token-val';
              tt.textContent = `${data.prefix ?? ''}…`;
              tokenView.appendChild(tt);
              tokenView.appendChild(document.createTextNode(' '));
              const wrap = document.createElement('span');
              wrap.className = 'muted';
              wrap.appendChild(document.createTextNode('('));
              const newRotate = document.createElement('button');
              newRotate.type = 'button';
              newRotate.className = 'link-btn';
              newRotate.id = 'api-token-gen-btn';
              newRotate.setAttribute('data-has-token', 'true');
              newRotate.textContent = 'rotate';
              wrap.appendChild(newRotate);
              wrap.appendChild(document.createTextNode(' / '));
              const newRevoke = document.createElement('button');
              newRevoke.type = 'button';
              newRevoke.className = 'link-btn';
              newRevoke.id = 'api-token-revoke-btn';
              newRevoke.textContent = 'revoke';
              wrap.appendChild(newRevoke);
              wrap.appendChild(document.createTextNode(')'));
              tokenView.appendChild(wrap);
              bindTokenButtons();
            }
            if (tokenBanner) {
              const tokenStr = data.token;
              tokenBanner.classList.remove('hide');
              tokenBanner.textContent = '';
              const head = document.createElement('div');
              head.className = 'staged-head';
              const titleWrap = document.createElement('span');
              const strong = document.createElement('strong');
              strong.textContent = 'Submission API Token: ';
              titleWrap.appendChild(strong);
              const code = document.createElement('code');
              code.id = 'api-token-secret';
              code.className = 'api-token-secret';
              code.textContent = tokenStr;
              titleWrap.appendChild(code);
              head.appendChild(titleWrap);
              const actions = document.createElement('div');
              actions.className = 'staged-actions';
              const copyBtn = document.createElement('button');
              copyBtn.type = 'button';
              copyBtn.className = 'btn';
              copyBtn.textContent = 'Copy';
              copyBtn.addEventListener('click', () => {
                navigator.clipboard.writeText(tokenStr).then(() => {
                  copyBtn.textContent = 'Copied';
                  setTimeout(() => { copyBtn.textContent = 'Copy'; }, 2000);
                }).catch(() => {});
              });
              const dismissBtn = document.createElement('button');
              dismissBtn.type = 'button';
              dismissBtn.className = 'btn btn-secondary';
              dismissBtn.textContent = 'Dismiss';
              dismissBtn.addEventListener('click', () => {
                tokenBanner.classList.add('hide');
                tokenBanner.textContent = '';
              });
              actions.appendChild(copyBtn);
              actions.appendChild(dismissBtn);
              head.appendChild(actions);
              tokenBanner.appendChild(head);
              const meta = document.createElement('div');
              meta.className = 'staged-meta muted';
              meta.textContent =
                'Shown once — save this token as a secret (e.g. PKMN_AI_TOKEN in CI). ' +
                'Pass Authorization: Bearer <token> to POST /api/submissions, GET /account.json, ' +
                'or POST /api/account/versions/:id/{activate,discard}.';
              tokenBanner.appendChild(meta);
              const example = document.createElement('pre');
              example.className = 'api-token-example';
              example.textContent = [
                'curl -X POST https://pkmn.ai/api/submissions \\',
                `  -H "Authorization: Bearer ${tokenStr}" \\`,
                '  -H "Content-Type: application/json" \\',
                '  -d \'{"version":"1.0.0","url":"https://.../agent.tar.zst",' +
                  '"ladders":["RBY"]}\'',
              ].join('\n');
              tokenBanner.appendChild(example);
            }
          } catch {
            genBtn.disabled = false;
          }
        })().catch(() => {});
      });
    }
    if (revokeBtn) {
      revokeBtn.addEventListener('click', () => {
        (async () => {
          if (!window.confirm(
            'Revoke your Submission API token? Any scripts or CI workflows using it will fail.'
          )) {
            return;
          }
          revokeBtn.disabled = true;
          try {
            const res = await fetch('/api/account/token/revoke', {
              method: 'POST',
              headers: {Accept: 'application/json'},
            });
            if (res.ok) window.location.reload();
            else revokeBtn.disabled = false;
          } catch {
            revokeBtn.disabled = false;
          }
        })().catch(() => {});
      });
    }
  };
  bindTokenButtons();

  const verInput = document.getElementById('sub-ver') as HTMLInputElement | null;
  const urlInput = document.getElementById('sub-url') as HTMLInputElement | null;
  const shaInput = document.getElementById('sub-sha') as HTMLInputElement | null;
  const authInput = document.getElementById('sub-auth') as HTMLInputElement | null;
  const pkgHint = document.getElementById('sub-pkg-hint');
  const tourneyChecks = document.querySelectorAll<HTMLInputElement>('input[name="tournaments"]');
  const form = document.getElementById('submission-form') as HTMLFormElement | null;
  const fieldset = form?.querySelector<HTMLFieldSetElement>('.form-fieldset') ?? null;
  const submitBtn = document.getElementById('sub-btn') as HTMLButtonElement | null;
  const teamFields = document.querySelectorAll<HTMLElement>('.pool-teams-field');
  const ladderChecks = document.querySelectorAll<HTMLInputElement>('input[name="ladders"]');
  const progressText = document.getElementById('pool-progress-text');
  const teamsArea = document.getElementById('sub-teams') as HTMLTextAreaElement | null;
  const agentSlug = form?.dataset.agentSlug || '';
  const lastVersionId = form?.dataset.lastVersionId || '';
  const draftKey = agentSlug ? `pkmn-sub-draft:${agentSlug}` : '';
  const authDraftKey = agentSlug ? `pkmn-sub-auth:${agentSlug}` : '';
  let submitting = false;
  let lastAutoSha = '';

  const logoutForm = document.querySelector('form[action^="/auth/logout"]');
  if (logoutForm && authDraftKey) {
    logoutForm.addEventListener('submit', () => {
      try { sessionStorage.removeItem(authDraftKey); } catch {}
    });
  }

  const detectPkg = (rawUrl: string): '' | 'bundle' | 'oci' => {
    const trimmed = (rawUrl || '').trim();
    if (!trimmed) return '';
    const clean = trimmed.split(/[?#]/)[0].toLowerCase();
    const ghAssetRe =
      /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/releases\/assets\/\d+$/;
    if (/\.(tar\.gz|tgz|tar\.xz|txz|tar\.zst|tzst)$/.test(clean) || ghAssetRe.test(clean)) {
      return 'bundle';
    }
    if (!clean.startsWith('http://') && !clean.startsWith('https://') && clean.includes('/')) {
      return 'oci';
    }
    return '';
  };

  const extractOciSha = (rawUrl: string): string => {
    const m = /@sha256:([0-9a-fA-F]{64})$/.exec((rawUrl || '').trim());
    return m ? m[1].toLowerCase() : '';
  };

  const getActivePoolCheckbox = (): HTMLInputElement | undefined => {
    let found: HTMLInputElement | undefined;
    ladderChecks.forEach(cb => {
      if (!found && cb.checked && cb.dataset.needsTeams === 'true') found = cb;
    });
    return found;
  };

  const hasCheckedTourney = (): boolean => {
    let any = false;
    tourneyChecks.forEach(cb => {
      if (cb.checked && !cb.disabled) any = true;
    });
    return any;
  };

  const syncPkgHint = () => {
    if (!pkgHint) return;
    const pkg = detectPkg(urlInput ? urlInput.value : '');
    const anyTourney = hasCheckedTourney();
    pkgHint.classList.remove('no');
    pkgHint.classList.add('muted');
    if (!pkg) {
      pkgHint.textContent = anyTourney
        ? 'OCI image (linux/amd64) required'
        : 'Auto-detected: native bundle (.tar.{gz,xz,zst}) or OCI image';
    } else if (pkg === 'bundle') {
      if (anyTourney) {
        pkgHint.classList.remove('muted');
        pkgHint.classList.add('no');
        pkgHint.textContent = 'Tournaments require an OCI image (linux/amd64)';
      } else {
        pkgHint.textContent = 'Native bundle (darwin/arm64)';
      }
    } else {
      pkgHint.textContent = anyTourney ? 'OCI image (linux/amd64)' : 'OCI image (linux/arm64)';
    }
  };

  const saveDraft = () => {
    if (!draftKey || !fieldset || fieldset.disabled) return;
    try {
      const ladders: string[] = [];
      ladderChecks.forEach(cb => { if (cb.checked && !cb.disabled) ladders.push(cb.value); });
      const tournaments: string[] = [];
      tourneyChecks.forEach(cb => { if (cb.checked && !cb.disabled) tournaments.push(cb.value); });
      localStorage.setItem(draftKey, JSON.stringify({
        lastVersionId,
        version: verInput ? verInput.value : '',
        url: urlInput ? urlInput.value : '',
        sha256: shaInput ? shaInput.value : '',
        ladders,
        tournaments,
      }));
    } catch {}
  };

  const saveAuthDraft = () => {
    if (!authDraftKey || !authInput || !fieldset || fieldset.disabled) return;
    try {
      if (authInput.value) sessionStorage.setItem(authDraftKey, authInput.value);
      else sessionStorage.removeItem(authDraftKey);
    } catch {}
  };

  const restoreDraft = () => {
    if (!fieldset || fieldset.disabled) return;
    if (authDraftKey && authInput) {
      try {
        const savedAuth = sessionStorage.getItem(authDraftKey);
        if (savedAuth && !authInput.value) authInput.value = savedAuth;
      } catch {}
    }
    if (!draftKey) return;
    try {
      const rawDraft = localStorage.getItem(draftKey);
      if (!rawDraft) return;
      const draft = JSON.parse(rawDraft) as {
        lastVersionId?: string;
        version?: string;
        url?: string;
        sha256?: string;
        ladders?: string[];
        tournaments?: string[];
      };
      if (draft?.lastVersionId !== lastVersionId) {
        localStorage.removeItem(draftKey);
        return;
      }
      if (verInput && typeof draft.version === 'string') verInput.value = draft.version;
      if (urlInput && typeof draft.url === 'string') urlInput.value = draft.url;
      if (shaInput && typeof draft.sha256 === 'string') shaInput.value = draft.sha256;
      if (Array.isArray(draft.ladders) || Array.isArray(draft.tournaments)) {
        const lSet = new Set(Array.isArray(draft.ladders) ? draft.ladders : []);
        const tSet = new Set(Array.isArray(draft.tournaments) ? draft.tournaments : []);
        if (lSet.size > 0 || tSet.size > 0) {
          ladderChecks.forEach(cb => { if (!cb.disabled) cb.checked = lSet.has(cb.value); });
          tourneyChecks.forEach(cb => { if (!cb.disabled) cb.checked = tSet.has(cb.value); });
        }
      }
    } catch {}
  };

  const syncSubmitBtn = () => {
    syncPkgHint();
    if (!submitBtn) return;
    if (!fieldset || fieldset.disabled || submitting) {
      submitBtn.disabled = true;
      return;
    }
    const hasVer = Boolean(verInput?.value.trim());
    const hasUrl = Boolean(urlInput?.value.trim());
    let hasTarget = false;
    ladderChecks.forEach(cb => { if (cb.checked && !cb.disabled) hasTarget = true; });
    tourneyChecks.forEach(cb => { if (cb.checked && !cb.disabled) hasTarget = true; });
    const tourneyBundleConflict = hasCheckedTourney() &&
      detectPkg(urlInput ? urlInput.value : '') === 'bundle';
    const activeCb = getActivePoolCheckbox();
    let hasTeams = true;
    if (activeCb) {
      const saved = Number(activeCb.dataset.savedTeams || 0);
      const required = Number(activeCb.dataset.requiredTeams || 0);
      hasTeams = (required > 0 && saved >= required) || Boolean(teamsArea?.value.trim());
    }
    submitBtn.disabled = !(hasVer && hasUrl && hasTarget && hasTeams && !tourneyBundleConflict);
  };

  restoreDraft();

  const getFeedbackEl = () => {
    let el = document.getElementById('teams-feedback');
    if (!el) {
      const panel = document.getElementById('pool-teams-panel');
      if (!panel) return null;
      el = document.createElement('div');
      el.id = 'teams-feedback';
      el.className = 'teams-feedback hide';
      panel.appendChild(el);
    }
    return el;
  };

  const renderPoolProgress = (saved: number, required: number) => {
    const remaining = Math.max(0, required - saved);
    const pct = required > 0 ? Math.min(100, Math.round((saved / required) * 100)) : 0;
    const activeCb = getActivePoolCheckbox();
    if (activeCb) {
      activeCb.dataset.savedTeams = String(saved);
      const labelEl = activeCb.closest('label');
      if (labelEl) {
        let hintEl = labelEl.querySelector('.pool-status-hint');
        if (!hintEl) {
          hintEl = document.createElement('span');
          hintEl.className = 'muted pool-status-hint';
          labelEl.appendChild(hintEl);
        }
        const parts: string[] = [];
        if (activeCb.dataset.upcoming === 'true') parts.push('upcoming');
        if (saved > 0 && required > 0) parts.push(`${saved}/${required} saved`);
        hintEl.textContent = parts.length ? ` (${parts.join(' · ')})` : '';
      }
    }
    if (progressText) {
      progressText.textContent = '';
      const strong = document.createElement('strong');
      strong.textContent = `${saved}/${required}`;
      progressText.appendChild(strong);
      progressText.appendChild(document.createTextNode(' distinct teams saved'));
    }
    let fillEl = document.getElementById('pool-progress-fill');
    if (!fillEl) {
      const track = document.querySelector('.progress-track');
      if (track) {
        fillEl = document.createElement('div');
        fillEl.id = 'pool-progress-fill';
        fillEl.className = 'progress-fill';
        track.appendChild(fillEl);
      }
    }
    if (fillEl) {
      fillEl.style.width = `${pct}%`;
      fillEl.classList.toggle('complete', remaining === 0 && required > 0);
    }
    syncSubmitBtn();
  };

  const renderTeamsFeedback = (
    summary: string,
    rejections: ReadonlyArray<string | {reason: string}>,
    isError: boolean
  ) => {
    const box = getFeedbackEl();
    if (!box) return;
    box.classList.remove('hide');
    box.textContent = '';
    const summaryEl = document.createElement('div');
    summaryEl.id = 'teams-feedback-summary';
    summaryEl.className = isError ? 'no' : 'yes';
    summaryEl.textContent = summary;
    box.appendChild(summaryEl);
    if (rejections.length) {
      const listEl = document.createElement('ul');
      listEl.id = 'teams-rejections';
      listEl.className = 'teams-rejections';
      rejections.forEach(item => {
        const li = document.createElement('li');
        li.textContent = typeof item === 'string' ? item : item.reason;
        listEl.appendChild(li);
      });
      box.appendChild(listEl);
    }
  };

  const syncTeamsVisibility = () => {
    if (!teamFields.length) {
      syncSubmitBtn();
      return;
    }
    const activeCb = getActivePoolCheckbox();
    teamFields.forEach(el => el.classList.toggle('hide', !activeCb));
    if (activeCb) {
      renderPoolProgress(
        Number(activeCb.dataset.savedTeams || 0),
        Number(activeCb.dataset.requiredTeams || 0)
      );
    } else {
      syncSubmitBtn();
    }
  };

  tourneyChecks.forEach(cb => cb.addEventListener('change', () => {
    if (cb.checked) {
      ladderChecks.forEach(lcb => { lcb.checked = false; });
      syncTeamsVisibility();
    }
    syncSubmitBtn();
    saveDraft();
  }));

  urlInput?.addEventListener('input', () => {
    const ociSha = extractOciSha(urlInput.value);
    if (
      shaInput && ociSha &&
      (!shaInput.value.trim() || shaInput.value.trim() === lastAutoSha)
    ) {
      shaInput.value = ociSha;
      lastAutoSha = ociSha;
    }
    syncSubmitBtn();
    saveDraft();
  });
  verInput?.addEventListener('input', () => { syncSubmitBtn(); saveDraft(); });
  shaInput?.addEventListener('input', () => {
    if (shaInput.value.trim() !== lastAutoSha) lastAutoSha = '';
    syncSubmitBtn();
    saveDraft();
  });
  authInput?.addEventListener('input', saveAuthDraft);
  teamsArea?.addEventListener('input', syncSubmitBtn);

  document.querySelectorAll('.reuse-btn').forEach(btn => {
    btn.addEventListener('click', ev => {
      ev.stopPropagation();
      if (!fieldset || fieldset.disabled) return;
      const url = btn.getAttribute('data-url') || '';
      const ver = btn.getAttribute('data-version') || '';
      const reusable = btn.getAttribute('data-reusable') === 'true';
      const lRaw = btn.getAttribute('data-ladders') || '';
      const tRaw = btn.getAttribute('data-tournaments') || '';
      const lSet = new Set(lRaw ? lRaw.split(',') : []);
      const tSet = new Set(tRaw ? tRaw.split(',') : []);
      if (urlInput && url) urlInput.value = url;
      if (verInput) verInput.value = reusable ? ver : '';
      if (shaInput) {
        const ociSha = extractOciSha(url);
        shaInput.value = ociSha;
        lastAutoSha = ociSha;
      }
      let anyLadder = false;
      ladderChecks.forEach(cb => {
        if (!cb.disabled) {
          cb.checked = lSet.has(cb.value);
          if (cb.checked) anyLadder = true;
        }
      });
      tourneyChecks.forEach(cb => {
        if (!cb.disabled) cb.checked = !anyLadder && tSet.has(cb.value);
      });
      syncTeamsVisibility();
      syncSubmitBtn();
      saveDraft();
      form?.scrollIntoView({behavior: 'smooth', block: 'nearest'});
      verInput?.focus();
    });
  });

  ladderChecks.forEach(cb => cb.addEventListener('change', () => {
    if (cb.checked) tourneyChecks.forEach(tcb => { tcb.checked = false; });
    syncTeamsVisibility();
    saveDraft();
  }));
  syncTeamsVisibility();

  const getStatusEl = () => {
    let el = document.getElementById('sub-status');
    if (!el && form) {
      el = document.createElement('div');
      el.id = 'sub-status';
      el.className = 'hide';
      form.appendChild(el);
    }
    return el;
  };
  if (form && submitBtn) {
    form.addEventListener('submit', ev => {
      ev.preventDefault();
      (async () => {
        const statusEl = getStatusEl();
        if (!statusEl) return;
        const ladders: string[] = [];
        ladderChecks.forEach(cb => { if (cb.checked && !cb.disabled) ladders.push(cb.value); });
        const tournaments: string[] = [];
        tourneyChecks.forEach(cb => {
          if (cb.checked && !cb.disabled) tournaments.push(cb.value);
        });
        const payload: Record<string, unknown> = {
          version: verInput?.value.trim() ?? '',
          url: urlInput?.value.trim() ?? '',
          sha256: shaInput?.value.trim() ?? '',
          authToken: authInput ? authInput.value.trim() : '',
          ladders,
          tournaments,
        };
        if (teamsArea && !teamsArea.closest('.hide') && teamsArea.value.trim()) {
          payload.teams = teamsArea.value;
        }
        submitting = true;
        syncSubmitBtn();
        statusEl.className = 'muted';
        statusEl.textContent = 'Validating submission...';
        try {
          const res = await fetch('/api/submissions', {
            method: 'POST',
            headers: {'Content-Type': 'application/json', Accept: 'application/json'},
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({})) as {
            savedCount?: number;
            requiredCount?: number;
            rejections?: Array<string | {reason: string}>;
            error?: string;
          };
          if (!res.ok) {
            if (typeof data.savedCount === 'number' && typeof data.requiredCount === 'number') {
              statusEl.className = 'hide';
              statusEl.textContent = '';
              renderPoolProgress(data.savedCount, data.requiredCount);
              const rej = Array.isArray(data.rejections) ? data.rejections : [];
              if (rej.length > 0) {
                renderTeamsFeedback(
                  `Saved ${data.savedCount}/${data.requiredCount} distinct teams — ` +
                    `${rej.length} team(s) rejected:`,
                  rej,
                  true
                );
              } else {
                if (teamsArea) teamsArea.value = '';
                renderTeamsFeedback(
                  data.error || `Saved ${data.savedCount}/${data.requiredCount} distinct teams.`,
                  [],
                  true
                );
              }
            } else {
              statusEl.className = 'no';
              const pt = fmt.getPkmnTime();
              statusEl.textContent = data.error
                ? (pt ? pt.text(data.error) : data.error)
                : `Submission failed (${res.status})`;
            }
            submitting = false;
            syncSubmitBtn();
            return;
          }
          if (draftKey) {
            try { localStorage.removeItem(draftKey); } catch {}
          }
          window.location.reload();
        } catch {
          statusEl.className = 'no';
          statusEl.textContent = 'Network error submitting version.';
          submitting = false;
          syncSubmitBtn();
        }
      })().catch(() => {});
    });
  }

  const liveBox = document.getElementById('live-diagnostic');
  const liveFrame = document.getElementById('diag-live-frame') as HTMLIFrameElement | null;
  let liveReady = false;
  let liveLinesSent = 0;
  let liveP1Sent = 0;
  let liveP2Sent = 0;
  let liveKey = liveBox?.dataset.initialKey || '';
  let livePending: LiveLinesPayload = {lines: []};
  if (liveBox?.dataset.initialLines) {
    try {
      const parsed = JSON.parse(liveBox.dataset.initialLines) as unknown;
      if (Array.isArray(parsed)) livePending.lines = parsed as string[];
    } catch {}
  }
  if (liveBox?.dataset.initialP1Lines) {
    try {
      const parsed = JSON.parse(liveBox.dataset.initialP1Lines) as unknown;
      if (Array.isArray(parsed)) livePending.p1Lines = parsed as string[];
    } catch {}
  }
  if (liveBox?.dataset.initialP2Lines) {
    try {
      const parsed = JSON.parse(liveBox.dataset.initialP2Lines) as unknown;
      if (Array.isArray(parsed)) livePending.p2Lines = parsed as string[];
    } catch {}
  }

  const flushLiveLines = (payload: LiveLinesPayload, key?: string) => {
    const lines = Array.isArray(payload.lines) ? payload.lines : [];
    if (!liveFrame || lines.length === 0) return;
    const p1Lines = Array.isArray(payload.p1Lines) ? payload.p1Lines : undefined;
    const p2Lines = Array.isArray(payload.p2Lines) ? payload.p2Lines : undefined;
    if (key && key !== liveKey) {
      liveKey = key;
      liveLinesSent = 0;
      liveP1Sent = 0;
      liveP2Sent = 0;
    }
    livePending = {lines, p1Lines, p2Lines};
    if (!liveFrame.getAttribute('src')) {
      liveFrame.setAttribute('src', '/arena/viewer/');
      return;
    }
    if (!liveReady) return;
    const resetNeeded =
      liveLinesSent === 0 ||
      lines.length < liveLinesSent ||
      (p1Lines && p1Lines.length < liveP1Sent) ||
      (p2Lines && p2Lines.length < liveP2Sent);
    if (resetNeeded) {
      viewer.postToFrame(liveFrame, {
        type: 'load',
        lines,
        p1Lines,
        p2Lines,
        live: true,
        side: 'p1',
      });
    } else if (lines.length > liveLinesSent) {
      viewer.postToFrame(liveFrame, {
        type: 'append',
        lines: lines.slice(liveLinesSent),
        p1Lines: p1Lines ? p1Lines.slice(liveP1Sent) : undefined,
        p2Lines: p2Lines ? p2Lines.slice(liveP2Sent) : undefined,
      });
    }
    liveLinesSent = lines.length;
    liveP1Sent = p1Lines ? p1Lines.length : 0;
    liveP2Sent = p2Lines ? p2Lines.length : 0;
  };

  viewer.mountDiagnosticReplayController({
    apiPrefix: '/api/account/diagnostics',
    rowSelector: '#history tbody tr.battle-row[data-diag-ids]',
    frameSelector: 'iframe.viewer-frame',
    onLiveFrameMessage: (matchedFrame, data) => {
      if (liveFrame && matchedFrame === liveFrame && data.type === 'ready') {
        liveReady = true;
        liveLinesSent = 0;
        liveP1Sent = 0;
        liveP2Sent = 0;
        viewer.syncFramePrefs(liveFrame);
        if (livePending.lines.length > 0) flushLiveLines(livePending);
        return true;
      }
      return false;
    },
  });

  if (liveBox && typeof EventSource === 'function') {
    const titleEl = document.getElementById('diag-live-title');
    const metaEl = document.getElementById('diag-live-meta');
    const aiEl = document.getElementById('diag-live-ai');
    const serverNow = Number(liveBox.dataset.serverNow || 0);
    const clockOffsetSeconds = serverNow > 0 ? serverNow - Math.floor(Date.now() / 1000) : 0;
    const diagNowSeconds = () => Math.floor(Date.now() / 1000) + clockOffsetSeconds;
    let liveSnap: arena.LiveDiagnostic | undefined;
    if (liveBox.dataset.initialMeta) {
      try {
        liveSnap = JSON.parse(liveBox.dataset.initialMeta) as arena.LiveDiagnostic;
      } catch {}
    }

    const tickDiagClocks = () => {
      if (!liveSnap || !metaEl) return;
      const nowSeconds = diagNowSeconds();
      const active = diag.diagnosticActiveSlot(liveSnap);
      const turnDt = active && liveSnap.turnStartedAt > 0
        ? Math.max(0, nowSeconds - liveSnap.turnStartedAt)
        : 0;
      const turnEl = document.getElementById('diag-turn');
      if (turnEl && active) turnEl.textContent = `${turnDt}s`;
      if (active && liveSnap.phase !== 'init' && !diag.isDiagnosticVgcPreview(liveSnap)) {
        const bankEl = document.getElementById(active === 'p1' ? 'diag-p1-bank' : 'diag-p2-bank');
        const base = Number(liveSnap[active].bankSeconds) || 0;
        if (bankEl) bankEl.textContent = `${Math.max(0, Math.round(base - turnDt))}s`;
      }
      const elapsedEl = document.getElementById('diag-elapsed');
      if (elapsedEl && liveSnap.startedAt > 0) {
        elapsedEl.textContent = fmt.formatElapsedSeconds(
          Math.max(0, nowSeconds - liveSnap.startedAt)
        );
      }
    };
    const diagTickTimer = setInterval(tickDiagClocks, 1000);
    const es = new EventSource('/api/account/diagnostic/stream');
    es.addEventListener('diagnostic', ev => {
      try {
        const snap = JSON.parse(ev.data) as arena.LiveDiagnostic;
        liveSnap = snap;
        liveBox.classList.remove('hide');
        if (titleEl) titleEl.textContent = `${snap.version} — ${snap.targetName}`;
        if (metaEl) {
          metaEl.innerHTML = String(diag.renderLiveDiagnosticMeta(snap, diagNowSeconds()));
        }
        if (aiEl) {
          const html = ai.renderAiPanelHtml(
            snap.p1.name || 'P1',
            snap.p2.name || 'P2',
            snap.p1.info,
            snap.p2.info,
            snap.winHistory,
            {interactive: false, metric: aiEl.dataset.aiMetric as ai.AiChartMetric | undefined}
          );
          aiEl.innerHTML = html;
          aiEl.classList.toggle('hide', !html);
        }
        if (Array.isArray(snap.lines) && snap.lines.length > 0) {
          const snapKey = `${snap.versionId || ''}:${snap.format || ''}`;
          flushLiveLines(
            {lines: snap.lines, p1Lines: snap.p1Lines, p2Lines: snap.p2Lines},
            snapKey
          );
        }
      } catch {}
    });
    const finishLiveDiag = () => {
      clearInterval(diagTickTimer);
      es.close();
      window.location.reload();
    };
    es.addEventListener('done', finishLiveDiag);
    es.addEventListener('idle', () => {
      if (!liveSnap) return;
      finishLiveDiag();
    });
  }

  document.querySelectorAll<HTMLButtonElement>('.staged-action-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      (async () => {
        const versionId = btn.getAttribute('data-version-id');
        const action = btn.getAttribute('data-action');
        if (!versionId || !action) return;
        if (action === 'discard') {
          const unlimited = btn.getAttribute('data-unlimited') === 'true';
          const ok = window.confirm(
            unlimited
              ? 'Discard this staged version? It will not enter any ladder or tournament ' +
                'and restores any staged VGC teams to saved.'
              : 'Discard this staged version? It will not enter any ladder or tournament, ' +
                'counts toward the 3-per-24h retry limit, and restores any staged VGC teams ' +
                'to saved.'
          );
          if (!ok) return;
        }
        const box = btn.closest('.staged-box');
        const feedback = box?.querySelector('.staged-feedback') ?? null;
        const buttons = box
          ? Array.from(box.querySelectorAll<HTMLButtonElement>('.staged-action-btn'))
          : [btn];
        buttons.forEach(b => { b.disabled = true; });
        if (feedback) {
          feedback.className = 'staged-feedback muted';
          feedback.textContent = action === 'activate' ? 'Activating…' : 'Discarding…';
        }
        try {
          const res = await fetch(`/api/account/versions/${versionId}/${action}`, {
            method: 'POST',
            headers: {Accept: 'application/json'},
          });
          const data = await res.json().catch(() => ({})) as {error?: string};
          if (!res.ok) {
            if (feedback) {
              feedback.className = 'staged-feedback no';
              const pt = fmt.getPkmnTime();
              feedback.textContent = data.error
                ? (pt ? pt.text(data.error) : data.error)
                : `Action failed (${res.status})`;
            }
            buttons.forEach(b => { b.disabled = false; });
            return;
          }
          window.location.reload();
        } catch {
          if (feedback) {
            feedback.className = 'staged-feedback no';
            feedback.textContent = 'Network error updating version.';
          }
          buttons.forEach(b => { b.disabled = false; });
        }
      })().catch(() => {});
    });
  });

  fmt.bindAllClientTablePagers();
});
