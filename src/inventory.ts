// Content inventory (035, Ahrefs parity): every page of the client's site from the latest site health crawl, with
// its Search Console clicks (last 28 days vs the 28 before, and 90 days) and its sitemap date, flagged and given a
// suggested action; pages Search Console knows that the crawl didn't reach are listed too. Free: no paid pulls.
// The team records a decision per page (keep, update, expand, merge, redirect, remove) with a note.
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { Connections } from './connections.ts';
import { pathKey } from './crawl.ts';
import { bare } from './marketdata.ts';

type Member = SignedIn & { workspace: Workspace };
export const ACTIONS = ['keep', 'update', 'expand', 'merge', 'redirect', 'remove'] as const;
export type Flag = 'broken' | 'declining' | 'no_traffic' | 'outdated' | 'thin' | 'noindex' | 'canonical';
export interface PageIn { status: number | null; title: string; words: number | null; noindex: boolean; canonical: string; lastmod: string | null; key: string;
  gsc: { clicks: number; clicksPrev: number; clicks90: number; impressions90: number } | null }

/** What's wrong with a page and what to do about it. `searchConnected`: whether no-traffic can be judged. */
export function assess(p: PageIn, now: Date, searchConnected: boolean): { flags: Flag[]; suggest: typeof ACTIONS[number]; why: string } {
  const flags: Flag[] = [], live = p.status !== null && p.status < 400, g = p.gsc ?? { clicks: 0, clicksPrev: 0, clicks90: 0, impressions90: 0 };
  if (p.status !== null && p.status >= 400) flags.push('broken');
  if (p.noindex) flags.push('noindex');
  if (p.canonical && pathKey(p.canonical) && pathKey(p.canonical) !== p.key) flags.push('canonical');
  const indexable = live && !p.noindex && !flags.includes('canonical');
  if (g.clicksPrev >= 10 && g.clicks <= g.clicksPrev * 0.7) flags.push('declining');
  if (searchConnected && indexable && g.clicks90 === 0 && g.impressions90 < 10) flags.push('no_traffic');
  const year = now.getUTCFullYear(), old = p.lastmod ? Date.parse(p.lastmod) : NaN;
  const titleYears = [...p.title.matchAll(/\b(20\d{2})\b/g)].map(m => Number(m[1]));
  if (indexable && ((Number.isFinite(old) && now.getTime() - old > 365 * 86400000) || (titleYears.length && Math.max(...titleYears) < year))) flags.push('outdated');
  if (indexable && p.words !== null && p.words < 300) flags.push('thin');
  const has = (f: Flag) => flags.includes(f);
  if (has('broken')) return { flags, suggest: g.clicks90 > 0 ? 'redirect' : 'remove', why: g.clicks90 > 0 ? 'Broken but still gets search clicks: redirect it to the closest live page' : 'Broken: fix it, or remove links to it' };
  if (has('noindex') || has('canonical')) return { flags, suggest: 'keep', why: has('noindex') ? 'Kept out of Google on purpose (noindex): check that’s intended' : 'Points Google to another page (canonical): check that’s intended' };
  if (has('no_traffic') && has('thin')) return { flags, suggest: 'merge', why: 'Short and no search visits in 90 days: merge it into a stronger page, or remove it' };
  if (has('declining')) return { flags, suggest: 'update', why: `Clicks fell from ${g.clicksPrev} to ${g.clicks} (28 days): refresh it and check what now outranks it` };
  if (has('no_traffic')) return { flags, suggest: 'update', why: 'No search visits in 90 days: retarget it at a keyword people search, or merge it' };
  if (has('outdated')) return { flags, suggest: 'update', why: titleYears.length && Math.max(...titleYears) < year ? `The title still says ${Math.max(...titleYears)}: update it` : 'Not updated in over a year (sitemap date)' };
  if (has('thin')) return { flags, suggest: 'expand', why: `Only ${p.words} words: add what searchers need` };
  return { flags, suggest: 'keep', why: '' };
}

export function createInventory(o: { db: DbConfig; connections: Connections; now?: () => Date }) {
  const now = o.now ?? (() => new Date());
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('seo', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include SEO for this client' : 'Your role doesn’t allow this');
  };

  async function overview(m: Member, clientId: string) {
    need(m, clientId, 'view');
    const domain = bare(q<string | null>(`SELECT to_json(domain) FROM clients WHERE id = :'c'::uuid;`, { c: clientId }) ?? '');
    const crawl = q<{ id: string; at: string; pages: { url: string; status: number; title: string; words: number; noindex: boolean; canonical: string; lastmod: string | null }[] } | null>(`
      SELECT json_build_object('id', s.id, 'at', s.finished_at, 'pages', (SELECT coalesce(json_agg(json_build_object('url', p.url, 'status', p.status, 'title', p.title, 'words', p.words,
        'noindex', p.noindex, 'canonical', p.canonical, 'lastmod', p.lastmod)), '[]') FROM crawl_pages p WHERE p.crawl_id = s.id))
      FROM site_crawls s WHERE s.client_id = :'c'::uuid AND s.role = 'client' AND s.finished_at IS NOT NULL AND s.error IS NULL ORDER BY s.finished_at DESC LIMIT 1;`, { c: clientId });
    const gsc = await o.connections.pageData(clientId);
    const decisions = q<{ page: string; action: string; note: string; by: string; at: string }[]>(`SELECT coalesce(json_agg(json_build_object('page', page, 'action', action, 'note', note, 'by', decided_by, 'at', decided_at)), '[]')
      FROM content_decisions WHERE client_id = :'c'::uuid;`, { c: clientId });
    const byKey = new Map<string, { url: string; crawl: (typeof crawl & {})['pages'][number] | null; gsc: NonNullable<typeof gsc.pages>[number] | null }>();
    for (const p of crawl?.pages ?? []) { const k = pathKey(p.url); if (k && !byKey.has(k)) byKey.set(k, { url: p.url, crawl: p, gsc: null }); }
    for (const g of gsc.pages ?? []) {
      const k = pathKey(g.page); if (!k) continue;
      const e = byKey.get(k);
      if (e) { if (!e.gsc || g.clicks90 > e.gsc.clicks90) e.gsc = g; } else byKey.set(k, { url: g.page, crawl: null, gsc: g });
    }
    const dec = new Map(decisions.map(d => [d.page, d]));
    const searchConnected = gsc.connected && !gsc.error, t = now();
    const pages = [...byKey.entries()].map(([key, e]) => {
      const a = assess({ key, status: e.crawl?.status ?? null, title: e.crawl?.title ?? '', words: e.crawl?.words ?? null, noindex: e.crawl?.noindex ?? false, canonical: e.crawl?.canonical ?? '',
        lastmod: e.crawl?.lastmod ?? null, gsc: e.gsc }, t, searchConnected);
      return { key, url: e.url, title: e.crawl?.title ?? '', status: e.crawl?.status ?? null, words: e.crawl?.words ?? null, lastmod: e.crawl?.lastmod ?? null, crawled: !!e.crawl,
        clicks: e.gsc?.clicks ?? null, clicksPrev: e.gsc?.clicksPrev ?? null, clicks90: e.gsc?.clicks90 ?? null, impressions90: e.gsc?.impressions90 ?? null, position: e.gsc?.position ?? null,
        ...a, decision: dec.get(key) ?? null };
    }).sort((a, b) => Number(b.suggest !== 'keep') - Number(a.suggest !== 'keep') || ((b.clicksPrev ?? 0) - (b.clicks ?? 0)) - ((a.clicksPrev ?? 0) - (a.clicks ?? 0)) || (b.clicks90 ?? 0) - (a.clicks90 ?? 0) || a.url.localeCompare(b.url));
    const count = (f: Flag) => pages.filter(p => p.flags.includes(f)).length;
    return { edit: as<boolean>(m, `SELECT to_json(current_can('seo', 'edit'));`), domain, crawledAt: crawl?.at ?? null, search: { connected: gsc.connected, error: gsc.error ?? null, through: gsc.through ?? null },
      counts: { pages: pages.length, needsWork: pages.filter(p => p.suggest !== 'keep').length, declining: count('declining'), noTraffic: count('no_traffic'), outdated: count('outdated'), thin: count('thin'),
        broken: count('broken'), notCrawled: pages.filter(p => !p.crawled).length, decided: pages.filter(p => p.decision).length },
      pages: pages.slice(0, 3000) };
  }

  /** Records what to do with a page (SEO edit). The page must be on the client's site. */
  function decide(m: Member, clientId: string, url: string, action: string, note: string) {
    need(m, clientId, 'edit');
    const domain = bare(q<string | null>(`SELECT to_json(domain) FROM clients WHERE id = :'c'::uuid;`, { c: clientId }) ?? '');
    const key = /^https?:\/\//i.test(url) ? pathKey(url) : '';
    const host = key.split('/')[0];
    if (!key || !domain || (host !== domain && !host.endsWith('.' + domain))) throw new AuthError(400, 'That page isn’t on the client’s site');
    if (!(ACTIONS as readonly string[]).includes(action)) throw new AuthError(400, 'Choose keep, update, expand, merge, redirect or remove');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO content_decisions (client_id, agency_id, page, action, note, decided_by) SELECT id, agency_id, :'p', :'a', :'n', :'actor' FROM clients WHERE id = :'c'::uuid
       ON CONFLICT (client_id, page) DO UPDATE SET action = EXCLUDED.action, note = EXCLUDED.note, decided_by = EXCLUDED.decided_by, decided_at = now();
       SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, p: key.slice(0, 1000), a: action, n: note.replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 500) });
    return { page: key, action };
  }
  return { overview, decide };
}
export type Inventory = ReturnType<typeof createInventory>;
