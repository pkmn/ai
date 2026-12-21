import * as fs from 'fs';
import * as http from 'http';
import * as querystring from 'querystring';

import polka from 'polka';

import {header, injectLiveBanner, renderErrorPage, renderer} from '../static/build';
import * as util from '../static/util';

import * as auth from './auth';
import {renderClientScript} from './bundle';
import * as httpUtil from './http';
import {
  PROJECTS_PREFIX,
  PageVisibility,
  RESERVED_SLUGS,
  SHA_RE,
  VISIBILITIES,
  encodeSlug,
  formatTitle,
  isProjectNamespace,
  isValidSegment,
  isValidSlug,
  normalizeDecodedSegment,
  normalizeSlug,
  parsePageContent,
  renderDjot,
  renderSafeCode,
  serializePageContent,
} from './wiki/djot';
import {
  Options,
  PageRecord,
  ProjectPage,
  RecentEdit,
  Revision,
  Wiki,
  extractAuthorizedGitHubUsers,
  extractProjectPages,
} from './wiki/store';

export {
  Wiki,
  encodeSlug,
  extractAuthorizedGitHubUsers,
  extractProjectPages,
  formatTitle,
  isValidSlug,
  normalizeSlug,
  parsePageContent,
  renderDjot,
  serializePageContent,
};
export type {Options, PageRecord, PageVisibility, ProjectPage, RecentEdit, Revision};

const MAX_BODY_BYTES = 256 * 1024;

const STYLE = fs.readFileSync(util.root('static', 'style', 'wiki.css'), 'utf8');

function renderPageHtml(opts: {
  id?: string;
  title: string;
  heading: util.Html | string;
  path: string;
  nav?: util.Html | string;
  content: util.Html | string;
  liveTournament?: {id: string; name: string};
}) {
  return renderer.render({
    id: opts.id ?? 'wiki',
    title: `${opts.title} | pkmn.ai`,
    header: injectLiveBanner(header(opts.heading), opts.liveTournament),
    path: opts.path,
    style: STYLE,
    noindex: true,
    content: opts.content,
  }, opts.nav ? s => s.replace('<footer>', () => `${String(opts.nav)}<footer>`) : undefined);
}

function wikiNav(
  slug: string,
  active?: 'view' | 'edit' | 'history' | 'pages',
  loggedIn = false,
  returnTo = '/wiki',
  showEdit = true
): util.Html {
  const item = (key: NonNullable<typeof active>, href: string, label: string) =>
    key === active ? <strong>{label}</strong> : <a href={href}>{label}</a>;
  const encoded = encodeSlug(slug);
  const viewHref = slug === 'index' ? '/wiki' : `/wiki/${encoded}`;
  return <nav id='wiki-nav'>
    {item('view', viewHref, 'View')}
    {showEdit && <>{' — '}{item('edit', `/wiki/${encoded}/edit`, 'Edit')}</>}
    {' — '}{item('history', `/wiki/${encoded}/history`, 'History')}
    {' — '}{item('pages', '/wiki/pages', 'Pages')}
    {loggedIn && <>
      {' — '}
      <form
        method='POST'
        action={`/auth/logout?return_to=${encodeURIComponent(returnTo)}`}
        className='inline-form'
      >
        <button type='submit' className='link-btn'>Logout</button>
      </form>
    </>}
  </nav>;
}

const {sendHtml, redirect} = httpUtil;

function sendWikiHtml(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  html: string,
  isPublicCacheable: boolean
) {
  if (!isPublicCacheable) {
    sendHtml(res, 200, html);
    return;
  }
  httpUtil.sendWithEtag(req, res, {
    body: html,
    contentType: 'text/html; charset=utf-8',
    cacheControl: 'no-cache',
    vary: 'Cookie, Authorization',
  });
}

export function register(app: polka.Polka, wiki: Wiki): Wiki {
  util.installHeadSupport(app);
  const getLiveTournament = () => wiki.db?.getRunningTournament();
  const renderPage = (opts: Omit<Parameters<typeof renderPageHtml>[0], 'liveTournament'>) =>
    renderPageHtml({...opts, liveTournament: getLiveTournament()});
  const sendError = (res: http.ServerResponse, status: number) =>
    sendHtml(res, status, renderErrorPage(status, getLiveTournament()));

  const generalSlugParam = (v: string | string[] | undefined): string => {
    if (typeof v !== 'string') return '';
    let decoded: string;
    try {
      decoded = decodeURIComponent(v);
    } catch {
      return '';
    }
    const normalized = normalizeDecodedSegment(decoded);
    return isValidSegment(normalized, RESERVED_SLUGS) ? normalized : '';
  };

  const projectSlugParam = (v: string | string[] | undefined): string => {
    if (typeof v !== 'string') return '';
    let decoded: string;
    try {
      decoded = decodeURIComponent(v);
    } catch {
      return '';
    }
    const normalized = normalizeDecodedSegment(decoded);
    return isValidSegment(normalized) ? `${PROJECTS_PREFIX}${normalized}` : '';
  };

  const getEffectiveUser = (req: http.IncomingMessage): string | undefined =>
    wiki.auth.getGitHubUser(req);

  // Logged-in users only see `Edit` when `canEdit` permits it; logged-out visitors see `Edit` on
  // general/project pages (to trigger OAuth login) but not on the admin-locked `index` home page.
  const canShowEdit = (slug: string, req: http.IncomingMessage, loggedIn: boolean): boolean => (
    loggedIn ? wiki.canEdit(getEffectiveUser(req), slug) : slug !== 'index'
  );

  const resolveOrRedirect = (
    res: http.ServerResponse,
    rawSlug: string,
    suffix = ''
  ): string | undefined => {
    if (!isValidSlug(rawSlug)) {
      sendError(res, 404);
      return undefined;
    }
    const canonical = wiki.resolveSlug(rawSlug, true);
    if (isProjectNamespace(canonical) && !wiki.isProjectPage(canonical)) {
      sendError(res, 404);
      return undefined;
    }
    if (canonical !== rawSlug) {
      redirect(res, `/wiki/${encodeSlug(canonical)}${suffix}`);
      return undefined;
    }
    return canonical;
  };

  const stricterVisibility = (a: PageVisibility, b?: PageVisibility): PageVisibility => {
    if (!b) return a;
    const rank: Record<PageVisibility, number> = {public: 0, discord: 1, developers: 2};
    return rank[b] > rank[a] ? b : a;
  };

  // Redirect logout to public `/wiki` whenever the current page/revision requires auth,
  // avoiding an immediate `requireReadAuth` -> `/auth/github` silent OAuth re-login loop.
  const logoutReturnTo = (candidate: string, visibility: PageVisibility): string => (
    visibility === 'public' ? candidate : '/wiki'
  );

  const requireReadAuth = (
    req: http.IncomingMessage & {originalUrl?: string},
    res: http.ServerResponse,
    visibility: PageVisibility
  ): boolean => {
    if (visibility === 'public') return true;

    const authCfg = wiki.auth.getConfig();
    const devAuth = wiki.auth.isDevAuthEnabled();

    const login = wiki.getSessionUser(req);
    if (wiki.isDeveloper(login)) return true;

    if (visibility === 'discord') {
      const status = wiki.verifyDiscordAuth(req);
      if (status === 'authorized') return true;
      if (status === 'forbidden') {
        sendError(res, 403);
        return false;
      }
      const returnTo = encodeURIComponent(req.originalUrl || req.url || '/wiki');
      redirect(res, `/auth/discord?return_to=${returnTo}`);
      return false;
    }

    if (!authCfg?.github && !devAuth) {
      sendError(res, 503);
      return false;
    }
    if (!login) {
      const returnTo = encodeURIComponent(req.originalUrl || req.url || '/wiki');
      redirect(res, `/auth/github?return_to=${returnTo}`);
      return false;
    }
    sendError(res, 403);
    return false;
  };

  const requireEditAuth = (
    req: http.IncomingMessage & {originalUrl?: string},
    res: http.ServerResponse,
    slug?: string
  ): string | undefined => {
    const authCfg = wiki.auth.getConfig();
    const devAuth = wiki.auth.isDevAuthEnabled();
    if (!authCfg?.github && !devAuth) {
      sendError(res, 503);
      return undefined;
    }
    const login = wiki.getSessionUser(req);
    if (!login) {
      const returnTo = encodeURIComponent(req.originalUrl || req.url || '/wiki');
      redirect(res, `/auth/github?return_to=${returnTo}`);
      return undefined;
    }

    if (!wiki.isDeveloper(login)) {
      sendError(res, 403);
      return undefined;
    }

    if (slug && !wiki.canEdit(login, slug)) {
      sendError(res, 403);
      return undefined;
    }

    return login;
  };

  const renderPageSlug = (
    req: http.IncomingMessage & {originalUrl?: string},
    res: http.ServerResponse,
    rawSlug: string
  ) => {
    const slug = resolveOrRedirect(res, rawSlug);
    if (!slug) return;
    // Read the backing `.dj` file once and reuse its parsed visibility and body throughout.
    const record = wiki.readPageRecord(slug);
    const vis = wiki.resolveVisibility(slug, record?.visibility);
    if (!requireReadAuth(req, res, vis)) return;

    const encoded = encodeSlug(slug);
    if (!record) {
      if (wiki.isProjectPage(slug) && !wiki.canEdit(getEffectiveUser(req), slug)) {
        sendError(res, 404);
        return;
      }
      redirect(res, `/wiki/${encoded}/edit`);
      return;
    }
    const meta: {title?: string; summary?: string} = {};
    const renderedHtml = renderDjot(record.content, meta);
    const projectPage = wiki.getProjectPage(slug);
    const titleText = meta.title ?? projectPage?.name ?? formatTitle(slug);
    let heading: util.Html | string = titleText;
    if (projectPage) {
      const profileSlug = util.slugify(projectPage.name).toLowerCase();
      const agent = wiki.db?.getAgentBySlug(profileSlug);
      if (profileSlug && (!wiki.db || (agent && agent.status !== 'disabled'))) {
        heading = (
          <a href={`/projects/${encodeURIComponent(profileSlug)}/`} className='subtle'>
            {titleText}
          </a>
        );
      }
    }
    const viewPath = slug === 'index' ? '/wiki' : `/wiki/${encoded}`;
    const loggedIn = Boolean(getEffectiveUser(req) || wiki.auth.getSession(req));
    const isPublic = vis === 'public' && !loggedIn;
    sendWikiHtml(req, res, renderPage({
      title: titleText,
      heading,
      path: slug === 'index' ? '/wiki/' : `/wiki/${encoded}/`,
      nav: wikiNav(
        slug,
        'view',
        loggedIn,
        logoutReturnTo(viewPath, vis),
        canShowEdit(slug, req, loggedIn)
      ),
      content: <div className='wiki-content'>{util.raw(renderedHtml)}</div>,
    }), isPublic);
  };

  app.get('/wiki', (req, res) => renderPageSlug(req, res, 'index'));

  const getVisibleSummaries = (req: http.IncomingMessage) => {
    const summaries = wiki.listPageSummaries();
    const login = getEffectiveUser(req);
    const isDev = wiki.isDeveloper(login);
    const needsDiscordCheck = !isDev && summaries.some(p => p.visibility === 'discord');
    const isDiscord = needsDiscordCheck && wiki.verifyDiscordAuth(req) === 'authorized';
    const visible = summaries.filter(p => (
      p.visibility === 'public' ||
      isDev ||
      (p.visibility === 'discord' && isDiscord)
    ));
    const loggedIn = Boolean(login || wiki.auth.getSession(req));
    const isPublic = !loggedIn && !isDev && !isDiscord;
    return {visible, loggedIn, isPublic};
  };

  app.get('/wiki/pages', (req, res) => {
    const {visible, loggedIn, isPublic} = getVisibleSummaries(req);
    const generalPages = visible.filter(p => !p.project);
    const projectPages = visible.filter(p => p.project);
    sendWikiHtml(req, res, renderPage({
      title: 'Pages — Wiki',
      heading: 'Pages',
      path: '/wiki/pages/',
      nav: wikiNav('index', 'pages', loggedIn, '/wiki/pages', false),
      content: visible.length ? (
        <>
          {generalPages.length > 0 && (
            <ul id='wiki-pages'>
              {generalPages.map(p => {
                const href = p.slug === 'index' ? '/wiki' : `/wiki/${encodeSlug(p.slug)}`;
                return <li><a href={href}>{p.title}</a></li>;
              })}
            </ul>
          )}
          {projectPages.length > 0 && (
            <section id='projects'>
              <h2><a href='/wiki/projects' className='subtle'>Projects</a></h2>
              <ul id='wiki-project-pages'>
                {projectPages.map(p => (
                  <li><a href={`/wiki/${encodeSlug(p.slug)}`}>{p.title}</a></li>
                ))}
              </ul>
            </section>
          )}
        </>
      ) : (
        <p>No pages yet.</p>
      ),
    }), isPublic);
  });

  app.get('/wiki/projects', (req, res) => {
    const {visible, loggedIn, isPublic} = getVisibleSummaries(req);
    const projectPages = visible.filter(p => p.project);
    sendWikiHtml(req, res, renderPage({
      title: 'Projects — Wiki',
      heading: 'Projects',
      path: '/wiki/projects/',
      nav: wikiNav('index', undefined, loggedIn, '/wiki/projects', false),
      content: projectPages.length ? (
        <ul id='wiki-pages'>
          {projectPages.map(p => (
            <li><a href={`/wiki/${encodeSlug(p.slug)}`}>{p.title}</a></li>
          ))}
        </ul>
      ) : (
        <p>No project pages yet.</p>
      ),
    }), isPublic);
  });

  interface EditorViewOptions {
    slug: string;
    content: string;
    message?: string;
    visibility?: PageVisibility;
    previewHtml?: string;
    baseSha?: string;
    statusCode?: number;
  }

  const renderEditor = (res: http.ServerResponse, opts: EditorViewOptions) => {
    const {
      slug,
      content,
      message = '',
      visibility,
      previewHtml,
      baseSha = wiki.getContentFingerprint(slug),
      statusCode = 200,
    } = opts;
    const displayTitle = wiki.getProjectPage(slug)?.name ?? formatTitle(slug);
    const heading = `Edit ${displayTitle}`;
    const encoded = encodeSlug(slug);
    const actionUrl = `/wiki/${encoded}`;
    const radioItem = (val: PageVisibility, label: string) => (
      <li>
        <input
          type='radio'
          name='visibility'
          value={val}
          id={`vis-${val}`}
          checked={visibility === val}
        />
        <label htmlFor={`vis-${val}`}>{label}</label>
      </li>
    );
    const form = (
      <>
        {previewHtml !== undefined && (
          <section id='wiki-preview' className='wiki-content'>{util.raw(previewHtml)}</section>
        )}
        <form id='wiki-editor' method='post' action={actionUrl}>
          <input type='hidden' name='baseSha' value={baseSha} />
          <textarea name='content' spellcheck={true} autofocus={true}>{content}</textarea>
          <input
            type='text'
            name='message'
            value={message}
            placeholder='Edit summary (optional)'
            maxLength={120}
          />
          {visibility && (
            <nav id='wiki-visibility'>
              <ul>
                {radioItem('developers', 'Developers')} — {radioItem('discord', 'Discord')} —{' '}
                {radioItem('public', 'Public')}
              </ul>
            </nav>
          )}
          <div id='wiki-actions'>
            <button type='submit' name='action' value='save'>Save</button>
            {' — '}
            <button type='submit' name='action' value='preview'>Preview</button>
          </div>
        </form>
      </>
    );
    const viewPath = slug === 'index' ? '/wiki' : `/wiki/${encoded}`;
    const existingRecord = wiki.readPageRecord(slug);
    const returnTo = existingRecord !== undefined
      ? logoutReturnTo(
        viewPath,
        stricterVisibility(wiki.resolveVisibility(slug, existingRecord.visibility), visibility)
      )
      : '/wiki';
    sendHtml(res, statusCode, renderPage({
      title: heading,
      heading,
      path: `/wiki/${encoded}/edit/`,
      nav: wikiNav(slug, 'edit', true, returnTo),
      content: form,
    }));
  };

  const renderEditSlug = (
    req: http.IncomingMessage & {originalUrl?: string},
    res: http.ServerResponse,
    rawSlug: string
  ) => {
    const slug = resolveOrRedirect(res, rawSlug, '/edit');
    if (!slug) return;
    if (!requireEditAuth(req, res, slug)) return;
    const existing = wiki.readPage(slug) ?? '';
    const visibility = wiki.isProjectPage(slug) ? wiki.getPageVisibility(slug) : undefined;
    renderEditor(res, {slug, content: existing, visibility});
  };

  const handlePostSlug = async (
    req: http.IncomingMessage & {originalUrl?: string},
    res: http.ServerResponse,
    rawSlug: string
  ) => {
    if (auth.isCrossSiteRequest(req)) {
      sendError(res, 403);
      return;
    }
    if (!isValidSlug(rawSlug)) {
      sendError(res, 404);
      return;
    }
    const slug = wiki.resolveSlug(rawSlug, true);
    if (!isValidSlug(slug) || (isProjectNamespace(slug) && !wiki.isProjectPage(slug))) {
      sendError(res, 404);
      return;
    }
    const login = requireEditAuth(req, res, slug);
    if (!login) return;
    try {
      const body = await util.readBody(req, MAX_BODY_BYTES, 'Payload Too Large');
      const parsed = querystring.parse(body);
      if (typeof parsed.content !== 'string') {
        sendError(res, 400);
        return;
      }
      const content = parsed.content;
      const message = typeof parsed.message === 'string' ? parsed.message : '';
      const action = typeof parsed.action === 'string' ? parsed.action : 'save';
      const baseSha = typeof parsed.baseSha === 'string' ? parsed.baseSha.trim() : '';
      const rawVis = typeof parsed.visibility === 'string' ? parsed.visibility : '';
      const visibility = wiki.isProjectPage(slug)
        ? (VISIBILITIES.has(rawVis as PageVisibility)
          ? (rawVis as PageVisibility)
          : wiki.getPageVisibility(slug))
        : undefined;

      const isEmpty = parsePageContent(content).content.trim() === '';

      if (action === 'preview') {
        let previewHtml: string;
        if (isEmpty && slug === 'index') {
          previewHtml = String(<p className='no'>The wiki home page cannot be deleted.</p>);
        } else if (isEmpty && wiki.readPageRecord(slug) !== undefined) {
          previewHtml = String(
            <p className='wiki-meta'>Saving empty content will delete this page.</p>
          );
        } else {
          previewHtml = renderDjot(content, {});
        }
        renderEditor(res, {
          slug,
          content,
          message,
          visibility,
          previewHtml,
          baseSha: baseSha || wiki.getContentFingerprint(slug),
        });
        return;
      }

      const currentFingerprint = wiki.getContentFingerprint(slug);
      if (baseSha && baseSha !== currentFingerprint) {
        const conflictNote = String(
          <p className='no'>
            Edit conflict: this page was modified by another editor. Review your draft below and
            save again to overwrite.
          </p>
        );
        const previewHtml = `${conflictNote}${renderDjot(content, {})}`;
        renderEditor(res, {
          slug,
          content,
          message,
          visibility,
          previewHtml,
          baseSha: currentFingerprint,
          statusCode: 409,
        });
        return;
      }

      if (isEmpty) {
        if (slug === 'index') {
          renderEditor(res, {
            slug,
            content,
            message,
            visibility,
            previewHtml: String(<p className='no'>The wiki home page cannot be deleted.</p>),
            baseSha: currentFingerprint,
            statusCode: 400,
          });
          return;
        }
        await wiki.deletePage(slug, login, message);
        redirect(res, '/wiki/pages', 303);
        return;
      }

      await wiki.savePage(slug, content, login, message, visibility);
      redirect(res, slug === 'index' ? '/wiki' : `/wiki/${encodeSlug(slug)}`, 303);
    } catch (err: any) {
      const status = err?.status ?? 500;
      console.error('Error saving wiki page:', err);
      sendError(res, status);
    }
  };

  const handleHistorySlug = async (
    req: http.IncomingMessage & {originalUrl?: string},
    res: http.ServerResponse,
    rawSlug: string
  ) => {
    try {
      const slug = resolveOrRedirect(res, rawSlug, '/history');
      if (!slug) return;
      const currentVis = wiki.getPageVisibility(slug);
      if (!requireReadAuth(req, res, currentVis)) return;
      const encoded = encodeSlug(slug);
      const revisions = await wiki.getHistory(slug);
      const table = revisions.length ? (
        <>
          <util.PaginatedTable
            head={(
              <tr>
                <th>Date</th>
                <th>Revision</th>
                <th>Author</th>
                <th>Summary</th>
              </tr>
            )}
            pager={{
              id: 'wiki-history-pager',
              label: 'Revision history pagination',
              total: revisions.length,
              singular: 'revision',
              plural: 'revisions',
            }}
          >
            {revisions.map((rev, idx) => {
              const revUrl = `/wiki/${encoded}/${rev.sha}`;
              const ghUrl = `https://github.com/${encodeURIComponent(rev.author)}`;
              const displayAuthor = wiki.formatAuthor(rev.author);
              return (
                <tr className={idx >= util.TABLE_PAGE_SIZE ? 'hide' : undefined}>
                  <td className='wiki-meta'>
                    <util.Time epoch={rev.timestamp} format='date' />
                  </td>
                  <td>
                    {rev.deleted
                      ? <code>{rev.shortSha}</code>
                      : <code><a href={revUrl}>{rev.shortSha}</a></code>}{' '}
                    (<a href={`${revUrl}?diff=1`}>diff</a>)
                  </td>
                  <td>
                    <a href={ghUrl} className='subtle'>{displayAuthor}</a>
                  </td>
                  <td>{rev.subject}</td>
                </tr>
              );
            })}
          </util.PaginatedTable>
          {renderClientScript('client-pager')}
        </>
      ) : (
        <p>No history for this page yet.</p>
      );
      const displayTitle = wiki.getProjectPage(slug)?.name ?? formatTitle(slug);
      const heading = `History — ${displayTitle}`;
      const loggedIn = Boolean(getEffectiveUser(req) || wiki.auth.getSession(req));
      const isPublic = currentVis === 'public' && !loggedIn;
      sendWikiHtml(req, res, renderPage({
        title: heading,
        heading,
        path: `/wiki/${encoded}/history/`,
        nav: wikiNav(
          slug,
          'history',
          loggedIn,
          logoutReturnTo(`/wiki/${encoded}/history`, currentVis),
          canShowEdit(slug, req, loggedIn)
        ),
        content: table,
      }), isPublic);
    } catch (err) {
      console.error('Error rendering wiki history:', err);
      if (!res.headersSent) sendError(res, 500);
    }
  };

  const handleRevisionSlug = async (
    req: http.IncomingMessage & {originalUrl?: string; query: Record<string, unknown>},
    res: http.ServerResponse,
    rawSlug: string,
    rawSha: string | string[] | undefined
  ) => {
    try {
      const sha = typeof rawSha === 'string' ? rawSha : '';
      if (!isValidSlug(rawSlug) || !SHA_RE.test(sha)) {
        sendError(res, 404);
        return;
      }
      const showDiff = req.query.diff === '1';
      const slug = resolveOrRedirect(res, rawSlug, `/${sha}${showDiff ? '?diff=1' : ''}`);
      if (!slug) return;
      const currentVis = wiki.getPageVisibility(slug);
      if (!requireReadAuth(req, res, currentVis)) return;

      const isProject = wiki.isProjectPage(slug);
      const encoded = encodeSlug(slug);
      const displayTitle = wiki.getProjectPage(slug)?.name ?? formatTitle(slug);
      if (showDiff) {
        const [revRecord, parentRecord, diff] = await Promise.all([
          wiki.getRevisionRecord(slug, sha),
          wiki.getRevisionRecord(slug, sha, true),
          wiki.getRevisionDiff(slug, sha),
        ]);
        const revVis: PageVisibility | undefined = revRecord
          ? (isProject
            ? (revRecord.visibility ?? 'developers')
            : (revRecord.visibility === 'developers' || revRecord.visibility === 'discord'
              ? revRecord.visibility
              : undefined))
          : undefined;
        const parentVis: PageVisibility | undefined = parentRecord
          ? (isProject
            ? (parentRecord.visibility ?? 'developers')
            : (parentRecord.visibility === 'developers' || parentRecord.visibility === 'discord'
              ? parentRecord.visibility
              : undefined))
          : undefined;
        const diffVis = stricterVisibility(revVis ?? 'public', parentVis);
        const effectiveVis = stricterVisibility(currentVis, diffVis);
        if (!requireReadAuth(req, res, effectiveVis)) return;

        if (diff === undefined) {
          sendError(res, 404);
          return;
        }
        const heading = `${displayTitle} @ ${sha.slice(0, 7)}`;
        const loggedIn = Boolean(getEffectiveUser(req) || wiki.auth.getSession(req));
        const isPublic = effectiveVis === 'public' && !loggedIn;
        sendWikiHtml(req, res, renderPage({
          title: heading,
          heading,
          path: `/wiki/${encoded}/${sha}/`,
          nav: wikiNav(
            slug,
            'history',
            loggedIn,
            logoutReturnTo(`/wiki/${encoded}/${sha}?diff=1`, effectiveVis),
            canShowEdit(slug, req, loggedIn)
          ),
          content: (
            <>
              {revRecord && (
                <p className='wiki-meta'>
                  <a href={`/wiki/${encoded}/${sha}`}>View snapshot</a>
                </p>
              )}
              <figure className='code'>
                <pre><code>{util.raw(renderSafeCode(diff, 'diff'))}</code></pre>
              </figure>
            </>
          ),
        }), isPublic);
        return;
      }

      const revRecord = await wiki.getRevisionRecord(slug, sha);
      const revVis: PageVisibility | undefined = revRecord
        ? (isProject
          ? (revRecord.visibility ?? 'developers')
          : (revRecord.visibility === 'developers' || revRecord.visibility === 'discord'
            ? revRecord.visibility
            : undefined))
        : undefined;
      if (!revRecord) {
        sendError(res, 404);
        return;
      }
      const effectiveVis = stricterVisibility(currentVis, revVis);
      if (!requireReadAuth(req, res, effectiveVis)) return;
      const rawText = revRecord.content;
      const meta: {title?: string; summary?: string} = {};
      const html = renderDjot(rawText, meta);
      const heading = `${meta.title ?? displayTitle} @ ${sha.slice(0, 7)}`;
      const loggedIn = Boolean(getEffectiveUser(req) || wiki.auth.getSession(req));
      const isPublic = effectiveVis === 'public' && !loggedIn;
      sendWikiHtml(req, res, renderPage({
        title: heading,
        heading,
        path: `/wiki/${encoded}/${sha}/`,
        nav: wikiNav(
          slug,
          'history',
          loggedIn,
          logoutReturnTo(`/wiki/${encoded}/${sha}`, effectiveVis),
          canShowEdit(slug, req, loggedIn)
        ),
        content: (
          <>
            <p className='wiki-meta'>
              <a href={`/wiki/${encoded}/${sha}?diff=1`}>View diff</a>
            </p>
            <div className='wiki-content'>{util.raw(html)}</div>
          </>
        ),
      }), isPublic);
    } catch (err) {
      console.error('Error rendering wiki revision:', err);
      if (!res.headersSent) sendError(res, 500);
    }
  };

  app.get('/wiki/projects/:page/edit', (req, res) =>
    renderEditSlug(req, res, projectSlugParam(req.params.page)));
  app.get('/wiki/projects/:page/history', (req, res) =>
    handleHistorySlug(req, res, projectSlugParam(req.params.page)));
  app.get('/wiki/projects/:page/:sha', (req, res) =>
    handleRevisionSlug(req, res, projectSlugParam(req.params.page), req.params.sha));
  app.get('/wiki/projects/:page', (req, res) =>
    renderPageSlug(req, res, projectSlugParam(req.params.page)));
  app.post('/wiki/projects/:page', (req, res) =>
    handlePostSlug(req, res, projectSlugParam(req.params.page)));

  app.get('/wiki/:page/edit', (req, res) =>
    renderEditSlug(req, res, generalSlugParam(req.params.page)));
  app.get('/wiki/:page/history', (req, res) =>
    handleHistorySlug(req, res, generalSlugParam(req.params.page)));
  app.get('/wiki/:page/:sha', (req, res) =>
    handleRevisionSlug(req, res, generalSlugParam(req.params.page), req.params.sha));
  app.get('/wiki/:page', (req, res) =>
    renderPageSlug(req, res, generalSlugParam(req.params.page)));
  app.post('/wiki/:page', (req, res) =>
    handlePostSlug(req, res, generalSlugParam(req.params.page)));

  return wiki;
}
