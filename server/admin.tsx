import * as fs from 'fs';
import * as http from 'http';

import polka from 'polka';

import {parseCooldownRefundTarget} from '../db';
import type * as db from '../db';
import {header, injectLiveBanner, renderErrorPage, renderer} from '../static/build';
import * as util from '../static/util';

import * as account from './account';
import {
  RegistrationIssue,
  RegistrationIssueMonitor,
  RegistrationIssuesSnapshot,
  RegistrationMonitorOptions,
  parseRegistrationIssues,
} from './admin/monitor';
import {
  AdminAgentItem,
  AdminLadderEntrantWeight,
  AdminLadderItem,
  AdminLadderMatchmaking,
  AdminLiveBattle,
  AdminPendingItem,
  AdminPoolProgress,
  AdminRunningSmoke,
  AdminSnapshot,
  AdminSystemSnapshot,
  RunnerHealth,
  buildAdminAgentsPage,
  buildAdminSnapshot,
  collectAdminLadders,
  collectSmokeQueue,
  computeRunnerHealth,
  enrichArenaAuditNames,
  extractAdminLiveBattle,
  mergeVpsBackupGcs,
} from './admin/snapshot';
import {
  renderLadderRows,
  renderLaddersMeta,
  renderLaddersSection,
} from './admin/views-ladders';
import {
  AuthorProject,
  buildAuthorProjectsFromAgents,
  buildAuthorProjectsFromDb,
  renderProjectRows,
  renderProjectsMeta,
  renderRegistrationsInner,
  renderRegistrationsSection,
  renderSmokeQueueInner,
  renderSmokeQueueSection,
  renderWikiEditRows,
  renderWikiEditsSection,
} from './admin/views-projects';
import {
  renderAdminLivePanel,
  renderArenaQueueLine,
  renderSystemCards,
  renderSystemSection,
} from './admin/views-system';
import * as arena from './arena';
import {Auth, isAdmin, rejectCrossSiteJson} from './auth';
import {renderClientScript} from './bundle';
import type {AgentDiscordMember} from './discord';
import * as httpUtil from './http';
import * as sse from './sse';
import * as system from './system';
import * as ui from './ui';
import * as wiki from './wiki';

export {
  RegistrationIssueMonitor,
  buildAdminAgentsPage,
  buildAdminSnapshot,
  parseRegistrationIssues,
};
export type {
  AdminAgentItem,
  AdminLadderEntrantWeight,
  AdminLadderItem,
  AdminLadderMatchmaking,
  AdminLiveBattle,
  AdminPendingItem,
  AdminPoolProgress,
  AdminRunningSmoke,
  AdminSnapshot,
  AdminSystemSnapshot,
  RegistrationIssue,
  RegistrationIssuesSnapshot,
  RegistrationMonitorOptions,
  RunnerHealth,
};

export interface Options {
  db: db.Database;
  auth: Auth;
  arena?: arena.Handle;
  wiki?: wiki.Wiki;
  publicDir?: string;
  vpsMonitor?: system.VpsHostMonitor;
  getVpsSystem?: (now: number) => system.VpsSystemInfo;
  registrationMonitor?: RegistrationIssueMonitor;
  getRegistrationIssues?: () => RegistrationIssuesSnapshot;
  getDiscordRoleMembers?: () => ReadonlyMap<number, AgentDiscordMember[]>;
  now?: () => number;
}

export interface Handle {
  notifyHeartbeat: (immediate?: boolean) => void;
  notifySmokeQueue: (immediate?: boolean) => void;
  notifyProjects: (immediate?: boolean) => void;
  getAdminStreamCount: () => number;
  close: () => void;
}

const MAX_ADMIN_BODY_BYTES = 16 * 1024;
const HEARTBEAT_PUSH_THROTTLE_MILLIS = 3000;
const SMOKE_QUEUE_PUSH_THROTTLE_MILLIS = 1000;
const PROJECTS_PUSH_THROTTLE_MILLIS = 1500;

const STYLE =
  `${ui.AI_PANEL_STYLE}\n${ui.LIVE_PANEL_STYLE}\n` +
  fs.readFileSync(util.root('static', 'style', 'admin.css'), 'utf8');

const {decodeParam, parsePositiveIntParam, redirect, sendHtml, sendJson} = httpUtil;

function sendAdminError(res: http.ServerResponse, err: unknown, fallback: string) {
  const rec = err as {status?: unknown; message?: unknown} | undefined;
  const msg = typeof rec?.message === 'string' && rec.message ? rec.message : fallback;
  const status = typeof rec?.status === 'number'
    ? rec.status
    : /not found/i.test(msg) ? 404 : 400;
  sendJson(res, status, {error: msg});
}

export function renderAdminPage(opts: {
  snapshot: AdminSnapshot;
  allLadders: db.LadderRow[];
  allTournaments?: db.TournamentRow[];
  liveTournament?: {id: string; name: string};
  authorProjects?: ReadonlyMap<string, AuthorProject>;
}): string {
  const {snapshot, allLadders, liveTournament} = opts;
  const ladderNameById = new Map(allLadders.map(l => [l.id, l.name]));
  const tournamentNameById = new Map((opts.allTournaments ?? []).map(t => [t.id, t.name]));
  const wipeableVersionIds = new Set(snapshot.wipeableVersionIds);
  const {
    runningSmokeTests,
    pendingSubmissions,
    stagedCount,
    unsentDmCount,
    smokeCadence,
  } = snapshot.health;
  const runningIds = new Set(runningSmokeTests.map(r => r.versionId));
  const queuedSmoke = pendingSubmissions.filter(p => !runningIds.has(p.versionId)).length;
  const authorProjects = opts.authorProjects ?? buildAuthorProjectsFromAgents(snapshot.agents);

  const content = (
    <>
      <div id='admin-feedback' className='admin-feedback hide' role='status' />

      {renderSystemSection(snapshot.system, snapshot.generatedAt, {
        runningSmoke: runningSmokeTests.length,
        queuedSmoke,
        stagedCount,
        unsentDms: unsentDmCount,
        smokeCadence,
      })}
      {renderLaddersSection({
        ladders: snapshot.ladders,
        matches24h: snapshot.matches24h,
        totalMatches: snapshot.totalMatches,
        slotP1: snapshot.slotP1,
        liveBattle: snapshot.liveBattle,
        liveUpdatedAt: snapshot.liveUpdatedAt,
        now: snapshot.generatedAt,
      })}
      {renderRegistrationsSection(snapshot.registrations, snapshot.generatedAt, authorProjects)}
      {renderSmokeQueueSection({
        runningSmokeTests,
        pendingSubmissions,
        now: snapshot.generatedAt,
        ladderNameById,
        tournamentNameById,
      })}

      <section id='projects'>
        <div className='section-head'>
          <h2>
            <a href='#projects' className='subtle'>
              Projects (<span id='projects-total'>{snapshot.totalAgents}</span>)
            </a>
          </h2>
          {renderProjectsMeta(snapshot.submissions)}
        </div>
        {snapshot.totalAgents === 0 ? (
          <p className='muted'>No Arena projects registered yet.</p>
        ) : (
          <util.PaginatedTable
            tbodyId='projects-tbody'
            head={(
              <tr>
                <th>Project</th>
                <th>Discord</th>
                <th>Ladders</th>
                <th>Eligibility</th>
                <th>Entered</th>
              </tr>
            )}
            pager={{
              id: 'projects-pager',
              label: 'Projects pagination',
              total: snapshot.totalAgents,
              singular: 'project',
              plural: 'projects',
              server: true,
            }}
          >
            {renderProjectRows(snapshot.agents, ladderNameById, wipeableVersionIds)}
          </util.PaginatedTable>
        )}
      </section>

      {renderWikiEditsSection(snapshot.wikiEdits, snapshot.totalWikiEdits)}

      <dialog
        id='admin-confirm-dialog'
        className='admin-confirm-dialog'
        aria-labelledby='admin-confirm-title'
      >
        <form method='dialog' className='admin-confirm-form'>
          <h3 id='admin-confirm-title' className='admin-confirm-title' />
          <div id='admin-confirm-body' className='admin-confirm-body' />
          <label id='admin-confirm-reason-field' className='admin-confirm-field hide'>
            <span className='admin-confirm-prompt'>Reason (optional):</span>
            <input
              id='admin-confirm-reason'
              type='text'
              className='admin-confirm-input'
              maxLength={240}
              placeholder='Reason (optional)'
            />
          </label>
          <label className='admin-confirm-field'>
            <span id='admin-confirm-prompt' className='admin-confirm-prompt' />
            <input
              id='admin-confirm-input'
              type='text'
              className='admin-confirm-input'
              autoComplete='off'
              spellCheck={false}
            />
          </label>
          <div className='admin-confirm-actions'>
            <button
              id='admin-confirm-submit'
              type='submit'
              className='btn-sm btn-danger'
              disabled
            >
              Confirm
            </button>
            <button id='admin-confirm-cancel' type='button' className='btn-sm'>
              Cancel
            </button>
          </div>
        </form>
      </dialog>

      {renderClientScript('client-admin')}
    </>
  );

  return renderer.render({
    id: 'admin-page',
    title: 'Admin | pkmn.ai',
    header: injectLiveBanner(header('Admin'), liveTournament),
    path: '/admin/',
    style: STYLE,
    noindex: true,
    content,
  });
}

export function register(app: polka.Polka, options: Options): Handle {
  util.installHeadSupport(app);
  const {db, auth, arena: arenaHandle} = options;
  const getNow = options.now ?? (() => Math.floor(Date.now() / 1000));
  const ownsVpsMonitor = !options.vpsMonitor;
  const vpsMonitor = options.vpsMonitor ?? new system.VpsHostMonitor({
    dbPath: db.dbPath,
    now: getNow,
  });

  const adminStream = new sse.SseChannel();

  const keepaliveTimer = setInterval(() => {
    adminStream.writeKeepalive();
  }, sse.SSE_KEEPALIVE_MILLIS);
  keepaliveTimer.unref?.();

  const collectSystemSnapshot = (now: number): AdminSystemSnapshot => {
    const arenaState = arenaHandle?.getState();
    const vps = options.getVpsSystem
      ? options.getVpsSystem(now)
      : vpsMonitor.sampleNow({
        sse: {
          battles: arenaState?.sseViewers.battles ?? 0,
          tournaments: arenaState?.sseViewers.tournaments ?? 0,
          admin: adminStream.size,
        },
        arenaFaults24h: db.getRecentFaultSummary(now),
        lastHeartbeatAt: arenaState?.lastHeartbeatAt,
      });
    const arenaSys = enrichArenaAuditNames(arenaState?.arenaSystem, db);
    return {
      vps: mergeVpsBackupGcs(vps, arenaSys?.vpsBackup),
      ...(arenaSys ? {arena: arenaSys} : {}),
      ...(arenaState?.lastHeartbeatAt !== undefined
        ? {lastHeartbeatAt: arenaState.lastHeartbeatAt}
        : {}),
    };
  };

  const collectSmokeQueueView = (now: number) => {
    const {pendingSubmissions, runningSmokeTests, queuedCount} = collectSmokeQueue(db, arenaHandle);
    const stagedCount = db.countStagedVersions();
    const smokeCadence = db.getSmokeCadence();
    const ladderNameById = new Map(db.getLadders().map(l => [l.id, l.name]));
    const tournamentNameById = new Map(db.getTournaments().map(t => [t.id, t.name]));
    const smokeQueueHtml = renderSmokeQueueInner({
      runningSmokeTests,
      pendingSubmissions,
      now,
      ladderNameById,
      tournamentNameById,
    }).toString();
    return {
      pendingSubmissions,
      runningSmokeTests,
      queuedCount,
      stagedCount,
      smokeCadence,
      smokeQueueHtml,
    };
  };

  const buildSmokeQueueEventPayload = (now: number) => {
    const view = collectSmokeQueueView(now);
    const outboxPending = arenaHandle?.getState().arenaSystem?.outboxPending;
    return {
      generatedAt: now,
      runningSmokeTests: view.runningSmokeTests,
      pendingSubmissions: view.pendingSubmissions,
      smokeCadence: view.smokeCadence,
      innerHtml: view.smokeQueueHtml,
      queueLineHtml: renderArenaQueueLine({
        runningSmoke: view.runningSmokeTests.length,
        queuedSmoke: view.queuedCount,
        stagedCount: view.stagedCount,
        smokeCadence: view.smokeCadence,
      }, outboxPending).toString(),
    };
  };

  const buildSystemEventPayload = (now: number) => {
    const sys = collectSystemSnapshot(now);
    const runner = computeRunnerHealth(arenaHandle, now);
    const {liveBattle, liveUpdatedAt} = extractAdminLiveBattle(arenaHandle, now);
    const laddersView = collectAdminLadders(db, arenaHandle, now);
    const view = collectSmokeQueueView(now);
    const unsentDms = db.getPendingVersionDms().length;
    return {
      generatedAt: now,
      ...(sys.lastHeartbeatAt !== undefined ? {lastHeartbeatAt: sys.lastHeartbeatAt} : {}),
      runner,
      ...(liveBattle ? {liveBattle, liveUpdatedAt} : {}),
      smokeCadence: view.smokeCadence,
      runningSmokeTests: view.runningSmokeTests,
      pendingSubmissions: view.pendingSubmissions,
      vps: sys.vps,
      ...(sys.arena ? {arena: sys.arena} : {}),
      cardsHtml: renderSystemCards(sys, now, {
        runningSmoke: view.runningSmokeTests.length,
        queuedSmoke: view.queuedCount,
        stagedCount: view.stagedCount,
        unsentDms,
        smokeCadence: view.smokeCadence,
      }).toString(),
      liveBattleHtml: liveBattle
        ? renderAdminLivePanel(liveBattle, liveUpdatedAt ?? now, now).toString()
        : '',
      laddersMetaHtml: renderLaddersMeta(
        laddersView.matches24h,
        laddersView.totalMatches,
        laddersView.slotP1
      ).toString(),
      laddersRowsHtml: renderLadderRows(
        laddersView.ladders,
        liveBattle,
        liveUpdatedAt,
        now,
        false
      ).toString(),
      smokeQueueHtml: view.smokeQueueHtml,
    };
  };

  const broadcastAdminEvent = (event: string, buildPayload: () => unknown) => {
    if (adminStream.size === 0) return;
    let payload: unknown;
    try {
      payload = buildPayload();
    } catch (err) {
      console.error(`Failed building /api/admin/stream ${event} payload:`, err);
      return;
    }
    adminStream.broadcast(event, payload);
  };

  const systemPush = sse.createThrottle(HEARTBEAT_PUSH_THROTTLE_MILLIS, () => {
    broadcastAdminEvent('system', () => buildSystemEventPayload(getNow()));
  });
  const smokeQueuePush = sse.createThrottle(SMOKE_QUEUE_PUSH_THROTTLE_MILLIS, () => {
    broadcastAdminEvent('smoke-queue', () => buildSmokeQueueEventPayload(getNow()));
  });
  const projectsPush = sse.createThrottle(PROJECTS_PUSH_THROTTLE_MILLIS, () => {
    broadcastAdminEvent('projects', () => ({generatedAt: getNow()}));
  });

  const notifyProjects = (immediate = false) => {
    if (adminStream.size === 0) return;
    projectsPush.trigger(immediate);
  };

  const notifySmokeQueue = (immediate = false) => {
    if (adminStream.size === 0) return;
    smokeQueuePush.trigger(immediate);
  };

  const getRegistrationIssues = (): RegistrationIssuesSnapshot => {
    if (options.getRegistrationIssues) return options.getRegistrationIssues();
    if (options.registrationMonitor) return options.registrationMonitor.getSnapshot();
    return {issues: []};
  };

  const buildRegistrationsEventPayload = (
    now: number,
    registrations = getRegistrationIssues()
  ) => ({
    generatedAt: now,
    ...(registrations.checkedAt !== undefined ? {checkedAt: registrations.checkedAt} : {}),
    registrations,
    innerHtml: renderRegistrationsInner(
      registrations,
      now,
      buildAuthorProjectsFromDb(db)
    ).toString(),
  });

  const pushRegistrationsEventNow = () => {
    broadcastAdminEvent('registrations', () => buildRegistrationsEventPayload(getNow()));
  };

  const unsubscribeRegistrations = options.registrationMonitor?.onUpdate(pushRegistrationsEventNow);

  const notifyHeartbeat = (immediate = false) => {
    if (adminStream.size === 0) return;
    systemPush.trigger(immediate);
  };

  const requireAdmin = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    wantsJson: boolean
  ): string | undefined => {
    const login = auth.getGitHubUser(req);
    if (!login) {
      if (wantsJson) {
        sendJson(res, 401, {error: 'GitHub authentication required.'});
      } else {
        redirect(res, '/auth/github?return_to=%2Fadmin%2F');
      }
      return undefined;
    }
    if (!isAdmin(login)) {
      if (wantsJson) {
        sendJson(res, 403, {error: 'Admin access required.'});
      } else {
        sendHtml(res, 403, renderErrorPage(403, db.getRunningTournament()));
      }
      return undefined;
    }
    return login;
  };

  const requireAdminMutation = (
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): string | undefined => {
    if (rejectCrossSiteJson(req, res)) return undefined;
    return requireAdmin(req, res, true);
  };

  const serializeAdminAgentItem = (item: AdminAgentItem) => ({
    ...item,
    versions: item.versions.map(v => ({
      id: v.id,
      version: v.version,
      package: v.package,
      sha256: v.sha256,
      ladders: v.ladders,
      tournaments: v.tournaments,
      unpackedBytes: v.unpackedBytes,
      smokeStatus: v.smokeStatus,
      smokeError: v.smokeError,
      smokeDurationMillis: v.smokeDurationMillis,
      smokeInitMillis: v.smokeInitMillis,
      smokeTeamPreviewMillis: v.smokeTeamPreviewMillis,
      smokeTurnMillis: v.smokeTurnMillis,
      smokePeakRam: v.smokePeakRam,
      smokeInfoStatus: v.smokeInfoStatus,
      diagnostics: v.diagnostics,
      submittedAt: v.submittedAt,
      activatedAt: v.activatedAt,
      notified: v.notified,
      activeLadderNames: v.activeLadderNames,
      tournamentNames: v.tournamentNames,
    })),
  });

  const parseAdminPagination = (req: http.IncomingMessage, res: http.ServerResponse) =>
    httpUtil.parsePagination(req, res);

  const handleGetAdmin = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    forceJson: boolean
  ) => {
    const wantsJson = forceJson || Boolean(req.headers.accept?.includes('application/json'));
    const login = requireAdmin(req, res, wantsJson);
    if (!login) return;

    const now = getNow();
    const sys = collectSystemSnapshot(now);
    const wikiEditsPage = options.wiki
      ? await options.wiki.getRecentEditsPage(util.TABLE_PAGE_SIZE, 0)
      : {edits: [], total: 0};
    const registrations = getRegistrationIssues();
    const snapshot = buildAdminSnapshot(
      db,
      login,
      arenaHandle,
      now,
      sys,
      wikiEditsPage,
      registrations,
      options.getDiscordRoleMembers?.()
    );
    if (wantsJson) {
      sendJson(res, 200, {
        ...snapshot,
        agents: snapshot.agents.map(serializeAdminAgentItem),
      });
      return;
    }

    const html = renderAdminPage({
      snapshot,
      allLadders: db.getLadders(),
      allTournaments: db.getTournaments(),
      liveTournament: db.getRunningTournament(),
      authorProjects: buildAuthorProjectsFromDb(db),
    });
    sendHtml(res, 200, html);
  };

  httpUtil.registerJsonMirror(app, '/admin', handleGetAdmin);

  app.get('/api/admin/projects.json', (req, res) => {
    if (!requireAdmin(req, res, true)) return;
    const paging = parseAdminPagination(req, res);
    if (!paging) return;
    const {page, limit, offset} = paging;
    const now = getNow();
    const {agents, total} = buildAdminAgentsPage(
      db,
      now,
      limit,
      offset,
      undefined,
      options.getDiscordRoleMembers?.()
    );
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const ladderNameById = new Map(db.getLadders().map(l => [l.id, l.name]));
    const wipeableVersionIds = new Set(db.getWipeableVersionIds());
    sendJson(res, 200, {
      page,
      pageSize: limit,
      total,
      totalPages,
      hasPrev: page > 1,
      hasNext: page < totalPages,
      projects: agents.map(serializeAdminAgentItem),
      metaHtml: renderProjectsMeta(db.getSubmissionAdminSummary(now)).toString(),
      rowsHtml: renderProjectRows(agents, ladderNameById, wipeableVersionIds).toString(),
    });
  });

  app.get('/api/admin/wiki-edits.json', async (req, res) => {
    if (!requireAdmin(req, res, true)) return;
    const paging = parseAdminPagination(req, res);
    if (!paging) return;
    const {page, limit, offset} = paging;
    const {edits, total} = options.wiki
      ? await options.wiki.getRecentEditsPage(limit, offset)
      : {edits: [], total: 0};
    const totalPages = Math.max(1, Math.ceil(total / limit));
    sendJson(res, 200, {
      page,
      pageSize: limit,
      total,
      totalPages,
      hasPrev: page > 1,
      hasNext: page < totalPages,
      edits,
      rowsHtml: renderWikiEditRows(edits).toString(),
    });
  });

  app.get('/api/admin/stream', (req, res) => {
    if (!requireAdmin(req, res, true)) return;
    sse.openSse(res, true);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    adminStream.add(req, res);
    sse.sendSse(res, 'system', buildSystemEventPayload(getNow()));
  });

  app.post('/api/admin/agents/:slug/ladders', async (req, res) => {
    if (!requireAdminMutation(req, res)) return;
    const slug = decodeParam(req.params.slug);
    const body = await httpUtil.readJsonObject(
      req,
      res,
      MAX_ADMIN_BODY_BYTES,
      'Admin payload too large.'
    );
    if (!body) return;

    const now = getNow();
    try {
      let result: db.SetAgentLaddersResult;
      if (Array.isArray(body.slots)) {
        result = db.setAgentLadders(slug, body.slots.map(String) as db.LadderSlot[], now);
      } else if (typeof body.slot === 'string' && typeof body.qualified === 'boolean') {
        result = db.setAgentLadder(slug, body.slot as db.LadderSlot, body.qualified, now);
      } else {
        sendJson(res, 400, {
          error: 'Expected {slot: string, qualified: boolean} or {slots: string[]}.',
        });
        return;
      }
      notifyHeartbeat(true);
      notifyProjects(true);
      const {summary: submissionStatus, ladders: ladderStatuses} =
        db.evaluateLadderEligibility(result.agent.id, now);
      sendJson(res, 200, {
        ok: true,
        agent: result.agent,
        qualifiedLadders: result.slots,
        submissionStatus,
        ladderStatuses,
      });
    } catch (err) {
      sendAdminError(res, err, 'Failed updating ladder qualification.');
    }
  });

  app.post('/api/admin/agents/:slug/refund-cooldown', async (req, res) => {
    if (!requireAdminMutation(req, res)) return;
    const slug = decodeParam(req.params.slug);
    const body = await httpUtil.readJsonObject(
      req,
      res,
      MAX_ADMIN_BODY_BYTES,
      'Admin payload too large.'
    );
    if (!body) return;
    let target: db.CooldownRefundTarget | undefined;
    if (body.target !== undefined) {
      if (typeof body.target !== 'string' || !body.target.trim()) {
        sendJson(res, 400, {error: 'Invalid refund target.'});
        return;
      }
      try {
        target = parseCooldownRefundTarget(body.target);
      } catch (err: any) {
        sendJson(res, 400, {error: err?.message || 'Invalid refund target.'});
        return;
      }
    }
    const now = getNow();
    try {
      const agent = db.refundCooldown(slug, now, target);
      notifyProjects(true);
      const {summary: submissionStatus, ladders: ladderStatuses} =
        db.evaluateLadderEligibility(agent.id, now);
      sendJson(res, 200, {
        ok: true,
        agent,
        submissionStatus,
        ladderStatuses,
      });
    } catch (err) {
      sendAdminError(res, err, 'Failed refunding cooldown.');
    }
  });

  app.post('/api/admin/agents/:slug/smoke-limit', async (req, res) => {
    if (!requireAdminMutation(req, res)) return;
    const slug = decodeParam(req.params.slug);
    const body = await httpUtil.readJsonObject(
      req,
      res,
      MAX_ADMIN_BODY_BYTES,
      'Admin payload too large.'
    );
    if (!body) return;
    if (typeof body.unlimited !== 'boolean') {
      sendJson(res, 400, {error: 'Expected {unlimited: boolean}.'});
      return;
    }
    const now = getNow();
    try {
      const agent = db.setUnlimitedSmokeTests(slug, body.unlimited, now);
      notifyProjects(true);
      const {summary: submissionStatus, ladders: ladderStatuses} =
        db.evaluateLadderEligibility(agent.id, now);
      sendJson(res, 200, {
        ok: true,
        agent,
        submissionStatus,
        ladderStatuses,
      });
    } catch (err) {
      sendAdminError(res, err, 'Failed updating 3/24h diagnostic limit.');
    }
  });

  const resolveAdminDiagnostic = (
    req: http.IncomingMessage & {params: Record<string, string | string[] | undefined>},
    res: http.ServerResponse,
    missingLabel: string
  ): {diag: db.SmokeDiagnosticRow; agent: db.AgentRow} | undefined => {
    if (!requireAdmin(req, res, true)) return undefined;
    const id = parsePositiveIntParam(req.params.id);
    if (id === undefined) {
      sendJson(res, 400, {error: 'Invalid diagnostic ID.'});
      return undefined;
    }
    const diag = db.getSmokeDiagnosticById(id);
    if (!diag) {
      sendJson(res, 404, {error: `Diagnostic ${missingLabel} not found.`});
      return undefined;
    }
    const agent = db.getAgentById(diag.agentId);
    if (!agent) {
      sendJson(res, 404, {error: 'Project not found.'});
      return undefined;
    }
    return {diag, agent};
  };

  app.get('/api/admin/diagnostics/:id/log', (req, res) => {
    const resolved = resolveAdminDiagnostic(req, res, 'log');
    if (resolved) account.sendDiagnosticLogResponse(req, res, resolved.diag, resolved.agent);
  });

  app.get('/api/admin/diagnostics/:id/stderr', (req, res) => {
    const resolved = resolveAdminDiagnostic(req, res, 'stderr');
    if (resolved) account.sendDiagnosticStderrResponse(req, res, resolved.diag, resolved.agent);
  });

  app.post('/api/admin/versions/:id/discard', (req, res) => {
    if (!requireAdminMutation(req, res)) return;
    const versionId = parsePositiveIntParam(req.params.id);
    if (versionId === undefined) {
      sendJson(res, 400, {error: 'Invalid version ID.'});
      return;
    }
    const ver = db.getVersionById(versionId);
    if (!ver) {
      sendJson(res, 404, {error: `Unknown versionId ${versionId}`});
      return;
    }
    try {
      const updated = db.discardStagedVersion({versionId, agentId: ver.agentId});
      notifySmokeQueue(true);
      notifyProjects(true);
      const safe = {...updated};
      delete safe.authTokenEncoding;
      sendJson(res, 200, {ok: true, version: safe});
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 400;
      sendJson(res, status, {error: err?.message || 'Failed discarding staged version.'});
    }
  });

  app.post('/api/admin/agents/:slug/pools/:ladderId/wipe', (req, res) => {
    if (!requireAdminMutation(req, res)) return;
    const slug = decodeParam(req.params.slug);
    const ladderId = decodeParam(req.params.ladderId);
    try {
      const result = db.wipeSavedTeams(slug, ladderId);
      notifyProjects(true);
      sendJson(res, 200, {ok: true, ...result});
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 400;
      sendJson(res, status, {error: err?.message || 'Failed wiping saved teams.'});
    }
  });

  app.post('/api/admin/versions/:id/wipe', (req, res) => {
    if (!requireAdminMutation(req, res)) return;
    const versionId = parsePositiveIntParam(req.params.id);
    if (versionId === undefined) {
      sendJson(res, 400, {error: 'Invalid version ID.'});
      return;
    }
    const now = getNow();
    try {
      const result = db.wipeVersion(versionId, now);
      notifySmokeQueue(true);
      notifyHeartbeat(true);
      notifyProjects(true);
      const safe = {...result.version};
      delete safe.authTokenEncoding;
      sendJson(res, 200, {ok: true, version: safe});
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 400;
      sendJson(res, status, {error: err?.message || 'Failed wiping version.'});
    }
  });

  app.post('/api/admin/versions/:slug/:version/quarantine', async (req, res) => {
    if (!requireAdminMutation(req, res)) return;
    const slug = decodeParam(req.params.slug);
    const version = decodeParam(req.params.version);
    const body = await httpUtil.readJsonObject(
      req,
      res,
      MAX_ADMIN_BODY_BYTES,
      'Admin payload too large.'
    );
    if (!body) return;
    const reason = typeof body.reason === 'string' && body.reason.trim()
      ? body.reason.trim().slice(0, 500)
      : undefined;

    const now = getNow();
    try {
      const activeDeferredIds = db
        .getLadders()
        .filter(l => (l.team === 'pools' || l.team === 'byot') && l.status !== 'archived')
        .map(l => l.id);
      const result = db.quarantineVersion(slug, version, reason, now);
      const pubDir = options.publicDir ?? arena.PUBLIC_DIR;
      for (const id of activeDeferredIds) {
        if (arena.isDeferredPublicLadder(db.getLadder(id))) {
          arena.promotePrivateLadderLogs(pubDir, id);
        }
      }
      notifyHeartbeat(true);
      notifyProjects(true);
      const safe = {...result.version};
      delete safe.authTokenEncoding;
      sendJson(res, 200, {ok: true, version: safe});
    } catch (err) {
      sendAdminError(res, err, 'Failed quarantining version.');
    }
  });

  app.post('/api/admin/versions/:slug/:version/unquarantine', (req, res) => {
    if (!requireAdminMutation(req, res)) return;
    const slug = decodeParam(req.params.slug);
    const version = decodeParam(req.params.version);
    const now = getNow();
    try {
      const updated = db.unquarantineVersion(slug, version, now);
      notifyHeartbeat(true);
      notifyProjects(true);
      const safe = {...updated};
      delete safe.authTokenEncoding;
      sendJson(res, 200, {ok: true, version: safe});
    } catch (err) {
      sendAdminError(res, err, 'Failed unquarantining version.');
    }
  });

  app.post('/api/admin/ladders/weights', async (req, res) => {
    if (!requireAdminMutation(req, res)) return;
    const body = await httpUtil.readJsonObject(
      req,
      res,
      MAX_ADMIN_BODY_BYTES,
      'Admin payload too large.'
    );
    if (!body) return;
    const now = getNow();
    try {
      if (body.clearAll === true) {
        db.clearLadderWeights(now);
        notifyHeartbeat(true);
        sendJson(res, 200, {ok: true, weights: db.getLadderWeights()});
        return;
      }
      const rawWeights = body.weights;
      if (!rawWeights || typeof rawWeights !== 'object' || Array.isArray(rawWeights)) {
        sendJson(res, 400, {error: 'Expected {weights: Record<string, number | null>}.'});
        return;
      }
      const patch: Record<string, number | undefined> = {};
      for (const [key, val] of Object.entries(rawWeights as Record<string, unknown>)) {
        if (val !== null && typeof val !== 'number') {
          sendJson(res, 400, {error: `Invalid weight for "${key}" (expected number or null).`});
          return;
        }
        patch[key] = val ?? undefined;
      }
      const weights = db.setLadderWeights(patch, now);
      notifyHeartbeat(true);
      sendJson(res, 200, {ok: true, weights});
    } catch (err) {
      sendAdminError(res, err, 'Failed updating ladder weights.');
    }
  });

  app.post('/api/admin/ladders/:ladderId/agent-weights', async (req, res) => {
    if (!requireAdminMutation(req, res)) return;
    const ladderId = decodeParam(req.params.ladderId);
    const body = await httpUtil.readJsonObject(
      req,
      res,
      MAX_ADMIN_BODY_BYTES,
      'Admin payload too large.'
    );
    if (!body) return;
    try {
      if (body.clearAll === true) {
        db.clearLadderAgentWeights(ladderId);
        notifyHeartbeat(true);
        sendJson(res, 200, {ok: true, ladderId, weights: db.getLadderAgentWeights(ladderId)});
        return;
      }
      const rawWeights = body.weights;
      if (!rawWeights || typeof rawWeights !== 'object' || Array.isArray(rawWeights)) {
        sendJson(res, 400, {error: 'Expected {weights: Record<string, number | null>}.'});
        return;
      }
      const patch: Record<number, number | undefined> = {};
      for (const [key, val] of Object.entries(rawWeights as Record<string, unknown>)) {
        const versionId = Number(key);
        if (!Number.isInteger(versionId) || versionId <= 0) {
          sendJson(res, 400, {error: `Invalid versionId "${key}".`});
          return;
        }
        if (val !== null && typeof val !== 'number') {
          sendJson(res, 400, {
            error: `Invalid weight for versionId ${versionId} (expected number or null).`,
          });
          return;
        }
        patch[versionId] = val ?? undefined;
      }
      const weights = db.setLadderAgentWeights(ladderId, patch);
      notifyHeartbeat(true);
      sendJson(res, 200, {ok: true, ladderId, weights});
    } catch (err) {
      sendAdminError(res, err, 'Failed updating entrant weights.');
    }
  });

  app.post('/api/admin/ladders/:ladderId/status', async (req, res) => {
    if (!requireAdminMutation(req, res)) return;
    const ladderId = decodeParam(req.params.ladderId);
    const body = await httpUtil.readJsonObject(
      req,
      res,
      MAX_ADMIN_BODY_BYTES,
      'Admin payload too large.'
    );
    if (!body) return;
    const statusVal = body.status;
    if (statusVal !== 'active' && statusVal !== 'settling' && statusVal !== 'archived') {
      sendJson(res, 400, {error: 'Expected {status: "active" | "settling" | "archived"}.'});
      return;
    }
    const now = getNow();
    try {
      const updated = db.setLadderStatus(ladderId, statusVal, now);
      if (arena.isDeferredPublicLadder(updated)) {
        arena.promotePrivateLadderLogs(options.publicDir ?? arena.PUBLIC_DIR, updated.id);
      }
      notifyHeartbeat(true);
      notifyProjects(true);
      sendJson(res, 200, {ok: true, ladder: updated});
    } catch (err: any) {
      const status = typeof err?.status === 'number'
        ? err.status
        : /not found/i.test(String(err?.message)) ? 404 : 400;
      sendJson(res, status, {error: err?.message || 'Failed updating ladder status.'});
    }
  });

  app.post('/api/admin/ladders/:ladderId/entries/:slug/:version/retire', (req, res) => {
    if (!requireAdminMutation(req, res)) return;
    const ladderId = decodeParam(req.params.ladderId);
    const slug = decodeParam(req.params.slug);
    const version = decodeParam(req.params.version);
    const now = getNow();
    try {
      const before = db.getLadder(ladderId);
      db.retireLadderEntry(ladderId, slug, version, now);
      if (
        (before?.team === 'pools' || before?.team === 'byot') &&
        before.status !== 'archived'
      ) {
        const after = db.getLadder(ladderId);
        if (arena.isDeferredPublicLadder(after)) {
          arena.promotePrivateLadderLogs(options.publicDir ?? arena.PUBLIC_DIR, ladderId);
        }
      }
      notifyHeartbeat(true);
      notifyProjects(true);
      sendJson(res, 200, {ok: true});
    } catch (err: any) {
      const status = typeof err?.status === 'number'
        ? err.status
        : /not found/i.test(String(err?.message)) ? 404 : 400;
      sendJson(res, status, {error: err?.message || 'Failed retiring ladder entry.'});
    }
  });

  return {
    notifyHeartbeat,
    notifySmokeQueue,
    notifyProjects,
    getAdminStreamCount: () => adminStream.size,
    close: () => {
      unsubscribeRegistrations?.();
      if (ownsVpsMonitor) vpsMonitor.stop();
      clearInterval(keepaliveTimer);
      systemPush.cancel();
      smokeQueuePush.cancel();
      projectsPush.cancel();
      adminStream.close();
    },
  };
}
