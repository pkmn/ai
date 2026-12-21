import * as fs from 'fs';
import * as path from 'path';
import {Worker} from 'worker_threads';

import type {PRNGSeed} from '@pkmn/sim';

import {SIM_VERSION} from '../db/ladders';
import {root} from '../static/util';

import * as simOps from './sim/ops';
import type {
  BattleEndData,
  ParentMessage,
  RpcRequest,
  WorkerInitData,
  WorkerMessage,
} from './sim/worker';

export type {BattleEndData};

class PushStream implements AsyncIterable<string> {
  private readonly queue: string[] = [];
  private waiter: ((result: IteratorResult<string>) => void) | undefined = undefined;
  private rejectWaiter: ((err: Error) => void) | undefined = undefined;
  private ended = false;
  private error: Error | undefined = undefined;

  push(chunk: string) {
    if (this.ended || this.error) return;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      this.rejectWaiter = undefined;
      resolve({value: chunk, done: false});
      return;
    }
    this.queue.push(chunk);
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      this.rejectWaiter = undefined;
      resolve({value: '', done: true});
    }
  }

  fail(err: Error) {
    if (this.ended || this.error) return;
    this.error = err;
    if (this.rejectWaiter) {
      const reject = this.rejectWaiter;
      this.waiter = undefined;
      this.rejectWaiter = undefined;
      reject(err);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: () => {
        if (this.queue.length > 0) {
          return Promise.resolve({value: this.queue.shift()!, done: false});
        }
        if (this.error) {
          return Promise.reject(this.error);
        }
        if (this.ended) {
          return Promise.resolve({value: undefined as unknown as string, done: true});
        }
        return new Promise<IteratorResult<string>>((resolve, reject) => {
          this.waiter = resolve;
          this.rejectWaiter = reject;
        });
      },
    };
  }
}

export interface BattleStreamsHandle {
  p1: AsyncIterable<string>;
  p2: AsyncIterable<string>;
  omniscient: AsyncIterable<string>;
}

export interface BattleHandle {
  streams: BattleStreamsHandle;
  write(chunk: string): Promise<void>;
  destroy(): Promise<void>;
  getPokemon(slot: 'p1' | 'p2'): unknown[] | undefined;
  getWaveInfo(): {waveId: number; activeSides: number};
  getLog(): string[];
  getEndData(): BattleEndData | undefined;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const RPC_TIMEOUT_MILLIS = 30_000;

interface ActiveBattleState {
  p1: PushStream;
  p2: PushStream;
  omniscient: PushStream;
  p1Pokemon?: unknown[];
  p2Pokemon?: unknown[];
  waveId: number;
  activeSides: number;
  pendingWrites: Map<number, () => void>;
  logLines: string[];
  finalLog?: string[];
  endData?: BattleEndData;
  destroyed: boolean;
}

interface WorkerEntry {
  key: string;
  worker: Worker;
  battles: Map<string, ActiveBattleState>;
  rpcs: Map<number, PendingRpc>;
}

const workers = new Map<string, WorkerEntry>();
let nextBattleId = 1;
let nextRpcId = 1;
let nextWriteId = 1;

function resolvePendingWrites(battle: ActiveBattleState) {
  for (const resolve of battle.pendingWrites.values()) {
    resolve();
  }
  battle.pendingWrites.clear();
}

function resolveWorkerScript(): string {
  const sameDirJs = path.join(__dirname, 'sim', 'worker.js');
  if (fs.existsSync(sameDirJs)) return sameDirJs;
  const builtJs = root('build', 'server', 'sim', 'worker.js');
  if (fs.existsSync(builtJs)) return builtJs;
  throw new Error('Missing compiled server/sim/worker.js; run `npm run compile` first');
}

function updateWorkerRef(entry: WorkerEntry) {
  if (entry.battles.size === 0 && entry.rpcs.size === 0) {
    entry.worker.unref();
  } else {
    entry.worker.ref();
  }
}

function drainWorkerEntry(entry: WorkerEntry, rpcErr: Error, battleErr?: Error) {
  for (const rpc of entry.rpcs.values()) {
    clearTimeout(rpc.timer);
    rpc.reject(rpcErr);
  }
  entry.rpcs.clear();
  for (const battle of entry.battles.values()) {
    resolvePendingWrites(battle);
    if (battleErr) {
      battle.p1.fail(battleErr);
      battle.p2.fail(battleErr);
      battle.omniscient.fail(battleErr);
    } else {
      battle.p1.end();
      battle.p2.end();
      battle.omniscient.end();
    }
  }
  entry.battles.clear();
}

function failEntry(entry: WorkerEntry, err: Error) {
  workers.delete(entry.key);
  drainWorkerEntry(entry, err, err);
}

function getWorker(version: string): WorkerEntry {
  const existing = workers.get(version);
  if (existing) return existing;

  const initData: WorkerInitData = {version};
  const worker = new Worker(resolveWorkerScript(), {workerData: initData});
  const entry: WorkerEntry = {
    key: version,
    worker,
    battles: new Map(),
    rpcs: new Map(),
  };
  workers.set(version, entry);
  updateWorkerRef(entry);

  worker.on('message', (msg: WorkerMessage) => {
    switch (msg.type) {
      case 'battle:chunks': {
        const b = entry.battles.get(msg.battleId);
        if (!b) return;
        for (const item of msg.chunks) {
          if (item.channel === 'omniscient') {
            if (item.p1Pokemon !== undefined) b.p1Pokemon = item.p1Pokemon;
            if (item.p2Pokemon !== undefined) b.p2Pokemon = item.p2Pokemon;
            if (item.chunk) b.logLines.push(...item.chunk.split('\n'));
          } else {
            if (item.waveId !== undefined) b.waveId = item.waveId;
            if (item.activeSides !== undefined && item.activeSides > 0) {
              b.activeSides = item.activeSides;
            }
          }
          b[item.channel].push(item.chunk);
        }
        break;
      }
      case 'battle:wrote': {
        const b = entry.battles.get(msg.battleId);
        if (!b) return;
        const resolveWrite = b.pendingWrites.get(msg.writeId);
        if (resolveWrite) {
          b.pendingWrites.delete(msg.writeId);
          resolveWrite();
        }
        break;
      }
      case 'battle:end': {
        const b = entry.battles.get(msg.battleId);
        if (!b) return;
        if (msg.log.length > 0) b.finalLog = msg.log;
        if (msg.endData) b.endData = msg.endData;
        resolvePendingWrites(b);
        b.p1.end();
        b.p2.end();
        b.omniscient.end();
        entry.battles.delete(msg.battleId);
        updateWorkerRef(entry);
        break;
      }
      case 'battle:error': {
        const b = entry.battles.get(msg.battleId);
        if (!b) return;
        const err = new Error(msg.error);
        resolvePendingWrites(b);
        b.p1.fail(err);
        b.p2.fail(err);
        b.omniscient.fail(err);
        entry.battles.delete(msg.battleId);
        updateWorkerRef(entry);
        break;
      }
      case 'rpc:result': {
        const rpc = entry.rpcs.get(msg.id);
        if (!rpc) return;
        clearTimeout(rpc.timer);
        entry.rpcs.delete(msg.id);
        updateWorkerRef(entry);
        if (msg.error !== undefined) {
          rpc.reject(new Error(msg.error));
        } else {
          rpc.resolve(msg.result);
        }
        break;
      }
    }
  });

  worker.on('error', err => {
    failEntry(entry, err instanceof Error ? err : new Error(String(err)));
  });

  worker.on('exit', code => {
    if (workers.get(version) === entry) {
      failEntry(entry, new Error(`sim-worker (${version}) exited with code ${code}`));
    }
  });

  return entry;
}

function callRpc<T>(
  version: string,
  request: RpcRequest,
  timeoutMillis = RPC_TIMEOUT_MILLIS
): Promise<T> {
  const entry = getWorker(version);
  const id = nextRpcId++;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = entry.rpcs.get(id);
      if (!pending) return;
      const err = new Error(
        `sim-worker (${version}) RPC '${request.method}' timed out after ${timeoutMillis}ms`
      );
      if (workers.get(version) === entry) {
        failEntry(entry, err);
        void entry.worker.terminate().catch(() => {});
      } else {
        entry.rpcs.delete(id);
        updateWorkerRef(entry);
        pending.reject(err);
      }
    }, timeoutMillis);
    timer.unref();
    entry.rpcs.set(id, {
      resolve: value => resolve(value as T),
      reject,
      timer,
    });
    updateWorkerRef(entry);
    const msg: ParentMessage = {type: 'rpc', id, ...request};
    entry.worker.postMessage(msg);
  });
}

export function createBattle(version = SIM_VERSION): BattleHandle {
  const entry = getWorker(version);
  const battleId = `b${nextBattleId++}`;
  const state: ActiveBattleState = {
    p1: new PushStream(),
    p2: new PushStream(),
    omniscient: new PushStream(),
    waveId: 0,
    activeSides: 1,
    pendingWrites: new Map(),
    logLines: [],
    destroyed: false,
  };
  entry.battles.set(battleId, state);
  updateWorkerRef(entry);
  entry.worker.postMessage({type: 'battle:start', battleId} satisfies ParentMessage);

  return {
    streams: {
      p1: state.p1,
      p2: state.p2,
      omniscient: state.omniscient,
    },
    write(chunk: string): Promise<void> {
      if (state.destroyed || !entry.battles.has(battleId)) return Promise.resolve();
      const writeId = nextWriteId++;
      return new Promise<void>(resolve => {
        state.pendingWrites.set(writeId, resolve);
        entry.worker.postMessage(
          {type: 'battle:write', battleId, chunk, writeId} satisfies ParentMessage
        );
      });
    },
    destroy(): Promise<void> {
      if (state.destroyed) return Promise.resolve();
      state.destroyed = true;
      resolvePendingWrites(state);
      state.p1.end();
      state.p2.end();
      state.omniscient.end();
      entry.battles.delete(battleId);
      updateWorkerRef(entry);
      entry.worker.postMessage({type: 'battle:destroy', battleId} satisfies ParentMessage);
      return Promise.resolve();
    },
    getPokemon(slot: 'p1' | 'p2'): unknown[] | undefined {
      return slot === 'p1' ? state.p1Pokemon : state.p2Pokemon;
    },
    getWaveInfo(): {waveId: number; activeSides: number} {
      return {waveId: state.waveId, activeSides: state.activeSides};
    },
    getLog(): string[] {
      return state.finalLog ?? state.logLines;
    },
    getEndData(): BattleEndData | undefined {
      return state.endData;
    },
  };
}

export function resolveArenaFormatId(
  format: string,
  version = SIM_VERSION
): Promise<string> {
  return callRpc<string>(version, {method: 'resolveArenaFormatId', format});
}

export function getTimerSettings(
  format: string,
  version = SIM_VERSION
): Promise<simOps.TimerSettings> {
  return callRpc<simOps.TimerSettings>(version, {method: 'getTimerSettings', format});
}

export function hasFormat(
  format: string,
  version = SIM_VERSION
): Promise<boolean> {
  return callRpc<boolean>(version, {method: 'hasFormat', format});
}

export function sampleRandomPair(
  format: string,
  seed1: PRNGSeed,
  seed2: PRNGSeed,
  version = SIM_VERSION
): Promise<{t1Packed: string; t2Packed: string}> {
  return callRpc<{t1Packed: string; t2Packed: string}>(
    version,
    {method: 'sampleRandomPair', format, seed1, seed2}
  );
}

export function validateTeam(
  format: string,
  packed: string,
  version = SIM_VERSION,
  options?: simOps.ValidateTeamOptions
): Promise<simOps.ValidateTeamResult> {
  return callRpc<simOps.ValidateTeamResult>(
    version,
    {method: 'validateTeam', format, packed, options}
  );
}

export function getWorkerSimVersion(
  version = SIM_VERSION,
  timeoutMillis?: number
): Promise<string> {
  return callRpc<string>(version, {method: 'getVersion'}, timeoutMillis);
}

export function getActiveBattleCount(version?: string): number {
  if (version !== undefined) return workers.get(version)?.battles.size ?? 0;
  let total = 0;
  for (const entry of workers.values()) total += entry.battles.size;
  return total;
}

async function terminateWorkerEntry(entry: WorkerEntry): Promise<void> {
  drainWorkerEntry(entry, new Error('sim workers closed'));
  await entry.worker.terminate();
}

export async function closeWorker(version: string): Promise<void> {
  const entry = workers.get(version);
  if (!entry) return;
  workers.delete(version);
  await terminateWorkerEntry(entry);
}

export async function closeAllWorkers(): Promise<void> {
  const entries = [...workers.values()];
  workers.clear();
  await Promise.all(entries.map(terminateWorkerEntry));
}
