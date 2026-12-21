// Based on the MIT licensed matklad/matklad.github.io:
// https://github.com/matklad/matklad.github.io/blob/master/LICENSE-MIT

require('source-map-support').install();

import {AsyncLocalStorage} from 'async_hooks';
import * as nodeFs from 'fs';
import * as http from 'http';
import * as path from 'path';

import favicons from 'favicons';
import * as site from 'site';

import {ALL_SLOTS, DB_PATH, Database, parseArenaProjects} from '../db';
import {buildClientAssets, getInlineChromeScripts} from '../server/bundle';
import * as viewer from '../server/viewer';

import * as glossary from './glossary';
import * as research from './research';
import {ARENA_RESTART_BANNER_TEXT} from './ui/format';
import {
  Html,
  applySvgColorScheme,
  escapeHtml,
  hasSvgColorScheme,
  raw,
  root,
  safeJson,
  writeFileAtomic,
} from './util';

export {ARENA_RESTART_BANNER_TEXT};

const fs = site.fs;

const PUBLIC = root('public');
const STATIC = root('static');
const IS_PRODUCTION =
  process.env.NODE_ENV === 'production' || nodeFs.existsSync('/var/lib/pkmn');

export interface AccountProfile {
  authenticated: boolean;
  username?: string;
  avatarUrl?: string;
}

export const accountContext = new AsyncLocalStorage<AccountProfile>();

const ACCOUNT_LINK_RE = /<a\b[^>]*\bid="account-link"[^>]*>([\s\S]*?<\/svg>)<\/a>/;

// Injects the authenticated user's avatar and tooltip directly into SSR HTML (both dynamic
// `Renderer.render` output and pre-built `public/**/*.html` pages served by Node), leaving
// signed-out pages untouched.
export function applyAccountProfile(html: string, account?: AccountProfile): string {
  if (!account?.authenticated || !ACCOUNT_LINK_RE.test(html)) return html;
  const label = account.username ? `Account (@${account.username})` : 'Account';
  const avatarUrl = account.avatarUrl;
  let out = html;
  if (avatarUrl) {
    const preload =
      `<link rel="preload" as="image" href="${escapeHtml(avatarUrl)}"` +
      ' referrerpolicy="no-referrer">';
    out = out.replace('</head>', () => `${preload}</head>`);
  }
  return out.replace(ACCOUNT_LINK_RE, (_, svg: string) => {
    const cls = avatarUrl ? 'subtle has-avatar' : 'subtle';
    const img = avatarUrl
      ? `<img src="${escapeHtml(avatarUrl)}" alt="" referrerpolicy="no-referrer">`
      : '';
    return (
      `<a id="account-link" href="/account/" class="${cls}"` +
      ` aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${svg}${img}</a>`
    );
  });
}

interface SiteMenuItem {
  href: string;
  label: string;
  match: (normalizedPath: string) => boolean;
  sub?: boolean;
}

const SITE_MENU_LADDERS: readonly SiteMenuItem[] = ALL_SLOTS.map(slot => ({
  href: `/arena/ladders/${slot}/`,
  label: slot.toUpperCase(),
  match: p => p === `/arena/ladders/${slot}`,
  sub: true,
}));

const SITE_MENU_PRIMARY: readonly SiteMenuItem[] = [
  {
    href: '/arena/',
    label: 'Arena',
    match: p => p === '/arena' || p === '/arena/survey',
  },
  {
    href: '/arena/battles/',
    label: 'Battles',
    match: p => p === '/arena/battles' || p.startsWith('/arena/battles/'),
  },
  // `Ladders` and `Tournaments` intentionally link to `/arena/` rather than `#ladders` /
  // `#tournaments`: `/arena/` fits on roughly one viewport, so fragment jumps barely scroll
  // while hiding the top menu and account controls (`#tournaments` may become useful if the
  // tournament list grows long).
  {
    href: '/arena/',
    label: 'Ladders',
    match: p =>
      p.startsWith('/arena/ladders/') &&
      !SITE_MENU_LADDERS.some(item => item.match(p)),
  },
  ...SITE_MENU_LADDERS,
  {
    href: '/arena/',
    label: 'Tournaments',
    match: p => p.startsWith('/arena/tournaments/'),
  },
  {
    href: '/arena/stats/',
    label: 'Stats',
    match: p => p === '/arena/stats' || p.startsWith('/arena/stats/'),
  },
  {
    href: '/projects/',
    label: 'Projects',
    match: p => p === '/projects' || p.startsWith('/projects/'),
  },
  {
    href: '/arena/rules/',
    label: 'Rules',
    match: p => p === '/arena/rules',
  },
];

const SITE_MENU_SECONDARY: readonly SiteMenuItem[] = [
  {
    href: '/wiki/',
    label: 'Wiki',
    match: p => p === '/wiki' || p.startsWith('/wiki/'),
  },
  {
    href: '/research/',
    label: 'Research',
    match: p => p === '/research',
  },
  {
    href: '/glossary/',
    label: 'Glossary',
    match: p => p === '/glossary',
  },
  {
    href: '/chat/',
    label: 'Discord',
    match: () => false,
  },
];

export function formatTopNav(pagePath: string): string {
  const normalized = pagePath.replace(/\/+$/, '') || '/';
  const renderItem = (item: SiteMenuItem) => {
    const active = item.match(normalized);
    return (
      <a
        href={item.href}
        className={item.sub ? 'subtle site-menu-sub' : 'subtle'}
        aria-current={active ? 'page' : undefined}
      >
        {active ? <strong>{item.label}</strong> : item.label}
      </a>
    );
  };
  return String(
    <div id='top-nav'>
      <details id='site-menu'>
        <summary aria-label='Navigation menu' title='Menu'>
          <svg className='menu-icon' viewBox='0 0 20 20' aria-hidden='true'>
            <path
              d='M3 5.5h14M3 10h14M3 14.5h14'
              fill='none'
              stroke='currentColor'
              strokeWidth='2'
              strokeLinecap='round'
            />
          </svg>
        </summary>
        <div className='site-menu-panel' role='navigation' aria-label='Site navigation'>
          {SITE_MENU_PRIMARY.map(renderItem)}
          <hr />
          {SITE_MENU_SECONDARY.map(renderItem)}
        </div>
      </details>
    </div>
  );
}

export const TOP_CONTROLS = String(
  <div id='top-controls'>
    <button
      type='button'
      id='theme-toggle'
      aria-label='Theme: System'
      title='Theme: System'
    >
      <svg className='theme-icon theme-icon-system' viewBox='0 0 20 20' aria-hidden='true'>
        <circle cx='10' cy='10' r='7.5' fill='none' stroke='currentColor' strokeWidth='2' />
        <path d='M10 2.5a7.5 7.5 0 0 0 0 15Z' fill='currentColor' />
      </svg>
      <svg className='theme-icon theme-icon-light' viewBox='0 0 20 20' aria-hidden='true'>
        <circle cx='10' cy='10' r='4' fill='currentColor' />
        <path
          d={
            'M10 1v2.5M10 16.5V19M1 10h2.5M16.5 10H19' +
            'M3.6 3.6l1.8 1.8M14.6 14.6l1.8 1.8M3.6 16.4l1.8-1.8M14.6 5.4l1.8-1.8'
          }
          fill='none'
          stroke='currentColor'
          strokeWidth='2'
          strokeLinecap='round'
        />
      </svg>
      <svg className='theme-icon theme-icon-dark' viewBox='0 0 20 20' aria-hidden='true'>
        <path d='M16.5 12.2A7 7 0 0 1 7.8 3.5a7 7 0 1 0 8.7 8.7z' fill='currentColor' />
      </svg>
    </button>
    <a
      id='account-link'
      href='/account/'
      className='subtle'
      aria-label='Account'
      title='Account'
    >
      <svg className='account-icon' viewBox='0 0 20 20' aria-hidden='true'>
        <circle cx='10' cy='10' r='7.5' fill='none' stroke='currentColor' strokeWidth='2' />
        <circle cx='10' cy='7.5' r='2.5' fill='currentColor' />
        <path
          d='M4.5 15.1C5.3 12.5 7.4 11.3 10 11.3s4.7 1.2 5.5 3.8a7.5 7.5 0 0 1-11 0Z'
          fill='currentColor'
        />
      </svg>
    </a>
  </div>
);

export function formatLiveTournamentBanner(tournament?: {id: string; name: string}): string {
  if (!tournament) return '';
  const href = `/arena/tournaments/${encodeURIComponent(tournament.id)}/`;
  return String(
    <div id='topbar'>
      <a href={href} className='subtle'>
        <span>{'\u25cf'} LIVE</span> {tournament.name}
      </a>
    </div>
  );
}

export function formatArenaRestartBanner(restarting?: boolean): string {
  if (!restarting) return '';
  return String(<div id='topbar' className='restarting'>{ARENA_RESTART_BANNER_TEXT}</div>);
}

export function injectLiveBanner(
  headerHtml: Html | string | undefined,
  tournament?: {id: string; name: string},
  restarting?: boolean
): string | undefined {
  const headerStr = headerHtml !== undefined ? String(headerHtml) : undefined;
  const banner = formatLiveTournamentBanner(tournament) || formatArenaRestartBanner(restarting);
  if (!banner || headerStr?.includes('id="topbar"')) return headerStr;
  return headerStr ? `${banner}\n  ${headerStr}` : banner;
}

const LIVE_TOPBAR_RE =
  /<div id="topbar"><a [^>]*>[\s\S]*?<\/a><\/div>\s*/g;

// Keeps pre-built static `.dj` pages in `publicDir` (`index.html`, `rules/`, `glossary/`, etc.)
// synchronized when a tournament transitions into or out of `status = 'running'` at runtime
// without requiring a full `npm run build` — skipping pages with the permanent Under Construction
// `#topbar` banner and 0-byte hyperlink stubs.
export function syncStaticLiveBanner(
  publicDir: string,
  tournament?: {id: string; name: string}
) {
  if (!nodeFs.existsSync(publicDir)) return;
  const banner = formatLiveTournamentBanner(tournament);

  if (tournament) {
    const stub = path.join(publicDir, 'arena', 'tournaments', tournament.id, 'index.html');
    if (!nodeFs.existsSync(stub)) {
      nodeFs.mkdirSync(path.dirname(stub), {recursive: true});
      nodeFs.writeFileSync(stub, '', 'utf8');
    }
  }

  const visitDir = (dir: string, relDir: string) => {
    for (const entry of nodeFs.readdirSync(dir, {withFileTypes: true})) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (rel === 'arena') {
          const rulesDir = path.join(full, 'rules');
          if (nodeFs.existsSync(rulesDir)) visitDir(rulesDir, 'arena/rules');
          continue;
        }
        if (
          rel === 'api' ||
          rel === 'assets' ||
          rel === 'chat' ||
          rel === 'account' ||
          rel === 'projects' ||
          rel === 'wiki'
        ) {
          continue;
        }
        visitDir(full, rel);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.html')) continue;
      const rawHtml = nodeFs.readFileSync(full, 'utf8');
      if (!rawHtml || rawHtml.includes('Under Construction:')) continue;
      if (!rawHtml.includes('<header>')) continue;

      const stripped = rawHtml.replace(LIVE_TOPBAR_RE, '');
      const updated = banner
        ? stripped.replace('<header>', () => `<header>${banner}\n  `)
        : stripped;
      if (updated !== rawHtml) {
        writeFileAtomic(full, updated);
      }
    }
  };

  visitDir(publicDir, '');
}

export interface Page extends Omit<site.page.Page, 'content' | 'header'> {
  description?: string;
  header?: Html | string;
  content: Html | string;
  headScript?: string;
  preconnect?: readonly string[];
  preloadImages?: readonly string[];
  topControls?: boolean;
  noindex?: boolean;
  jsonLd?: Record<string, unknown>;
}

export class Renderer extends site.page.Renderer {
  private readonly siteConfig: site.page.Site;
  liveBannerProvider?: () => string;
  minify: boolean;

  constructor(options: site.page.Site) {
    super(options);
    this.siteConfig = options;
    this.liveBannerProvider = undefined;
    this.minify = false;
  }

  override create(name: string, page: Page, replace?: (s: string) => string) {
    const headerStr = page.header !== undefined ? String(page.header) : undefined;
    super.create(name, {...page, header: headerStr, content: String(page.content)}, replace);
  }

  override render(page: Page, replace?: (s: string) => string) {
    const {earlyTheme: earlyThemeScript, chrome: chromeScript} = getInlineChromeScripts(
      this.siteConfig.public
    );
    const script = page.script ? `${chromeScript}\n${page.script}` : chromeScript;
    const banner = this.liveBannerProvider?.() ?? '';
    const rawHeader = page.header !== undefined ? String(page.header) : undefined;
    const withBanner = banner && !rawHeader?.includes('id="topbar"')
      ? (rawHeader ? `${banner}\n  ${rawHeader}` : banner)
      : rawHeader;
    let headerHtml = withBanner;
    if (page.topControls !== false) {
      if (!headerHtml?.includes('id="top-nav"')) {
        const topNav = formatTopNav(page.path);
        headerHtml = headerHtml ? `${headerHtml}\n  ${topNav}` : topNav;
      }
      if (!headerHtml?.includes('id="top-controls"')) {
        headerHtml = headerHtml ? `${headerHtml}\n  ${TOP_CONTROLS}` : TOP_CONTROLS;
      }
    }

    const pageDescription = escapeHtml(page.description ?? this.siteConfig.description);
    const robotsTag = page.noindex ? '<meta name="robots" content="noindex">' : '';
    const jsonLdTag = page.jsonLd
      ? `<script type="application/ld+json">${safeJson(page.jsonLd)}</script>`
      : '';
    const preconnectTags = (page.preconnect ?? [])
      .map(origin => `<link rel="preconnect" href="${escapeHtml(origin)}">`)
      .join('');
    const preloadTags = (page.preloadImages ?? [])
      .map(
        href => `<link rel="preload" as="image" href="${escapeHtml(href)}" fetchpriority="high">`
      )
      .join('');
    const headScriptTag = page.headScript ? `<script>${page.headScript}</script>` : '';
    const head =
      `${robotsTag}${jsonLdTag}${preconnectTags}${preloadTags}` +
      `<script>${earlyThemeScript}</script>${headScriptTag}${page.head ?? ''}`;

    const rendered = super.render(
      {
        ...page,
        path: escapeHtml(page.path),
        description: pageDescription,
        header: headerHtml,
        content: String(page.content),
        head,
        script,
      },
      undefined,
      {minify: this.minify, analytics: IS_PRODUCTION}
    );
    const withAccount = this.minify
      ? rendered
      : applyAccountProfile(rendered, accountContext.getStore());
    return replace ? replace(withAccount) : withAccount;
  }
}

export const renderer = new Renderer({
  public: PUBLIC,
  analytics: 'G-LQ8TW28Z7Q',
  description: 'The home of competitive Pokémon artificial intelligence',
  url: 'https://pkmn.ai',
  stylesheet: path.join(STATIC, 'style', 'index.css'),
  highlight: true,
});

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export const cite = (title: string, date: Date, p?: string) => {
  const t = title.slice(title.lastIndexOf(' ') + 1).toLowerCase();
  const year = date.getUTCFullYear();
  const bib = `\n@online{pkmn${year}${t},\n` +
    `  title  = "Competitive Pokémon Artificial Intelligence ${title}",\n` +
    '  author = "pkmn.ai",\n' +
    `  month  = "${MONTHS[date.getUTCMonth()]}",\n` +
    `  year   = "${year}",\n` +
    `  url    = "https://pkmn.ai/${p ?? t}/"\n` +
    '}\n';
  return String(
    <section id='citation'>
      <figure className='code'><code><pre>{bib}</pre></code></figure>
    </section>
  );
};

export const header = (title: Html | string, wip = false) => String(<>
  {wip && <div id='topbar'>Under Construction: please excuse any temporary placeholders</div>}
  <div className='site-title'><a href='/' className='subtle'>pkmn.ai</a></div>
  <h1>{title}</h1>
</>);

export const style = ' [id] { scroll-margin-top: 2rem; }';

export function renderErrorPage(
  code: number,
  liveTournament?: {id: string; name: string}
): string {
  return renderer.render({
    title: `${code} | pkmn.ai`,
    header: injectLiveBanner(header(`${code}`), liveTournament),
    path: '',
    canonical: false,
    id: 'error',
    content: <p>{http.STATUS_CODES[code] ?? 'Error'}</p>,
    style: `
      #error header > h1 {
        text-decoration: none;
        font-size: 20vh;
        margin: 0;
      }
      #error main {
        font-size: 1.5em;
        position: relative;
        top: -6vh;
      }`,
  });
}

export function renderMaintenancePage(): string {
  return renderer.render({
    title: 'Maintenance | pkmn.ai',
    header: (
      <>
        <div id='topbar' className='restarting'>
          Scheduled maintenance — back shortly
        </div>
        <h1><a href='/' className='subtle'>pkmn.ai</a></h1>
      </>
    ),
    path: '',
    canonical: false,
    id: 'maintenance',
    topControls: false,
    content: (
      <>
        <p>
          <strong>pkmn.ai</strong> is briefly down for a planned update. Please try again in a
          moment.
        </p>
        <p className='note'>
          See <a href='/chat'>Discord</a> for updates.
        </p>
      </>
    ),
    style: `
      #maintenance main {
        text-align: center;
      }
      #maintenance p.note {
        color: rgb(var(--fg-base) / 60%);
        font-size: 0.9em;
      }`,
  });
}

const build = async (rebuild?: boolean) => {
  fs.mkdir(path.join(PUBLIC));

  let actual = fs.list(PUBLIC);
  let expected = new Set([
    'assets', 'projects', 'research', 'concepts', 'glossary', 'release', 'chat', 'arena',
    'account', 'wiki', 'background', 'index.html', 'favicon.svg',
    'cc.svg', 'by.svg', 'sa.svg', 'projects.bib', 'research.bib', 'llms.txt', 'robots.txt',
  ]);
  buildClientAssets(PUBLIC);
  if (!rebuild) {
    const icons = await favicons(path.join(STATIC, 'favicon.svg'), {path: PUBLIC});
    for (const icon of icons.images) {
      if (/(yandex|apple)/.test(icon.name)) continue;
      fs.write(path.join(PUBLIC, icon.name), icon.contents);
      expected.add(icon.name);
    }
  }

  const hasExistingDb = nodeFs.existsSync(DB_PATH);
  const db = hasExistingDb ? new Database(DB_PATH, {readOnly: true}) : undefined;
  const getRunning = () => {
    if (!db) return undefined;
    try {
      return db.getRunningTournament();
    } catch {
      return undefined;
    }
  };
  try {
    renderer.minify = true;
    renderer.liveBannerProvider = () => formatLiveTournamentBanner(getRunning());

    for (const code of [400, 401, 403, 404, 500, 502, 503, 504]) {
      const page = `${code}.html`;
      fs.write(path.join(PUBLIC, page), renderErrorPage(code));
      expected.add(page);
    }
    fs.write(path.join(PUBLIC, 'maintenance.html'), renderMaintenancePage());
    expected.add('maintenance.html');

    // `@untitaker/hyperlink` (`hyperlink public --check-anchors`) has no CLI flag or config option
    // to ignore non-static routes (`--help` only exposes `--check-anchors`, `--sources`, `-j`, and
    // `--github-actions`). Routes linked from `.dj` content or `#site-menu` that are Nginx
    // redirects (`/chat`) or dynamic SSR routes (`/account`, `/arena`, `/arena/ladders/*`,
    // `/projects`, `/wiki`, and any active live tournament banner target) therefore get 0-byte
    // `index.html` stubs on disk so `npm run lint` does not report broken links, while Nginx and
    // Polka's `serve-static` wrapper bypass them at runtime.
    const projectsDir = path.join(PUBLIC, 'projects');
    if (fs.exists(projectsDir)) fs.remove(projectsDir);
    const ladderStubPaths = ALL_SLOTS.map(slot => `arena/ladders/${slot}`);
    for (const placeholder of [
      'chat', 'account', 'arena', 'arena/battles', 'arena/stats', 'arena/survey',
      ...ladderStubPaths, 'projects', 'wiki',
    ]) {
      const file = path.join(PUBLIC, placeholder, 'index.html');
      fs.mkdir(path.dirname(file));
      fs.write(file, '');
    }
    // Copy resolved Arena project logos into `public/projects/<slug><ext>` so Nginx serves them
    // directly from disk (with immutable 1-year caching on `?v=<hash>`) without hitting Node.
    const avatarsDir = path.join(STATIC, 'avatars');
    const projectsYmlPath = path.join(STATIC, 'projects.yml');
    if (nodeFs.existsSync(avatarsDir) && nodeFs.existsSync(projectsYmlPath)) {
      const projectsYaml = nodeFs.readFileSync(projectsYmlPath, 'utf8');
      for (const proj of parseArenaProjects(projectsYaml, avatarsDir)) {
        if (!proj.logo) continue;
        const src = path.join(avatarsDir, proj.logo);
        if (!nodeFs.existsSync(src)) continue;
        const ext = (path.extname(proj.logo) || '.png').toLowerCase();
        fs.copy(src, path.join(projectsDir, `${proj.slug}${ext}`));
        if (ext === '.svg') {
          const svg = nodeFs.readFileSync(src, 'utf8');
          if (hasSvgColorScheme(svg)) {
            fs.write(
              path.join(projectsDir, `${proj.slug}.light.svg`),
              applySvgColorScheme(svg, 'light')
            );
            fs.write(
              path.join(projectsDir, `${proj.slug}.dark.svg`),
              applySvgColorScheme(svg, 'dark')
            );
          }
        }
      }
    }
    const runningTournament = getRunning();
    if (runningTournament) {
      const tourStub = path.join(
        PUBLIC,
        'arena',
        'tournaments',
        runningTournament.id,
        'index.html'
      );
      fs.mkdir(path.dirname(tourStub));
      fs.write(tourStub, '');
    }

    const files = [
      'favicon.svg', 'cc.svg', 'by.svg', 'sa.svg', 'projects.bib', 'research.bib', 'llms.txt',
      'robots.txt',
    ];
    for (const file of files) {
      fs.copy(path.join(STATIC, file), path.join(PUBLIC, file));
    }
    // Deliberate break from the site's no-"bot" stylistic policy for SEO metadata; reused below in
    // homepage JSON-LD `WebSite.description` (not user-visible copy) intentionally.
    const homeDescription =
      'The home of competitive Pokémon AI — live battles, rated ladders, Pokémon Showdown bot ' +
      'leaderboards, projects, research papers, concepts, and glossary.';
    fs.write(path.join(PUBLIC, 'index.html'), renderer.render({
      id: 'home',
      title: 'pkmn.ai — the home of competitive Pokémon AI',
      description: homeDescription,
      header: <h1>pkmn.ai</h1>,
      path: '/',
      jsonLd: {
        '@context': 'https://schema.org',
        '@graph': [
          {
            '@type': 'WebSite',
            name: 'pkmn.ai',
            url: 'https://pkmn.ai/',
            description: homeDescription,
            keywords: [
              'competitive Pokémon AI',
              'Pokémon battle AI',
              'Pokémon battling AI',
              'Pokémon ladder AI',
              'Pokémon Showdown AI',
            ],
          },
          {
            '@type': 'Organization',
            name: 'pkmn.ai',
            url: 'https://pkmn.ai/',
            logo: 'https://pkmn.ai/android-chrome-512x512.png',
            sameAs: ['https://github.com/pkmn/ai', 'https://pkmn.cc'],
          },
        ],
      },
      content: raw(
        site.html.render(fs.read(path.join(STATIC, 'index.dj')).replace('<a', '<a class="subtle"'))
      ),
    }));

    renderer.create('glossary', glossary.page(STATIC));
    renderer.create('research', research.page(STATIC));

    viewer.renderPage(PUBLIC);
    const pruneArena = (dir: string, relDir: string) => {
      for (const entry of nodeFs.readdirSync(dir, {withFileTypes: true})) {
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (rel === 'viewer') continue;
          pruneArena(full, rel);
          if (nodeFs.readdirSync(full).length === 0) nodeFs.rmdirSync(full);
          continue;
        }
        const keep =
          rel === 'index.html' ||
          rel === 'battles/index.html' ||
          rel === 'stats/index.html' ||
          rel === 'survey/index.html' ||
          rel === 'rules/index.html' ||
          ALL_SLOTS.some(slot => rel === `ladders/${slot}/index.html`) ||
          (runningTournament !== undefined &&
            rel === `tournaments/${runningTournament.id}/index.html`) ||
          /(?:\.tar\.zst|\.log\.json)$/i.test(entry.name);
        if (!keep) nodeFs.unlinkSync(full);
      }
    };
    pruneArena(path.join(PUBLIC, 'arena'), '');

    const pages: {[page: string]: {title: string; description: string; out?: string}} = {
      background: {
        title: 'Background',
        description:
          'Background and motivation for competitive Pokémon artificial intelligence research on ' +
          'pkmn.ai.',
      },
      rules: {
        title: 'Rules',
        description:
          'Rules, qualification criteria, hardware limits, and Pokémon Showdown protocol for ' +
          'submitting competitive Pokémon AI bots to pkmn.ai ladders and tournaments.',
        out: 'arena/rules',
      },
      release: {
        title: 'Responsible Release',
        description:
          'Responsible release guidelines for competitive Pokémon AI projects, model weights, ' +
          'datasets, and Pokémon Showdown integrations.',
      },
    };
    for (const [page, {title, description, out}] of Object.entries(pages)) {
      const target = out ?? page;
      const file = path.join(STATIC, `${page}.dj`);
      const citation = page === 'background' ? cite(title, fs.stat(file).mtime) : '';
      const rendered = site.html.render(fs.read(file));
      const body = page === 'rules'
        ? rendered.replaceAll('href="/llms.txt/"', 'href="/llms.txt"')
        : rendered;
      const wip = page === 'background';
      const heading = page === 'rules'
        ? <a href='/arena/' className='subtle'>{title}</a>
        : title;
      renderer.create(target, {
        path: `/${target}/`,
        style: page === 'release' ? `
          span.email b { display: none; }
          span.email { font-family: monospace; }
      ` : page === 'background' ? style : '',
        title: `${title} | pkmn.ai`,
        description,
        header: header(heading, wip),
        noindex: wip,
        content: <>{raw(body)}{raw(citation)}</>,
      });
    }

    const priv = root('private', 'build.js');
    if (fs.exists(priv)) require(priv)(renderer, expected);

    const conceptsDescription =
      'Core concepts in competitive Pokémon AI and battling: baselines, complexity, battle ' +
      'engines, Pokémon Showdown protocol, and game variants.';
    renderer.create('concepts', {
      path: '/concepts/',
      title: 'Concepts | pkmn.ai',
      description: conceptsDescription,
      jsonLd: {
        '@context': 'https://schema.org',
        '@type': 'CollectionPage',
        name: 'pkmn.ai Concepts',
        url: 'https://pkmn.ai/concepts/',
        description: conceptsDescription,
        keywords: [
          'competitive Pokémon AI',
          'Pokémon battling AI',
          'Pokémon battle AI',
        ],
      },
      style: `
      ul {
        margin-top: 3em;
        padding: 0;
        text-align: center;
      }
      li {
        margin-bottom: 0.5rem;
        line-height: 1.15;
        list-style: none;
      }`,
      header: header('Concepts'),
      content: raw(site.html.render(fs.read(path.join(STATIC, 'concepts.dj')))),
    });

    if (!rebuild) {
      const now = new Date();
      for (const file of actual) {
        const full = path.join(PUBLIC, file);
        if (!expected.has(file) && !renderer.retain(full, now)) {
          fs.remove(full);
        }
      }
    }

    actual = fs.list(path.join(PUBLIC, 'concepts'));
    expected = new Set(['index.html']);

    const conceptPages: ReadonlyArray<{title: string; description: string}> = [
      {
        title: 'Baselines',
        description:
          'Baseline competitive Pokémon AI agents and heuristic policies for benchmarking.',
      },
      {
        title: 'Complexity',
        description:
          'Game-theoretic and state-space complexity of competitive Pokémon battling.',
      },
      {
        title: 'Engines',
        description:
          'Battle simulator engines and implementations for competitive Pokémon AI across ' +
          'generations and VGC formats.',
      },
      {
        title: 'Protocol',
        description:
          'Pokémon Showdown simulator and battle protocol overview for competitive Pokémon AI ' +
          'agents.',
      },
      {
        title: 'Variants',
        description:
          'Game variants, information models, and scope abstractions for competitive Pokémon AI ' +
          'research.',
      },
    ];
    for (const {title, description} of conceptPages) {
      const page = title.toLowerCase();
      expected.add(page);
      const wip = title !== 'Variants';
      const file = path.join(STATIC, 'concepts', `${page}.dj`);
      const citation = cite(`Concepts — ${title}`, fs.stat(file).mtime, `concepts/${page}`);
      renderer.create(`concepts/${page}`, {
        path: `/concepts/${page}/`,
        title: `Concepts — ${title} | pkmn.ai`,
        description,
        style: wip ? style : '',
        header: header(title, wip),
        noindex: wip,
        content: <>{raw(site.html.render(fs.read(file)))}{raw(citation)}</>,
      });
    }

    for (const file of actual) {
      if (!expected.has(file)) fs.remove(path.join(PUBLIC, 'concepts', file));
    }
  } finally {
    renderer.minify = false;
    renderer.liveBannerProvider = undefined;
    db?.close();
  }
};

if (require.main === module) {
  (async () => {
    await build(process.argv[2] === '--rebuild');
  })().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
