import * as fs from 'fs';
import * as path from 'path';

import * as bibtex from '@retorquere/bibtex-parser';
import * as yaml from 'yaml';

import {parseArenaProjects} from '../db';
import {Project, renderProjectPaperRow} from '../static/projects';
import {root} from '../static/util';

const STATIC = root('static');
const projectsYaml = fs.readFileSync(path.join(STATIC, 'projects.yml'), 'utf8');
const projects = yaml.parse(projectsYaml) as Project[];

const GITHUB = /^https:\/\/github\.com\/([^\s/]+\/[^\s/]+)\/releases\/tag\/([^\s/]+)$/;
const NPM = /^https:\/\/www\.npmjs\.(?:org|com)\/package\/(\S+)\/v\/([^\s/]+)$/;
const PYPI = /^https:\/\/pypi\.org\/project\/([^\s/]+)\/([^\s/]+)\/$/;
const CHROME = /^https:\/\/chromewebstore.google.com/;

const CHECK_RELEASES = Boolean(
  process.env.CHECK_RELEASES || process.env.GITHUB_EVENT_NAME === 'schedule'
);
const FETCH_TIMEOUT_MILLIS = 5_000;

const GITHUB_HEADERS = process.env.GITHUB_TOKEN
  ? {authorization: `Bearer ${process.env.GITHUB_TOKEN}`}
  : undefined;

const releaseProjects = (projects as Array<{release?: {url: string}}>)
  .filter((p): p is {release: {url: string}} => Boolean(p.release));

describe('projects', () => {
  test('release URLs match supported registry formats', () => {
    for (const {release: {url}} of releaseProjects) {
      const valid = GITHUB.test(url) || NPM.test(url) || PYPI.test(url) || CHROME.test(url);
      if (!valid) throw new Error(`Invalid URL: '${url}'`);
      expect(valid).toBe(true);
    }
  });

  test('arena projects with logos declare positive integer dimensions', () => {
    const avatarsDir = path.join(STATIC, 'avatars');
    const byName = new Map(projects.filter(p => p.name).map(p => [p.name!, p]));
    const withLogos = parseArenaProjects(projectsYaml, avatarsDir).filter(p => p.logo);
    expect(withLogos.length).toBeGreaterThan(0);
    for (const proj of withLogos) {
      const logo = byName.get(proj.name)?.arena?.logo;
      expect(typeof logo).toBe('object');
      const dims = logo as {width: number; height: number};
      expect(Number.isInteger(dims.width) && dims.width > 0).toBe(true);
      expect(Number.isInteger(dims.height) && dims.height > 0).toBe(true);
    }
  });

  test('SVG avatars contain no scripts, handlers, foreignObject, images, or external URLs', () => {
    const avatarsDir = path.join(STATIC, 'avatars');
    const svgs = fs.readdirSync(avatarsDir).filter(f => f.endsWith('.svg'));
    const unsafeRe =
      /<script|\bon[a-z]+\s*=|javascript:|data:|<foreignObject|<image|<animate\b|<set\b/i;
    const protoRelRe = /(?:href|src)\s*=\s*["']\s*\/\/|url\(\s*["']?\s*\/\//i;
    const urlRe = /https?:\/\/[^\s"'<>]+/gi;
    const allowedNamespaces = new Set([
      'http://www.w3.org/2000/svg',
      'http://www.w3.org/1999/xlink',
    ]);
    for (const file of svgs) {
      const content = fs.readFileSync(path.join(avatarsDir, file), 'utf8');
      expect(unsafeRe.test(content)).toBe(false);
      expect(protoRelRe.test(content)).toBe(false);
      const urls = content.match(urlRe) ?? [];
      for (const url of urls) {
        expect(allowedNamespaces.has(url)).toBe(true);
      }
    }
  });

  test('projects.yml site URLs exclude third-party ladder profile links', () => {
    const bannedSiteRe =
      /^https?:\/\/(?:www\.)?(?:vgc\.bot\/bots\/|pkmn\.bot\/|pokemonshowdown\.com\/users\/)/i;
    for (const proj of projects) {
      if (proj.site) expect(bannedSiteRe.test(proj.site)).toBe(false);
    }
  });

  test('arena.owners enforces at most one project per GitHub login or Smogon ID', () => {
    const seenGithub = new Map<string, string>();
    const seenSmogon = new Map<string, string>();
    for (const proj of projects) {
      const owners = proj.arena?.owners;
      if (!owners) continue;
      for (const [gh, smogon] of Object.entries(owners)) {
        const ghKey = gh.toLowerCase();
        expect(seenGithub.get(ghKey)).toBeUndefined();
        seenGithub.set(ghKey, proj.name ?? gh);
        const smogonId = String(smogon).split('.').pop()!;
        expect(seenSmogon.get(smogonId)).toBeUndefined();
        seenSmogon.set(smogonId, proj.name ?? smogonId);
      }
    }
  });

  test('projects.yml paper keys exist in projects.bib', () => {
    const bib = bibtex.parse(
      fs.readFileSync(path.join(STATIC, 'projects.bib'), 'utf8'),
      {sentenceCase: false}
    );
    const keys = new Set(bib.entries.map(e => (
      e.key === 'DellAcqua:2022' ? 'Dell’Acqua:2022' : e.key
    )));
    for (const proj of projects) {
      if (!proj.paper) continue;
      const list = Array.isArray(proj.paper) ? proj.paper : [proj.paper];
      for (const k of list) expect(keys.has(k)).toBe(true);
    }
  });

  test('renderProjectPaperRow leaves single-paper rows untouched', () => {
    const bib = {
      'A:2024': {
        key: 'A:2024',
        fields: {title: 'Alpha', year: '2024', url: 'https://example.com/a'},
      },
    } as unknown as {[key: string]: bibtex.Entry};
    const html = String(renderProjectPaperRow({paper: 'A:2024'}, bib));
    expect(html).toContain('<td><strong>Paper</strong></td>');
    expect(html).not.toContain('paper-stack');
    expect(html).not.toContain('(2024)');
  });

  test('renderProjectPaperRow appends years when multi-paper years differ', () => {
    const bib = {
      'A:2021': {
        key: 'A:2021',
        fields: {title: 'First', year: '2021', url: 'https://example.com/1'},
      },
      'A:2026': {
        key: 'A:2026',
        fields: {title: 'Second', year: '2026', url: 'https://example.com/2'},
      },
    } as unknown as {[key: string]: bibtex.Entry};
    const html = String(renderProjectPaperRow({paper: ['A:2021', 'A:2026']}, bib));
    expect(html).toContain('<strong>Papers</strong>');
    expect(html).toContain('<span class="paper-date">(2021)</span>');
    expect(html).toContain('<span class="paper-date">(2026)</span>');
  });

  test('renderProjectPaperRow appends months when same-year multi-paper months differ', () => {
    const bib = {
      'M:2026': {
        key: 'M:2026',
        fields: {title: 'First', year: '2026', month: '11', url: 'https://example.com/1'},
      },
      'M:2026b': {
        key: 'M:2026b',
        fields: {title: 'Second', year: '2026', month: '12', url: 'https://example.com/2'},
      },
    } as unknown as {[key: string]: bibtex.Entry};
    const html = String(renderProjectPaperRow({paper: ['M:2026', 'M:2026b']}, bib));
    expect(html).toContain('<span class="paper-date">(Nov 2026)</span>');
    expect(html).toContain('<span class="paper-date">(Dec 2026)</span>');
  });

  test('renderProjectPaperRow omits dates when same-year papers lack distinct months', () => {
    const bib = {
      'S:2026': {
        key: 'S:2026',
        fields: {title: 'First', year: '2026', url: 'https://example.com/1'},
      },
      'S:2026b': {
        key: 'S:2026b',
        fields: {title: 'Second', year: '2026', url: 'https://example.com/2'},
      },
    } as unknown as {[key: string]: bibtex.Entry};
    const html = String(renderProjectPaperRow({paper: ['S:2026', 'S:2026b']}, bib));
    expect(html).toContain('<strong>Papers</strong>');
    expect(html).not.toContain('paper-date');
  });

  if (CHECK_RELEASES) {
    test('releases', async () => {
      await Promise.all(
        releaseProjects.map(async ({release: {url}}) => {
          let m: RegExpExecArray | null;
          if ((m = GITHUB.exec(url))) {
            const res = await fetch(
              `https://api.github.com/repos/${m[1]}/releases?per_page=1`,
              {headers: GITHUB_HEADERS, signal: AbortSignal.timeout(FETCH_TIMEOUT_MILLIS)}
            );
            if (!GITHUB_HEADERS && (res.status === 403 || res.status === 429)) return;
            if (!res.ok) throw new Error(`GitHub API ${res.status} for ${m[1]}`);
            const latest = await res.json() as Array<{tag_name?: string}>;
            expect(Array.isArray(latest) && latest.length > 0).toBe(true);
            expect(m[2]).toBe(latest[0].tag_name);
          } else if ((m = NPM.exec(url))) {
            const res = await fetch(
              `https://registry.npmjs.com/${m[1]}/latest`,
              {signal: AbortSignal.timeout(FETCH_TIMEOUT_MILLIS)}
            );
            if (!res.ok) throw new Error(`npm registry ${res.status} for ${m[1]}`);
            const latest = await res.json() as {version?: string};
            expect(m[2]).toBe(latest.version);
          } else if ((m = PYPI.exec(url))) {
            const res = await fetch(
              `https://pypi.org/pypi/${m[1]}/json`,
              {signal: AbortSignal.timeout(FETCH_TIMEOUT_MILLIS)}
            );
            if (!res.ok) throw new Error(`PyPI ${res.status} for ${m[1]}`);
            const data = await res.json() as {info?: {version?: string}};
            expect(m[2]).toBe(data.info?.version);
          } else if (!CHROME.test(url)) {
            throw new Error(`Invalid URL: '${url}'`);
          }
        })
      );
    });
  }
});
