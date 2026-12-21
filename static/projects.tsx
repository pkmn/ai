import * as fs from 'fs';
import * as path from 'path';

import * as bibtex from '@retorquere/bibtex-parser';
import {html} from 'site';
import * as yaml from 'yaml';

import {parseArenaProjects} from '../db/agents';

import {cite, header, style} from './build';
import {EXT_ICON, Html, raw, slugify} from './util';

export interface ArenaBadge {
  slot: string;
  name: string;
  rank?: number;
  provisional: boolean;
}

export interface ArenaInfo {
  slug: string;
  profileHref?: string;
  bestRank?: number;
  bestElo?: number;
  ladders: ArenaBadge[];
}

export type Engine = string | {name: string; url: string};
export type Company = string | {name: string; url?: string};
export type Logo = string | {file?: string; width: number; height: number};

export interface Project {
  name?: string;
  identifier?: string;
  site?: string;
  paper?: string | string[];
  company?: Company;
  active: number | [number, number];
  license?: string;
  source?: string;
  engine?: Engine | Engine[];
  language?: string | string[];
  platform?: {name: string; url: string}[];
  arena?: {
    owners: {[github: string]: string | number};
    logo?: Logo;
    versioning?: 'canonical';
  };
}

// Hand-curated historical strength ordering used to sort non-Arena projects (and to break ties
// among Arena projects that do not yet have a live rank). Ranked Arena entrants always sort ahead
// of unranked catalog projects by `bestRank`, then `bestElo`.
const RANKING = [
  'Jaxcalibur', // top gen9randbats (94.6% GXE) & beat MDB Bo9
  'Eevenator', // top gen9randbats (2594 Elo/94.0% GXE/2019 Glicko)
  'AWRorus', // top gen9ag & #2 gen9randbats (2432 Elo/93.9% GXE/2015 Glicko)
  'MissingNo.Zero', // #1 in 5 randbats gens & #5 gen9randbats (2453 Elo/93.4% GXE/1999 Glicko)
  'Xatu Zero', // top gen9ou (2002 Elo/88.0% GXE/1876 Glicko), gen9uu & gen9monotype
  'Pokérus', // top gen9ou (1955 Elo/82.4% GXE/1791 Glicko) & #5 gen9ubers
  'Diagenesis', // top VGC Bo1 & Bo3 (1889 Elo/91.0% GXE/1937 Glicko) & #1 vgc.bot OTS/CTS
  'mikumiku', // top VGC (1857 Elo/81.2% GXE/ 1775 Glicko)
  'nessie', // top VGC Bo3 (1639 Elo/75.7% GXE/1714 Glicko)
  'mewstruck', // top VGC (1942 Elo/81.0% GXE/1774 Glicko)
  'openvgc', // top VGC (1929 Elo/80.8% GXE/1771 Glicko)
  'Porygoned', // top VGC (1986 Elo/72.4% GXE/1682 Glicko) & #1 vgc.bot CTS
  'Mocca', // #1 vgc.bot OTS, CTS & CTS Random
  'AsterAI', // #1 vgc.bot CTS (1700+ Glicko)
  'Numbrion', // top gen9randomdoublesbattle (2136 Elo/88.5% GXE/1829 Glicko)
  'Porygon', // beats Foul Play 59.2% (gen4randbats) & 58.2% (gen9randbats)
  'Foul Play', // reached #2 in gen9randbats (~92% GXE) & #10 CG OU (~83% GXE)
  'MetapodV0', // #1 gen1ou & beats Metamon 62.3% (26.7k games)
  'Metamon', // reached #1 gen1ou, 83.6% GXE/1743 Elo/82.4%
  'Team LittleStar', // reached #21 & #22 in gen9ou (1867 Elo, 79-28)
  'PokeCHAD', // 2000+ gen9randbats Elo, ~par with Foul Play
  'RotomDotExe', // 16th on VGC, 1833 Elo/75.6% GXE/1713 Glicko
  'Springtime Haze', // 27th on VGC Bo3, 1639 Elo/75.9% GXE/1716 Glicko & #5 vgc.bot OTS
  'incinference', // 46th on VGC , 1583 Elo/77% GXE/1730 Glicko
  'PokemonTransformer', // gen9randbats 2102 Elo/76.7% GXE/1725 Glicko (pure PPO)
  'Chimera', // #6 vgc.bot OTS Random & #10 OTS
  'hotpot01', // #4 vgc.bot CTS Random & #12 CTS
  'toodlebot', // vgc.bot OTS Random ~1659 Glicko
  'Calm Mind', // VGC 1627 Elo/70.5% GXE/1664 Glicko & #8 vgc.bot CTS
  'Mamun', // top 500 on 7 gen9 singles ladders (#7 UU, #24 LC, #49 Ubers, #348 OU)
  'IHTFP Abra', // reached #8 in gen4randombattle, ~1693 Elo
  'Athena', // reached #33 in gen7randombattle, ~1800 Elo
  'Future Sight', // reached top 1000 in gen8ou, ~1550-1650 Elo
  'Gen3AI', // beats Metamon Kakuna 59.8% (home teams) / ~46% (unfamiliar) in gen3ou
  'Metagrok', // beat pmariglia 61.2% of the time in gen7randombattle
  'laplacestheorems', // VGC Reg M-C 1477 peak Elo
  'Technical Machine', // ??? (1300-1400 Elo?), even record against weaker version of pmariglia
  'antonius1', // VGC Reg M-B 1365 peak Elo (55-45)
  'Tse', // 96.6% vs. RandomPlayer, 78.2% vs. MaxDamage. ~1350 Elo (VGC)
  'leolellisr/poke_RL', // 99.5%* vs. RandomPlayer, 60-85%* vs MaxDamage
  'reuniclusVGC', // "like 98%* vs RandomPlayer and 90%* against MaxDamage"
  'Percymon', // 1270 Elo in gen6randombattle
  'taylorhansen/pokemonshowdown-ai', // beats MaxExpectedDamage "a bit under half of its matches"
  'hsahovic/reinforcement-learning-pokemon-bot', // "~90% vs. RandomPlayer"
  'alphaPoke', // "87-88% vs. RandomPlayer = ~1150 Elo"
  'Showdown AI Competition', // 85% vs. RandomPlayer = *equivalent* to MaxDamage
  'kvchen/showdown-rl', //  ~58% vs. RP(0), ~85% vs. RP(~100%), 10% vs. greedy
  'alexzhang13/reward-shaping-rl', // 95%+ vs. RP(~100%), 50-55% vs. RP(0), <10% vs. MaxAttack
  'blue-sky-sea/Pokemon-MCTS-AI-Master', // 68% vs. RandomPlayer (Gen 4 Doubles)
  'Kalose, Kaya & Kim', // ~60-65% vs. RandomPlayer (Gen 1)
];

export function renderProjectCompanyRow(project: Pick<Project, 'company'>): Html | undefined {
  if (!project.company) return undefined;
  return (
    <tr>
      <td><strong>Company</strong></td>
      <td>
        {typeof project.company === 'string'
          ? project.company
          : project.company.url
            ? <a href={project.company.url} className='subtle'>{project.company.name}</a>
            : project.company.name}
      </td>
    </tr>
  );
}

export function renderProjectActiveRow(
  project: Partial<Pick<Project, 'active'>>
): Html | undefined {
  if (project.active === undefined) return undefined;
  const active = Array.isArray(project.active)
    ? (project.active[0] === project.active[1]
      ? `${project.active[0]}`
      : `${project.active[0]} – ${project.active[1]}`)
    : <>{project.active} – <em>present</em></>;
  return <tr><td><strong>Active</strong></td><td>{active}</td></tr>;
}

export function renderProjectLicenseRow(
  project: Pick<Project, 'license' | 'source'>
): Html | undefined {
  if (project.license) {
    return <tr><td><strong>License</strong></td><td><tt>{project.license}</tt></td></tr>;
  }
  if (project.source) return <tr><td><strong>License</strong></td><td>None</td></tr>;
  return undefined;
}

export function renderProjectSourceRow(project: Pick<Project, 'source'>): Html | undefined {
  if (!project.source) return undefined;
  const identifier = /^https:\/\/git(hub|lab)\.com\//.test(project.source)
    ? project.source.slice(19)
    : project.source;
  return (
    <tr>
      <td><strong>Source</strong></td>
      <td><a href={project.source}>{identifier}</a></td>
    </tr>
  );
}

export function renderProjectEngineRow(project: Pick<Project, 'engine'>): Html | undefined {
  if (!project.engine) return undefined;
  const renderEngine = (e: string | {name: string; url: string}) =>
    typeof e === 'string' ? e : <a href={e.url} className='subtle'>{e.name}</a>;
  return (
    <tr>
      <td><strong>Engine</strong></td>
      <td>
        {Array.isArray(project.engine)
          ? project.engine.map((e, idx) => <>{idx > 0 && ', '}{renderEngine(e)}</>)
          : renderEngine(project.engine)}
      </td>
    </tr>
  );
}

export function renderProjectLanguageRow(project: Pick<Project, 'language'>): Html | undefined {
  if (!project.language) return undefined;
  return (
    <tr>
      <td><strong>Language</strong></td>
      <td>
        {Array.isArray(project.language) ? project.language.join(', ') : project.language}
      </td>
    </tr>
  );
}

const MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

function formatPaperMonth(month: string): string {
  const n = Number(month);
  return Number.isInteger(n) && n >= 1 && n <= 12 ? MONTHS[n - 1] : month;
}

export function renderProjectPaperRow(
  project: Pick<Project, 'paper'>,
  bibliography: {[key: string]: bibtex.Entry}
): Html | undefined {
  if (!project.paper) return undefined;
  const keys = Array.isArray(project.paper) ? project.paper : [project.paper];
  if (keys.length === 0) return undefined;
  if (keys.length === 1) {
    const p = bibliography[keys[0]];
    return <tr>
      <td><strong>Paper</strong></td>
      <td><a href={p.fields.url} className='subtle'><em>{p.fields.title}</em></a></td>
    </tr>;
  }
  const entries = keys.map(k => bibliography[k]);
  const years = new Set(entries.map(p => p.fields.year).filter(Boolean));
  const months = new Set(entries.map(p => p.fields.month).filter(Boolean));
  const showYear = years.size > 1;
  const showMonth = !showYear && years.size === 1 && months.size > 1;
  const formatDate = (p: bibtex.Entry) => {
    if (showYear) return p.fields.year;
    if (showMonth) {
      return p.fields.month
        ? `${formatPaperMonth(p.fields.month)} ${p.fields.year}`
        : p.fields.year;
    }
    return undefined;
  };
  return <tr>
    <td className='paper-label'><strong>Papers</strong></td>
    <td className='paper-stack'>
      {entries.map(p => {
        const date = formatDate(p);
        return <div className='paper-item'>
          <a href={p.fields.url} className='subtle'><em>{p.fields.title}</em></a>
          {date && <>{' '}<span className='paper-date'>({date})</span></>}
        </div>;
      })}
    </td>
  </tr>;
}

const ProjectCard = ({project, bibliography, arenaInfo}: {
  project: Project;
  bibliography: {[key: string]: bibtex.Entry};
  arenaInfo?: ArenaInfo;
}) => {
  const inactive = Array.isArray(project.active);
  const identifier = project.source && /^https:\/\/git(hub|lab).com/.test(project.source)
    ? project.source.slice(19)
    : undefined;
  const primaryPaper = Array.isArray(project.paper) ? project.paper[0] : project.paper;
  const id =
    (project.name ?? identifier ?? primaryPaper ?? project.identifier)!.replaceAll(' ', '');
  const rawLabel = project.name ?? identifier ?? primaryPaper ?? project.identifier ?? '';
  const slug = slugify(rawLabel).toLowerCase();
  const isArena = Boolean(project.arena || arenaInfo);

  const title = project.name ?? <em>{project.identifier ?? identifier}</em>;
  const defaultProfileHref = slug ? `/projects/${encodeURIComponent(slug)}/` : `#${id}`;
  const profileHref = arenaInfo?.profileHref ?? defaultProfileHref;

  return <section
    id={id}
    className='project'
    data-slug={slug}
    data-active={inactive ? undefined : 'true'}
    data-arena={isArena ? 'true' : undefined}
  >
    <h2>
      <a href={`#${id}`} className='subtle'>{title}</a>
      {project.site && <a href={project.site} className='subtle'>{raw(EXT_ICON)}</a>}
    </h2>
    <table>
      {renderProjectCompanyRow(project)}
      {renderProjectPaperRow(project, bibliography)}
      {renderProjectActiveRow(project)}
      {isArena && <tr>
        <td><strong>Arena</strong></td>
        <td>
          <a href={profileHref} className='arena-agent'><strong>{project.name}</strong></a>
          {arenaInfo && arenaInfo.ladders.length > 0 && <>
            {' · '}
            {arenaInfo.ladders.map((b, idx) => <>
              {idx > 0 && ', '}
              <a href={`/arena/ladders/${b.slot}/`} className='subtle'>
                <tt>{b.provisional || b.rank === undefined ? b.name : `${b.name} #${b.rank}`}</tt>
              </a>
            </>)}
          </>}
        </td>
      </tr>}
      {renderProjectLicenseRow(project)}
      {renderProjectSourceRow(project)}
      {renderProjectEngineRow(project)}
      {renderProjectLanguageRow(project)}
      {project.platform && <tr>
        <td><strong>Platform</strong></td>
        <td>
          {Array.isArray(project.platform)
            ? project.platform.map(({name, url}, idx) => <>
              {idx > 0 && ', '}
              <a href={url} className='subtle'>{name}</a>
            </>)
            : project.platform}
        </td>
      </tr>}
    </table>
  </section>;
};

interface CachedProjectsDir {
  key: string;
  bibliography: {[key: string]: bibtex.Entry};
  projects: Project[];
  markdown: string;
  latest: Date;
}

const projectsDirCache = new Map<string, CachedProjectsDir>();

function loadProjectsDir(dir: string): CachedProjectsDir {
  const file = (ext: string) => path.join(dir, `projects.${ext}`);
  const extensions = ['bib', 'dj', 'tsx', 'yml'];
  const mtimeParts: string[] = [];
  let latest = new Date(0);
  for (const ext of extensions) {
    const f = file(ext);
    if (!fs.existsSync(f)) {
      mtimeParts.push(`${ext}:0`);
      continue;
    }
    const st = fs.statSync(f);
    mtimeParts.push(`${ext}:${st.mtimeMs}`);
    if (latest < st.mtime) latest = st.mtime;
  }
  const key = mtimeParts.join('|');
  const hit = projectsDirCache.get(dir);
  if (hit?.key === key) return hit;

  const bib = bibtex.parse(fs.readFileSync(file('bib'), 'utf8'), {sentenceCase: false});
  if (bib.errors.length) {
    throw new Error(`Error parsing projects.bib: ${bib.errors.map(e => e.error).join(', ')}`);
  }

  const bibliography: {[key: string]: bibtex.Entry} = {};
  for (const entry of bib.entries) {
    const entryKey = entry.key === 'DellAcqua:2022'
      ? 'Dell’Acqua:2022'
      : entry.key;
    bibliography[entryKey] = entry;
  }

  const projects: Project[] = yaml.parse(fs.readFileSync(file('yml'), 'utf8'));
  const markdown = html.render(fs.readFileSync(file('dj'), 'utf8'));
  const cached: CachedProjectsDir = {key, bibliography, projects, markdown, latest};
  projectsDirCache.set(dir, cached);
  return cached;
}

export function page(
  dir: string,
  arenaByName?: ReadonlyMap<string, ArenaInfo>
) {
  const {bibliography, projects: rawProjects, markdown, latest} = loadProjectsDir(dir);
  const projects = [...rawProjects];
  const rankIndex = (p: Project) => {
    const id = p.name ?? (p.source && /^https:\/\/git(hub|lab).com/.test(p.source)
      ? p.source.slice(19)
      : p.identifier!);
    const index = RANKING.indexOf(id);
    return index >= 0 ? index : Infinity;
  };
  const startYear = (p: Project) => Array.isArray(p.active) ? p.active[0] : p.active;
  projects.sort((a, b) => {
    const aArena = a.name ? arenaByName?.get(a.name) : undefined;
    const bArena = b.name ? arenaByName?.get(b.name) : undefined;
    const aLiveRank = aArena?.bestRank;
    const bLiveRank = bArena?.bestRank;

    if (aLiveRank !== undefined && bLiveRank !== undefined) {
      if (aLiveRank !== bLiveRank) return aLiveRank - bLiveRank;
      const eloDiff = (bArena?.bestElo ?? 0) - (aArena?.bestElo ?? 0);
      if (eloDiff !== 0) return eloDiff;
    } else if (aLiveRank !== undefined) {
      return -1;
    } else if (bLiveRank !== undefined) {
      return 1;
    }

    const aIdx = rankIndex(a);
    const bIdx = rankIndex(b);
    if (aIdx !== bIdx) return aIdx - bIdx;

    return startYear(a) - startYear(b);
  });

  const description =
    'Directory of competitive Pokémon AI battling projects, Pokémon Showdown bots, Arena ' +
    'ladder agents, research frameworks, and papers.';

  return {
    path: '/projects/',
    title: 'Projects | pkmn.ai',
    description,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      name: 'pkmn.ai Projects',
      url: 'https://pkmn.ai/projects/',
      description,
      keywords: [
        'competitive Pokémon AI',
        'Pokémon battle AI',
        'Pokémon battling AI',
      ],
    },
    style: `
      main { width: 100%; }
      .description { text-align: center; }
      .arena-agent { white-space: nowrap; }
      td:first-child { width: 8ch; }
      .paper-label { vertical-align: top; }
      .paper-stack { padding-top: 0; padding-bottom: 0; }
      .paper-item { padding: 0.33rem 0; }
      .paper-item + .paper-item { border-top: 1px solid rgb(var(--fg-base) / 12%); }
      .paper-date { color: rgb(var(--fg-base) / 55%); font-size: 0.9em; white-space: nowrap; }
      h2 svg {
        display: inline-block;
        width: 0.7em;
        height: 0.7em;
        margin-left: 0.25em;
        vertical-align: middle;
      }
      ${style}`,
    header: header('Projects'),
    content: <>
      <section><div className='description'>{raw(markdown)}</div></section>
      <nav className='hide' aria-label='Project status filter'>
        <ul>
          <li>
            <input type='radio' value='active' name='radio' id='active' />
            <label htmlFor='active'>Active</label>
          </li>
          {' — '}
          <li>
            <input type='radio' value='all' name='radio' id='all' checked={true} />
            <label htmlFor='all'>All</label>
          </li>
          {' — '}
          <li>
            <input type='radio' value='inactive' name='radio' id='inactive' />
            <label htmlFor='inactive'>Inactive</label>
          </li>
        </ul>
      </nav>
      {projects.map(project => <ProjectCard
        project={project}
        bibliography={bibliography}
        arenaInfo={project.name ? arenaByName?.get(project.name) : undefined}
      />)}
      {raw(cite('Projects', latest))}
    </>,
  };
}

export interface ReassignDeveloperResult {
  yaml: string;
  previousProject?: string;
  targetProject?: string;
}

// Surgically edits `arena.owners` inside `projects.yml` via `yaml.parseDocument` so inline comments
// (e.g. `# September 6`) and flow arrays (`[2011, 2011]`) across the catalog remain untouched.
// Removing the sole owner of Project A leaves `owners: {}` rather than deleting `arena:`, keeping
// Project A's existing versions active on ladders while blocking further code uploads to Project A.
export function reassignDeveloperInProjectsYaml(
  projectsYaml: string,
  githubLogin: string,
  targetSlug?: string,
  smogonSpec?: string | number
): ReassignDeveloperResult {
  const cleanLogin = githubLogin.trim();
  if (!cleanLogin) {
    throw new Error('GitHub login is required');
  }
  const loginLower = cleanLogin.toLowerCase();
  const doc = yaml.parseDocument(projectsYaml);
  if (!yaml.isSeq(doc.contents)) {
    throw new Error('projects.yml must parse to a YAML sequence');
  }

  let previousProject: string | undefined;
  let capturedSmogon: string | number | undefined;
  let preservedKey = cleanLogin;
  let targetMap: yaml.YAMLMap | undefined;
  let targetProject: string | undefined;
  const cleanTargetSlug = targetSlug ? slugify(targetSlug.trim()).toLowerCase() : undefined;

  for (const item of doc.contents.items) {
    if (!yaml.isMap(item)) continue;
    const arenaNode = item.get('arena', true);
    if (!yaml.isMap(arenaNode)) continue;

    const nameNode = item.get('name', true);
    const nameVal = yaml.isScalar(nameNode) ? (nameNode.value as unknown) : undefined;
    const name = typeof nameVal === 'string' ? nameVal.trim() : '';
    const slug = slugify(name).toLowerCase();

    if (cleanTargetSlug && slug === cleanTargetSlug) {
      targetMap = arenaNode;
      targetProject = name;
    }

    const ownersNode = arenaNode.get('owners', true);
    if (yaml.isMap(ownersNode)) {
      for (const pair of [...ownersNode.items]) {
        const keyStr = yaml.isScalar(pair.key) && typeof pair.key.value === 'string'
          ? pair.key.value
          : '';
        if (keyStr.trim().toLowerCase() === loginLower) {
          preservedKey = keyStr.trim();
          if (
            yaml.isScalar(pair.value) &&
            pair.value.value !== undefined &&
            pair.value.value !== null
          ) {
            capturedSmogon = pair.value.value as string | number;
          }
          previousProject = name;
          ownersNode.delete(pair.key);
          if (ownersNode.items.length === 0) {
            ownersNode.flow = true;
          }
        }
      }
    }
  }

  if (cleanTargetSlug) {
    if (!targetMap || !targetProject) {
      throw new Error(`Target Arena project "${targetSlug}" not found in projects.yml`);
    }
    const resolvedSmogon = smogonSpec ?? capturedSmogon;
    if (resolvedSmogon === undefined || String(resolvedSmogon).trim() === '') {
      throw new Error(
        `Smogon account is required when assigning new developer "${cleanLogin}" ` +
        '(pass --smogon <username.id|id|username>)'
      );
    }
    const existingOwners = targetMap.get('owners', true);
    let ownersMap: yaml.YAMLMap;
    if (yaml.isMap(existingOwners)) {
      ownersMap = existingOwners;
    } else {
      ownersMap = new yaml.YAMLMap();
      targetMap.set('owners', ownersMap);
    }
    ownersMap.flow = false;
    ownersMap.set(
      smogonSpec !== undefined ? cleanLogin : preservedKey,
      resolvedSmogon
    );
  } else if (!previousProject) {
    throw new Error(`Developer "${cleanLogin}" is not currently assigned to any Arena project`);
  }

  const outYaml = doc.toString();
  parseArenaProjects(outYaml, '');
  return {yaml: outYaml, previousProject, targetProject};
}
