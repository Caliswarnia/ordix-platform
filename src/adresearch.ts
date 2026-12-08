// Ad research (043, Semrush Advertising and PLA research parity): who advertises on Google for the client's keywords,
// with what ad text, and which Shopping products show. Up to 20 keywords (pasted, or the client's tracked keywords by
// volume) in one location; one Google SERP request per keyword (DataForSEO, desktop, about $0.002 each), from the
// agency's own account. Each run keeps every keyword's text ads (advertiser, top or bottom of the page, headline,
// description, landing page) and Shopping products (title, seller, price), plus the advertisers and sellers across the
// keywords, marked as the client, a confirmed competitor or new since the run before in the same location.
// Competitors view to see; Competitors edit to run (5 a day per client, or the client's DataForSEO budget).
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import { dataForSeo, bare } from './marketdata.ts';
import { cleanKeyword, cleanLocation } from './keywords.ts';
import { parseKeywords } from './clusters.ts';
import { pullGate } from './budget.ts';

type Member = SignedIn & { workspace: Workspace };
export const MAX_KEYWORDS = 20, PER_DAY = 5;
export interface Ad { domain: string; where: 'top' | 'bottom'; rank: number; title: string; description: string; url: string }
export interface Product { title: string; seller: string; price: string | null; url: string | null }
export interface KeywordAds { keyword: string; ads: Ad[]; shopping: Product[] }
const text = (v: unknown, max: number) => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
const link = (v: unknown) => { const s = text(v, 2000); return /^https?:\/\//i.test(s) ? s : null; };

/** A price as shown: "$12.99", "$10.00 – $20.00", or the displayed text. */
function price(p: any): string | null {
  if (p == null) return null;
  if (typeof p !== 'object') return text(String(p), 40) || null;
  if (p.displayed_price) return text(p.displayed_price, 40);
  const cur = p.currency === 'USD' || !p.currency ? '$' : `${p.currency} `;
  const n = (x: unknown) => Number.isFinite(Number(x)) && x !== null ? `${cur}${Number(x).toFixed(2)}` : null;
  return p.is_price_range && p.max_value != null ? `${n(p.current)} – ${n(p.max_value)}` : n(p.current);
}

/** The text ads and Shopping products on one Google results page (DataForSEO SERP advanced items). */
export function adsOnPage(items: any[]): { ads: Ad[]; shopping: Product[] } {
  const list = Array.isArray(items) ? items : [];
  const firstOrganic = list.find(x => x?.type === 'organic')?.rank_absolute ?? Infinity;
  const ads: Ad[] = [], shopping: Product[] = [], seen = new Set<string>();
  for (const x of list) {
    if (x?.type === 'paid') {
      const domain = bare(text(x.domain, 300) || text(x.url, 2000));
      if (!domain) continue;
      ads.push({ domain, where: Number(x.rank_absolute) > firstOrganic ? 'bottom' : 'top', rank: Number(x.rank_group) || ads.length + 1,
        title: text(x.title, 300), description: text(x.description, 600), url: link(x.url) ?? `https://${domain}/` });
    }
    if (x?.type === 'shopping' || x?.type === 'popular_products' || x?.type === 'commercial_units') {
      for (const p of Array.isArray(x.items) ? x.items : []) {
        const title = text(p?.title, 300), seller = text(p?.source ?? p?.seller ?? p?.marketplace ?? p?.domain, 120);
        if (!title || !seller || seen.has(`${title}|${seller}`) || shopping.length >= 30) continue;
        seen.add(`${title}|${seller}`);
        shopping.push({ title, seller, price: price(p.price), url: link(p.url) });
      }
    }
  }
  return { ads, shopping };
}

/** Advertisers and sellers across the keywords, busiest first. */
export function summarize(keywords: KeywordAds[], o: { client: string | null; rivals: string[]; before: string[] | null }) {
  const by = new Map<string, { domain: string; keywords: number; top: number; ranks: number[]; sample: Ad }>();
  for (const k of keywords) for (const a of k.ads) {
    const e = by.get(a.domain) ?? { domain: a.domain, keywords: 0, top: 0, ranks: [], sample: a };
    if (!k.ads.slice(0, k.ads.indexOf(a)).some(x => x.domain === a.domain)) { e.keywords++; if (a.where === 'top') e.top++; e.ranks.push(a.rank); }
    by.set(a.domain, e);
  }
  const rivals = new Set(o.rivals.map(bare)), before = o.before ? new Set(o.before) : null;
  const advertisers = [...by.values()].map(e => ({ domain: e.domain, keywords: e.keywords, share: Math.round(e.keywords / Math.max(1, keywords.length) * 100), top: e.top,
    avgRank: Math.round(e.ranks.reduce((s, r) => s + r, 0) / e.ranks.length * 10) / 10, title: e.sample.title, description: e.sample.description,
    client: !!o.client && e.domain === bare(o.client), competitor: rivals.has(e.domain), new: before ? !before.has(e.domain) : false }))
    .sort((a, b) => b.keywords - a.keywords || b.top - a.top || a.avgRank - b.avgRank || a.domain.localeCompare(b.domain));
  const sel = new Map<string, { seller: string; products: number; keywords: Set<string>; prices: string[] }>();
  for (const k of keywords) for (const p of k.shopping) {
    const e = sel.get(p.seller) ?? { seller: p.seller, products: 0, keywords: new Set<string>(), prices: [] };
    e.products++; e.keywords.add(k.keyword); if (p.price && e.prices.length < 3) e.prices.push(p.price);
    sel.set(p.seller, e);
  }
  const sellers = [...sel.values()].map(e => ({ seller: e.seller, products: e.products, keywords: e.keywords.size, prices: e.prices }))
    .sort((a, b) => b.keywords - a.keywords || b.products - a.products || a.seller.localeCompare(b.seller));
  return { advertisers, sellers, withAds: keywords.filter(k => k.ads.length).length, withShopping: keywords.filter(k => k.shopping.length).length };
}

export function createAdResearch(o: { db: DbConfig; secrets: SecretStore; fetchFn?: typeof fetch }) {
  const f = o.fetchFn ?? fetch;
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('competitors', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include competitors for this client' : 'Your role doesn’t allow this');
  };
  const info = (clientId: string) => q<{ domain: string | null; rivals: string[]; ref: string | null }>(`SELECT json_build_object('domain', c.domain,
      'rivals', (SELECT coalesce(json_agg(domain), '[]') FROM client_competitors WHERE client_id = c.id AND status = 'confirmed'),
      'ref', (SELECT secret_ref FROM agency_api_keys k WHERE k.agency_id = c.agency_id AND k.provider = 'dataforseo')) FROM clients c WHERE c.id = :'c'::uuid;`, { c: clientId });
  const record = (actor: string, clientId: string, cost: number, result: object, error: string | null = null) =>
    q<string>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO market_data_pulls (agency_id, client_id, kind, pulled_by, cost_usd, result, error)
         SELECT agency_id, id, 'ad_research', :'actor', :'cost'::numeric, :'r'::jsonb, nullif(:'e', '') FROM clients WHERE id = :'c'::uuid RETURNING to_json(id);
       COMMIT;`, { actor, c: clientId, cost: cost.toFixed(4), r: JSON.stringify(result), e: error ?? '' });

  function overview(m: Member, clientId: string) {
    need(m, clientId, 'view');
    const c = info(clientId);
    const runs = q<unknown[]>(`SELECT coalesce(json_agg(json_build_object('id', id, 'at', pulled_at, 'by', pulled_by, 'cost', cost_usd, 'error', error,
        'location', result->>'location', 'keywords', jsonb_array_length(coalesce(result->'keywords', '[]')), 'advertisers', jsonb_array_length(coalesce(result->'advertisers', '[]'))) ORDER BY pulled_at DESC), '[]')
      FROM (SELECT * FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'ad_research' ORDER BY pulled_at DESC LIMIT 20) x;`, { c: clientId });
    const tracked = q<string[]>(`SELECT coalesce(json_agg(keyword ORDER BY volume DESC NULLS LAST, keyword), '[]') FROM (SELECT DISTINCT ON (keyword) keyword, volume FROM tracked_keywords
      WHERE client_id = :'c'::uuid AND active ORDER BY keyword, volume DESC NULLS LAST) x;`, { c: clientId });
    const today = q<number>(`SELECT to_json(count(*)) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'ad_research' AND error IS NULL AND pulled_at > now() - interval '1 day';`, { c: clientId });
    const latest = (runs as { id: string; error: string | null }[]).find(r => !r.error);
    return { edit: as<boolean>(m, `SELECT to_json(current_can('competitors', 'edit'));`), connected: !!c.ref, runs, tracked: tracked.slice(0, MAX_KEYWORDS), trackedCount: tracked.length,
      today, perDay: PER_DAY, max: MAX_KEYWORDS, latest: latest ? get(m, latest.id) : null };
  }

  function get(m: Member, id: string) {
    const r = as<{ clientId: string; at: string; by: string; cost: number; result: any; error: string | null } | null>(m, `SELECT json_build_object('clientId', client_id, 'at', pulled_at, 'by', pulled_by,
        'cost', cost_usd, 'result', result, 'error', error) FROM market_data_pulls WHERE id::text = :'i' AND kind = 'ad_research';`, { i: id });
    if (!r) throw new AuthError(404, 'Not found');
    need(m, r.clientId, 'view');
    return { id, at: r.at, by: r.by, cost: Number(r.cost), error: r.error, ...r.result };
  }

  async function run(m: Member, clientId: string, i: { source?: unknown; text?: unknown; location?: unknown }) {
    need(m, clientId, 'edit');
    const c = info(clientId);
    if (!c.ref) throw new AuthError(409, 'Add the agency’s DataForSEO API login first (Competitors tab, owner only)');
    const location = cleanLocation(i.location);
    const words = i.source === 'tracked'
      ? (overview(m, clientId).tracked as string[])
      : parseKeywords(String(i.text ?? '')).map(cleanKeyword);
    if (!words.length) throw new AuthError(400, i.source === 'tracked' ? 'Track some keywords first, or paste a list' : 'Paste at least one keyword, one per line');
    if (words.length > MAX_KEYWORDS) throw new AuthError(400, `Up to ${MAX_KEYWORDS} keywords a run (that’s ${words.length})`);
    pullGate(o.db, clientId, { daily: () => {
      if (q<number>(`SELECT to_json(count(*)) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'ad_research' AND error IS NULL AND pulled_at > now() - interval '1 day';`, { c: clientId }) >= PER_DAY)
        throw new AuthError(429, `That’s ${PER_DAY} ad research runs for this client today. Try again tomorrow.`);
    } });
    const cred = o.secrets.get(c.ref);
    const found = new Map<string, KeywordAds>();
    let cost = 0;
    try {
      for (let s = 0; s < words.length; s += 5) {
        const got = await Promise.allSettled(words.slice(s, s + 5).map(async k => {
          const r = await dataForSeo(f, cred, 'POST', '/serp/google/organic/live/advanced', { keyword: k, location_name: location, language_code: 'en', device: 'desktop', depth: 10 });
          cost += r.cost;
          found.set(k, { keyword: k, ...adsOnPage(r.result?.items) });
        }));
        const bad = got.find(g => g.status === 'rejected') as PromiseRejectedResult | undefined;
        if (bad) throw bad.reason;
      }
    } catch (e) {
      const msg = e instanceof AuthError ? e.message : 'DataForSEO couldn’t do that';
      record(m.email, clientId, cost, { location, keywords: [] }, msg);
      throw e instanceof AuthError ? e : new AuthError(502, msg);
    }
    const keywords = words.map(k => found.get(k)!);
    const prev = q<string[] | null>(`SELECT to_json(ARRAY(SELECT jsonb_array_elements(result->'advertisers')->>'domain')) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'ad_research'
      AND error IS NULL AND result->>'location' = :'l' ORDER BY pulled_at DESC LIMIT 1;`, { c: clientId, l: location });
    const result = { location, keywords, ...summarize(keywords, { client: c.domain, rivals: c.rivals, before: prev }) };
    const id = record(m.email, clientId, cost, result);
    return get(m, id);
  }
  return { overview, get, run };
}
export type AdResearch = ReturnType<typeof createAdResearch>;
