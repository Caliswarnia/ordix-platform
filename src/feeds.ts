// Blog feeds to drafts (053): a client's RSS or Atom feed is checked hourly and each new item becomes a Social
// draft for the team to review, edit and schedule (or Add to queue). Nothing is published by itself.
//   feeds(m, clientId)              the client's feeds                                  social: view
//   addFeed(m, clientId, b)         { url, networks, page_id }: read it once, mark current items seen   social: edit
//   removeFeed(m, id)               turn it off (kept for the audit log)                social: edit
//   checkNow(m, id)                 check it now                                        social: edit
//   runFeeds()                      hourly: feeds not checked for 55 minutes, up to 50 a run
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { USER_AGENT, isPublicHost, decode, type CrawlOptions } from './crawl.ts';

type Member = SignedIn & { workspace: Workspace };
export interface FeedItem { id: string; title: string; link: string; summary: string; image: string; date: string }
interface Feed { id: string; agency_id: string; client_id: string; url: string; title: string; networks: string[]; page_id: string; active: boolean; seen: string[]; drafts: number; last_checked_at: string | null; last_error: string | null }

const NETWORKS = ['facebook', 'instagram', 'x', 'linkedin', 'google', 'threads', 'bluesky'];
export const FEEDS_MAX = 10;          // per client
const NEW_PER_CHECK = 5;              // drafts made from one feed per check
const SEEN_KEEP = 300;

const tag = (xml: string, name: string) => {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(xml);
  return m ? m[1].replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1') : '';
};
const attr = (el: string, name: string) => new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(el)?.slice(2).find(v => v != null) ?? '';
const text = (html: string) => decode(decode(html).replace(/<[^>]+>/g, ' '));
const https = (u: string) => (/^https:\/\/\S+$/.test(u) ? u : '');

/** The feed's title and items (RSS 2.0, RSS 1.0 or Atom), newest first as the feed lists them. */
export function parseFeed(xml: string): { title: string; items: FeedItem[] } {
  const isAtom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml);
  const blocks = xml.match(isAtom ? /<entry[\s>][\s\S]*?<\/entry>/gi : /<item[\s>][\s\S]*?<\/item>/gi) ?? [];
  const first = xml.search(isAtom ? /<entry[\s>]/i : /<item[\s>]/i), head = first > 0 ? xml.slice(0, first) : xml;
  const items = blocks.slice(0, 50).map(b => {
    let link = '';
    if (isAtom) {
      const links = b.match(/<link\b[^>]*>/gi) ?? [];
      const alt = links.find(l => !attr(l, 'rel') || attr(l, 'rel') === 'alternate') ?? links[0] ?? '';
      link = attr(alt, 'href');
    } else link = decode(tag(b, 'link')) || attr(/<link\b[^>]*>/i.exec(b)?.[0] ?? '', 'href');
    const media = /<(?:media:content|media:thumbnail|enclosure)\b[^>]*>/gi;
    let image = '';
    for (const el of b.match(media) ?? []) {
      const u = attr(el, 'url'), t = attr(el, 'type'), medium = attr(el, 'medium');
      if (u && (/^image\//i.test(t) || medium === 'image' || /media:thumbnail/i.test(el) || /\.(jpe?g|png)(\?|$)/i.test(u))) { image = decode(u); break; }
    }
    if (!image) { const img = /<img\b[^>]*>/i.exec(decode(tag(b, 'content:encoded') || tag(b, 'description') || tag(b, 'content') || tag(b, 'summary'))); if (img) image = attr(img[0], 'src'); }
    const summary = text(tag(b, 'description') || tag(b, 'summary') || tag(b, 'content') || tag(b, 'content:encoded'));
    const id = decode(tag(b, 'guid') || tag(b, 'id')) || link;
    return { id: id.slice(0, 500), title: text(tag(b, 'title')).slice(0, 300), link: https(link.trim()), summary, image: https(image.trim()), date: decode(tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated') || tag(b, 'dc:date')) };
  }).filter(i => i.id && (i.title || i.link));
  return { title: text(tag(head, 'title')).slice(0, 200), items };
}

/** The draft text for an item: title, then up to about 280 characters of its summary, cut at a word. */
export function draftText(i: FeedItem): string {
  let s = i.summary;
  if (s.toLowerCase().startsWith(i.title.toLowerCase())) s = s.slice(i.title.length).trim();
  if (s.length > 280) s = s.slice(0, 280).replace(/\s+\S*$/, '') + '…';
  return [i.title, s].filter(Boolean).join('\n\n').slice(0, 2000);
}

export function createFeeds(o: { db: DbConfig; crawl?: CrawlOptions }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const can = (m: Member, clientId: string, level: 'view' | 'edit') =>
    as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', :'l'));`, { c: clientId, l: level });

  /** Reads a feed: public hosts only, up to 3 redirects, 2 MB, 15 seconds. */
  async function read(url: string): Promise<{ title: string; items: FeedItem[] }> {
    const f = o.crawl?.fetchFn ?? ((u: string, i: unknown) => fetch(u, { ...(i as RequestInit), redirect: 'manual' }) as never);
    let u: URL; try { u = new URL(url); } catch { throw new AuthError(400, 'Enter the feed’s full address, like https://example.com/feed'); }
    for (let hop = 0; ; hop++) {
      if (!/^https?:$/.test(u.protocol) || u.port || u.username) throw new AuthError(400, 'Feeds must be plain http or https addresses');
      if (!(await (o.crawl?.checkHost ?? isPublicHost)(u.hostname))) throw new AuthError(400, 'That address isn’t on the public internet');
      let r: Response;
      try { r = await f(u.toString(), { headers: { 'user-agent': USER_AGENT, accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5' }, signal: AbortSignal.timeout(15_000) } as never) as unknown as Response; }
      catch { throw new AuthError(502, 'The feed didn’t answer. Check the address and try again.'); }
      if (r.status >= 300 && r.status < 400 && hop < 3) { const loc = r.headers?.get?.('location'); if (!loc) throw new AuthError(502, 'The feed redirects without an address'); u = new URL(loc, u); continue; }
      if (!r.ok) throw new AuthError(502, `The feed answered ${r.status}`);
      const body = await r.text();
      if (body.length > 2e6) throw new AuthError(502, 'That feed is too large (over 2 MB)');
      if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(body)) throw new AuthError(400, /<html[\s>]/i.test(body) ? 'That’s a web page, not a feed. Try adding /feed or /rss to the address (WordPress: /feed).' : 'That address isn’t an RSS or Atom feed');
      return parseFeed(body);
    }
  }

  function feeds(m: Member, clientId: string) {
    if (!can(m, clientId, 'view')) throw new AuthError(403, 'Your role doesn’t include social for this client');
    return { feeds: as<unknown[]>(m, `SELECT coalesce(json_agg(json_build_object('id', id, 'url', url, 'title', title, 'networks', networks, 'page_id', page_id,
        'drafts', drafts, 'last_checked_at', last_checked_at, 'last_error', last_error, 'created_by', created_by, 'created_at', created_at) ORDER BY created_at), '[]')
      FROM social_feeds WHERE client_id = :'c'::uuid AND active;`, { c: clientId }), max: FEEDS_MAX };
  }

  async function addFeed(m: Member, clientId: string, b: Record<string, unknown>) {
    if (!can(m, clientId, 'edit')) throw new AuthError(403, 'Your role doesn’t allow posting');
    const url = String(b.url ?? '').trim();
    if (!url || url.length > 500) throw new AuthError(400, 'Enter the feed’s address');
    const nets = [...new Set((Array.isArray(b.networks) ? b.networks : []).map(String).filter(n => NETWORKS.includes(n)))];
    if (!nets.length) throw new AuthError(400, 'Choose where the drafts will post');
    if (q<number>(`SELECT count(*) FROM social_feeds WHERE client_id = :'c'::uuid AND active;`, { c: clientId }) >= FEEDS_MAX) throw new AuthError(409, `Up to ${FEEDS_MAX} feeds a client`);
    if (q<number>(`SELECT count(*) FROM social_feeds WHERE client_id = :'c'::uuid AND active AND url = :'u';`, { c: clientId, u: url }) > 0) throw new AuthError(409, 'That feed is already added');
    const f = await read(url);
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO social_feeds (agency_id, client_id, url, title, networks, page_id, seen, last_checked_at, created_by)
      SELECT agency_id, id, :'u', :'t', :'n'::text[], :'p', :'s'::text[], now(), :'actor' FROM clients WHERE id = :'c'::uuid; COMMIT;`,
      { actor: m.email, c: clientId, u: url, t: f.title, n: `{${nets.join(',')}}`, p: String(b.page_id ?? '').slice(0, 40), s: pgArray(f.items.map(i => i.id).slice(0, SEEN_KEEP)) });
    return { ...feeds(m, clientId), found: f.items.length };
  }

  function feedFor(m: Member, id: string) {
    const f = as<Feed | null>(m, `SELECT to_json(f) FROM social_feeds f WHERE id = :'id'::uuid AND active;`, { id });
    if (!f) throw new AuthError(404, 'Feed not found');
    if (!can(m, f.client_id, 'edit')) throw new AuthError(403, 'Your role doesn’t allow posting');
    return f;
  }
  function removeFeed(m: Member, id: string) {
    const f = feedFor(m, id);
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      UPDATE social_feeds SET active = false WHERE id = :'id'::uuid; COMMIT;`, { actor: m.email, id });
    return feeds(m, f.client_id);
  }
  async function checkNow(m: Member, id: string) {
    const f = feedFor(m, id);
    const made = await check(q<Feed>(`SELECT to_json(f) FROM social_feeds f WHERE id = :'id'::uuid;`, { id: f.id }));
    return { ...feeds(m, f.client_id), made };
  }

  /** Reads one feed and turns up to 5 unseen items (oldest first) into drafts. Returns how many drafts were made. */
  async function check(f: Feed): Promise<number> {
    let items: FeedItem[];
    try { items = (await read(f.url)).items; }
    catch (e) {
      q(`UPDATE social_feeds SET last_checked_at = now(), last_error = :'e' WHERE id = :'id'::uuid;`, { id: f.id, e: String((e as Error).message).slice(0, 300) });
      return 0;
    }
    const seen = new Set(f.seen);
    const unseen = items.filter(i => !seen.has(i.id));                // newest first, as the feed lists them
    const fresh = unseen.slice(-NEW_PER_CHECK).reverse();            // the oldest 5, oldest first
    for (const i of fresh) {
      q(`BEGIN; SELECT set_config('app.actor', 'system:feeds', true) \\g /dev/null
        INSERT INTO social_posts (agency_id, client_id, page_id, networks, message, link_url, image_url, created_by)
        VALUES (:'a'::uuid, :'c'::uuid, :'p', :'n'::text[], :'msg', :'link', :'img', 'system:feeds'); COMMIT;`,
        { a: f.agency_id, c: f.client_id, p: f.page_id, n: `{${f.networks.join(',')}}`, msg: draftText(i), link: i.link, img: i.image });
    }
    const keep = [...items.map(i => i.id), ...f.seen].filter((v, k, a) => a.indexOf(v) === k).slice(0, SEEN_KEEP);
    // Newer items beyond the 5 made this time stay unseen, so the next check picks them up in order.
    const skipped = new Set(unseen.slice(0, -NEW_PER_CHECK).map(i => i.id));
    q(`UPDATE social_feeds SET seen = :'s'::text[], drafts = drafts + :'n'::int, last_checked_at = now(), last_error = NULL WHERE id = :'id'::uuid;`,
      { id: f.id, s: pgArray(keep.filter(v => !skipped.has(v))), n: String(fresh.length) });
    return fresh.length;
  }

  async function runFeeds(): Promise<number> {
    const due = q<Feed[]>(`SELECT coalesce(json_agg(to_json(f)), '[]') FROM (SELECT * FROM social_feeds WHERE active AND agency_may_act(agency_id)
      AND (last_checked_at IS NULL OR last_checked_at < now() - interval '55 minutes') ORDER BY last_checked_at NULLS FIRST LIMIT 50) f;`) ?? [];
    let made = 0;
    for (const f of due) made += await check(f);
    return made;
  }

  return { feeds, addFeed, removeFeed, checkNow, runFeeds, read };
}
export type Feeds = ReturnType<typeof createFeeds>;

/** A Postgres text[] literal. */
function pgArray(a: string[]): string {
  return `{${a.map(v => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`;
}
