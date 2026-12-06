// Nightly Reddit RSS relay run from `arena/scripts/maintenance.sh` on the arena Mac mini.
// Fetches public r/Stunfisk and r/VGC RSS search feeds over the residential IP (since Reddit
// blocks datacenter IPs) and relays extracted pokepast.es links to `POST /api/arena/reddit-feed`.

export interface RedditFeedEntry {
  source: string;
  fallback: string;
  title: string;
  link: string;
  date?: string;
  pasteIds: string[];
}

const QUERIES = [
  {sub: 'stunfisk', source: 'r/Stunfisk', q: 'pokepast.es', sort: 'new', fallback: 'gen9ou'},
  {sub: 'stunfisk', source: 'r/Stunfisk', q: 'pokepast.es', sort: 'top', fallback: 'gen9ou'},
  {
    sub: 'stunfisk',
    source: 'r/Stunfisk',
    q: 'pokepast.es',
    sort: 'relevance',
    fallback: 'gen9ou',
  },
  {sub: 'stunfisk', source: 'r/Stunfisk', q: 'pokepast.es+OU', sort: 'top', fallback: 'gen9ou'},
  {sub: 'stunfisk', source: 'r/Stunfisk', q: 'pokepast.es+peak', sort: 'top', fallback: 'gen9ou'},
  {
    sub: 'stunfisk',
    source: 'r/Stunfisk',
    q: 'Team+Bazaar+Tuesday',
    sort: 'new',
    fallback: 'gen9ou',
  },
  {sub: 'VGC', source: 'r/VGC', q: 'pokepast.es', sort: 'new', fallback: 'gen9vgc2025regi'},
  {sub: 'VGC', source: 'r/VGC', q: 'pokepast.es', sort: 'top', fallback: 'gen9vgc2025regi'},
  {sub: 'VGC', source: 'r/VGC', q: 'pokepast.es', sort: 'relevance', fallback: 'gen9vgc2025regi'},
] as const;

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

export function extractPokepasteIds(text: string): string[] {
  const pasteIds = new Set<string>();
  for (const m of text.matchAll(/https?:\/\/pokepast\.es\/([0-9a-f]{16})/gi)) {
    pasteIds.add(m[1].toLowerCase());
  }
  return [...pasteIds];
}

export function resolveRedditCommentRssUrl(link: string): string | undefined {
  try {
    const parsed = new URL(link);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'www.reddit.com') return undefined;
    const trimmedPath = parsed.pathname.replace(/\/+$/, '');
    if (!trimmedPath) return undefined;
    return `${parsed.origin}${trimmedPath}.rss`;
  } catch {
    return undefined;
  }
}

export function parseRedditRssEntries(
  xml: string,
  source: string,
  fallback: string
): RedditFeedEntry[] {
  const out: RedditFeedEntry[] = [];
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const entryXml = m[1];
    const title =
      /<title>([\s\S]*?)<\/title>/.exec(entryXml)?.[1]
        ?.replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"') ?? '';
    const link = /<link href="([^"]+)"/.exec(entryXml)?.[1] ?? '';
    const date =
      /<published>([^<]+)<\/published>/.exec(entryXml)?.[1] ??
      /<updated>([^<]+)<\/updated>/.exec(entryXml)?.[1];
    const contentHtml = /<content[^>]*>([\s\S]*?)<\/content>/.exec(entryXml)?.[1] ?? '';
    const decoded = contentHtml
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&');

    out.push({
      source,
      fallback,
      title,
      link,
      ...(date ? {date} : {}),
      pasteIds: extractPokepasteIds(`${title} ${decoded}`),
    });
  }
  return out;
}

const sleep = (millis: number) => new Promise(resolve => setTimeout(resolve, millis));

async function fetchRss(url: string): Promise<string | undefined> {
  try {
    const res = await fetch(url, {
      headers: {'User-Agent': USER_AGENT},
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return undefined;
    }
    return await res.text();
  } catch {
    return undefined;
  }
}

export async function postRedditFeed(
  baseUrl: string,
  secret: string,
  entries: readonly RedditFeedEntry[]
): Promise<boolean> {
  if (!entries.length) {
    console.warn('reddit-feed: no entries fetched; preserving existing reddit-feed.json');
    return false;
  }
  const res = await fetch(`${baseUrl}/api/arena/reddit-feed`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({fetchedAt: new Date().toISOString(), entries}),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.error(`reddit-feed upload failed (${res.status}): ${errText}`);
    return false;
  }
  return true;
}

async function main() {
  const secret = (process.env.ARENA_SECRET || '').trim();
  if (!secret) return;
  const baseUrl = (process.env.ARENA_SERVER_URL || 'http://127.0.0.1:1234').replace(/\/+$/, '');

  const byKey = new Map<string, RedditFeedEntry>();
  let bazaarCommentFetches = 0;

  for (let i = 0; i < QUERIES.length; i++) {
    if (i > 0) await sleep(5000);
    const {sub, source, q, sort, fallback} = QUERIES[i];
    const rssUrl =
      `https://www.reddit.com/r/${sub}/search.rss?q=${q}&restrict_sr=on&sort=${sort}&limit=100`;
    const xml = await fetchRss(rssUrl);
    if (!xml) continue;

    for (const entry of parseRedditRssEntries(xml, source, fallback)) {
      const pasteSet = new Set(entry.pasteIds);
      const commentRssUrl = /Team Bazaar Tuesday/i.test(entry.title)
        ? resolveRedditCommentRssUrl(entry.link)
        : undefined;
      if (commentRssUrl && bazaarCommentFetches < 5) {
        bazaarCommentFetches++;
        await sleep(5000);
        const commentXml = await fetchRss(commentRssUrl);
        if (commentXml) {
          for (const id of extractPokepasteIds(commentXml)) pasteSet.add(id);
        }
      }
      if (!pasteSet.size) continue;

      const key = entry.link || `${source}:${entry.title}:${[...pasteSet].join(',')}`;
      const existing = byKey.get(key);
      if (existing) {
        for (const id of pasteSet) {
          if (!existing.pasteIds.includes(id)) existing.pasteIds.push(id);
        }
      } else {
        byKey.set(key, {...entry, pasteIds: [...pasteSet]});
      }
    }
  }

  await postRedditFeed(baseUrl, secret, [...byKey.values()]);
}

if (require.main === module) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
  });
}
