// Competitor traffic estimates (024), from the agency's own DataForSEO account (Google US, English):
//   - for the client, its confirmed competitors (up to 5) or any domain: estimated monthly organic and paid visits,
//     keyword counts, how many rank in the top 3 / top 10, what that organic traffic would cost as ads,
//     12 months of history and the top 20 pages by estimated traffic;
//   - a domain looked up in the last 20 hours is reused (no new charge); at most 30 new look-ups a day per client.
// Estimates come from DataForSEO's ranking data (position × search volume × click-through), not real visits.
import { query, asMember, type DbConfig } from './db.ts';
import { pullGate } from './budget.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import { dataForSeo, bare } from './marketdata.ts';

type Member = SignedIn & { workspace: Workspace };
const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const PER_DAY = 30;
const num = (n: unknown) => { const x = Number(n); return Number.isFinite(x) ? Math.round(x) : 0; };

export interface DomainOverview {
  domain: string;
  organic: { traffic: number; keywords: number; top3: number; top10: number; value: number };
  paid: { traffic: number; keywords: number; value: number };
  history: { month: string; organic: number; paid: number; keywords: number }[];
  pages: { url: string; traffic: number; keywords: number }[];
}

/** DataForSEO's three answers -> one overview. */
export function toOverview(domain: string, rank: any, hist: any, pages: any): DomainOverview {
  const o = rank?.items?.[0]?.metrics?.organic ?? {}, p = rank?.items?.[0]?.metrics?.paid ?? {};
  return {
    domain,
    organic: { traffic: num(o.etv), keywords: num(o.count), top3: num(o.pos_1) + num(o.pos_2_3), top10: num(o.pos_1) + num(o.pos_2_3) + num(o.pos_4_10), value: num(o.estimated_paid_traffic_cost) },
    paid: { traffic: num(p.etv), keywords: num(p.count), value: num(p.estimated_paid_traffic_cost) },
    history: (hist?.items ?? []).filter((i: any) => Number.isInteger(i?.year) && Number.isInteger(i?.month) && i.month >= 1 && i.month <= 12)
      .map((i: any) => ({ month: `${i.year}-${String(i.month).padStart(2, '0')}`, organic: num(i.metrics?.organic?.etv), paid: num(i.metrics?.paid?.etv), keywords: num(i.metrics?.organic?.count) }))
      .sort((a: { month: string }, b: { month: string }) => a.month.localeCompare(b.month)).slice(-12),
    pages: (pages?.items ?? []).map((i: any) => ({ url: String(i.page_address ?? '').slice(0, 500), traffic: num(i.metrics?.organic?.etv), keywords: num(i.metrics?.organic?.count) }))
      .filter((x: { url: string }) => /^https?:\/\//.test(x.url)).sort((a: { traffic: number }, b: { traffic: number }) => b.traffic - a.traffic).slice(0, 20),
  };
}

export function createTraffic(o: { db: DbConfig; secrets: SecretStore; fetchFn?: typeof fetch }) {
  const f = o.fetchFn ?? fetch;
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('competitors', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include Competitors for this client' : 'Your role doesn’t allow this');
  };
  const info = (clientId: string) => q<{ agencyId: string; domain: string | null; rivals: string[] }>(`SELECT json_build_object('agencyId', agency_id, 'domain', domain,
      'rivals', (SELECT coalesce(json_agg(domain ORDER BY created_at), '[]') FROM client_competitors WHERE client_id = c.id AND status = 'confirmed')) FROM clients c WHERE id = :'c'::uuid;`, { c: clientId });
  const credFor = (agencyId: string) => {
    const ref = q<string | null>(`SELECT to_json(secret_ref) FROM agency_api_keys WHERE agency_id = :'a'::uuid AND provider = 'dataforseo';`, { a: agencyId });
    if (!ref) throw new AuthError(409, 'Add the agency’s DataForSEO API login first (Competitors tab, owner only)');
    return o.secrets.get(ref);
  };
  const record = (actor: string, clientId: string, cost: number, result: object, error: string | null = null) =>
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO market_data_pulls (agency_id, client_id, kind, pulled_by, cost_usd, result, error)
         SELECT agency_id, id, 'domain_overview', :'actor', :'cost'::numeric, :'r'::jsonb, nullif(:'e', '') FROM clients WHERE id = :'c'::uuid;
       SELECT 'null'::json; COMMIT;`, { actor, c: clientId, cost: cost.toFixed(4), r: JSON.stringify(result), e: error ?? '' });
  const recent = (clientId: string, domain: string) => q<DomainOverview | null>(`SELECT result FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'domain_overview'
      AND error IS NULL AND result->>'domain' = :'d' AND pulled_at > now() - interval '20 hours' ORDER BY pulled_at DESC LIMIT 1;`, { c: clientId, d: domain });
  const running = new Set<string>();

  /** One domain's overview: reused for 20 hours, else three DataForSEO calls (recorded with their cost). */
  async function lookupOne(m: Member, clientId: string, domain: string): Promise<DomainOverview & { reused: boolean }> {
    const cached = recent(clientId, domain);
    if (cached) return { ...cached, reused: true };
    const c = info(clientId), cred = credFor(c.agencyId);
    pullGate(o.db, clientId, { daily: () => { if (q<number>(`SELECT to_json(count(*)) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'domain_overview' AND error IS NULL AND pulled_at > now() - interval '24 hours';`, { c: clientId }) >= PER_DAY)
      throw new AuthError(429, `That’s ${PER_DAY} traffic look-ups for this client today. Try again tomorrow.`); } });
    const key = `${clientId}|${domain}`;
    if (running.has(key)) throw new AuthError(409, 'Already looking that up');
    running.add(key);
    let cost = 0;
    try {
      const t = { target: domain, location_code: 2840, language_code: 'en' };
      const [rank, hist, pages] = await Promise.all([
        dataForSeo(f, cred, 'POST', '/dataforseo_labs/google/domain_rank_overview/live', t),
        dataForSeo(f, cred, 'POST', '/dataforseo_labs/google/historical_rank_overview/live', t),
        dataForSeo(f, cred, 'POST', '/dataforseo_labs/google/relevant_pages/live', { ...t, limit: 20, order_by: ['metrics.organic.etv,desc'] }),
      ]).then(rs => { rs.forEach(r => { cost += r.cost; }); return rs.map(r => r.result); });
      const out = toOverview(domain, rank, hist, pages);
      record(m.email, clientId, cost, out);
      return { ...out, reused: false };
    } catch (e) { if (e instanceof AuthError) record(m.email, clientId, cost, { domain }, e.message); throw e; }
    finally { running.delete(key); }
  }

  /** Competitors edit: any domain. */
  async function lookup(m: Member, clientId: string, domainIn: string) {
    need(m, clientId, 'edit');
    const domain = bare(domainIn);
    if (!DOMAIN.test(domain)) throw new AuthError(400, 'Enter a domain like example.com');
    return lookupOne(m, clientId, domain);
  }
  /** Competitors edit: the client and its confirmed competitors, side by side. */
  async function compare(m: Member, clientId: string) {
    need(m, clientId, 'edit');
    const c = info(clientId);
    if (!c.domain) throw new AuthError(400, 'Add the client’s website first');
    const sites = [...new Set([bare(c.domain), ...c.rivals.slice(0, 5)])];
    const out: (DomainOverview & { reused: boolean })[] = [];
    for (const d of sites) out.push(await lookupOne(m, clientId, d));
    return { sites: out };
  }

  function overview(m: Member, clientId: string) {
    need(m, clientId, 'view');
    const c = info(clientId);
    const d = as<{ edit: boolean; latest: (DomainOverview & { at: string; by: string })[]; spent: number }>(m, `SELECT json_build_object(
      'edit', current_can('competitors', 'edit'),
      'latest', (SELECT coalesce(json_agg(x.result || jsonb_build_object('at', x.pulled_at, 'by', x.pulled_by) ORDER BY x.pulled_at DESC), '[]') FROM (
        SELECT DISTINCT ON (result->>'domain') result, pulled_at, pulled_by FROM market_data_pulls
        WHERE client_id = :'c'::uuid AND kind = 'domain_overview' AND error IS NULL AND pulled_at > now() - interval '90 days'
        ORDER BY result->>'domain', pulled_at DESC) x),
      'spent', (SELECT coalesce(sum(cost_usd), 0) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'domain_overview' AND pulled_at > date_trunc('month', now())));`, { c: clientId });
    const own = c.domain ? bare(c.domain) : null;
    const connected = q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM agency_api_keys WHERE agency_id = :'a'::uuid AND provider = 'dataforseo'));`, { a: c.agencyId });
    return { edit: d.edit, connected, client: own, rivals: c.rivals.slice(0, 5), spentThisMonth: Number(d.spent),
      sites: d.latest.map(s => ({ ...s, role: s.domain === own ? 'client' : c.rivals.includes(s.domain) ? 'competitor' : 'other' })) };
  }

  return { lookup, compare, overview };
}
export type Traffic = ReturnType<typeof createTraffic>;
