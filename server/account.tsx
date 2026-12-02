import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as querystring from 'querystring';

import polka from 'polka';

import {
  RANKED_MAX_SE,
  RANKED_MIN_MATCHES,
  SETTLED_MAX_SE,
  SETTLED_MIN_MATCHES,
  loadLadderPools,
} from '../db';
import type * as db from '../db';
import {header, injectLiveBanner, renderErrorPage, renderer} from '../static/build';
import * as util from '../static/util';

import * as arena from './arena';
import {Auth, REGISTER_ISSUE_URL, isAdmin, isCrossSiteRequest} from './auth';
import {extractPerspectiveLogs} from './protocol';
import * as ratings from './ratings';
import * as render from './render';
import * as serverTeams from './teams';

const GITHUB_RELEASE_ASSET_API_RE = /^\/repos\/[^/]+\/[^/]+\/releases\/assets\/\d+$/;

export function isGitHubReleaseAssetApiUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      parsed.port === '' &&
      !parsed.username &&
      !parsed.password &&
      parsed.hostname.toLowerCase() === 'api.github.com' &&
      GITHUB_RELEASE_ASSET_API_RE.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

export function deducePackageFormat(url: string): db.PackageFormat {
  const cleanPath = url.split(/[?#]/)[0].toLowerCase();
  if (
    cleanPath.endsWith('.tar.gz') ||
    cleanPath.endsWith('.tgz') ||
    cleanPath.endsWith('.tar.xz') ||
    cleanPath.endsWith('.txz') ||
    cleanPath.endsWith('.tar.zst') ||
    cleanPath.endsWith('.tzst') ||
    isGitHubReleaseAssetApiUrl(url)
  ) {
    return 'bundle';
  }
  return 'oci';
}

// One-time private artifact pull tokens (e.g. scoped GitHub Release / R2 / GHCR headers) are
// encrypted at rest in SQLite with AES-256-GCM under an HKDF-derived subkey of `SESSION_SECRET`.
// The Mac mini runner decrypts the header once via `/api/arena/pending-submissions` and the server
// wipes `auth_token_encoding = NULL` as soon as `/api/arena/submission-status` reports back.
function deriveSecretKey(secret: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync('sha256', secret, '', 'pkmn-arena-auth-token-v1', 32)
  );
}

export function encryptSecret(plaintext: string, secret: string): string {
  const key = deriveSecretKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    iv.toString('base64url'),
    tag.toString('base64url'),
    encrypted.toString('base64url'),
  ].join('.');
}

export function decryptSecret(encoded: string, secret: string): string {
  const parts = encoded.split('.');
  if (parts.length !== 3) throw new Error('Invalid encrypted secret format');
  const key = deriveSecretKey(secret);
  const iv = Buffer.from(parts[0], 'base64url');
  const tag = Buffer.from(parts[1], 'base64url');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Invalid encrypted secret IV or authentication tag length');
  }
  const data = Buffer.from(parts[2], 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, {authTagLength: 16});
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

const SHA256_INPUT_RE = /^(?:sha256:)?([0-9a-fA-F]{64})(?:\s+\*?\S.*)?$/;
const OCI_DIGEST_SUFFIX_RE = /@sha256:([0-9a-fA-F]{64})$/;
const OCI_REF_RE = new RegExp(
  '^[A-Za-z0-9._-]+(?::\\d{1,5})?/[A-Za-z0-9._/-]+' +
  '(?::[A-Za-z0-9._-]+)?(?:@sha256:[0-9a-fA-F]{64})?$'
);
const MAX_SUBMISSION_BYTES = 512 * 1024;
const RATE_LIMIT_WINDOW_SECONDS = 60;
const RATE_LIMIT_MAX_ATTEMPTS = 5;

export const API_TOKEN_PREFIX = 'pkmn_';

export function hashApiToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function generateApiToken(
  bytes: Buffer = crypto.randomBytes(32)
): {token: string; hash: string; prefix: string} {
  const token = `${API_TOKEN_PREFIX}${bytes.toString('base64url')}`;
  return {
    token,
    hash: hashApiToken(token),
    prefix: token.slice(0, 12),
  };
}

export function extractDeveloperApiToken(req: http.IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string') return undefined;
  const m = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!m?.[1].startsWith(API_TOKEN_PREFIX)) return undefined;
  return m[1];
}

export function normalizeSha256(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const m = SHA256_INPUT_RE.exec(trimmed);
  return m ? m[1].toLowerCase() : undefined;
}

export function extractOciSha256(url: string): string | undefined {
  const m = OCI_DIGEST_SUFFIX_RE.exec(url.trim());
  return m ? m[1].toLowerCase() : undefined;
}

// Strips query parameters (which may contain presigned S3/R2/B2/GCS signatures) before echoing
// a previous artifact URL back into HTML prefill or History reuse attributes.
export function sanitizePrefillUrl(url: string): string {
  const trimmed = url.trim();
  const qIdx = trimmed.indexOf('?');
  if (qIdx < 0) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.hostname.toLowerCase() === 'api.github.com' &&
      parsed.pathname.includes('/contents/')
    ) {
      const ref = parsed.searchParams.get('ref');
      return ref
        ? `${parsed.origin}${parsed.pathname}?ref=${encodeURIComponent(ref)}`
        : `${parsed.origin}${parsed.pathname}`;
    }
  } catch {}
  return trimmed.slice(0, qIdx);
}

const ACCOUNT_CSS = fs.readFileSync(util.root('static', 'style', 'account.css'), 'utf8');
const STYLE = `${render.AI_PANEL_STYLE}\n${ACCOUNT_CSS}`;

export function buildDiagnosticReplayClientJs(opts: {
  apiPrefix: string;
  rowSelector: string;
  frameSelector?: string;
  onLiveFrameReady?: string;
}): string {
  const frameSel = opts.frameSelector ?? 'iframe.replay-viewer-frame';
  const liveReadyBlock = opts.onLiveFrameReady ?? '';
  return `
    ${render.buildAiPanelClientJs()}

    const SPEED_KEY = 'pkmn-viewer-speed';
    const VALID_SPEEDS = {slow: 1, normal: 1, fast: 1, hyperfast: 1};

    const postToFrame = (frameEl, msg) => {
      if (frameEl && frameEl.contentWindow) {
        frameEl.contentWindow.postMessage(msg, '*');
      }
    };

    const syncFramePrefs = frameEl => {
      const dark = document.documentElement.getAttribute('data-theme') === 'dark';
      postToFrame(frameEl, {type: 'theme', dark});
      try {
        const saved = localStorage.getItem(SPEED_KEY);
        if (saved && Object.prototype.hasOwnProperty.call(VALID_SPEEDS, saved)) {
          postToFrame(frameEl, {type: 'speed', speed: saved});
        }
      } catch {}
    };

    const renderDiagReplayAi = (slot, activeTurn) => {
      const panel = slot && slot.querySelector('.replay-ai-panel');
      if (!panel) return;
      const tele = Array.isArray(slot._aiTelemetry) ? slot._aiTelemetry : [];
      if (tele.length === 0) {
        panel.innerHTML = '';
        panel.classList.add('hide');
        return;
      }
      let snap = tele[0];
      const target = typeof activeTurn === 'number' ? activeTurn : tele[0].turn;
      for (let i = 0; i < tele.length; i++) {
        if (tele[i].turn <= target) snap = tele[i];
      }
      const winHistory = [];
      for (let i = 0; i < tele.length; i++) {
        const p1 = tele[i].p1;
        const p2 = tele[i].p2;
        const pt = {turn: tele[i].turn};
        let any = false;
        if (p1 && typeof p1.win === 'number') { pt.p1 = p1.win; any = true; }
        if (p2 && typeof p2.win === 'number') { pt.p2 = p2.win; any = true; }
        if (p1 && typeof p1.depth === 'number') { pt.p1Depth = p1.depth; any = true; }
        if (p2 && typeof p2.depth === 'number') { pt.p2Depth = p2.depth; any = true; }
        if (p1 && typeof p1.nodes === 'number') { pt.p1Nodes = p1.nodes; any = true; }
        if (p2 && typeof p2.nodes === 'number') { pt.p2Nodes = p2.nodes; any = true; }
        if (p1 && typeof p1.nps === 'number') { pt.p1Nps = p1.nps; any = true; }
        if (p2 && typeof p2.nps === 'number') { pt.p2Nps = p2.nps; any = true; }
        if (any) winHistory.push(pt);
      }
      const html = renderAiPanelHtml(
        slot._p1Name || 'P1',
        slot._p2Name || 'P2',
        snap.p1,
        snap.p2,
        winHistory,
        {activeTurn: snap.turn, interactive: true, metric: panel.dataset.aiMetric}
      );
      panel.innerHTML = html;
      panel.classList.toggle('hide', !html);
    };

    window.addEventListener('message', ev => {
      const data = ev.data;
      if (!data || typeof data !== 'object') return;
      const frames = document.querySelectorAll(${JSON.stringify(frameSel)});
      let fromViewer = false;
      for (let i = 0; i < frames.length; i++) {
        if (ev.source === frames[i].contentWindow) {
          fromViewer = true;
          break;
        }
      }
      if (!fromViewer) return;
      if (
        data.type === 'speed' &&
        typeof data.speed === 'string' &&
        Object.prototype.hasOwnProperty.call(VALID_SPEEDS, data.speed)
      ) {
        try {
          localStorage.setItem(SPEED_KEY, data.speed);
        } catch {}
        return;
      }
      ${liveReadyBlock}
      if (data.type === 'playback' && typeof data.turn === 'number') {
        document.querySelectorAll('.diag-replay-wrap').forEach(slot => {
          const f = slot.querySelector('iframe.replay-viewer-frame');
          if (f && ev.source === f.contentWindow) renderDiagReplayAi(slot, data.turn);
        });
        return;
      }
      if (data.type !== 'ready') return;
      document.querySelectorAll('.diag-replay-wrap').forEach(slot => {
        const f = slot.querySelector('iframe.replay-viewer-frame');
        if (f && ev.source === f.contentWindow) {
          slot._viewerReady = true;
          syncFramePrefs(f);
          if (Array.isArray(slot._pendingLines) && slot._pendingLines.length > 0) {
            postToFrame(f, {
              type: 'load',
              lines: slot._pendingLines,
              p1Lines: slot._pendingP1Lines,
              p2Lines: slot._pendingP2Lines,
              live: false,
              side: 'p1',
            });
          }
        }
      });
    });

    const loadDiagReplayInto = async (wrap, diagId, allIds, allLabels) => {
      wrap.innerHTML = '<div class="muted">Loading diagnostic replay…</div>';
      try {
        const res = await fetch(${JSON.stringify(`${opts.apiPrefix}/`)} + diagId + '/log', {
          headers: {Accept: 'application/json'},
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const lines = Array.isArray(data.lines) ? data.lines : [];
        wrap._pendingLines = lines;
        wrap._pendingP1Lines = Array.isArray(data.p1Lines) ? data.p1Lines : undefined;
        wrap._pendingP2Lines = Array.isArray(data.p2Lines) ? data.p2Lines : undefined;
        wrap._p1Name = data.p1Name || 'P1';
        wrap._p2Name = data.p2Name || 'P2';
        wrap._aiTelemetry = extractAiTelemetryFromLines(lines);
        const tabsHtml = allIds.length > 1
          ? '<div class="diag-tabs">' + allIds.map((id, i) => (
            '<button type="button" class="link-btn diag-tab-btn' +
              (id === diagId ? ' active' : '') + '" data-diag-id="' + escAi(id) + '">' +
              escAi(allLabels[i] || ('Game ' + (i + 1))) + '</button>'
          )).join('<span class="muted">·</span>') + '</div>'
          : '';
        wrap.innerHTML =
          tabsHtml +
          '<div class="ai-panel replay-ai-panel hide"></div>' +
          '<div class="viewer-wrap">' +
            '<iframe class="viewer-frame replay-viewer-frame" src="/arena/viewer/" ' +
              'title="Diagnostic replay viewer" sandbox="allow-scripts"></iframe>' +
          '</div>';
        wrap.querySelectorAll('.diag-tab-btn').forEach(tabBtn => {
          tabBtn.addEventListener('click', () => {
            const nextId = tabBtn.getAttribute('data-diag-id');
            if (nextId && nextId !== diagId) {
              void loadDiagReplayInto(wrap, nextId, allIds, allLabels);
            }
          });
        });
        renderDiagReplayAi(wrap, 0);
      } catch {
        wrap.innerHTML = '<div class="no">Failed to load diagnostic replay.</div>';
      }
    };

    const toggleDiagRow = row => {
      const rawIds = row.getAttribute('data-diag-ids') || '';
      const allIds = rawIds.split(',').filter(Boolean);
      if (!allIds.length || !row.parentNode) return;
      const allLabels = (row.getAttribute('data-diag-labels') || '').split('|');
      const existing = row.nextElementSibling;
      if (existing && existing.classList.contains('diag-replay-row')) {
        existing.remove();
        row.classList.remove('expanded');
        row.setAttribute('aria-expanded', 'false');
        return;
      }
      row.classList.add('expanded');
      row.setAttribute('aria-expanded', 'true');
      const detailRow = document.createElement('tr');
      detailRow.className = 'diag-replay-row';
      const td = document.createElement('td');
      td.colSpan = 6;
      const wrap = document.createElement('div');
      wrap.className = 'diag-replay-wrap';
      wrap.addEventListener('click', wev => {
        const hit = wev.target && wev.target.closest
          ? wev.target.closest('[data-seek-turn]')
          : null;
        if (!hit) return;
        const turn = Number(hit.getAttribute('data-seek-turn'));
        if (!Number.isFinite(turn)) return;
        const f = wrap.querySelector('iframe.replay-viewer-frame');
        if (f) postToFrame(f, {type: 'seek', turn});
        renderDiagReplayAi(wrap, turn);
      });
      td.appendChild(wrap);
      detailRow.appendChild(td);
      row.parentNode.insertBefore(detailRow, row.nextSibling);
      void loadDiagReplayInto(wrap, allIds[0], allIds, allLabels);
    };

    const diagRowSelector = ${JSON.stringify(opts.rowSelector)};
    document.addEventListener('click', ev => {
      if (ev.target && ev.target.closest && ev.target.closest('a,button,summary,details,input')) {
        return;
      }
      const row = ev.target && ev.target.closest ? ev.target.closest(diagRowSelector) : null;
      if (row) toggleDiagRow(row);
    });
    document.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      if (ev.target && ev.target.closest && ev.target.closest('a,button,summary,details,input')) {
        return;
      }
      const row = ev.target && ev.target.closest ? ev.target.closest(diagRowSelector) : null;
      if (row) {
        ev.preventDefault();
        toggleDiagRow(row);
      }
    });
  `;
}

const ACCOUNT_SCRIPT = `
  document.addEventListener('DOMContentLoaded', () => {
    const unlinkBtn = document.getElementById('discord-unlink-btn');
    if (unlinkBtn) {
      unlinkBtn.addEventListener('click', async e => {
        e.preventDefault();
        const res = await fetch('/api/account/discord/unlink', {
          method: 'POST',
          headers: {Accept: 'application/json'},
        });
        if (res.ok) window.location.reload();
      });
    }

    const tokenBanner = document.getElementById('api-token-banner');
    const tokenView = document.getElementById('api-token-view');
    const bindTokenButtons = () => {
      const genBtn = document.getElementById('api-token-gen-btn');
      const revokeBtn = document.getElementById('api-token-revoke-btn');
      if (genBtn) {
        genBtn.addEventListener('click', async () => {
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
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.token) {
              if (tokenBanner) {
                tokenBanner.classList.remove('hide');
                tokenBanner.textContent =
                  data.error || ('Failed to generate token (' + res.status + ')');
              }
              genBtn.disabled = false;
              return;
            }
            if (tokenView) {
              tokenView.textContent = '';
              const tt = document.createElement('tt');
              tt.id = 'api-token-val';
              tt.textContent = data.prefix + '…';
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
              code.textContent = data.token;
              titleWrap.appendChild(code);
              head.appendChild(titleWrap);
              const actions = document.createElement('div');
              actions.className = 'staged-actions';
              const copyBtn = document.createElement('button');
              copyBtn.type = 'button';
              copyBtn.className = 'btn';
              copyBtn.textContent = 'Copy';
              copyBtn.addEventListener('click', async () => {
                try {
                  await navigator.clipboard.writeText(data.token);
                  copyBtn.textContent = 'Copied';
                  setTimeout(() => { copyBtn.textContent = 'Copy'; }, 2000);
                } catch {}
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
                'curl -X POST https://pkmn.ai/api/submissions \\\\',
                '  -H "Authorization: Bearer ' + data.token + '" \\\\',
                '  -H "Content-Type: application/json" \\\\',
                '  -d \\'{"version":"1.0.0","url":"https://.../agent.tar.zst","ladders":["RBY"]}\\'',
              ].join('\\n');
              tokenBanner.appendChild(example);
            }
          } catch {
            genBtn.disabled = false;
          }
        });
      }
      if (revokeBtn) {
        revokeBtn.addEventListener('click', async () => {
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
        });
      }
    };
    bindTokenButtons();

    const verInput = document.getElementById('sub-ver');
    const urlInput = document.getElementById('sub-url');
    const shaInput = document.getElementById('sub-sha');
    const authInput = document.getElementById('sub-auth');
    const pkgHint = document.getElementById('sub-pkg-hint');
    const tourneyChecks = document.querySelectorAll('input[name="tournaments"]');
    const form = document.getElementById('submission-form');
    const fieldset = form ? form.querySelector('.form-fieldset') : null;
    const submitBtn = document.getElementById('sub-btn');
    const teamFields = document.querySelectorAll('.pool-teams-field');
    const ladderChecks = document.querySelectorAll('input[name="ladders"]');
    const progressText = document.getElementById('pool-progress-text');
    const teamsArea = document.getElementById('sub-teams');
    const agentSlug = form ? (form.dataset.agentSlug || '') : '';
    const lastVersionId = form ? (form.dataset.lastVersionId || '') : '';
    const draftKey = agentSlug ? ('pkmn-sub-draft:' + agentSlug) : '';
    const authDraftKey = agentSlug ? ('pkmn-sub-auth:' + agentSlug) : '';
    let submitting = false;
    let lastAutoSha = '';

    const logoutForm = document.querySelector('form[action^="/auth/logout"]');
    if (logoutForm && authDraftKey) {
      logoutForm.addEventListener('submit', () => {
        try { sessionStorage.removeItem(authDraftKey); } catch {}
      });
    }

    const detectPkg = rawUrl => {
      const trimmed = (rawUrl || '').trim();
      if (!trimmed) return '';
      const clean = trimmed.split(/[?#]/)[0].toLowerCase();
      const ghAssetRe =
        /^https:\\/\\/api\\.github\\.com\\/repos\\/[^/]+\\/[^/]+\\/releases\\/assets\\/\\d+$/;
      if (/\\.(tar\\.gz|tgz|tar\\.xz|txz|tar\\.zst|tzst)$/.test(clean) || ghAssetRe.test(clean)) {
        return 'bundle';
      }
      if (!clean.startsWith('http://') && !clean.startsWith('https://') && clean.includes('/')) {
        return 'oci';
      }
      return '';
    };

    const extractOciSha = rawUrl => {
      const m = /@sha256:([0-9a-fA-F]{64})$/.exec((rawUrl || '').trim());
      return m ? m[1].toLowerCase() : '';
    };

    const getActivePoolCheckbox = () => {
      let found = null;
      ladderChecks.forEach(cb => {
        if (!found && cb.checked && cb.dataset.needsTeams === 'true') found = cb;
      });
      return found;
    };

    const hasCheckedTourney = () => {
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
        const ladders = [];
        ladderChecks.forEach(cb => {
          if (cb.checked && !cb.disabled) ladders.push(cb.value);
        });
        const tournaments = [];
        tourneyChecks.forEach(cb => {
          if (cb.checked && !cb.disabled) tournaments.push(cb.value);
        });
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
        const raw = localStorage.getItem(draftKey);
        if (!raw) return;
        const draft = JSON.parse(raw);
        if (!draft || draft.lastVersionId !== lastVersionId) {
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
            ladderChecks.forEach(cb => {
              if (!cb.disabled) cb.checked = lSet.has(cb.value);
            });
            tourneyChecks.forEach(cb => {
              if (!cb.disabled) cb.checked = tSet.has(cb.value);
            });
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
      const hasVer = Boolean(verInput && verInput.value.trim());
      const hasUrl = Boolean(urlInput && urlInput.value.trim());
      let hasTarget = false;
      ladderChecks.forEach(cb => {
        if (cb.checked && !cb.disabled) hasTarget = true;
      });
      tourneyChecks.forEach(cb => {
        if (cb.checked && !cb.disabled) hasTarget = true;
      });
      const tourneyBundleConflict = hasCheckedTourney() &&
        detectPkg(urlInput ? urlInput.value : '') === 'bundle';
      const activeCb = getActivePoolCheckbox();
      let hasTeams = true;
      if (activeCb) {
        const saved = Number(activeCb.dataset.savedTeams || 0);
        const required = Number(activeCb.dataset.requiredTeams || 0);
        hasTeams = (required > 0 && saved >= required) ||
          Boolean(teamsArea && teamsArea.value.trim());
      }
      submitBtn.disabled = !(hasVer && hasUrl && hasTarget && hasTeams && !tourneyBundleConflict);
    };

    restoreDraft();

    tourneyChecks.forEach(cb => cb.addEventListener('change', () => {
      if (cb.checked) {
        ladderChecks.forEach(lcb => {
          lcb.checked = false;
        });
        syncTeamsVisibility();
      }
      syncSubmitBtn();
      saveDraft();
    }));

    if (urlInput) {
      urlInput.addEventListener('input', () => {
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
    }
    if (verInput) {
      verInput.addEventListener('input', () => {
        syncSubmitBtn();
        saveDraft();
      });
    }
    if (shaInput) {
      shaInput.addEventListener('input', () => {
        if (shaInput.value.trim() !== lastAutoSha) lastAutoSha = '';
        syncSubmitBtn();
        saveDraft();
      });
    }
    if (authInput) {
      authInput.addEventListener('input', saveAuthDraft);
    }
    if (teamsArea) teamsArea.addEventListener('input', syncSubmitBtn);

    document.querySelectorAll('.reuse-btn').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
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
          if (!cb.disabled) {
            cb.checked = !anyLadder && tSet.has(cb.value);
          }
        });
        syncTeamsVisibility();
        syncSubmitBtn();
        saveDraft();
        if (form) form.scrollIntoView({behavior: 'smooth', block: 'nearest'});
        if (verInput) verInput.focus();
      });
    });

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

    const renderPoolProgress = (saved, required) => {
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
          const parts = [];
          if (activeCb.dataset.upcoming === 'true') parts.push('upcoming');
          if (saved > 0 && required > 0) parts.push(saved + '/' + required + ' saved');
          hintEl.textContent = parts.length ? ' (' + parts.join(' · ') + ')' : '';
        }
      }
      if (progressText) {
        progressText.textContent = '';
        const strong = document.createElement('strong');
        strong.textContent = saved + '/' + required;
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
        fillEl.style.width = pct + '%';
        fillEl.classList.toggle('complete', remaining === 0 && required > 0);
      }
      syncSubmitBtn();
    };

    const renderTeamsFeedback = (summary, rejections, isError) => {
      const box = getFeedbackEl();
      if (!box) return;
      box.classList.remove('hide');
      box.textContent = '';
      const summaryEl = document.createElement('div');
      summaryEl.id = 'teams-feedback-summary';
      summaryEl.className = isError ? 'no' : 'yes';
      summaryEl.textContent = summary;
      box.appendChild(summaryEl);
      if (Array.isArray(rejections) && rejections.length) {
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
    ladderChecks.forEach(cb => cb.addEventListener('change', () => {
      if (cb.checked) {
        tourneyChecks.forEach(tcb => {
          tcb.checked = false;
        });
      }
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
      form.addEventListener('submit', async e => {
        e.preventDefault();
        const statusEl = getStatusEl();
        if (!statusEl) return;
        const ladders = [];
        ladderChecks.forEach(cb => {
          if (cb.checked && !cb.disabled) ladders.push(cb.value);
        });
        const tournaments = [];
        tourneyChecks.forEach(cb => {
          if (cb.checked && !cb.disabled) tournaments.push(cb.value);
        });
        const payload = {
          version: verInput.value.trim(),
          url: urlInput.value.trim(),
          sha256: shaInput.value.trim(),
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
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            if (typeof data.savedCount === 'number' && typeof data.requiredCount === 'number') {
              statusEl.className = 'hide';
              statusEl.textContent = '';
              renderPoolProgress(data.savedCount, data.requiredCount);
              const rej = Array.isArray(data.rejections) ? data.rejections : [];
              if (rej.length > 0) {
                renderTeamsFeedback(
                  'Saved ' + data.savedCount + '/' + data.requiredCount +
                    ' distinct teams — ' + rej.length + ' team(s) rejected:',
                  rej,
                  true
                );
              } else {
                if (teamsArea) teamsArea.value = '';
                renderTeamsFeedback(
                  data.error ||
                    ('Saved ' + data.savedCount + '/' + data.requiredCount + ' distinct teams.'),
                  [],
                  true
                );
              }
            } else {
              statusEl.className = 'no';
              statusEl.textContent = data.error
                ? pkmnTime.text(data.error)
                : ('Submission failed (' + res.status + ')');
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
      });
    }

    const liveBox = document.getElementById('live-diagnostic');
    const liveFrame = document.getElementById('diag-live-frame');
    let liveReady = false;
    let liveLinesSent = 0;
    let liveP1Sent = 0;
    let liveP2Sent = 0;
    let liveKey = liveBox ? (liveBox.dataset.initialKey || '') : '';
    let livePending = {lines: [], p1Lines: undefined, p2Lines: undefined};
    if (liveBox && liveBox.dataset.initialLines) {
      try {
        const parsed = JSON.parse(liveBox.dataset.initialLines);
        if (Array.isArray(parsed)) livePending.lines = parsed;
      } catch {}
    }
    if (liveBox && liveBox.dataset.initialP1Lines) {
      try {
        const parsed = JSON.parse(liveBox.dataset.initialP1Lines);
        if (Array.isArray(parsed)) livePending.p1Lines = parsed;
      } catch {}
    }
    if (liveBox && liveBox.dataset.initialP2Lines) {
      try {
        const parsed = JSON.parse(liveBox.dataset.initialP2Lines);
        if (Array.isArray(parsed)) livePending.p2Lines = parsed;
      } catch {}
    }

    ${buildDiagnosticReplayClientJs({
      apiPrefix: '/api/account/diagnostics',
      rowSelector: '#history tbody tr.battle-row[data-diag-ids]',
      frameSelector: 'iframe.viewer-frame',
      onLiveFrameReady: `
      if (liveFrame && ev.source === liveFrame.contentWindow && data.type === 'ready') {
        liveReady = true;
        liveLinesSent = 0;
        liveP1Sent = 0;
        liveP2Sent = 0;
        syncFramePrefs(liveFrame);
        if (livePending.lines.length > 0) flushLiveLines(livePending);
        return;
      }`,
    })}

    const flushLiveLines = (payload, key) => {
      const lines = payload && Array.isArray(payload.lines) ? payload.lines : [];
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
        postToFrame(liveFrame, {type: 'load', lines, p1Lines, p2Lines, live: true, side: 'p1'});
      } else if (lines.length > liveLinesSent) {
        postToFrame(liveFrame, {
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

    if (liveBox && typeof EventSource === 'function') {
      const titleEl = document.getElementById('diag-live-title');
      const metaEl = document.getElementById('diag-live-meta');
      const aiEl = document.getElementById('diag-live-ai');
      const serverNow = Number(liveBox.dataset.serverNow || 0);
      const clockOffsetSeconds = serverNow > 0 ? serverNow - Math.floor(Date.now() / 1000) : 0;
      const diagNowSeconds = () => Math.floor(Date.now() / 1000) + clockOffsetSeconds;
      ${util.FORMAT_ELAPSED_SCRIPT}
      let liveSnap;
      if (liveBox.dataset.initialMeta) {
        try {
          liveSnap = JSON.parse(liveBox.dataset.initialMeta);
        } catch {}
      }
      const diagStepLabel = snap => {
        if (snap.phase === 'init') return 'Initializing';
        if (snap.phase === 'preview') return 'Team Preview';
        return 'Turn ' + snap.turn;
      };
      const diagActiveSlot = snap => {
        if (snap.activeSlot === 'p1' || snap.activeSlot === 'p2') return snap.activeSlot;
        if (snap.p1 && snap.p1.thinking) return 'p1';
        if (snap.p2 && snap.p2.thinking) return 'p2';
        return undefined;
      };
      const diagIsVgcPreview = snap => {
        const fmt = String(snap.format || '').toLowerCase();
        return snap.phase === 'preview' && (fmt.includes('vgc') || fmt.includes('bss'));
      };
      const renderDiagMetaHtml = (snap, nowSeconds) => {
        const active = diagActiveSlot(snap);
        const turnDt = active && typeof snap.turnStartedAt === 'number' && snap.turnStartedAt > 0
          ? Math.max(0, nowSeconds - snap.turnStartedAt)
          : 0;
        const deductBank = Boolean(active && snap.phase !== 'init' && !diagIsVgcPreview(snap));
        const p1Base = Number(snap.p1 && snap.p1.bankSeconds) || 0;
        const p2Base = Number(snap.p2 && snap.p2.bankSeconds) || 0;
        const p1Bank = Math.max(
          0,
          Math.round(p1Base - (deductBank && active === 'p1' ? turnDt : 0))
        );
        const p2Bank = Math.max(
          0,
          Math.round(p2Base - (deductBank && active === 'p2' ? turnDt : 0))
        );
        const inc = Math.round(Number(snap.incrementSeconds) || 0);
        const bankTitle = inc > 0 ? ' title="+' + inc + 's/turn increment"' : '';
        const parts = [];
        if (active) {
          parts.push('<span class="yes">&#9679; ' + active.toUpperCase() + ' thinking</span>');
        }
        parts.push(diagStepLabel(snap));
        if (active && typeof snap.turnBudgetSeconds === 'number' && snap.turnBudgetSeconds > 0) {
          parts.push(
            '<tt id="diag-turn">' + turnDt + 's</tt>/' + Math.round(snap.turnBudgetSeconds) + 's'
          );
        }
        parts.push(
          '<span' + bankTitle + '>P1 <tt id="diag-p1-bank">' + p1Bank +
          's</tt> · P2 <tt id="diag-p2-bank">' + p2Bank + 's</tt></span>'
        );
        const maxRam = Math.max(
          Number(snap.p1 && snap.p1.peakRam) || 0,
          Number(snap.p2 && snap.p2.peakRam) || 0
        );
        if (maxRam > 0) {
          parts.push('<tt>' + Math.round(maxRam).toLocaleString('en-US') + ' MiB</tt>');
        }
        if (typeof snap.startedAt === 'number' && snap.startedAt > 0) {
          parts.push(
            '<span title="Started ' + escAi(pkmnTime.timestamp(snap.startedAt)) +
            '"><tt id="diag-elapsed">' + formatElapsed(Math.max(0, nowSeconds - snap.startedAt)) +
            '</tt></span>'
          );
        }
        return parts.join(' · ');
      };
      const tickDiagClocks = () => {
        if (!liveSnap || !metaEl) return;
        const nowSeconds = diagNowSeconds();
        const active = diagActiveSlot(liveSnap);
        const turnDt = active &&
          typeof liveSnap.turnStartedAt === 'number' &&
          liveSnap.turnStartedAt > 0
          ? Math.max(0, nowSeconds - liveSnap.turnStartedAt)
          : 0;
        const turnEl = document.getElementById('diag-turn');
        if (turnEl && active) turnEl.textContent = turnDt + 's';
        if (active && liveSnap.phase !== 'init' && !diagIsVgcPreview(liveSnap)) {
          const bankEl = document.getElementById(active === 'p1' ? 'diag-p1-bank' : 'diag-p2-bank');
          const base = Number(liveSnap[active] && liveSnap[active].bankSeconds) || 0;
          if (bankEl) bankEl.textContent = Math.max(0, Math.round(base - turnDt)) + 's';
        }
        const elapsedEl = document.getElementById('diag-elapsed');
        if (elapsedEl && typeof liveSnap.startedAt === 'number' && liveSnap.startedAt > 0) {
          elapsedEl.textContent = formatElapsed(Math.max(0, nowSeconds - liveSnap.startedAt));
        }
      };
      const diagTickTimer = setInterval(tickDiagClocks, 1000);
      const es = new EventSource('/api/account/diagnostic/stream');
      es.addEventListener('diagnostic', ev => {
        try {
          const snap = JSON.parse(ev.data);
          liveSnap = snap;
          liveBox.classList.remove('hide');
          if (titleEl) {
            titleEl.textContent = snap.version + ' — ' + snap.targetName;
          }
          if (metaEl) {
            metaEl.innerHTML = renderDiagMetaHtml(snap, diagNowSeconds());
          }
          if (aiEl) {
            const html = renderAiPanelHtml(
              snap.p1.name || 'P1',
              snap.p2.name || 'P2',
              snap.p1.info,
              snap.p2.info,
              snap.winHistory,
              {interactive: false, metric: aiEl.dataset.aiMetric}
            );
            aiEl.innerHTML = html;
            aiEl.classList.toggle('hide', !html);
          }
          if (Array.isArray(snap.lines) && snap.lines.length > 0) {
            const snapKey = String(snap.versionId || '') + ':' + String(snap.format || '');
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

    document.querySelectorAll('.staged-action-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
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
        const feedback = box ? box.querySelector('.staged-feedback') : null;
        const buttons = box ? box.querySelectorAll('.staged-action-btn') : [btn];
        buttons.forEach(b => { b.disabled = true; });
        if (feedback) {
          feedback.className = 'staged-feedback muted';
          feedback.textContent = action === 'activate' ? 'Activating…' : 'Discarding…';
        }
        try {
          const res = await fetch('/api/account/versions/' + versionId + '/' + action, {
            method: 'POST',
            headers: {Accept: 'application/json'},
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            if (feedback) {
              feedback.className = 'staged-feedback no';
              feedback.textContent = data.error
                ? pkmnTime.text(data.error)
                : ('Action failed (' + res.status + ')');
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
      });
    });

    ${util.TABLE_PAGER_SCRIPT}
  });
`;

export interface Options {
  db: db.Database;
  auth: Auth;
  arena?: arena.Handle;
  poolsByLadder?: Map<string, string[]>;
  rateLimitMaxAttempts?: number;
  now?: () => number;
  randomTokenBytes?: () => Buffer;
  onSubmissionChanged?: () => void;
}

function sendHtml(res: http.ServerResponse, status: number, html: string) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'private, no-store',
  });
  res.end(html);
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: object,
  extraHeaders?: http.OutgoingHttpHeaders
) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function redirect(res: http.ServerResponse, location: string, status = 302) {
  res.writeHead(status, {
    Location: location,
    'Cache-Control': 'private, no-store',
  });
  res.end();
}

export interface SettlementEta {
  matchesNeeded: number;
  estimatedAt?: number;
  rate?: number;
}

function renderActiveSection(
  entries: db.ActiveEntryView[],
  agentSlug: string,
  settlementEtas?: ReadonlyMap<string, SettlementEta>
): util.Html {
  if (!entries.length) {
    return (
      <section id='active'>
        <h3><a href='#active' className='subtle'>Active</a></h3>
        <p className='muted'>No active versions on any ladder yet.</p>
      </section>
    );
  }

  return (
    <section id='active'>
      <h3><a href='#active' className='subtle'>Active</a></h3>
      <div className='table-wrap'>
        <table>
          <thead>
            <tr>
              <th>Ladder</th>
              <th>Version</th>
              <th className='num'>Rank</th>
              <th className='num'>Elo</th>
              <th className='num' title={render.WTL_HEADER_TITLE}>W–T–L</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {entries.map(e => {
              const isChampion = e.role === 'champion';
              const w = e.ww + e.wt;
              const l = e.ll + e.tl;
              const t = e.split;
              const wtlTip = render.formatMatchRecordTooltip(e);
              const elo = Math.round(e.elo);
              const ci = Math.round(1.96 * e.se);
              const settled = e.settledAt !== undefined || (
                e.se <= SETTLED_MAX_SE && e.matches >= SETTLED_MIN_MATCHES
              );
              const ranked = e.matches >= RANKED_MIN_MATCHES && e.se <= RANKED_MAX_SE;
              const statusLabel = settled ? 'Settled' : ranked ? 'Unsettled' : 'Provisional';
              const eta = !settled
                ? settlementEtas?.get(`${e.ladderId}:${e.versionId}`)
                : undefined;
              const projHref =
                `/projects/${encodeURIComponent(agentSlug)}/#${encodeURIComponent(e.slot)}`;
              const statusNode: util.Child = settled ? (
                <span className='yes'>Settled</span>
              ) : (
                <>
                  <span className='muted'>{statusLabel}</span>
                  {eta && eta.matchesNeeded > 0 && (
                    <>
                      {' '}
                      <a
                        href={projHref}
                        className='subtle muted'
                        title={
                          `~${eta.matchesNeeded} more matches to settle` +
                          (eta.rate ? ` (~${eta.rate.toFixed(1)}/d)` : '') +
                          ' — open profile precision projector'
                        }
                      >
                        (
                        {eta.estimatedAt !== undefined ? (
                          <>est. <util.Time epoch={eta.estimatedAt} format='date' /></>
                        ) : (
                          `+${eta.matchesNeeded}m`
                        )}
                        )
                      </a>
                    </>
                  )}
                </>
              );

              const href = arena.ladderHref({
                id: e.ladderId,
                slot: e.slot,
                status: e.ladderStatus,
              });
              const ladderCell = (
                <td>
                  <a href={href} className='subtle'>
                    <tt>{e.ladderName}</tt>
                  </a>
                </td>
              );

              if (isChampion) {
                return (
                  <tr>
                    {ladderCell}
                    <td>
                      <code><strong>{e.version}</strong></code>
                      {util.renderInfoDot(e.smokeInfoStatus)}
                    </td>
                    <td className='num'>
                      {ranked && e.rankCurrent !== undefined
                        ? <strong>#{e.rankCurrent}</strong>
                        : <span className='muted'>—</span>}
                    </td>
                    <td className='num'>
                      <strong>{elo}</strong> <span className='muted'>±{ci}</span>
                    </td>
                    <td className='num' title={wtlTip}>{w}–{t}–{l}</td>
                    <td>{statusNode}</td>
                  </tr>
                );
              }

              return (
                <tr className='secondary'>
                  {ladderCell}
                  <td>
                    <code>{e.version}</code>
                    {util.renderInfoDot(e.smokeInfoStatus)}
                  </td>
                  <td className='num muted'>—</td>
                  <td className='num'>{elo} <span className='muted'>±{ci}</span></td>
                  <td className='num' title={wtlTip}>{w}–{t}–{l}</td>
                  <td>{statusNode}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function renderLiveDiagnosticMeta(
  d: arena.LiveDiagnostic,
  now: number
): util.Child {
  const active: 'p1' | 'p2' | undefined = d.activeSlot ??
    (d.p1.thinking ? 'p1' : d.p2.thinking ? 'p2' : undefined);
  const fmt = d.format.toLowerCase();
  const isVgcPreview = d.phase === 'preview' && (fmt.includes('vgc') || fmt.includes('bss'));
  const turnDt = active && d.turnStartedAt > 0 ? Math.max(0, now - d.turnStartedAt) : 0;
  const deductBank = Boolean(active && d.phase !== 'init' && !isVgcPreview);
  const p1Bank = Math.max(
    0,
    Math.round(d.p1.bankSeconds - (deductBank && active === 'p1' ? turnDt : 0))
  );
  const p2Bank = Math.max(
    0,
    Math.round(d.p2.bankSeconds - (deductBank && active === 'p2' ? turnDt : 0))
  );
  const stepLabel = d.phase === 'init'
    ? 'Initializing'
    : d.phase === 'preview'
      ? 'Team Preview'
      : `Turn ${d.turn}`;
  const inc = Math.round(d.incrementSeconds);
  const maxRam = Math.max(d.p1.peakRam ?? 0, d.p2.peakRam ?? 0);

  return (
    <>
      {active && (
        <>
          <span className='yes'>{'\u25cf'} {active.toUpperCase()} thinking</span>
          {' · '}
        </>
      )}
      {stepLabel}
      {active && d.turnBudgetSeconds > 0 && (
        <>
          {' · '}
          <tt id='diag-turn'>{turnDt}s</tt>/{Math.round(d.turnBudgetSeconds)}s
        </>
      )}
      {' · '}
      <span title={inc > 0 ? `+${inc}s/turn increment` : undefined}>
        P1 <tt id='diag-p1-bank'>{p1Bank}s</tt> · P2 <tt id='diag-p2-bank'>{p2Bank}s</tt>
      </span>
      {maxRam > 0 && (
        <>
          {' · '}
          <tt>{Math.round(maxRam).toLocaleString('en-US')} MiB</tt>
        </>
      )}
      {d.startedAt > 0 && (
        <>
          {' · '}
          <span {...util.localizedTitle([{prefix: 'Started ', epoch: d.startedAt}])}>
            <tt id='diag-elapsed'>{util.formatElapsedSeconds(Math.max(0, now - d.startedAt))}</tt>
          </span>
        </>
      )}
    </>
  );
}

function renderLiveDiagnosticSection(
  liveDiagnostic: arena.LiveDiagnostic | undefined,
  hasPending: boolean,
  now: number
): util.Child {
  if (!liveDiagnostic && !hasPending) return undefined;
  const aiHtml = liveDiagnostic
    ? render.renderAiPanelHtml(
      liveDiagnostic.p1.name,
      liveDiagnostic.p2.name,
      liveDiagnostic.p1.info,
      liveDiagnostic.p2.info,
      liveDiagnostic.winHistory,
      {interactive: false}
    )
    : '';
  const initialMeta = liveDiagnostic
    ? JSON.stringify({
      format: liveDiagnostic.format,
      phase: liveDiagnostic.phase,
      turn: liveDiagnostic.turn,
      activeSlot: liveDiagnostic.activeSlot,
      turnStartedAt: liveDiagnostic.turnStartedAt,
      turnBudgetSeconds: liveDiagnostic.turnBudgetSeconds,
      incrementSeconds: liveDiagnostic.incrementSeconds,
      startedAt: liveDiagnostic.startedAt,
      p1: {
        bankSeconds: liveDiagnostic.p1.bankSeconds,
        thinking: liveDiagnostic.p1.thinking,
        peakRam: liveDiagnostic.p1.peakRam,
      },
      p2: {
        bankSeconds: liveDiagnostic.p2.bankSeconds,
        thinking: liveDiagnostic.p2.thinking,
        peakRam: liveDiagnostic.p2.peakRam,
      },
    })
    : undefined;
  return (
    <section
      id='live-diagnostic'
      className={liveDiagnostic ? 'live-diag-box' : 'live-diag-box hide'}
      data-server-now={String(now)}
      data-initial-meta={initialMeta}
      data-initial-key={liveDiagnostic
        ? `${liveDiagnostic.versionId}:${liveDiagnostic.format}`
        : undefined}
      data-initial-lines={liveDiagnostic?.lines?.length
        ? JSON.stringify(liveDiagnostic.lines)
        : undefined}
      data-initial-p1-lines={liveDiagnostic?.p1Lines?.length
        ? JSON.stringify(liveDiagnostic.p1Lines)
        : undefined}
      data-initial-p2-lines={liveDiagnostic?.p2Lines?.length
        ? JSON.stringify(liveDiagnostic.p2Lines)
        : undefined}
    >
      <div className='live-diag-head'>
        <strong id='diag-live-title'>
          {liveDiagnostic
            ? `${liveDiagnostic.version} — ${liveDiagnostic.targetName}`
            : 'Live Diagnostic'}
        </strong>
        <span id='diag-live-meta' className='muted'>
          {liveDiagnostic
            ? renderLiveDiagnosticMeta(liveDiagnostic, now)
            : 'Waiting for diagnostic run…'}
        </span>
      </div>
      <div id='diag-live-ai' className={aiHtml ? 'ai-panel' : 'ai-panel hide'}>
        {aiHtml ? util.raw(aiHtml) : undefined}
      </div>
      <div className='viewer-wrap'>
        <iframe
          id='diag-live-frame'
          className='viewer-frame'
          src={liveDiagnostic ? '/arena/viewer/' : undefined}
          title='Live diagnostic battle viewer'
          sandbox='allow-scripts'
        />
      </div>
    </section>
  );
}

export function formatSmokeStatsText(v: db.VersionHistoryView): string | undefined {
  const statsParts: string[] = [];
  if (v.smokeDurationMillis !== undefined) {
    statsParts.push(`${(v.smokeDurationMillis / 1000).toFixed(1)}s`);
  }
  if (v.smokeInitMillis !== undefined) {
    statsParts.push(`${v.smokeInitMillis}ms init`);
  }
  if (v.smokeTeamPreviewMillis !== undefined) {
    statsParts.push(`${v.smokeTeamPreviewMillis}ms team`);
  }
  if (v.smokeTurnMillis !== undefined) {
    statsParts.push(`${v.smokeTurnMillis}ms/turn`);
  }
  if (v.smokePeakRam !== undefined) {
    statsParts.push(`${v.smokePeakRam.toLocaleString('en-US')} MiB`);
  }
  return statsParts.length > 0 ? statsParts.join(' · ') : undefined;
}

export function diagnosticTargetLabel(
  d: db.SmokeDiagnosticSummary,
  ladderNameById: ReadonlyMap<string, string>
): string {
  if (d.ladderId) return ladderNameById.get(d.ladderId) ?? d.ladderId;
  if (d.tournamentId) return `T#${d.tournamentId}`;
  return d.format;
}

export function renderDiagnosticLinks(
  diagnostics: db.SmokeDiagnosticSummary[] | undefined,
  ladderNameById: ReadonlyMap<string, string>,
  apiPrefix = '/api/account/diagnostics'
): util.Child {
  const available = diagnostics?.filter(d => d.hasStderr || d.hasLog);
  if (!available?.length) return undefined;
  const multi = available.length > 1;
  return (
    <div className='diag-links'>
      {available.map(d => (
        <span>
          {multi && <><tt>{diagnosticTargetLabel(d, ladderNameById)}</tt>: </>}
          {d.hasStderr && <a href={`${apiPrefix}/${d.id}/stderr`}>STDERR</a>}
          {d.hasStderr && d.hasLog && ' · '}
          {d.hasLog && <a href={`${apiPrefix}/${d.id}/log?download=1`}>log</a>}
        </span>
      ))}
    </div>
  );
}

const safeAttachmentToken = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '-');

export function sendDiagnosticLogResponse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  diag: db.SmokeDiagnosticRow,
  agent: {slug: string; name: string}
) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.searchParams.get('download') === '1') {
    const filename = [
      safeAttachmentToken(agent.slug),
      safeAttachmentToken(diag.version),
      safeAttachmentToken(diag.format),
    ].join('-') + '.log';
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    });
    res.end(diag.battleLog);
    return;
  }
  const lines = diag.battleLog ? diag.battleLog.split('\n') : [];
  const {p1Lines, p2Lines} = extractPerspectiveLogs(lines);
  sendJson(res, 200, {
    id: diag.id,
    versionId: diag.versionId,
    version: diag.version,
    format: diag.format,
    turns: diag.turns,
    endReason: diag.endReason,
    durationMillis: diag.durationMillis,
    p1Name: `${agent.name} (P1)`,
    p2Name: `${agent.name} (P2)`,
    lines,
    p1Lines,
    p2Lines,
    ...(diag.p1CpuCores !== undefined ? {p1CpuCores: diag.p1CpuCores} : {}),
    ...(diag.p2CpuCores !== undefined ? {p2CpuCores: diag.p2CpuCores} : {}),
    ...(diag.p1GpuPercent !== undefined ? {p1GpuPercent: diag.p1GpuPercent} : {}),
    ...(diag.p2GpuPercent !== undefined ? {p2GpuPercent: diag.p2GpuPercent} : {}),
    ...(diag.p1PeakRam !== undefined ? {p1PeakRam: diag.p1PeakRam} : {}),
    ...(diag.p2PeakRam !== undefined ? {p2PeakRam: diag.p2PeakRam} : {}),
  });
}

export function sendDiagnosticStderrResponse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  diag: db.SmokeDiagnosticRow,
  agent: {slug: string}
) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const slot = url.searchParams.get('slot');
  let body: string;
  let slotSuffix = '';
  if (slot === 'p1') {
    body = diag.p1Stderr ?? '';
    slotSuffix = '-p1';
  } else if (slot === 'p2') {
    body = diag.p2Stderr ?? '';
    slotSuffix = '-p2';
  } else {
    const sections: string[] = [];
    if (diag.p1Stderr) sections.push(`=== P1 stderr ===\n${diag.p1Stderr}`);
    if (diag.p2Stderr) sections.push(`=== P2 stderr ===\n${diag.p2Stderr}`);
    body = sections.join('\n\n');
  }
  const filename = [
    safeAttachmentToken(agent.slug),
    safeAttachmentToken(diag.version),
    safeAttachmentToken(diag.format),
  ].join('-') + `${slotSuffix}-stderr.txt`;
  res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  res.end(body);
}

function renderStagedInfoNotice(status?: util.InfoStatus): util.Child {
  if (status === undefined) return undefined;
  if (status === 'full') {
    return (
      <div className='staged-info muted'>
        {util.renderInfoDot(status)}
        <strong><code>/info</code> telemetry: full</strong> — emits <code>win</code> and{' '}
        <code>policy</code> before every choice. If your agent also tracks <code>depth</code>,{' '}
        <code>seldepth</code>, <code>nodes</code>, or <code>nps</code>, reporting them via{' '}
        <a href='/rules/#Protocol'><code>/info</code></a> further improves spectating and replays.
      </div>
    );
  }
  if (status === 'partial') {
    return (
      <div className='staged-info staged-info-encourage'>
        {util.renderInfoDot(status)}
        <strong><code>/info</code> telemetry: partial</strong> — emits <code>/info</code> before
        every choice, but is missing <code>win</code> or <code>policy</code> on at least one
        choice. We strongly encourage adding <code>win</code> probability,{' '}
        <code>policy</code> (kept private), and any other search stats your agent can report (
        <code>depth</code>, <code>seldepth</code>, <code>nodes</code>, <code>nps</code>) before
        activating to improve spectating and aid anti-cheat (
        <a href='/rules/#Protocol'>Protocol</a>).
      </div>
    );
  }
  return (
    <div className='staged-info staged-info-encourage'>
      {util.renderInfoDot(status)}
      <strong><code>/info</code> telemetry: none</strong> — no consistent <code>/info</code>{' '}
      output was detected before every choice. We strongly encourage adding{' '}
      <a href='/rules/#Protocol'><code>/info</code></a> with <code>win</code> probability,{' '}
      <code>policy</code> (kept private), and any other search stats your agent can report (
      <code>depth</code>, <code>seldepth</code>, <code>nodes</code>, <code>nps</code>) before
      activating to improve spectating and aid anti-cheat.
    </div>
  );
}

function renderStagedSection(opts: {
  versions: db.VersionHistoryView[];
  ladderNameById: Map<string, string>;
  openLadderIds: ReadonlySet<string>;
  qualifiedOpenLadderIds: ReadonlySet<string>;
  stagedLadderBlocks?: ReadonlyMap<string, string>;
  agentQualified: boolean;
  unlimitedSmokeTests: boolean;
  tournamentById: Map<string, db.TournamentSubmissionStatus>;
  now: number;
}): util.Child {
  const staged = opts.versions.filter(v => v.smokeStatus === 'staged');
  if (!staged.length) return undefined;

  return (
    <section id='staged-review'>
      <h3><a href='#staged-review' className='subtle'>Awaiting Activation</a></h3>
      {staged.map(v => {
        const targets = [
          ...v.ladders.map(id => opts.ladderNameById.get(id) ?? id),
          ...(v.tournamentNames ?? []),
        ];
        const statsText = formatSmokeStatsText(v);
        let activateDisabledAttrs: util.LocalizedTitleAttrs | Record<string, never> = {};
        if (v.ladders.length > 0) {
          const openTargets = v.ladders.filter(id => opts.qualifiedOpenLadderIds.has(id));
          if (!opts.agentQualified) {
            activateDisabledAttrs = {title: 'Project qualification is pending staff review.'};
          } else if (!openTargets.length) {
            activateDisabledAttrs = v.ladders.some(id => opts.openLadderIds.has(id))
              ? {title: 'Project is no longer qualified for the target ladders of this version.'}
              : {title: 'All target ladders for this version have closed.'};
          } else if (opts.stagedLadderBlocks) {
            const blockedReason = openTargets
              .map(id => opts.stagedLadderBlocks!.get(id))
              .find(Boolean);
            if (blockedReason) {
              activateDisabledAttrs = {title: blockedReason};
            }
          }
        } else if (v.tournaments.length > 0) {
          for (const tid of v.tournaments) {
            const ts = opts.tournamentById.get(tid);
            if (!ts || opts.now >= ts.closesAt) {
              activateDisabledAttrs = ts
                ? util.localizedTitle([{
                  prefix: `Entries for ${ts.name} closed at `,
                  epoch: ts.closesAt,
                  suffix: '.',
                  format: 'datetime',
                }])
                : {title: 'Target tournament is no longer open for entries.'};
              break;
            }
          }
        }
        const shortSha = v.sha256
          ? `sha256:${v.sha256.slice(0, 4)}…${v.sha256.slice(-4)}`
          : undefined;
        return (
          <div className='staged-box' data-version-id={v.id}>
            <div className='staged-head'>
              <span>
                <strong><code>{v.version}</code></strong>
                {util.renderInfoDot(v.smokeInfoStatus)} passed diagnostic testing on{' '}
                <tt>{targets.join(', ')}</tt>
                {(shortSha || statsText) && (
                  <>
                    {' '}
                    <span className='muted'>
                      (
                      {shortSha && <tt title={v.sha256}>{shortSha}</tt>}
                      {shortSha && statsText && ' · '}
                      {statsText}
                      )
                    </span>
                  </>
                )}
              </span>
              <div className='staged-actions'>
                <button
                  type='button'
                  className='btn staged-action-btn'
                  data-version-id={v.id}
                  data-action='activate'
                  disabled={Boolean(activateDisabledAttrs.title)}
                  {...activateDisabledAttrs}
                >
                  Activate
                </button>
                <button
                  type='button'
                  className='btn btn-secondary staged-action-btn'
                  data-version-id={v.id}
                  data-action='discard'
                  data-unlimited={opts.unlimitedSmokeTests ? 'true' : undefined}
                >
                  Discard
                </button>
              </div>
            </div>
            <div className='staged-meta muted'>
              Review the diagnostic replay and <tt>STDERR</tt> log in History below before putting
              this version live.{' '}
              {v.ladders.length > 0
                ? `Activating archives the artifact and starts the 14-day cooldown for ${
                  v.ladders.length === 1 ? 'this ladder' : 'the targeted ladders'
                }; `
                : 'Activating archives the artifact and enters the tournament; '}
              {opts.unlimitedSmokeTests
                ? 'discarding deletes the staged build and frees the version label.'
                : 'discarding deletes the staged build, frees the version label, and counts ' +
                  'toward the 3-per-24h retry limit.'}
            </div>
            {renderStagedInfoNotice(v.smokeInfoStatus)}
            {renderDiagnosticLinks(v.diagnostics, opts.ladderNameById)}
            <div className='staged-feedback hide' />
          </div>
        );
      })}
    </section>
  );
}

function renderHistorySection(
  versions: db.VersionHistoryView[],
  ladderById: Map<string, db.LadderRow>,
  ladderNameById: Map<string, string>,
  opts: {canReuse?: boolean; claimedVersions?: ReadonlySet<string>} = {}
): util.Html {
  if (!versions.length) {
    return (
      <section id='history'>
        <h3><a href='#history' className='subtle'>History</a></h3>
        <p className='muted'>No versions submitted yet.</p>
      </section>
    );
  }

  const canReuse = Boolean(opts.canReuse);
  const claimedVersions = opts.claimedVersions ?? new Set<string>();

  return (
    <section id='history'>
      <h3><a href='#history' className='subtle'>History</a></h3>
      <util.PaginatedTable
        head={(
          <tr>
            <th>Version</th>
            <th>Ladders</th>
            <th>Artifact</th>
            <th>Smoke Test</th>
            <th>State</th>
            <th className='num'>Submitted</th>
          </tr>
        )}
        pager={{
          id: 'history-pager',
          label: 'Version history pagination',
          total: versions.length,
          singular: 'version',
          plural: 'versions',
        }}
      >
        {versions.map((v, idx) => {
          const ladderLabels: util.Child[] = v.ladders.map(id => {
            const ladder = ladderById.get(id);
            if (!ladder) return id;
            return (
              <a href={arena.ladderHref(ladder)} className='subtle'>
                {ladder.name}
              </a>
            );
          });
          const tourneyLabels: util.Child[] = v.tournamentEntries.map(({id: tid, name}) => {
            const m = /^Tournament #(\d+)/.exec(name);
            const label = m ? `T#${m[1]}` : name;
            return (
              <a
                href={`/arena/tournaments/${encodeURIComponent(tid)}/`}
                className='subtle'
                title={name}
              >
                {label}
              </a>
            );
          });
          const allLabels = [...ladderLabels, ...tourneyLabels];
          const laddersContent = allLabels.map((item, i) => (i === 0 ? item : [', ', item]));

          const shortSha = v.sha256
            ? `sha256:${v.sha256.slice(0, 4)}…${v.sha256.slice(-4)}`
            : undefined;
          const sizeMib = v.unpackedBytes !== undefined
            ? Math.max(1, Math.round(v.unpackedBytes / (1024 * 1024)))
            : undefined;
          const versionReusable =
            (v.smokeStatus === 'failed' || v.smokeStatus === 'discarded') &&
            !claimedVersions.has(v.version);

          const isTournamentOnly =
            ladderLabels.length === 0 && (v.tournamentNames?.length ?? 0) > 0;
          const isFullyActive = v.smokeStatus === 'passed' && (
            isTournamentOnly || (
              v.activeLadderNames.length > 0 &&
              v.activeLadderNames.length >= ladderLabels.length
            )
          );
          const isPartiallyActive = !isTournamentOnly &&
            v.smokeStatus === 'passed' &&
            v.activeLadderNames.length > 0 &&
            v.activeLadderNames.length < ladderLabels.length;
          const isRetired = !isTournamentOnly &&
            v.smokeStatus === 'passed' &&
            v.activeLadderNames.length === 0;

          let smokeCell: util.Child;
          if (v.smokeStatus === 'pending') {
            const queueText = v.queueAhead === undefined
              ? undefined
              : v.queueAhead === 0
                ? 'next in queue'
                : `${v.queueAhead} ahead`;
            smokeCell = (
              <>
                <span className='muted'>PENDING</span>
                {queueText && <> <span className='muted'>({queueText})</span></>}
              </>
            );
          } else if (
            v.smokeStatus === 'passed' ||
            v.smokeStatus === 'staged' ||
            v.smokeStatus === 'discarded'
          ) {
            const statsText = formatSmokeStatsText(v);
            smokeCell = (
              <>
                {isRetired || v.smokeStatus === 'discarded'
                  ? <span>PASS</span>
                  : <span className='yes'>PASS</span>}
                {v.smokeStatus === 'staged' && <> <span className='muted'>(staged)</span></>}
                {statsText && <> <span className='muted'>({statsText})</span></>}
                {renderDiagnosticLinks(v.diagnostics, ladderNameById)}
              </>
            );
          } else {
            const label = v.smokeStatus === 'quarantined' ? 'QUARANTINED' : 'FAIL';
            const showInlineError = Boolean(v.smokeError) && (
              v.smokeStatus === 'quarantined' || !v.diagnostics?.length
            );
            smokeCell = (
              <>
                <span className='no'>{label}</span>
                {Boolean(v.notified) && <> <span className='muted'>(DM sent)</span></>}
                {showInlineError && <div className='smoke-error muted'>{v.smokeError}</div>}
                {renderDiagnosticLinks(v.diagnostics, ladderNameById)}
              </>
            );
          }

          let stateCell: util.Child;
          if (v.smokeStatus === 'pending') {
            stateCell = <span className='muted'>Pending</span>;
          } else if (v.smokeStatus === 'staged') {
            stateCell = <a href='#staged-review'><strong>Staged</strong></a>;
          } else if (v.smokeStatus === 'discarded') {
            stateCell = <span className='muted'>Discarded</span>;
          } else if (v.smokeStatus === 'failed') {
            stateCell = <span className='muted'>Rejected</span>;
          } else if (v.smokeStatus === 'quarantined') {
            stateCell = <span className='no'>Quarantined</span>;
          } else if (isFullyActive) {
            stateCell = isTournamentOnly
              ? <span className='yes'>Entered</span>
              : <span className='yes'>Active</span>;
          } else if (isPartiallyActive) {
            stateCell = (
              <>Active <span className='muted'>({v.activeLadderNames.join(', ')})</span></>
            );
          } else {
            stateCell = <span className='muted'>Retired</span>;
          }

          const playableDiags = (v.diagnostics ?? []).filter(d => d.hasLog);
          const classes: string[] = [];
          if (playableDiags.length > 0) classes.push('battle-row');
          if (isRetired || v.smokeStatus === 'discarded') classes.push('secondary');
          if (idx >= util.TABLE_PAGE_SIZE) classes.push('hide');

          return (
            <tr
              className={classes.length > 0 ? classes.join(' ') : undefined}
              tabIndex={playableDiags.length > 0 ? 0 : undefined}
              aria-expanded={playableDiags.length > 0 ? 'false' : undefined}
              data-diag-ids={playableDiags.length > 0
                ? playableDiags.map(d => String(d.id)).join(',')
                : undefined}
              data-diag-labels={playableDiags.length > 0
                ? playableDiags.map(d => diagnosticTargetLabel(d, ladderNameById)).join('|')
                : undefined}
            >
              <td>
                {playableDiags.length > 0 && (
                  <span className='battle-toggle' aria-hidden='true'>▸</span>
                )}
                {isFullyActive
                  ? <code><strong>{v.version}</strong></code>
                  : <code>{v.version}</code>}
                {util.renderInfoDot(v.smokeInfoStatus)}
              </td>
              <td className='wrap'><tt>{laddersContent}</tt></td>
              <td className='wrap'>
                {shortSha
                  ? <tt title={v.sha256}>{shortSha}</tt>
                  : <span className='muted'>{v.smokeStatus === 'pending' ? 'pending' : '—'}</span>}
                {sizeMib !== undefined && (
                  <> <span className='muted'>({sizeMib} MiB)</span></>
                )}
                {canReuse && v.url && (
                  <>
                    {' '}
                    <span className='muted reuse-wrap'>
                      (
                      <button
                        type='button'
                        className='link-btn reuse-btn'
                        data-url={sanitizePrefillUrl(v.url)}
                        data-version={v.version}
                        data-reusable={versionReusable ? 'true' : 'false'}
                        data-ladders={v.ladders.join(',')}
                        data-tournaments={v.tournaments.join(',')}
                      >
                        reuse
                      </button>
                      )
                    </span>
                  </>
                )}
              </td>
              <td className='wrap'>{smokeCell}</td>
              <td>{stateCell}</td>
              <td className='num muted'>
                <util.Time
                  epoch={v.submittedAt}
                  format='date'
                  title={[{prefix: 'Submitted ', epoch: v.submittedAt}]}
                />
              </td>
            </tr>
          );
        })}
      </util.PaginatedTable>
    </section>
  );
}

export function renderAccountPage(opts: {
  developer: db.DeveloperRow;
  agent: db.AgentRow;
  status: db.SubmissionStatus;
  ladderStatuses?: db.LadderSubmissionStatus[];
  stagedLadderBlocks?: ReadonlyMap<string, string>;
  qualifiedSlots?: ReadonlySet<db.LadderSlot>;
  tournamentStatuses?: db.TournamentSubmissionStatus[];
  currentLadders: db.LadderRow[];
  needsTeamsLadders: db.LadderRow[];
  savedTeamsByLadder?: Map<string, number>;
  activeEntries: db.ActiveEntryView[];
  settlementEtas?: ReadonlyMap<string, SettlementEta>;
  versions: db.VersionHistoryView[];
  allLadders: db.LadderRow[];
  liveTournament?: {id: string; name: string};
  liveDiagnostic?: arena.LiveDiagnostic;
  now?: number;
}): string {
  const {
    developer,
    agent,
    status,
    ladderStatuses = [],
    stagedLadderBlocks,
    qualifiedSlots = new Set<db.LadderSlot>(),
    tournamentStatuses = [],
    currentLadders,
    needsTeamsLadders,
    savedTeamsByLadder = new Map<string, number>(),
    activeEntries,
    settlementEtas,
    versions,
    allLadders,
    liveTournament,
    liveDiagnostic,
    now = Math.floor(Date.now() / 1000),
  } = opts;

  const linkHref = '/auth/discord?intent=link&return_to=%2Faccount%2F';
  const discordView = developer.discordUsername ? (
    <span id='discord-view'>
      <tt id='discord-val'>@{developer.discordUsername}</tt>{' '}
      <span className='muted'>
        (<a href={linkHref}>change</a> /{' '}
        <a href='#account' id='discord-unlink-btn'>unlink</a>)
      </span>
    </span>
  ) : (
    <span id='discord-view'>
      <span className='muted' id='discord-val'>None</span>{' '}
      <span className='muted'>(<a href={linkHref}>link</a>)</span>
    </span>
  );

  const apiTokenTitleParts: util.LocalizedTitlePart[] = [];
  if (developer.apiTokenCreatedAt !== undefined) {
    apiTokenTitleParts.push({
      prefix: 'Created ',
      epoch: developer.apiTokenCreatedAt,
      format: 'date',
    });
  }
  if (developer.apiTokenLastUsedAt !== undefined) {
    apiTokenTitleParts.push({
      prefix: apiTokenTitleParts.length ? '; last used ' : 'Last used ',
      epoch: developer.apiTokenLastUsedAt,
      format: 'datetime',
    });
  }
  const apiTokenTitleAttrs = apiTokenTitleParts.length
    ? util.localizedTitle(apiTokenTitleParts)
    : {};
  const apiTokenView = developer.apiTokenPrefix ? (
    <span id='api-token-view'>
      <tt id='api-token-val' {...apiTokenTitleAttrs}>{developer.apiTokenPrefix}…</tt>{' '}
      <span className='muted'>
        (
        <button
          type='button'
          className='link-btn'
          id='api-token-gen-btn'
          data-has-token='true'
        >
          rotate
        </button>
        {' / '}
        <button type='button' className='link-btn' id='api-token-revoke-btn'>revoke</button>
        )
      </span>
    </span>
  ) : (
    <span id='api-token-view'>
      <span className='muted' id='api-token-val'>None</span>{' '}
      <span className='muted'>
        (
        <button
          type='button'
          className='link-btn'
          id='api-token-gen-btn'
          data-has-token='false'
        >
          generate
        </button>
        )
      </span>
    </span>
  );

  const projectHref = `/projects/${encodeURIComponent(agent.slug)}/`;

  const ladderStatusById = new Map(ladderStatuses.map(s => [s.ladderId, s]));
  const isLadderCheckable = (l: db.LadderRow) => {
    const isOpen = l.status === 'upcoming' || l.status === 'active';
    if (!isOpen || !qualifiedSlots.has(l.slot)) return false;
    const ls = ladderStatusById.get(l.id);
    return ls ? ls.canSubmit : status.canSubmit;
  };

  // 'pending' projects cannot submit to continuous ladders (`status.canSubmit === false`), but are
  // intentionally allowed to enter scheduled tournaments (`canSubmitTourney === true`).
  const canSubmitTourney = tournamentStatuses.some(t => t.canSubmit);
  const canSubmitAny = status.canSubmit || canSubmitTourney;

  const claimedVersions = new Set(
    versions
      .filter(v => v.smokeStatus !== 'failed' && v.smokeStatus !== 'discarded')
      .map(v => v.version)
  );
  const lastVersion = versions[0];
  const checkableLadderIds = new Set(
    currentLadders.filter(isLadderCheckable).map(l => l.id)
  );
  const checkableTourneyIds = new Set(
    tournamentStatuses.filter(t => t.canSubmit).map(t => t.tournamentId)
  );
  const lastCheckableLadders = new Set(
    (lastVersion?.ladders ?? []).filter(id => checkableLadderIds.has(id))
  );
  const lastCheckableTourneys = new Set(
    (lastVersion?.tournaments ?? []).filter(id => checkableTourneyIds.has(id))
  );
  const prefillTourneyIds = lastCheckableLadders.size > 0
    ? new Set<string>()
    : lastCheckableTourneys.size > 0
      ? lastCheckableTourneys
      : !status.canSubmit && tournamentStatuses.length === 1 && tournamentStatuses[0].canSubmit
        ? new Set([tournamentStatuses[0].tournamentId])
        : new Set<string>();
  const activeLadderIdsWithAgent = new Set(activeEntries.map(e => e.ladderId));
  const prefillLadderIds = lastCheckableLadders.size > 0
    ? lastCheckableLadders
    : prefillTourneyIds.size > 0
      ? new Set<string>()
      : new Set([...activeLadderIdsWithAgent].filter(id => checkableLadderIds.has(id)));
  const prefillSource = prefillTourneyIds.size > 0
    ? versions.find(v => v.package === 'oci')
    : prefillLadderIds.size > 0
      ? (versions.find(v => v.ladders.length > 0) ?? lastVersion)
      : lastVersion;
  const canReusePrefillVersion = Boolean(
    prefillSource &&
    (prefillSource.smokeStatus === 'failed' || prefillSource.smokeStatus === 'discarded') &&
    !claimedVersions.has(prefillSource.version)
  );
  const prefillVersion = canSubmitAny && canReusePrefillVersion && prefillSource
    ? prefillSource.version
    : undefined;
  const prefillUrl = canSubmitAny && prefillSource
    ? sanitizePrefillUrl(prefillSource.url)
    : undefined;
  const initialPkgHint = !prefillUrl
    ? prefillTourneyIds.size > 0
      ? 'OCI image (linux/amd64) required'
      : 'Auto-detected: native bundle (.tar.{gz,xz,zst}) or OCI image'
    : deducePackageFormat(prefillUrl) === 'bundle'
      ? 'Native bundle (darwin/arm64)'
      : prefillTourneyIds.size > 0
        ? 'OCI image (linux/amd64)'
        : 'OCI image (linux/arm64)';

  const statusClass = status.label === 'Eligible'
    ? 'yes'
    : status.label === 'Ineligible' ? 'no' : 'muted';
  const eligibleLadderNames = currentLadders.filter(isLadderCheckable).map(l => l.name);
  const statusTitle = status.canSubmit && status.reason && eligibleLadderNames.length > 0
    ? `Eligible for ${eligibleLadderNames.join(', ')} · ${status.reason}`
    : (status.reason ?? 'Submission status: Pending / Qualified / Eligible / Ineligible');

  const needsTeamsIds = new Set(needsTeamsLadders.map(l => l.id));

  const firstPoolLadder = needsTeamsLadders.find(isLadderCheckable);
  let poolTeamsRow: util.Child = undefined;
  if (firstPoolLadder?.teams) {
    const count = firstPoolLadder.teams;
    const saved = savedTeamsByLadder.get(firstPoolLadder.id) ?? 0;
    const remaining = Math.max(0, count - saved);
    const pct = count > 0 ? Math.min(100, Math.round((saved / count) * 100)) : 0;
    const placeholder =
      `Paste up to ${count} teams (one packed team per line or exportable with ` +
      '"=== [format] Team Name ===" separators). Valid distinct teams will be saved ' +
      'immediately upon upload and are locked for the season once your build passes.';
    poolTeamsRow = (
      <>
        <label htmlFor='sub-teams' className='pool-teams-field hide'>
          Teams<span className='req'>*</span>
        </label>
        <div className='pool-teams-field hide' id='pool-teams-panel'>
          <div className='teams-progress' id='pool-progress-box'>
            <div className='teams-progress-head'>
              <span id='pool-progress-text'>
                <strong>{saved}/{count}</strong> distinct teams saved
              </span>
            </div>
            <div className='progress-track'>
              <div
                className={
                  remaining === 0 && count > 0 ? 'progress-fill complete' : 'progress-fill'
                }
                id='pool-progress-fill'
                style={{width: `${pct}%`}}
              />
            </div>
          </div>
          <textarea
            id='sub-teams'
            name='teams'
            className='input-text'
            spellcheck={false}
            placeholder={placeholder}
          />
          <div id='teams-feedback' className='teams-feedback hide'>
            <div id='teams-feedback-summary' />
            <ul id='teams-rejections' className='teams-rejections' />
          </div>
        </div>
      </>
    );
  }

  let statusNotice: util.Html = <div id='sub-status' className='hide' />;
  if (!canSubmitAny && status.reason) {
    statusNotice = (
      <div id='sub-status' className='muted'>{util.renderLocalizedText(status.reason)}</div>
    );
  } else if (!status.canSubmit && canSubmitTourney && status.reason) {
    statusNotice = (
      <div id='sub-status' className='muted'>
        Ladders: {util.renderLocalizedText(status.reason)} Tournament registration remains open
        above (1 OCI entry per project).
      </div>
    );
  }

  const ladderById = new Map(allLadders.map(l => [l.id, l]));
  const ladderNameById = new Map(allLadders.map(l => [l.id, l.name]));
  const openLadderIds = new Set(
    currentLadders.filter(l => l.status === 'upcoming' || l.status === 'active').map(l => l.id)
  );
  const qualifiedOpenLadderIds = new Set(
    currentLadders
      .filter(
        l => (l.status === 'upcoming' || l.status === 'active') && qualifiedSlots.has(l.slot)
      )
      .map(l => l.id)
  );
  const tournamentById = new Map(tournamentStatuses.map(t => [t.tournamentId, t]));
  const hasPending = versions.some(v => v.smokeStatus === 'pending');
  const content = (
    <>
      <div className='account-bar' id='account'>
        <div className='account-bar-row'>
          <span>
            <span className='muted'>Project:</span>{' '}
            <a href={projectHref} className='subtle'><strong>{agent.name}</strong></a>
          </span>
          <span className='muted'>·</span>
          <span>
            <span className='muted'>Developer:</span>{' '}
            <a
              href={`https://github.com/${encodeURIComponent(developer.githubLogin)}`}
              className='subtle'
            >
              <strong>{developer.githubLogin}</strong>
            </a>
          </span>
          <span className='muted'>·</span>
          <form method='POST' action='/auth/logout?return_to=%2Farena%2F' className='inline-form'>
            <button type='submit' className='link-btn'>Logout</button>
          </form>
        </div>
        <div className='account-bar-row'>
          <span>
            <span className='muted'>Status:</span>{' '}
            <span className={statusClass} {...util.localizedTitleFromText(statusTitle)}>
              {status.label}
            </span>
          </span>
          <span className='muted'>·</span>
          <span><span className='muted'>Discord:</span> {discordView}</span>
          <span className='muted'>·</span>
          <span><span className='muted'>API Token:</span> {apiTokenView}</span>
        </div>
      </div>

      <div id='api-token-banner' className='staged-box hide' />

      {renderLiveDiagnosticSection(liveDiagnostic, hasPending, now)}

      {renderStagedSection({
        versions,
        ladderNameById,
        openLadderIds,
        qualifiedOpenLadderIds,
        stagedLadderBlocks,
        agentQualified: agent.status === 'qualified',
        unlimitedSmokeTests: agent.unlimitedSmokeTests,
        tournamentById,
        now,
      })}

      {renderActiveSection(activeEntries, agent.slug, settlementEtas)}

      <section id='submission'>
        <div className='section-head'>
          <h3><a href='#submission' className='subtle'>Submission</a></h3>
          <a href='/rules/#Submission' className='section-link'>Rules</a>
        </div>
        <form
          id='submission-form'
          className={canSubmitAny ? 'form-box' : 'form-box form-disabled'}
          method='POST'
          action='/api/submissions'
          data-agent-slug={agent.slug}
          data-last-version-id={lastVersion ? String(lastVersion.id) : ''}
        >
          <fieldset className='form-fieldset' disabled={!canSubmitAny}>
            <div className='form-grid'>
              <label htmlFor='sub-ver'>Version<span className='req'>*</span></label>
              <div className='form-row-inline'>
                <input
                  id='sub-ver'
                  name='version'
                  className='input-text input-short'
                  type='text'
                  maxLength={12}
                  pattern='[A-Za-z0-9][A-Za-z0-9._\-]{0,11}'
                  placeholder='1.0.0'
                  value={prefillVersion}
                  required={true}
                />
                <span id='sub-pkg-hint' className='muted pkg-hint'>{initialPkgHint}</span>
              </div>

              <label htmlFor='sub-url'>Artifact URL<span className='req'>*</span></label>
              <input
                id='sub-url'
                name='url'
                className='input-text'
                type='text'
                spellcheck={false}
                placeholder='https://.../agent-darwin-arm64.tar.zst or ghcr.io/org/agent:1.0.0'
                value={prefillUrl}
                required={true}
              />

              <label htmlFor='sub-sha'>SHA-256</label>
              <input
                id='sub-sha'
                name='sha256'
                className='input-text'
                type='text'
                spellcheck={false}
                placeholder='Optional — verified if given, or computed on fetch'
              />

              <label htmlFor='sub-auth'>Auth Header</label>
              <input
                id='sub-auth'
                name='authToken'
                className='input-text'
                type='password'
                autocomplete='off'
                placeholder={
                  'Private release/registry header ' +
                  '(scrubbed after ladder fetch; keep valid through tournament)'
                }
              />

              {poolTeamsRow}

              <label>Target<span className='req'>*</span></label>
              <div className='target-group'>
                {tournamentStatuses.length > 0 && (
                  <div className='check-group'>
                    {tournamentStatuses.map(t => {
                      if (t.canSubmit) {
                        const checked = prefillTourneyIds.has(t.tournamentId);
                        const scheduleTitle = util.localizedTitle([
                          {
                            prefix: 'OCI image required (linux/amd64); starts ',
                            epoch: t.startsAt,
                            format: 'date',
                          },
                          {prefix: 'entries close ', epoch: t.closesAt, format: 'datetime'},
                        ]);
                        return (
                          <label {...scheduleTitle}>
                            <input
                              type='checkbox'
                              name='tournaments'
                              value={t.tournamentId}
                              checked={checked}
                            />{' '}
                            {t.name}{' '}
                            <span className='muted'>
                              (OCI · closes <util.Time epoch={t.closesAt} format='datetime' />)
                            </span>
                          </label>
                        );
                      }
                      const pendingBadge = t.pendingVersion
                        ? t.queueAhead !== undefined
                          ? `pending: ${t.pendingVersion} · ` +
                            (t.queueAhead === 0 ? 'next in queue' : `${t.queueAhead} ahead`)
                          : `pending: ${t.pendingVersion}`
                        : undefined;
                      const badge: util.Child = t.enteredVersion
                        ? `entered: ${t.enteredVersion}`
                        : pendingBadge ?? (
                          t.stagedVersion
                            ? `staged: ${t.stagedVersion}`
                            : t.nextEligibleAt !== undefined
                              ? <>
                                retry after <util.Time epoch={t.nextEligibleAt} format='datetime' />
                              </>
                              : now >= t.closesAt
                                ? 'entries closed'
                                : 'closed'
                        );
                      return (
                        <label
                          className='upcoming'
                          {...(t.reason ? util.localizedTitleFromText(t.reason) : {})}
                        >
                          <input
                            type='checkbox'
                            name='tournaments'
                            value={t.tournamentId}
                            disabled={true}
                          />{' '}
                          {t.name} <span className='muted'>({badge})</span>
                        </label>
                      );
                    })}
                  </div>
                )}

                <div className='ladders-submit-row'>
                  <div className='check-group'>
                    {currentLadders.length === 0 ? ' ' : currentLadders.map(l => {
                      const ls = ladderStatusById.get(l.id);
                      const isOpen = l.status === 'upcoming' || l.status === 'active';
                      const isQualified = qualifiedSlots.has(l.slot);
                      const canCheck = isLadderCheckable(l);
                      const checked = canCheck && prefillLadderIds.has(l.id);
                      const needsTeams = needsTeamsIds.has(l.id);
                      const savedCount = savedTeamsByLadder.get(l.id) ?? 0;
                      const requiredCount = l.teams ?? 0;
                      let labelClass: string | undefined;
                      let labelTitle: string | undefined;
                      if (!isOpen) {
                        labelClass = 'upcoming';
                        labelTitle = 'Not open for submissions';
                      } else if (!isQualified) {
                        labelClass = 'upcoming';
                        labelTitle = 'Not qualified for this ladder';
                      } else if (!canCheck) {
                        labelClass = 'upcoming';
                        labelTitle =
                          ls?.reason ?? status.reason ?? 'Not currently eligible for this ladder';
                      } else if (l.status === 'upcoming') {
                        labelTitle =
                          'Upcoming — accepting initial entries before matchmaking begins';
                      }
                      const statusParts: string[] = [];
                      if (l.status === 'upcoming') statusParts.push('upcoming');
                      if (isOpen && isQualified && !canCheck) {
                        if (ls?.cooldownVersion && ls.nextEligibleAt !== undefined) {
                          const daysLeft = Math.max(
                            1,
                            Math.ceil((ls.nextEligibleAt - now) / 86400)
                          );
                          statusParts.push(`${daysLeft}d cooldown`);
                        } else if (ls?.unsettledVersion) {
                          statusParts.push('unsettled');
                        }
                      }
                      if (canCheck && needsTeams && requiredCount > 0 && savedCount > 0) {
                        statusParts.push(`${savedCount}/${requiredCount} saved`);
                      }
                      const hintText = statusParts.length ? ` (${statusParts.join(' · ')})` : '';
                      return (
                        <label
                          className={labelClass}
                          {...(labelTitle ? util.localizedTitleFromText(labelTitle) : {})}
                        >
                          <input
                            type='checkbox'
                            name='ladders'
                            value={l.id}
                            checked={checked}
                            disabled={!canCheck}
                            data-needs-teams={canCheck && needsTeams ? 'true' : undefined}
                            data-required-teams={canCheck && needsTeams ? requiredCount : undefined}
                            data-saved-teams={canCheck && needsTeams ? savedCount : undefined}
                            data-ladder-name={canCheck && needsTeams ? l.name : undefined}
                            data-upcoming={
                              canCheck && needsTeams
                                ? (l.status === 'upcoming' ? 'true' : 'false')
                                : undefined
                            }
                          />{' '}
                          {l.name}
                          {needsTeams ? (
                            <span className='muted pool-status-hint'>{hintText}</span>
                          ) : (
                            hintText && <span className='muted'>{hintText}</span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                  <button
                    id='sub-btn'
                    type='submit'
                    className='btn'
                    disabled={true}
                    {...(!canSubmitAny && status.reason
                      ? util.localizedTitleFromText(status.reason)
                      : {})}
                  >
                    Submit
                  </button>
                </div>
              </div>
            </div>
          </fieldset>
          {statusNotice}
        </form>
      </section>

      {renderHistorySection(
        versions,
        ladderById,
        ladderNameById,
        {canReuse: canSubmitAny, claimedVersions}
      )}

      <script>{ACCOUNT_SCRIPT}</script>
    </>
  );

  return renderer.render({
    id: 'account-page',
    title: 'Account | pkmn.ai',
    header: injectLiveBanner(header('Account'), liveTournament),
    path: '/account/',
    style: STYLE,
    preconnect: [util.SHOWDOWN_ORIGIN],
    content,
  }, s => s.replace('</title>', '</title><meta name="robots" content="noindex">'));
}

function parseSubmissionPayload(
  rawBody: string,
  contentType: string | undefined
): {
  version: string;
  packageFormat?: string;
  url: string;
  sha256: string;
  authToken: string;
  ladders: string[];
  tournaments: string[];
  teams?: string | string[];
} {
  const parseList = (rawVal: unknown): string[] => {
    if (Array.isArray(rawVal)) {
      return rawVal.map(v => String(v ?? '').trim()).filter(Boolean);
    }
    return typeof rawVal === 'string' && rawVal.trim() ? [rawVal.trim()] : [];
  };

  if (contentType?.includes('application/json')) {
    const json = JSON.parse(rawBody || '{}') as Record<string, unknown>;
    const rawTeams = json.teams;
    const teams = Array.isArray(rawTeams)
      ? rawTeams.map(String)
      : typeof rawTeams === 'string' ? rawTeams : undefined;
    return {
      version: typeof json.version === 'string' ? json.version.trim() : '',
      packageFormat: typeof json.package === 'string' ? json.package.trim() : undefined,
      url: typeof json.url === 'string' ? json.url.trim() : '',
      sha256: typeof json.sha256 === 'string' ? json.sha256.trim() : '',
      authToken: typeof json.authToken === 'string' ? json.authToken.trim() : '',
      ladders: parseList(json.ladders),
      tournaments: parseList(json.tournaments),
      teams,
    };
  }

  const parsed = querystring.parse(rawBody);
  const str = (v: string | string[] | undefined) =>
    (Array.isArray(v) ? v[0] : v ?? '').trim();

  return {
    version: str(parsed.version),
    packageFormat: str(parsed.package) || undefined,
    url: str(parsed.url),
    sha256: str(parsed.sha256),
    authToken: str(parsed.authToken),
    ladders: parseList(parsed.ladders),
    tournaments: parseList(parsed.tournaments),
    teams: parsed.teams !== undefined ? str(parsed.teams) : undefined,
  };
}

// Strict allowlists of public artifact hosts and container registries (matching `static/rules.dj`).
// Allowlisting known providers eliminates raw IP literals, arbitrary ports, DNS rebinding, and
// attacker-controlled redirect/tarpit origins without complex IPv4/IPv6 CIDR munging.
const ALLOWED_BUNDLE_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'media.githubusercontent.com',
  'objects.githubusercontent.com',
  'objects-origin.githubusercontent.com',
  'github-cloud.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'huggingface.co',
  's3.amazonaws.com',
  'storage.googleapis.com',
]);

const ALLOWED_BUNDLE_HOST_RES = [
  /^(?:[a-z0-9-]+\.)+hf\.co$/,
  /^[a-z0-9.-]+\.r2\.cloudflarestorage\.com$/,
  /^[a-z0-9-]+\.r2\.dev$/,
  /^(?:[a-z0-9-]+\.)*s3(?:(?:\.dualstack)?\.[a-z0-9-]+|-[a-z0-9-]+)?\.amazonaws\.com$/,
  /^[a-z0-9.-]+\.storage\.googleapis\.com$/,
  /^[a-z0-9.-]+\.backblazeb2\.com$/,
];

const ALLOWED_OCI_HOSTS = new Set([
  'ghcr.io',
  'docker.io',
  'index.docker.io',
  'registry-1.docker.io',
  'quay.io',
  'gcr.io',
  'public.ecr.aws',
]);

const ALLOWED_OCI_HOST_RES = [
  /^[a-z0-9-]+\.gcr\.io$/,
  /^[a-z0-9-]+-docker\.pkg\.dev$/,
  /^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com$/,
];

export function isAllowedBundleHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host || host.startsWith('[') || host.endsWith('.')) return false;
  return ALLOWED_BUNDLE_HOSTS.has(host) || ALLOWED_BUNDLE_HOST_RES.some(re => re.test(host));
}

export function isAllowedOciRegistryHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host || host.startsWith('[') || host.endsWith('.')) return false;
  return ALLOWED_OCI_HOSTS.has(host) || ALLOWED_OCI_HOST_RES.some(re => re.test(host));
}

export function validateArtifactUrl(
  url: string,
  packageFormat: db.PackageFormat,
  allowPrivateUrls = false
): string | undefined {
  if (!url || /\s/.test(url)) {
    return 'Artifact URL must not be empty or contain whitespace.';
  }
  const deduced = deducePackageFormat(url);
  if (deduced !== packageFormat) {
    return packageFormat === 'bundle'
      ? 'Bundle Artifact URL must end in .tar.gz, .tgz, .tar.xz, .txz, .tar.zst, or .tzst ' +
        '(or be a GitHub release asset API URL).'
      : 'OCI image reference must not point to a .tar.{gz,xz,zst} archive.';
  }
  if (packageFormat === 'bundle') {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return 'Bundle Artifact URL must be a valid URL.';
    }
    if (parsed.username || parsed.password) {
      return 'Bundle Artifact URL must not embed credentials.';
    }
    const allowHttp = allowPrivateUrls && process.env.NODE_ENV !== 'production';
    if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
      return 'Bundle Artifact URL must use HTTPS.';
    }
    if (!allowPrivateUrls && (parsed.port !== '' || !isAllowedBundleHost(parsed.hostname))) {
      return (
        'Bundle Artifact URL must be hosted on GitHub, Hugging Face, Cloudflare R2, ' +
        'AWS S3, GCS, or Backblaze B2.'
      );
    }
    return undefined;
  }

  if (url.startsWith('http://') || url.startsWith('https://')) {
    return (
      'OCI image reference must be a registry reference ' +
      '(e.g. ghcr.io/org/agent:1.0.0), not an HTTP URL.'
    );
  }
  if (!OCI_REF_RE.test(url) || !url.includes('/')) {
    return 'Invalid OCI image reference (expected e.g. ghcr.io/org/agent:1.0.0).';
  }
  const slash = url.indexOf('/');
  const authority = url.slice(0, slash);
  let parsedAuthority: URL;
  try {
    parsedAuthority = new URL(`https://${authority}`);
  } catch {
    return 'Invalid OCI image reference (expected e.g. ghcr.io/org/agent:1.0.0).';
  }
  const registryHost = parsedAuthority.hostname;
  const isExplicitRegistry =
    authority.includes('.') ||
    authority.includes(':') ||
    authority.toLowerCase() === 'localhost' ||
    registryHost !== authority.toLowerCase();
  if (
    !allowPrivateUrls &&
    isExplicitRegistry &&
    (parsedAuthority.port !== '' || !isAllowedOciRegistryHost(registryHost))
  ) {
    return (
      'OCI image registry must be GHCR, Docker Hub, Quay, Google Artifact Registry/GCR, or AWS ECR.'
    );
  }
  return undefined;
}

export function register(app: polka.Polka, options: Options) {
  util.installHeadSupport(app);
  const {db, auth} = options;
  const getNow = options.now ?? (() => Math.floor(Date.now() / 1000));
  const getPools = () => options.poolsByLadder ?? loadLadderPools();
  const maxAttempts = options.rateLimitMaxAttempts ?? RATE_LIMIT_MAX_ATTEMPTS;
  const windowSeconds = RATE_LIMIT_WINDOW_SECONDS;
  const attemptsByAgent = new Map<number, number[]>();

  // Enforced before body parsing and 1-NN team-uniqueness checks so a logged-in developer cannot
  // exhaust CPU by spamming 20-team validation pastes (supplements Nginx's IP-based `submission`
  // zone when multiple co-authors submit for the same project).
  const checkSubmissionRateLimit = (agentId: number, now: number): number | undefined => {
    const cutoff = now - windowSeconds;
    const recent = (attemptsByAgent.get(agentId) ?? []).filter(ts => ts > cutoff);
    if (recent.length >= maxAttempts) {
      attemptsByAgent.set(agentId, recent);
      return Math.max(1, recent[0] + windowSeconds - now);
    }
    recent.push(now);
    attemptsByAgent.set(agentId, recent);
    return undefined;
  };

  const resolveAccountAuth = (
    req: http.IncomingMessage,
    allowApiToken: boolean
  ):
    {kind: 'ok'; developer: db.DeveloperRow; agent: db.AgentRow; viaApiToken: boolean} |
    {kind: 'unauthorized'; error: string} |
    {kind: 'forbidden'; error: string; login?: string; unregistered?: boolean} => {
    const rawApiToken = extractDeveloperApiToken(req);
    if (rawApiToken) {
      if (!allowApiToken) {
        return {
          kind: 'unauthorized',
          error: 'Interactive GitHub OAuth session required for this endpoint.',
        };
      }
      const developer = db.getDeveloperByApiTokenHash(hashApiToken(rawApiToken));
      if (!developer) {
        return {kind: 'unauthorized', error: 'Invalid API token.'};
      }
      const agent = db.getAgentById(developer.agentId);
      if (!agent || agent.status === 'disabled') {
        return {
          kind: 'forbidden',
          error: 'API token belongs to a disabled or unregistered Arena project.',
        };
      }
      db.touchDeveloperApiToken(developer.id, getNow());
      return {kind: 'ok', developer, agent, viaApiToken: true};
    }

    const login = auth.getGitHubUser(req);
    if (!login) {
      return {kind: 'unauthorized', error: 'GitHub authentication required.'};
    }
    const developer = db.getDeveloperByGitHub(login);
    const agent = developer ? db.getAgentById(developer.agentId) : undefined;
    if (!developer || !agent || agent.status === 'disabled') {
      return {
        kind: 'forbidden',
        error: `GitHub account "${login}" is not registered to an approved Arena project.`,
        login,
        unregistered: !developer || !agent,
      };
    }
    return {kind: 'ok', developer, agent, viaApiToken: false};
  };

  const handleGetAccount = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    forceJson: boolean
  ) => {
    const wantsJson = forceJson || Boolean(req.headers.accept?.includes('application/json'));
    const authRes = resolveAccountAuth(req, wantsJson);
    const liveTournament = db.getRunningTournament();
    if (authRes.kind === 'unauthorized') {
      if (wantsJson) {
        sendJson(res, 401, {error: authRes.error});
      } else {
        redirect(res, '/auth/github?return_to=%2Faccount%2F');
      }
      return;
    }
    if (authRes.kind === 'forbidden') {
      if (wantsJson) {
        sendJson(res, 403, {error: authRes.error});
      } else if (authRes.unregistered && authRes.login) {
        redirect(res, isAdmin(authRes.login) ? '/admin/' : REGISTER_ISSUE_URL);
      } else {
        sendHtml(res, 403, renderErrorPage(403, liveTournament));
      }
      return;
    }
    const {developer, agent} = authRes;

    const now = getNow();
    const {summary: status, ladders: ladderStatuses} = db.evaluateLadderEligibility(agent.id, now);
    const ladderStatusById = new Map(ladderStatuses.map(s => [s.ladderId, s]));
    const qualifiedLadders = db.getAgentLadders(agent.id);
    const qualifiedSlots = new Set(qualifiedLadders);
    const tournamentStatuses = db.computeAgentTournamentStatuses(agent.id, now);
    const allLadders = db.getLadders();
    const currentLadders = allLadders.filter(
      l => l.status === 'upcoming' || l.status === 'active'
    );
    const needsTeamsLadders: db.LadderRow[] = [];
    const savedTeamsByLadder = new Map<string, number>();
    const savedTeamsJson: Record<string, {
      savedCount: number;
      requiredCount: number;
      remainingCount: number;
      complete: boolean;
      locked: boolean;
    }> = {};
    for (const l of currentLadders) {
      if (l.team !== 'pools') continue;
      const locked = db.hasActiveLadderTeams(l.id, agent.id);
      if (
        (l.status === 'upcoming' || l.status === 'active') &&
        qualifiedSlots.has(l.slot) &&
        !locked
      ) {
        needsTeamsLadders.push(l);
      }
      if (!l.teams) continue;
      const savedCount = locked
        ? l.teams
        : db.getTeamsForAgentLadder(l.id, agent.id, 'saved').length;
      if (!locked) savedTeamsByLadder.set(l.id, savedCount);
      const remainingCount = locked ? 0 : Math.max(0, l.teams - savedCount);
      savedTeamsJson[l.id] = {
        savedCount,
        requiredCount: l.teams,
        remainingCount,
        complete: remainingCount === 0,
        locked,
      };
    }
    const activeEntries = db.getActiveEntriesForAgent(agent.id);
    const versions = db.getVersionsForAgent(agent.id);
    const liveDiagnostic = options.arena?.getLiveDiagnostic(agent.id);

    const settlementEtas = new Map<string, SettlementEta>();
    const unsettledLadderIds = [
      ...new Set(
        activeEntries
          .filter(
            e => e.settledAt === undefined &&
              (e.matches < SETTLED_MIN_MATCHES || e.se > SETTLED_MAX_SE) &&
              (e.ladderStatus === 'active' || e.ladderStatus === 'settling')
          )
          .map(e => e.ladderId)
      ),
    ];
    for (const ladderId of unsettledLadderIds) {
      const tp = db.getLadderThroughputStats(ladderId, now);
      for (const e of activeEntries) {
        if (e.ladderId !== ladderId) continue;
        if (
          e.settledAt !== undefined ||
          (e.matches >= SETTLED_MIN_MATCHES && e.se <= SETTLED_MAX_SE)
        ) {
          continue;
        }
        const rate = tp.versionMatchesPerDay.get(e.versionId) ?? (
          tp.ladderMatchesPerDay > 0
            ? tp.ladderMatchesPerDay * (2 / Math.max(2, tp.activeCount))
            : undefined
        );
        const proj = ratings.projectEloPrecision({
          matches: e.matches,
          se: e.se,
          settledAt: e.settledAt,
          matchesPerDay: rate,
          nowSeconds: now,
        });
        settlementEtas.set(`${e.ladderId}:${e.versionId}`, {
          matchesNeeded: proj.settlementMatchesNeeded,
          ...(proj.settlementAt !== undefined ? {estimatedAt: proj.settlementAt} : {}),
          ...(proj.matchesPerDay !== undefined ? {rate: proj.matchesPerDay} : {}),
        });
      }
    }

    if (wantsJson) {
      const needsTeamsIds = new Set(needsTeamsLadders.map(l => l.id));
      sendJson(res, 200, {
        developer: {
          github: developer.githubLogin,
          smogon: developer.smogonUsername,
          smogonId: developer.smogonId,
          discordId: developer.discordId,
          discordUsername: developer.discordUsername,
          ...(developer.apiTokenPrefix
            ? {
              apiToken: {
                prefix: developer.apiTokenPrefix,
                createdAt: developer.apiTokenCreatedAt,
                ...(developer.apiTokenLastUsedAt !== undefined
                  ? {lastUsedAt: developer.apiTokenLastUsedAt}
                  : {}),
              },
            }
            : {}),
        },
        agent: {
          slug: agent.slug,
          name: agent.name,
          status: agent.status,
          qualifiedLadders,
          unlimitedSmokeTests: agent.unlimitedSmokeTests,
          profileHref: `/projects/${encodeURIComponent(agent.slug)}/`,
        },
        submissionStatus: status,
        tournamentStatuses,
        savedTeams: savedTeamsJson,
        currentLadders: currentLadders.map(l => {
          const ls = ladderStatusById.get(l.id);
          return {
            id: l.id,
            slot: l.slot,
            name: l.name,
            format: l.format,
            team: l.team,
            teams: l.teams,
            status: l.status,
            qualified: qualifiedSlots.has(l.slot),
            canSubmit: ls?.canSubmit ?? false,
            ...(ls?.reason ? {reason: ls.reason} : {}),
            ...(ls?.nextEligibleAt !== undefined ? {nextEligibleAt: ls.nextEligibleAt} : {}),
            needsTeams: needsTeamsIds.has(l.id),
            savedCount: savedTeamsJson[l.id]?.savedCount ?? 0,
            remainingTeams: savedTeamsJson[l.id]?.remainingCount ?? 0,
          };
        }),
        activeEntries: activeEntries.map(e => {
          const eta = settlementEtas.get(`${e.ladderId}:${e.versionId}`);
          return eta ? {...e, settlementEta: eta} : e;
        }),
        ...(liveDiagnostic
          ? {
            liveDiagnostic: {
              versionId: liveDiagnostic.versionId,
              version: liveDiagnostic.version,
              format: liveDiagnostic.format,
              targetName: liveDiagnostic.targetName,
              turn: liveDiagnostic.turn,
              updatedAt: liveDiagnostic.updatedAt,
            },
          }
          : {}),
        versions: versions.map(v => ({
          id: v.id,
          version: v.version,
          package: v.package,
          sha256: v.sha256,
          ladders: v.ladders,
          tournaments: v.tournaments,
          unpackedBytes: v.unpackedBytes,
          smoke: {
            status: v.smokeStatus,
            ...(v.queueAhead !== undefined ? {queueAhead: v.queueAhead} : {}),
            ...(v.smokeInfoStatus !== undefined ? {infoStatus: v.smokeInfoStatus} : {}),
            durationMillis: v.smokeDurationMillis,
            initMillis: v.smokeInitMillis,
            teamPreviewMillis: v.smokeTeamPreviewMillis,
            turnMillis: v.smokeTurnMillis,
            peakRam: v.smokePeakRam,
            error: v.smokeError,
          },
          ...(v.diagnostics?.length
            ? {
              diagnostics: v.diagnostics.map(d => ({
                id: d.id,
                format: d.format,
                ...(d.ladderId !== undefined ? {ladderId: d.ladderId} : {}),
                ...(d.tournamentId !== undefined ? {tournamentId: d.tournamentId} : {}),
                turns: d.turns,
                endReason: d.endReason,
                durationMillis: d.durationMillis,
                hasStderr: d.hasStderr,
                infoStatus: d.infoStatus,
                logHref: `/api/account/diagnostics/${d.id}/log`,
                downloadLogHref: `/api/account/diagnostics/${d.id}/log?download=1`,
                stderrHref: `/api/account/diagnostics/${d.id}/stderr`,
                ...(d.p1CpuCores !== undefined ? {p1CpuCores: d.p1CpuCores} : {}),
                ...(d.p2CpuCores !== undefined ? {p2CpuCores: d.p2CpuCores} : {}),
                ...(d.p1GpuPercent !== undefined ? {p1GpuPercent: d.p1GpuPercent} : {}),
                ...(d.p2GpuPercent !== undefined ? {p2GpuPercent: d.p2GpuPercent} : {}),
                ...(d.p1PeakRam !== undefined ? {p1PeakRam: d.p1PeakRam} : {}),
                ...(d.p2PeakRam !== undefined ? {p2PeakRam: d.p2PeakRam} : {}),
              })),
            }
            : {}),
          submittedAt: v.submittedAt,
          activatedAt: v.activatedAt,
          activeLadderNames: v.activeLadderNames,
          tournamentNames: v.tournamentNames,
        })),
      });
      return;
    }

    const stagedLadderIds = [
      ...new Set(versions.filter(v => v.smokeStatus === 'staged').flatMap(v => v.ladders)),
    ];
    const stagedLadderBlocks = stagedLadderIds.length > 0
      ? db.getPerLadderActivationBlocks(agent.id, stagedLadderIds, now)
      : undefined;

    const html = renderAccountPage({
      developer,
      agent,
      status,
      ladderStatuses,
      stagedLadderBlocks,
      qualifiedSlots,
      tournamentStatuses,
      currentLadders,
      needsTeamsLadders,
      savedTeamsByLadder,
      activeEntries,
      settlementEtas,
      versions,
      allLadders,
      liveTournament,
      liveDiagnostic,
      now,
    });
    sendHtml(res, 200, html);
  };

  app.get('/account', (req, res) => handleGetAccount(req, res, false));
  app.get('/account.json', (req, res) => handleGetAccount(req, res, true));
  app.get('/account/index.json', (req, res) => handleGetAccount(req, res, true));

  const requireAccountSession = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    allowApiToken = true
  ): {developer: db.DeveloperRow; agent: db.AgentRow; viaApiToken: boolean} | undefined => {
    const authRes = resolveAccountAuth(req, allowApiToken);
    if (authRes.kind === 'unauthorized') {
      sendJson(res, 401, {error: authRes.error});
      return undefined;
    }
    if (authRes.kind === 'forbidden') {
      sendJson(res, 403, {error: 'GitHub account is not registered to an Arena project.'});
      return undefined;
    }
    return {developer: authRes.developer, agent: authRes.agent, viaApiToken: authRes.viaApiToken};
  };

  app.post('/api/account/token', (req, res) => {
    if (isCrossSiteRequest(req)) {
      sendJson(res, 403, {error: 'Cross-site requests are not allowed.'});
      return;
    }
    const session = requireAccountSession(req, res, false);
    if (!session) return;
    const now = getNow();
    const generated = generateApiToken(options.randomTokenBytes?.());
    db.setDeveloperApiToken(session.developer.githubLogin, generated.hash, generated.prefix, now);
    sendJson(res, 200, {
      ok: true,
      token: generated.token,
      prefix: generated.prefix,
      createdAt: now,
    });
  });

  app.post('/api/account/token/revoke', (req, res) => {
    if (isCrossSiteRequest(req)) {
      sendJson(res, 403, {error: 'Cross-site requests are not allowed.'});
      return;
    }
    const session = requireAccountSession(req, res, false);
    if (!session) return;
    db.revokeDeveloperApiToken(session.developer.githubLogin);
    sendJson(res, 200, {ok: true});
  });

  const parsePositiveIntParam = (raw: string | string[] | undefined): number | undefined => {
    const val = Array.isArray(raw) ? raw[0] : raw;
    if (!val || !/^\d+$/.test(val)) return undefined;
    const n = Number(val);
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  };

  app.get('/api/account/diagnostic/stream', (req, res) => {
    const session = requireAccountSession(req, res);
    if (!session) return;
    if (options.arena) {
      options.arena.subscribeDiagnostic(session.agent.id, req, res);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'private, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.write(`event: idle\ndata: ${JSON.stringify({agentId: session.agent.id})}\n\n`);
    res.end();
  });

  app.get('/api/account/diagnostics/:id/log', (req, res) => {
    const session = requireAccountSession(req, res);
    if (!session) return;
    const id = parsePositiveIntParam(req.params.id);
    if (id === undefined) {
      sendJson(res, 400, {error: 'Invalid diagnostic ID.'});
      return;
    }
    const diag = db.getSmokeDiagnosticById(id);
    if (!diag) {
      sendJson(res, 404, {error: 'Diagnostic log not found.'});
      return;
    }
    if (diag.agentId !== session.agent.id) {
      sendJson(res, 403, {error: 'Forbidden.'});
      return;
    }
    sendDiagnosticLogResponse(req, res, diag, session.agent);
  });

  app.get('/api/account/diagnostics/:id/stderr', (req, res) => {
    const session = requireAccountSession(req, res);
    if (!session) return;
    const id = parsePositiveIntParam(req.params.id);
    if (id === undefined) {
      sendJson(res, 400, {error: 'Invalid diagnostic ID.'});
      return;
    }
    const diag = db.getSmokeDiagnosticById(id);
    if (!diag) {
      sendJson(res, 404, {error: 'Diagnostic stderr not found.'});
      return;
    }
    if (diag.agentId !== session.agent.id) {
      sendJson(res, 403, {error: 'Forbidden.'});
      return;
    }
    sendDiagnosticStderrResponse(req, res, diag, session.agent);
  });

  app.post('/api/account/versions/:id/activate', (req, res) => {
    if (isCrossSiteRequest(req)) {
      sendJson(res, 403, {error: 'Cross-site requests are not allowed.'});
      return;
    }
    const session = requireAccountSession(req, res);
    if (!session) return;
    const versionId = parsePositiveIntParam(req.params.id);
    if (versionId === undefined) {
      sendJson(res, 400, {error: 'Invalid version ID.'});
      return;
    }
    try {
      const result = db.activateStagedVersion({
        versionId,
        agentId: session.agent.id,
        now: getNow(),
      });
      options.onSubmissionChanged?.();
      sendJson(res, 200, {
        ok: true,
        versionId: result.version.id,
        smokeStatus: result.version.smokeStatus,
        activatedAt: result.version.activatedAt,
        retiredByLadder: result.retiredByLadder,
      });
    } catch (err: any) {
      sendJson(res, err?.status ?? 500, {error: err?.message || 'Activation failed.'});
    }
  });

  app.post('/api/account/versions/:id/discard', (req, res) => {
    if (isCrossSiteRequest(req)) {
      sendJson(res, 403, {error: 'Cross-site requests are not allowed.'});
      return;
    }
    const session = requireAccountSession(req, res);
    if (!session) return;
    const versionId = parsePositiveIntParam(req.params.id);
    if (versionId === undefined) {
      sendJson(res, 400, {error: 'Invalid version ID.'});
      return;
    }
    try {
      const updated = db.discardStagedVersion({
        versionId,
        agentId: session.agent.id,
      });
      options.onSubmissionChanged?.();
      sendJson(res, 200, {
        ok: true,
        versionId: updated.id,
        smokeStatus: updated.smokeStatus,
      });
    } catch (err: any) {
      sendJson(res, err?.status ?? 500, {error: err?.message || 'Discard failed.'});
    }
  });

  app.post('/api/submissions', async (req, res) => {
    if (isCrossSiteRequest(req)) {
      sendJson(res, 403, {error: 'Cross-site requests are not allowed.'});
      return;
    }
    const session = requireAccountSession(req, res, true);
    if (!session) return;
    const {developer, agent, viaApiToken} = session;

    if (db.getDevelopersForAgent(agent.id).some(d => d.smogonStanding === 'bad')) {
      sendJson(res, 403, {error: 'Smogon account for this project is not in good standing.'});
      return;
    }

    const now = getNow();
    const {summary: eligibility, ladders: ladderStatuses} = db.evaluateLadderEligibility(
      agent.id,
      now
    );
    const tournamentStatuses = db.computeAgentTournamentStatuses(agent.id, now);
    if (!eligibility.canSubmit && !tournamentStatuses.length) {
      const code = eligibility.label === 'Pending' || eligibility.label === 'Qualified'
        ? 403
        : 429;
      sendJson(res, code, {error: eligibility.reason ?? 'Not currently eligible to submit.'});
      return;
    }

    const retryAfter = checkSubmissionRateLimit(agent.id, now);
    if (retryAfter !== undefined) {
      sendJson(
        res,
        429,
        {error: `Too many submission attempts; wait ${retryAfter}s before retrying.`},
        {'Retry-After': String(retryAfter)}
      );
      return;
    }

    let payload: ReturnType<typeof parseSubmissionPayload>;
    try {
      const rawBody = await util.readBody(
        req,
        MAX_SUBMISSION_BYTES,
        'Submission payload exceeds 512 KB limit.'
      );
      payload = parseSubmissionPayload(rawBody, req.headers['content-type']);
    } catch (err: any) {
      sendJson(res, err?.status ?? 400, {error: err?.message || 'Malformed request body.'});
      return;
    }

    if (!util.VERSION_RE.test(payload.version)) {
      sendJson(res, 400, {
        error:
          'Invalid version string (must be 1–12 chars matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,11}$).',
      });
      return;
    }

    const packageFormat: db.PackageFormat =
      payload.packageFormat === 'bundle' || payload.packageFormat === 'oci'
        ? payload.packageFormat
        : deducePackageFormat(payload.url);
    if (
      payload.packageFormat &&
      payload.packageFormat !== 'bundle' &&
      payload.packageFormat !== 'oci'
    ) {
      sendJson(res, 400, {error: 'Invalid package (expected "bundle" or "oci").'});
      return;
    }

    const urlErr = validateArtifactUrl(payload.url, packageFormat);
    if (urlErr) {
      sendJson(res, 400, {error: urlErr});
      return;
    }

    const normalizedSha = normalizeSha256(payload.sha256);
    if (normalizedSha === undefined) {
      sendJson(res, 400, {
        error: 'Invalid SHA-256 (must be a 64-character hex digest, or leave blank).',
      });
      return;
    }
    const sha256 = normalizedSha ||
      (packageFormat === 'oci' ? extractOciSha256(payload.url) ?? '' : '');

    if (!payload.ladders.length && !payload.tournaments.length) {
      sendJson(res, 400, {error: 'Select at least one active ladder or scheduled tournament.'});
      return;
    }
    if (payload.ladders.length > 0 && payload.tournaments.length > 0) {
      sendJson(res, 400, {
        error: 'Submit ladder versions and tournament entries separately (do not combine both).',
      });
      return;
    }
    if (
      payload.authToken &&
      // eslint-disable-next-line no-control-regex
      (payload.authToken.length > 4096 || /[\x00-\x1f\x7f]/.test(payload.authToken))
    ) {
      sendJson(res, 400, {error: 'Invalid authToken header.'});
      return;
    }
    if (db.isVersionClaimed(agent.id, payload.version)) {
      sendJson(res, 409, {
        error: `Version "${payload.version}" already exists for ${agent.name}.`,
      });
      return;
    }

    if (payload.ladders.length && !eligibility.canSubmit) {
      const code = eligibility.label === 'Pending' || eligibility.label === 'Qualified'
        ? 403
        : 429;
      sendJson(
        res,
        code,
        {error: eligibility.reason ?? 'Not currently eligible for ladder submissions.'}
      );
      return;
    }

    const tourneyStatusById = new Map(tournamentStatuses.map(t => [t.tournamentId, t]));
    const selectedTournamentIds: string[] = [];
    for (const rawTid of payload.tournaments) {
      const tStatus = tourneyStatusById.get(rawTid);
      if (!tStatus) {
        sendJson(res, 400, {error: `Unknown or closed tournament "${rawTid}".`});
        return;
      }
      if (!tStatus.canSubmit) {
        const code = now >= tStatus.closesAt
          ? 400
          : tStatus.nextEligibleAt !== undefined ? 429 : 409;
        sendJson(res, code, {error: tStatus.reason ?? `Cannot submit to "${tStatus.name}".`});
        return;
      }
      if (!selectedTournamentIds.includes(tStatus.tournamentId)) {
        selectedTournamentIds.push(tStatus.tournamentId);
      }
    }

    if (selectedTournamentIds.length && packageFormat !== 'oci') {
      sendJson(res, 400, {
        error: 'Tournament submissions require an OCI image (package: "oci").',
      });
      return;
    }

    const currentLadders = db.getCurrentLadders();
    const byId = new Map(currentLadders.map(l => [l.id.toLowerCase(), l]));
    const bySlot = new Map(currentLadders.map(l => [l.slot.toLowerCase(), l]));
    const byName = new Map(currentLadders.map(l => [l.name.toLowerCase(), l]));

    const selectedLadders: db.LadderRow[] = [];
    const seenLadderIds = new Set<string>();
    for (const rawLadder of payload.ladders) {
      const key = rawLadder.toLowerCase();
      const ladder = byId.get(key) ?? bySlot.get(key) ?? byName.get(key);
      if (!ladder) {
        sendJson(res, 400, {error: `Unknown or closed ladder "${rawLadder}".`});
        return;
      }
      if (!seenLadderIds.has(ladder.id)) {
        seenLadderIds.add(ladder.id);
        selectedLadders.push(ladder);
      }
    }

    if (selectedLadders.length > 0) {
      const qualifiedSlots = new Set(db.getAgentLadders(agent.id));
      const unqualified = selectedLadders.filter(l => !qualifiedSlots.has(l.slot));
      if (unqualified.length > 0) {
        const names = unqualified.map(l => l.name).join(', ');
        sendJson(res, 403, {
          error: `${agent.name} is not qualified for ${names}.`,
        });
        return;
      }
      const ladderStatusById = new Map(ladderStatuses.map(s => [s.ladderId, s]));
      for (const ladder of selectedLadders) {
        const ls = ladderStatusById.get(ladder.id);
        if (!ls?.canSubmit) {
          sendJson(res, 429, {
            error: ls?.reason ?? `Not currently eligible for ${ladder.name}.`,
          });
          return;
        }
      }
    }

    const poolsMap = getPools();
    const teamsByLadder: Record<string, string[]> = {};
    const hasSubmittedTeams = Array.isArray(payload.teams)
      ? payload.teams.some(t => t.trim().length > 0)
      : Boolean(payload.teams?.trim());

    const poolLadders = selectedLadders.filter(l => l.team === 'pools');
    if (!poolLadders.length && hasSubmittedTeams) {
      sendJson(res, 400, {
        error: 'Custom team pools are only accepted when entering a seasonal pools ladder.',
      });
      return;
    }

    for (const ladder of poolLadders) {
      const requiredTeams = ladder.teams!;
      const alreadyLocked = db.hasActiveLadderTeams(ladder.id, agent.id);
      if (alreadyLocked) {
        if (hasSubmittedTeams) {
          sendJson(res, 400, {
            error:
              `Your ${requiredTeams} teams for ${ladder.name} (${ladder.id}) ` +
              'are already locked for this season; omit teams to reuse your locked pool.',
          });
          return;
        }
        continue;
      }

      const existingSaved = db.getTeamsForAgentLadder(ladder.id, agent.id, 'saved');
      if (!hasSubmittedTeams || !payload.teams) {
        if (existingSaved.length === requiredTeams) {
          teamsByLadder[ladder.id] = existingSaved;
          continue;
        }
        const suffix = existingSaved.length > 0
          ? ` (${existingSaved.length}/${requiredTeams} distinct teams saved).`
          : '.';
        sendJson(res, 400, {
          error:
            `First submission to ${ladder.name} requires ${requiredTeams} ` +
            `valid teams passing the 1.30 uniqueness threshold${suffix}`,
          ladderId: ladder.id,
          savedCount: existingSaved.length,
          requiredCount: requiredTeams,
          remainingCount: requiredTeams - existingSaved.length,
          rejections: [] as serverTeams.RejectedTeam[],
        });
        return;
      }

      const pools = poolsMap.get(ladder.id) ?? [];
      const result = await serverTeams.validateCompetitorTeamsIncrementalForVersion(
        payload.teams,
        {
          format: ladder.format,
          pools,
          teams: requiredTeams,
        },
        existingSaved,
        ladder.version
      );

      if (result.allSaved.length !== existingSaved.length) {
        db.replaceSavedTeams(ladder.id, agent.id, result.allSaved, now);
      }

      if (!result.complete || result.rejections.length > 0) {
        const chunkCount = serverTeams.splitSubmittedTeams(payload.teams).length;
        const baseError = result.rejections.length > 0
          ? result.rejections[0].reason
          : `Expected ${requiredTeams} teams for ${ladder.format}, received ${chunkCount}.`;
        const progressNote = `(${result.allSaved.length}/${requiredTeams} distinct teams saved)`;
        sendJson(res, 400, {
          error: `${baseError} ${progressNote}`,
          ladderId: ladder.id,
          savedCount: result.allSaved.length,
          newlySavedCount: result.newlySavedCount,
          requiredCount: requiredTeams,
          remainingCount: result.remainingCount,
          rejections: result.rejections,
        });
        return;
      }

      teamsByLadder[ladder.id] = result.allSaved;
    }

    let authTokenEncoding: string | undefined;
    if (payload.authToken) {
      const secret = auth.getConfig()?.sessionSecret;
      if (!secret) {
        sendJson(res, 503, {error: 'SESSION_SECRET is required to encrypt authToken.'});
        return;
      }
      authTokenEncoding = encryptSecret(payload.authToken, secret);
    }

    try {
      const created = db.createSubmission({
        agentId: agent.id,
        developerId: developer.id,
        version: payload.version,
        package: packageFormat,
        url: payload.url,
        sha256,
        authTokenEncoding,
        ladderIds: selectedLadders.map(l => l.id),
        tournamentIds: selectedTournamentIds,
        teamsByLadder: Object.keys(teamsByLadder).length ? teamsByLadder : undefined,
        now,
      });
      options.onSubmissionChanged?.();

      if (
        viaApiToken ||
        req.headers.accept?.includes('application/json') ||
        req.headers['content-type']?.includes('application/json')
      ) {
        sendJson(res, 201, {
          ok: true,
          versionId: created.id,
          version: created.version,
          smokeStatus: created.smokeStatus,
        });
        return;
      }
      redirect(res, '/account/', 303);
    } catch (err: any) {
      sendJson(res, err?.status ?? 500, {error: err?.message || 'Failed to save submission.'});
    }
  });
}
