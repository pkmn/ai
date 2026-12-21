import * as djot from '@djot/djot';
import hljs from 'highlight.js';
import katex from 'katex';

import * as util from '../../static/util';

export const SHA_RE = /^[0-9a-f]{7,40}$/;
export const PROJECTS_PREFIX = 'projects/';
export const RESERVED_SLUGS = new Set(['pages', 'edit', 'history', 'projects']);

// Three-tier read visibility for registered project wiki pages (`{% visibility: ... %}` header):
//   - `developers` (default for project pages): readable only by registered Arena developers
//   - `discord`: readable by developers and verified pkmn.ai Discord guild members
//   - `public` (always used for general non-project pages): readable by everyone
export type PageVisibility = 'developers' | 'discord' | 'public';
export const VISIBILITIES = new Set<PageVisibility>(['developers', 'discord', 'public']);
const VISIBILITY = /^\{%\s*visibility:\s*(developers|discord|public)\s*%\}\r?\n?/;

export function isProjectNamespace(slug: string): boolean {
  return slug.startsWith(PROJECTS_PREFIX);
}

export function normalizeDecodedSegment(text: string): string {
  return text.normalize('NFC').trim().replace(/[\s_]+/g, '_');
}

export function normalizeDecodedSlug(text: string): string {
  const trimmed = text.normalize('NFC').trim();
  const match = /^projects\/(.*)$/i.exec(trimmed);
  if (match) {
    const rest = normalizeDecodedSegment(match[1]);
    return rest ? `${PROJECTS_PREFIX}${rest}` : '';
  }
  return normalizeDecodedSegment(trimmed);
}

export function normalizeSlug(rawText: string): string {
  try {
    return normalizeDecodedSlug(decodeURIComponent(rawText));
  } catch {
    return '';
  }
}

export function isValidSegment(seg: string, reserved?: ReadonlySet<string>): boolean {
  if (!seg || seg.length > 200) return false;
  if (seg.startsWith('.') || seg.includes('..')) return false;
  // eslint-disable-next-line no-control-regex
  if (/[/\\<>:"|?*%\x00-\x1f\x7f]/.test(seg)) return false;
  return !reserved?.has(seg.toLowerCase());
}

export function isValidSlug(slug: string): boolean {
  if (isProjectNamespace(slug)) {
    return isValidSegment(slug.slice(PROJECTS_PREFIX.length));
  }
  return isValidSegment(slug, RESERVED_SLUGS);
}

export function formatTitle(slug: string): string {
  if (slug === 'index') return 'Wiki';
  const base = isProjectNamespace(slug) ? slug.slice(PROJECTS_PREFIX.length) : slug;
  const spaced = base.replace(/_/g, ' ');
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : spaced;
}

export function encodeSlug(slug: string): string {
  if (isProjectNamespace(slug)) {
    return `${PROJECTS_PREFIX}${encodeURIComponent(slug.slice(PROJECTS_PREFIX.length))}`;
  }
  return encodeURIComponent(slug);
}

export function parsePageContent(rawText: string): {content: string; visibility?: PageVisibility} {
  const m = VISIBILITY.exec(rawText);
  if (!m) return {content: rawText};
  return {
    visibility: m[1] as PageVisibility,
    content: rawText.slice(m[0].length),
  };
}

export function serializePageContent(rawContent: string, visibility?: PageVisibility): string {
  const stripped = parsePageContent(rawContent.replace(/\r\n/g, '\n')).content;
  const body = stripped.endsWith('\n') ? stripped : `${stripped}\n`;
  return visibility ? `{% visibility: ${visibility} %}\n${body}` : body;
}

// All registered `arena.owners` in `static/projects.yml` are intentionally granted wiki access
// regardless of whether `arena.qualified` is true (`qualified` only gates ladder competition).

const SMART_PUNCTUATION: Record<djot.SmartPunctuationType, string> = {
  left_single_quote: '\u2018',
  right_single_quote: '\u2019',
  left_double_quote: '\u201c',
  right_double_quote: '\u201d',
  ellipses: '\u2026',
  em_dash: '\u2014',
  en_dash: '\u2013',
};

function decodeHtmlEntities(rawText: string): string {
  return rawText
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '\ufffd';
    })
    .replace(/&#([0-9]+);?/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '\ufffd';
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n');
}

function resolveWikiHref(rawHref: string | undefined): string {
  if (!rawHref) return '#';
  const trimmed = rawHref.trim();
  if (!trimmed) return '#';
  // eslint-disable-next-line no-control-regex
  const decoded = decodeHtmlEntities(trimmed).replace(/[\x00-\x20]+/g, '');
  if (!decoded || decoded.includes('\ufffd')) return '#';
  if (decoded.startsWith('#')) return trimmed;
  if (decoded.startsWith('/')) {
    return decoded.startsWith('//') || decoded.startsWith('/\\') || trimmed.includes('\\')
      ? '#'
      : trimmed;
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(decoded);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    return (scheme === 'https' || scheme === 'http') && /^https?:\/\//i.test(trimmed)
      ? trimmed
      : '#';
  }
  if (decoded.includes(':')) return '#';
  const [p, hash] = trimmed.split('#');
  const clean = normalizeSlug(p.replace(/\.dj$/, ''));
  if (!clean) return hash ? `#${hash}` : '#';
  return `/wiki/${encodeSlug(clean)}${hash ? `#${hash}` : ''}`;
}

// Deliberately excludes `camo.githubusercontent.com` (open image proxy) and
// `private-user-images.githubusercontent.com` (5-minute expiring JWT URLs copied from GitHub's
// rendered DOM; authors should link the permanent `github.com/user-attachments/assets/...` URL).
const ALLOWED_IMAGE_HOSTS = new Map<string, RegExp | true>([
  ['avatars.githubusercontent.com', true],
  ['gist.githubusercontent.com', true],
  ['media.githubusercontent.com', true],
  ['raw.githubusercontent.com', true],
  ['user-images.githubusercontent.com', true],
  ['github.com', /^\/(?:user-attachments|[^/]+\/[^/]+)\/assets\//],
]);

function resolveImageSrc(rawSrc: string | undefined): string | undefined {
  if (!rawSrc) return undefined;
  const trimmed = rawSrc.trim();
  if (!trimmed) return undefined;
  // eslint-disable-next-line no-control-regex
  const decoded = decodeHtmlEntities(trimmed).replace(/[\x00-\x20]+/g, '');
  if (!decoded || decoded.includes('\ufffd')) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' || parsed.port !== '' || parsed.username || parsed.password) {
    return undefined;
  }
  const rule = ALLOWED_IMAGE_HOSTS.get(parsed.hostname.toLowerCase());
  if (rule === true || rule?.test(parsed.pathname)) return parsed.href;
  return undefined;
}

const MAX_AST_DEPTH = 64;

function extractPlainText(node: djot.AstNode): string {
  const parts: string[] = [];
  const walk = (cur: djot.AstNode, depth: number) => {
    if (depth > MAX_AST_DEPTH) return;
    if ('text' in cur) {
      parts.push(cur.text);
    } else if (cur.tag === 'soft_break' || cur.tag === 'hard_break') {
      parts.push('\n');
    } else if ('children' in cur) {
      for (const child of cur.children) walk(child, depth + 1);
    }
  };
  walk(node, 0);
  return parts.join('');
}

const INLINE_MARKUP_RE = /[*_`[{$<~^"'-]|\\/;

// Scans lines outside fenced code blocks for the first level-1 ATX heading without parsing the
// entire document AST (only invoking `djot.parse` on that single heading line when it contains
// inline Djot markup).
export function extractTopHeadingTitle(body: string): string | undefined {
  let fenceChar = '';
  let fenceLen = 0;
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trimEnd();
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      const len = fenceMatch[1].length;
      if (!fenceChar) {
        if (ch === '~' || !fenceMatch[2].includes('`')) {
          fenceChar = ch;
          fenceLen = len;
        }
        continue;
      }
      if (ch === fenceChar && len >= fenceLen && fenceMatch[2].trim() === '') {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;
    const h1 = /^ {0,3}# +(.+?)\s*$/.exec(line);
    if (!h1) continue;
    const headingText = h1[1];
    if (!INLINE_MARKUP_RE.test(headingText)) {
      return headingText.trim() || undefined;
    }
    try {
      const doc = djot.parse(`# ${headingText}`);
      for (const child of doc.children) {
        if (child.tag === 'heading' && child.level === 1) {
          return extractPlainText(child).trim() || undefined;
        }
        if (child.tag === 'section') {
          const first = child.children.find(
            (c): c is djot.Heading => c.tag === 'heading' && c.level === 1
          );
          if (first) return extractPlainText(first).trim() || undefined;
        }
      }
    } catch {}
    return headingText.trim() || undefined;
  }
  return undefined;
}

function renderSafeMath(tex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(tex, {
      output: 'mathml',
      displayMode,
      trust: false,
      strict: 'ignore',
      throwOnError: true,
    });
  } catch {
    return String(<code>{tex}</code>);
  }
}

hljs.configure({classPrefix: 'hl-'});
// Avoid blocking the event loop synchronously on huge code blocks or `?diff=1` git diffs.
const MAX_HIGHLIGHT_CHARS = 64 * 1024;

export function renderSafeCode(source: string, lang?: string): string {
  const trimmed = source.trimEnd();
  if (!lang || trimmed.length > MAX_HIGHLIGHT_CHARS) return util.escapeHtml(trimmed);
  if (lang === 'console') {
    let cont = false;
    return trimmed.split('\n').map(line => {
      if (cont) {
        cont = line.endsWith('\\');
        return util.escapeHtml(line);
      }
      if (line.startsWith('$ ')) {
        cont = line.endsWith('\\');
        const prompt = String(<span className='hl-title function_'>$</span>);
        return `${prompt} ${util.escapeHtml(line.slice(2))}`;
      }
      if (line.startsWith('#')) return String(<span className='hl-comment'>{line}</span>);
      return String(<span className='hl-output'>{line}</span>);
    }).join('\n');
  }
  if (!hljs.getLanguage(lang)) return util.escapeHtml(trimmed);
  try {
    return hljs.highlight(trimmed, {language: lang, ignoreIllegals: true}).value;
  } catch {
    return util.escapeHtml(trimmed);
  }
}

// Locked-down rich-text Djot AST renderer for user-authored wiki pages:
//   - Drops all raw HTML (`raw_block`, `raw_inline`) and non-allowlisted `<img>` tags at the AST
//   - Allows `<img>` only for `https://` GitHub user-attachment and `*.githubusercontent.com` URLs
//   - Supports `::: aside` and `{title="..."}` captions, ignoring all other `{...}` attributes
//   - Allows only `https://`, `http://`, `/...`, `#...`, and relative wiki links on `<a>`
//   - Escapes all text and syntax-highlighted code blocks with no post-hoc regex sanitizer
export function renderDjot(rawText: string, save?: {title?: string; summary?: string}): string {
  const {content} = parsePageContent(rawText);
  const doc = djot.parse(content);
  const usedIds = new Set<string>();
  const nextIdIndex = new Map<string, number>();
  const footnoteOrder: string[] = [];
  const footnoteIndex = new Map<string, number>();

  const uniqueHeadingId = (text: string): string | undefined => {
    const base = util.slugify(text).toLowerCase();
    if (!base) return undefined;
    if (!usedIds.has(base)) {
      usedIds.add(base);
      nextIdIndex.set(base, 2);
      return base;
    }
    let n = nextIdIndex.get(base) ?? 2;
    let candidate = `${base}-${n}`;
    while (usedIds.has(candidate)) {
      n++;
      candidate = `${base}-${n}`;
    }
    usedIds.add(candidate);
    nextIdIndex.set(base, n + 1);
    return candidate;
  };

  const resolveNodeTarget = (node: djot.Link | djot.Image): string | undefined => {
    if (node.destination !== undefined) return node.destination;
    if (node.reference !== undefined) {
      const ref = doc.references[node.reference] ?? doc.autoReferences[node.reference];
      return ref?.destination;
    }
    return undefined;
  };

  const renderInlines = (nodes: djot.Inline[], depth = 0): string =>
    depth > MAX_AST_DEPTH ? '' : nodes.map(n => renderInline(n, depth)).join('');

  const renderInline = (node: djot.Inline, depth = 0): string => {
    if (depth > MAX_AST_DEPTH) return '';
    const nextDepth = depth + 1;
    switch (node.tag) {
      case 'str':
        return util.escapeHtml(node.text);
      case 'soft_break':
        return '\n';
      case 'hard_break':
        return '<br>\n';
      case 'non_breaking_space':
        return '&nbsp;';
      case 'smart_punctuation':
        return util.escapeHtml(SMART_PUNCTUATION[node.type] ?? node.text);
      case 'symb':
        return util.escapeHtml(`:${node.alias}:`);
      case 'verbatim':
        return String(<code>{node.text}</code>);
      case 'raw_inline':
        return '';
      case 'inline_math':
        return renderSafeMath(node.text, false);
      case 'display_math':
        return renderSafeMath(node.text, true);
      case 'url': {
        const href = resolveWikiHref(node.text);
        return String(<a href={href}>{node.text}</a>);
      }
      case 'email':
        return util.escapeHtml(node.text);
      case 'footnote_reference': {
        if (!doc.footnotes[node.text]) return util.escapeHtml(`[^${node.text}]`);
        let idx = footnoteIndex.get(node.text);
        if (idx === undefined) {
          footnoteOrder.push(node.text);
          idx = footnoteOrder.length;
          footnoteIndex.set(node.text, idx);
        }
        return String(<sup id={`fnref-${idx}`}><a href={`#fn-${idx}`}>{`[${idx}]`}</a></sup>);
      }
      case 'emph':
        return String(<em>{util.raw(renderInlines(node.children, nextDepth))}</em>);
      case 'strong':
        return String(<strong>{util.raw(renderInlines(node.children, nextDepth))}</strong>);
      case 'link':
        return String(
          <a href={resolveWikiHref(resolveNodeTarget(node))}>
            {util.raw(renderInlines(node.children, nextDepth))}
          </a>
        );
      case 'image': {
        const src = resolveImageSrc(resolveNodeTarget(node));
        if (!src) return renderInlines(node.children, nextDepth);
        const alt = extractPlainText(node);
        return String(<img src={src} alt={alt} loading='lazy' referrerpolicy='no-referrer' />);
      }
      case 'span':
        return renderInlines(node.children, nextDepth);
      case 'mark':
        return String(<mark>{util.raw(renderInlines(node.children, nextDepth))}</mark>);
      case 'superscript':
        return String(<sup>{util.raw(renderInlines(node.children, nextDepth))}</sup>);
      case 'subscript':
        return String(<sub>{util.raw(renderInlines(node.children, nextDepth))}</sub>);
      case 'insert':
        return String(<ins>{util.raw(renderInlines(node.children, nextDepth))}</ins>);
      case 'delete':
        return String(<del>{util.raw(renderInlines(node.children, nextDepth))}</del>);
      case 'double_quoted':
        return `\u201c${renderInlines(node.children, nextDepth)}\u201d`;
      case 'single_quoted':
        return `\u2018${renderInlines(node.children, nextDepth)}\u2019`;
    }
  };

  const renderSafeTitle = (rawTitle: string | undefined, depth: number): string => {
    const trimmed = rawTitle?.trim();
    if (!trimmed || depth > MAX_AST_DEPTH) return '';
    const parsed = djot.parse(trimmed);
    const paras = parsed.children.filter((b): b is djot.Para => b.tag === 'para');
    if (paras.length !== parsed.children.length) return util.escapeHtml(trimmed);
    return paras.map(p => renderInlines(p.children, depth + 1)).join(' ').trim();
  };

  const renderListItemBlocks = (blocks: djot.Block[], tight: boolean, depth: number): string => {
    if (tight) {
      if (blocks.length === 1 && blocks[0].tag === 'para') {
        return renderInlines(blocks[0].children, depth);
      }
      return `\n${blocks.map(b => (
        b.tag === 'para'
          ? `${renderInlines(b.children, depth + 1)}\n`
          : renderBlock(b, undefined, depth)
      )).join('')}`;
    }
    return `\n${renderBlocks(blocks, undefined, depth)}`;
  };

  const renderBlocks = (blocks: djot.Block[], sectionId?: string, depth = 0): string =>
    depth > MAX_AST_DEPTH ? '' : blocks.map(b => renderBlock(b, sectionId, depth)).join('');

  const renderBlock = (node: djot.Block, sectionId?: string, depth = 0): string => {
    if (depth > MAX_AST_DEPTH) return '';
    const nextDepth = depth + 1;
    switch (node.tag) {
      case 'para':
        if (save && !save.summary) save.summary = extractPlainText(node).trim();
        return `${String(<p>{util.raw(renderInlines(node.children, nextDepth))}</p>)}\n`;
      case 'heading': {
        if (node.level === 1 && save && save.title === undefined) {
          save.title = extractPlainText(node).trim();
          return '';
        }
        const level = Math.min(6, Math.max(2, node.level));
        const inner = util.raw(renderInlines(node.children, nextDepth));
        const anchorId = sectionId ?? uniqueHeadingId(extractPlainText(node));
        const headingChild = anchorId
          ? <a href={`#${anchorId}`} className='subtle'>{inner}</a>
          : inner;
        return `${String(h(`h${level}`, undefined, headingChild))}\n`;
      }
      case 'thematic_break':
        return '<hr>\n';
      case 'section': {
        const firstHeading = node.children.find(
          (c): c is djot.Heading => c.tag === 'heading'
        );
        if (firstHeading?.level === 1) {
          return renderBlocks(node.children, undefined, nextDepth);
        }
        const secId = firstHeading ? uniqueHeadingId(extractPlainText(firstHeading)) : undefined;
        const inner = renderBlocks(node.children, secId, nextDepth);
        return `${String(<section id={secId}>{util.raw(`\n${inner}`)}</section>)}\n`;
      }
      case 'div': {
        const classes = node.attributes?.class?.split(/\s+/) ?? [];
        if (classes.includes('aside')) {
          const title = renderSafeTitle(node.attributes?.title, nextDepth);
          const body = renderBlocks(node.children, undefined, nextDepth);
          return `${String(
            <aside>
              {title ? <div className='title'>{util.raw(title)}</div> : ''}
              {util.raw(`\n${body}`)}
            </aside>
          )}\n`;
        }
        return renderBlocks(node.children, undefined, nextDepth);
      }
      case 'code_block': {
        const title = renderSafeTitle(node.attributes?.title, nextDepth);
        return `${String(
          <figure className='code'>
            {title ? <figcaption className='title'>{util.raw(title)}</figcaption> : ''}
            <pre><code>{util.raw(renderSafeCode(node.text, node.lang))}</code></pre>
          </figure>
        )}\n`;
      }
      case 'raw_block':
        return '';
      case 'block_quote':
        return `${String(
          <figure className='blockquote'>
            <blockquote>
              {util.raw(`\n${renderBlocks(node.children, undefined, nextDepth)}`)}
            </blockquote>
          </figure>
        )}\n`;
      case 'bullet_list':
        return `${String(
          <ul>
            {util.raw(`\n${node.children.map(
              li => `${String(
                <li>{util.raw(renderListItemBlocks(li.children, node.tight, nextDepth))}</li>
              )}\n`
            ).join('')}`)}
          </ul>
        )}\n`;
      case 'ordered_list': {
        const start = node.start !== undefined && node.start !== 1
          ? Number(node.start)
          : undefined;
        return `${String(
          <ol start={start}>
            {util.raw(`\n${node.children.map(
              li => `${String(
                <li>{util.raw(renderListItemBlocks(li.children, node.tight, nextDepth))}</li>
              )}\n`
            ).join('')}`)}
          </ol>
        )}\n`;
      }
      case 'task_list':
        return `${String(
          <ul className='task-list'>
            {util.raw(`\n${node.children.map(li => {
              const checked = li.checkbox === 'checked';
              return `${String(
                <li>
                  <input type='checkbox' disabled={true} checked={checked} />{' '}
                  {util.raw(renderListItemBlocks(li.children, node.tight, nextDepth))}
                </li>
              )}\n`;
            }).join('')}`)}
          </ul>
        )}\n`;
      case 'definition_list':
        return `${String(
          <dl>
            {util.raw(`\n${node.children.map(item => {
              const dt = renderInlines(item.children[0].children, nextDepth);
              const dd = renderBlocks(item.children[1].children, undefined, nextDepth);
              return `${String(<dt>{util.raw(dt)}</dt>)}\n` +
                `${String(<dd>{util.raw(`\n${dd}`)}</dd>)}\n`;
            }).join('')}`)}
          </dl>
        )}\n`;
      case 'table': {
        const [caption, ...rows] = node.children;
        const captionHtml = caption.children.length
          ? `${String(<caption>{util.raw(renderInlines(caption.children, nextDepth))}</caption>)}\n`
          : '';
        const rowsHtml = rows.map(row => {
          const cells = row.children.map(cell => {
            const tag = cell.head ? 'th' : 'td';
            return String(h(tag, undefined, util.raw(renderInlines(cell.children, nextDepth))));
          }).join('');
          return `${String(<tr>{util.raw(cells)}</tr>)}\n`;
        }).join('');
        return `${String(
          <div className='table-wrap'>
            <table>{util.raw(`\n${captionHtml}${rowsHtml}`)}</table>
          </div>
        )}\n`;
      }
    }
  };

  let html = renderBlocks(doc.children);
  if (footnoteOrder.length > 0) {
    const items: string[] = [];
    for (let i = 0; i < footnoteOrder.length; i++) {
      const label = footnoteOrder[i];
      const fn = doc.footnotes[label];
      if (!fn) continue;
      const num = i + 1;
      items.push(
        `${String(
          <li id={`fn-${num}`}>
            {util.raw(`\n${renderBlocks(fn.children)}`)}
            <p>
              <a href={`#fnref-${num}`} className='fn-back' aria-label='Back to reference'>
                <svg viewBox='0 0 24 24' aria-hidden='true'>
                  <path d='M9 8L4 13l5 5M4 13h11a5 5 0 0 0 0-10h-2' />
                </svg>
              </a>
            </p>
          </li>
        )}\n`
      );
    }
    if (items.length > 0) {
      html += `${String(
        <section className='footnotes'>
          <hr />
          {util.raw(`\n<ol>\n${items.join('')}</ol>`)}
        </section>
      )}\n`;
    }
  }
  return html;
}

