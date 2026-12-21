import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import type {PRNGSeed} from '@pkmn/sim';

import {Input as SmokeDiagnosticInput} from '../../db/smoke-diagnostics';
import * as arena from '../../server/arena';
import {GameOutcome} from '../../server/ratings';
import * as sim from '../../server/sim';
import * as simOps from '../../server/sim-ops';
import {toID} from '../../static/util';
import * as diag from '../diagnostics';
import * as engine from '../engine';
import * as oci from '../oci';
import * as packages from '../packages';

import {
  AgentSpec,
  ConcurrentGame,
  SeriesGameSummary,
  TeamPair,
  TurnBroadcastInfo,
  buildLockedTournamentTeamBook,
} from './game';
import {MatchupState, TableResidentPair, selectNextBatch} from './scheduler';

const TOURNEY_AGENT_BIN = '/usr/local/bin/tourney-agent';
// Safety ceiling on consecutive sudden-death overtime matches past `2 * sfTargetPoints` so a
// deterministic tie loop cannot run indefinitely on cloud VMs.
const MAX_SUPERFINAL_OVERTIME_GAMES = 10;

export interface WorkerVmBinding {
  host: string;
  controlSocket: string;
}

export interface TableBinding {
  vmA: WorkerVmBinding;
  vmB: WorkerVmBinding;
}

const LOCAL_TABLE_BINDING: TableBinding = {
  vmA: {host: '127.0.0.1', controlSocket: ''},
  vmB: {host: '127.0.0.1', controlSocket: ''},
};

export interface EntrantInfo {
  versionId: number;
  agentId: number;
  agentSlug: string;
  agentName: string;
  version: string;
}

export interface MountedEntrant {
  entrant: EntrantInfo;
  vmHost: string;
  controlSocket: string;
}

export interface Options {
  client: arena.Client;
  rootDir?: string;
  tables?: readonly TableBinding[];
  superfinalPoints?: number;
  rrOnly?: boolean;
  maxTurns?: number;
  diagnosticWallCapMillis?: number;
  prepareSubmissionRootfs?: (
    sub: arena.PendingSubmission,
    targetId: string
  ) => Promise<number | packages.UnpackResult> | number | packages.UnpackResult;
  resolveEntrantSpec?: (
    entrant: EntrantInfo,
    vmHost: string,
    controlSocket: string
  ) => AgentSpec;
}

// GCP-side Tournament Coordinator:
//   1. `processPendingSubmissions` pulls & smoke-tests `linux/amd64` tournament OCI submissions on
//      GCP inside `bwrap` (`tourney-agent`) so Mac minis never touch `amd64` tournament artifacts.
//   2. `runTournament` drives crash-resumable Double Round-Robin waves + Superfinal across
//      `parallelTables` with live table broadcasts and immediate `.log.json` replay publication.
export class Coordinator {
  readonly client: arena.Client;
  private readonly rootDir?: string;
  private readonly agentsDir: string;
  private readonly tables: readonly TableBinding[];
  private readonly superfinalPoints?: number;
  private readonly rrOnly: boolean;
  private readonly maxTurns?: number;
  private readonly diagnosticWallCapMillis?: number;
  private readonly seedSecret: string;
  private readonly prepareSubmissionRootfs?: Options['prepareSubmissionRootfs'];
  private readonly customResolveEntrantSpec?: Options['resolveEntrantSpec'];

  constructor(options: Options) {
    this.client = options.client;
    this.rootDir = options.rootDir;
    this.agentsDir = options.rootDir ? path.join(options.rootDir, 'agents') : '/opt/arena/agents';
    this.tables = options.tables ?? [];
    this.superfinalPoints = options.superfinalPoints;
    this.rrOnly = Boolean(options.rrOnly);
    this.maxTurns = options.maxTurns;
    this.diagnosticWallCapMillis = options.diagnosticWallCapMillis;
    this.seedSecret = process.env.ARENA_SECRET ?? 'tournament-seed';
    this.prepareSubmissionRootfs = options.prepareSubmissionRootfs;
    this.customResolveEntrantSpec = options.resolveEntrantSpec;
  }

  private notifyAlert(alert: arena.StaffAlertPayload) {
    diag.sendAlertBestEffort(this.client, alert);
  }

  private resolveEntrantSpec(mounted: MountedEntrant): AgentSpec {
    const {entrant, vmHost, controlSocket} = mounted;
    if (this.customResolveEntrantSpec) {
      return this.customResolveEntrantSpec(entrant, vmHost, controlSocket);
    }
    const targetId = packages.formatAgentTargetId(
      entrant.agentSlug,
      entrant.version,
      entrant.versionId
    );
    if (!vmHost || vmHost === 'localhost' || vmHost === '127.0.0.1') {
      return {
        agentId: targetId,
        displayName: entrant.agentName,
        vmHost: '127.0.0.1',
        controlSocket: '',
        localCommand: TOURNEY_AGENT_BIN,
        localArgs: [targetId],
      };
    }
    return {
      agentId: targetId,
      displayName: entrant.agentName,
      vmHost,
      controlSocket,
    };
  }

  async processPendingSubmissions(tournamentId?: string): Promise<number> {
    const {tournaments = [], submissions} = await this.client.getPendingSubmissions({
      target: 'tournament',
      tournamentId,
    });
    const tourneyById = new Map(tournaments.map(t => [t.id, t]));
    let processed = 0;

    for (const sub of submissions) {
      processed++;
      const targetId = packages.formatAgentTargetId(sub.agentSlug, sub.version, sub.versionId);

      let unpackedBytes: number;
      let resolvedSha256: string | undefined;
      try {
        const prepared = this.prepareSubmissionRootfs
          ? await this.prepareSubmissionRootfs(sub, targetId)
          : oci.unpackOciRootfs({
            imageRef: sub.url,
            targetId,
            expectedSha256: sub.sha256 || undefined,
            authToken: sub.authToken,
            rootDir: this.rootDir,
          });
        if (typeof prepared === 'number') {
          unpackedBytes = prepared;
        } else {
          unpackedBytes = prepared.unpackedBytes;
          resolvedSha256 = prepared.sha256;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.client.reportSubmissionStatus({
          versionId: sub.versionId,
          smokeStatus: 'failed',
          smokeError: `GCP OCI unpack/verification failed: ${msg}`,
        });
        continue;
      }

      const candidateSpec = this.resolveEntrantSpec({
        entrant: {
          versionId: sub.versionId,
          agentId: sub.agentId,
          agentSlug: sub.agentSlug,
          agentName: sub.agentName,
          version: sub.version,
        },
        vmHost: '127.0.0.1',
        controlSocket: '',
      });

      const smokeStart = Date.now();
      const smokeTelemetry: engine.SmokeTelemetry = {
        maxInitMillis: 1,
        maxTurnMillis: 1,
        maxPeakRam: 0,
      };
      const diagnostics: SmokeDiagnosticInput[] = [];
      let smokeError: string | undefined;
      let threw = false;
      let diagnosticFinished = false;
      let diagnosticChain = Promise.resolve();
      let reportedStatus = false;

      try {
        for (const tid of sub.tournaments) {
          const meta = tourneyById.get(tid);
          const format = meta?.format ?? 'gen9ou';
          const smokeFormat = simOps.formatWithCustomRules(format, meta?.customRules);

          let p1TeamPacked: string | undefined;
          let p2TeamPacked: string | undefined;
          const pool = meta?.teamPool ?? [];
          try {
            if (meta?.team === 'harvested') {
              // Never fall back to harvested tournament pools in diagnostic tests so private
              // harvested teams cannot leak into exposed diagnostic logs.
              if (!meta.smokeTeams || meta.smokeTeams.length < 2) {
                throw new Error(
                  `missing sample team pool for ${smokeFormat} (requires >= 2 teams)`
                );
              }
              [p1TeamPacked, p2TeamPacked] = meta.smokeTeams;
            } else if (meta?.team === 'pools') {
              if (pool.length < 2) {
                throw new Error(
                  `missing pools team pool for ${smokeFormat} (requires >= 2 teams)`
                );
              }
              p1TeamPacked = pool[0];
              p2TeamPacked = pool.find(t => t !== p1TeamPacked) ?? pool[1];
            } else if (
              meta?.team === 'random' ||
              (meta?.team === undefined && toID(format).includes('random'))
            ) {
              const pair = await sim.sampleRandomPair(format, '1,2,3,4', '5,6,7,8', meta?.version);
              p1TeamPacked = pair.t1Packed;
              p2TeamPacked = pair.t2Packed;
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const detail = `GCP diagnostic test setup fault in ${format}: ${msg}`;
            this.notifyAlert({
              key: 'tourney-smoke-infra',
              message:
                'Tournament diagnostic test infrastructure error for ' +
                `${sub.agentSlug} ${sub.version}`,
              detail,
            });
            throw err;
          }

          const gameStartMillis = Date.now();
          const liveLines: string[] = [];
          const timerSettings = arena.timerSettingsForFormat(smokeFormat);
          let lastPushMillis = 0;
          let lastPushTurn = -1;
          const pushLive = (state: TurnBroadcastInfo, force = false) => {
            if (!this.client.sendDiagnosticLive || diagnosticFinished) return;
            const nowMillis = Date.now();
            if (!force && state.turn === lastPushTurn && nowMillis - lastPushMillis < 250) return;
            lastPushMillis = nowMillis;
            lastPushTurn = state.turn;
            const activeSlot: 'p1' | 'p2' | undefined = state.p1.thinking
              ? 'p1'
              : state.p2.thinking
                ? 'p2'
                : undefined;
            const payload: arena.DiagnosticLivePayload = {
              versionId: sub.versionId,
              agentId: sub.agentId,
              agentSlug: sub.agentSlug,
              agentName: sub.agentName,
              version: sub.version,
              format: smokeFormat,
              targetName: meta?.name ?? `Tournament #${tid}`,
              tournament: true,
              phase: state.turn === 0 ? 'preview' : 'battle',
              turn: state.turn,
              ...(activeSlot ? {activeSlot} : {}),
              turnStartedAt: Math.floor(nowMillis / 1000),
              turnBudgetSeconds: timerSettings.maxPerTurnSeconds,
              incrementSeconds: timerSettings.addPerTurnSeconds,
              p1: {
                name: `${sub.agentName} (P1)`,
                version: sub.version,
                bankSeconds: state.p1.bankSeconds,
                thinking: state.p1.thinking,
                ...(state.p1.info !== undefined ? {info: state.p1.info} : {}),
              },
              p2: {
                name: `${sub.agentName} (P2)`,
                version: sub.version,
                bankSeconds: state.p2.bankSeconds,
                thinking: state.p2.thinking,
                ...(state.p2.info !== undefined ? {info: state.p2.info} : {}),
              },
              lines: [...liveLines],
              ...(state.winHistory?.length ? {winHistory: state.winHistory} : {}),
            };
            diagnosticChain = diagnosticChain.then(() => {
              if (diagnosticFinished) return;
              return this.client.sendDiagnosticLive?.(payload)
                .then(() => undefined)
                .catch(() => undefined);
            });
          };

          const isRandom = diag.isRandomTeamMode(format, meta?.team);
          const sendUtm = engine.shouldSendUtm(isRandom, sub.agentSlug, sub.version);
          const p1SmokeSpec: AgentSpec = {
            ...candidateSpec,
            displayName: `${sub.agentName} (P1)`,
          };
          const p2SmokeSpec: AgentSpec = {
            ...candidateSpec,
            displayName: `${sub.agentName} (P2)`,
          };
          const smokeGame = new ConcurrentGame({
            format: smokeFormat,
            version: meta?.version,
            bestOf: 1,
            seed: '1,2,3,4',
            p1: {spec: p1SmokeSpec, teamPacked: p1TeamPacked, sendUtm},
            p2: {spec: p2SmokeSpec, teamPacked: p2TeamPacked, sendUtm},
            maxTurns: this.maxTurns,
            maxWallMillis:
              this.diagnosticWallCapMillis ?? engine.diagnosticWallCapMillis(smokeFormat),
            stderrCapture: engine.DIAGNOSTIC_STDERR_LIMITS,
            callbacks: {
              onSpectatorChunk: (chunk, state) => {
                if (chunk) liveLines.push(...chunk.split('\n'));
                pushLive(state, true);
              },
              onClockChange: state => pushLive(state, false),
            },
          });
          const res = await smokeGame.run();
          const gameDurationMillis = Math.max(1, Date.now() - gameStartMillis);
          diagnostics.push({
            tournamentId: tid,
            format: smokeFormat,
            turns: res.turns,
            endReason: res.endReason,
            durationMillis: gameDurationMillis,
            battleLog: engine.truncateDiagnosticLog(res.omniscientLog),
            infoStatus: engine.classifyInfoStatus(
              engine.mergeInfoCompliance(res.p1.infoCompliance, res.p2.infoCompliance)
            ),
            ...(res.p1.stderr ? {p1Stderr: res.p1.stderr} : {}),
            ...(res.p2.stderr ? {p2Stderr: res.p2.stderr} : {}),
            ...(res.p1.peakRam > 0 ? {p1PeakRam: Math.round(res.p1.peakRam)} : {}),
            ...(res.p2.peakRam > 0 ? {p2PeakRam: Math.round(res.p2.peakRam)} : {}),
          });

          const verdict = engine.classifySmokeGame(res, {
            label: 'GCP diagnostic test',
            format,
            selfPlay: true,
            p1Stderr: res.p1.stderr,
            p2Stderr: res.p2.stderr,
          });
          if (verdict.kind === 'infra') {
            this.notifyAlert({
              key: 'tourney-smoke-infra',
              message:
                'Tournament diagnostic test infrastructure error for ' +
                `${sub.agentSlug} ${sub.version}`,
              detail: verdict.message,
            });
            throw new Error(verdict.message);
          }
          if (verdict.kind === 'fail') {
            smokeError = verdict.message;
            break;
          }
          engine.recordSmokeTelemetry(smokeTelemetry, res.p1);
          engine.recordSmokeTelemetry(smokeTelemetry, res.p2);
        }
      } catch (err) {
        threw = true;
        throw err;
      } finally {
        // Never retain unactivated tournament rootfs images on disk; activated entrants are
        // pulled cleanly when the tournament starts.
        fs.rmSync(path.join(this.agentsDir, targetId), {recursive: true, force: true});
        diagnosticFinished = true;
        await diagnosticChain;
        if (threw && this.client.sendDiagnosticLive) {
          await this.client.sendDiagnosticLive({
            done: true,
            agentId: sub.agentId,
            versionId: sub.versionId,
            tournament: true,
          }).catch(() => undefined);
        }
      }

      const smokeDurationMillis = Math.max(1, Date.now() - smokeStart);
      try {
        if (smokeError) {
          await this.reportSubmissionStatus({
            versionId: sub.versionId,
            smokeStatus: 'failed',
            ...(resolvedSha256 ? {sha256: resolvedSha256} : {}),
            smokeError,
            ...(diagnostics.length ? {diagnostics} : {}),
          });
          reportedStatus = true;
          continue;
        }

        await this.reportSubmissionStatus({
          versionId: sub.versionId,
          smokeStatus: 'staged',
          ...(resolvedSha256 ? {sha256: resolvedSha256} : {}),
          unpackedBytes,
          smokeDurationMillis,
          ...(smokeTelemetry.maxPeakRam > 0 ? {smokePeakRam: smokeTelemetry.maxPeakRam} : {}),
          smokeInitMillis: smokeTelemetry.maxInitMillis,
          ...(smokeTelemetry.maxTeamPreviewMillis !== undefined
            ? {smokeTeamPreviewMillis: smokeTelemetry.maxTeamPreviewMillis}
            : {}),
          smokeTurnMillis: smokeTelemetry.maxTurnMillis,
          ...(diagnostics.length ? {diagnostics} : {}),
        });
        reportedStatus = true;
      } finally {
        if (!reportedStatus && this.client.sendDiagnosticLive) {
          await this.client.sendDiagnosticLive({
            done: true,
            agentId: sub.agentId,
            versionId: sub.versionId,
            tournament: true,
          }).catch(() => undefined);
        }
      }
    }

    return processed;
  }

  private async reportSubmissionStatus(payload: arena.SubmissionStatusPayload): Promise<void> {
    await diag.with413StrippedRetry(
      p => this.client.reportSubmissionStatus(p),
      payload,
      p => {
        if (!p.diagnostics?.length) return undefined;
        const stripped = {...p};
        delete stripped.diagnostics;
        return stripped;
      }
    );
  }

  private samplePairForGame(
    lockedBook: readonly TeamPair[],
    gameIndexZeroBased: number
  ): {p1Team: string | undefined; p2Team: string | undefined; swappedSeats: boolean} {
    const pairIdx = Math.floor(gameIndexZeroBased / 2);
    const swappedSeats = gameIndexZeroBased % 2 === 1;
    if (lockedBook.length > 0) {
      const pair = lockedBook[pairIdx % lockedBook.length];
      return {p1Team: pair.p1Team, p2Team: pair.p2Team, swappedSeats};
    }
    return {p1Team: undefined, p2Team: undefined, swappedSeats};
  }

  private derivePairSeed(tournamentId: string, pairIdx: number): PRNGSeed {
    const hex = crypto
      .createHmac('sha256', this.seedSecret)
      .update(`${tournamentId}:pair:${pairIdx}`)
      .digest('hex');
    return `sodium,${hex}`;
  }

  async completeGameWithRetry(
    tournamentId: string,
    payload: arena.TournamentGameCompletePayload
  ): Promise<arena.TournamentGameCompleteResponse> {
    let currentPayload = payload;
    return diag.withControlPlaneRetry(
      () => diag.with413StrippedRetry(
        p => this.client.completeTournamentGame(tournamentId, p),
        currentPayload,
        p => {
          if (p.logs === undefined) return undefined;
          currentPayload = {...p, logs: undefined};
          return currentPayload;
        }
      ),
      {isFatalStatus: s => s === 400 || s === 404 || s === 413 || s === 422}
    );
  }

  async completeTournamentWithRetry(tournamentId: string): Promise<void> {
    try {
      await diag.withControlPlaneRetry(
        () => this.client.sendTournamentBroadcast(tournamentId, {
          off: true,
          tournamentStatus: 'completed',
        })
      );
      return;
    } catch (err) {
      const status = diag.getHttpErrorStatus(err);
      if (status === 400 || status === 404 || status === 422) {
        throw err;
      }
      this.notifyAlert({
        key: `tourney-complete-${tournamentId}`,
        message: `Failed to mark tournament '${tournamentId}' completed`,
        detail: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async runTournament(
    tournamentId: string
  ): Promise<{roundRobinGames: number; superfinalGames: number}> {
    const state = await this.client.getTournamentState(tournamentId);
    const tourney = state.tournament;
    if (tourney.status === 'completed') {
      return {roundRobinGames: 0, superfinalGames: 0};
    }
    if (state.entrants.length < 2) {
      throw new Error(
        `Tournament '${tournamentId}' requires at least 2 entrants ` +
        `(found ${state.entrants.length}).`
      );
    }

    const entrantByVersion = new Map(state.entrants.map(e => [e.versionId, e]));
    const versionIds = state.entrants.map(e => e.versionId);
    const matchFormat = simOps.formatWithCustomRules(tourney.format, tourney.customRules);
    const timerSettings = await sim.getTimerSettings(matchFormat, tourney.version);
    const incSeconds = timerSettings.addPerTurnSeconds;
    const sfTargetPoints = this.superfinalPoints ?? tourney.superfinalPoints ?? 50;
    const rrPairs = Math.ceil(tourney.gamesPerMatchup / 2);
    const sfPairs = sfTargetPoints > 0
      ? sfTargetPoints + Math.ceil(MAX_SUPERFINAL_OVERTIME_GAMES / 2)
      : 0;
    const totalPairs = Math.max(1, rrPairs + sfPairs);
    let lockedBook: TeamPair[] = [];
    if (
      tourney.team === 'harvested' ||
      tourney.team === 'pools' ||
      (tourney.team === undefined && state.teamPool.length >= 2)
    ) {
      lockedBook = buildLockedTournamentTeamBook(
        state.teamPool,
        totalPairs,
        tourney.format,
        tourney.id
      );
    } else if (
      tourney.team === 'random' ||
      (tourney.team === undefined && toID(tourney.format).includes('random'))
    ) {
      lockedBook = await Promise.all(Array.from({length: totalPairs}, async (_, idx) => {
        const s1 = this.derivePairSeed(`${tourney.id}:team1`, idx);
        const s2 = this.derivePairSeed(`${tourney.id}:team2`, idx);
        const pair = await sim.sampleRandomPair(tourney.format, s1, s2, tourney.version);
        return {p1Team: pair.t1Packed, p2Team: pair.t2Packed};
      }));
    }

    const rrPlayedByPair = new Map<string, number>();
    const totalGamesByVersion = new Map<number, number>(versionIds.map(v => [v, 0]));
    for (const g of state.games) {
      if (g.stage !== 'Round Robin' || g.outcome === undefined) continue;
      const low = Math.min(g.p1.versionId, g.p2.versionId);
      const high = Math.max(g.p1.versionId, g.p2.versionId);
      const key = `${low}:${high}`;
      rrPlayedByPair.set(key, (rrPlayedByPair.get(key) ?? 0) + 1);
      totalGamesByVersion.set(
        g.p1.versionId,
        (totalGamesByVersion.get(g.p1.versionId) ?? 0) + 1
      );
      totalGamesByVersion.set(
        g.p2.versionId,
        (totalGamesByVersion.get(g.p2.versionId) ?? 0) + 1
      );
    }

    const matchups: MatchupState[] = [];
    for (let i = 0; i < versionIds.length; i++) {
      for (let j = i + 1; j < versionIds.length; j++) {
        const low = Math.min(versionIds[i], versionIds[j]);
        const high = Math.max(versionIds[i], versionIds[j]);
        matchups.push({
          agentA: low,
          agentB: high,
          gamesPlayed: rrPlayedByPair.get(`${low}:${high}`) ?? 0,
          gamesTarget: tourney.gamesPerMatchup,
          inFlight: false,
        });
      }
    }

    const tableCount = Math.max(
      1,
      Math.min(tourney.parallelTables, Math.floor(versionIds.length / 2))
    );
    const tourneyBestOf = tourney.bestOf;
    let markedRunning = tourney.status === 'running';
    let rrCompleted = 0;

    const broadcastChains = new Map<number, Promise<void>>();
    const queueTableBroadcast = (
      tableNum: number,
      payload: arena.TournamentBroadcastPayload
    ): Promise<void> => {
      const prev = broadcastChains.get(tableNum) ?? Promise.resolve();
      const next = prev
        .then(() => this.client.sendTournamentBroadcast(tournamentId, payload))
        .then(() => undefined, () => undefined);
      broadcastChains.set(tableNum, next);
      return next;
    };

    const playSingleGame = async (params: {
      tableNum: number;
      stage: 'Round Robin' | 'Superfinal';
      cycle: number;
      matchupGame: number;
      gameId: string;
      sideA: MountedEntrant;
      sideB: MountedEntrant;
      gameIndexZeroBased: number;
    }): Promise<{outcome: GameOutcome; p1VersionId: number}> => {
      const sampled = this.samplePairForGame(
        lockedBook,
        params.gameIndexZeroBased
      );
      const pairIdx = Math.floor(params.gameIndexZeroBased / 2);
      const pairSeed = this.derivePairSeed(tourney.id, pairIdx);
      const [p1Side, p2Side] = sampled.swappedSeats
        ? [params.sideB, params.sideA]
        : [params.sideA, params.sideB];
      const p1Ent = p1Side.entrant;
      const p2Ent = p2Side.entrant;

      let preemptions = 0;
      for (;;) {
        const p1Spec = this.resolveEntrantSpec(p1Side);
        const p2Spec = this.resolveEntrantSpec(p2Side);

        const sendTableLoad = (info?: {
          game: number;
          bestOf: number;
          summaries: SeriesGameSummary[];
        }) => queueTableBroadcast(params.tableNum, {
          table: params.tableNum,
          mode: 'load',
          label: `Table ${params.tableNum}`,
          gameId: params.gameId,
          stage: params.stage,
          cycle: params.cycle,
          matchupGame: params.matchupGame,
          ...(tourneyBestOf > 1 || (info && info.bestOf > 1)
            ? {
              bestOf: info?.bestOf ?? tourneyBestOf,
              game: info?.game ?? 1,
              ...(info?.summaries.length ? {summaries: info.summaries} : {}),
            }
            : {}),
          p1: {
            slug: p1Ent.agentSlug,
            name: p1Ent.agentName,
            version: p1Ent.version,
            bankSeconds: timerSettings.startingSeconds,
            thinking: true,
            incrementSeconds: incSeconds,
          },
          p2: {
            slug: p2Ent.agentSlug,
            name: p2Ent.agentName,
            version: p2Ent.version,
            bankSeconds: timerSettings.startingSeconds,
            thinking: true,
            incrementSeconds: incSeconds,
          },
          lines: [],
          live: true,
        });

        await sendTableLoad({game: 1, bestOf: tourneyBestOf, summaries: []});

        const sendTableAppend = (lines: string[], snap: TurnBroadcastInfo) => {
          queueTableBroadcast(params.tableNum, {
            table: params.tableNum,
            mode: 'append',
            p1: {
              slug: p1Ent.agentSlug,
              name: p1Ent.agentName,
              version: p1Ent.version,
              bankSeconds: snap.p1.bankSeconds,
              thinking: snap.p1.thinking,
              incrementSeconds: incSeconds,
              ...(snap.p1.pokemon ? {pokemon: snap.p1.pokemon} : {}),
              ...(snap.p1.info ? {info: snap.p1.info} : {}),
            },
            p2: {
              slug: p2Ent.agentSlug,
              name: p2Ent.agentName,
              version: p2Ent.version,
              bankSeconds: snap.p2.bankSeconds,
              thinking: snap.p2.thinking,
              incrementSeconds: incSeconds,
              ...(snap.p2.pokemon ? {pokemon: snap.p2.pokemon} : {}),
              ...(snap.p2.info ? {info: snap.p2.info} : {}),
            },
            lines,
            ...(snap.winHistory && snap.winHistory.length > 0
              ? {winHistory: snap.winHistory}
              : {}),
            live: true,
          }).catch(() => undefined);
        };

        const isRandom = diag.isRandomTeamMode(tourney.format, tourney.team);
        const game = new ConcurrentGame({
          format: matchFormat,
          version: tourney.version,
          bestOf: tourneyBestOf,
          seed: pairSeed,
          p1: {
            spec: p1Spec,
            teamPacked: sampled.p1Team,
            sendUtm: engine.shouldSendUtm(isRandom, p1Ent.agentSlug, p1Ent.version),
          },
          p2: {
            spec: p2Spec,
            teamPacked: sampled.p2Team,
            sendUtm: engine.shouldSendUtm(isRandom, p2Ent.agentSlug, p2Ent.version),
          },
          maxTurns: this.maxTurns,
          callbacks: {
            onGameStart: async info => {
              if (info.game > 1) {
                await sendTableLoad(info);
              }
            },
            onSpectatorChunk: (chunk, snap) => {
              if (!chunk) return;
              const newLines = chunk.split('\n');
              if (newLines.length === 0) return;
              sendTableAppend(newLines, snap);
            },
            onClockChange: snap => {
              sendTableAppend([], snap);
            },
          },
        });

        const res = await game.run();
        if (res.launchError) {
          const errMsg = `Worker launch failed on ${params.gameId}: ${res.launchError}`;
          this.notifyAlert({
            key: `tourney-worker:${tournamentId}`,
            message: `Tournament ${tournamentId} worker launch failed on ${params.gameId}`,
            detail: res.launchError,
          });
          throw new Error(errMsg);
        }
        if (res.winner === 'preempted' || !res.outcome) {
          preemptions++;
          if (preemptions >= 5) {
            const errMsg = `Exceeded 5 consecutive Spot preemptions on ${params.gameId}`;
            this.notifyAlert({
              key: `tourney-worker:${tournamentId}`,
              message: `Tournament ${tournamentId} hit 5 consecutive Spot preemptions`,
              detail: errMsg,
            });
            throw new Error(errMsg);
          }
          if (!p1Spec.localCommand && !p2Spec.localCommand) {
            await new Promise(r => setTimeout(r, Math.min(5000, 250 * 2 ** (preemptions - 1))));
          }
          continue;
        }

        await (broadcastChains.get(params.tableNum) ?? Promise.resolve());
        const statusUpdate = !markedRunning ? 'running' : undefined;
        markedRunning = true;
        const completedAt = Math.floor(Date.now() / 1000);
        const gameLogs = res.games.map((gm, idx) => {
          const roomid = res.games.length === 1 ? params.gameId : `${params.gameId}-g${idx + 1}`;
          return engine.formatArchivedGameLogJson({
            roomid,
            format: matchFormat,
            simVersion: tourney.version,
            seed: gm.seed,
            p1: {name: p1Spec.displayName, teamPacked: res.p1.teamPacked},
            p2: {name: p2Spec.displayName, teamPacked: res.p2.teamPacked},
            winner: gm.outcome === 'W' ? 'p1' : gm.outcome === 'L' ? 'p2' : 'tie',
            turns: gm.turns,
            endReason: gm.endReason,
            rewrittenLog: gm.omniscientLog,
            endData: gm.endData,
            completedAtSeconds: completedAt,
          });
        });
        await this.completeGameWithRetry(tournamentId, {
          table: params.tableNum,
          logs: gameLogs,
          ...(statusUpdate ? {tournamentStatus: statusUpdate} : {}),
          game: {
            id: params.gameId,
            stage: params.stage,
            cycle: params.cycle,
            matchupGame: params.matchupGame,
            preemptions,
            outcome: res.outcome,
            p1: {
              versionId: p1Ent.versionId,
              team: res.p1.teamPacked,
            },
            p2: {
              versionId: p2Ent.versionId,
              team: res.p2.teamPacked,
            },
            games: res.games.map((gm, idx) => ({
              gameNumber: idx + 1,
              seed: gm.seed,
              outcome: gm.outcome,
              turns: gm.turns,
              endReason: gm.endReason,
              p1: gm.p1,
              p2: gm.p2,
            })),
            completedAt,
          },
        });
        return {outcome: res.outcome, p1VersionId: p1Ent.versionId};
      }
    };

    const runTableWorker = async (tableIdx: number) => {
      const tableNum = tableIdx + 1;
      const binding = this.tables[tableIdx] ?? LOCAL_TABLE_BINDING;
      const residents: TableResidentPair = {vmAAgent: undefined, vmBAgent: undefined};

      for (;;) {
        const batch = selectNextBatch(
          matchups,
          totalGamesByVersion,
          residents,
          tourney.batchSize
        );
        if (!batch) break;

        const low = Math.min(batch.agentOnVmA, batch.agentOnVmB);
        const high = Math.max(batch.agentOnVmA, batch.agentOnVmB);
        const matchup = matchups.find(m => m.agentA === low && m.agentB === high)!;
        matchup.inFlight = true;
        residents.vmAAgent = batch.agentOnVmA;
        residents.vmBAgent = batch.agentOnVmB;

        // Order `(sideLow, sideHigh)` canonically by `(low, high)` so Game 1 and Game 2 mirror
        // seat/team swaps remain identical across mid-batch restarts regardless of VM residency.
        const lowOnVmB = batch.agentOnVmB === low;
        const lowVm = lowOnVmB ? binding.vmB : binding.vmA;
        const highVm = lowOnVmB ? binding.vmA : binding.vmB;
        const sideLow: MountedEntrant = {
          entrant: entrantByVersion.get(low)!,
          vmHost: lowVm.host,
          controlSocket: lowVm.controlSocket,
        };
        const sideHigh: MountedEntrant = {
          entrant: entrantByVersion.get(high)!,
          vmHost: highVm.host,
          controlSocket: highVm.controlSocket,
        };

        try {
          for (let offset = 0; offset < batch.gamesToPlay; offset++) {
            const gIdx = batch.startingGameIndex + offset;
            const matchupGame = gIdx + 1;
            const cycle = Math.floor(gIdx / Math.max(1, tourney.batchSize)) + 1;
            const gameId =
              `t${tourney.id}-rr-${low}-${high}-g${String(matchupGame).padStart(3, '0')}`;
            await playSingleGame({
              tableNum,
              stage: 'Round Robin',
              cycle,
              matchupGame,
              gameId,
              sideA: sideLow,
              sideB: sideHigh,
              gameIndexZeroBased: gIdx,
            });
            matchup.gamesPlayed++;
            totalGamesByVersion.set(
              low,
              (totalGamesByVersion.get(low) ?? 0) + 1
            );
            totalGamesByVersion.set(
              high,
              (totalGamesByVersion.get(high) ?? 0) + 1
            );
            rrCompleted++;
          }
        } finally {
          matchup.inFlight = false;
        }
      }

      await queueTableBroadcast(tableNum, {
        table: tableNum,
        idle: true,
        label: `Table ${tableNum}`,
      });
    };

    await Promise.all(Array.from({length: tableCount}, (_, idx) => runTableWorker(idx)));

    // Overnight / inter-stage pause: clear live broadcast while keeping status `'running'` so the
    // operator can tear down extra RR worker VMs and resume Stage 2 Superfinal later on Table 1.
    if (this.rrOnly) {
      await this.client
        .sendTournamentBroadcast(tournamentId, {off: true})
        .catch(() => undefined);
      return {roundRobinGames: rrCompleted, superfinalGames: 0};
    }

    // Stage 2: Superfinal between top 2 Stage 1 finishers on Table 1 (first to `sfTargetPoints`
    // with a strict lead; if tied at `N-N`, continues into sudden death up to a safety cap).
    let sfCompleted = 0;
    if (sfTargetPoints > 0) {
      const postRrState = await this.client.getTournamentState(tournamentId);
      const completedSfGames = postRrState.games
        .filter(g => g.stage === 'Superfinal' && g.outcome !== undefined)
        .sort((a, b) => a.matchupGame - b.matchupGame);
      const existingSf = completedSfGames.length;
      const maxSfGames = sfTargetPoints * 2 + MAX_SUPERFINAL_OVERTIME_GAMES;
      if (postRrState.entrants.length >= 2 && existingSf < maxSfGames) {
        const postEntrantByVer = new Map(postRrState.entrants.map(e => [e.versionId, e]));
        // If resuming mid-Superfinal, lock the exact two finalists from Game 1 (`matchupGame = 1`,
        // where `rrPairs * 2 + 0` is even so `p1` = `finalistA` and `p2` = `finalistB`).
        const g1Sf = completedSfGames.find(g => g.matchupGame === 1) ?? completedSfGames[0];
        const finalistA = g1Sf
          ? (g1Sf.matchupGame % 2 === 1
            ? postEntrantByVer.get(g1Sf.p1.versionId)
            : postEntrantByVer.get(g1Sf.p2.versionId)) ?? postRrState.entrants[0]
          : postRrState.entrants[0];
        const finalistB = g1Sf
          ? (g1Sf.matchupGame % 2 === 1
            ? postEntrantByVer.get(g1Sf.p2.versionId)
            : postEntrantByVer.get(g1Sf.p1.versionId)) ?? postRrState.entrants[1]
          : postRrState.entrants[1];
        const binding = this.tables[0] ?? LOCAL_TABLE_BINDING;
        const sfSideA: MountedEntrant = {
          entrant: finalistA,
          vmHost: binding.vmA.host,
          controlSocket: binding.vmA.controlSocket,
        };
        const sfSideB: MountedEntrant = {
          entrant: finalistB,
          vmHost: binding.vmB.host,
          controlSocket: binding.vmB.controlSocket,
        };
        let scoreA = 0;
        let scoreB = 0;
        const recordSfScore = (outcome: GameOutcome, p1VersionId: number) => {
          const p1Pts = outcome === 'W' ? 1 : outcome === 'T' ? 0.5 : 0;
          if (p1VersionId === finalistA.versionId) {
            scoreA += p1Pts;
            scoreB += 1 - p1Pts;
          } else {
            scoreB += p1Pts;
            scoreA += 1 - p1Pts;
          }
        };
        for (const prev of completedSfGames) {
          if (prev.outcome !== undefined) {
            recordSfScore(prev.outcome, prev.p1.versionId);
          }
        }
        for (let gIdx = existingSf; gIdx < maxSfGames; gIdx++) {
          if (Math.max(scoreA, scoreB) >= sfTargetPoints && scoreA !== scoreB) break;
          const matchupGame = gIdx + 1;
          const gameId = `t${tourney.id}-sf-g${String(matchupGame).padStart(3, '0')}`;
          const played = await playSingleGame({
            tableNum: 1,
            stage: 'Superfinal',
            cycle: 1,
            matchupGame,
            gameId,
            sideA: sfSideA,
            sideB: sfSideB,
            gameIndexZeroBased: rrPairs * 2 + gIdx,
          });
          recordSfScore(played.outcome, played.p1VersionId);
          sfCompleted++;
        }
      }
    }

    await this.completeTournamentWithRetry(tournamentId);
    return {roundRobinGames: rrCompleted, superfinalGames: sfCompleted};
  }
}
