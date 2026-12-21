import {execFile} from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import {promisify} from 'util';

import * as yaml from 'yaml';

import * as db from '../../db';
import {Project} from '../../static/projects';
import * as util from '../../static/util';
import * as auth from '../auth';

import {
  PROJECTS_PREFIX,
  PageVisibility,
  RESERVED_SLUGS,
  SHA_RE,
  VISIBILITIES,
  encodeSlug,
  extractTopHeadingTitle,
  formatTitle,
  isProjectNamespace,
  isValidSegment,
  isValidSlug,
  normalizeDecodedSegment,
  normalizeDecodedSlug,
  normalizeSlug,
  parsePageContent,
  serializePageContent,
} from './djot';

const execFileAsync = promisify(execFile);

const WIKI_DIR = process.env.MOCK === '1' ? util.root('.mock', 'wiki') : util.root('wiki');

// Hardcoded site-wide wiki administrators (`auth.ADMINS`) and GitHub -> display-name overrides.
// Admins can edit any project wiki page regardless of project ownership; `AUTHORS` maps GitHub
// commit authors to their Smogon handle in revision history.
const ADMINS = auth.ADMINS;
const AUTHORS: Record<string, string> = {scheibo: 'pre'};
const ADMIN_USERS = new Set(ADMINS.map(a => a.toLowerCase()));
const AUTHOR_MAP = new Map(Object.entries(AUTHORS).map(([gh, name]) => [gh.toLowerCase(), name]));

export interface ProjectPage {
  slug: string;
  name: string;
  owners: Set<string>;
}

export interface Options {
  wikiDir?: string;
  projectsFile?: string;
  auth?: auth.Auth;
  db?: db.Database;
  push?: boolean;
  now?: () => number;
}

export interface Revision {
  sha: string;
  shortSha: string;
  author: string;
  timestamp: number;
  subject: string;
  deleted?: boolean;
}

export interface RecentEdit extends Revision {
  slug: string;
  title: string;
  displayAuthor: string;
  pageHref: string;
  historyHref: string;
  revisionHref: string;
  diffHref: string;
}

export function extractAuthorizedGitHubUsers(
  projectsYaml: string,
  admins: Iterable<string> = []
): Set<string> {
  const users = new Set<string>();
  for (const admin of admins) {
    const clean = admin.trim().toLowerCase();
    if (clean) users.add(clean);
  }
  const entries = (yaml.parse(projectsYaml) ?? []) as Project[];
  if (!Array.isArray(entries)) return users;
  for (const entry of entries) {
    const owners = entry?.arena?.owners;
    if (!owners || typeof owners !== 'object') continue;
    for (const u of Object.keys(owners)) {
      const clean = u.trim().toLowerCase();
      if (clean) users.add(clean);
    }
  }
  return users;
}

function foldDiacritics(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function addProjectAliases(aliases: Map<string, string>, name: string, slug: string) {
  const addVariant = (variant: string) => {
    const seg = normalizeDecodedSegment(variant).toLowerCase();
    if (seg && !aliases.has(seg)) aliases.set(seg, slug);
    const arenaSlug = util.slugify(variant).toLowerCase();
    if (arenaSlug) {
      if (!aliases.has(arenaSlug)) aliases.set(arenaSlug, slug);
      const normArena = normalizeDecodedSegment(arenaSlug).toLowerCase();
      if (!aliases.has(normArena)) aliases.set(normArena, slug);
    }
    const idAlias = util.toID(variant);
    if (idAlias && !aliases.has(idAlias)) aliases.set(idAlias, slug);
  };
  addVariant(name);
  const folded = foldDiacritics(name);
  if (folded !== name) addVariant(folded);
}

export function extractProjectPages(projectsYaml: string): {
  projects: Map<string, ProjectPage>;
  aliases: Map<string, string>;
  reservedAliases: Map<string, string>;
} {
  const projects = new Map<string, ProjectPage>();
  const aliases = new Map<string, string>();
  const reservedAliases = new Map<string, string>();
  const entries = (yaml.parse(projectsYaml) ?? []) as Project[];
  if (!Array.isArray(entries)) return {projects, aliases, reservedAliases};
  for (const entry of entries) {
    const name = entry?.name?.trim();
    if (!name) continue;
    const segment = normalizeDecodedSegment(name);
    if (!isValidSegment(segment)) continue;
    const slug = `${PROJECTS_PREFIX}${segment}`;
    addProjectAliases(reservedAliases, name, slug);
    if (!entry.arena) continue;
    const owners = new Set<string>();
    if (entry.arena.owners && typeof entry.arena.owners === 'object') {
      for (const u of Object.keys(entry.arena.owners)) {
        const clean = u.trim().toLowerCase();
        if (clean) owners.add(clean);
      }
    }
    projects.set(slug, {slug, name, owners});
    addProjectAliases(aliases, name, slug);
  }
  return {projects, aliases, reservedAliases};
}

export interface PageRecord {
  rawText: string;
  visibility?: PageVisibility;
  content: string;
}

export class Wiki {
  readonly wikiDir: string;
  readonly projectsFile: string;
  readonly auth: auth.Auth;
  readonly db?: db.Database;
  private readonly shouldPush: boolean;
  private readonly now?: () => number;
  private projectsMtime = -1;
  private authorizedUsers = new Set<string>();
  private projectPages = new Map<string, ProjectPage>();
  private projectAliases = new Map<string, string>();
  private reservedProjectAliases = new Map<string, string>();
  private deletedFilesToken?: string;
  private deletedFiles = new Set<string>();
  // Serializes git `add`/`commit` operations in-process so concurrent edits cannot collide on
  // `.git/index.lock` inside the backing wiki repository.
  private gitQueue: Promise<any> = Promise.resolve();
  private pushQueue: Promise<any> = Promise.resolve();

  constructor(options: Options = {}) {
    this.wikiDir = options.wikiDir ?? WIKI_DIR;
    this.projectsFile = options.projectsFile ?? db.PROJECTS_FILE;
    this.db = options.db;
    this.auth = options.auth ?? new auth.Auth({
      db: options.db,
      isAuthorizedGitHub: login => this.isDeveloper(login),
    });
    this.shouldPush = options.push ?? (process.env.NODE_ENV === 'production');
    this.now = options.now;
  }

  private refreshMetadata() {
    let pMtime = -1;
    try {
      pMtime = fs.statSync(this.projectsFile).mtimeMs;
    } catch {
      if (this.projectsMtime !== -1) return;
    }

    if (pMtime === this.projectsMtime && this.projectsMtime !== -1) {
      return;
    }

    let projectsRaw = '';
    if (pMtime !== -1) {
      try {
        projectsRaw = fs.readFileSync(this.projectsFile, 'utf8');
      } catch {
        if (this.projectsMtime !== -1) return;
      }
    }

    let authorizedUsers: Set<string>;
    let extracted: {
      projects: Map<string, ProjectPage>;
      aliases: Map<string, string>;
      reservedAliases: Map<string, string>;
    };
    try {
      authorizedUsers = extractAuthorizedGitHubUsers(projectsRaw, ADMINS);
      extracted = extractProjectPages(projectsRaw);
    } catch (err) {
      console.error('Failed parsing projects.yml for wiki metadata:', err);
      if (this.projectsMtime !== -1) return;
      authorizedUsers = new Set(ADMIN_USERS);
      extracted = {projects: new Map(), aliases: new Map(), reservedAliases: new Map()};
    }

    this.authorizedUsers = authorizedUsers;
    this.projectPages = extracted.projects;
    this.projectAliases = extracted.aliases;
    this.reservedProjectAliases = extracted.reservedAliases;
    this.projectsMtime = pMtime;
  }

  formatAuthor(githubLogin: string): string {
    return AUTHOR_MAP.get(githubLogin.toLowerCase()) ?? githubLogin;
  }

  resolveSlug(slug: string, alreadyDecoded = false): string {
    this.refreshMetadata();
    const normalized = alreadyDecoded ? normalizeDecodedSlug(slug) : normalizeSlug(slug);
    if (isProjectNamespace(normalized)) {
      const tail = normalized.slice(PROJECTS_PREFIX.length);
      const tailId = util.toID(foldDiacritics(tail));
      return this.projectAliases.get(tail.toLowerCase()) ??
        (tailId ? this.projectAliases.get(tailId) : undefined) ??
        normalized;
    }
    if (normalized.toLowerCase() === 'index') return 'index';
    if (normalized && fs.existsSync(this.wikiDir)) {
      const exactFile = `${normalized}.dj`;
      const lowerTarget = exactFile.toLowerCase();
      const targetId = util.toID(foldDiacritics(normalized));
      let lowerMatch: string | undefined;
      let idMatch: string | undefined;
      try {
        for (const entry of fs.readdirSync(this.wikiDir)) {
          if (!entry.endsWith('.dj')) continue;
          if (entry === exactFile) return normalized;
          const stem = entry.slice(0, -3);
          if (entry.toLowerCase() === lowerTarget) {
            if (!lowerMatch || stem < lowerMatch) lowerMatch = stem;
          } else if (targetId && util.toID(foldDiacritics(stem)) === targetId) {
            if (!idMatch || stem < idMatch) idMatch = stem;
          }
        }
      } catch {}
      if (lowerMatch) return lowerMatch;
      if (idMatch) return idMatch;
    }
    if (normalized) {
      const lower = normalized.toLowerCase();
      const id = util.toID(foldDiacritics(normalized));
      const reserved = this.projectAliases.get(lower) ??
        this.reservedProjectAliases.get(lower) ??
        (id ? (this.projectAliases.get(id) ?? this.reservedProjectAliases.get(id)) : undefined);
      if (reserved) return reserved;
    }
    return normalized;
  }

  getProjectPage(slug: string): ProjectPage | undefined {
    this.refreshMetadata();
    const canonical = this.resolveSlug(slug);
    return isProjectNamespace(canonical) ? this.projectPages.get(canonical) : undefined;
  }

  isProjectPage(slug: string): boolean {
    return this.getProjectPage(slug) !== undefined;
  }

  private isBlockedInDb(lowerLogin: string): boolean {
    if (!this.db) return false;
    const dev = this.db.getDeveloperByGitHub(lowerLogin);
    if (!dev) return false;
    if (dev.smogonStanding === 'bad') return true;
    const agent = this.db.getAgentById(dev.agentId);
    return agent?.status === 'disabled';
  }

  isDeveloper(login: string | undefined): boolean {
    if (!login) return false;
    this.refreshMetadata();
    const lower = login.toLowerCase();
    if (ADMIN_USERS.has(lower)) return true;
    if (!this.authorizedUsers.has(lower)) return false;
    return !this.isBlockedInDb(lower);
  }

  private readCanonicalRecord(canonical: string): PageRecord | undefined {
    const file = path.join(this.wikiDir, `${canonical}.dj`);
    let rawText: string;
    try {
      rawText = fs.readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
    const parsed = parsePageContent(rawText);
    return {rawText, visibility: parsed.visibility, content: parsed.content};
  }

  resolveVisibility(slug: string, rawVis?: PageVisibility): PageVisibility {
    const isProject = this.isProjectPage(slug);
    if (isProject) return rawVis ?? 'developers';
    if (rawVis === 'developers' || rawVis === 'discord') return rawVis;
    return 'public';
  }

  getPageVisibility(slug: string): PageVisibility {
    const canonical = this.resolveSlug(slug);
    const record = isValidSlug(canonical) ? this.readCanonicalRecord(canonical) : undefined;
    return this.resolveVisibility(canonical, record?.visibility);
  }

  getVisibleProjectWikiHref(agentName: string, req?: http.IncomingMessage): string | undefined {
    const canonical = this.resolveSlug(`${PROJECTS_PREFIX}${agentName}`, true);
    if (!isProjectNamespace(canonical) || !this.projectPages.has(canonical)) return undefined;
    const record = this.readCanonicalRecord(canonical);
    if (!record) return undefined;
    const vis: PageVisibility = record.visibility ?? 'developers';
    if (vis !== 'public') {
      if (!req) return undefined;
      const login = this.getSessionUser(req);
      const isDev = this.isDeveloper(login);
      if (vis === 'developers' && !isDev) return undefined;
      if (vis === 'discord' && !isDev && this.verifyDiscordAuth(req) !== 'authorized') {
        return undefined;
      }
    }
    return `/wiki/${encodeSlug(canonical)}`;
  }

  canEdit(login: string | undefined, slug?: string): boolean {
    if (!login) return false;
    this.refreshMetadata();
    const lower = login.toLowerCase();
    if (slug) {
      const canonical = this.resolveSlug(slug);
      if (canonical === 'index') return ADMIN_USERS.has(lower);
      if (isProjectNamespace(canonical)) {
        const project = this.projectPages.get(canonical);
        if (!project) return false;
        if (ADMIN_USERS.has(lower)) return true;
        if (this.isBlockedInDb(lower)) return false;
        return project.owners.has(lower);
      }
    }
    if (ADMIN_USERS.has(lower)) return true;
    if (this.isBlockedInDb(lower)) return false;
    return this.authorizedUsers.has(lower);
  }

  verifyDiscordAuth(req: http.IncomingMessage): 'authorized' | 'unauthenticated' | 'forbidden' {
    return this.auth.verifyDiscordAuth(req);
  }

  getSessionUser(req: http.IncomingMessage): string | undefined {
    return this.auth.getGitHubUser(req);
  }

  readPageRecord(slug: string): PageRecord | undefined {
    const canonical = this.resolveSlug(slug);
    if (!isValidSlug(canonical)) throw new Error(`Invalid slug: ${slug}`);
    return this.readCanonicalRecord(canonical);
  }

  readRawPage(slug: string): string | undefined {
    return this.readPageRecord(slug)?.rawText;
  }

  readPage(slug: string): string | undefined {
    return this.readPageRecord(slug)?.content;
  }

  getContentFingerprint(slug: string): string {
    const rawText = this.readRawPage(slug);
    if (rawText === undefined) return 'new';
    return crypto.createHash('sha256').update(rawText).digest('hex').slice(0, 16);
  }

  listPages(): string[] {
    if (!fs.existsSync(this.wikiDir)) return [];
    const general = fs.readdirSync(this.wikiDir)
      .filter(f => f.endsWith('.dj'))
      .map(f => f.slice(0, -3))
      .filter(s => isValidSegment(s, RESERVED_SLUGS))
      .sort((a, b) => a.localeCompare(b));
    const projectsDir = path.join(this.wikiDir, 'projects');
    const projects = fs.existsSync(projectsDir)
      ? fs.readdirSync(projectsDir)
        .filter(f => f.endsWith('.dj'))
        .map(f => `${PROJECTS_PREFIX}${f.slice(0, -3)}`)
        .filter(isValidSlug)
        .sort((a, b) => a.localeCompare(b))
      : [];
    return [...general, ...projects];
  }

  listPageSummaries(): Array<{
    slug: string;
    title: string;
    visibility: PageVisibility;
    project: boolean;
  }> {
    this.refreshMetadata();
    const summaries: Array<{
      slug: string;
      title: string;
      visibility: PageVisibility;
      project: boolean;
    }> = [];
    for (const slug of this.listPages()) {
      const inProjects = isProjectNamespace(slug);
      const project = inProjects ? this.projectPages.get(slug) : undefined;
      if (inProjects && !project) continue;
      const record = this.readCanonicalRecord(slug);
      const visibility: PageVisibility = project
        ? (record?.visibility ?? 'developers')
        : (record?.visibility === 'developers' || record?.visibility === 'discord'
          ? record.visibility
          : 'public');
      const heading = record?.content ? extractTopHeadingTitle(record.content) : undefined;
      const title = heading || project?.name || formatTitle(slug);
      summaries.push({slug, title, visibility, project: Boolean(project)});
    }
    return summaries;
  }

  private enqueueGit<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.gitQueue.then(fn, fn);
    this.gitQueue = next.catch(() => undefined);
    return next;
  }

  private schedulePush() {
    if (!this.shouldPush) return;
    // Push asynchronously via a serialized queue so wiki saves redirect immediately once
    // the local commit succeeds instead of blocking the HTTP response on GitHub network RTT.
    this.pushQueue = this.pushQueue.then(
      () => execFileAsync('git', ['push', 'origin', 'HEAD'], {
        cwd: this.wikiDir,
        timeout: 30_000,
      }).catch(err => {
        console.error('Error pushing wiki commit:', err);
      })
    );
  }

  private gitCommitMeta(author: string, message: string | undefined, defaultMsg: string) {
    // eslint-disable-next-line no-control-regex
    const cleanMessage = message?.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
    const summary = cleanMessage || defaultMsg;
    // eslint-disable-next-line no-control-regex
    const safeAuthor = author.replace(/[\x00-\x1f\x7f<>"]/g, '').trim() || 'wiki';
    const gitAuthor = `${safeAuthor} <${safeAuthor}@users.noreply.github.com>`;
    const isoDate = this.now ? new Date(this.now() * 1000).toISOString() : undefined;
    const env = isoDate
      ? {...process.env, GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate}
      : undefined;
    return {summary, gitAuthor, env};
  }

  async savePage(
    slug: string,
    rawContent: string,
    author: string,
    message?: string,
    visibility?: PageVisibility
  ): Promise<boolean> {
    const canonical = this.resolveSlug(slug);
    if (!isValidSlug(canonical)) throw new Error(`Invalid slug: ${slug}`);
    const isProject = this.isProjectPage(canonical);
    if (isProjectNamespace(canonical) && !isProject) {
      throw new Error(`Unknown project wiki page: ${canonical}`);
    }
    const vis = isProject
      ? (visibility && VISIBILITIES.has(visibility)
        ? visibility
        : this.getPageVisibility(canonical))
      : undefined;
    const content = serializePageContent(rawContent, vis);

    return this.enqueueGit(async () => {
      const file = path.join(this.wikiDir, `${canonical}.dj`);
      fs.mkdirSync(path.dirname(file), {recursive: true});
      const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
      if (prev === content) return false;

      const rel = `${canonical}.dj`;
      const literalRel = `:(literal)${rel}`;
      const defaultMsg = prev === undefined ? `Create ${canonical}` : `Update ${canonical}`;
      const {summary, gitAuthor, env} = this.gitCommitMeta(author, message, defaultMsg);

      fs.writeFileSync(file, content, 'utf8');
      try {
        await execFileAsync('git', ['add', '--', literalRel], {
          cwd: this.wikiDir,
          env,
          timeout: 15_000,
        });
        await execFileAsync(
          'git',
          [
            '-c', 'user.name=pkmn.ai',
            '-c', 'user.email=wiki@pkmn.ai',
            '-c', 'commit.gpgsign=false',
            'commit',
            `--author=${gitAuthor}`,
            '-m', summary,
            '--', literalRel,
          ],
          {cwd: this.wikiDir, env, timeout: 15_000}
        );
      } catch (err) {
        try {
          if (prev === undefined) fs.rmSync(file, {force: true});
          else fs.writeFileSync(file, prev, 'utf8');
          await execFileAsync('git', ['reset', '--mixed', '-q', '--', literalRel], {
            cwd: this.wikiDir,
            timeout: 5_000,
          });
        } catch {}
        throw err;
      }

      this.schedulePush();
      return true;
    });
  }

  async deletePage(slug: string, author: string, message?: string): Promise<boolean> {
    const canonical = this.resolveSlug(slug);
    if (!isValidSlug(canonical)) throw new Error(`Invalid slug: ${slug}`);
    if (canonical === 'index') throw new Error('Cannot delete protected wiki page: index');
    if (isProjectNamespace(canonical) && !this.isProjectPage(canonical)) {
      throw new Error(`Unknown project wiki page: ${canonical}`);
    }

    return this.enqueueGit(async () => {
      const file = path.join(this.wikiDir, `${canonical}.dj`);
      if (!fs.existsSync(file)) return false;
      const prev = fs.readFileSync(file, 'utf8');

      const rel = `${canonical}.dj`;
      const literalRel = `:(literal)${rel}`;
      const {summary, gitAuthor, env} = this.gitCommitMeta(author, message, `Delete ${canonical}`);

      try {
        await execFileAsync('git', ['rm', '-f', '--', literalRel], {
          cwd: this.wikiDir,
          env,
          timeout: 15_000,
        });
        await execFileAsync(
          'git',
          [
            '-c', 'user.name=pkmn.ai',
            '-c', 'user.email=wiki@pkmn.ai',
            '-c', 'commit.gpgsign=false',
            'commit',
            `--author=${gitAuthor}`,
            '-m', summary,
            '--', literalRel,
          ],
          {cwd: this.wikiDir, env, timeout: 15_000}
        );
      } catch (err) {
        try {
          fs.mkdirSync(path.dirname(file), {recursive: true});
          fs.writeFileSync(file, prev, 'utf8');
          await execFileAsync('git', ['reset', '--mixed', '-q', '--', literalRel], {
            cwd: this.wikiDir,
            timeout: 5_000,
          });
        } catch {}
        throw err;
      }

      this.schedulePush();
      return true;
    });
  }

  private readGitHeadToken(): string | undefined {
    try {
      const gitDir = path.join(this.wikiDir, '.git');
      const reftableList = path.join(gitDir, 'reftable', 'tables.list');
      if (fs.existsSync(reftableList)) {
        return fs.readFileSync(reftableList, 'utf8').trim() || undefined;
      }
      const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
      if (!head.startsWith('ref:')) return head || undefined;
      const ref = head.slice(4).trim();
      const loosePath = path.join(gitDir, ref);
      if (fs.existsSync(loosePath)) {
        return fs.readFileSync(loosePath, 'utf8').trim() || undefined;
      }
      const packed = fs.readFileSync(path.join(gitDir, 'packed-refs'), 'utf8');
      for (const line of packed.split('\n')) {
        if (line.startsWith('#') || line.startsWith('^')) continue;
        const space = line.indexOf(' ');
        if (space > 0 && line.slice(space + 1).trim() === ref) {
          return line.slice(0, space);
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  // Keyed on the current git ref state (`reftable/tables.list` or `HEAD`/ref SHA) so requests to
  // `/wiki/<random>/history` for never-created pages avoid spawning `git log` per request while
  // still serving history for deleted pages.
  private async hasDeletedHistory(relPath: string): Promise<boolean> {
    if (!fs.existsSync(path.join(this.wikiDir, '.git'))) return false;
    const token = this.readGitHeadToken();
    if (!token) return true;
    if (token !== this.deletedFilesToken) {
      try {
        const {stdout} = await execFileAsync(
          'git',
          ['log', '--no-renames', '--diff-filter=D', '--name-only', '--pretty=format:', '-z'],
          {cwd: this.wikiDir, timeout: 15_000}
        );
        const files = new Set<string>();
        for (const entry of stdout.split('\0')) {
          if (entry.endsWith('.dj')) files.add(entry);
        }
        this.deletedFiles = files;
        this.deletedFilesToken = token;
      } catch {
        return false;
      }
    }
    return this.deletedFiles.has(relPath);
  }

  async getHistory(slug: string): Promise<Revision[]> {
    const canonical = this.resolveSlug(slug);
    if (!isValidSlug(canonical)) return [];
    const relPath = `${canonical}.dj`;
    const file = path.join(this.wikiDir, relPath);
    if (!fs.existsSync(file) && !(await this.hasDeletedHistory(relPath))) {
      return [];
    }
    try {
      const {stdout} = await execFileAsync(
        'git',
        [
          'log',
          '--no-renames',
          '--name-status',
          '--format=%x1e%H%x09%h%x09%an%x09%at%x09%s',
          '--',
          `:(literal)${canonical}.dj`,
        ],
        {cwd: this.wikiDir, timeout: 15_000}
      );
      const revisions: Revision[] = [];
      for (const block of stdout.split('\x1e')) {
        const lines = block.split('\n').filter(Boolean);
        if (!lines.length) continue;
        const [sha, shortSha, author, ts, ...rest] = lines[0].split('\t');
        const deleted = lines.slice(1).some(l => l.startsWith('D\t'));
        revisions.push({
          sha,
          shortSha,
          author,
          timestamp: Number(ts),
          subject: rest.join('\t'),
          ...(deleted ? {deleted: true} : {}),
        });
      }
      return revisions;
    } catch {
      return [];
    }
  }

  async getRecentEditsPage(
    limit = util.TABLE_PAGE_SIZE,
    offset = 0
  ): Promise<{edits: RecentEdit[]; total: number}> {
    if (limit <= 0 || offset < 0 || !fs.existsSync(this.wikiDir)) return {edits: [], total: 0};
    this.refreshMetadata();
    try {
      const {stdout} = await execFileAsync(
        'git',
        [
          '-c',
          'core.quotePath=false',
          'log',
          '--no-renames',
          '--name-status',
          '--format=%x1e%H%x09%h%x09%an%x09%at%x09%s',
          '--',
          '*.dj',
        ],
        {cwd: this.wikiDir, timeout: 15_000, maxBuffer: 16 * 1024 * 1024}
      );
      const edits: RecentEdit[] = [];
      let total = 0;
      const end = offset + limit;
      for (const block of stdout.split('\x1e')) {
        const lines = block.split('\n').filter(Boolean);
        if (lines.length < 2) continue;
        let commit: {
          sha: string;
          shortSha: string;
          author: string;
          timestamp: number;
          subject: string;
          displayAuthor: string;
        } | undefined;
        for (const fileLine of lines.slice(1)) {
          const tab = fileLine.indexOf('\t');
          if (tab < 0) continue;
          const relPath = fileLine.slice(tab + 1).trim();
          if (!relPath.endsWith('.dj')) continue;
          const slug = relPath.slice(0, -3);
          if (!isValidSlug(slug)) continue;
          const idx = total++;
          if (idx < offset || idx >= end) continue;
          if (!commit) {
            const [sha, shortSha, author, ts, ...rest] = lines[0].split('\t');
            commit = {
              sha,
              shortSha,
              author,
              timestamp: Number(ts),
              subject: rest.join('\t'),
              displayAuthor: this.formatAuthor(author),
            };
          }
          const status = fileLine.slice(0, tab);
          const encoded = encodeSlug(slug);
          const revisionHref = `/wiki/${encoded}/${commit.sha}`;
          const deleted = status === 'D';
          edits.push({
            sha: commit.sha,
            shortSha: commit.shortSha,
            author: commit.author,
            displayAuthor: commit.displayAuthor,
            timestamp: commit.timestamp,
            subject: commit.subject,
            ...(deleted ? {deleted: true} : {}),
            slug,
            title: this.projectPages.get(slug)?.name ?? formatTitle(slug),
            pageHref: slug === 'index' ? '/wiki' : `/wiki/${encoded}`,
            historyHref: `/wiki/${encoded}/history`,
            revisionHref,
            diffHref: `${revisionHref}?diff=1`,
          });
        }
      }
      return {edits, total};
    } catch {
      return {edits: [], total: 0};
    }
  }

  async getRevisionRecord(
    slug: string,
    sha: string,
    parent = false
  ): Promise<{content: string; visibility?: PageVisibility} | undefined> {
    const canonical = this.resolveSlug(slug);
    if (!isValidSlug(canonical) || !SHA_RE.test(sha)) return undefined;
    const commitRef = parent ? `${sha}^{commit}^` : `${sha}^{commit}`;
    try {
      const {stdout} = await execFileAsync(
        'git',
        ['show', `${commitRef}:${canonical}.dj`],
        {cwd: this.wikiDir, timeout: 15_000}
      );
      return parsePageContent(stdout);
    } catch {
      return undefined;
    }
  }

  async getRevisionDiff(slug: string, sha: string): Promise<string | undefined> {
    const canonical = this.resolveSlug(slug);
    if (!isValidSlug(canonical) || !SHA_RE.test(sha)) return undefined;
    try {
      const {stdout} = await execFileAsync(
        'git',
        ['show', '--format=', `${sha}^{commit}`, '--', `:(literal)${canonical}.dj`],
        {cwd: this.wikiDir, timeout: 15_000}
      );
      return stdout || undefined;
    } catch {
      return undefined;
    }
  }
}

