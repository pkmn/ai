import {execFileSync} from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

import polka from 'polka';

import {Database} from '../db';
import * as auth from '../server/auth';
import * as wiki from '../server/wiki';
import {root, slugify} from '../static/util';
import * as mock from '../tools/mock';

const AUTH_CFG: auth.Config = {
  sessionSecret: 'test-session-secret',
  github: {
    clientId: 'client-id',
    clientSecret: 'client-secret',
  },
  discord: {
    clientId: 'discord-client-id',
    clientSecret: 'discord-client-secret',
  },
};

const PROJECTS_YAML = `
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      pre: pre
      PairDev: pairdev
- name: Foul Play
  active: 2026
  arena:
    owners:
      pmariglia: pmariglia
- name: Inactive Project
  active: [2020, 2021]
`;

describe('wiki helpers', () => {
  test('extractAuthorizedGitHubUsers normalizes owner logins with admins', () => {
    const users = wiki.extractAuthorizedGitHubUsers(PROJECTS_YAML, ['Scheibo']);
    expect([...users].sort()).toEqual(['pairdev', 'pmariglia', 'pre', 'scheibo']);
  });

  test('extractProjectPages maps active arena projects to owners', () => {
    const {projects} = wiki.extractProjectPages(PROJECTS_YAML);
    expect([...projects.keys()]).toEqual(['projects/0_ERROR', 'projects/Foul_Play']);
    expect([...projects.get('projects/0_ERROR')!.owners].sort()).toEqual(['pairdev', 'pre']);
    expect([...projects.get('projects/Foul_Play')!.owners]).toEqual(['pmariglia']);
  });

  test('extractProjectPages registers slugify aliases for project pages', () => {
    const {aliases, reservedAliases} = wiki.extractProjectPages(
      `${PROJECTS_YAML}- name: PokéChamp\n`
    );
    expect(aliases.get('0-error')).toBe('projects/0_ERROR');
    expect(aliases.get('0_error')).toBe('projects/0_ERROR');
    expect(aliases.get('0error')).toBe('projects/0_ERROR');
    expect(aliases.get('foul-play')).toBe('projects/Foul_Play');
    expect(aliases.get('foulplay')).toBe('projects/Foul_Play');
    expect(aliases.get('inactiveproject')).toBeUndefined();
    expect(reservedAliases.get('inactive-project')).toBe('projects/Inactive_Project');
    expect(reservedAliases.get('inactiveproject')).toBe('projects/Inactive_Project');
    expect(reservedAliases.get('pokéchamp')).toBe('projects/PokéChamp');
    expect(reservedAliases.get('pokechamp')).toBe('projects/PokéChamp');
    expect(slugify("Mew's Truck").toLowerCase()).toBe('mews-truck');
  });

  test('slugify folds combining diacritics into ASCII letters', () => {
    expect(slugify('Pokérus').toLowerCase()).toBe('pokerus');
    expect(slugify('PokéChamp').toLowerCase()).toBe('pokechamp');
    expect(slugify('EPOké')).toBe('EPOke');
  });

  test('normalizeSlug normalizes percent-encoding into NFC underscores', () => {
    expect(wiki.normalizeSlug('Mew%27s%20Truck')).toBe("Mew's_Truck");
    expect(wiki.normalizeSlug('Poke\u0301Champ')).toBe('PokéChamp');
    expect(wiki.normalizeSlug('projects/0%20ERROR')).toBe('projects/0_ERROR');
    expect(wiki.normalizeSlug('Projects/Foul%20Play')).toBe('projects/Foul_Play');
  });

  test('formatTitle converts underscored slugs into display titles', () => {
    expect(wiki.formatTitle("Mew's_Truck")).toBe("Mew's Truck");
    expect(wiki.formatTitle('projects/0_ERROR')).toBe('0 ERROR');
  });

  test('serializePageContent prepends visibility directive header', () => {
    const serialized = wiki.serializePageContent('# 0 ERROR\n\nAgent notes.', 'discord');
    expect(serialized).toBe('{% visibility: discord %}\n# 0 ERROR\n\nAgent notes.\n');
  });

  test('parsePageContent extracts optional visibility directive', () => {
    expect(wiki.parsePageContent('{% visibility: discord %}\n# 0 ERROR\n\nAgent notes.\n')).toEqual(
      {
        visibility: 'discord',
        content: '# 0 ERROR\n\nAgent notes.\n',
      }
    );
    expect(wiki.parsePageContent('# Plain\n')).toEqual({content: '# Plain\n'});
  });

  test('signToken roundtrips valid unexpired payload via verifyToken', () => {
    const token = auth.signToken({login: 'pre', exp: 2000}, 'secret');
    expect(auth.verifyToken<{login: string; exp: number}>(token, 'secret', 1500)).toEqual({
      login: 'pre',
      exp: 2000,
    });
  });

  test('verifyToken rejects mismatched secrets', () => {
    const token = auth.signToken({login: 'pre', exp: 2000}, 'secret');
    expect(auth.verifyToken(token, 'wrong-secret', 1500)).toBeUndefined();
  });

  test('verifyToken rejects tampered signatures', () => {
    const token = auth.signToken({login: 'pre', exp: 2000}, 'secret');
    expect(auth.verifyToken(`${token}x`, 'secret', 1500)).toBeUndefined();
  });

  test('verifyToken rejects expired payloads', () => {
    const token = auth.signToken({login: 'pre', exp: 2000}, 'secret');
    expect(auth.verifyToken(token, 'secret', 2500)).toBeUndefined();
  });

  test('isValidSlug accepts Wikipedia-style page names or project namespace slugs', () => {
    expect(wiki.isValidSlug("Mew's_Truck")).toBe(true);
    expect(wiki.isValidSlug('PokéChamp')).toBe(true);
    expect(wiki.isValidSlug('index')).toBe(true);
    expect(wiki.isValidSlug('gen9-ou_notes')).toBe(true);
    expect(wiki.isValidSlug('projects/0_ERROR')).toBe(true);
  });

  test('isValidSlug rejects reserved routes or path traversal', () => {
    expect(wiki.isValidSlug('pages')).toBe(false);
    expect(wiki.isValidSlug('edit')).toBe(false);
    expect(wiki.isValidSlug('history')).toBe(false);
    expect(wiki.isValidSlug('projects')).toBe(false);
    expect(wiki.isValidSlug('projects/')).toBe(false);
    expect(wiki.isValidSlug('projects/a/b')).toBe(false);
    expect(wiki.isValidSlug('projects/..')).toBe(false);
    expect(wiki.isValidSlug('../secret')).toBe(false);
    expect(wiki.isValidSlug('a/b')).toBe(false);
    expect(wiki.isValidSlug('.hidden')).toBe(false);
    expect(wiki.isValidSlug('%30_ERROR')).toBe(false);
  });

  test('renderDjot strips raw HTML blocks or inline raw HTML', () => {
    const raw = [
      '# <script>alert(0)</script>',
      '',
      '```=html',
      '<script>fetch("/chat/logs/token")</script>',
      '<iframe src="https://evil.example"></iframe>',
      '```',
      '',
      'Inline `<img src=x onerror=alert(1)>`{=html}.',
    ].join('\n');
    const meta: {title?: string; summary?: string} = {};
    const html = wiki.renderDjot(raw, meta);
    expect(meta.title).toBe('<script>alert(0)</script>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('onerror');
  });

  test('renderDjot HTML-escapes code blocks across known or unknown languages', () => {
    const raw = [
      '```console',
      '$ <script>alert("console")</script>',
      '```',
      '',
      '```nonexistentlang',
      '<svg onload="evil()">',
      '```',
    ].join('\n');
    const html = wiki.renderDjot(raw);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<svg');
    expect(html).toContain('&lt;script&gt;alert(&quot;console&quot;)&lt;/script&gt;');
    expect(html).toContain('&lt;svg onload=&quot;evil()&quot;&gt;');
  });

  test('renderDjot neutralizes unsafe link schemes or inline event attributes', () => {
    const raw = [
      '[JS](javascript:alert(1))',
      '[Slash tag](/wiki/gen9ou){onclick="alert(1)" onmouseover="alert(2)" style="color:red"}',
      '[Angle attr](/wiki/gen9ou){title="a>b" onclick="alert(4)"}',
      '[Bad entity](javascript&#x110000;:alert(5))',
      '[Proto-rel](//evil.example/x)',
    ].join('\n\n');
    const html = wiki.renderDjot(raw);
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('onmouseover');
    expect(html).not.toContain('style=');
    expect(html).not.toContain('evil.example');
    expect(html).toContain('href="#"');
    expect(html).toContain('<a href="/wiki/gen9ou">Slash tag</a>');
  });

  test('renderDjot strips non-allowlisted image beacons to alt text', () => {
    const html = wiki.renderDjot([
      '![Tracking beacon](https://evil.example/pixel.png)',
      '![Insecure GitHub](http://raw.githubusercontent.com/u/r/main/a.png)',
      '![Non-asset GitHub](https://github.com/pkmn/ai/blob/main/a.png)',
    ].join('\n\n'));
    expect(html).not.toContain('<img');
    expect(html).not.toContain('evil.example');
    expect(html).toContain('Tracking beacon');
    expect(html).toContain('Insecure GitHub');
    expect(html).toContain('Non-asset GitHub');
  });

  test('renderDjot allows HTTPS GitHub user-attachment image URIs', () => {
    const html = wiki.renderDjot('![Diagram](https://github.com/user-attachments/assets/abc-123)');
    expect(html).toContain(
      '<img src="https://github.com/user-attachments/assets/abc-123" alt="Diagram" loading="lazy" referrerpolicy="no-referrer">'
    );
  });

  test('renderDjot allows HTTPS raw.githubusercontent.com image URIs', () => {
    const html = wiki.renderDjot([
      '![Raw chart][chart]',
      '',
      '[chart]: https://raw.githubusercontent.com/pkmn/ai/main/chart.png',
    ].join('\n'));
    expect(html).toContain(
      '<img src="https://raw.githubusercontent.com/pkmn/ai/main/chart.png" alt="Raw chart" loading="lazy" referrerpolicy="no-referrer">'
    );
  });

  test('renderDjot renders safe math expressions while blocking TeX hrefs', () => {
    const raw = [
      '{.aside title="`<img/src=x/onerror=alert(3)>`{=html}"}',
      ':::',
      'Safe body with math $`x^2` plus blocked $`\\href{not-tex}{x}`.',
      ':::',
    ].join('\n');
    const html = wiki.renderDjot(raw);
    expect(html).not.toContain('onerror');
    expect(html).toContain('<math');
  });

  test('renderDjot renders task lists and footnote backlinks without emoji glyphs', () => {
    const html = wiki.renderDjot([
      '- [x] Checked item',
      '- [ ] Unchecked item',
      '',
      'See note.[^1]',
      '',
      '[^1]: Footnote body.',
    ].join('\n'));
    expect(html).toContain('<input type="checkbox" disabled checked>');
    expect(html).toContain('<input type="checkbox" disabled>');
    expect(html).toContain('class="fn-back" aria-label="Back to reference"');
    expect(html).toContain('<svg viewBox="0 0 24 24" aria-hidden="true">');
    expect(html).not.toMatch(/[\u2610\u2611\u21a9]/);
  });

  test('renderDjot unwraps direct paragraphs inside tight nested list items', () => {
    const tight = wiki.renderDjot([
      '- parent',
      '',
      '  - child',
      '',
      '- sibling',
    ].join('\n'));
    expect(tight).not.toContain('<p>');
    expect(tight).toContain('<li>\nparent\n<ul>\n<li>child</li>\n</ul>\n</li>');
    expect(tight).toContain('<li>sibling</li>');

    const loose = wiki.renderDjot([
      '- first',
      '',
      '- second',
    ].join('\n'));
    expect(loose).toContain('<li>\n<p>first</p>\n</li>');
    expect(loose).toContain('<li>\n<p>second</p>\n</li>');
  });

  test('renderDjot renders GFM-style tables with inline formatting', () => {
    const raw = [
      '| Move | Accuracy |',
      '|:---|---:|',
      '| _Thunderbolt_ | `100%` |',
    ].join('\n');
    const html = wiki.renderDjot(raw);
    expect(html).toContain('<table>');
    expect(html).toContain('<th>Move</th><th>Accuracy</th>');
    expect(html).toContain('<td><em>Thunderbolt</em></td><td><code>100%</code></td>');
  });

  test('renderDjot renders aside callouts with sanitized titles', () => {
    const raw = [
      '{title="Note `<script>alert(1)</script>`{=html}" onclick="alert(2)"}',
      '::: aside',
      'Raw thoughts welcome.',
      ':::',
    ].join('\n');
    const html = wiki.renderDjot(raw);
    expect(html).toContain('<aside><div class="title">Note</div>');
    expect(html).toContain('<p>Raw thoughts welcome.</p>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onclick');
  });

  test('renderDjot highlights fenced code blocks with optional title captions', () => {
    const raw = [
      '{title="example.ts `<img src=x onerror=alert(1)>`{=html}"}',
      '```ts',
      'export const evaluate = (state: State): number => 0;',
      '```',
    ].join('\n');
    const html = wiki.renderDjot(raw);
    expect(html).toContain('<figcaption class="title">example.ts</figcaption>');
    expect(html).toContain('<span class="hl-keyword">export</span>');
    expect(html).not.toContain('onerror');
  });

  test('renderDjot strips GitHub image URIs specifying a non-default port', () => {
    const html = wiki.renderDjot('![Custom port](https://raw.githubusercontent.com:8443/u/r/a.png)');
    expect(html).not.toContain('<img');
    expect(html).toContain('Custom port');
  });

  test('renderDjot strips camo.githubusercontent.com image proxy URIs', () => {
    const html = wiki.renderDjot('![Camo proxy](https://camo.githubusercontent.com/deadbeef/cafe)');
    expect(html).not.toContain('<img');
    expect(html).toContain('Camo proxy');
  });

  test('renderDjot strips ephemeral private-user-images.githubusercontent.com URIs', () => {
    const html = wiki.renderDjot(
      '![Ephemeral JWT](https://private-user-images.githubusercontent.com/123/456-abc.png?jwt=tok)'
    );
    expect(html).not.toContain('<img');
    expect(html).toContain('Ephemeral JWT');
  });

  test('renderDjot escapes oversized code blocks without invoking syntax highlighting', () => {
    const bigLine = 'const x = 1; // <script>\n';
    const bigCode = bigLine.repeat(Math.ceil((65 * 1024) / bigLine.length));
    const html = wiki.renderDjot(`\`\`\`ts\n${bigCode}\`\`\``);
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('hl-keyword');
  });

  test('renderDjot preserves block-prefixed titles on callouts', () => {
    const html = wiki.renderDjot([
      '{title="1. Step One"}',
      '::: aside',
      'Body.',
      ':::',
      '',
      '{title="> Quoted <tag>"}',
      '```ts',
      'const y = 2;',
      '```',
    ].join('\n'));
    expect(html).toContain('<aside><div class="title">1. Step One</div>');
    expect(html).toContain('<figcaption class="title">&gt; Quoted &lt;tag&gt;</figcaption>');
  });
});

function copyDirSync(src: string, dst: string) {
  fs.mkdirSync(dst, {recursive: true});
  for (const entry of fs.readdirSync(src, {withFileTypes: true})) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, dstPath);
    } else if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(srcPath), dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

describe('wiki server routes', () => {
  let suiteTmpDir: string;
  let templateWikiDir: string;
  let tmpDir: string;
  let wikiDir: string;
  let projectsFile: string;
  let server: http.Server | undefined;
  let wikiInstance: wiki.Wiki;
  let baseUrl: string;
  let discordMembers: Set<string>;
  let wikiDirty = false;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-wiki-suite-'));
    templateWikiDir = path.join(suiteTmpDir, 'wiki-template');
    fs.mkdirSync(templateWikiDir, {recursive: true});
    const gitEnv = {...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'};
    execFileSync('git', ['init', '--template=', '-b', 'main'], {cwd: templateWikiDir, env: gitEnv});
    execFileSync('git', ['config', 'user.name', 'test'], {cwd: templateWikiDir, env: gitEnv});
    execFileSync('git', ['config', 'user.email', 'test@pkmn.ai'], {
      cwd: templateWikiDir,
      env: gitEnv,
    });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], {cwd: templateWikiDir, env: gitEnv});
    execFileSync('git', ['config', 'gc.auto', '0'], {cwd: templateWikiDir, env: gitEnv});
    execFileSync('git', ['config', 'maintenance.auto', 'false'], {
      cwd: templateWikiDir,
      env: gitEnv,
    });
    fs.writeFileSync(
      path.join(templateWikiDir, 'index.dj'),
      '# Home\n\nWelcome to [Gen 9](gen9ou).\n'
    );
    execFileSync('git', ['add', 'index.dj'], {cwd: templateWikiDir, env: gitEnv});
    execFileSync('git', ['commit', '-m', 'Initial commit'], {cwd: templateWikiDir, env: gitEnv});

    tmpDir = path.join(suiteTmpDir, 'run');
    wikiDir = path.join(tmpDir, 'wiki');
    projectsFile = path.join(tmpDir, 'projects.yml');
    discordMembers = new Set(['513513270670262284']);
    fs.mkdirSync(tmpDir, {recursive: true});
    copyDirSync(templateWikiDir, wikiDir);
    fs.writeFileSync(projectsFile, PROJECTS_YAML, 'utf8');

    const app = polka();
    wikiInstance = new wiki.Wiki({
      wikiDir,
      projectsFile,
      push: false,
      auth: new auth.Auth({
        config: AUTH_CFG,
        isAuthorizedGitHub: login => wikiInstance.isDeveloper(login),
        isDiscordMember: id => discordMembers.has(id),
      }),
    });
    wikiInstance.auth.register(app);
    wiki.register(app, wikiInstance);

    const nextServer = http.createServer((req, res) => app.handler(req as polka.Request, res));
    server = nextServer;
    await new Promise<void>(resolve => nextServer.listen(0, '127.0.0.1', resolve));
    const addr = nextServer.address() as {port: number};
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (server) {
      server.closeAllConnections();
      if (server.listening) {
        await new Promise<void>(resolve => server!.close(() => resolve()));
      }
      server = undefined;
    }
    if (suiteTmpDir) fs.rmSync(suiteTmpDir, {recursive: true, force: true});
  });

  beforeEach(() => {
    discordMembers = new Set(['513513270670262284']);
    if (wikiDirty) {
      fs.rmSync(wikiDir, {recursive: true, force: true});
      copyDirSync(templateWikiDir, wikiDir);
      wikiDirty = false;
    }
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const sessionCookie = (login: string) => {
    let h = 2166136261;
    for (let i = 0; i < login.length; i++) {
      h = Math.imul(h ^ login.charCodeAt(i), 16777619) >>> 0;
    }
    const id = (h % 900_000_000) + 10_000;
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const token = auth.signToken({github: {id, login}, exp}, AUTH_CFG.sessionSecret);
    return `${auth.SESSION_COOKIE}=${encodeURIComponent(token)}`;
  };

  const discordCookie = (id: string, username = 'member') => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const token = auth.signToken({discord: {id, username}, exp}, AUTH_CFG.sessionSecret);
    return `${auth.SESSION_COOKIE}=${encodeURIComponent(token)}`;
  };

  const postWiki = (slug: string, login: string, fields: Record<string, string>) => {
    if (fields.action === 'save') wikiDirty = true;
    return realFetch(`${baseUrl}/wiki/${slug}`, {
      method: 'POST',
      headers: {
        Cookie: sessionCookie(login),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(fields).toString(),
      redirect: 'manual',
    });
  };

  test('serves general wiki pages publicly with noindex metadata', async () => {
    const res = await realFetch(`${baseUrl}/wiki`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Welcome to <a href="/wiki/gen9ou">Gen 9</a>');
    expect(html).toContain('<meta name="robots" content="noindex">');
  });

  test('redirects unauthenticated edit requests to GitHub OAuth', async () => {
    const res = await realFetch(`${baseUrl}/wiki/gen9ou/edit`, {redirect: 'manual'});
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/auth/github?return_to=%2Fwiki%2Fgen9ou%2Fedit');
  });

  test('rejects edit requests from unregistered GitHub accounts', async () => {
    const res = await realFetch(`${baseUrl}/wiki/gen9ou/edit`, {
      headers: {Cookie: sessionCookie('stranger')},
      redirect: 'manual',
    });
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toContain('<h1>403</h1>');
    expect(body).toContain('<p>Forbidden</p>');
  });

  test('completes GitHub OAuth callback for registered competitors', async () => {
    const loginStart = await realFetch(`${baseUrl}/auth/github?return_to=%2Fwiki%2Fgen9ou`, {
      redirect: 'manual',
    });
    expect(loginStart.status).toBe(302);
    const ghUrl = new URL(loginStart.headers.get('location')!);
    expect(ghUrl.origin).toBe('https://github.com');
    const state = ghUrl.searchParams.get('state')!;
    const stateCookie = loginStart.headers.get('set-cookie')!.split(';')[0];

    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://github.com/login/oauth/access_token') {
        return new Response(JSON.stringify({access_token: 'gho_test'}), {status: 200});
      }
      if (url === 'https://api.github.com/user') {
        return new Response(JSON.stringify({id: 535629, login: 'pmariglia'}), {status: 200});
      }
      return realFetch(input, init);
    };

    const cb = await realFetch(
      `${baseUrl}/auth/github/callback?code=abc&state=${encodeURIComponent(state)}`,
      {headers: {Cookie: stateCookie}, redirect: 'manual'}
    );
    expect(cb.status).toBe(302);
    expect(cb.headers.get('location')).toBe('/wiki/gen9ou');
    expect(cb.headers.get('set-cookie')).toContain('pkmn_session=');
  });

  test('redirects missing page views to the editor with normalized slug', async () => {
    const mewRes = await realFetch(`${baseUrl}/wiki/Mew%27s%20Truck/`, {
      headers: {Cookie: sessionCookie('pre')},
      redirect: 'manual',
    });
    expect(mewRes.status).toBe(302);
    expect(mewRes.headers.get('location')).toBe("/wiki/Mew's_Truck/edit");
  });

  test('renders live preview without writing page file to disk', async () => {
    const res = await postWiki('gen9ou', 'pre', {
      content: '# Gen 9 OU\n\nPreview *content*.',
      message: 'Initial notes',
      action: 'preview',
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<section id="wiki-preview" class="wiki-content">');
    expect(html).toContain('Preview <strong>content</strong>.');
    expect(fs.existsSync(path.join(wikiDir, 'gen9ou.dj'))).toBe(false);
  });

  test('wraps rendered wiki view or snapshot HTML in .wiki-content', async () => {
    await postWiki('gen9ou', 'scheibo', {
      content: [
        '# Gen 9 OU',
        '',
        '## Setup',
        '',
        '### Details',
      ].join('\n'),
      message: 'Add nested headings',
      action: 'save',
    });

    const viewHtml = await (await realFetch(`${baseUrl}/wiki/gen9ou`)).text();
    expect(viewHtml).toContain('<div class="wiki-content"><section id="setup">');
    expect(viewHtml).toContain('.wiki-content h1,');
    expect(viewHtml).toContain('text-decoration: none;');

    const histHtml = await (await realFetch(`${baseUrl}/wiki/gen9ou/history`)).text();
    const sha = /href="\/wiki\/gen9ou\/([0-9a-f]{40})"/.exec(histHtml)![1];
    const snapHtml = await (await realFetch(`${baseUrl}/wiki/gen9ou/${sha}`)).text();
    expect(snapHtml).toContain('<div class="wiki-content"><section id="setup">');

    const pagesHtml = await (await realFetch(`${baseUrl}/wiki/pages`)).text();
    expect(pagesHtml).not.toContain('class="wiki-content"');
  });

  test('scales .wiki-content headings strictly below the page title in wiki.css', () => {
    const css = fs.readFileSync(root('static', 'style', 'wiki.css'), 'utf8');
    const sizeOf = (selector: string) => {
      const m = new RegExp(`${selector}[^{]*\\{[^}]*font-size:\\s*([0-9.]+)em;`).exec(css);
      expect(m).not.toBeNull();
      return Number(m![1]);
    };
    const h2 = sizeOf('\\.wiki-content h2');
    const h3 = sizeOf('\\.wiki-content h3');
    const h4 = sizeOf('\\.wiki-content h4');
    const h5 = sizeOf('\\.wiki-content h5');
    const h6 = sizeOf('\\.wiki-content h6');
    expect(h2).toBeLessThan(2);
    expect(h2).toBeGreaterThan(h3);
    expect(h3).toBeGreaterThan(h4);
    expect(h4).toBeGreaterThan(h5);
    expect(h5).toBeGreaterThan(h6);
  });

  test('commits saved edits to git with history, snapshots, and unified diffs', async () => {
    const saveRes = await postWiki('gen9ou', 'scheibo', {
      content: '# Gen 9 OU\n\nFirst version.',
      message: 'Add Gen 9 OU page',
      action: 'save',
    });
    expect(saveRes.status).toBe(303);
    expect(saveRes.headers.get('location')).toBe('/wiki/gen9ou');

    await postWiki('gen9ou', 'pmariglia', {
      content: '# Gen 9 OU\n\nSecond version with math $`x^2`.',
      message: 'Add math example',
      action: 'save',
    });

    const histRes = await realFetch(`${baseUrl}/wiki/gen9ou/history`);
    expect(histRes.status).toBe(200);
    const histHtml = await histRes.text();
    expect(histHtml).toContain('Add Gen 9 OU page');
    expect(histHtml).toContain('Add math example');
    expect(histHtml).toContain('<a href="https://github.com/scheibo" class="subtle">pre</a>');
    expect(histHtml).toContain(
      '<a href="https://github.com/pmariglia" class="subtle">pmariglia</a>'
    );
    expect(histHtml).toContain('id="wiki-history-pager"');

    const sha = /href="\/wiki\/gen9ou\/([0-9a-f]{40})"/.exec(histHtml)![1];
    const snapRes = await realFetch(`${baseUrl}/wiki/gen9ou/${sha}`);
    expect(snapRes.status).toBe(200);
    expect(await snapRes.text()).toContain('Second version');

    const diffRes = await realFetch(`${baseUrl}/wiki/gen9ou/${sha}?diff=1`);
    expect(diffRes.status).toBe(200);
    expect(await diffRes.text()).toContain('+Second version with math');
  });

  test('lists visible wiki pages on /wiki/pages', async () => {
    await postWiki('gen9ou', 'scheibo', {
      content: '# Gen 9 OU\n\nTier notes.',
      message: 'Add Gen 9 OU',
      action: 'save',
    });
    const pagesRes = await realFetch(`${baseUrl}/wiki/pages`);
    expect(pagesRes.status).toBe(200);
    const pagesHtml = await pagesRes.text();
    expect(pagesHtml).toContain('<ul id="wiki-pages">');
    expect(pagesHtml).toContain('<a href="/wiki">Home</a>');
    expect(pagesHtml).toContain('<a href="/wiki/gen9ou">Gen 9 OU</a>');
  });

  test('redirects project slug aliases to canonical project wiki URL', async () => {
    const res = await realFetch(`${baseUrl}/wiki/projects/0-error`, {redirect: 'manual'});
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/wiki/projects/0_ERROR');
  });

  test('redirects general wiki slug variants matching existing page by toID', async () => {
    const save = await postWiki('Getting_Started', 'scheibo', {
      content: '# Getting Started\n\nWelcome aboard.',
      message: 'Create Getting Started',
      action: 'save',
    });
    expect(save.status).toBe(303);

    const aliases = ['Getting-Started', 'getting-started', 'getting_started', 'gettingstarted'];
    for (const alias of aliases) {
      const view = await realFetch(`${baseUrl}/wiki/${alias}`, {redirect: 'manual'});
      expect(view.status).toBe(302);
      expect(view.headers.get('location')).toBe('/wiki/Getting_Started');

      const edit = await realFetch(`${baseUrl}/wiki/${alias}/edit`, {
        headers: {Cookie: sessionCookie('scheibo')},
        redirect: 'manual',
      });
      expect(edit.status).toBe(302);
      expect(edit.headers.get('location')).toBe('/wiki/Getting_Started/edit');
    }

    // Saving via an alias updates the canonical page rather than creating a duplicate file.
    const update = await postWiki('getting-started', 'scheibo', {
      content: '# Getting Started\n\nUpdated via alias.',
      message: 'Update via alias',
      action: 'save',
    });
    expect(update.status).toBe(303);
    expect(update.headers.get('location')).toBe('/wiki/Getting_Started');
    expect(fs.existsSync(path.join(wikiDir, 'getting-started.dj'))).toBe(false);
    expect(fs.readFileSync(path.join(wikiDir, 'Getting_Started.dj'), 'utf8'))
      .toContain('Updated via alias.');
  });

  test('does not conflate distinct Unicode-only slugs with empty toID', async () => {
    await postWiki(encodeURIComponent('日本語'), 'scheibo', {
      content: '# 日本語\n\nJapanese notes.',
      action: 'save',
    });
    expect(wikiInstance.resolveSlug('中文')).toBe('中文');
    expect(wikiInstance.resolveSlug('日本語')).toBe('日本語');
  });

  test('renders visible project pages on /wiki/projects linked from /wiki/pages', async () => {
    const emptyRes = await realFetch(`${baseUrl}/wiki/projects`);
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.text()).toContain('No project pages yet.');

    await postWiki('projects/0_ERROR', 'pre', {
      content: '# 0 ERROR\n\nDev-only architecture notes.',
      visibility: 'developers',
      message: 'Create 0 ERROR page',
      action: 'save',
    });
    await postWiki('projects/Foul_Play', 'pmariglia', {
      content: '# Foul Play\n\nPublic project overview.',
      visibility: 'public',
      message: 'Create Foul Play page',
      action: 'save',
    });

    const pubProjHtml = await (await realFetch(`${baseUrl}/wiki/projects`)).text();
    expect(pubProjHtml).toContain('<a href="/wiki/projects/Foul_Play">Foul Play</a>');
    expect(pubProjHtml).not.toContain('0 ERROR');

    const devProjHtml = await (await realFetch(`${baseUrl}/wiki/projects`, {
      headers: {Cookie: sessionCookie('pmariglia')},
    })).text();
    expect(devProjHtml).toContain('<a href="/wiki/projects/0_ERROR">0 ERROR</a>');
    expect(devProjHtml).toContain('<a href="/wiki/projects/Foul_Play">Foul Play</a>');

    const pagesHtml = await (await realFetch(`${baseUrl}/wiki/pages`)).text();
    expect(pagesHtml).toContain('<h2><a href="/wiki/projects" class="subtle">Projects</a></h2>');
  });

  test('locks top-level /wiki index editing to site admins', async () => {
    const devEdit = await realFetch(`${baseUrl}/wiki/index/edit`, {
      headers: {Cookie: sessionCookie('pmariglia')},
    });
    expect(devEdit.status).toBe(403);

    const devPost = await postWiki('index', 'pmariglia', {
      content: '# Hijacked Home',
      action: 'save',
    });
    expect(devPost.status).toBe(403);
    expect(fs.readFileSync(path.join(wikiDir, 'index.dj'), 'utf8')).toContain('Welcome to');

    const adminEdit = await realFetch(`${baseUrl}/wiki/index/edit`, {
      headers: {Cookie: sessionCookie('scheibo')},
    });
    expect(adminEdit.status).toBe(200);
  });

  test('normalizes Index case variants to admin-locked index before index.dj exists', async () => {
    fs.rmSync(path.join(wikiDir, 'index.dj'));
    expect(wikiInstance.resolveSlug('Index')).toBe('index');
    expect(wikiInstance.canEdit('pmariglia', 'Index')).toBe(false);
    expect(wikiInstance.canEdit('scheibo', 'INDEX')).toBe(true);

    const devPost = await postWiki('Index', 'pmariglia', {
      content: '# Hijacked Home',
      action: 'save',
    });
    expect(devPost.status).toBe(403);
    await expect(wikiInstance.deletePage('INDEX', 'scheibo')).rejects.toThrow(
      /Cannot delete protected wiki page/
    );
  });

  test('omits Edit link from /wiki/pages or /wiki/projects navigation', async () => {
    const admin = {Cookie: sessionCookie('scheibo')};
    for (const route of ['/wiki/pages', '/wiki/projects']) {
      const anonHtml = await (await realFetch(`${baseUrl}${route}`)).text();
      expect(anonHtml).not.toContain('/wiki/index/edit');
      const adminHtml = await (await realFetch(`${baseUrl}${route}`, {headers: admin})).text();
      expect(adminHtml).not.toContain('/wiki/index/edit');
    }
  });

  test('hides Edit link in wiki nav when current viewer cannot edit the page', async () => {
    await postWiki('projects/0_ERROR', 'pre', {
      content: '# 0 ERROR\n\nNotes.',
      visibility: 'developers',
      action: 'save',
    });

    const anonIndex = await (await realFetch(`${baseUrl}/wiki`)).text();
    expect(anonIndex).not.toContain('/wiki/index/edit');

    const devIndex = await (
      await realFetch(`${baseUrl}/wiki`, {headers: {Cookie: sessionCookie('pmariglia')}})
    ).text();
    expect(devIndex).not.toContain('/wiki/index/edit');

    const adminIndex = await (
      await realFetch(`${baseUrl}/wiki`, {headers: {Cookie: sessionCookie('scheibo')}})
    ).text();
    expect(adminIndex).toContain('/wiki/index/edit');

    const nonOwnerProj = await (
      await realFetch(`${baseUrl}/wiki/projects/0_ERROR`, {
        headers: {Cookie: sessionCookie('pmariglia')},
      })
    ).text();
    expect(nonOwnerProj).not.toContain('/wiki/projects/0_ERROR/edit');

    const ownerProj = await (
      await realFetch(`${baseUrl}/wiki/projects/0_ERROR`, {
        headers: {Cookie: sessionCookie('pre')},
      })
    ).text();
    expect(ownerProj).toContain('/wiki/projects/0_ERROR/edit');
  });

  test('rejects unregistered slugs under /wiki/projects/ with 404 even for admins', async () => {
    const admin = {Cookie: sessionCookie('scheibo')};
    for (const route of [
      '/wiki/projects/Unknown_Agent',
      '/wiki/projects/Unknown_Agent/edit',
      '/wiki/projects/Unknown_Agent/history',
      '/wiki/projects/Inactive_Project',
      '/wiki/projects%2F0_ERROR',
    ]) {
      const res = await realFetch(`${baseUrl}${route}`, {headers: admin, redirect: 'manual'});
      expect(res.status).toBe(404);
    }
    const postRes = await postWiki('projects/Unknown_Agent', 'scheibo', {
      content: '# Squat',
      action: 'save',
    });
    expect(postRes.status).toBe(404);
    expect(wikiInstance.canEdit('scheibo', 'projects/Unknown_Agent')).toBe(false);
    await expect(
      wikiInstance.savePage('projects/Unknown_Agent', '# Squat', 'scheibo')
    ).rejects.toThrow(/Unknown project wiki page/);
  });

  test('forwards top-level links for registered projects to /wiki/projects/', async () => {
    for (const alias of ['0_ERROR', '0-error', '0error']) {
      const view = await realFetch(`${baseUrl}/wiki/${alias}`, {redirect: 'manual'});
      expect(view.status).toBe(302);
      expect(view.headers.get('location')).toBe('/wiki/projects/0_ERROR');

      const edit = await realFetch(`${baseUrl}/wiki/${alias}/edit`, {redirect: 'manual'});
      expect(edit.status).toBe(302);
      expect(edit.headers.get('location')).toBe('/wiki/projects/0_ERROR/edit');

      const hist = await realFetch(`${baseUrl}/wiki/${alias}/history`, {redirect: 'manual'});
      expect(hist.status).toBe(302);
      expect(hist.headers.get('location')).toBe('/wiki/projects/0_ERROR/history');
    }

    const nonOwnerPost = await postWiki('0error', 'pmariglia', {
      content: '# Hijacked',
      action: 'save',
    });
    expect(nonOwnerPost.status).toBe(403);
    expect(fs.existsSync(path.join(wikiDir, '0error.dj'))).toBe(false);
  });

  test('blocks creating general wiki pages matching non-arena projects in projects.yml',
    async () => {
      const admin = {Cookie: sessionCookie('scheibo')};
      for (const alias of ['Inactive_Project', 'inactive-project', 'inactiveproject']) {
        for (const suffix of ['', '/edit', '/history']) {
          const res = await realFetch(`${baseUrl}/wiki/${alias}${suffix}`, {
            headers: admin,
            redirect: 'manual',
          });
          expect(res.status).toBe(404);
        }
        const postRes = await postWiki(alias, 'scheibo', {content: '# Squat', action: 'save'});
        expect(postRes.status).toBe(404);
        expect(wikiInstance.canEdit('scheibo', alias)).toBe(false);
      }
      await expect(
        wikiInstance.savePage('inactiveproject', '# Squat', 'scheibo')
      ).rejects.toThrow(/Unknown project wiki page/);

      // Once that project registers in the arena, the same top-level slug forwards cleanly
      // to `/wiki/projects/Inactive_Project` with no conflicting general page.
      const updatedYaml = `${PROJECTS_YAML.replace(
        '- name: Inactive Project\n  active: [2020, 2021]\n',
        '- name: Inactive Project\n  active: 2026\n  arena:\n    owners:\n      pre: pre\n'
      )}`;
      fs.writeFileSync(projectsFile, updatedYaml, 'utf8');
      const now = new Date(Date.now() + 2000);
      fs.utimesSync(projectsFile, now, now);

      const forwarded = await realFetch(`${baseUrl}/wiki/inactiveproject`, {redirect: 'manual'});
      expect(forwarded.status).toBe(302);
      expect(forwarded.headers.get('location')).toBe('/wiki/projects/Inactive_Project');
    });

  test('preserves a pre-existing general wiki page when a matching project is added later',
    async () => {
      const genSave = await postWiki('alphazero', 'pmariglia', {
        content: '# AlphaZero\n\nGeneral algorithm overview.',
        message: 'Add AlphaZero concept page',
        action: 'save',
      });
      expect(genSave.status).toBe(303);
      expect(genSave.headers.get('location')).toBe('/wiki/alphazero');

      const withAlphaZero = `${PROJECTS_YAML}- name: Alpha Zero\n  active: 2026\n  arena:\n` +
        '    owners:\n      pre: pre\n';
      fs.writeFileSync(projectsFile, withAlphaZero, 'utf8');
      const now = new Date(Date.now() + 2000);
      fs.utimesSync(projectsFile, now, now);

      const projSave = await postWiki('projects/Alpha_Zero', 'pre', {
        content: '# Alpha Zero\n\nOfficial arena project notes.',
        visibility: 'public',
        message: 'Add project page',
        action: 'save',
      });
      expect(projSave.status).toBe(303);
      expect(projSave.headers.get('location')).toBe('/wiki/projects/Alpha_Zero');

      const genRes = await realFetch(`${baseUrl}/wiki/alphazero`, {redirect: 'manual'});
      expect(genRes.status).toBe(200);
      expect(await genRes.text()).toContain('General algorithm overview.');

      const projRes = await realFetch(`${baseUrl}/wiki/projects/Alpha_Zero`);
      expect(projRes.status).toBe(200);
      expect(await projRes.text()).toContain('Official arena project notes.');

      const pagesHtml = await (await realFetch(`${baseUrl}/wiki/pages`)).text();
      expect(pagesHtml).toContain('<a href="/wiki/alphazero">AlphaZero</a>');
      expect(pagesHtml).toContain('<section id="projects">');
      expect(pagesHtml).toContain('<ul id="wiki-project-pages">');
      expect(pagesHtml).toContain('<a href="/wiki/projects/Alpha_Zero">Alpha Zero</a>');
    });

  test('resolves relative Djot links to /wiki/projects/ pages', () => {
    const html = wiki.renderDjot('See [0 ERROR](projects/0_ERROR#arch).');
    expect(html).toContain('<a href="/wiki/projects/0_ERROR#arch">0 ERROR</a>');
  });

  test('redirects unauthenticated project page requests to GitHub OAuth', async () => {
    const res = await realFetch(`${baseUrl}/wiki/projects/0_ERROR`, {redirect: 'manual'});
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(
      '/auth/github?return_to=%2Fwiki%2Fprojects%2F0_ERROR'
    );
  });

  test('hides uncreated project pages from non-owner developers with 404', async () => {
    const res = await realFetch(`${baseUrl}/wiki/projects/0_ERROR`, {
      headers: {Cookie: sessionCookie('pmariglia')},
      redirect: 'manual',
    });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('<p>Not Found</p>');
  });

  test('rejects non-owner developer edits on another project page with 403', async () => {
    const editRes = await realFetch(`${baseUrl}/wiki/projects/0_ERROR/edit`, {
      headers: {Cookie: sessionCookie('pmariglia')},
    });
    expect(editRes.status).toBe(403);
    expect(await editRes.text()).toContain('<p>Forbidden</p>');

    const postRes = await postWiki('projects/0-error', 'pmariglia', {
      content: 'hacked',
      action: 'save',
    });
    expect(postRes.status).toBe(403);
  });

  test('allows project owners to create developers-visible project pages', async () => {
    const ownerView = await realFetch(`${baseUrl}/wiki/projects/0_ERROR`, {
      headers: {Cookie: sessionCookie('pre')},
      redirect: 'manual',
    });
    expect(ownerView.status).toBe(302);
    expect(ownerView.headers.get('location')).toBe('/wiki/projects/0_ERROR/edit');

    const editorHtml = await (await realFetch(`${baseUrl}/wiki/projects/0_ERROR/edit`, {
      headers: {Cookie: sessionCookie('pre')},
    })).text();
    expect(editorHtml).toContain('id="wiki-visibility"');
    expect(editorHtml).toContain('value="developers"');

    const saveRes = await postWiki('projects/0_ERROR', 'pre', {
      content: '# 0 ERROR\n\nSecret search architecture.',
      message: 'Create 0 ERROR page',
      action: 'save',
    });
    expect(saveRes.status).toBe(303);

    const pubPages = await (await realFetch(`${baseUrl}/wiki/pages`)).text();
    expect(pubPages).not.toContain('0 ERROR');
    expect(pubPages).not.toContain('id="projects"');
  });

  test('allows other registered developers to read developers-visible project pages', async () => {
    await postWiki('projects/0_ERROR', 'pre', {
      content: '# 0 ERROR\n\nSecret search architecture.',
      message: 'Create 0 ERROR page',
      action: 'save',
    });

    const viewRes = await realFetch(`${baseUrl}/wiki/projects/0_ERROR`, {
      headers: {Cookie: sessionCookie('pmariglia')},
    });
    expect(viewRes.status).toBe(200);
    const html = await viewRes.text();
    expect(html).toContain('Secret search architecture.');
    expect(html).not.toContain('visibility:');

    const devPages = await (await realFetch(`${baseUrl}/wiki/pages`, {
      headers: {Cookie: sessionCookie('pmariglia')},
    })).text();
    expect(devPages).toContain('id="wiki-project-pages"');
    expect(devPages).toContain('<a href="/wiki/projects/0_ERROR">0 ERROR</a>');
  });

  test('restricts discord-visible project pages to verified Discord guild members', async () => {
    await postWiki('projects/0_ERROR', 'PairDev', {
      content: '# 0 ERROR\n\nDiscord-shared notes.',
      visibility: 'discord',
      message: 'Share with Discord',
      action: 'save',
    });

    const noDiscord = await realFetch(`${baseUrl}/wiki/projects/0_ERROR`, {redirect: 'manual'});
    expect(noDiscord.status).toBe(302);
    expect(noDiscord.headers.get('location')).toBe(
      '/auth/discord?return_to=%2Fwiki%2Fprojects%2F0_ERROR'
    );

    const memberRes = await realFetch(`${baseUrl}/wiki/projects/0_ERROR`, {
      headers: {Cookie: discordCookie('513513270670262284')},
    });
    expect(memberRes.status).toBe(200);
    expect(await memberRes.text()).toContain('Discord-shared notes.');

    const outsiderRes = await realFetch(`${baseUrl}/wiki/projects/0_ERROR`, {
      headers: {Cookie: discordCookie('999999999999999999', 'outsider')},
    });
    expect(outsiderRes.status).toBe(403);
    expect(await outsiderRes.text()).toContain('<p>Forbidden</p>');
  });

  test('exposes public project pages to unauthenticated visitors', async () => {
    await postWiki('projects/0_ERROR', 'scheibo', {
      content: '# 0 ERROR\n\nPublic project profile.',
      visibility: 'public',
      message: 'Make public',
      action: 'save',
    });

    const pubRes = await realFetch(`${baseUrl}/wiki/projects/0_ERROR`);
    expect(pubRes.status).toBe(200);
    const pubHtml = await pubRes.text();
    expect(pubHtml).toContain('Public project profile.');
    expect(pubHtml).toContain('<h1><a href="/projects/0-error/" class="subtle">0 ERROR</a></h1>');

    const pubPages = await (await realFetch(`${baseUrl}/wiki/pages`)).text();
    expect(pubPages).toContain('id="wiki-project-pages"');
    expect(pubPages).toContain('<a href="/wiki/projects/0_ERROR">0 ERROR</a>');
  });

  test('blocks non-owners from editing public project pages across all aliases', async () => {
    await postWiki('projects/0_ERROR', 'scheibo', {
      content: '# 0 ERROR\n\nPublic project profile.',
      visibility: 'public',
      message: 'Make public',
      action: 'save',
    });

    const editRes = await realFetch(`${baseUrl}/wiki/projects/0_ERROR/edit`, {
      headers: {Cookie: sessionCookie('pmariglia')},
    });
    expect(editRes.status).toBe(403);

    for (const alias of ['projects/0_ERROR', 'projects/0-error', 'projects/0error']) {
      for (const action of ['preview', 'save']) {
        const res = await postWiki(alias, 'pmariglia', {content: 'hijacked', action});
        expect(res.status).toBe(403);
      }
    }
    expect(fs.readFileSync(path.join(wikiDir, 'projects', '0_ERROR.dj'), 'utf8')).toContain(
      'Public project profile.'
    );
  });

  test('mock runner rejects unauthorized edits to another project wiki page', async () => {
    const db = new Database(':memory:');
    try {
      const mockRoot = path.join(tmpDir, 'mock-acl');
      const runner = new mock.Runner({
        db,
        mockDir: mockRoot,
        staticDir: path.join(mockRoot, 'static'),
        avatarsDir: path.join(mockRoot, 'static', 'avatars'),
        wikiDir: path.join(mockRoot, 'wiki'),
        laddersFile: path.join(mockRoot, 'ladders.yml'),
      });
      await runner.runScript([
        'reset --seed 1 --now 2026-10-20T12:00:00Z',
        'register "0 ERROR" --owner scheibo:pre.10544 --owner coauthor:coauthor.20001',
        'register "Foul Play" --owner pmariglia:pmariglia.535629',
        'wiki index --by scheibo --content "# Wiki"',
        'wiki projects/0_ERROR --by coauthor --visibility developers --content "# 0 ERROR"',
      ].join('\n'));
      await expect(
        runner.execLine('wiki projects/0_ERROR --by pmariglia --content "# Hijacked"')
      ).rejects.toThrow(/not authorized to edit project wiki page "projects\/0_ERROR"/);
      await expect(
        runner.execLine('wiki projects/0error --by pmariglia --content "# Hijacked"')
      ).rejects.toThrow(/not authorized to edit project wiki page "projects\/0_ERROR"/);
    } finally {
      db.close();
    }
  });

  test('rejects oversized wiki edit payloads with 413', async () => {
    const origError = console.error;
    console.error = () => undefined;
    try {
      const res = await realFetch(`${baseUrl}/wiki/oversize`, {
        method: 'POST',
        headers: {
          Cookie: sessionCookie('scheibo'),
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: `action=save&content=${'x'.repeat(300_000)}`,
      });
      expect(res.status).toBe(413);
    } finally {
      console.error = origError;
    }
  });

  test('HTML-escapes H1 headings rendered inside the page header', async () => {
    const saveRes = await postWiki('xss_check', 'scheibo', {
      content: '# <img src=x onerror=alert(1)>\n\nSafe text.',
      message: 'Test heading escape',
      action: 'save',
    });
    expect(saveRes.status).toBe(303);

    const viewHtml = await (await realFetch(`${baseUrl}/wiki/xss_check`)).text();
    expect(viewHtml).toContain('<h1>&lt;img src=x onerror=alert(1)');
    expect(viewHtml).not.toContain('<img src=x');
  });

  test('renders diffs with over 130,000 backtick runs without stack overflow', async () => {
    await postWiki('backticks', 'scheibo', {
      content: '# Heading\n\nInitial.',
      message: 'Init',
      action: 'save',
    });
    fs.writeFileSync(
      path.join(wikiDir, 'backticks.dj'),
      `# Heading\n\n${'`a` '.repeat(130_000)}\n`
    );
    execFileSync('git', ['commit', '-am', 'Dense backticks'], {cwd: wikiDir});
    const histHtml = await (await realFetch(`${baseUrl}/wiki/backticks/history`)).text();
    const sha = /href="\/wiki\/backticks\/([0-9a-f]{40})"/.exec(histHtml)![1];
    const diffRes = await realFetch(`${baseUrl}/wiki/backticks/${sha}?diff=1`);
    expect(diffRes.status).toBe(200);
  });

  test('rejects double-encoded wiki slugs containing literal percent signs', async () => {
    const res = await realFetch(`${baseUrl}/wiki/%2530_ERROR`);
    expect(res.status).toBe(404);
  });

  test('denies anonymous access to historical private revisions on public project pages',
    async () => {
      await postWiki('projects/0_ERROR', 'scheibo', {
        content: '# 0 ERROR\n\nTop-secret private algorithm.',
        visibility: 'developers',
        message: 'Private draft',
        action: 'save',
      });
      const privateSha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: wikiDir,
        encoding: 'utf8',
      }).trim();

      await postWiki('projects/0_ERROR', 'scheibo', {
        content: '# 0 ERROR\n\nSanitized public summary.',
        visibility: 'public',
        message: 'Publish summary',
        action: 'save',
      });
      const publicSha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: wikiDir,
        encoding: 'utf8',
      }).trim();

      expect((await realFetch(`${baseUrl}/wiki/projects/0_ERROR`)).status).toBe(200);
      const anonSnap = await realFetch(`${baseUrl}/wiki/projects/0_ERROR/${privateSha}`, {
        redirect: 'manual',
      });
      expect(anonSnap.status).toBe(302);

      const anonDiff = await realFetch(`${baseUrl}/wiki/projects/0_ERROR/${publicSha}?diff=1`, {
        redirect: 'manual',
      });
      expect(anonDiff.status).toBe(302);
    });

  test('rejects non-commit git object SHAs on revision routes', async () => {
    const blobSha = execFileSync('git', ['rev-parse', 'HEAD:index.dj'], {
      cwd: wikiDir,
      encoding: 'utf8',
    }).trim();
    const res = await realFetch(`${baseUrl}/wiki/index/${blobSha}`);
    expect(res.status).toBe(404);
  });

  test('rejects wiki POST requests missing content with 400', async () => {
    const res = await postWiki('gen9ou', 'scheibo', {action: 'save'});
    expect(res.status).toBe(400);
  });

  test('returns 409 conflict preview when baseSha lags behind HEAD', async () => {
    await postWiki('conflict_page', 'scheibo', {
      content: '# Conflict\n\nVersion 1.',
      message: 'v1',
      action: 'save',
    });
    const editHtml = await (await realFetch(`${baseUrl}/wiki/conflict_page/edit`, {
      headers: {Cookie: sessionCookie('scheibo')},
    })).text();
    const baseSha = /name="baseSha"[^>]*value="([^"]+)"/.exec(editHtml)![1];

    await postWiki('conflict_page', 'pmariglia', {
      content: '# Conflict\n\nVersion 2.',
      message: 'v2',
      action: 'save',
    });

    const staleSave = await postWiki('conflict_page', 'scheibo', {
      content: '# Conflict\n\nStale overwrite.',
      baseSha,
      message: 'stale',
      action: 'save',
    });
    expect(staleSave.status).toBe(409);
    expect(fs.readFileSync(path.join(wikiDir, 'conflict_page.dj'), 'utf8')).toContain('Version 2.');
  });

  test('ignores hash comments inside fenced code blocks when extracting titles', async () => {
    await postWiki('code_first', 'scheibo', {
      content: '```python\n# not a heading\n```\n\n# Real Heading\n',
      message: 'Add code block before H1',
      action: 'save',
    });
    const pagesHtml = await (await realFetch(`${baseUrl}/wiki/pages`)).text();
    expect(pagesHtml).toContain('Real Heading');
    expect(pagesHtml).not.toContain('not a heading');
  });

  test('redirects wiki logout to /wiki from non-public project pages', async () => {
    await postWiki('projects/0_ERROR', 'scheibo', {
      content: '# 0 ERROR\n\nPrivate notes.',
      visibility: 'developers',
      message: 'Private project page',
      action: 'save',
    });
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: wikiDir,
      encoding: 'utf8',
    }).trim();
    const headers = {Cookie: sessionCookie('scheibo')};
    for (const route of [
      '/wiki/projects/0_ERROR',
      '/wiki/projects/0_ERROR/edit',
      '/wiki/projects/0_ERROR/history',
      `/wiki/projects/0_ERROR/${sha}`,
      `/wiki/projects/0_ERROR/${sha}?diff=1`,
    ]) {
      const html = await (await realFetch(`${baseUrl}${route}`, {headers})).text();
      expect(html).toContain('action="/auth/logout?return_to=%2Fwiki"');
    }
  });

  test('redirects wiki logout to /wiki when editing index or uncreated pages', async () => {
    const headers = {Cookie: sessionCookie('scheibo')};
    for (const route of ['/wiki/index/edit', '/wiki/Brand_New_Page/edit']) {
      const html = await (await realFetch(`${baseUrl}${route}`, {headers})).text();
      expect(html).toContain('action="/auth/logout?return_to=%2Fwiki"');
    }
  });

  test('preserves current public page return_to on wiki logout', async () => {
    await postWiki('Public_Notes', 'scheibo', {
      content: '# Public Notes\n\nVisible to everyone.',
      message: 'Add public notes',
      action: 'save',
    });
    const headers = {Cookie: sessionCookie('scheibo')};
    const html = await (await realFetch(`${baseUrl}/wiki/Public_Notes`, {headers})).text();
    expect(html).toContain('action="/auth/logout?return_to=%2Fwiki%2FPublic_Notes"');
  });

  test('returns ETag with no-cache on public logged-out wiki page', async () => {
    const res = await realFetch(`${baseUrl}/wiki`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('etag')).toMatch(/^"[0-9a-f]{40}"$/);
  });

  test('emits Vary Cookie, Authorization and 304 Not Modified on public cacheable wiki responses',
    async () => {
      const first = await realFetch(`${baseUrl}/wiki`);
      expect(first.status).toBe(200);
      expect(first.headers.get('vary')).toBe('Cookie, Authorization');
      const etag = first.headers.get('etag')!;
      const second = await realFetch(`${baseUrl}/wiki`, {headers: {'If-None-Match': etag}});
      expect(second.status).toBe(304);
      expect(second.headers.get('vary')).toBe('Cookie, Authorization');
    });

  test('returns 304 Not Modified on public wiki page for weak gzip If-None-Match', async () => {
    const first = await realFetch(`${baseUrl}/wiki`);
    const etag = first.headers.get('etag')!;
    const second = await realFetch(`${baseUrl}/wiki`, {headers: {'If-None-Match': `W/${etag}`}});
    expect(second.status).toBe(304);
  });

  test('returns private no-store without ETag on authenticated wiki page', async () => {
    const res = await realFetch(`${baseUrl}/wiki`, {headers: {Cookie: sessionCookie('scheibo')}});
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('etag')).toBeNull();
  });

  test('updates public wiki ETag immediately after saving an edit', async () => {
    const first = await realFetch(`${baseUrl}/wiki`);
    const etag1 = first.headers.get('etag')!;
    await postWiki('index', 'scheibo', {
      content: '# Updated Wiki Home\n\nFreshly saved body.',
      message: 'Update wiki home',
      action: 'save',
    });
    const second = await realFetch(`${baseUrl}/wiki`, {headers: {'If-None-Match': etag1}});
    expect(second.status).toBe(200);
    expect(second.headers.get('etag')).not.toBe(etag1);
    expect(await second.text()).toContain('Freshly saved body.');
  });

  test('extracts plain title from heading containing inline markup on /wiki/pages', async () => {
    await postWiki('markup_heading', 'scheibo', {
      content: '# *Bold* `Code` Guide\n\nBody text.',
      message: 'Add formatted heading',
      action: 'save',
    });
    const pagesHtml = await (await realFetch(`${baseUrl}/wiki/pages`)).text();
    expect(pagesHtml).toContain('Bold Code Guide');
  });

  test('reads backing .dj file once per wiki page request', async () => {
    await postWiki('projects/Foul_Play', 'pmariglia', {
      content: '# Foul Play\n\nPublic notes.',
      message: 'Publish Foul Play',
      action: 'save',
      visibility: 'public',
    });
    const origRead = wikiInstance.readPageRecord.bind(wikiInstance);
    const origVis = wikiInstance.getPageVisibility.bind(wikiInstance);
    let readCalls = 0;
    let visCalls = 0;
    wikiInstance.readPageRecord = slug => {
      readCalls++;
      return origRead(slug);
    };
    wikiInstance.getPageVisibility = slug => {
      visCalls++;
      return origVis(slug);
    };
    try {
      const res = await realFetch(`${baseUrl}/wiki/projects/Foul_Play`);
      expect(res.status).toBe(200);
      expect(readCalls).toBe(1);
      expect(visCalls).toBe(0);
    } finally {
      wikiInstance.readPageRecord = origRead;
      wikiInstance.getPageVisibility = origVis;
    }
  });

  test('deletes a general wiki page when saved with empty content while preserving git history',
    async () => {
      await postWiki('ephemeral', 'scheibo', {
        content: '# Ephemeral\n\nTemporary notes.',
        message: 'Create ephemeral',
        action: 'save',
      });
      const file = path.join(wikiDir, 'ephemeral.dj');
      expect(fs.existsSync(file)).toBe(true);

      const previewRes = await postWiki('ephemeral', 'pmariglia', {
        content: '   \n\t  ',
        action: 'preview',
      });
      expect(previewRes.status).toBe(200);
      expect(await previewRes.text()).toContain('Saving empty content will delete this page.');
      expect(fs.existsSync(file)).toBe(true);

      const delRes = await postWiki('ephemeral', 'pmariglia', {
        content: '  \n',
        message: 'Remove outdated notes',
        action: 'save',
      });
      expect(delRes.status).toBe(303);
      expect(delRes.headers.get('location')).toBe('/wiki/pages');
      expect(fs.existsSync(file)).toBe(false);

      const pagesHtml = await (await realFetch(`${baseUrl}/wiki/pages`)).text();
      expect(pagesHtml).not.toContain('ephemeral');

      const histRes = await realFetch(`${baseUrl}/wiki/ephemeral/history`);
      expect(histRes.status).toBe(200);
      const histHtml = await histRes.text();
      expect(histHtml).toContain('Remove outdated notes');
      expect(histHtml).toContain('Create ephemeral');

      const delSha = /href="\/wiki\/ephemeral\/([0-9a-f]{40})\?diff=1"/.exec(histHtml)![1];
      expect(histHtml).not.toContain(`href="/wiki/ephemeral/${delSha}"`);
      const snapRes = await realFetch(`${baseUrl}/wiki/ephemeral/${delSha}`);
      expect(snapRes.status).toBe(404);
      const diffRes = await realFetch(`${baseUrl}/wiki/ephemeral/${delSha}?diff=1`);
      expect(diffRes.status).toBe(200);
      const diffHtml = await diffRes.text();
      expect(diffHtml).toContain('-Temporary notes.');
      expect(diffHtml).not.toContain('View snapshot');
    });

  test('short-circuits getHistory on never-created slugs while tracking deleted UTF-8 pages',
    async () => {
      expect(await wikiInstance.getHistory('Never_Existed_One')).toEqual([]);
      expect(await wikiInstance.getHistory('Never_Existed_Two')).toEqual([]);

      await postWiki('Poké_Notes', 'pmariglia', {
        content: '# Poké Notes\n\nDiacritic test.',
        message: 'Create Poké Notes',
        action: 'save',
      });
      await postWiki('Poké_Notes', 'pmariglia', {
        content: '',
        message: 'Delete Poké Notes',
        action: 'save',
      });

      const revisions = await wikiInstance.getHistory('Poké_Notes');
      expect(revisions.map(r => r.subject)).toEqual(['Delete Poké Notes', 'Create Poké Notes']);
      expect(await wikiInstance.getHistory('Still_Never_Existed')).toEqual([]);
    });

  test('protects index or /wiki/pages from deletion', async () => {
    const previewRes = await postWiki('index', 'scheibo', {
      content: '   ',
      action: 'preview',
    });
    expect(previewRes.status).toBe(200);
    expect(await previewRes.text()).toContain('The wiki home page cannot be deleted.');

    const delIndex = await postWiki('index', 'scheibo', {
      content: '',
      action: 'save',
    });
    expect(delIndex.status).toBe(400);
    expect(await delIndex.text()).toContain('The wiki home page cannot be deleted.');
    expect(fs.existsSync(path.join(wikiDir, 'index.dj'))).toBe(true);
    await expect(wikiInstance.deletePage('index', 'scheibo')).rejects.toThrow(
      /Cannot delete protected wiki page/
    );

    const editPages = await realFetch(`${baseUrl}/wiki/pages/edit`, {
      headers: {Cookie: sessionCookie('scheibo')},
    });
    expect(editPages.status).toBe(404);
    const delPages = await postWiki('pages', 'scheibo', {content: '', action: 'save'});
    expect(delPages.status).toBe(404);
  });

  test('restricts project deletion to owners while keeping history private', async () => {
    await postWiki('projects/0_ERROR', 'pre', {
      content: '# 0 ERROR\n\nConfidential roadmap.',
      visibility: 'developers',
      message: 'Create private notes',
      action: 'save',
    });
    const file = path.join(wikiDir, 'projects', '0_ERROR.dj');
    expect(fs.existsSync(file)).toBe(true);

    const nonOwnerDel = await postWiki('projects/0_ERROR', 'pmariglia', {
      content: '',
      action: 'save',
    });
    expect(nonOwnerDel.status).toBe(403);
    expect(fs.existsSync(file)).toBe(true);

    const ownerDel = await postWiki('projects/0_ERROR', 'pre', {
      content: '',
      action: 'save',
    });
    expect(ownerDel.status).toBe(303);
    expect(ownerDel.headers.get('location')).toBe('/wiki/pages');
    expect(fs.existsSync(file)).toBe(false);

    const anonHist = await realFetch(`${baseUrl}/wiki/projects/0_ERROR/history`, {
      redirect: 'manual',
    });
    expect(anonHist.status).toBe(302);

    const delSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: wikiDir,
      encoding: 'utf8',
    }).trim();
    const anonDiff = await realFetch(`${baseUrl}/wiki/projects/0_ERROR/${delSha}?diff=1`, {
      redirect: 'manual',
    });
    expect(anonDiff.status).toBe(302);

    const devDiff = await realFetch(`${baseUrl}/wiki/projects/0_ERROR/${delSha}?diff=1`, {
      headers: {Cookie: sessionCookie('pmariglia')},
    });
    expect(devDiff.status).toBe(200);
    expect(await devDiff.text()).toContain('-Confidential roadmap.');
  });

  test('treats empty saves on uncreated pages as a no-op', async () => {
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: wikiDir,
      encoding: 'utf8',
    }).trim();
    const noopRes = await postWiki('never_created', 'scheibo', {
      content: '  ',
      action: 'save',
    });
    expect(noopRes.status).toBe(303);
    expect(noopRes.headers.get('location')).toBe('/wiki/pages');
    expect(fs.existsSync(path.join(wikiDir, 'never_created.dj'))).toBe(false);
    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: wikiDir,
      encoding: 'utf8',
    }).trim();
    expect(headAfter).toBe(headBefore);
  });

  test('honors baseSha edit conflicts on empty-save deletion', async () => {
    await postWiki('conflict_delete', 'scheibo', {
      content: '# Keep Me\n\nv1',
      message: 'v1',
      action: 'save',
    });
    const editHtml = await (await realFetch(`${baseUrl}/wiki/conflict_delete/edit`, {
      headers: {Cookie: sessionCookie('scheibo')},
    })).text();
    const baseSha = /name="baseSha"[^>]*value="([^"]+)"/.exec(editHtml)![1];

    await postWiki('conflict_delete', 'pmariglia', {
      content: '# Keep Me\n\nv2',
      message: 'v2',
      action: 'save',
    });

    const staleDel = await postWiki('conflict_delete', 'scheibo', {
      content: '',
      baseSha,
      action: 'save',
    });
    expect(staleDel.status).toBe(409);
    expect(fs.existsSync(path.join(wikiDir, 'conflict_delete.dj'))).toBe(true);
  });
});

describe('wiki database standing checks', () => {
  let tmpDir: string;
  let db: Database;
  let dbServer: http.Server;
  let dbUrl: string;
  let devId: number;
  let agentId: number;

  const mintCookie = (id: number, login: string) => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const tok = auth.signToken({github: {id, login}, exp}, AUTH_CFG.sessionSecret);
    return `${auth.SESSION_COOKIE}=${encodeURIComponent(tok)}`;
  };

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-wiki-db-test-'));
    const wikiDir = path.join(tmpDir, 'wiki');
    const projectsFile = path.join(tmpDir, 'projects.yml');
    fs.mkdirSync(wikiDir, {recursive: true});
    fs.writeFileSync(projectsFile, PROJECTS_YAML, 'utf8');

    db = new Database(':memory:');
    db.syncProjectsFromYaml([
      '- name: Foul Play',
      '  active: 2026',
      '  arena:',
      '    owners:',
      '      pmariglia: pmariglia.535629',
    ].join('\n'));
    db.linkDeveloperGitHubId('pmariglia', 4242);
    agentId = db.getAgentBySlug('foul-play')!.id;
    devId = db.getDeveloperByGitHub('pmariglia')!.id;

    const app = polka();
    const wikiInstance: wiki.Wiki = new wiki.Wiki({
      wikiDir,
      projectsFile,
      db,
      push: false,
      auth: new auth.Auth({
        config: AUTH_CFG,
        db,
        isAuthorizedGitHub: login => wikiInstance.isDeveloper(login),
      }),
    });
    wikiInstance.auth.register(app);
    wiki.register(app, wikiInstance);
    dbServer = http.createServer((req, res) => app.handler(req as polka.Request, res));
    await new Promise<void>(resolve => dbServer.listen(0, '127.0.0.1', resolve));
    dbUrl = `http://127.0.0.1:${(dbServer.address() as {port: number}).port}`;
  });

  afterEach(() => {
    db.db.prepare("UPDATE developers SET smogon_standing = 'good' WHERE id = ?").run(devId);
    db.db.prepare("UPDATE agents SET status = 'qualified' WHERE id = ?").run(agentId);
  });

  afterAll(async () => {
    dbServer.closeAllConnections();
    await new Promise<void>(resolve => dbServer.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('redirects sessions whose numeric GitHub ID disagrees with the database', async () => {
    const res = await fetch(`${dbUrl}/wiki/projects/Foul_Play/edit`, {
      headers: {Cookie: mintCookie(9999, 'pmariglia')},
      redirect: 'manual',
    });
    expect(res.status).toBe(302);
  });

  test('preserves wiki access across GitHub handle renames via numeric ID', async () => {
    const res = await fetch(`${dbUrl}/wiki/projects/Foul_Play/edit`, {
      headers: {Cookie: mintCookie(4242, 'old-pmariglia-handle')},
    });
    expect(res.status).toBe(200);
  });

  test('blocks wiki edits with 403 when developer Smogon standing is bad', async () => {
    db.db.prepare("UPDATE developers SET smogon_standing = 'bad' WHERE id = ?").run(devId);
    const res = await fetch(`${dbUrl}/wiki/projects/Foul_Play/edit`, {
      headers: {Cookie: mintCookie(4242, 'pmariglia')},
    });
    expect(res.status).toBe(403);
  });

  test('blocks wiki edits with 403 when the project status is disabled', async () => {
    db.db.prepare("UPDATE agents SET status = 'disabled' WHERE id = ?").run(agentId);
    const res = await fetch(`${dbUrl}/wiki/projects/Foul_Play/edit`, {
      headers: {Cookie: mintCookie(4242, 'pmariglia')},
    });
    expect(res.status).toBe(403);
  });
});

describe('wiki recent edits', () => {
  let tmpDir: string;
  let wikiDir: string;
  let wikiInstance: wiki.Wiki;

  const git = (...args: string[]) => execFileSync('git', args, {cwd: wikiDir, stdio: 'pipe'});

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-wiki-recent-test-'));
    wikiDir = path.join(tmpDir, 'wiki');
    const projectsFile = path.join(tmpDir, 'projects.yml');
    fs.mkdirSync(path.join(wikiDir, 'projects'), {recursive: true});
    fs.writeFileSync(projectsFile, PROJECTS_YAML, 'utf8');

    git('init', '--template=');
    git('config', 'user.email', 'test@pkmn.ai');
    git('config', 'user.name', 'scheibo');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'gc.auto', '0');
    git('config', 'maintenance.auto', 'false');

    fs.writeFileSync(path.join(wikiDir, 'index.dj'), '# Wiki\n', 'utf8');
    git('add', 'index.dj');
    git('commit', '-m', 'Create index');

    fs.writeFileSync(path.join(wikiDir, 'projects', '0_ERROR.dj'), '# 0 ERROR\n', 'utf8');
    git('add', 'projects/0_ERROR.dj');
    git('-c', 'user.name=pmariglia', 'commit', '-m', 'Add project notes');

    fs.writeFileSync(path.join(wikiDir, 'Temp_Page.dj'), '# Temp\n', 'utf8');
    git('add', 'Temp_Page.dj');
    git('commit', '-m', 'Create Temp Page');

    fs.unlinkSync(path.join(wikiDir, 'Temp_Page.dj'));
    git('add', '-A');
    git('commit', '-m', 'Delete Temp Page');

    wikiInstance = new wiki.Wiki({wikiDir, projectsFile, push: false});
  });

  afterAll(() => {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('lists commits newest-first with canonical wiki hrefs', async () => {
    const {edits} = await wikiInstance.getRecentEditsPage();
    expect(edits.map(e => e.subject)).toEqual([
      'Delete Temp Page',
      'Create Temp Page',
      'Add project notes',
      'Create index',
    ]);
    const idx = edits[3];
    expect(idx.slug).toBe('index');
    expect(idx.title).toBe('Wiki');
    expect(idx.author).toBe('scheibo');
    expect(idx.displayAuthor).toBe('pre');
    expect(idx.pageHref).toBe('/wiki');
    expect(idx.historyHref).toBe('/wiki/index/history');
    expect(idx.revisionHref).toBe(`/wiki/index/${idx.sha}`);
    expect(idx.diffHref).toBe(`/wiki/index/${idx.sha}?diff=1`);
  });

  test('resolves project page titles from projects.yml metadata', async () => {
    const {edits} = await wikiInstance.getRecentEditsPage();
    const proj = edits.find(e => e.slug === 'projects/0_ERROR')!;
    expect(proj.title).toBe('0 ERROR');
    expect(proj.displayAuthor).toBe('pmariglia');
    expect(proj.pageHref).toBe('/wiki/projects/0_ERROR');
    expect(proj.revisionHref).toBe(`/wiki/projects/0_ERROR/${proj.sha}`);
    expect(proj.diffHref).toBe(`/wiki/projects/0_ERROR/${proj.sha}?diff=1`);
  });

  test('marks deleted page revisions with deleted flag', async () => {
    const {edits} = await wikiInstance.getRecentEditsPage();
    expect(edits[0].slug).toBe('Temp_Page');
    expect(edits[0].deleted).toBe(true);
    expect(edits[0].historyHref).toBe('/wiki/Temp_Page/history');
    expect(edits[0].diffHref).toBe(`/wiki/Temp_Page/${edits[0].sha}?diff=1`);
    expect(edits[1].deleted).toBeUndefined();
  });

  test('caps returned edits to the requested limit', async () => {
    const {edits} = await wikiInstance.getRecentEditsPage(2, 0);
    expect(edits).toHaveLength(2);
    expect(edits.map(e => e.subject)).toEqual(['Delete Temp Page', 'Create Temp Page']);
  });
});
