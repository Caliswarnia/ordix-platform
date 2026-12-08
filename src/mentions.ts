// Content Explorer (032, Ahrefs parity): pages on the web that mention the client's brand, from DataForSEO's Content
// Analysis API (the agency's own account), and whether each links to the client's site. A mention without a link is a
// link prospect, and can go straight into the Backlinks outreach list.
//   - search terms: up to 5 per client (default: the client's name), searched as exact phrases, one page per domain;
//     the client's own site and any domains listed to leave out are skipped;
//   - "Search now" (Backlinks edit, at most 3 a day per client), and optionally weekly by the hourly job, whose new
//     finds become alerts of kind 'mention';
//   - "Check links" reads up to 20 unchecked pages (public hosts only, robots.txt obeyed, nothing kept but the answer).
// Every pull is recorded in market_data_pulls (kind 'mentions') with what DataForSEO charged.
import { query, asMember, type DbConfig } from './db.ts';
import { pullGate } from './budget.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import { dataForSeo, bare } from './marketdata.ts';
import { fetchPage, decode, type CrawlOptions } from './crawl.ts';
import { grade } from './backlinks.ts';
import { BRAND } from './brand.ts';

type Member = SignedIn & { workspace: Workspace };
const text = (v: unknown, max: number) => decode(String(v ?? '').replace(/<[^>]+>/g, ' ').replace(/[\x00-\x1f]/g, ' ')).slice(0, max);

/** A search term: trimmed, no quotes or control characters, 2 to 120 characters. */
export function cleanTerm(t: unknown): string {
  return String(t ?? '').replace(/["\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}
/** The strongest of positive / negative / neutral when it's at least 50% likely, else neutral; null without data. */
export function sentimentOf(c: any): 'positive' | 'negative' | 'neutral' | null {
  if (!c || typeof c !== 'object') return null;
  const p = Number(c.positive) || 0, n = Number(c.negative) || 0;
  if (p >= 0.5 && p > n) return 'positive';
  if (n >= 0.5 && n > p) return 'negative';
  return 'neutral';
}
/** Whether a page's HTML has a link (href) to the domain or any of its subdomains. */
export function linksTo(html: string, domain: string): boolean {
  const d = bare(domain); if (!d) return false;
  for (const m of html.matchAll(/<a\b[^>]*\bhref\s*=\s*["']?([^"'\s>]+)/gi)) {
    let h = m[1].replace(/&amp;/g, '&');
    if (h.startsWith('//')) h = 'https:' + h;
    if (!/^https?:\/\//i.test(h)) continue;
    try { const host = new URL(h).hostname.toLowerCase().replace(/^www\./, ''); if (host === d || host.endsWith('.' + d)) return true; } catch { /* not a URL */ }
  }
  return false;
}

export function createMentions(o: { db: DbConfig; secrets: SecretStore; fetchFn?: typeof fetch; crawl?: CrawlOptions }) {
  const f = o.fetchFn ?? fetch;
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('backlinks', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include Backlinks for this client' : 'Your role doesn’t allow this');
  };
  const client = (clientId: string) => q<{ agencyId: string; domain: string | null; name: string; industry: string } | null>(
    `SELECT json_build_object('agencyId', c.agency_id, 'domain', c.domain, 'name', c.name, 'industry', coalesce(p.industry, '')) FROM clients c LEFT JOIN client_profiles p ON p.client_id = c.id WHERE c.id = :'c'::uuid;`, { c: clientId });
  const credRef = (agencyId: string) => q<string | null>(`SELECT to_json(secret_ref) FROM agency_api_keys WHERE agency_id = :'a'::uuid AND provider = 'dataforseo';`, { a: agencyId });
  const watchOf = (clientId: string, name: string) => q<{ terms: string[]; exclude: string[]; weekly: boolean } | null>(
    `SELECT json_build_object('terms', terms, 'exclude', exclude, 'weekly', weekly) FROM mention_watch WHERE client_id = :'c'::uuid;`, { c: clientId })
    ?? { terms: [cleanTerm(name)].filter(t => t.length >= 2), exclude: [], weekly: false };
  const record = (actor: string, clientId: string, cost: number, result: object, error: string | null = null) =>
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO market_data_pulls (agency_id, client_id, kind, pulled_by, cost_usd, result, error)
         SELECT agency_id, id, 'mentions', :'actor', :'cost'::numeric, :'r'::jsonb, nullif(:'e', '') FROM clients WHERE id = :'c'::uuid;
       SELECT 'null'::json; COMMIT;`, { actor, c: clientId, cost: cost.toFixed(4), r: JSON.stringify(result), e: error ?? '' });

  /** Search terms, domains to leave out, and the weekly look (Backlinks edit). */
  function saveWatch(m: Member, clientId: string, i: { terms: unknown[]; exclude: unknown[]; weekly: boolean }) {
    need(m, clientId, 'edit');
    const terms = [...new Set(i.terms.map(cleanTerm).filter(t => t.length >= 2))];
    const exclude = [...new Set(i.exclude.map(d => bare(String(d ?? ''))).filter(d => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)))];
    if (!terms.length) throw new AuthError(400, 'Enter at least one name to look for, like the business name');
    if (terms.length > 5) throw new AuthError(400, 'Up to 5 search terms');
    if (exclude.length > 20) throw new AuthError(400, 'Up to 20 domains to leave out');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO mention_watch (client_id, agency_id, terms, exclude, weekly, updated_by) SELECT id, agency_id, :'t'::text[], :'x'::text[], :'w'::boolean, :'actor' FROM clients WHERE id = :'c'::uuid
       ON CONFLICT (client_id) DO UPDATE SET terms = EXCLUDED.terms, exclude = EXCLUDED.exclude, weekly = EXCLUDED.weekly, updated_by = EXCLUDED.updated_by, updated_at = now();
       SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, t: JSON.stringify(terms).replace(/^\[/, '{').replace(/\]$/, '}'), x: `{${exclude.join(',')}}`, w: String(!!i.weekly) });
    return { terms, exclude, weekly: !!i.weekly };
  }

  /** One pull per term; new pages are kept. Returns how many are new and what it cost. */
  async function pull(actor: string, clientId: string, via: 'search' | 'watch'): Promise<{ found: number; added: number; cost: number }> {
    const c = client(clientId); if (!c) throw new AuthError(404, 'Not found');
    const ref = credRef(c.agencyId);
    if (!ref) throw new AuthError(409, 'Add the agency’s DataForSEO API login first (Competitors tab, owner only)');
    const cred = o.secrets.get(ref), w = watchOf(clientId, c.name);
    if (!w.terms.length) throw new AuthError(400, 'Enter a name to look for first');
    const skip = [...new Set([bare(c.domain ?? ''), ...w.exclude].filter(Boolean))];
    let cost = 0; const rows: object[] = [];
    try {
      for (const term of w.terms) {
        const r = await dataForSeo(f, cred, 'POST', '/content_analysis/search/live', { keyword: `"${term}"`, search_mode: 'one_per_domain',
          ...(skip.length ? { filters: ['main_domain', 'not_in', skip] } : {}), order_by: ['content_info.group_date,desc'], limit: 100 });
        cost += r.cost;
        for (const i of r.result?.items ?? []) {
          const url = String(i?.url ?? ''), domain = bare(i?.main_domain || i?.domain || '');
          if (!/^https?:\/\//.test(url) || url.length > 1000 || !domain || skip.some(s => domain === s || domain.endsWith('.' + s))) continue;
          const ci = i.content_info ?? {};
          const when = String(ci.date_published ?? ci.group_date ?? '').replace(/ \+00:00$/, 'Z').replace(' ', 'T');
          rows.push({ url, domain, term, title: text(ci.title || ci.main_title, 300), snippet: text(ci.snippet, 600), published: /^\d{4}-\d{2}-\d{2}T/.test(when) ? when : null,
            sentiment: sentimentOf(ci.connotation_types), rank: Number.isFinite(Number(i.domain_rank)) ? Math.round(Number(i.domain_rank)) : null });
        }
      }
      const added = rows.length ? q<number>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
        WITH x AS (INSERT INTO mentions (agency_id, client_id, url, domain, term, title, snippet, published_at, sentiment, domain_rank, via)
          SELECT c.agency_id, c.id, r.url, r.domain, r.term, r.title, r.snippet, r.published::timestamptz, r.sentiment, r.rank, :'via'
          FROM clients c, jsonb_to_recordset(:'rows'::jsonb) AS r(url text, domain text, term text, title text, snippet text, published text, sentiment text, rank int)
          WHERE c.id = :'c'::uuid ON CONFLICT (client_id, url) DO NOTHING RETURNING 1) SELECT to_json(count(*)) FROM x; COMMIT;`,
        { actor, c: clientId, via, rows: JSON.stringify(rows) }) : 0;
      record(actor, clientId, cost, { terms: w.terms, found: rows.length, added });
      return { found: rows.length, added, cost: Math.round(cost * 10000) / 10000 };
    } catch (e) { if (e instanceof AuthError) record(actor, clientId, cost, {}, e.message); throw e; }
  }

  async function search(m: Member, clientId: string) {
    need(m, clientId, 'edit');
    pullGate(o.db, clientId, { daily: () => { if (q<number>(`SELECT to_json(count(*)) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'mentions' AND error IS NULL AND pulled_at > now() - interval '1 day';`, { c: clientId }) >= 3)
      throw new AuthError(429, 'That’s 3 searches for this client today. Try again tomorrow.'); } });
    return pull(m.email, clientId, 'search');
  }

  /** Reads up to `limit` unchecked pages and records whether each links to the client. Nothing is spent. */
  async function check(actor: string, clientId: string, limit = 20): Promise<{ checked: number; linked: number }> {
    const c = client(clientId); const site = bare(c?.domain ?? '');
    if (!site) throw new AuthError(400, 'Set the client’s website first');
    const todo = q<{ id: string; url: string; domain: string }[]>(`SELECT coalesce(json_agg(json_build_object('id', id, 'url', url, 'domain', domain)), '[]') FROM
      (SELECT id, url, domain FROM mentions WHERE client_id = :'c'::uuid AND link_checked_at IS NULL ORDER BY found_at DESC, domain_rank DESC NULLS LAST LIMIT :'n'::int) x;`, { c: clientId, n: String(limit) });
    let linked = 0;
    for (const t of todo) {
      let yes: boolean | null = null, err = '';
      try {
        const host = new URL(t.url).hostname.toLowerCase().replace(/^www\./, '');
        const pg = await fetchPage(t.url, host, o.crawl);
        yes = linksTo(pg.html, site); if (yes) linked++;
      } catch (e) { err = String((e as Error).message || BRAND + ' couldn’t read the page').slice(0, 200); }
      q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
         UPDATE mentions SET links_to_client = nullif(:'y', '')::boolean, link_checked_at = now(), link_error = nullif(:'e', '') WHERE id = :'i'::uuid;
         SELECT 'null'::json; COMMIT;`, { actor, i: t.id, y: yes === null ? '' : String(yes), e: err });
    }
    return { checked: todo.length, linked };
  }
  async function checkLinks(m: Member, clientId: string) { need(m, clientId, 'edit'); return check(m.email, clientId); }

  /** Puts a mention's site in the Backlinks outreach list (Backlinks edit). */
  function toOutreach(m: Member, mentionId: string) {
    const r = as<{ clientId: string; domain: string; url: string; title: string; term: string } | null>(m, `SELECT json_build_object('clientId', client_id, 'domain', domain, 'url', url, 'title', title, 'term', term)
      FROM mentions WHERE id = :'i'::uuid;`, { i: mentionId });
    if (!r) throw new AuthError(404, 'Not found');
    need(m, r.clientId, 'edit');
    const c = client(r.clientId)!;
    const g = grade(r.domain, { industryWords: c.industry.toLowerCase().split(/\W+/).filter(w => w.length > 3) });
    const added = as<number>(m, `WITH ins AS (INSERT INTO backlink_opportunities (agency_id, client_id, domain, url, name, kind, quality, reasons, source, competitors)
        SELECT agency_id, id, :'d', :'u', :'n', 'media', :'q', :'why'::text[], 'mention', '{}' FROM clients WHERE id = :'c'::uuid
        ON CONFLICT (client_id, domain) DO NOTHING RETURNING 1) SELECT to_json(count(*)) FROM ins;`,
      { c: r.clientId, d: r.domain, u: r.url, n: (r.title || r.domain).slice(0, 200), q: g.quality,
        why: JSON.stringify([`Mentions “${r.term}” without linking to the site`, ...g.reasons].slice(0, 5)).replace(/^\[/, '{').replace(/\]$/, '}') });
    return { added: added > 0 };
  }

  /** The hourly job: weekly look for clients that asked for it (agency active, may act, has DataForSEO), then link checks. */
  async function runWeekly(): Promise<number> {
    const due = q<string[]>(`SELECT coalesce(json_agg(c.id), '[]') FROM mention_watch w JOIN clients c ON c.id = w.client_id JOIN agencies a ON a.id = c.agency_id
      WHERE w.weekly AND c.archived_at IS NULL AND a.status = 'active' AND agency_may_act(a.id)
        AND EXISTS (SELECT 1 FROM agency_api_keys k WHERE k.agency_id = a.id AND k.provider = 'dataforseo')
        AND NOT EXISTS (SELECT 1 FROM market_data_pulls x WHERE x.client_id = c.id AND x.kind = 'mentions' AND x.pulled_by = 'system:mentions' AND x.pulled_at > now() - interval '7 days');`);
    for (const id of due.slice(0, 20)) {
      try { await pull('system:mentions', id, 'watch'); await check('system:mentions', id); }
      catch (e) { if (!(e instanceof AuthError)) console.error(e); }
    }
    return Math.min(due.length, 20);
  }

  function overview(m: Member, clientId: string) {
    need(m, clientId, 'view');
    const c = client(clientId); if (!c) throw new AuthError(404, 'Not found');
    const w = watchOf(clientId, c.name);
    return as<Record<string, unknown>>(m, `SELECT json_build_object(
      'edit', current_can('backlinks', 'edit'), 'connected', :'conn'::boolean, 'domain', :'dom', 'watch', :'w'::jsonb,
      'spentThisMonth', (SELECT coalesce(sum(cost_usd), 0) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'mentions' AND pulled_at >= date_trunc('month', now())),
      'searchedAt', (SELECT max(pulled_at) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'mentions' AND error IS NULL),
      'counts', (SELECT json_build_object('all', count(*), 'linked', count(*) FILTER (WHERE links_to_client), 'prospects', count(*) FILTER (WHERE links_to_client = false),
                   'unchecked', count(*) FILTER (WHERE link_checked_at IS NULL), 'positive', count(*) FILTER (WHERE sentiment = 'positive'), 'negative', count(*) FILTER (WHERE sentiment = 'negative'))
                 FROM mentions WHERE client_id = :'c'::uuid),
      'mentions', (SELECT coalesce(json_agg(json_build_object('id', x.id, 'url', x.url, 'domain', x.domain, 'term', x.term, 'title', x.title, 'snippet', x.snippet, 'published', x.published_at,
                     'sentiment', x.sentiment, 'rank', x.domain_rank, 'found', x.found_at, 'links', x.links_to_client, 'checked', x.link_checked_at IS NOT NULL, 'error', x.link_error,
                     'outreach', EXISTS (SELECT 1 FROM backlink_opportunities b WHERE b.client_id = x.client_id AND b.domain = x.domain))
                   ORDER BY coalesce(x.published_at, x.found_at) DESC), '[]')
                 FROM (SELECT * FROM mentions WHERE client_id = :'c'::uuid ORDER BY coalesce(published_at, found_at) DESC LIMIT 300) x));`,
      { c: clientId, conn: String(!!credRef(c.agencyId)), dom: bare(c.domain ?? ''), w: JSON.stringify(w) });
  }

  return { saveWatch, search, checkLinks, toOutreach, runWeekly, overview, check };
}
export type Mentions = ReturnType<typeof createMentions>;
