import {Database} from '../db';
import * as showdown from '../server/showdown';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {'Content-Type': 'application/json'},
  });
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function makeToplist(count: number, startElo = 1700) {
  return Array.from({length: count}, (_, i) => ({
    username: `Player${i + 1}`,
    elo: startElo - i * 2,
    rpr: 1850 - i,
    rprd: 30 + (i % 10),
    gxe: Number((88 - i * 0.1).toFixed(1)),
  }));
}

function seedLifecycleLadders(now: number) {
  const db = new Database(':memory:', {now});
  db.syncLadders(undefined, now - 86_400);
  db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
  db.db.prepare("UPDATE ladders SET status = 'active' WHERE slot = 'rby'").run();
  db.db.prepare("UPDATE ladders SET status = 'settling' WHERE slot = 'adv'").run();
  db.db.prepare("UPDATE ladders SET status = 'archived' WHERE slot = 'sv'").run();
  return {
    db,
    rbyId: db.getLadders().find(l => l.slot === 'rby')!.id,
    advId: db.getLadders().find(l => l.slot === 'adv')!.id,
    svId: db.getLadders().find(l => l.slot === 'sv')!.id,
    randId: db.getLadders().find(l => l.slot === 'rand')!.id,
  };
}

describe('server/showdown', () => {
  test('buildLadderUrl constructs strict https://pokemonshowdown.com/ladder/<id>.json URLs', () => {
    expect(showdown.buildLadderUrl('gen1ou')?.toString()).toBe(
      'https://pokemonshowdown.com/ladder/gen1ou.json'
    );
    expect(showdown.buildLadderUrl('Gen9 Champions VGC 2026 Reg MD')?.toString()).toBe(
      'https://pokemonshowdown.com/ladder/gen9championsvgc2026regmd.json'
    );
    expect(showdown.buildLadderUrl('gen9ou@@@Sleep Clause Mod')?.toString()).toBe(
      'https://pokemonshowdown.com/ladder/gen9ou.json'
    );
    expect(showdown.buildLadderUrl('')).toBeUndefined();
    expect(showdown.buildLadderUrl('...')).toBeUndefined();
  });

  test('parseHumanReferences coerces numeric strings while preserving true 1-based ranks', () => {
    const filler = Array.from({length: 6}, (_, i) => ({
      username: `Player${i + 4}`,
      elo: 1500 - i,
      rpr: 1500 - i,
      rprd: 30,
      gxe: 60,
    }));
    const parsed = showdown.parseHumanReferences('gen1ou', {
      formatid: 'gen1ou',
      format: '[Gen 1] OU',
      toplist: [
        null,
        {username: '', elo: 2000, rpr: 1900, rprd: 25, gxe: 95},
        {username: 'BadNum', elo: 'NaN', rpr: 1800, rprd: 30, gxe: 80},
        ...filler,
        {
          userid: 'spacehunterx',
          username: '  SpaceHunterX  ',
          elo: '1612.23',
          rpr: 1785.9,
          rprd: '32.1',
          gxe: 81.9,
        },
      ],
    });
    expect(parsed).toEqual([{
      rank: 10,
      format: 'gen1ou',
      elo: 1612.23,
      rpr: 1785.9,
      rprd: 32.1,
      gxe: 81.9,
      username: 'SpaceHunterX',
    }]);
  });

  test('parseHumanReferences extracts #1, #10, #100 checkpoints from full toplists', () => {
    const parsed = showdown.parseHumanReferences('gen1ou', {
      toplist: makeToplist(150, 1700),
    });
    expect(parsed.map(r => ({rank: r.rank, username: r.username, elo: r.elo}))).toEqual([
      {rank: 1, username: 'Player1', elo: 1700},
      {rank: 10, username: 'Player10', elo: 1682},
      {rank: 100, username: 'Player100', elo: 1502},
    ]);
  });

  test('parseHumanReferences returns available ranks when toplist has under 100 players', () => {
    const parsed = showdown.parseHumanReferences('gen1ou', {
      toplist: makeToplist(25, 1650),
    });
    expect(parsed.map(r => r.rank)).toEqual([1, 10]);
  });

  test('parseHumanReferences rejects empty or non-object payloads', () => {
    expect(showdown.parseHumanReferences('gen1ou', {toplist: []})).toEqual([]);
    expect(showdown.parseHumanReferences('gen1ou', null)).toEqual([]);
    expect(showdown.parseHumanReferences('gen1ou', {
      toplist: [{username: 'OutOfRange', elo: 1800, rpr: 1800, rprd: 30, gxe: 105}],
    })).toEqual([]);
  });

  test('parseHumanReferences rejects out-of-range PS ratings', () => {
    expect(showdown.parseHumanReferences('gen1ou', {
      toplist: [
        {username: 'TooHighElo', elo: 1e100, rpr: 1800, rprd: 30, gxe: 80},
        {username: 'TooLowElo', elo: 500, rpr: 1800, rprd: 30, gxe: 80},
        {username: 'TooHighRprd', elo: 1800, rpr: 1800, rprd: 999, gxe: 80},
      ],
    })).toEqual([]);
  });

  test('parseHumanReferences strips control or Bidi characters from username', () => {
    expect(showdown.parseHumanReferences('gen1ou', {
      toplist: [{username: '\u0000\u202e\n', elo: 1800, rpr: 1800, rprd: 30, gxe: 80}],
    })).toEqual([]);
    const parsed = showdown.parseHumanReferences('gen1ou', {
      toplist: [
        {username: 'Spoof\r\n\u202eName\u2066', elo: 1800, rpr: 1800, rprd: 30, gxe: 80},
      ],
    });
    expect(parsed[0]?.username).toBe('SpoofName');
  });

  test('parseHumanReferences truncates overly long usernames to 64 chars', () => {
    const parsed = showdown.parseHumanReferences('gen1ou', {
      toplist: [{username: 'x'.repeat(100), elo: 1800, rpr: 1800, rprd: 30, gxe: 80}],
    });
    expect(parsed[0]?.username).toHaveLength(64);
  });

  test('fetchLadderReferences requests exact PS URL with redirect=error', async () => {
    const seen: Array<{url: string; redirect?: RequestRedirect}> = [];
    const fetchImpl: typeof fetch = (input, init) => {
      seen.push({url: urlOf(input), redirect: init?.redirect});
      return Promise.resolve(jsonResponse({
        toplist: [{username: 'SpaceHunterX', elo: 1612, rpr: 1786, rprd: 32, gxe: 81.9}],
      }));
    };
    const ok = await showdown.fetchLadderReferences('gen1ou', fetchImpl);
    expect(ok[0]?.username).toBe('SpaceHunterX');
    expect(seen[0]).toEqual({
      url: 'https://pokemonshowdown.com/ladder/gen1ou.json',
      redirect: 'error',
    });
  });

  test('fetchLadderReferences skips network call for invalid format IDs', async () => {
    let called = false;
    const fetchImpl: typeof fetch = () => {
      called = true;
      return Promise.resolve(jsonResponse({}));
    };
    expect(await showdown.fetchLadderReferences('...', fetchImpl)).toEqual([]);
    expect(called).toBe(false);
  });

  test('fetchLadderReferences returns empty list silently on 404', async () => {
    const fetchImpl: typeof fetch = () => Promise.resolve(jsonResponse({error: 'not found'}, 404));
    expect(await showdown.fetchLadderReferences('gen9expiredformat', fetchImpl)).toEqual([]);
  });

  test('fetchLadderReferences cancels non-OK response streams', async () => {
    let cancelled = false;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('not found'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl: typeof fetch = () => Promise.resolve(new Response(stream, {status: 404}));
    expect(await showdown.fetchLadderReferences('gen1ou', fetchImpl)).toEqual([]);
    expect(cancelled).toBe(true);
  });

  test('fetchLadderReferences warns on unexpected non-404 HTTP status codes', async () => {
    const origWarn = console.warn;
    const warned: string[] = [];
    console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(' ')); };
    try {
      const fetch403: typeof fetch = () => Promise.resolve(jsonResponse({}, 403));
      expect(await showdown.fetchLadderReferences('gen1ou', fetch403)).toEqual([]);
      expect(warned.some(m => m.includes('HTTP 403'))).toBe(true);
    } finally {
      console.warn = origWarn;
    }
  });

  test('fetchLadderReferences rejects responses exceeding MAX_RESPONSE_BYTES', async () => {
    let cancelled = false;
    const chunk = new Uint8Array(512 * 1024).fill(97);
    let sent = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (sent < 6) {
          sent++;
          controller.enqueue(chunk);
        } else {
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl: typeof fetch = () => Promise.resolve(
      new Response(stream, {status: 200, headers: {'Content-Type': 'application/json'}})
    );
    await expect(showdown.fetchLadderReferences('gen1ou', fetchImpl)).rejects.toThrow(/exceeded/);
    expect(cancelled).toBe(true);
  });

  test('syncLadders polls only active or settling ladders', async () => {
    const now = 1_760_000_000;
    const {db, rbyId, advId, svId, randId} = seedLifecycleLadders(now);
    try {
      db.upsertPsLadder({
        ladderId: svId,
        rank: 1,
        format: 'gen9ou',
        elo: 1941,
        rpr: 1875,
        rprd: 42,
        gxe: 87.9,
        username: 'gflowers',
        fetchedAt: now - 3600,
      });
      const fetched: string[] = [];
      const fetchImpl: typeof fetch = input => {
        const url = urlOf(input);
        fetched.push(url);
        if (url.endsWith('/gen1ou.json')) {
          return Promise.resolve(jsonResponse({
            toplist: makeToplist(105, 1612),
          }));
        }
        return Promise.resolve(jsonResponse({
          toplist: [
            {username: 'fullsendcrashout', elo: 1855, rpr: 1785, rprd: 26, gxe: 82.0},
          ],
        }));
      };
      const count = await showdown.syncLadders(db, {fetchImpl, now: () => now});
      expect(count).toBe(2);
      expect(fetched.sort()).toEqual([
        'https://pokemonshowdown.com/ladder/gen1ou.json',
        'https://pokemonshowdown.com/ladder/gen3ou.json',
      ]);
      expect(db.getPsLadders(rbyId).map(r => ({
        rank: r.rank,
        username: r.username,
        fetchedAt: r.fetchedAt,
      }))).toEqual([
        {rank: 1, username: 'Player1', fetchedAt: now},
        {rank: 10, username: 'Player10', fetchedAt: now},
        {rank: 100, username: 'Player100', fetchedAt: now},
      ]);
      expect(db.getPsLadders(advId)).toEqual([
        expect.objectContaining({rank: 1, username: 'fullsendcrashout'}),
      ]);
      expect(db.getPsLadders(svId)[0]?.fetchedAt).toBe(now - 3600);
      expect(db.getPsLadders(randId)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('syncLadders retains cached snapshots during upstream outages', async () => {
    const now = 1_760_000_000;
    const {db, rbyId} = seedLifecycleLadders(now);
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      db.upsertPsLadder({
        ladderId: rbyId,
        rank: 1,
        format: 'gen1ou',
        elo: 1612,
        rpr: 1786,
        rprd: 32,
        gxe: 81.9,
        username: 'SpaceHunterX',
        fetchedAt: now - 3600,
      });
      const count = await showdown.syncLadders(db, {
        fetchImpl: () => Promise.resolve(jsonResponse({}, 503)),
        now: () => now,
      });
      expect(count).toBe(0);
      expect(db.getPsLadders(rbyId)[0]?.fetchedAt).toBe(now - 3600);
    } finally {
      console.warn = origWarn;
      db.close();
    }
  });

  test('syncLadders prunes stale lower ranks when a later poll has fewer players', async () => {
    const now = 1_760_000_000;
    const {db, rbyId} = seedLifecycleLadders(now);
    try {
      db.replacePsLadders(rbyId, [
        {
          rank: 1, format: 'gen1ou', elo: 1612, rpr: 1786, rprd: 32, gxe: 81.9,
          username: 'OldOne', fetchedAt: now - 3600,
        },
        {
          rank: 100, format: 'gen1ou', elo: 1488, rpr: 1712, rprd: 38, gxe: 75.5,
          username: 'OldHundred', fetchedAt: now - 3600,
        },
      ]);
      const fetchImpl: typeof fetch = () => Promise.resolve(jsonResponse({
        toplist: makeToplist(12, 1620),
      }));
      expect(await showdown.syncLadders(db, {fetchImpl, now: () => now})).toBe(2);
      expect(db.getPsLadders(rbyId).map(r => r.rank)).toEqual([1, 10]);
    } finally {
      db.close();
    }
  });

  test('syncLadders deduplicates fetches across ladders sharing a format', async () => {
    const now = 1_760_000_000;
    const {db, rbyId, advId} = seedLifecycleLadders(now);
    try {
      db.db.prepare("UPDATE ladders SET format = 'gen1ou' WHERE id = ?").run(advId);
      let fetches = 0;
      const fetchImpl: typeof fetch = () => {
        fetches++;
        return Promise.resolve(jsonResponse({
          toplist: [{username: 'SpaceHunterX', elo: 1612, rpr: 1786, rprd: 32, gxe: 81.9}],
        }));
      };
      expect(await showdown.syncLadders(db, {fetchImpl, now: () => now})).toBe(2);
      expect(fetches).toBe(1);
      expect(db.getPsLadders(rbyId)[0]?.username).toBe('SpaceHunterX');
      expect(db.getPsLadders(advId)[0]?.username).toBe('SpaceHunterX');
    } finally {
      db.close();
    }
  });

  test('syncLadders continues syncing other formats when one format throws', async () => {
    const now = 1_760_000_000;
    const {db, rbyId, advId} = seedLifecycleLadders(now);
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const fetchImpl: typeof fetch = input => {
        if (urlOf(input).endsWith('/gen1ou.json')) {
          return Promise.reject(Object.assign(new Error('network down'), {connectivity: true}));
        }
        return Promise.resolve(jsonResponse({
          toplist: [{username: 'fullsendcrashout', elo: 1855, rpr: 1785, rprd: 26, gxe: 82.0}],
        }));
      };
      expect(await showdown.syncLadders(db, {fetchImpl, now: () => now})).toBe(1);
      expect(db.getPsLadders(rbyId)).toEqual([]);
      expect(db.getPsLadders(advId)[0]?.username).toBe('fullsendcrashout');
    } finally {
      console.warn = origWarn;
      db.close();
    }
  });

  test('syncLadders does not overwrite a ladder archived mid-poll', async () => {
    const now = 1_760_000_000;
    const db = new Database(':memory:', {now});
    try {
      db.syncLadders(undefined, now - 86_400);
      const rby = db.getLadders().find(l => l.slot === 'rby')!;
      db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
      db.upsertPsLadder({
        ladderId: rby.id,
        rank: 1,
        format: 'gen1ou',
        elo: 1612,
        rpr: 1786,
        rprd: 32,
        gxe: 81.9,
        username: 'FrozenChampion',
        fetchedAt: now - 3600,
      });
      const fetchImpl: typeof fetch = () => {
        db.db.prepare("UPDATE ladders SET status = 'archived' WHERE id = ?").run(rby.id);
        return Promise.resolve(jsonResponse({
          toplist: [{username: 'PostArchive', elo: 1700, rpr: 1850, rprd: 30, gxe: 85.0}],
        }));
      };
      expect(await showdown.syncLadders(db, {fetchImpl, now: () => now})).toBe(0);
      expect(db.getPsLadders(rby.id)[0]?.username).toBe('FrozenChampion');
    } finally {
      db.close();
    }
  });

  test('startSync stays idle outside production unless explicitly enabled', async () => {
    const db = new Database(':memory:', {now: 1_760_000_000});
    let calls = 0;
    try {
      db.syncLadders(undefined, 1_760_000_000);
      const rby = db.getLadders().find(l => l.slot === 'rby')!;
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
      const handle = showdown.startSync(db, {
        fetchImpl: () => {
          calls++;
          return Promise.resolve(jsonResponse({
            toplist: [{username: 'SpaceHunterX', elo: 1612, rpr: 1786, rprd: 32, gxe: 81.9}],
          }));
        },
      });
      await Promise.resolve();
      expect(calls).toBe(0);
      handle.stop();
      expect(await handle.syncNow()).toBe(0);
    } finally {
      db.close();
    }
  });

  test('startSync runs initial poll when enabled while deduplicating overlap', async () => {
    const db = new Database(':memory:', {now: 1_760_000_000});
    try {
      db.syncLadders(undefined, 1_760_000_000);
      const rby = db.getLadders().find(l => l.slot === 'rby')!;
      db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
      db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
      let calls = 0;
      let release!: () => void;
      const started = new Promise<void>(resolve => { release = resolve; });
      let resolveRes!: (res: Response) => void;
      const fetchImpl: typeof fetch = () => {
        calls++;
        release();
        return new Promise<Response>(resolve => { resolveRes = resolve; });
      };
      const handle = showdown.startSync(db, {enabled: true, fetchImpl});
      try {
        await started;
        expect(await handle.syncNow()).toBe(0);
        expect(calls).toBe(1);
        resolveRes(jsonResponse({
          toplist: [{username: 'SpaceHunterX', elo: 1612, rpr: 1786, rprd: 32, gxe: 81.9}],
        }));
      } finally {
        handle.stop();
      }
    } finally {
      db.close();
    }
  });

  test('startSync.stop aborts in-flight fetches without writing to a closed database', async () => {
    const db = new Database(':memory:', {now: 1_760_000_000});
    db.syncLadders(undefined, 1_760_000_000);
    const rby = db.getLadders().find(l => l.slot === 'rby')!;
    db.db.prepare("UPDATE ladders SET status = 'upcoming'").run();
    db.db.prepare("UPDATE ladders SET status = 'active' WHERE id = ?").run(rby.id);
    let aborted = false;
    let releaseFetch!: () => void;
    const fetchStarted = new Promise<void>(resolve => { releaseFetch = resolve; });
    let resolveResponse!: (res: Response) => void;
    const fetchImpl: typeof fetch = (_input, init) => {
      releaseFetch();
      init?.signal?.addEventListener('abort', () => { aborted = true; });
      return new Promise<Response>(resolve => { resolveResponse = resolve; });
    };
    const handle = showdown.startSync(db, {enabled: false, fetchImpl});
    const pending = handle.syncNow();
    await fetchStarted;
    handle.stop();
    db.close();
    resolveResponse(jsonResponse({
      toplist: [{username: 'SpaceHunterX', elo: 1612, rpr: 1786, rprd: 32, gxe: 81.9}],
    }));
    expect(await pending).toBe(0);
    expect(aborted).toBe(true);
  });
});
