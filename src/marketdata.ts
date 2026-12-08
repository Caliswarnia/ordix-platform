// Market data for the Competitors tab, from the agency's own DataForSEO account (pay as you go; the API login and
// password are the owner's, kept in the secret store):
//   - discover: domains that rank for the same Google searches as the client become suggested competitors (a person
//     confirms or rejects each; nothing is confirmed automatically);
//   - ad keywords: the Google Ads keywords each confirmed competitor bids on, with search volume and cost per click;
//   - backlinks: authority and linking domains for the client and each confirmed competitor; sites that link to
//     competitors but not the client go to Backlinks as graded opportunities (sites linking to the client are won).
// Every pull is recorded with what DataForSEO charged and runs at most once a day per client and kind.
// Competitors' ads on Meta and Google: links to the public Meta Ad Library and Google Ads Transparency Center.
// Searches are for the United States in English (DataForSEO location 2840).
import { query, asMember, type DbConfig } from './db.ts';
import { pullGate, lastPullAt, budgetFor } from './budget.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import type { Backlinks } from './backlinks.ts';
import { BRAND } from './brand.ts';

type Member = SignedIn & { workspace: Workspace };
type Kind = 'discover' | 'ad_keywords' | 'backlinks';
const API = 'https://api.dataforseo.com/v3';
const MAX_RIVALS = 5;
export const bare = (d: string) => String(d ?? '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/:].*$/, '');
const BIG = /(^|\.)(wikipedia\.org|youtube\.com|amazon\.com|facebook\.com|linkedin\.com|indeed\.com|glassdoor\.com|reddit\.com|yelp\.com|google\.com|ziprecruiter\.com|x\.com|instagram\.com)$/;

/** Public ad library links. Meta's Ad Library searches ad text and advertiser names, not web addresses, so it's searched
 *  by the company name (falling back to the domain without its ending); Google's transparency center takes the domain. */
export function adLibraryLinks(domain: string, name?: string | null) {
  const who = (name ?? '').trim() || domain.replace(/\.[a-z.]+$/i, '');
  return {
    meta: `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&search_type=keyword_unordered&q=${encodeURIComponent(who)}`,
    google: `https://adstransparency.google.com/?region=US&domain=${encodeURIComponent(domain)}`,
  };
}

/** One DataForSEO task (the agency's API login and password), with friendly errors; returns the result and its cost. */
export async function dataForSeo(f: typeof fetch, cred: string, method: 'GET' | 'POST', path: string, task?: object): Promise<{ result: any; cost: number }> {
  let r: Response;
  try {
    r = await f(`${API}${path}`, { method, redirect: 'error', headers: { authorization: `Basic ${Buffer.from(cred).toString('base64')}`, 'content-type': 'application/json', accept: 'application/json' },
      body: task ? JSON.stringify([task]) : undefined });
  } catch { throw new AuthError(502, BRAND + ' couldn’t reach DataForSEO. Try again.'); }
  const d: any = await r.json().catch(() => ({}));
  if (r.status === 401 || d?.status_code === 40100) throw new AuthError(400, 'DataForSEO rejected the API login. Check it under API Access in DataForSEO and save it again.');
  if (r.status === 402 || d?.status_code === 40200 || d?.tasks?.[0]?.status_code === 40200) throw new AuthError(402, 'The DataForSEO balance is empty. Add funds in DataForSEO, then try again.');
  const t = d?.tasks?.[0];
  if (!r.ok || d?.status_code !== 20000 || !t || t.status_code !== 20000)
    throw new AuthError(502, `DataForSEO couldn’t do that (${t?.status_message ?? d?.status_message ?? r.status}).`);
  return { result: t.result?.[0] ?? null, cost: Number(d.cost ?? t.cost ?? 0) || 0 };
}

export function createMarketData(o: { db: DbConfig; secrets: SecretStore; backlinks: Backlinks; fetchFn?: typeof fetch }) {
  const f = o.fetchFn ?? fetch;
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, area: string, lvl: string) => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can(:'a', :'l'));`, { c: clientId, a: area, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include this area for this client' : 'Your role doesn’t allow this');
  };
  const running = new Set<string>();

  const call = (cred: string, method: 'GET' | 'POST', path: string, task?: object) => dataForSeo(f, cred, method, path, task);
  const credFor = (agencyId: string) => {
    const ref = q<string | null>(`SELECT to_json(secret_ref) FROM agency_api_keys WHERE agency_id = :'a'::uuid AND provider = 'dataforseo';`, { a: agencyId });
    if (!ref) throw new AuthError(409, 'Add the agency’s DataForSEO API login first (Competitors tab, owner only)');
    return o.secrets.get(ref);
  };
  const isOwner = (m: Member) => as<boolean>(m, `SELECT to_json(coalesce((current_membership()).is_owner, false));`);
  const agencyOf = (m: Member) => q<string>(`SELECT to_json(agency_id) FROM memberships WHERE id = :'m'::uuid;`, { m: m.workspace.membershipId });

  /** Owner only: the DataForSEO API login and password (API Access tab), checked before saving. */
  async function saveKey(m: Member, login: string, password: string) {
    if (!isOwner(m)) throw new AuthError(403, 'Only the agency owner can change API keys');
    login = login.trim(); password = password.trim();
    if (!login || password.length < 8 || login.includes(':')) throw new AuthError(400, 'Enter the DataForSEO API login and API password (DataForSEO → API Access)');
    const cred = `${login}:${password}`;
    const u = await call(cred, 'GET', '/appendix/user_data');
    const agencyId = agencyOf(m);
    const ref = o.secrets.put(cred);
    const old = q<string | null>(`SELECT to_json(secret_ref) FROM agency_api_keys WHERE agency_id = :'a'::uuid AND provider = 'dataforseo';`, { a: agencyId });
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO agency_api_keys (agency_id, provider, model, secret_ref) VALUES (:'a'::uuid, 'dataforseo', :'login', :'ref')
       ON CONFLICT (agency_id, provider) DO UPDATE SET model = EXCLUDED.model, secret_ref = EXCLUDED.secret_ref;
       SELECT 'null'::json; COMMIT;`, { actor: m.email, a: agencyId, login, ref });
    if (old) o.secrets.delete(old);
    return { login, balance: Number(u.result?.money?.balance ?? 0) };
  }

  function lastPull(clientId: string, kind: Kind) {
    return q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = :'k' AND error IS NULL AND pulled_at > now() - interval '20 hours'));`, { c: clientId, k: kind });
  }
  function record(m: Member, clientId: string, kind: Kind, cost: number, result: object, error: string | null = null) {
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO market_data_pulls (agency_id, client_id, kind, pulled_by, cost_usd, result, error)
         SELECT agency_id, id, :'k', :'actor', :'cost'::numeric, :'r'::jsonb, nullif(:'e', '') FROM clients WHERE id = :'c'::uuid;
       SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, k: kind, cost: cost.toFixed(4), r: JSON.stringify(result), e: error ?? '' });
  }
  const clientInfo = (clientId: string) => q<{ agencyId: string; domain: string | null; rivals: string[]; known: string[] }>(`
    SELECT json_build_object('agencyId', agency_id, 'domain', domain,
      'rivals', (SELECT coalesce(json_agg(domain ORDER BY created_at), '[]') FROM client_competitors WHERE client_id = c.id AND status = 'confirmed'),
      'known', (SELECT coalesce(json_agg(domain), '[]') FROM client_competitors WHERE client_id = c.id)) FROM clients c WHERE id = :'c'::uuid;`, { c: clientId });

  /** Runs one paid pull: checks, once a day, one at a time per client, recorded with its cost (or error). */
  async function pull<T extends object>(m: Member, clientId: string, kind: Kind, run: (cred: string, c: ReturnType<typeof clientInfo>, spend: (n: number) => void) => Promise<T>) {
    const c = clientInfo(clientId);
    if (!c.domain) throw new AuthError(400, 'Add the client’s website first');
    const cred = credFor(c.agencyId);
    pullGate(o.db, clientId, { daily: () => { if (lastPull(clientId, kind)) throw new AuthError(429, 'Already pulled today. The results below are current; try again tomorrow.'); }, last: () => lastPullAt(o.db, clientId, kind) });
    const key = `${clientId}|${kind}`;
    if (running.has(key)) throw new AuthError(409, 'Already running');
    running.add(key);
    let cost = 0;
    try {
      const out = await run(cred, c, n => { cost += n; });
      record(m, clientId, kind, cost, out);
      return { ...out, cost: Math.round(cost * 10000) / 10000 };
    } catch (e) {
      if (e instanceof AuthError) { record(m, clientId, kind, cost, {}, e.message); throw e; }
      throw e;
    } finally { running.delete(key); }
  }

  /** Competitors edit: suggests the domains that compete with the client in Google search. */
  async function discover(m: Member, clientId: string) {
    need(m, clientId, 'competitors', 'edit');
    return pull(m, clientId, 'discover', async (cred, c, spend) => {
      const own = bare(c.domain!);
      const r = await call(cred, 'POST', '/dataforseo_labs/google/competitors_domain/live',
        { target: own, location_code: 2840, language_code: 'en', limit: 30, exclude_top_domains: true, item_types: ['organic', 'paid'] });
      spend(r.cost);
      const found = (r.result?.items ?? []).map((i: any) => ({ domain: bare(i.domain), shared: Number(i.intersections ?? 0), avgPosition: Math.round(Number(i.avg_position ?? 0) * 10) / 10,
          traffic: Math.round(Number(i.full_domain_metrics?.organic?.etv ?? 0)), paidKeywords: Number(i.full_domain_metrics?.paid?.count ?? 0) }))
        .filter((x: { domain: string }) => x.domain && x.domain !== own && !x.domain.endsWith(`.${own}`) && !BIG.test(x.domain) && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(x.domain))
        .slice(0, 15);
      const fresh = found.filter((x: { domain: string }) => !c.known.includes(x.domain));
      if (fresh.length) q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
          INSERT INTO client_competitors (agency_id, client_id, name, domain, source, status)
            SELECT c.agency_id, c.id, d, d, 'serp', 'suggested' FROM clients c, jsonb_array_elements_text(:'d'::jsonb) d WHERE c.id = :'c'::uuid
          ON CONFLICT (client_id, domain) DO NOTHING;
          SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, d: JSON.stringify(fresh.map((x: { domain: string }) => x.domain)) });
      return { found, suggested: fresh.length };
    });
  }

  /** Competitors edit: the Google Ads keywords each confirmed competitor bids on. */
  async function adKeywords(m: Member, clientId: string) {
    need(m, clientId, 'competitors', 'edit');
    if (!clientInfo(clientId).rivals.length) throw new AuthError(400, 'Confirm at least one competitor first');
    return pull(m, clientId, 'ad_keywords', async (cred, c, spend) => {
      const rivals = await Promise.all(c.rivals.slice(0, MAX_RIVALS).map(async domain => {
        const r = await call(cred, 'POST', '/dataforseo_labs/google/ranked_keywords/live', { target: domain, location_code: 2840, language_code: 'en',
          item_types: ['paid'], limit: 50, order_by: ['keyword_data.keyword_info.search_volume,desc'] });
        spend(r.cost);
        const keywords = (r.result?.items ?? []).map((i: any) => ({ keyword: String(i.keyword_data?.keyword ?? ''), volume: Number(i.keyword_data?.keyword_info?.search_volume ?? 0),
          cpc: Math.round(Number(i.keyword_data?.keyword_info?.cpc ?? 0) * 100) / 100,
          position: Number(i.ranked_serp_element?.serp_item?.rank_group ?? i.ranked_serp_element?.serp_item?.rank_absolute ?? 0) || null })).filter((k: { keyword: string }) => k.keyword);
        return { domain, total: Number(r.result?.total_count ?? keywords.length), keywords };
      }));
      return { rivals };
    });
  }

  /** Competitors view and Backlinks edit: authority side by side, and the link gap added to Backlinks. */
  async function backlinkGap(m: Member, clientId: string) {
    need(m, clientId, 'competitors', 'view'); need(m, clientId, 'backlinks', 'edit');
    if (!clientInfo(clientId).rivals.length) throw new AuthError(400, 'Confirm at least one competitor first');
    let gapRows: { domain: string; competitors: string[]; rank: number }[] = [], clientLinks: string[] = [];
    const out = await pull(m, clientId, 'backlinks', async (cred, c, spend) => {
      const sites = [bare(c.domain!), ...c.rivals.slice(0, MAX_RIVALS)];
      const data = await Promise.all(sites.map(async (domain, i) => {
        const [s, rd] = await Promise.all([
          call(cred, 'POST', '/backlinks/summary/live', { target: domain, include_subdomains: true }),
          call(cred, 'POST', '/backlinks/referring_domains/live', { target: domain, limit: i === 0 ? 1000 : 200, order_by: ['rank,desc'], exclude_internal_backlinks: true }),
        ]);
        spend(s.cost + rd.cost);
        return { domain, role: i === 0 ? 'client' : 'competitor', rank: Number(s.result?.rank ?? 0), backlinks: Number(s.result?.backlinks ?? 0),
          referringDomains: Number(s.result?.referring_main_domains ?? s.result?.referring_domains ?? 0),
          linking: (rd.result?.items ?? []).map((x: any) => ({ domain: bare(x.domain), rank: Number(x.rank ?? 0) })).filter((x: { domain: string }) => x.domain) as { domain: string; rank: number }[] };
      }));
      const mine = new Set(data[0].linking.map(x => x.domain));
      const gap = new Map<string, { domain: string; competitors: string[]; rank: number }>();
      for (const s of data.slice(1)) for (const l of s.linking) {
        if (mine.has(l.domain) || sites.includes(l.domain) || BIG.test(l.domain)) continue;   // big platforms aren't outreach targets
        const g = gap.get(l.domain) ?? { domain: l.domain, competitors: [], rank: l.rank };
        g.competitors.push(s.domain); g.rank = Math.max(g.rank, l.rank); gap.set(l.domain, g);
      }
      gapRows = [...gap.values()].sort((a, b) => b.competitors.length - a.competitors.length || b.rank - a.rank).slice(0, 150);
      clientLinks = [...mine];
      return { sites: data.map(({ linking, ...s }) => s), gap: gapRows.length, top: gapRows.slice(0, 20) };
    });
    const added = o.backlinks.importGap(m, clientId, gapRows, clientLinks);
    return { ...out, added };
  }

  function overview(m: Member, clientId: string) {
    need(m, clientId, 'competitors', 'view');
    const d = as<{ edit: boolean; owner: boolean; login: string | null; pulls: Record<string, unknown>; rivals: string[]; names: Record<string, string> }>(m, `SELECT json_build_object(
      'edit', current_can('competitors', 'edit'), 'owner', coalesce((current_membership()).is_owner, false),
      'login', (SELECT k.model FROM agency_api_keys k WHERE k.agency_id = current_agency_id() AND k.provider = 'dataforseo'),
      'pulls', (SELECT coalesce(json_object_agg(kind, json_build_object('at', pulled_at, 'by', pulled_by, 'cost', cost_usd, 'result', result, 'error', error)), '{}')
                FROM (SELECT DISTINCT ON (kind) * FROM market_data_pulls WHERE client_id = :'c'::uuid ORDER BY kind, pulled_at DESC) p),
      'rivals', (SELECT coalesce(json_agg(domain ORDER BY created_at), '[]') FROM client_competitors WHERE client_id = :'c'::uuid AND status = 'confirmed'),
      'names', (SELECT coalesce(json_object_agg(domain, name), '{}') FROM client_competitors WHERE client_id = :'c'::uuid AND status = 'confirmed'));`, { c: clientId });
    const connected = q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM clients c JOIN agency_api_keys k ON k.agency_id = c.agency_id AND k.provider = 'dataforseo' WHERE c.id = :'c'::uuid));`, { c: clientId });
    const spent = q<number>(`SELECT to_json(coalesce(sum(cost_usd), 0)) FROM market_data_pulls WHERE client_id = :'c'::uuid AND pulled_at > date_trunc('month', now());`, { c: clientId });
    return { ...d, connected, spentThisMonth: Number(spent), budget: budgetFor(o.db, clientId), ads: d.rivals.map(domain => ({ domain, name: d.names[domain] ?? null, ...adLibraryLinks(domain, d.names[domain]) })) };
  }

  return { saveKey, discover, adKeywords, backlinkGap, overview };
}
export type MarketData = ReturnType<typeof createMarketData>;
