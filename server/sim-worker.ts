import * as fs from 'fs';
import {createRequire} from 'module';
import * as path from 'path';
import {parentPort, workerData} from 'worker_threads';

import type * as simTypes from '@pkmn/sim';

import {root} from '../static/util';

import * as simOps from './sim-ops';

export interface WorkerInitData {
  version: string;
}

export type RpcRequest = {
  method: 'getVersion';
} | {
  method: 'resolveArenaFormatId';
  format: string;
} | {
  method: 'getTimerSettings';
  format: string;
} | {
  method: 'hasFormat';
  format: string;
} | {
  method: 'sampleRandomPair';
  format: string;
  seed1: simTypes.PRNGSeed;
  seed2: simTypes.PRNGSeed;
} | {
  method: 'validateTeam';
  format: string;
  packed: string;
  options?: simOps.ValidateTeamOptions;
};

export type ParentMessage = {
  type: 'battle:start';
  battleId: string;
} | {
  type: 'battle:write';
  battleId: string;
  chunk: string;
  writeId?: number;
} | {
  type: 'battle:destroy';
  battleId: string;
} | ({
  type: 'rpc';
  id: number;
} & RpcRequest);

export interface BattleChunk {
  channel: 'p1' | 'p2' | 'omniscient';
  chunk: string;
  p1Pokemon?: unknown[];
  p2Pokemon?: unknown[];
  waveId?: number;
  activeSides?: number;
}

export interface BattleEndData {
  seed: string;
  turns: number;
  p1team: unknown[];
  p2team: unknown[];
  score: [number, number];
  inputLog: string[];
}

export type WorkerMessage = {
  type: 'battle:chunks';
  battleId: string;
  chunks: BattleChunk[];
} | {
  type: 'battle:wrote';
  battleId: string;
  writeId: number;
} | {
  type: 'battle:end';
  battleId: string;
  log: string[];
  endData?: BattleEndData;
} | {
  type: 'battle:error';
  battleId: string;
  error: string;
} | {
  type: 'rpc:result';
  id: number;
  result?: unknown;
  error?: string;
};

function tryRequire(req: NodeJS.Require, id: string): unknown {
  try {
    return req(id);
  } catch {
    return undefined;
  }
}

function resolveRequireAnchor(version: string): {
  req: NodeJS.Require;
  pkgVersion: string;
} {
  const versionDir = root('sim', version);
  const versionSimPkgPath = path.join(versionDir, 'node_modules', '@pkmn', 'sim', 'package.json');
  const versionPkgPath = path.join(versionDir, 'package.json');
  if (fs.existsSync(versionSimPkgPath)) {
    const anchor = fs.existsSync(versionPkgPath) ? versionPkgPath : versionSimPkgPath;
    const req = createRequire(anchor);
    const pkg = JSON.parse(fs.readFileSync(versionSimPkgPath, 'utf8')) as {version: string};
    return {req, pkgVersion: pkg.version};
  }

  const rootSimPkgPath = root('node_modules', '@pkmn', 'sim', 'package.json');
  let rootPkgVersion: string | undefined;
  if (fs.existsSync(rootSimPkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(rootSimPkgPath, 'utf8')) as {version: string};
    rootPkgVersion = pkg.version;
    if (pkg.version === version) {
      return {req: createRequire(root('package.json')), pkgVersion: pkg.version};
    }
  }

  const foundSuffix = rootPkgVersion ? ` (found ${rootPkgVersion})` : '';
  throw new Error(
    `Cannot find @pkmn/sim version "${version}" (checked ${versionSimPkgPath} and ` +
    `root ${rootSimPkgPath}${foundSuffix})`
  );
}

const init = workerData as WorkerInitData;
const {req: simRequire, pkgVersion} = resolveRequireAnchor(init.version);
const simMod = simRequire('@pkmn/sim') as typeof simTypes;

simOps.configureSimMod(simMod, {
  champions: tryRequire(simRequire, '@pkmn/mods/champions'),
  championsregmb: tryRequire(simRequire, '@pkmn/mods/championsregmb'),
  teamGenerators: (tryRequire(simRequire, '@pkmn/randoms') as {
    TeamGenerators?: unknown;
  } | undefined)?.TeamGenerators,
});

interface ActiveBattle {
  stream: simTypes.BattleStreams.BattleStream;
  writeChain: Promise<void>;
  ended: boolean;
  waveId: number;
  lastRequests: [unknown, unknown];
  sentLogIndex: number;
  pendingChunks: BattleChunk[];
  flushScheduled: boolean;
}

const battles = new Map<string, ActiveBattle>();
const port = parentPort;
if (!port) {
  throw new Error('server/sim-worker must be run as a worker_threads Worker');
}

function post(msg: WorkerMessage) {
  port!.postMessage(msg);
}

// `@pkmn/sim` `BattleStream._write` synchronously pushes the `update` and `sideupdate`
// (`|request|`) chunks for a turn, and `getPlayerStreams` + `pump` drain them in one microtask
// checkpoint. Flushing on `process.nextTick` posts the omniscient update and player requests in
// one atomic `MessagePort` batch so the parent never observes a turn update before player clocks
// enter `handleDecision`.
function flushPendingChunks(battleId: string, active: ActiveBattle) {
  active.flushScheduled = false;
  if (active.pendingChunks.length === 0) return;
  const chunks = active.pendingChunks;
  active.pendingChunks = [];
  post({type: 'battle:chunks', battleId, chunks});
}

function startBattle(battleId: string) {
  const stream = new simMod.BattleStreams.BattleStream();
  const streams = simMod.BattleStreams.getPlayerStreams(stream);
  const active: ActiveBattle = {
    stream,
    writeChain: Promise.resolve(),
    ended: false,
    waveId: 0,
    lastRequests: [undefined, undefined],
    sentLogIndex: 0,
    pendingChunks: [],
    flushScheduled: false,
  };
  battles.set(battleId, active);

  const enqueueChunk = (entry: BattleChunk) => {
    if (active.ended) return;
    active.pendingChunks.push(entry);
    if (!active.flushScheduled) {
      active.flushScheduled = true;
      process.nextTick(() => flushPendingChunks(battleId, active));
    }
  };

  const pump = async (
    channel: 'p1' | 'p2' | 'omniscient',
    iterable: AsyncIterable<string>
  ) => {
    try {
      for await (const chunk of iterable) {
        if (channel === 'omniscient') {
          // `streams.omniscient` is channel `-1`, which strips `|split|pN` directives and keeps
          // only secret exact-HP lines for both sides. Read raw deltas from `stream.battle.log`
          // instead so live spectator streams preserve `|split|pN` for per-side perspective logs.
          const b = stream.battle;
          let rawChunk = chunk;
          if (b && b.log.length > active.sentLogIndex) {
            const end = b.sentLogPos > active.sentLogIndex ? b.sentLogPos : b.log.length;
            rawChunk = b.log.slice(active.sentLogIndex, end).join('\n');
            active.sentLogIndex = end;
          } else if (b && b.log.length > 0 && !chunk.includes('|error|')) {
            continue;
          }
          const p1Pokemon = b?.sides[0]?.getRequestData().pokemon;
          const p2Pokemon = b?.sides[1]?.getRequestData().pokemon;
          enqueueChunk({
            channel,
            chunk: rawChunk,
            p1Pokemon,
            p2Pokemon,
          });
        } else {
          let waveId: number | undefined;
          let activeSides: number | undefined;
          if (chunk.includes('|request|') && stream.battle) {
            const s0Req = stream.battle.sides[0]?.activeRequest;
            const s1Req = stream.battle.sides[1]?.activeRequest;
            if (s0Req !== active.lastRequests[0] || s1Req !== active.lastRequests[1]) {
              active.lastRequests = [s0Req, s1Req];
              active.waveId++;
            }
            waveId = active.waveId;
            activeSides = stream.battle.sides.filter(
              s => s.activeRequest && !('wait' in s.activeRequest && s.activeRequest.wait)
            ).length;
          }
          enqueueChunk({
            channel,
            chunk,
            ...(waveId !== undefined ? {waveId, activeSides} : {}),
          });
        }
      }
    } catch (err) {
      if (!active.ended) {
        flushPendingChunks(battleId, active);
        active.ended = true;
        const msg = err instanceof Error ? err.message : String(err);
        post({type: 'battle:error', battleId, error: msg});
        void Promise.resolve(stream.destroy()).catch(() => undefined);
        battles.delete(battleId);
      }
    }
  };

  void Promise.all([
    pump('p1', streams.p1),
    pump('p2', streams.p2),
    pump('omniscient', streams.omniscient),
  ]).then(() => {
    if (!active.ended) {
      flushPendingChunks(battleId, active);
      active.ended = true;
      const b = stream.battle;
      post({
        type: 'battle:end',
        battleId,
        log: b?.log ? [...b.log] : [],
        ...(b
          ? {
            endData: {
              seed: String(b.prngSeed),
              turns: b.turn,
              p1team: b.sides[0]?.team ? [...b.sides[0].team] : [],
              p2team: b.sides[1]?.team ? [...b.sides[1].team] : [],
              score: [
                b.sides[0]?.pokemonLeft ?? 0,
                b.sides[1]?.pokemonLeft ?? 0,
              ] as [number, number],
              inputLog: [...b.inputLog],
            },
          }
          : {}),
      });
    }
    battles.delete(battleId);
  }).catch(() => {
    battles.delete(battleId);
  });
}

function writeBattle(battleId: string, chunk: string, writeId?: number) {
  const active = battles.get(battleId);
  if (!active) {
    if (writeId !== undefined) post({type: 'battle:wrote', battleId, writeId});
    return;
  }
  active.writeChain = active.writeChain
    .then(async () => {
      if (active.ended) return;
      await active.stream.write(chunk);
      // Yield one macrotask so `pump` flushes all resulting `battle:chunks` messages onto the FIFO
      // `MessagePort` before `battle:wrote` resolves the parent's `battle.write()` call.
      await new Promise<void>(resolve => setImmediate(resolve));
      flushPendingChunks(battleId, active);
    })
    .catch(err => {
      if (!active.ended) {
        flushPendingChunks(battleId, active);
        active.ended = true;
        post({
          type: 'battle:error',
          battleId,
          error: err instanceof Error ? err.message : String(err),
        });
        void Promise.resolve(active.stream.destroy()).catch(() => undefined);
        battles.delete(battleId);
      }
    })
    .finally(() => {
      if (writeId !== undefined) {
        post({type: 'battle:wrote', battleId, writeId});
      }
    });
}

function destroyBattle(battleId: string) {
  const active = battles.get(battleId);
  if (!active) return;
  active.ended = true;
  active.pendingChunks = [];
  void Promise.resolve(active.stream.destroy()).catch(() => undefined);
  battles.delete(battleId);
}

function handleRpc(req: RpcRequest): unknown {
  switch (req.method) {
    case 'getVersion':
      return pkgVersion;
    case 'resolveArenaFormatId':
      return simOps.resolveArenaFormatIdWithSim(simMod, req.format);
    case 'getTimerSettings':
      return simOps.resolveTimerSettingsWithSim(simMod, req.format);
    case 'hasFormat':
      return Boolean(simMod.Dex.formats.get(req.format).exists);
    case 'sampleRandomPair':
      return simOps.sampleRandomPairWithSim(simMod, req.format, req.seed1, req.seed2);
    case 'validateTeam':
      return simOps.validateTeamWithSim(simMod, req.format, req.packed, req.options);
  }
}

port.on('message', (msg: ParentMessage) => {
  switch (msg.type) {
    case 'battle:start':
      startBattle(msg.battleId);
      break;
    case 'battle:write':
      writeBattle(msg.battleId, msg.chunk, msg.writeId);
      break;
    case 'battle:destroy':
      destroyBattle(msg.battleId);
      break;
    case 'rpc':
      try {
        const result = handleRpc(msg);
        post({type: 'rpc:result', id: msg.id, result});
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        post({type: 'rpc:result', id: msg.id, error});
      }
      break;
  }
});
