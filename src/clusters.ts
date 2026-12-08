// Keyword clustering (034, Ahrefs parity): groups a keyword list into topics that one page can target.
//   - by wording (free, up to 2,000 keywords, 20 runs a day): main words after dropping filler words and plural or
//     -ing endings; a keyword joins the biggest keyword ("hub") whose words it mostly shares;
//   - by Google results (up to 200 keywords, 3 runs a day): each keyword's Google US top 10 (DataForSEO SERP, depth 10)
//     plus volume, difficulty and intent (DataForSEO Labs keyword_overview); a keyword joins the biggest hub whose top
//     10 shares at least 3 pages with its own. Hubs go biggest first, so clusters don't chain into one another.
// The list is pasted or taken from the client's tracked keywords. Runs are kept (keyword_clusters).
import { query, asMember, type DbConfig } from './db.ts';
import { pullGate } from './budget.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import { dataForSeo } from './marketdata.ts';
import { cleanKeyword } from './keywords.ts';

type Member = SignedIn & { workspace: Workspace };
export interface Kw { keyword: string; volume: number | null; difficulty: number | null; intent: string | null }
export interface Cluster { name: string; volume: number; intent: string | null; keywords: Kw[]; pages: string[] }
export const LIMITS = { words: { max: 2000, perDay: 20 }, serp: { max: 200, perDay: 3 } } as const;
export const SHARED_PAGES = 3;
const STOP = new Set(('a an the for in on of to and or near me my with without at by from vs versus is are do does can i you your what how why who where when which ' +
  'best top good cheap free online get find about into it its this that be').split(' '));
const round = (n: unknown) => { const x = Number(n); return n === null || n === undefined || !Number.isFinite(x) ? null : Math.round(x); };

/** A word without its plural or -ing ending. */
export function stem(w: string): string {
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 4 && /(ch|sh|x|z|ss)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !/(ss|us|is)$/.test(w)) return w.slice(0, -1);
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  return w;
}
/** A keyword's main words, stemmed, sorted, without filler words. */
export function mainWords(k: string): string[] {
  const all = k.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const main = all.filter(w => !STOP.has(w));
  return [...new Set((main.length ? main : all).map(stem))].sort();
}
/** Keywords from pasted text: one per line or comma-separated; lowercased, duplicates dropped. */
export function parseKeywords(text: string): string[] {
  return [...new Set(String(text ?? '').split(/[\n,;]+/).map(cleanKeyword).filter(k => k.length >= 2))];
}
const byHub = (a: Kw, b: Kw) => (b.volume ?? 0) - (a.volume ?? 0) || a.keyword.split(' ').length - b.keyword.split(' ').length || a.keyword.localeCompare(b.keyword);
const topIntent = (l: Kw[]) => { const c = new Map<string, number>(); for (const k of l) if (k.intent) c.set(k.intent, (c.get(k.intent) ?? 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null; };
const finish = (groups: Kw[][], pagesOf?: (l: Kw[]) => string[]): Cluster[] => groups.map(l => ({ name: l[0].keyword, volume: l.reduce((s, k) => s + (k.volume ?? 0), 0),
  intent: topIntent(l), keywords: l, pages: pagesOf ? pagesOf(l) : [] })).sort((a, b) => b.volume - a.volume || b.keywords.length - a.keywords.length);

/** Clusters by wording: a keyword joins a hub when they share at least half their main words, or it adds one word to the hub's. */
export function clusterByWords(list: Kw[]): Cluster[] {
  const sorted = [...list].sort(byHub), sig = new Map(sorted.map(k => [k.keyword, mainWords(k.keyword)]));
  const left = new Set(sorted.map(k => k.keyword)), groups: Kw[][] = [];
  for (const hub of sorted) {
    if (!left.has(hub.keyword)) continue;
    left.delete(hub.keyword);
    const h = sig.get(hub.keyword)!, g = [hub];
    for (const k of sorted) {
      if (!left.has(k.keyword)) continue;
      const s = sig.get(k.keyword)!, both = s.filter(w => h.includes(w)).length, union = new Set([...s, ...h]).size;
      if (h.length && (both / union >= 0.5 || (both === h.length && s.length - h.length <= 1))) { g.push(k); left.delete(k.keyword); }
    }
    groups.push(g);
  }
  return finish(groups);
}
/** A result page as a comparable key: host without www, path without trailing slash, no query. */
export const pageKey = (u: string) => { try { const x = new URL(u); return x.hostname.toLowerCase().replace(/^www\./, '') + x.pathname.replace(/\/+$/, ''); } catch { return ''; } };
/** Clusters by Google results: a keyword joins a hub when their top 10s share at least SHARED_PAGES pages. */
export function clusterBySerp(list: Kw[], serps: Map<string, string[]>): Cluster[] {
  const sorted = [...list].sort(byHub), left = new Set(sorted.map(k => k.keyword)), groups: Kw[][] = [];
  for (const hub of sorted) {
    if (!left.has(hub.keyword)) continue;
    left.delete(hub.keyword);
    const h = new Set(serps.get(hub.keyword) ?? []), g = [hub];
    if (h.size) for (const k of sorted) {
      if (!left.has(k.keyword)) continue;
      if ((serps.get(k.keyword) ?? []).filter(p => h.has(p)).length >= SHARED_PAGES) { g.push(k); left.delete(k.keyword); }
    }
    groups.push(g);
  }
  return finish(groups, l => {
    const c = new Map<string, number>();
    for (const k of l) for (const p of serps.get(k.keyword) ?? []) c.set(p, (c.get(p) ?? 0) + 1);
    return [...c.entries()].filter(([, n]) => n >= Math.min(2, l.length)).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([p]) => p);
  });
}

export function createClusters(o: { db: DbConfig; secrets: SecretStore; fetchFn?: typeof fetch }) {
  const f = o.fetchFn ?? fetch;
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('seo', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include SEO for this client' : 'Your role doesn’t allow this');
  };
  const credRef = (clientId: string) => q<string | null>(`SELECT to_json(k.secret_ref) FROM clients c JOIN agency_api_keys k ON k.agency_id = c.agency_id AND k.provider = 'dataforseo' WHERE c.id = :'c'::uuid;`, { c: clientId });
  const record = (actor: string, clientId: string, cost: number, result: object, error: string | null = null) =>
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO market_data_pulls (agency_id, client_id, kind, pulled_by, cost_usd, result, error)
         SELECT agency_id, id, 'clusters', :'actor', :'cost'::numeric, :'r'::jsonb, nullif(:'e', '') FROM clients WHERE id = :'c'::uuid;
       SELECT 'null'::json; COMMIT;`, { actor, c: clientId, cost: cost.toFixed(4), r: JSON.stringify(result), e: error ?? '' });

  async function run(m: Member, clientId: string, i: { name: string; method: string; source: string; text: string }) {
    need(m, clientId, 'edit');
    const method = i.method === 'serp' ? 'serp' : 'words', lim = LIMITS[method];
    const tracked = q<{ keyword: string; volume: number | null; difficulty: number | null }[]>(`SELECT coalesce(json_agg(json_build_object('keyword', keyword, 'volume', volume, 'difficulty', difficulty)), '[]')
      FROM (SELECT DISTINCT ON (keyword) keyword, volume, difficulty FROM tracked_keywords WHERE client_id = :'c'::uuid AND active ORDER BY keyword, volume DESC NULLS LAST) x;`, { c: clientId });
    const known = new Map(tracked.map(t => [t.keyword, t]));
    const words = i.source === 'tracked' ? tracked.map(t => t.keyword) : parseKeywords(i.text);
    if (words.length < 2) throw new AuthError(400, i.source === 'tracked' ? 'Track at least 2 keywords first, or paste a list' : 'Paste at least 2 keywords, one per line');
    if (words.length > lim.max) throw new AuthError(400, `Up to ${lim.max.toLocaleString('en-US')} keywords ${method === 'serp' ? 'when grouping by Google results' : 'at a time'} (that’s ${words.length.toLocaleString('en-US')})`);
    const daily = () => { if (q<number>(`SELECT to_json(count(*)) FROM keyword_clusters WHERE client_id = :'c'::uuid AND method = :'m' AND created_at > now() - interval '1 day';`, { c: clientId, m: method }) >= lim.perDay)
      throw new AuthError(429, `That’s ${lim.perDay} ${method === 'serp' ? 'Google-results groupings' : 'groupings'} for this client today. Try again tomorrow.`); };
    if (method === 'serp') pullGate(o.db, clientId, { daily }); else daily();   // grouping by wording is free: its limit stays
    let list: Kw[] = words.map(k => ({ keyword: k, volume: known.get(k)?.volume ?? null, difficulty: known.get(k)?.difficulty ?? null, intent: null }));
    let clusters: Cluster[], cost = 0;
    if (method === 'words') clusters = clusterByWords(list);
    else {
      const ref = credRef(clientId);
      if (!ref) throw new AuthError(409, 'Add the agency’s DataForSEO API login first (Competitors tab, owner only)');
      const cred = o.secrets.get(ref), serps = new Map<string, string[]>();
      try {
        const ov = await dataForSeo(f, cred, 'POST', '/dataforseo_labs/google/keyword_overview/live', { keywords: words, location_code: 2840, language_code: 'en' });
        cost += ov.cost;
        const info = new Map<string, any>((ov.result?.items ?? []).map((x: any) => [cleanKeyword(x.keyword), x]));
        list = list.map(k => { const x = info.get(k.keyword); return x ? { keyword: k.keyword, volume: round(x.keyword_info?.search_volume) ?? k.volume,
          difficulty: round(x.keyword_properties?.keyword_difficulty) ?? k.difficulty, intent: String(x.search_intent_info?.main_intent ?? '').replace(/[^a-z]/g, '') || null } : k; });
        for (let s = 0; s < words.length; s += 5) {
          const got = await Promise.allSettled(words.slice(s, s + 5).map(async k => {
            const r = await dataForSeo(f, cred, 'POST', '/serp/google/organic/live/advanced', { keyword: k, location_code: 2840, language_code: 'en', device: 'desktop', depth: 10 });
            cost += r.cost;
            serps.set(k, [...new Set<string>((r.result?.items ?? []).filter((x: any) => x?.type === 'organic').map((x: any) => pageKey(String(x.url ?? ''))).filter(Boolean))].slice(0, 10));
          }));
          const bad = got.find(g => g.status === 'rejected') as PromiseRejectedResult | undefined;
          if (bad) throw bad.reason;
        }
      } catch (e) {
        const msg = e instanceof AuthError ? e.message : 'DataForSEO couldn’t do that';
        record(m.email, clientId, cost, { keywords: words.length }, msg);
        throw e instanceof AuthError ? e : new AuthError(502, msg);
      }
      clusters = clusterBySerp(list, serps);
    }
    const name = String(i.name ?? '').replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 120) || `${words.length} keywords ${method === 'serp' ? 'by Google results' : 'by wording'}`;
    const id = q<string>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO keyword_clusters (agency_id, client_id, name, method, keywords, clusters, cost_usd, created_by)
        SELECT agency_id, id, :'n', :'m', :'k'::int, :'cl'::jsonb, :'cost'::numeric, :'actor' FROM clients WHERE id = :'c'::uuid RETURNING to_json(id); COMMIT;`,
      { actor: m.email, c: clientId, n: name, m: method, k: String(words.length), cl: JSON.stringify(clusters), cost: cost.toFixed(4) });
    if (method === 'serp') record(m.email, clientId, cost, { run: id, keywords: words.length, clusters: clusters.length });
    return { id, keywords: words.length, clusters: clusters.length, cost: Math.round(cost * 10000) / 10000 };
  }

  function get(m: Member, runId: string) {
    const r = as<{ id: string; clientId: string } & Record<string, unknown> | null>(m, `SELECT json_build_object('id', id, 'clientId', client_id, 'name', name, 'method', method, 'keywords', keywords,
      'clusters', clusters, 'cost', cost_usd, 'by', created_by, 'at', created_at) FROM keyword_clusters WHERE id = :'i'::uuid;`, { i: runId });
    if (!r) throw new AuthError(404, 'Not found');
    need(m, r.clientId, 'view');
    return r;
  }
  function overview(m: Member, clientId: string) {
    need(m, clientId, 'view');
    return as<Record<string, unknown>>(m, `SELECT json_build_object('edit', current_can('seo', 'edit'), 'connected', :'conn'::boolean, 'limits', :'lim'::jsonb,
      'tracked', (SELECT count(DISTINCT keyword) FROM tracked_keywords WHERE client_id = :'c'::uuid AND active),
      'runs', (SELECT coalesce(json_agg(json_build_object('id', id, 'name', name, 'method', method, 'keywords', keywords, 'clusters', jsonb_array_length(clusters), 'cost', cost_usd, 'by', created_by, 'at', created_at)
                 ORDER BY created_at DESC), '[]') FROM (SELECT * FROM keyword_clusters WHERE client_id = :'c'::uuid ORDER BY created_at DESC LIMIT 30) x));`,
      { c: clientId, conn: String(!!credRef(clientId)), lim: JSON.stringify(LIMITS) });
  }
  return { run, get, overview };
}
export type Clusters = ReturnType<typeof createClusters>;
