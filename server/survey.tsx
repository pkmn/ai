import * as fs from 'fs';
import * as http from 'http';

import polka from 'polka';

import type * as db from '../db';
import {header, injectLiveBanner, renderer} from '../static/build';
import * as util from '../static/util';

import {Auth, isAdmin, isCrossSiteRequest} from './auth';
import * as discord from './discord';

const SURVEY_STYLE = fs.readFileSync(util.root('static', 'style', 'survey.css'), 'utf8');
const MAX_BODY_BYTES = 32 * 1024;
export const MAX_NOTES_LENGTH = 2000;
const SMOGON_CORE_URL =
  'https://www.smogon.com/forums/threads/smogons-official-core-metagames.3513352/';

export type InterestLevel = 'none' | 'interested' | 'support' | 'entered';
export type StoredLevel = 'interested' | 'support' | 'entered';
export type Modifier = 'blitz' | 'draft' | 'limited';

export interface ModifierMeta {
  id: Modifier;
  label: string;
  description: string;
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
  {id: 'blitz', label: 'Blitz', description: 'tight turn and total clocks'},
  {id: 'draft', label: 'Draft', description: 'draft pool format'},
  {
    id: 'limited',
    label: 'Limited',
    description: 'minimal bundle size and constrained hardware',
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

  const submittedModsByFormat = new Map<string, Modifier[]>();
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
    submittedModsByFormat.set(formatId, mods);

    if (isLocked) {
      picks[formatId] = {level: 'entered', mods};
    } else if (entry.level === 'interested' || entry.level === 'support') {
      picks[formatId] = {level: entry.level, mods};
    }
  }

  // Always enforce locked formats as `entered` even if omitted from the submitted payload.
  for (const formatId of lockedFormats) {
    if (!picks[formatId]) {
      picks[formatId] = {level: 'entered', mods: submittedModsByFormat.get(formatId) ?? []};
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
    const tour = database.getTournament(tourEntry.tournamentId);
    const mapped = tour ? mapSimFormatToSurveyId(tour.format) : undefined;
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

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function renderFormatNameNode(fmt: Format) {
  if (fmt.ladderHref) {
    return <a href={fmt.ladderHref}><strong>{fmt.name}</strong></a>;
  }
  return <strong>{fmt.name}</strong>;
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
  const sorted = [...results.formats].sort(
    (a, b) => (b.total - a.total) || ((b.entered + b.support) - (a.entered + a.support))
  );
  const maxTotal = Math.max(1, ...results.formats.map(f => f.total));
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
              <th className='num'>Blitz</th>
              <th className='num'>Draft</th>
              <th className='num'>Limited</th>
            </tr>
          </thead>
          <tbody id='results-tbody'>
            {sorted.map(c => {
              const fmt = FORMAT_BY_ID.get(c.id)!;
              const wEntered = (c.entered / maxTotal) * 100;
              const wSupport = (c.support / maxTotal) * 100;
              const wInterested = (c.interested / maxTotal) * 100;
              return (
                <tr>
                  <td>{renderFormatNameNode(fmt)}</td>
                  <td className={c.entered ? 'num yes' : 'num muted'}>{c.entered || '—'}</td>
                  <td className={c.support ? 'num' : 'num muted'}>{c.support || '—'}</td>
                  <td className={c.interested ? 'num' : 'num muted'}>{c.interested || '—'}</td>
                  <td className='num'><strong>{c.total}</strong></td>
                  <td>
                    <div className='dist-bar'>
                      {wEntered > 0 && (
                        <div className='dist-entered' style={`width:${wEntered}%`} />
                      )}
                      {wSupport > 0 && (
                        <div className='dist-support' style={`width:${wSupport}%`} />
                      )}
                      {wInterested > 0 && (
                        <div className='dist-interested' style={`width:${wInterested}%`} />
                      )}
                    </div>
                  </td>
                  <td className={c.blitz ? 'num' : 'num muted'}>{c.blitz || '—'}</td>
                  <td className={c.draft ? 'num' : 'num muted'}>{c.draft || '—'}</td>
                  <td className={c.limited ? 'num' : 'num muted'}>{c.limited || '—'}</td>
                </tr>
              );
            })}
          </tbody>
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
          <tbody id='responses-tbody'>
            {responses.length === 0 ? (
              <tr>
                <td colSpan={4} className='muted'>No responses yet.</td>
              </tr>
            ) : (
              responses.map(r => {
                const selectedItems = ALL_FORMATS.filter(f => Boolean(r.picks[f.id]));
                return (
                  <tr>
                    <td><code>@{r.discordUsername}</code></td>
                    <td className={r.project ? undefined : 'muted'}>
                      {r.project ? (
                        <a href={`/projects/${encodeURIComponent(r.project.slug)}/`}>
                          {r.project.name}
                        </a>
                      ) : '—'}
                    </td>
                    <td className='wrap'>
                      <div className='resp-list'>
                        {selectedItems.length === 0 ? (
                          <span className='muted'>—</span>
                        ) : (
                          selectedItems.map((f, idx) => {
                            const pick = r.picks[f.id];
                            const lvlNode = pick.level === 'entered'
                              ? <span className='yes'>Entered</span>
                              : pick.level === 'support'
                                ? 'Support'
                                : <span className='muted'>Interested</span>;
                            const modsText = pick.mods.length > 0
                              ? ` + ${pick.mods
                                .map(m => m.charAt(0).toUpperCase() + m.slice(1))
                                .join(', ')}`
                              : '';
                            return (
                              <>
                                {idx > 0 && ' · '}
                                <span className='resp-item'>
                                  <strong>{f.name}</strong> ({lvlNode}{modsText})
                                </span>
                              </>
                            );
                          })
                        )}
                      </div>
                    </td>
                    <td className={r.notes ? 'wrap' : 'wrap muted'}>{r.notes || '—'}</td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const SURVEY_SCRIPT = `
(function() {
  var el = document.getElementById('survey-data');
  if (!el) return;
  var data = JSON.parse(el.textContent || '{}');
  var FORMATS = data.formats || [];
  var MODIFIERS = data.modifiers || [];
  var lockedSet = new Set(data.enteredFormats || []);
  var state = {
    picks: data.picks || {},
    notes: data.notes || '',
    saved: Boolean(data.hasSaved),
    dirty: false,
    editSeq: 0,
    results: data.results,
    responses: data.responses || null,
    sort: 'demand',
    filter: 'all'
  };

  function esc(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatNameHtml(fmt) {
    var inner = '<strong>' + esc(fmt.name) + '</strong>';
    return fmt.ladderHref
      ? '<a href="' + esc(fmt.ladderHref) + '">' + inner + '</a>'
      : inner;
  }

  function setStatus(html) {
    var st = document.getElementById('sub-status');
    if (st) st.innerHTML = html;
  }

  function updateStatus() {
    if (state.dirty) {
      setStatus('<span class="warn">Unsaved changes</span>');
    } else if (state.saved) {
      setStatus(
        '<span class="yes">Saved</span> ' +
        '<span class="muted">&mdash; included in community results (editable anytime).</span>'
      );
    } else {
      setStatus(
        '<span class="muted">Select formats you would target in ladders or tournaments.</span>'
      );
    }
  }

  function renderModsCell(fmtId) {
    var td = document.querySelector('td.mods-col[data-fmt="' + fmtId + '"]');
    if (!td) return;
    var pick = state.picks[fmtId] || {level: 'none', mods: []};
    var enabled = pick.level !== 'none';
    td.classList.toggle('mods-empty', !enabled);
    if (!enabled) {
      td.innerHTML = '<span class="muted">&mdash;</span>';
      return;
    }
    td.innerHTML = '<div class="mod-group">' + MODIFIERS.map(function(m) {
      var id = 'mod-' + fmtId + '-' + m.id;
      var checked = pick.mods.indexOf(m.id) !== -1 ? ' checked' : '';
      return '<label for="' + id + '">' +
        '<input type="checkbox" id="' + id + '" data-fmt="' + fmtId + '" data-mod="' + m.id + '"' +
        checked + ' /><span>' + esc(m.label) + '</span></label>';
    }).join('') + '</div>';
  }

  function renderResultsTable() {
    var res = state.results;
    if (!res) return;
    var countEl = document.getElementById('results-count');
    if (countEl) {
      countEl.textContent = res.respondentCount === 1
        ? '1 respondent'
        : res.respondentCount + ' respondents';
    }
    var byId = {};
    FORMATS.forEach(function(f) { byId[f.id] = f; });
    var rows = res.formats.slice();
    if (state.sort === 'demand') {
      rows.sort(function(a, b) {
        return (b.total - a.total) || ((b.entered + b.support) - (a.entered + a.support));
      });
    } else if (state.sort === 'ready') {
      rows.sort(function(a, b) {
        return ((b.entered + b.support) - (a.entered + a.support)) || (b.total - a.total);
      });
    }
    var maxTotal = 1;
    rows.forEach(function(r) { if (r.total > maxTotal) maxTotal = r.total; });
    var tbody = document.getElementById('results-tbody');
    if (!tbody) return;
    tbody.innerHTML = rows.map(function(c) {
      var fmt = byId[c.id];
      var wE = (c.entered / maxTotal) * 100;
      var wS = (c.support / maxTotal) * 100;
      var wI = (c.interested / maxTotal) * 100;
      return '<tr>' +
        '<td>' + formatNameHtml(fmt) + '</td>' +
        '<td class="num' + (c.entered ? ' yes' : ' muted') + '">' +
        (c.entered || '&mdash;') + '</td>' +
        '<td class="num' + (c.support ? '' : ' muted') + '">' +
        (c.support || '&mdash;') + '</td>' +
        '<td class="num' + (c.interested ? '' : ' muted') + '">' +
        (c.interested || '&mdash;') + '</td>' +
        '<td class="num"><strong>' + c.total + '</strong></td>' +
        '<td><div class="dist-bar">' +
          (wE > 0 ? '<div class="dist-entered" style="width:' + wE + '%"></div>' : '') +
          (wS > 0 ? '<div class="dist-support" style="width:' + wS + '%"></div>' : '') +
          (wI > 0 ? '<div class="dist-interested" style="width:' + wI + '%"></div>' : '') +
        '</div></td>' +
        '<td class="num' + (c.blitz ? '' : ' muted') + '">' + (c.blitz || '&mdash;') + '</td>' +
        '<td class="num' + (c.draft ? '' : ' muted') + '">' + (c.draft || '&mdash;') + '</td>' +
        '<td class="num' + (c.limited ? '' : ' muted') + '">' + (c.limited || '&mdash;') + '</td>' +
      '</tr>';
    }).join('');
  }

  function renderResponsesTable() {
    if (!state.responses) return;
    var all = state.responses;
    var filtered = state.filter === 'all'
      ? all
      : all.filter(function(r) { return Boolean(r.picks && r.picks[state.filter]); });
    var countEl = document.getElementById('responses-count');
    if (countEl) {
      countEl.textContent = state.filter === 'all'
        ? (all.length === 1 ? '1 response' : all.length + ' responses')
        : filtered.length + ' of ' + all.length + ' responses';
    }
    var tbody = document.getElementById('responses-tbody');
    if (!tbody) return;
    if (filtered.length === 0) {
      tbody.innerHTML =
        '<tr><td colspan="4" class="muted">No responses match this filter.</td></tr>';
      return;
    }
    tbody.innerHTML = filtered.map(function(r) {
      var items = [];
      FORMATS.forEach(function(f) {
        if (state.filter !== 'all' && f.id !== state.filter) return;
        var p = r.picks && r.picks[f.id];
        if (!p) return;
        var lvl = p.level === 'entered'
          ? '<span class="yes">Entered</span>'
          : p.level === 'support'
            ? 'Support'
            : '<span class="muted">Interested</span>';
        var mods = p.mods && p.mods.length
          ? ' + ' + p.mods.map(function(m) {
              return m.charAt(0).toUpperCase() + m.slice(1);
            }).join(', ')
          : '';
        items.push('<span class="resp-item"><strong>' + esc(f.name) + '</strong> (' +
          lvl + esc(mods) + ')</span>');
      });
      var projHtml = r.project
        ? '<a href="/projects/' + encodeURIComponent(r.project.slug) + '/">' +
          esc(r.project.name) + '</a>'
        : '&mdash;';
      return '<tr>' +
        '<td><code>@' + esc(r.discordUsername) + '</code></td>' +
        '<td' + (r.project ? '' : ' class="muted"') + '>' + projHtml + '</td>' +
        '<td class="wrap"><div class="resp-list">' +
          (items.length ? items.join(' &middot; ') : '<span class="muted">&mdash;</span>') +
        '</div></td>' +
        '<td class="wrap' + (r.notes ? '' : ' muted') + '">' +
          (r.notes ? esc(r.notes) : '&mdash;') +
        '</td>' +
      '</tr>';
    }).join('');
  }

  function setTab(tab) {
    var valid = tab === 'results' || (tab === 'responses' && state.responses !== null)
      ? tab
      : 'form';
    var paneForm = document.getElementById('pane-form');
    var paneResults = document.getElementById('pane-results');
    var paneResponses = document.getElementById('pane-responses');
    if (paneForm) paneForm.classList.toggle('hide', valid !== 'form');
    if (paneResults) paneResults.classList.toggle('hide', valid !== 'results');
    if (paneResponses) paneResponses.classList.toggle('hide', valid !== 'responses');
    var radio = document.getElementById('tab-' + valid);
    if (radio) radio.checked = true;
  }

  document.querySelectorAll('input[name="survey-tab"]').forEach(function(inp) {
    inp.addEventListener('change', function() {
      setTab(inp.value);
      if (history.replaceState) {
        var nextHash = inp.value === 'form' ? '' : '#' + inp.value;
        history.replaceState(null, '', window.location.pathname + nextHash);
      }
    });
  });

  function syncTabFromHash() {
    var h = window.location.hash.replace(/^#/, '');
    if (h === 'results' || h === 'responses') setTab(h);
    else setTab('form');
  }

  syncTabFromHash();
  window.addEventListener('hashchange', syncTabFromHash);

  var formPane = document.getElementById('pane-form');
  if (formPane) {
    formPane.addEventListener('change', function(ev) {
      var t = ev.target;
      if (!t || t.tagName !== 'INPUT') return;
      var fid = t.getAttribute('data-fmt');
      if (!fid) return;
      if (t.type === 'radio') {
        state.picks[fid] = {
          level: t.value,
          mods: t.value === 'none' ? [] : ((state.picks[fid] && state.picks[fid].mods) || [])
        };
        renderModsCell(fid);
        state.editSeq++;
        state.dirty = true;
        state.saved = false;
        updateStatus();
      } else if (t.type === 'checkbox') {
        var mod = t.getAttribute('data-mod');
        if (!mod) return;
        var cur = (state.picks[fid] && state.picks[fid].mods) || [];
        if (t.checked) {
          if (cur.indexOf(mod) === -1) cur.push(mod);
        } else {
          cur = cur.filter(function(x) { return x !== mod; });
        }
        state.picks[fid].mods = cur;
        state.editSeq++;
        state.dirty = true;
        state.saved = false;
        updateStatus();
      }
    });
  }

  var notesInput = document.getElementById('notes-input');
  if (notesInput) {
    notesInput.addEventListener('input', function() {
      state.notes = notesInput.value;
      state.editSeq++;
      state.dirty = true;
      state.saved = false;
      updateStatus();
    });
  }

  var resetBtn = document.getElementById('btn-reset');
  if (resetBtn) {
    resetBtn.addEventListener('click', function() {
      FORMATS.forEach(function(f) {
        var locked = lockedSet.has(f.id);
        state.picks[f.id] = {level: locked ? 'entered' : 'none', mods: []};
        if (!locked) {
          var noneRadio = document.getElementById('lvl-' + f.id + '-none');
          if (noneRadio) noneRadio.checked = true;
        }
        renderModsCell(f.id);
      });
      state.notes = '';
      if (notesInput) notesInput.value = '';
      state.editSeq++;
      state.dirty = true;
      state.saved = false;
      updateStatus();
    });
  }

  var saveBtn = document.getElementById('btn-save');
  if (saveBtn) {
    saveBtn.addEventListener('click', function() {
      var reqSeq = state.editSeq;
      saveBtn.disabled = true;
      setStatus('<span class="muted">Saving&hellip;</span>');
      fetch('/api/survey', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify({picks: state.picks, notes: state.notes})
      })
        .then(function(r) {
          return r.json().then(function(j) { return {ok: r.ok, body: j}; });
        })
        .then(function(res) {
          if (!res.ok) {
            var errMsg = (res.body && res.body.error) || 'Save failed.';
            setStatus('<span class="no">' + esc(errMsg) + '</span>');
            return;
          }
          state.results = res.body.results;
          if (res.body.responses) state.responses = res.body.responses;
          if (state.editSeq === reqSeq) {
            state.dirty = false;
            state.saved = true;
          }
          updateStatus();
          renderResultsTable();
          renderResponsesTable();
        })
        .catch(function() {
          setStatus('<span class="no">Network error while saving. Please try again.</span>');
        })
        .finally(function() {
          saveBtn.disabled = false;
        });
    });
  }

  var sortSel = document.getElementById('results-sort-select');
  if (sortSel) {
    sortSel.addEventListener('change', function() {
      state.sort = sortSel.value;
      renderResultsTable();
    });
  }

  var filterSel = document.getElementById('admin-filter-select');
  if (filterSel) {
    filterSel.addEventListener('change', function() {
      state.filter = filterSel.value;
      renderResponsesTable();
    });
  }
})();
`;

function renderSignedOutPage(liveTournament?: db.TournamentRow): string {
  const loginHref = '/auth/discord?return_to=%2Farena%2Fsurvey%2F';
  const content = (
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
    </>
  );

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

function renderForbiddenPage(discordUsername: string, liveTournament?: db.TournamentRow): string {
  const content = (
    <>
      <p className='arena-blurb'>
        Community interest survey for upcoming <strong>pkmn.ai</strong> continuous ladders and
        scheduled tournaments.
      </p>
      <div className='form-box signed-out-box'>
        <p>
          Signed in as <code>@{discordUsername}</code>, which is not currently a member of the{' '}
          <strong>pkmn.ai</strong> Discord server. Join the <a href='/chat/'>Discord</a> to
          participate and view community results.
        </p>
        <form
          className='inline-form'
          method='POST'
          action='/auth/logout?return_to=%2Farena%2Fsurvey%2F'
        >
          <button type='submit' className='btn btn-secondary'>Sign out</button>
        </form>
      </div>
    </>
  );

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
                        {modsEnabled ? (
                          <div className='mod-group'>
                            {MODIFIERS.map(mod => {
                              const modId = `mod-${fmt.id}-${mod.id}`;
                              return (
                                <label htmlFor={modId}>
                                  <input
                                    type='checkbox'
                                    id={modId}
                                    data-fmt={fmt.id}
                                    data-mod={mod.id}
                                    checked={pick.mods.includes(mod.id)}
                                  />
                                  <span>{mod.label}</span>
                                </label>
                              );
                            })}
                          </div>
                        ) : (
                          <span className='muted'>—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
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
              {hasSaved ? (
                <>
                  <span className='yes'>Saved</span>{' '}
                  <span className='muted'>
                    — included in community results (editable anytime).
                  </span>
                </>
              ) : (
                'Select formats you would target in ladders or tournaments.'
              )}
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
        {util.raw(safeJsonForScript(clientPayload))}
      </script>
      <script>{util.raw(SURVEY_SCRIPT)}</script>
    </>
  );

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
      sendHtml(res, 403, renderForbiddenPage(discordUsername, liveTournament));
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
  app.get('/arena/survey/', (req, res) => handleGetSurvey(req, res, false));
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
