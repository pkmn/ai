import * as http from 'http';

import polka from 'polka';

import {
  RETIRE_OVERRIDE_LOS_WARNING,
  isEntryRanked,
  loadLadderPools,
  vgcBotFormatForPoolDir,
} from '../db';
import type * as db from '../db';
import {renderErrorPage} from '../static/build';
import * as util from '../static/util';

import {
  API_TOKEN_PREFIX,
  MAX_SUBMISSION_BYTES,
  RATE_LIMIT_MAX_ATTEMPTS,
  RATE_LIMIT_WINDOW_SECONDS,
  decryptSecret,
  deducePackageFormat,
  encryptSecret,
  extractDeveloperApiToken,
  extractOciSha256,
  generateApiToken,
  hashApiToken,
  isAllowedBundleHost,
  isAllowedOciRegistryHost,
  isGitHubReleaseAssetApiUrl,
  normalizeSha256,
  parseSubmissionPayload,
  resolveCanonicalVersion,
  sanitizePrefillUrl,
  sendDiagnosticLogResponse,
  sendDiagnosticStderrResponse,
  validateArtifactUrl,
} from './account/submission';
import {
  RankingEta,
  diagnosticTargetLabel,
  formatSmokeStatsText,
  renderAccountPage,
  renderDiagnosticLinks,
} from './account/views';
import * as arena from './arena';
import {Auth, REGISTER_ISSUE_URL, isAdmin, rejectCrossSiteJson} from './auth';
import * as httpUtil from './http';
import * as ratings from './ratings';
import * as sse from './sse';
import * as serverTeams from './teams';

export {
  API_TOKEN_PREFIX,
  decryptSecret,
  deducePackageFormat,
  diagnosticTargetLabel,
  encryptSecret,
  extractDeveloperApiToken,
  extractOciSha256,
  formatSmokeStatsText,
  generateApiToken,
  hashApiToken,
  isAllowedBundleHost,
  isAllowedOciRegistryHost,
  isGitHubReleaseAssetApiUrl,
  normalizeSha256,
  renderAccountPage,
  renderDiagnosticLinks,
  sanitizePrefillUrl,
  sendDiagnosticLogResponse,
  sendDiagnosticStderrResponse,
  validateArtifactUrl,
};
export type {RankingEta};

export interface Options {
  db: db.Database;
  auth: Auth;
  arena?: arena.Handle;
  poolsByLadder?: Map<string, string[]>;
  refreshVgcBotPool?: (format: string) => Promise<void>;
  rateLimitMaxAttempts?: number;
  now?: () => number;
  randomTokenBytes?: () => Buffer;
  onSubmissionChanged?: () => void;
}

const {sendHtml, redirect} = httpUtil;

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: object,
  extraHeaders?: http.OutgoingHttpHeaders
) {
  httpUtil.sendJson(res, status, payload, {headers: extraHeaders});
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
    const openLadderIdsForOptions = currentLadders
      .filter(l => (l.status === 'upcoming' || l.status === 'active') && qualifiedSlots.has(l.slot))
      .map(l => l.id);

    const rankingEtas = new Map<string, RankingEta>();
    const provisionalEntries = activeEntries.filter(
      e => !e.isAnchor && !isEntryRanked(e) &&
        (e.ladderStatus === 'active' || e.ladderStatus === 'settling')
    );
    if (provisionalEntries.length > 0) {
      const targetLadderIds = new Set(provisionalEntries.map(e => e.ladderId));
      const projected = arena.projectArenaLadderPrecision(db, {
        targetLadderIds,
        nowSeconds: now,
      });
      for (const e of provisionalEntries) {
        const proj = projected.get(e.ladderId)?.get(e.versionId) ?? ratings.projectEloPrecision({
          matches: e.matches,
          se: e.se,
          rankedAt: e.rankedAt,
          nowSeconds: now,
        });
        rankingEtas.set(`${e.ladderId}:${e.versionId}`, {
          matchesNeeded: proj.rankedMatchesNeeded,
          ...(proj.rankedAt !== undefined ? {estimatedAt: proj.rankedAt} : {}),
          ...(proj.matchesPerDay !== undefined ? {rate: proj.matchesPerDay} : {}),
        });
      }
    }

    if (wantsJson) {
      const needsTeamsIds = new Set(needsTeamsLadders.map(l => l.id));
      const replacementOptionsByLadder = openLadderIdsForOptions.length > 0
        ? db.getReplacementOptionsByLadder(agent.id, openLadderIdsForOptions)
        : new Map<string, db.LadderReplacementOptions>();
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
          const eta = rankingEtas.get(`${e.ladderId}:${e.versionId}`);
          return {
            ...e,
            ...(eta ? {rankingEta: eta} : {}),
          };
        }),
        replacementOptions: Object.fromEntries(
          [...replacementOptionsByLadder.entries()].map(([ladderId, opt]) => [
            ladderId,
            {
              ...opt,
              warnThreshold: RETIRE_OVERRIDE_LOS_WARNING,
            },
          ])
        ),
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
    const openOptionSet = new Set(openLadderIdsForOptions);
    const htmlOptionLadderIds = stagedLadderIds.filter(id => openOptionSet.has(id));
    const replacementOptionsByLadder = htmlOptionLadderIds.length > 0
      ? db.getReplacementOptionsByLadder(agent.id, htmlOptionLadderIds)
      : new Map<string, db.LadderReplacementOptions>();

    const html = renderAccountPage({
      developer,
      agent,
      status,
      ladderStatuses,
      stagedLadderBlocks,
      replacementOptionsByLadder,
      qualifiedSlots,
      tournamentStatuses,
      currentLadders,
      needsTeamsLadders,
      savedTeamsByLadder,
      activeEntries,
      rankingEtas,
      versions,
      allLadders,
      liveTournament,
      liveDiagnostic,
      now,
    });
    sendHtml(res, 200, html);
  };

  httpUtil.registerJsonMirror(app, '/account', handleGetAccount);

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
    if (rejectCrossSiteJson(req, res)) return;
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
    if (rejectCrossSiteJson(req, res)) return;
    const session = requireAccountSession(req, res, false);
    if (!session) return;
    db.revokeDeveloperApiToken(session.developer.githubLogin);
    sendJson(res, 200, {ok: true});
  });

  const {parsePositiveIntParam} = httpUtil;

  const parsePositiveIntValue = (raw: unknown): number | undefined => {
    if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 ? raw : undefined;
    if (typeof raw === 'string') return parsePositiveIntParam(raw);
    return undefined;
  };

  app.get('/api/account/diagnostic/stream', (req, res) => {
    const session = requireAccountSession(req, res);
    if (!session) return;
    if (options.arena) {
      options.arena.subscribeDiagnostic(session.agent.id, req, res);
      return;
    }
    sse.openSse(res, true);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    sse.sendSse(res, 'idle', {agentId: session.agent.id});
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

  app.post('/api/account/versions/:id/activate', async (req, res) => {
    if (rejectCrossSiteJson(req, res)) return;
    const session = requireAccountSession(req, res);
    if (!session) return;
    const versionId = parsePositiveIntParam(req.params.id);
    if (versionId === undefined) {
      sendJson(res, 400, {error: 'Invalid version ID.'});
      return;
    }
    let retireByLadder: Record<string, number> | undefined;
    try {
      const rawBody = (await util.readBody(req, 64 * 1024)).trim();
      if (rawBody) {
        const parsed = JSON.parse(rawBody) as {retireByLadder?: unknown};
        if (parsed.retireByLadder !== undefined) {
          if (
            !parsed.retireByLadder ||
            typeof parsed.retireByLadder !== 'object' ||
            Array.isArray(parsed.retireByLadder)
          ) {
            sendJson(res, 400, {error: 'Invalid retireByLadder map.'});
            return;
          }
          const map: Record<string, number> = {};
          const rawRetire = parsed.retireByLadder as Record<string, unknown>;
          for (const [lid, vid] of Object.entries(rawRetire)) {
            const parsedVid = parsePositiveIntValue(vid);
            if (!lid || parsedVid === undefined) {
              sendJson(res, 400, {error: `Invalid retirement version ID for ladder "${lid}".`});
              return;
            }
            map[lid] = parsedVid;
          }
          if (Object.keys(map).length > 0) retireByLadder = map;
        }
      }
    } catch {
      sendJson(res, 400, {error: 'Invalid JSON body.'});
      return;
    }
    try {
      const result = db.activateStagedVersion({
        versionId,
        agentId: session.agent.id,
        retireByLadder,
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
    if (rejectCrossSiteJson(req, res)) return;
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
    if (rejectCrossSiteJson(req, res)) return;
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

    const useCanonicalVersioning = agent.versioning === 'canonical';
    if (!useCanonicalVersioning && !util.VERSION_RE.test(payload.version)) {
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
      sendJson(res, 400, {error: 'Invalid Auth Header value.'});
      return;
    }
    if (!useCanonicalVersioning && db.isVersionClaimed(agent.id, payload.version)) {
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

    const canonicalVersion = useCanonicalVersioning
      ? resolveCanonicalVersion(db, agent.id, selectedLadders, selectedTournamentIds)
      : undefined;
    const submissionVersion = canonicalVersion ?? payload.version;
    if (useCanonicalVersioning && !canonicalVersion && !util.VERSION_RE.test(submissionVersion)) {
      sendJson(res, 400, {
        error:
          'Invalid version string (must be 1–12 chars matching ' +
          '^[A-Za-z0-9][A-Za-z0-9._-]{0,11}$).',
      });
      return;
    }
    if (useCanonicalVersioning && db.isVersionClaimed(agent.id, submissionVersion)) {
      sendJson(res, 409, {
        error: `Version "${submissionVersion}" already exists for ${agent.name}.`,
      });
      return;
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
      const refreshPool = options.refreshVgcBotPool ?? serverTeams.refreshVgcBotPool;
      const vgcFormats = new Set(
        pools.map(p => vgcBotFormatForPoolDir(p)).filter((f): f is string => Boolean(f))
      );
      for (const vgcFormat of vgcFormats) {
        await refreshPool(vgcFormat);
      }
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
        sendJson(res, 503, {error: 'Server is not configured to store private auth headers.'});
        return;
      }
      authTokenEncoding = encryptSecret(payload.authToken, secret);
    }

    try {
      const created = db.createSubmission({
        agentId: agent.id,
        developerId: developer.id,
        version: submissionVersion,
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
