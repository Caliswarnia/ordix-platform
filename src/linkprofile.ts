// Backlink analytics (025) for the client or any domain, from the agency's own DataForSEO account (Backlinks API):
// authority (0-1000), backlinks, referring domains, follow share, spam score, 12 months of history, the strongest
// links (one per linking site), top anchors, top referring domains and links lost in the last 90 days.
// A domain looked up in the last 20 hours is reused (no new charge); at most 20 new look-ups a day per client.
// Backlinks view to see; Backlinks edit to look up (it spends the agency's DataForSEO money).
import { query, asMember, type DbConfig } from './db.ts';
import { pullGate } from './budget.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import { dataForSeo, bare } from './marketdata.ts';

type Member = SignedIn & { workspace: Workspace };
const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const PER_DAY = 20;
const n = (x: unknown) => { const v = Number(x); return Number.isFinite(v) ? Math.round(v) : 0; };
const web = (u: unknown) => { const s = String(u ?? '').slice(0, 1000); return /^https?:\/\//.test(s) ? s : null; };
const text = (s: unknown, max = 200) => String(s ?? '').replace(/[\x00-\x1f]/g, ' ').trim().slice(0, max);
const day = (s: unknown) => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(s ?? '')); return m ? m[1] : null; };

export interface LinkProfile {
  domain: string;
  summary: { authority: number; backlinks: number; referringDomains: number; followShare: number | null; spamScore: number; broken: number };
  history: { month: string; backlinks: number; referringDomains: number; newDomains: number; lostDomains: number }[];
  links: { from: string; fromUrl: string | null; to: string | null; anchor: string; follow: boolean; authority: number; firstSeen: string | null }[];
  anchors: { anchor: string; backlinks: number; referringDomains: number }[];
  domains: { domain: string; authority: number; backlinks: number; firstSeen: string | null }[];
  lost: { from: string; fromUrl: string | null; to: string | null; anchor: string; authority: number; lostOn: string | null }[];
}

/** DataForSEO's answers -> one profile (untrusted values cleaned and capped). */
export function toProfile(domain: string, r: { summary: any; history: any; links: any; anchors: any; domains: any; lost: any }): LinkProfile {
  const s = r.summary ?? {}, total = n(s.backlinks), nofollow = n(s.referring_links_attributes?.nofollow);
  const link = (i: any) => ({ from: bare(i?.domain_from ?? ''), fromUrl: web(i?.url_from), to: web(i?.url_to), anchor: text(i?.anchor), authority: n(i?.domain_from_rank) });
  return {
    domain,
    summary: { authority: n(s.rank), backlinks: total, referringDomains: n(s.referring_main_domains ?? s.referring_domains), followShare: total ? Math.round((1 - Math.min(nofollow, total) / total) * 100) : null,
      spamScore: n(s.backlinks_spam_score), broken: n(s.broken_backlinks) },
    history: (r.history?.items ?? []).map((i: any) => ({ month: (day(i?.date) ?? '').slice(0, 7), backlinks: n(i?.backlinks), referringDomains: n(i?.referring_main_domains ?? i?.referring_domains),
      newDomains: n(i?.new_referring_main_domains ?? i?.new_referring_domains), lostDomains: n(i?.lost_referring_main_domains ?? i?.lost_referring_domains) }))
      .filter((h: { month: string }) => /^\d{4}-\d{2}$/.test(h.month)).sort((a: { month: string }, b: { month: string }) => a.month.localeCompare(b.month)).slice(-12),
    links: (r.links?.items ?? []).map((i: any) => ({ ...link(i), follow: i?.dofollow === true, firstSeen: day(i?.first_seen) })).filter((x: { from: string }) => x.from).slice(0, 100),
    anchors: (r.anchors?.items ?? []).map((i: any) => ({ anchor: text(i?.anchor), backlinks: n(i?.backlinks), referringDomains: n(i?.referring_main_domains ?? i?.referring_domains) })).slice(0, 30),
    domains: (r.domains?.items ?? []).map((i: any) => ({ domain: bare(i?.domain ?? ''), authority: n(i?.rank), backlinks: n(i?.backlinks), firstSeen: day(i?.first_seen) })).filter((x: { domain: string }) => x.domain).slice(0, 50),
    lost: (r.lost?.items ?? []).map((i: any) => ({ ...link(i), lostOn: day(i?.lost_date ?? i?.last_seen) })).filter((x: { from: string }) => x.from).slice(0, 30),
  };
}

export function createLinkProfile(o: { db: DbConfig; secrets: SecretStore; fetchFn?: typeof fetch; now?: () => number }) {
  const f = o.fetchFn ?? fetch, now = o.now ?? Date.now;
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('backlinks', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include Backlinks for this client' : 'Your role doesn’t allow this');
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
         SELECT agency_id, id, 'backlink_profile', :'actor', :'cost'::numeric, :'r'::jsonb, nullif(:'e', '') FROM clients WHERE id = :'c'::uuid;
       SELECT 'null'::json; COMMIT;`, { actor, c: clientId, cost: cost.toFixed(4), r: JSON.stringify(result), e: error ?? '' });
  const running = new Set<string>();

  /** Backlinks edit: the client's own profile (no domain) or any domain's. */
  async function lookup(m: Member, clientId: string, domainIn: string) {
    need(m, clientId, 'edit');
    const c = info(clientId);
    const domain = bare(domainIn || c.domain || '');
    if (!DOMAIN.test(domain)) throw new AuthError(400, domainIn ? 'Enter a domain like example.com' : 'Add the client’s website first');
    const cached = q<LinkProfile | null>(`SELECT result FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'backlink_profile' AND error IS NULL
      AND result->>'domain' = :'d' AND pulled_at > now() - interval '20 hours' ORDER BY pulled_at DESC LIMIT 1;`, { c: clientId, d: domain });
    if (cached) return { ...cached, reused: true };
    const cred = credFor(c.agencyId);
    pullGate(o.db, clientId, { daily: () => { if (q<number>(`SELECT to_json(count(*)) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'backlink_profile' AND error IS NULL AND pulled_at > now() - interval '24 hours';`, { c: clientId }) >= PER_DAY)
      throw new AuthError(429, `That’s ${PER_DAY} backlink look-ups for this client today. Try again tomorrow.`); } });
    const key = `${clientId}|${domain}`;
    if (running.has(key)) throw new AuthError(409, 'Already looking that up');
    running.add(key);
    let cost = 0;
    try {
      const from = new Date(now() - 365 * 864e5).toISOString().slice(0, 10), lostFrom = new Date(now() - 90 * 864e5).toISOString().slice(0, 10);
      const t = { target: domain, include_subdomains: true };
      const call = (path: string, task: object) => dataForSeo(f, cred, 'POST', path, task).then(r => { cost += r.cost; return r.result; });
      const [summary, history, links, anchors, domains, lost] = await Promise.all([
        call('/backlinks/summary/live', t),
        call('/backlinks/history/live', { target: domain, date_from: from }),
        call('/backlinks/backlinks/live', { ...t, mode: 'one_per_domain', limit: 100, order_by: ['domain_from_rank,desc'], exclude_internal_backlinks: true }),
        call('/backlinks/anchors/live', { ...t, limit: 30, order_by: ['referring_main_domains,desc'] }),
        call('/backlinks/referring_domains/live', { ...t, limit: 50, order_by: ['rank,desc'], exclude_internal_backlinks: true }),
        call('/backlinks/backlinks/live', { ...t, mode: 'as_is', limit: 30, order_by: ['domain_from_rank,desc'], filters: [['is_lost', '=', true], 'and', ['last_seen', '>=', lostFrom]] }),
      ]);
      const out = toProfile(domain, { summary, history, links, anchors, domains, lost });
      record(m.email, clientId, cost, out);
      return { ...out, reused: false };
    } catch (e) { if (e instanceof AuthError) record(m.email, clientId, cost, { domain }, e.message); throw e; }
    finally { running.delete(key); }
  }

  function overview(m: Member, clientId: string) {
    need(m, clientId, 'view');
    const c = info(clientId);
    const d = as<{ edit: boolean; latest: (LinkProfile & { at: string; by: string })[]; spent: number }>(m, `SELECT json_build_object(
      'edit', current_can('backlinks', 'edit'),
      'latest', (SELECT coalesce(json_agg(x.result || jsonb_build_object('at', x.pulled_at, 'by', x.pulled_by) ORDER BY x.pulled_at DESC), '[]') FROM (
        SELECT DISTINCT ON (result->>'domain') result, pulled_at, pulled_by FROM market_data_pulls
        WHERE client_id = :'c'::uuid AND kind = 'backlink_profile' AND error IS NULL AND pulled_at > now() - interval '90 days'
        ORDER BY result->>'domain', pulled_at DESC) x),
      'spent', (SELECT coalesce(sum(cost_usd), 0) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'backlink_profile' AND pulled_at > date_trunc('month', now())));`, { c: clientId });
    const own = c.domain ? bare(c.domain) : null;
    const connected = q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM agency_api_keys WHERE agency_id = :'a'::uuid AND provider = 'dataforseo'));`, { a: c.agencyId });
    return { edit: d.edit, connected, client: own, rivals: c.rivals.slice(0, 5), spentThisMonth: Number(d.spent),
      profiles: d.latest.map(p => ({ ...p, role: p.domain === own ? 'client' : c.rivals.includes(p.domain) ? 'competitor' : 'other' })) };
  }

  return { lookup, overview };
}
export type LinkProfiles = ReturnType<typeof createLinkProfile>;
