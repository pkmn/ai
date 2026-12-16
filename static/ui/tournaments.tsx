import type * as db from '../../db';
import type * as arena from '../../server/arena';
import {Child, Html} from '../dom';

import {BattleGameCard} from './battles';
import * as fmt from './format';

export interface PackedTeamSet {
  name: string;
  species: string;
  item?: string;
  ability?: string;
  moves: string[];
  nature?: string;
  evs?: string;
  gender?: string;
  ivs?: string;
  shiny?: boolean;
  level?: number;
  teraType?: string;
}

const EV_STAT_NAMES = ['HP', 'Atk', 'Def', 'SpA', 'SpD', 'Spe'] as const;

export function parsePackedTeamSpecies(packed?: string): string[] {
  if (!packed?.trim()) return [];
  const out: string[] = [];
  for (const chunk of packed.split(']')) {
    if (!chunk.trim()) continue;
    const fields = chunk.split('|');
    const species = fields[1]?.trim() || fields[0]?.trim() || '';
    if (species) out.push(species);
  }
  return out;
}

export function parsePackedSpread(
  rawSpread: string | undefined,
  defaultVal: number
): string | undefined {
  if (!rawSpread?.trim()) return undefined;
  const parts = rawSpread.split(',');
  const out: string[] = [];
  for (let i = 0; i < EV_STAT_NAMES.length; i++) {
    const tok = parts[i]?.trim();
    if (!tok) continue;
    const num = Number(tok);
    if (!Number.isFinite(num) || num === defaultVal) continue;
    out.push(`${num} ${EV_STAT_NAMES[i]}`);
  }
  return out.length > 0 ? out.join(' / ') : undefined;
}

export function parsePackedTeamSetsRaw(packed?: string): PackedTeamSet[] {
  if (!packed?.trim()) return [];
  const out: PackedTeamSet[] = [];
  for (const chunk of packed.split(']')) {
    if (!chunk.trim()) continue;
    const f = chunk.split('|');
    const nick = f[0]?.trim() || '';
    const species = f[1]?.trim() || nick;
    if (!species) continue;
    const item = f[2]?.trim() || undefined;
    const ability = f[3]?.trim() || undefined;
    const moves = (f[4] ?? '')
      .split(',')
      .map(m => m.trim())
      .filter(Boolean);
    const nature = f[5]?.trim() || undefined;
    const evs = parsePackedSpread(f[6], 0);
    const gender = f[7]?.trim() || undefined;
    const ivs = parsePackedSpread(f[8], 31);
    const shiny = f[9]?.trim() === 'S' ? true : undefined;
    const levelRaw = f[10]?.trim();
    const levelNum = levelRaw ? Number(levelRaw) : undefined;
    const level = levelNum !== undefined && Number.isInteger(levelNum) && levelNum > 0
      ? levelNum
      : undefined;
    const extra = (f[11] ?? '').split(',');
    const teraType = extra[5]?.trim() || undefined;
    out.push({
      name: nick || species,
      species,
      ...(item ? {item} : {}),
      ...(ability ? {ability} : {}),
      moves,
      ...(nature ? {nature} : {}),
      ...(evs ? {evs} : {}),
      ...(gender ? {gender} : {}),
      ...(ivs ? {ivs} : {}),
      ...(shiny ? {shiny} : {}),
      ...(level !== undefined ? {level} : {}),
      ...(teraType ? {teraType} : {}),
    });
  }
  return out;
}

export function formatPokepaste(sets: readonly PackedTeamSet[]): string {
  return sets.map(s => {
    const head =
      (s.name !== s.species ? `${s.name} (${s.species})` : s.species) +
      (s.gender ? ` (${s.gender})` : '') +
      (s.item ? ` @ ${s.item}` : '');
    const lines = [head];
    if (s.ability) lines.push(`Ability: ${s.ability}`);
    if (s.level !== undefined) lines.push(`Level: ${s.level}`);
    if (s.shiny) lines.push('Shiny: Yes');
    if (s.teraType) lines.push(`Tera Type: ${s.teraType}`);
    if (s.evs) lines.push(`EVs: ${s.evs}`);
    if (s.nature) lines.push(`${s.nature} Nature`);
    if (s.ivs) lines.push(`IVs: ${s.ivs}`);
    for (const mv of s.moves) lines.push(`- ${mv}`);
    return lines.join('\n');
  }).join('\n\n');
}

export function renderTeamSheetNode(ownerName: string, packed: string): Child {
  const sets = parsePackedTeamSetsRaw(packed);
  if (sets.length === 0) return undefined;
  const paste = formatPokepaste(sets);
  return (
    <>
      <div className='team-sheet-head'>
        <strong>{ownerName} — Team</strong>
        <span className='team-sheet-actions'>
          <button
            type='button'
            className='pager-btn copy-pokepaste-btn'
            data-pokepaste={paste}
          >
            Copy Team
          </button>
          <button type='button' className='link-btn close-team-sheet-btn'>Close</button>
        </span>
      </div>
      <div className='team-sheet-grid'>
        {sets.slice(0, 6).map(s => {
          const title =
            (s.name !== s.species ? `${s.name} (${s.species})` : s.species) +
            (s.gender ? ` (${s.gender})` : '') +
            (s.shiny ? ' ★' : '') +
            (s.level !== undefined ? ` · Lv. ${s.level}` : '');
          const meta = [
            s.item ? `@ ${s.item}` : '',
            s.ability ?? '',
            s.teraType ? `Tera ${s.teraType}` : '',
          ].filter(Boolean);
          const spread = [
            s.nature ? `${s.nature} Nature` : '',
            s.evs ? `EVs: ${s.evs}` : '',
            s.ivs ? `IVs: ${s.ivs}` : '',
          ].filter(Boolean);
          return (
            <div className='team-sheet-card'>
              <div className='team-sheet-mon'>{title}</div>
              {meta.length > 0 && <div className='team-sheet-meta'>{meta.join(' · ')}</div>}
              {spread.length > 0 && <div className='team-sheet-meta'>{spread.join(' · ')}</div>}
              {s.moves.length > 0 && (
                <div className='team-sheet-moves'>{s.moves.join(' / ')}</div>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

export function renderPartyMinisprites(
  packed?: string,
  opts?: {
    ownerName?: string;
    scope?: 'live' | 'row';
    slot?: 'p1' | 'p2';
    table?: number;
    humanize?: (rawPacked: string) => string;
  }
): Child {
  const speciesList = parsePackedTeamSpecies(packed);
  if (speciesList.length === 0) return undefined;
  if (opts?.ownerName && packed) {
    return (
      <button
        type='button'
        className='party-minisprites party-minisprites-btn'
        data-team-packed={opts.humanize ? opts.humanize(packed) : packed}
        data-team-owner={opts.ownerName}
        data-team-scope={opts.scope ?? 'row'}
        data-team-slot={opts.slot}
        data-team-table={opts.table !== undefined ? String(opts.table) : undefined}
        aria-expanded='false'
        title={`Inspect ${opts.ownerName} full team`}
      >
        {fmt.renderSpeciesMinispriteNodes(speciesList)}
      </button>
    );
  }
  return fmt.renderSpeciesMinisprites(speciesList);
}

export function formatClockMmSs(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

export function parseLatestTurnFromLines(lines?: readonly string[]): number | undefined {
  if (!lines || lines.length === 0) return undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.startsWith('|turn|')) {
      const n = Number(line.slice(6).trim());
      if (Number.isInteger(n) && n >= 0) return n;
    }
  }
  return undefined;
}

export function findLiveTableForEntrant(
  liveTables: readonly arena.BroadcastTable[],
  slug: string,
  name: string
): arena.BroadcastTable | undefined {
  return liveTables.find(tb => (
    tb.p1?.slug === slug ||
    tb.p2?.slug === slug ||
    tb.p1?.name === name ||
    tb.p2?.name === name
  ));
}

export function findLiveTableForPair(
  liveTables: readonly arena.BroadcastTable[],
  a: {slug: string; name: string},
  b: {slug: string; name: string}
): arena.BroadcastTable | undefined {
  return liveTables.find(tb => {
    if (!tb.p1 || !tb.p2) return false;
    const p1MatchesA = tb.p1.slug === a.slug || tb.p1.name === a.name;
    const p2MatchesB = tb.p2.slug === b.slug || tb.p2.name === b.name;
    if (p1MatchesA && p2MatchesB) return true;
    const p1MatchesB = tb.p1.slug === b.slug || tb.p1.name === b.name;
    const p2MatchesA = tb.p2.slug === a.slug || tb.p2.name === a.name;
    return p1MatchesB && p2MatchesA;
  });
}

export type QualificationStatus = 'clinched' | 'eliminated' | 'contending';

export interface RoundRobinQualification {
  versionId: number;
  played: number;
  remaining: number;
  maxPossible: number;
  status: QualificationStatus;
  neededToClinch?: number;
}

export interface QualEntrantInput {
  versionId: number;
  points: number;
}

export interface QualPairInput {
  lowVersionId: number;
  highVersionId: number;
  lowWins: number;
  highWins: number;
  ties: number;
}

export function computeRoundRobinQualification(
  entrants: readonly QualEntrantInput[],
  rrPairs: readonly QualPairInput[],
  gamesPerMatchup: number,
  sfParticipants?: ReadonlySet<number>
): Map<number, RoundRobinQualification> {
  const out = new Map<number, RoundRobinQualification>();
  const n = entrants.length;
  if (n < 2) return out;

  const playedByVer = new Map<number, number>();
  for (const p of rrPairs) {
    const tot = p.lowWins + p.highWins + p.ties;
    playedByVer.set(p.lowVersionId, (playedByVer.get(p.lowVersionId) ?? 0) + tot);
    playedByVer.set(p.highVersionId, (playedByVer.get(p.highVersionId) ?? 0) + tot);
  }
  const totalPerEntrant = (n - 1) * gamesPerMatchup;
  const rows = entrants.map(e => {
    const played = playedByVer.get(e.versionId) ?? 0;
    const remaining = Math.max(0, totalPerEntrant - played);
    return {
      versionId: e.versionId,
      points: e.points,
      played,
      remaining,
      maxPossible: e.points + remaining,
    };
  });

  if (sfParticipants && sfParticipants.size > 0) {
    for (const r of rows) {
      out.set(r.versionId, {
        versionId: r.versionId,
        played: r.played,
        remaining: r.remaining,
        maxPossible: r.maxPossible,
        status: sfParticipants.has(r.versionId) ? 'clinched' : 'eliminated',
      });
    }
    return out;
  }

  if (n <= 2) {
    for (const r of rows) {
      out.set(r.versionId, {
        versionId: r.versionId,
        played: r.played,
        remaining: r.remaining,
        maxPossible: r.maxPossible,
        status: 'clinched',
      });
    }
    return out;
  }

  for (const r of rows) {
    const otherMaxes = rows
      .filter(o => o.versionId !== r.versionId)
      .map(o => o.maxPossible)
      .sort((a, b) => b - a);
    const otherPts = rows
      .filter(o => o.versionId !== r.versionId)
      .map(o => o.points)
      .sort((a, b) => b - a);
    // Strict Top-2 clinch: at most 1 rival can reach `r.points` (so `r.points > 2nd-highest other
    // ceiling`). Strict elimination: at least 2 rivals already strictly exceed `r.maxPossible`.
    const secondOtherMax = otherMaxes[1] ?? 0;
    const secondOtherPts = otherPts[1] ?? 0;
    if (r.points > secondOtherMax) {
      out.set(r.versionId, {
        versionId: r.versionId,
        played: r.played,
        remaining: r.remaining,
        maxPossible: r.maxPossible,
        status: 'clinched',
      });
    } else if (r.maxPossible < secondOtherPts) {
      out.set(r.versionId, {
        versionId: r.versionId,
        played: r.played,
        remaining: r.remaining,
        maxPossible: r.maxPossible,
        status: 'eliminated',
      });
    } else {
      const rawNeeded = Math.max(0.5, secondOtherMax - r.points + 0.5);
      const neededToClinch = rawNeeded <= r.remaining ? rawNeeded : undefined;
      out.set(r.versionId, {
        versionId: r.versionId,
        played: r.played,
        remaining: r.remaining,
        maxPossible: r.maxPossible,
        status: 'contending',
        ...(neededToClinch !== undefined ? {neededToClinch} : {}),
      });
    }
  }
  return out;
}

export function renderClockSide(opts: {
  slot: 'p1' | 'p2';
  clock: arena.BroadcastClock & {team?: string};
  startingBankSeconds: number;
  maxTurnSeconds: number;
  committed?: boolean;
  bankSecondsOverride?: number;
  humanize?: (packed: string) => string;
}): Html {
  const {
    slot,
    clock,
    startingBankSeconds,
    maxTurnSeconds,
    committed = false,
    bankSecondsOverride,
    humanize,
  } = opts;
  const bankSeconds = bankSecondsOverride ?? clock.bankSeconds;
  const pillCls = clock.thinking
    ? 'clock-pill thinking'
    : committed
      ? 'clock-pill committed'
      : 'clock-pill';
  const timeCls = clock.thinking ? 'clock-time yes' : 'clock-time';
  const incLabel = clock.incrementSeconds > 0
    ? `+${clock.incrementSeconds}s/turn`
    : `${maxTurnSeconds}s/turn`;
  const subText = clock.thinking
    ? 'thinking…'
    : committed
      ? 'committed'
      : incLabel;
  const rem = Math.round(bankSeconds);
  const bankTip = `${rem}s remaining in ${startingBankSeconds}s bank`;
  const tip = clock.thinking
    ? `${bankTip} (currently thinking)`
    : committed
      ? `${bankTip} (choice committed, waiting for opponent)`
      : `${bankTip} (${incLabel})`;
  const teamBtn = renderPartyMinisprites(clock.team, {
    ownerName: clock.name,
    scope: 'live',
    slot,
    humanize,
  });
  return (
    <div className='clock-side' id={`clock-side-${slot}`}>
      <span>
        <tt>{slot.toUpperCase()}</tt> <strong id={`clock-name-${slot}`}>{clock.name}</strong>
      </span>
      {teamBtn}
      <span className={pillCls} id={`clock-pill-${slot}`} title={tip}>
        <span className={timeCls} id={`clock-${slot}`}>{formatClockMmSs(bankSeconds)}</span>
        <span className='clock-sub' id={`clock-sub-${slot}`}>{subText}</span>
      </span>
    </div>
  );
}

export function renderTableNavNode(
  tournamentId: string,
  tables: readonly arena.BroadcastTable[],
  selectedTable: number
): Child {
  if (tables.length === 0) return undefined;
  return (
    <nav className='subnav' aria-label='Broadcast table'>
      <ul>
        {tables.map((tb, idx) => {
          const tbId = `tb-${tournamentId}-${tb.table}`;
          return [
            idx > 0 && ' — ',
            <li>
              <input
                type='radio'
                name={`table-${tournamentId}`}
                id={tbId}
                value={tb.table}
                data-table-num={tb.table}
                checked={tb.table === selectedTable}
              />
              <label htmlFor={tbId}>
                {tb.label}
                {tb.idle && <> <span className='muted'>(idle)</span></>}
              </label>
            </li>,
          ];
        })}
      </ul>
    </nav>
  );
}

export function renderSeriesRightHtml(
  tb: arena.BroadcastTable | undefined,
  liveTables: readonly arena.BroadcastTable[]
): string {
  const base = tb?.seriesRightHtml || '<span class="muted">—</span>';
  if (tb && (tb.idle || tb.live === false)) {
    const other = liveTables.find(x => x.table !== tb.table);
    if (other) {
      return `${base} · ${String(
        <a href='#live' data-live-table={other.table}>
          Watch T{other.table}
        </a>
      )}`;
    }
  }
  return base;
}

export interface TournamentStandingDisplay {
  versionId: number;
  rank?: number;
  seed?: number;
  slug: string;
  name: string;
  version: string;
  elo: number;
  ci95: number;
  wins: number;
  ties: number;
  losses: number;
  points: number;
  sonnebornBerger: number;
  submittedAt?: number;
}

export interface TournamentCrosstablePairDisplay {
  stage: db.TournamentGameStage;
  lowVersionId: number;
  highVersionId: number;
  lowWins: number;
  highWins: number;
  ties: number;
}

export function renderStandingsBodyInner(opts: {
  status: db.TournamentStatus;
  bestOf: number;
  gamesPerMatchup: number;
  standings: readonly TournamentStandingDisplay[];
  hasSuperfinal: boolean;
  qualification: ReadonlyMap<number, RoundRobinQualification>;
  liveTables: readonly arena.BroadcastTable[];
  resolveHref: fmt.AgentHrefResolver;
  page?: number;
  pageSize?: number;
}): Child {
  const {
    status,
    bestOf,
    gamesPerMatchup,
    standings,
    hasSuperfinal,
    qualification,
    liveTables,
    resolveHref,
    page = 1,
    pageSize = fmt.TABLE_PAGE_SIZE,
  } = opts;
  if (standings.length === 0) {
    return <p className='empty-state muted'>No entrants registered yet.</p>;
  }
  const totalPages = Math.max(1, Math.ceil(standings.length / pageSize));
  const curPage = Math.min(Math.max(1, page), totalPages);
  const start = (curPage - 1) * pageSize;

  if (status === 'scheduled') {
    const ordered = [...standings].sort(
      (a, b) => (a.submittedAt ?? 0) - (b.submittedAt ?? 0) ||
        (a.seed ?? a.rank ?? 0) - (b.seed ?? b.rank ?? 0)
    );
    return (
      <fmt.PaginatedTable
        head={(
          <tr>
            <th>#</th>
            <th>Agent</th>
            <th className='num'>Submitted</th>
          </tr>
        )}
        pager={{
          id: 'standings-pager',
          label: 'Entrants pagination',
          total: ordered.length,
          singular: 'entrant',
          plural: 'entrants',
          pageSize,
        }}
      >
        {ordered.map((e, idx) => {
          const href = resolveHref(e.slug, e.name, undefined, e.version);
          const hidden = idx < start || idx >= start + pageSize;
          return (
            <tr className={hidden ? 'hide' : undefined}>
              <td><strong>{idx + 1}</strong></td>
              <td>
                {fmt.renderAgentLink(e.name, href, true)}{' '}
                <code className='muted'>{e.version}</code>
              </td>
              <td className='num muted'>
                {e.submittedAt !== undefined && e.submittedAt > 0 ? (
                  <fmt.Time
                    epoch={e.submittedAt}
                    format='date'
                    title={[{prefix: 'Submitted ', epoch: e.submittedAt}]}
                  />
                ) : '—'}
              </td>
            </tr>
          );
        })}
      </fmt.PaginatedTable>
    );
  }

  const isMultiGame = bestOf > 1;
  const unitPlural = isMultiGame ? 'matches' : 'games';
  const maxRrGames = Math.max(1, (standings.length - 1) * gamesPerMatchup);
  const ptsTitle =
    `Round-Robin points out of ${maxRrGames} ${unitPlural} (+1.0 per win, +0.5 per tie)`;
  const wtlTitle = isMultiGame
    ? `Best-of-${bestOf} match Wins – Ties – Losses`
    : 'Standalone individual game Wins – Ties – Losses';
  const showQualCol = status === 'running' && standings.length > 2;

  return (
    <fmt.PaginatedTable
      head={(
        <tr>
          <th>#</th>
          <th>Agent</th>
          <th className='num' title='Tournament MAP Elo ± 95% CI'>Elo</th>
          <th className='num' title={wtlTitle}>W–T–L</th>
          <th className='num' title={ptsTitle}>Points</th>
          <th className='num' title='Sonneborn-Berger tiebreak score'>S–B</th>
          {showQualCol && (
            <th className='num' title='Mathematical Top-2 Superfinal qualification status'>
              Qualification
            </th>
          )}
        </tr>
      )}
      pager={{
        id: 'standings-pager',
        label: 'Standings pagination',
        total: standings.length,
        singular: 'entrant',
        plural: 'entrants',
        pageSize,
      }}
    >
      {standings.map((e, idx) => {
        const rankNum = e.rank ?? idx + 1;
        const href = resolveHref(e.slug, e.name, undefined, e.version);
        const liveTb = findLiveTableForEntrant(liveTables, e.slug, e.name);
        const elo = Math.round(e.elo);
        const ci = Math.round(e.ci95);
        const ptsStr = e.points.toFixed(1);
        const sbStr = Math.round(e.sonnebornBerger).toLocaleString('en-US');
        const qual = qualification.get(e.versionId);
        const isElim = showQualCol && qual?.status === 'eliminated';
        const rowClasses: string[] = [];
        if (isElim) rowClasses.push('secondary');
        if (idx < start || idx >= start + pageSize) rowClasses.push('hide');

        let qualNode: Child;
        let qualTip: string | undefined;
        if (qual?.status === 'clinched') {
          qualNode = <span className='yes'>✓ SF</span>;
          qualTip = `Clinched Top-2 Superfinal (${ptsStr} pts)`;
        } else if (qual?.status === 'eliminated') {
          qualNode = <span className='muted'>✕</span>;
          qualTip = `Eliminated — max possible ${qual.maxPossible.toFixed(1)} pts`;
        } else if (qual?.neededToClinch !== undefined) {
          qualNode = <span className='muted'>+{qual.neededToClinch.toFixed(1)}</span>;
          qualTip =
            `Max ${qual.maxPossible.toFixed(1)} pts · needs +` +
            `${qual.neededToClinch.toFixed(1)} to clinch Top 2`;
        } else if (qual) {
          qualNode = <span className='muted'>—</span>;
          qualTip = `Max possible ${qual.maxPossible.toFixed(1)} pts (tiebreak dependent)`;
        }

        return (
          <tr className={rowClasses.length > 0 ? rowClasses.join(' ') : undefined}>
            <td>
              <strong>{rankNum}</strong>
              {hasSuperfinal && rankNum <= 2 && <> <span className='muted'>SF</span></>}
            </td>
            <td>
              {fmt.renderAgentLink(e.name, href, !isElim)}{' '}
              <code className='muted'>{e.version}</code>
              {liveTb && (
                <>
                  {' '}
                  <a
                    href='#live'
                    className='live-pill'
                    data-live-table={liveTb.table}
                    title={`Spectate live on ${liveTb.label}`}
                  >
                    {'\u25cf'} T{liveTb.table}
                  </a>
                </>
              )}
            </td>
            <td className='num'>
              {!isElim ? <strong>{elo}</strong> : elo}{' '}
              <span className='muted'>±{ci}</span>
            </td>
            <td className='num'>{e.wins}–{e.ties}–{e.losses}</td>
            <td
              className='num'
              title={qual ? `Max possible: ${qual.maxPossible.toFixed(1)}` : undefined}
            >
              {!isElim ? <strong>{ptsStr}</strong> : ptsStr}{' '}
              <span className='muted'>/ {maxRrGames}</span>
            </td>
            <td className='num'>{sbStr}</td>
            {showQualCol && <td className='num' title={qualTip}>{qualNode}</td>}
          </tr>
        );
      })}
    </fmt.PaginatedTable>
  );
}

export function renderCrosstableBodyInner(opts: {
  bestOf?: number;
  entrants: ReadonlyArray<{versionId: number; slug: string; name: string; version: string}>;
  pairs: readonly TournamentCrosstablePairDisplay[];
  liveTables: readonly arena.BroadcastTable[];
  resolveHref: fmt.AgentHrefResolver;
}): {node: Child; isEmpty: boolean} {
  const {bestOf, entrants, pairs, liveTables, resolveHref} = opts;
  const unitPlural = (bestOf ?? 1) > 1 ? 'matches' : 'games';
  const rrPairs = pairs.filter(p => p.stage !== 'Superfinal');
  const rrLiveTables = liveTables.filter(tb => tb.stage !== 'Superfinal');
  if (entrants.length < 2 || (rrPairs.length === 0 && rrLiveTables.length === 0)) {
    return {
      isEmpty: true,
      node: <p className='empty-state muted'>No round-robin {unitPlural} completed yet.</p>,
    };
  }

  const pairMap = new Map<string, TournamentCrosstablePairDisplay>();
  for (const p of rrPairs) {
    pairMap.set(`${p.lowVersionId}:${p.highVersionId}`, p);
  }

  return {
    isEmpty: false,
    node: (
      <div className='table-wrap'>
        <table className='matrix'>
          <thead>
            <tr>
              <th>{'\u00a0'}</th>
              {entrants.map(e => <th>{e.name}</th>)}
            </tr>
          </thead>
          <tbody>
            {entrants.map(rowEnt => {
              const rowHref = resolveHref(rowEnt.slug, rowEnt.name, undefined, rowEnt.version);
              return (
                <tr>
                  <td>
                    {fmt.renderAgentLink(rowEnt.name, rowHref, true)}{' '}
                    <code className='muted'>{rowEnt.version}</code>
                  </td>
                  {entrants.map(colEnt => {
                    if (rowEnt.versionId === colEnt.versionId) {
                      return <td className='diag'>—</td>;
                    }
                    const liveTb = findLiveTableForPair(
                      rrLiveTables,
                      {slug: rowEnt.slug, name: rowEnt.name},
                      {slug: colEnt.slug, name: colEnt.name}
                    );
                    const livePill = liveTb ? (
                      <a
                        href='#live'
                        className='live-pill'
                        data-live-table={liveTb.table}
                        title={`Spectate live on ${liveTb.label}`}
                      >
                        {'\u25cf'} T{liveTb.table}
                      </a>
                    ) : undefined;

                    const lowId = Math.min(rowEnt.versionId, colEnt.versionId);
                    const highId = Math.max(rowEnt.versionId, colEnt.versionId);
                    const pair = pairMap.get(`${lowId}:${highId}`);
                    const isLow = rowEnt.versionId === lowId;
                    const wins = pair ? (isLow ? pair.lowWins : pair.highWins) : 0;
                    const losses = pair ? (isLow ? pair.highWins : pair.lowWins) : 0;
                    const ties = pair ? pair.ties : 0;
                    const total = wins + losses + ties;

                    if (total === 0) {
                      return livePill
                        ? <td className='center'>{livePill}</td>
                        : <td className='muted'>—</td>;
                    }

                    const pts = wins + 0.5 * ties;
                    const scorePct = (pts / total) * 100;
                    const scoreStr = `${scorePct.toFixed(1)}%`;
                    const cls = fmt.heatmapClass(scorePct) || undefined;
                    const tip = `${pts.toFixed(1)} / ${total} pts`;

                    return (
                      <td className={cls} title={tip}>
                        {scorePct > 50 ? <strong>{scoreStr}</strong> : scoreStr}
                        <span className='sub'>
                          {wins}–{ties}–{losses}
                          {livePill && <> · {livePill}</>}
                        </span>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    ),
  };
}

export interface TournamentGameDisplay {
  id: string;
  stage: db.TournamentGameStage;
  cycle: number;
  matchupGame: number;
  p1: {slug: string; name: string; version?: string; team?: string};
  p2: {slug: string; name: string; version?: string; team?: string};
  outcome?: 'W' | 'L' | 'T';
  completedAt?: number;
  preemptions: number;
  logHref?: string;
  games: ReadonlyArray<{
    gameNumber: number;
    outcome?: 'W' | 'L' | 'T';
    turns?: number;
    endReason?: string;
    logHref?: string;
    p1: db.TournamentGamePlayerStats;
    p2: db.TournamentGamePlayerStats;
  }>;
}

export function renderTournamentResultNode(
  g: Pick<TournamentGameDisplay, 'outcome' | 'games'>,
  bestOf = 1
): {p1Won: boolean; p2Won: boolean; node: Child} {
  const p1Won = g.outcome === 'W';
  const p2Won = g.outcome === 'L';
  if (bestOf > 1 || g.games.length > 1) {
    let s1 = 0;
    let s2 = 0;
    for (const gm of g.games) {
      if (gm.outcome === 'W') {
        s1 += 1;
      } else if (gm.outcome === 'L') {
        s2 += 1;
      } else if (gm.outcome === 'T') {
        s1 += 0.5;
        s2 += 0.5;
      }
    }
    const fmtScore = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
    const s1Str = fmtScore(s1);
    const s2Str = fmtScore(s2);
    const node = p1Won
      ? <><strong>{s1Str}</strong>–{s2Str}</>
      : p2Won
        ? <>{s1Str}–<strong>{s2Str}</strong></>
        : `${s1Str}–${s2Str}`;
    return {p1Won, p2Won, node};
  }
  const node = p1Won
    ? <><strong>1</strong>–0</>
    : p2Won
      ? <>0–<strong>1</strong></>
      : '½–½';
  return {p1Won, p2Won, node};
}

export function renderTournamentGameDetailNode(
  g: TournamentGameDisplay,
  bestOf: number,
  gameLogUrls?: ReadonlyArray<string | undefined>
): Html {
  const completedAt = g.completedAt ?? 0;
  const isMulti = bestOf > 1 || g.games.length > 1;
  const resolvedLogUrls = gameLogUrls ?? g.games.map(
    (gm, idx) => gm.logHref || (idx === 0 ? g.logHref : undefined)
  );
  const hasReplay = resolvedLogUrls.some(Boolean);
  const {p1: p1Side, p2: p2Side} = fmt.sideDisplayLabels(g.p1, g.p2);
  const logAttrs: Record<string, string | undefined> = {};
  if (hasReplay) {
    resolvedLogUrls.forEach((url, idx) => {
      if (url) logAttrs[`data-g${idx + 1}-log`] = url;
    });
  }

  const renderCard = (gm: TournamentGameDisplay['games'][number], showGameNum: boolean) => {
    const outcome = gm.outcome ?? 'T';
    return (
      <BattleGameCard
        title={showGameNum ? `Game ${gm.gameNumber}` : 'Game'}
        outcome={outcome}
        turns={gm.turns ?? 0}
        endReason={gm.endReason ?? 'normal'}
        winnerLabels={{p1: p1Side, p2: p2Side}}
        p1={{
          label: p1Side,
          won: outcome === 'W',
          pokemon: gm.p1.pokemon,
          telemetry: gm.p1,
        }}
        p2={{
          label: p2Side,
          won: outcome === 'L',
          pokemon: gm.p2.pokemon,
          telemetry: gm.p2,
        }}
      />
    );
  };

  return (
    <div
      className='battle-detail'
      data-match-id={hasReplay ? g.id : undefined}
      data-p1-name={hasReplay ? p1Side.name : undefined}
      data-p2-name={hasReplay ? p2Side.name : undefined}
      data-p1-version={hasReplay ? p1Side.version : undefined}
      data-p2-version={hasReplay ? p2Side.version : undefined}
      {...logAttrs}
      data-total-games={hasReplay && isMulti ? String(g.games.length) : undefined}
      data-same-seats={hasReplay && isMulti ? '1' : undefined}
      data-single-game={hasReplay && !isMulti ? '1' : undefined}
    >
      <div className='battle-detail-meta'>
        <fmt.Time epoch={completedAt} className='muted' />
        {g.preemptions > 0 ? (
          <span title='Cloud VM preemptions during this match (resumed cleanly)'>
            <span className='muted'>Preemptions:</span> <code>{g.preemptions}</code>
          </span>
        ) : undefined}
      </div>
      {isMulti ? (
        <div className={g.games.length >= 3 ? 'battle-detail-grid bo3-grid' : 'battle-detail-grid'}>
          {g.games.map(gm => renderCard(gm, true))}
        </div>
      ) : (
        g.games[0] ? renderCard(g.games[0], false) : undefined
      )}
    </div>
  );
}

export function renderTournamentLiveGameRow(opts: {
  tb: arena.BroadcastTable;
  resolveHref: fmt.AgentHrefResolver;
  hidden?: boolean;
  humanize?: (packed: string) => string;
}): Html {
  const {tb, resolveHref, hidden = false, humanize} = opts;
  const p1 = tb.p1!;
  const p2 = tb.p2!;
  const codePrefix = tb.stage === 'Superfinal' ? 'SF' : 'RR';
  const codeNum = tb.stage === 'Superfinal' ? (tb.matchupGame ?? 1) : (tb.cycle ?? 1);
  const gameCode = `${codePrefix}${codeNum}`;
  const p1Href = p1.slug ? resolveHref(p1.slug, p1.name, undefined, p1.version) : undefined;
  const p2Href = p2.slug ? resolveHref(p2.slug, p2.name, undefined, p2.version) : undefined;
  const turn = parseLatestTurnFromLines(tb.lines);
  const tip = turn !== undefined
    ? `Spectate live on ${tb.label} (Turn ${turn})`
    : `Spectate live on ${tb.label}`;
  return (
    <tr className={hidden ? 'live-game-row hide' : 'live-game-row'} data-live-game-table={tb.table}>
      <td>
        <a href='#live' className='subtle' data-live-table={tb.table} title={tip}>
          <code>{gameCode}</code>
        </a>
      </td>
      <td>{fmt.renderAgentLink(p1.name, p1Href, false)}</td>
      <td>
        {renderPartyMinisprites(p1.team, {
          ownerName: p1.name, scope: 'live', slot: 'p1', table: tb.table, humanize,
        }) ?? '\u00a0'}
      </td>
      <td>{fmt.renderAgentLink(p2.name, p2Href, false)}</td>
      <td>
        {renderPartyMinisprites(p2.team, {
          ownerName: p2.name, scope: 'live', slot: 'p2', table: tb.table, humanize,
        }) ?? '\u00a0'}
      </td>
      <td className='center'>
        <a href='#live' className='live-pill' data-live-table={tb.table} title={tip}>
          {'\u25cf'} T{tb.table}
        </a>
      </td>
      <td className='num muted'>—</td>
    </tr>
  );
}

export function renderTournamentCompletedGameRowPair(opts: {
  game: TournamentGameDisplay;
  bestOf: number;
  nowSeconds: number;
  resolveHref: fmt.AgentHrefResolver;
  gameLogUrls?: ReadonlyArray<string | undefined>;
  hidden?: boolean;
  humanize?: (packed: string) => string;
}): Child {
  const {
    game: g, bestOf, nowSeconds, resolveHref, gameLogUrls, hidden = false, humanize,
  } = opts;
  const codePrefix = g.stage === 'Superfinal' ? 'SF' : 'RR';
  const codeNum = g.stage === 'Superfinal' ? g.matchupGame : g.cycle;
  const gameCode = `${codePrefix}${codeNum}`;
  const {p1Won, p2Won, node: resNode} = renderTournamentResultNode(g, bestOf);
  const p1Href = resolveHref(g.p1.slug, g.p1.name, undefined, g.p1.version);
  const p2Href = resolveHref(g.p2.slug, g.p2.name, undefined, g.p2.version);
  const completedAt = g.completedAt ?? 0;
  const rel = fmt.formatRelativeTime(nowSeconds, completedAt);
  return (
    <>
      <tr
        className={hidden ? 'battle-row hide' : 'battle-row'}
        data-game-id={g.id}
        tabIndex={0}
        aria-expanded='false'
      >
        <td>
          <span className='battle-toggle' aria-hidden='true'>{'\u25b8'}</span>
          <code title={g.id}>{gameCode}</code>
        </td>
        <td>{fmt.renderAgentLink(g.p1.name, p1Href, p1Won)}</td>
        <td>
          {renderPartyMinisprites(g.p1.team, {
            ownerName: g.p1.name, scope: 'row', slot: 'p1', humanize,
          }) ?? '\u00a0'}
        </td>
        <td>{fmt.renderAgentLink(g.p2.name, p2Href, p2Won)}</td>
        <td>
          {renderPartyMinisprites(g.p2.team, {
            ownerName: g.p2.name, scope: 'row', slot: 'p2', humanize,
          }) ?? '\u00a0'}
        </td>
        <td className='center'>{resNode}</td>
        <td
          className='num muted'
          data-ts={g.completedAt}
          {...fmt.localizedTitle([{epoch: completedAt}])}
        >
          {rel}
        </td>
      </tr>
      <tr className='battle-detail-row hide' data-detail-for={g.id}>
        <td colSpan={7}>
          <div className='team-sheet-drawer hide' data-row-team-sheet={g.id} />
          {renderTournamentGameDetailNode(g, bestOf, gameLogUrls)}
        </td>
      </tr>
    </>
  );
}

export function renderTournamentArchiveMetaInner(opts: {
  tournamentId: string;
  status: db.TournamentStatus;
  completedGames: number;
  unitPlural: string;
  archive?: {href: string; name: string};
}): Child {
  const {tournamentId, status, completedGames, unitPlural, archive} = opts;
  const jsonHref = `/arena/tournaments/${encodeURIComponent(tournamentId)}/index.json`;
  const countStr = completedGames.toLocaleString('en-US');
  if (archive) {
    return (
      <>
        Archive: <a href={archive.href}><code>{archive.name}</code></a> (
        <span id='games-count'>{countStr}</span> {unitPlural}) ·{' '}
        <a href={jsonHref}><code>index.json</code></a>
      </>
    );
  }
  return (
    <>
      Data: <a href={jsonHref}><code>index.json</code></a> (
      <span id='games-count'>{countStr}</span> {unitPlural}
      {status !== 'completed' && '; replay archive published upon completion'}
      )
    </>
  );
}
