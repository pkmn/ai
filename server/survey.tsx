import * as fs from 'fs';
import * as http from 'http';

import polka from 'polka';

import type * as db from '../db';
import {header, injectLiveBanner, renderErrorPage, renderer} from '../static/build';
import * as surveyUi from '../static/ui/survey';
import * as util from '../static/util';

import {Auth, isAdmin, isCrossSiteRequest} from './auth';
import {bundleClient} from './bundle';
import * as discord from './discord';

const SURVEY_SCRIPT = bundleClient('client-survey');

const SURVEY_STYLE = fs.readFileSync(util.root('static', 'style', 'survey.css'), 'utf8');
const MAX_BODY_BYTES = 32 * 1024;
export const MAX_NOTES_LENGTH = 2000;
const SMOGON_CORE_URL =
  'https://www.smogon.com/forums/threads/smogons-official-core-metagames.3513352/';

export type InterestLevel = 'none' | 'interested' | 'support' | 'entered';
export type StoredLevel = 'interested' | 'support' | 'entered';
export type Modifier = 'blitz' | 'teambuilding' | 'draft' | 'limited';

export interface ModifierMeta {
  id: Modifier;
  label: string;
  description: util.Html | string;
}

export interface Format {
  id: string;
  name: string;
  code?: string;
  ladderHref?: string;
  smogonCore?: 'current' | 'multi';
}

export interface FormatGroup {
  id: string;
  title: string;
  formats: readonly Format[];
}

export interface StoredPick {
  level: StoredLevel;
  mods: Modifier[];
}

export interface FormatAggregate {
  id: string;
  entered: number;
  support: number;
  interested: number;
  total: number;
  blitz: number;
  teambuilding: number;
  draft: number;
  limited: number;
}

export interface ResultsSummary {
  respondentCount: number;
  formats: FormatAggregate[];
}

export interface AdminResponseItem {
  discordId: string;
  discordUsername: string;
  project?: {slug: string; name: string};
  picks: Record<string, StoredPick>;
  notes: string;
  createdAt: number;
  updatedAt: number;
}

export interface Options {
  db: db.Database;
  auth: Auth;
  staffDiscordIds?: readonly string[];
  now?: () => number;
}

export const MODIFIERS: readonly ModifierMeta[] = [
  {id: 'blitz', label: 'Blitz', description: 'tight turn (~1s) and total clocks (~10s)'},
  {
    id: 'teambuilding',
    label: 'Team-building',
    description: (
      <>
        per-match in randomly generated <a href='/glossary/#conmeta'>conmetas</a>
      </>
    ),
  },
  {id: 'draft', label: 'Draft', description: 'per-match snake draft'},
  {
    id: 'limited',
    label: 'Limited',
    description: 'minimal bundle size and hardware constraints',
  },
];

const MODIFIER_ORDER: readonly Modifier[] = MODIFIERS.map(m => m.id);
const MODIFIER_SET = new Set<string>(MODIFIER_ORDER);

const SELECTABLE_LEVELS: readonly {id: Exclude<InterestLevel, 'entered'>; label: string}[] = [
  {id: 'none', label: 'Not Interested'},
  {id: 'interested', label: 'Interested'},
  {id: 'support', label: 'Already Support'},
];

export const FORMAT_GROUPS: readonly FormatGroup[] = [
  {
    id: 'smogon-singles',
    title: 'Smogon Singles',
    formats: [
      {id: 'rby', name: 'RBY', code: 'gen1ou', ladderHref: '/arena/ladders/rby/'},
      {id: 'gsc', name: 'GSC', code: 'gen2ou'},
      {id: 'adv', name: 'ADV', code: 'gen3ou', ladderHref: '/arena/ladders/adv/'},
      {id: 'dpp', name: 'DPP', code: 'gen4ou'},
      {id: 'bw', name: 'BW', code: 'gen5ou'},
      {id: 'xy', name: 'XY', code: 'gen6ou'},
      {id: 'sm', name: 'SM', code: 'gen7ou'},
      {id: 'ss', name: 'SS', code: 'gen8ou'},
      {id: 'sv', name: 'SV', code: 'gen9ou', ladderHref: '/arena/ladders/sv/'},
    ],
  },
  {
    id: 'vgc-bss',
    title: 'VGC & Battle Stadium',
    formats: [
      {id: 'vgc', name: 'VGC', code: 'gen9championsvgc*', ladderHref: '/arena/ladders/vgc/'},
      {id: 'bss', name: 'BSS', code: 'gen9championsbss*'},
    ],
  },
  {
    id: 'random',
    title: 'Random Battles',
    formats: [
      {id: 'rand', name: 'RAND', code: 'gen9randombattle', ladderHref: '/arena/ladders/rand/'},
      {id: 'randdubs', name: 'RANDDUBS', code: 'gen9randomdoublesbattle'},
    ],
  },
  {
    id: 'multi',
    title: 'Multi-Format & Multi-Generation',
    formats: [
      {id: 'current-singles', name: 'Current Generation Singles', smogonCore: 'current'},
      {id: 'multi-singles', name: 'Multi-Generation Singles', smogonCore: 'multi'},
      {id: 'current-doubles', name: 'Current Generation Doubles', code: 'gen9doublesou'},
      {id: 'multi-doubles', name: 'Multi-Generation Doubles', code: 'gen[3-9]doublesou'},
      {
        id: 'multi-random-singles',
        name: 'Multi-Generation Random Singles',
        code: 'gen[1-9]randombattle',
      },
    ],
  },
];

export const ALL_FORMATS: readonly Format[] = FORMAT_GROUPS.flatMap(g => g.formats);
const FORMAT_BY_ID = new Map(ALL_FORMATS.map(f => [f.id, f]));

const FORMAT_ID_BY_SIM_EXACT: Readonly<Record<string, string>> = {
  gen1ou: 'rby',
  gen2ou: 'gsc',
  gen3ou: 'adv',
  gen4ou: 'dpp',
  gen5ou: 'bw',
  gen6ou: 'xy',
  gen7ou: 'sm',
  gen8ou: 'ss',
  gen9ou: 'sv',
  gen9randombattle: 'rand',
  gen9randomdoublesbattle: 'randdubs',
  gen9doublesou: 'current-doubles',
};

function mapSimFormatToSurveyId(simFormat: string): string | undefined {
  const id = util.toID(simFormat);
  if (FORMAT_ID_BY_SIM_EXACT[id]) return FORMAT_ID_BY_SIM_EXACT[id];
  if (id.includes('vgc')) return 'vgc';
  if (id.includes('bss') || id.includes('battlestadiumsingles')) return 'bss';
  return undefined;
}

function loadStaffDiscordIds(): Set<string> {
  try {
    return new Set(discord.loadConfig().staff ?? []);
  } catch {
    return new Set();
  }
}

export function parseStoredPicks(rawJson: string): Record<string, StoredPick> {
  const out: Record<string, StoredPick> = {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
  for (const [formatId, rawPick] of Object.entries(parsed as Record<string, unknown>)) {
    if (!FORMAT_BY_ID.has(formatId)) continue;
    if (!rawPick || typeof rawPick !== 'object' || Array.isArray(rawPick)) continue;
    const rec = rawPick as {level?: unknown; mods?: unknown};
    if (rec.level !== 'interested' && rec.level !== 'support' && rec.level !== 'entered') {
      continue;
    }
    const rawMods = Array.isArray(rec.mods) ? rec.mods : [];
    const modSet = new Set<Modifier>();
    for (const m of rawMods) {
      if (typeof m === 'string' && MODIFIER_SET.has(m)) modSet.add(m as Modifier);
    }
    out[formatId] = {
      level: rec.level,
      mods: MODIFIER_ORDER.filter(m => modSet.has(m)),
    };
  }
  return out;
}

export function validateSubmissionPayload(
  body: unknown,
  lockedFormats: ReadonlySet<string>
): {ok: true; picks: Record<string, StoredPick>; notes: string} | {ok: false; error: string} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {ok: false, error: 'Request body must be a JSON object.'};
  }
  const rec = body as {picks?: unknown; notes?: unknown};
  if (!rec.picks || typeof rec.picks !== 'object' || Array.isArray(rec.picks)) {
    return {ok: false, error: 'Missing or invalid picks object.'};
  }

  let notes = '';
  if (rec.notes !== undefined) {
    if (typeof rec.notes !== 'string') {
      return {ok: false, error: 'Notes must be a string.'};
    }
    notes = rec.notes.replace(/\r\n?/g, '\n').trim();
    if (notes.length > MAX_NOTES_LENGTH) {
      return {ok: false, error: `Notes must be at most ${MAX_NOTES_LENGTH} characters.`};
    }
  }

  const picks: Record<string, StoredPick> = {};

  for (const [formatId, rawPick] of Object.entries(rec.picks as Record<string, unknown>)) {
    if (!FORMAT_BY_ID.has(formatId)) {
      return {ok: false, error: `Unknown format: ${formatId}`};
    }
    if (!rawPick || typeof rawPick !== 'object' || Array.isArray(rawPick)) {
      return {ok: false, error: `Invalid selection for ${formatId}.`};
    }
    const entry = rawPick as {level?: unknown; mods?: unknown};
    if (
      entry.level !== 'none' &&
      entry.level !== 'interested' &&
      entry.level !== 'support' &&
      entry.level !== 'entered'
    ) {
      return {ok: false, error: `Invalid interest level for ${formatId}.`};
    }
    const isLocked = lockedFormats.has(formatId);
    if (entry.level === 'entered' && !isLocked) {
      return {ok: false, error: `Format ${formatId} cannot be marked as Already Entered.`};
    }

    const modSet = new Set<Modifier>();
    if (entry.mods !== undefined) {
      if (!Array.isArray(entry.mods)) {
        return {ok: false, error: `Modifiers for ${formatId} must be an array.`};
      }
      for (const m of entry.mods) {
        if (typeof m !== 'string' || !MODIFIER_SET.has(m)) {
          return {ok: false, error: `Invalid modifier for ${formatId}.`};
        }
        modSet.add(m as Modifier);
      }
    }
    const mods = MODIFIER_ORDER.filter(m => modSet.has(m));

    if (isLocked) {
      picks[formatId] = {level: 'entered', mods};
    } else if (entry.level === 'interested' || entry.level === 'support') {
      picks[formatId] = {level: entry.level, mods};
    }
  }

  // Always enforce locked formats as `entered` even if omitted from the submitted payload.
  for (const formatId of lockedFormats) {
    if (!picks[formatId]) {
      picks[formatId] = {level: 'entered', mods: []};
    }
  }

  return {ok: true, picks, notes};
}

export function buildResults(rows: readonly db.SurveyResponseView[]): ResultsSummary {
  const byId = new Map<string, FormatAggregate>();
  const formats: FormatAggregate[] = ALL_FORMATS.map(f => {
    const agg: FormatAggregate = {
      id: f.id,
      entered: 0,
      support: 0,
      interested: 0,
      total: 0,
      blitz: 0,
      teambuilding: 0,
      draft: 0,
      limited: 0,
    };
    byId.set(f.id, agg);
    return agg;
  });

  for (const row of rows) {
    const picks = parseStoredPicks(row.responsesJson);
    for (const [formatId, pick] of Object.entries(picks)) {
      const agg = byId.get(formatId);
      if (!agg) continue;
      agg[pick.level]++;
      agg.total++;
      for (const mod of pick.mods) {
        agg[mod]++;
      }
    }
  }

  return {respondentCount: rows.length, formats};
}

function buildAdminResponses(rows: readonly db.SurveyResponseView[]): AdminResponseItem[] {
  return rows.map(row => ({
    discordId: row.discordId,
    discordUsername: row.discordUsername,
    ...(row.agentSlug && row.agentName
      ? {project: {slug: row.agentSlug, name: row.agentName}}
      : {}),
    picks: parseStoredPicks(row.responsesJson),
    notes: row.notes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }));
}

function resolveUserContext(
  database: db.Database,
  authInstance: Auth,
  req: http.IncomingMessage,
  discordId: string,
  staffIds: ReadonlySet<string>
): {
  project?: {slug: string; name: string};
  enteredFormats: string[];
  isSurveyAdmin: boolean;
} {
  const ghLogin = authInstance.getGitHubUser(req);
  const isSurveyAdmin = isAdmin(ghLogin) || staffIds.has(discordId);

  const dev =
    database.getDeveloperByDiscordId(discordId) ??
    (ghLogin ? database.getDeveloperByGitHub(ghLogin) : undefined);
  const agent = dev ? database.getAgentById(dev.agentId) : undefined;
  if (!agent) {
    return {enteredFormats: [], isSurveyAdmin};
  }

  const enteredSet = new Set<string>();
  for (const entry of database.getActiveEntriesForAgent(agent.id)) {
    if (FORMAT_BY_ID.has(entry.slot)) enteredSet.add(entry.slot);
  }
  for (const tourEntry of database.getTournamentEntriesForAgent(agent.id)) {
    if (tourEntry.tournamentStatus !== 'scheduled' && tourEntry.tournamentStatus !== 'running') {
      continue;
    }
    const mapped = mapSimFormatToSurveyId(tourEntry.tournamentFormat);
    if (mapped) enteredSet.add(mapped);
  }

  const enteredFormats = ALL_FORMATS.filter(f => enteredSet.has(f.id)).map(f => f.id);
  return {
    project: {slug: agent.slug, name: agent.name},
    enteredFormats,
    isSurveyAdmin,
  };
}

function effectiveFormPicks(
  stored: Record<string, StoredPick> | undefined,
  enteredFormats: ReadonlySet<string>
): Record<string, {level: InterestLevel; mods: Modifier[]}> {
  const picks: Record<string, {level: InterestLevel; mods: Modifier[]}> = {};
  for (const fmt of ALL_FORMATS) {
    const prev = stored?.[fmt.id];
    if (enteredFormats.has(fmt.id)) {
      picks[fmt.id] = {level: 'entered', mods: prev?.mods ? [...prev.mods] : []};
    } else if (prev && (prev.level === 'interested' || prev.level === 'support')) {
      picks[fmt.id] = {level: prev.level, mods: [...prev.mods]};
    } else if (prev?.level === 'entered') {
      // Previously entered format whose active entry has since retired: preserve intent as support.
      picks[fmt.id] = {level: 'support', mods: [...prev.mods]};
    } else {
      picks[fmt.id] = {level: 'none', mods: []};
    }
  }
  return picks;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    Vary: 'Cookie',
  });
  res.end(JSON.stringify(payload));
}

function sendHtml(res: http.ServerResponse, status: number, html: string) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'private, no-store',
    Vary: 'Cookie',
  });
  res.end(html);
}

function renderFormatNameNode(fmt: Format) {
  return surveyUi.renderSurveyFormatNameNode(fmt);
}

function renderFormatSubNode(fmt: Format) {
  if (fmt.smogonCore === 'current') {
    return (
      <span className='fmt-sub muted'>
        Smogon{' '}
        <a href={SMOGON_CORE_URL} target='_blank' rel='noopener noreferrer'>
          Core
        </a>{' '}
        singles metagames
      </span>
    );
  }
  if (fmt.smogonCore === 'multi') {
    return (
      <span className='fmt-sub muted'>
        Smogon{' '}
        <a href={SMOGON_CORE_URL} target='_blank' rel='noopener noreferrer'>
          Core
        </a>{' '}
        singles metagames across all generations
      </span>
    );
  }
  if (fmt.code) {
    return <span className='fmt-sub muted'><code>{fmt.code}</code></span>;
  }
  return undefined;
}

function renderResultsPane(results: ResultsSummary) {
  const respondentLabel =
    results.respondentCount === 1 ? '1 respondent' : `${results.respondentCount} respondents`;

  return (
    <section id='pane-results' className='hide'>
      <div className='toolbar'>
        <span id='results-count' className='muted'>{respondentLabel}</span>
        <div className='toolbar-control'>
          <label htmlFor='results-sort-select' className='muted'>Sort:</label>
          <select id='results-sort-select' className='min-select'>
            <option value='demand' selected>Total</option>
            <option value='ready'>Ready (Entered + Support)</option>
            <option value='order'>Category Order</option>
          </select>
        </div>
      </div>
      <div className='table-wrap'>
        <table>
          <thead>
            <tr>
              <th>Format</th>
              <th className='num' title='Already Entered'>Entered</th>
              <th className='num' title='Already Support'>Support</th>
              <th className='num' title='Interested'>Interested</th>
              <th className='num'>Total</th>
              <th>Share</th>
              {MODIFIERS.map(m => (
                <th className='num'>{m.label}</th>
              ))}
            </tr>
          </thead>
          <tbody id='results-tbody' />
        </table>
      </div>
      <p className='legend-line muted'>
        <span><span className='swatch dist-entered' />Entered</span>
        {' · '}
        <span><span className='swatch dist-support' />Support</span>
        {' · '}
        <span><span className='swatch dist-interested' />Interested</span>
      </p>
    </section>
  );
}

function renderResponsesPane(responses: readonly AdminResponseItem[]) {
  const countLabel =
    responses.length === 1 ? '1 response' : `${responses.length} responses`;
  return (
    <section id='pane-responses' className='hide'>
      <div className='toolbar'>
        <span id='responses-count' className='muted'>{countLabel}</span>
        <div className='toolbar-control'>
          <label htmlFor='admin-filter-select' className='muted'>Format:</label>
          <select id='admin-filter-select' className='min-select'>
            <option value='all' selected>All formats</option>
            {ALL_FORMATS.map(f => (
              <option value={f.id}>{f.name}</option>
            ))}
          </select>
        </div>
      </div>
      <div className='table-wrap'>
        <table>
          <thead>
            <tr>
              <th>Discord</th>
              <th>Project</th>
              <th>Selections</th>
              <th>Notes</th>
            </tr>
          </thead>
          <tbody id='responses-tbody' />
        </table>
      </div>
    </section>
  );
}

function renderPage(content: util.Html | string, liveTournament?: db.TournamentRow): string {
  return renderer.render({
    id: 'survey',
    title: 'Arena — Survey | pkmn.ai',
    header: injectLiveBanner(
      header(<a href='/arena/' className='subtle'>Survey</a>),
      liveTournament
    ),
    path: '/arena/survey/',
    style: SURVEY_STYLE,
    content,
  });
}

function renderSignedOutPage(liveTournament?: db.TournamentRow): string {
  const loginHref = '/auth/discord?return_to=%2Farena%2Fsurvey%2F';
  return renderPage(
    <>
      <p className='arena-blurb'>
        Community interest survey for upcoming <strong>pkmn.ai</strong> continuous ladders and
        scheduled tournaments. Open to all members of the <a href='/chat/'>Discord</a> — you can
        return and edit your responses anytime. Individual responses are visible to staff only.
      </p>
      <div className='form-box signed-out-box'>
        <p>
          Sign in with your <strong>Discord</strong> account to submit or edit your format
          interests and view community demand totals.
        </p>
        <a href={loginHref} className='btn'>Sign in with Discord</a>
      </div>
    </>,
    liveTournament
  );
}

interface RenderSurveyPageParams {
  discordUsername: string;
  project?: {slug: string; name: string};
  enteredFormats: readonly string[];
  picks: Record<string, {level: InterestLevel; mods: Modifier[]}>;
  notes: string;
  hasSaved: boolean;
  results: ResultsSummary;
  responses?: readonly AdminResponseItem[];
  liveTournament?: db.TournamentRow;
}

function renderSurveyPage(params: RenderSurveyPageParams): string {
  const {
    discordUsername,
    project,
    enteredFormats,
    picks,
    notes,
    hasSaved,
    results,
    responses,
    liveTournament,
  } = params;
  const lockedSet = new Set(enteredFormats);
  const isSurveyAdmin = responses !== undefined;

  const clientPayload = {
    formats: ALL_FORMATS.map(f => ({
      id: f.id,
      name: f.name,
      ...(f.ladderHref ? {ladderHref: f.ladderHref} : {}),
    })),
    modifiers: MODIFIERS.map(m => ({id: m.id, label: m.label})),
    enteredFormats,
    picks,
    notes,
    hasSaved,
    results,
    ...(isSurveyAdmin ? {responses} : {}),
  };

  const content = (
    <>
      <p className='arena-blurb'>
        Community interest survey for upcoming <strong>pkmn.ai</strong> continuous ladders and
        scheduled tournaments. Open to all members of the <a href='/chat/'>Discord</a> — you can
        return and edit your responses anytime. Individual responses are visible to staff only.
      </p>

      <div className='account-bar'>
        <div className='account-bar-row'>
          <span>
            <span className='muted'>Discord:</span> <code>@{discordUsername}</code>
          </span>
          {project && (
            <>
              <span className='muted'>·</span>
              <span>
                <span className='muted'>Project:</span>{' '}
                <a href={`/projects/${encodeURIComponent(project.slug)}/`}>
                  <strong>{project.name}</strong>
                </a>
              </span>
            </>
          )}
          <span className='muted'>·</span>
          <form
            className='inline-form'
            method='POST'
            action='/auth/logout?return_to=%2Farena%2Fsurvey%2F'
          >
            <button type='submit' className='link-btn'>Sign out</button>
          </form>
        </div>
      </div>

      <nav className='subnav' aria-label='Survey views'>
        <ul>
          <li>
            <input type='radio' name='survey-tab' id='tab-form' value='form' checked />
            <label htmlFor='tab-form'>Survey</label>
          </li>
          {' — '}
          <li>
            <input type='radio' name='survey-tab' id='tab-results' value='results' />
            <label htmlFor='tab-results'>Results</label>
          </li>
          {isSurveyAdmin && (
            <>
              {' — '}
              <li>
                <input type='radio' name='survey-tab' id='tab-responses' value='responses' />
                <label htmlFor='tab-responses'>Responses</label>
              </li>
            </>
          )}
        </ul>
      </nav>

      <section id='pane-form'>
        <aside className='survey-key' aria-label='Survey key'>
          <div className='survey-key-grid'>
            <div>
              <h4>Interest</h4>
              <ul>
                <li>
                  <strong>Not Interested</strong> — not planning to target this format
                </li>
                <li>
                  <strong>Interested</strong> — might build or adapt an agent if supported
                </li>
                <li>
                  <strong>Already Support</strong> — have an agent that already supports or can
                  readily target this format
                </li>
                <li>
                  <span className='yes'>Already Entered</span> — auto-filled and locked where your
                  linked project is active
                </li>
              </ul>
            </div>
            <div>
              <h4>
                Modifiers <span className='muted'>(optional, after selecting formats)</span>
              </h4>
              <ul>
                {MODIFIERS.map(m => (
                  <li>
                    <strong>{m.label}</strong> — {m.description}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </aside>

        {FORMAT_GROUPS.map(group => (
          <>
            <h3>{group.title}</h3>
            <div className='table-wrap'>
              <table className='survey-table'>
                <thead>
                  <tr>
                    <th>Format</th>
                    <th>Interest</th>
                    <th>Modifiers</th>
                  </tr>
                </thead>
                <tbody>
                  {group.formats.map(fmt => {
                    const pick = picks[fmt.id] ?? {level: 'none', mods: []};
                    const isLocked = lockedSet.has(fmt.id);
                    const modsEnabled = pick.level !== 'none';
                    return (
                      <tr>
                        <td className='fmt-col'>
                          {renderFormatNameNode(fmt)}
                          {renderFormatSubNode(fmt)}
                        </td>
                        <td>
                          {isLocked ? (
                            <>
                              <span className='yes'>Already Entered</span>
                              {project && (
                                <>
                                  {' '}
                                  <span className='muted'>({project.name})</span>
                                </>
                              )}
                            </>
                          ) : (
                            <div
                              className='interest-group'
                              role='radiogroup'
                              aria-label={`${fmt.name} interest`}
                            >
                              {SELECTABLE_LEVELS.map(lvl => {
                                const inputId = `lvl-${fmt.id}-${lvl.id}`;
                                return (
                                  <label htmlFor={inputId}>
                                    <input
                                      type='radio'
                                      name={`lvl-${fmt.id}`}
                                      id={inputId}
                                      data-fmt={fmt.id}
                                      value={lvl.id}
                                      checked={pick.level === lvl.id}
                                    />
                                    <span>{lvl.label}</span>
                                  </label>
                                );
                              })}
                            </div>
                          )}
                        </td>
                        <td
                          className={modsEnabled ? 'mods-col' : 'mods-col mods-empty'}
                          data-fmt={fmt.id}
                        >
                          {surveyUi.renderSurveyModsCellInner(fmt.id, pick, MODIFIERS)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        ))}

        <div className='form-box'>
          <label htmlFor='notes-input'>
            <strong>Notes / Other Formats</strong>{' '}
            <span className='muted'>(optional, visible to staff only)</span>
          </label>
          <textarea
            id='notes-input'
            className='input-text'
            maxLength={MAX_NOTES_LENGTH}
            placeholder='Any other formats or comments on rules and hardware...'
          >
            {notes}
          </textarea>
          <div className='form-footer-row'>
            <div id='sub-status' className='muted'>
              {surveyUi.renderSurveyStatusNode({saved: hasSaved})}
            </div>
            <div className='form-actions'>
              <button type='button' id='btn-reset' className='btn btn-secondary'>
                Reset
              </button>
              <button type='button' id='btn-save' className='btn'>
                Save
              </button>
            </div>
          </div>
        </div>
      </section>

      {renderResultsPane(results)}
      {isSurveyAdmin && renderResponsesPane(responses)}

      <script id='survey-data' type='application/json'>
        {util.raw(util.safeJson(clientPayload))}
      </script>
      <script>{util.raw(SURVEY_SCRIPT)}</script>
    </>
  );

  return renderPage(content, liveTournament);
}

export function register(app: polka.Polka, options: Options) {
  const {db: database, auth: authInstance} = options;
  const nowFn = options.now ?? (() => Math.floor(Date.now() / 1000));
  const getStaffIds = () =>
    options.staffDiscordIds ? new Set(options.staffDiscordIds) : loadStaffDiscordIds();

  const handleGetSurvey = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    wantsJson: boolean
  ) => {
    const authStatus = authInstance.verifyDiscordAuth(req);
    const liveTournament = database.getRunningTournament();
    if (authStatus === 'unauthenticated') {
      if (wantsJson) {
        sendJson(res, 401, {error: 'Discord login required.'});
        return;
      }
      sendHtml(res, 200, renderSignedOutPage(liveTournament));
      return;
    }

    const session = authInstance.getSession(req)!;
    const discordId = session.discord!.id;
    const discordUsername = session.discord!.username;
    if (authStatus === 'forbidden') {
      if (wantsJson) {
        sendJson(res, 403, {error: 'Membership in the pkmn.ai Discord server is required.'});
        return;
      }
      sendHtml(res, 403, renderErrorPage(403, liveTournament));
      return;
    }

    const ctx = resolveUserContext(database, authInstance, req, discordId, getStaffIds());
    const lockedSet = new Set(ctx.enteredFormats);
    const existing = database.getSurveyResponse(discordId);
    const storedPicks = existing ? parseStoredPicks(existing.responsesJson) : undefined;
    const picks = effectiveFormPicks(storedPicks, lockedSet);
    const notes = existing?.notes ?? '';

    const allRows = database.getAllSurveyResponses();
    const results = buildResults(allRows);
    const responses = ctx.isSurveyAdmin ? buildAdminResponses(allRows) : undefined;

    if (wantsJson) {
      sendJson(res, 200, {
        discord: {id: discordId, username: discordUsername},
        ...(ctx.project ? {project: ctx.project} : {}),
        enteredFormats: ctx.enteredFormats,
        response: existing
          ? {
            picks: storedPicks ?? {},
            notes,
            createdAt: existing.createdAt,
            updatedAt: existing.updatedAt,
          }
          : undefined,
        results,
        ...(responses ? {responses} : {}),
      });
      return;
    }

    sendHtml(res, 200, renderSurveyPage({
      discordUsername,
      project: ctx.project,
      enteredFormats: ctx.enteredFormats,
      picks,
      notes,
      hasSaved: Boolean(existing),
      results,
      responses,
      liveTournament,
    }));
  };

  app.get('/arena/survey', (req, res) => {
    const rawUrl = req.url ?? '/arena/survey';
    const [pathname, query] = rawUrl.split('?', 2);
    if (pathname === '/arena/survey') {
      res.writeHead(301, {Location: `/arena/survey/${query ? `?${query}` : ''}`});
      res.end();
      return;
    }
    handleGetSurvey(req, res, false);
  });
  app.get('/arena/survey.json', (req, res) => handleGetSurvey(req, res, true));
  app.get('/arena/survey/index.json', (req, res) => handleGetSurvey(req, res, true));

  app.post('/api/survey', async (req, res) => {
    if (isCrossSiteRequest(req)) {
      sendJson(res, 403, {error: 'Cross-site requests are not allowed.'});
      return;
    }
    const authStatus = authInstance.verifyDiscordAuth(req);
    if (authStatus === 'unauthenticated') {
      sendJson(res, 401, {error: 'Discord login required.'});
      return;
    }
    if (authStatus === 'forbidden') {
      sendJson(res, 403, {error: 'Membership in the pkmn.ai Discord server is required.'});
      return;
    }

    let rawBody: string;
    try {
      rawBody = await util.readBody(req, MAX_BODY_BYTES);
    } catch (err) {
      const status = (err as {status?: number}).status === 413 ? 413 : 400;
      sendJson(res, status, {
        error: status === 413 ? 'Request body too large.' : 'Invalid request body.',
      });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      sendJson(res, 400, {error: 'Invalid JSON payload.'});
      return;
    }

    const session = authInstance.getSession(req)!;
    const discordId = session.discord!.id;
    const discordUsername = session.discord!.username;
    const ctx = resolveUserContext(database, authInstance, req, discordId, getStaffIds());
    const lockedSet = new Set(ctx.enteredFormats);

    const validated = validateSubmissionPayload(parsed, lockedSet);
    if (!validated.ok) {
      sendJson(res, 400, {error: validated.error});
      return;
    }

    const saved = database.upsertSurveyResponse({
      discordId,
      discordUsername,
      responsesJson: JSON.stringify(validated.picks),
      notes: validated.notes,
      now: nowFn(),
    });

    const allRows = database.getAllSurveyResponses();
    const results = buildResults(allRows);
    const responses = ctx.isSurveyAdmin ? buildAdminResponses(allRows) : undefined;

    sendJson(res, 200, {
      ok: true,
      response: {
        picks: validated.picks,
        notes: saved.notes,
        createdAt: saved.createdAt,
        updatedAt: saved.updatedAt,
      },
      results,
      ...(responses ? {responses} : {}),
    });
  });
}
