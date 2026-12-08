// Keywords (023): keyword research and rank tracking from the agency's own DataForSEO account.
//   - research (SEO edit): ideas for a seed keyword with search volume, difficulty (0-100), cost per click, intent
//     and the 12-month trend, plus the questions people ask; at most 40 a day per client;
//   - ranking now (SEO edit, once a day): the keywords the client's site already ranks for in Google (US);
//   - tracking (SEO edit): up to 200 keywords per client, each for a location ("Phoenix,Arizona,United States")
//     and device, checked in Google's top 100 once a day (scheduled, or "Check now"), kept as history.
// Every pull is recorded in market_data_pulls with what DataForSEO charged; the tab shows this month's spend.
import { query, asMember, type DbConfig } from './db.ts';
import { pullGate, lastPullAt } from './budget.ts';
import { topPages } from './volatility.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import { dataForSeo, bare } from './marketdata.ts';

type Member = SignedIn & { workspace: Workspace };
const LOCATION = /^[A-Za-z .'-]+(,[A-Za-z .'-]+){0,3}$/;
const QUESTION = /^(who|what|when|where|why|how|which|can|is|are|does|do|should|will)\b/;
const RESEARCH_PER_DAY = 40;
const round = (n: unknown, d = 0) => { const x = Number(n); return Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null; };

export function cleanKeyword(k: unknown): string {
  return String(k ?? '').toLowerCase().replace(/[\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}
export function cleanLocation(l: unknown): string {
  const s = String(l ?? '').trim().replace(/\s*,\s*/g, ',') || 'United States';
  if (!LOCATION.test(s) || s.length > 120) throw new AuthError(400, 'Enter a location like “United States” or “Phoenix,Arizona,United States”');
  return s;
}
/** The client's best organic position in a Google results page (rank among organic results), and what else the page shows. */
export function findRank(items: any[], domain: string): { position: number | null; url: string | null; features: string[] } {
  const own = bare(domain);
  const features = [...new Set(items.map(i => String(i?.type ?? '')).filter(t => t && t !== 'organic' && /^[a-z_]{2,40}$/.test(t)))].sort();
  const hit = items.filter(i => i?.type === 'organic').map(i => ({ ...i, d: bare(i.domain ?? i.url ?? '') }))
    .filter(i => i.d === own || i.d.endsWith('.' + own)).sort((a, b) => Number(a.rank_group) - Number(b.rank_group))[0];
  const pos = hit ? Number(hit.rank_group ?? hit.rank_absolute) : NaN;
  return { position: Number.isInteger(pos) && pos >= 1 && pos <= 100 ? pos : null, url: hit ? String(hit.url ?? '').slice(0, 2000) || null : null, features };
}

/** From the same results page: the competitors' positions (Share of Voice) and Google's AI Overview, and whether it cites the client. */
export function serpExtras(items: any[], rivals: string[], domain: string): { rivals: Record<string, number | null>; aiOverview: boolean; aiCited: boolean } {
  const own = bare(domain), out: Record<string, number | null> = {};
  for (const r of rivals.slice(0, 5)) out[bare(r)] = findRank(items, r).position;
  const ai = items.filter(i => i?.type === 'ai_overview');
  const refs = ai.flatMap(a => [...(a.references ?? []), ...(a.items ?? []).flatMap((x: any) => x?.references ?? [])]);
  return { rivals: out, aiOverview: ai.length > 0, aiCited: !!own && refs.some((r: any) => { const d = bare(r?.domain ?? r?.url ?? ''); return d === own || d.endsWith('.' + own); }) };
}
/** Google AI Mode answer: is the site cited, which rivals are, and the top cited domains (in order, up to 10). */
export function aiModeCitations(items: any[], rivals: string[], domain: string): { cited: boolean; rivals: Record<string, boolean>; sources: string[] } {
  const refs: any[] = [];
  const walk = (x: any, depth: number) => {
    if (!x || typeof x !== 'object' || depth > 4) return;
    for (const r of x.references ?? []) refs.push(r);
    for (const c of x.items ?? []) walk(c, depth + 1);
  };
  for (const i of items) walk(i, 0);
  const doms = refs.map(r => bare(String(r?.domain || r?.url || ''))).filter(Boolean);
  const has = (d: string) => { const b = bare(d); return !!b && doms.some(x => x === b || x.endsWith('.' + b)); };
  const out: Record<string, boolean> = {};
  for (const r of rivals.slice(0, 5)) out[bare(r)] = has(r);
  return { cited: has(domain), rivals: out, sources: [...new Set(doms)].slice(0, 10) };
}
/** Estimated share of clicks: volume-weighted click-through by position (top 20), per domain, 0-100. */
const CTR = [0, 0.28, 0.15, 0.11, 0.08, 0.07, 0.05, 0.04, 0.03, 0.025, 0.02];
export const ctrAt = (p: number | null | undefined) => !p ? 0 : p <= 10 ? CTR[p] : p <= 20 ? 0.01 : 0;
export function shareOfVoice(rows: { volume: number | null; position: number | null; rivals?: Record<string, number | null> | null }[], domain: string) {
  const total = rows.reduce((a, r) => a + (r.volume ?? 0), 0);
  if (!total) return [];
  const doms = [bare(domain), ...new Set(rows.flatMap(r => Object.keys(r.rivals ?? {})))];
  return doms.map((d, i) => ({ domain: d, client: i === 0,
    share: Math.round(1000 * rows.reduce((a, r) => a + (r.volume ?? 0) * ctrAt(i === 0 ? r.position : r.rivals?.[d]), 0) / total) / 10 }))
    .sort((a, b) => b.share - a.share);
}

export function createKeywords(o: { db: DbConfig; secrets: SecretStore; fetchFn?: typeof fetch }) {
  const f = o.fetchFn ?? fetch;
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('seo', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include SEO for this client' : 'Your role doesn’t allow this');
  };
  const client = (clientId: string) => q<{ agencyId: string; domain: string | null } | null>(`SELECT json_build_object('agencyId', agency_id, 'domain', domain) FROM clients WHERE id = :'c'::uuid;`, { c: clientId });
  const credFor = (agencyId: string) => {
    const ref = q<string | null>(`SELECT to_json(secret_ref) FROM agency_api_keys WHERE agency_id = :'a'::uuid AND provider = 'dataforseo';`, { a: agencyId });
    if (!ref) throw new AuthError(409, 'Add the agency’s DataForSEO API login first (Competitors tab, owner only)');
    return o.secrets.get(ref);
  };
  const record = (actor: string, clientId: string, kind: string, cost: number, result: object, error: string | null = null) =>
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO market_data_pulls (agency_id, client_id, kind, pulled_by, cost_usd, result, error)
         SELECT agency_id, id, :'k', :'actor', :'cost'::numeric, :'r'::jsonb, nullif(:'e', '') FROM clients WHERE id = :'c'::uuid;
       SELECT 'null'::json; COMMIT;`, { actor, c: clientId, k: kind, cost: cost.toFixed(4), r: JSON.stringify(result), e: error ?? '' });
  const pulls = (clientId: string, kind: string, hours: number) =>
    q<number>(`SELECT to_json(count(*)) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = :'k' AND error IS NULL AND pulled_at > now() - make_interval(hours => :'h'::int);`, { c: clientId, k: kind, h: String(hours) });
  /** A paid pull: recorded with its cost, or with the error (and whatever was spent before it). */
  async function paid<T extends object>(actor: string, clientId: string, kind: string, run: (cred: string, domain: string, spend: (n: number) => void) => Promise<T>) {
    const c = client(clientId);
    if (!c) throw new AuthError(404, 'Not found');
    const cred = credFor(c.agencyId);
    let cost = 0;
    try {
      const out = await run(cred, c.domain ?? '', n => { cost += n; });
      record(actor, clientId, kind, cost, out);
      return { ...out, cost: round(cost, 4) };
    } catch (e) { if (e instanceof AuthError) record(actor, clientId, kind, cost, {}, e.message); throw e; }
  }

  /** Keyword ideas for a seed, with volume, difficulty, cost per click, intent, trend; questions listed apart. */
  async function research(m: Member, clientId: string, seedIn: string, locationIn: string) {
    need(m, clientId, 'edit');
    const seed = cleanKeyword(seedIn), location = cleanLocation(locationIn);
    if (seed.length < 2) throw new AuthError(400, 'Enter a keyword to research');
    pullGate(o.db, clientId, { daily: () => { if (pulls(clientId, 'keyword_ideas', 24) >= RESEARCH_PER_DAY) throw new AuthError(429, `That’s ${RESEARCH_PER_DAY} research pulls for this client today. Try again tomorrow.`); } });
    return paid(m.email, clientId, 'keyword_ideas', async (cred, _d, spend) => {
      const r = await dataForSeo(f, cred, 'POST', '/dataforseo_labs/google/keyword_ideas/live', { keywords: [seed], location_name: location, language_code: 'en',
        limit: 100, include_seed_keyword: true, order_by: ['keyword_info.search_volume,desc'] });
      spend(r.cost);
      const items = (r.result?.items ?? []).map((i: any) => ({ keyword: cleanKeyword(i.keyword), volume: round(i.keyword_info?.search_volume) ?? 0,
        difficulty: round(i.keyword_properties?.keyword_difficulty), cpc: round(i.keyword_info?.cpc, 2), competition: round(i.keyword_info?.competition, 2),
        intent: String(i.search_intent_info?.main_intent ?? '').replace(/[^a-z]/g, '') || null,
        trend: (i.keyword_info?.monthly_searches ?? []).slice(0, 12).reverse().map((x: any) => round(x?.search_volume) ?? 0) }))
        .filter((i: { keyword: string }) => i.keyword).slice(0, 100);
      return { seed, location, items, questions: items.filter((i: { keyword: string }) => QUESTION.test(i.keyword)).map((i: { keyword: string }) => i.keyword).slice(0, 30) };
    });
  }

  /** The keywords the client's site ranks for now in Google (US), once a day. */
  async function ranking(m: Member, clientId: string) {
    need(m, clientId, 'edit');
    if (!client(clientId)?.domain) throw new AuthError(400, 'Add the client’s website first');
    pullGate(o.db, clientId, { daily: () => { if (pulls(clientId, 'ranked_keywords', 20)) throw new AuthError(429, 'Already pulled today. The list below is current; try again tomorrow.'); }, last: () => lastPullAt(o.db, clientId, 'ranked_keywords') });
    return paid(m.email, clientId, 'ranked_keywords', async (cred, domain, spend) => {
      const r = await dataForSeo(f, cred, 'POST', '/dataforseo_labs/google/ranked_keywords/live', { target: bare(domain), location_code: 2840, language_code: 'en',
        item_types: ['organic'], limit: 200, order_by: ['keyword_data.keyword_info.search_volume,desc'] });
      spend(r.cost);
      const items = (r.result?.items ?? []).map((i: any) => ({ keyword: cleanKeyword(i.keyword_data?.keyword), volume: round(i.keyword_data?.keyword_info?.search_volume) ?? 0,
        difficulty: round(i.keyword_data?.keyword_properties?.keyword_difficulty), cpc: round(i.keyword_data?.keyword_info?.cpc, 2),
        position: round(i.ranked_serp_element?.serp_item?.rank_group), url: String(i.ranked_serp_element?.serp_item?.url ?? '').slice(0, 500) || null,
        traffic: round(i.ranked_serp_element?.serp_item?.etv) ?? 0 })).filter((i: { keyword: string }) => i.keyword);
      return { total: round(r.result?.total_count) ?? items.length, traffic: round(r.result?.metrics?.organic?.etv) ?? null, items };
    });
  }

  /** Content Gap: keywords up to 3 competitors rank for (Google US, top 100) and the client doesn't. 3 a day. */
  async function gap(m: Member, clientId: string, domainsIn: string[]) {
    need(m, clientId, 'edit');
    const c = client(clientId);
    if (!c?.domain) throw new AuthError(400, 'Add the client’s website first');
    const own = bare(c.domain);
    let rivals = domainsIn.map(d => bare(String(d ?? '').trim())).filter(d => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) && d !== own && !d.endsWith('.' + own));
    if (!rivals.length) rivals = q<string[]>(`SELECT coalesce(json_agg(domain ORDER BY created_at), '[]') FROM client_competitors WHERE client_id = :'c'::uuid AND status = 'confirmed';`, { c: clientId }).map(bare);
    rivals = [...new Set(rivals)].slice(0, 3);
    if (!rivals.length) throw new AuthError(400, 'Confirm competitors in the Competitors tab, or enter up to 3 competitor domains');
    pullGate(o.db, clientId, { daily: () => { if (pulls(clientId, 'content_gap', 24) >= 3) throw new AuthError(429, 'That’s 3 content gap pulls for this client today. Try again tomorrow.'); } });
    return paid(m.email, clientId, 'content_gap', async (cred, _d, spend) => {
      const merged = new Map<string, { keyword: string; volume: number; difficulty: number | null; cpc: number | null; intent: string | null; rivals: Record<string, number> }>();
      for (const r of rivals) {
        const x = await dataForSeo(f, cred, 'POST', '/dataforseo_labs/google/domain_intersection/live', { target1: r, target2: own, location_code: 2840, language_code: 'en',
          intersections: false, item_types: ['organic'], limit: 300, order_by: ['keyword_data.keyword_info.search_volume,desc'] });
        spend(x.cost);
        for (const i of x.result?.items ?? []) {
          const k = cleanKeyword(i.keyword_data?.keyword), pos = round(i.first_domain_serp_element?.rank_group);
          if (!k || !pos) continue;
          const e = merged.get(k) ?? { keyword: k, volume: round(i.keyword_data?.keyword_info?.search_volume) ?? 0, difficulty: round(i.keyword_data?.keyword_properties?.keyword_difficulty),
            cpc: round(i.keyword_data?.keyword_info?.cpc, 2), intent: String(i.keyword_data?.search_intent_info?.main_intent ?? '').replace(/[^a-z]/g, '') || null, rivals: {} };
          e.rivals[r] = pos; merged.set(k, e);
        }
      }
      const items = [...merged.values()].map(e => ({ ...e, shared: Object.keys(e.rivals).length, best: Math.min(...Object.values(e.rivals)) }))
        .sort((a, b) => b.shared - a.shared || b.volume - a.volume).slice(0, 300);
      return { domains: rivals, total: merged.size, items };
    });
  }

  /** Adds keywords to tracking (or resumes them); numbers come from the research table when given. */
  function track(m: Member, clientId: string, list: { keyword: unknown; volume?: unknown; difficulty?: unknown; cpc?: unknown }[], locationIn: string, deviceIn: string) {
    need(m, clientId, 'edit');
    const location = cleanLocation(locationIn), device = deviceIn === 'mobile' ? 'mobile' : 'desktop';
    const rows = list.slice(0, 50).map(k => {
      const clamp = (n: unknown, lo: number, hi: number) => { const x = Number(n); return n === null || n === undefined || n === '' || !Number.isFinite(x) ? null : Math.min(hi, Math.max(lo, x)); };
      return { keyword: cleanKeyword(k.keyword), volume: clamp(k.volume, 0, 1e9), difficulty: clamp(k.difficulty, 0, 100), cpc: clamp(k.cpc, 0, 1e5) };
    }).filter(k => k.keyword);
    if (!rows.length) throw new AuthError(400, 'Enter at least one keyword');
    try {
      return { added: as<number>(m, `WITH x AS (INSERT INTO tracked_keywords (client_id, keyword, location, device, volume, difficulty, cpc, added_by)
          SELECT :'c'::uuid, r.keyword, :'loc', :'dev', round(r.volume)::int, round(r.difficulty)::int, r.cpc, :'__actor'
            FROM jsonb_to_recordset(:'rows'::jsonb) AS r(keyword text, volume numeric, difficulty numeric, cpc numeric)
          ON CONFLICT (client_id, keyword, location, device) DO UPDATE SET active = true RETURNING 1) SELECT to_json(count(*)) FROM x;`,
        { c: clientId, loc: location, dev: device, rows: JSON.stringify(rows) }) };
    } catch (e) {
      const msg = String((e as { stderr?: string }).stderr ?? '');
      if (/up to 200 keywords/.test(msg)) throw new AuthError(400, 'A client can track up to 200 keywords. Pause some first.');
      throw new AuthError(400, 'Check the keywords and try again');
    }
  }
  function setActive(m: Member, id: string, active: boolean) {
    const c = as<string | null>(m, `SELECT to_json(client_id) FROM tracked_keywords WHERE id = :'i'::uuid;`, { i: id });
    if (!c) throw new AuthError(404, 'Not found');
    need(m, c, 'edit');
    try { as(m, `UPDATE tracked_keywords SET active = :'a'::boolean WHERE id = :'i'::uuid; SELECT 'null'::json;`, { i: id, a: String(active) }); }
    catch { throw new AuthError(400, 'A client can track up to 200 keywords. Pause some first.'); }
  }

  /** Checks today's positions for a client's active keywords not yet checked today (5 at a time). */
  const checking = new Set<string>();
  async function checkClient(clientId: string, actor: string): Promise<{ checked: number; cost: number | null }> {
    if (checking.has(clientId)) throw new AuthError(409, 'Already checking');
    const todo = q<{ id: string; keyword: string; location: string; device: string; aiMode: boolean }[]>(`SELECT coalesce(json_agg(json_build_object('id', t.id, 'keyword', t.keyword, 'location', t.location, 'device', t.device, 'aiMode', t.ai_mode)), '[]')
      FROM tracked_keywords t WHERE t.client_id = :'c'::uuid AND t.active AND NOT EXISTS (SELECT 1 FROM keyword_ranks r WHERE r.tracked_id = t.id AND r.checked_on = current_date);`, { c: clientId });
    if (!todo.length) return { checked: 0, cost: 0 };
    const rivals = q<string[]>(`SELECT coalesce(json_agg(domain ORDER BY created_at), '[]') FROM (SELECT domain, created_at FROM client_competitors WHERE client_id = :'c'::uuid AND status = 'confirmed' ORDER BY created_at LIMIT 5) x;`, { c: clientId });
    checking.add(clientId);
    try {
      return await paid(actor, clientId, 'rank_check', async (cred, domain, spend) => {
        if (!domain) throw new AuthError(400, 'Add the client’s website first');
        let checked = 0;
        for (let i = 0; i < todo.length; i += 5) await Promise.all(todo.slice(i, i + 5).map(async t => {
          const r = await dataForSeo(f, cred, 'POST', '/serp/google/organic/live/advanced', { keyword: t.keyword, location_name: t.location, language_code: 'en', device: t.device, depth: 100 });
          spend(r.cost);
          const items = r.result?.items ?? [], hit = findRank(items, domain), x = serpExtras(items, rivals, domain);
          // AI Mode (opted-in keywords only): a failure there doesn't lose the day's rank.
          let am: ReturnType<typeof aiModeCitations> | null = null;
          if (t.aiMode) {
            try {
              const a = await dataForSeo(f, cred, 'POST', '/serp/google/ai_mode/live/advanced', { keyword: t.keyword, location_name: t.location, language_code: 'en', device: t.device });
              spend(a.cost);
              am = aiModeCitations(a.result?.items ?? [], rivals, domain);
            } catch (e) { if (!(e instanceof AuthError)) throw e; }
          }
          q(`INSERT INTO keyword_ranks (tracked_id, checked_on, position, url, features, rivals, ai_overview, ai_cited, top10, ai_mode_cited, ai_mode_rivals, ai_mode_sources)
             VALUES (:'t'::uuid, current_date, nullif(:'p', '')::int, nullif(:'u', ''), :'f'::text[], :'rv'::jsonb, :'ao'::boolean, :'ac'::boolean, ARRAY(SELECT jsonb_array_elements_text(:'tp'::jsonb)),
               nullif(:'mc', '')::boolean, nullif(:'mr', '')::jsonb, CASE WHEN :'ms' = '' THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(nullif(:'ms', '')::jsonb)) END)
             ON CONFLICT DO NOTHING; SELECT 'null'::json;`, { t: t.id, p: hit.position === null ? '' : String(hit.position), u: hit.url ?? '', f: `{${hit.features.join(',')}}`,
             rv: JSON.stringify(x.rivals), ao: String(x.aiOverview), ac: String(x.aiCited), tp: JSON.stringify(topPages(items)),
             mc: am ? String(am.cited) : '', mr: am ? JSON.stringify(am.rivals) : '', ms: am ? JSON.stringify(am.sources) : '' });
          checked++;
        }));
        return { checked };
      });
    } finally { checking.delete(clientId); }
  }
  /** Turns Google AI Mode checking on or off for one tracked keyword (up to 50 a client). */
  function setAiMode(m: Member, id: string, on: boolean) {
    const c = as<string | null>(m, `SELECT to_json(client_id) FROM tracked_keywords WHERE id = :'i'::uuid;`, { i: id });
    if (!c) throw new AuthError(404, 'Not found');
    need(m, c, 'edit');
    try { as(m, `UPDATE tracked_keywords SET ai_mode = :'a'::boolean WHERE id = :'i'::uuid; SELECT 'null'::json;`, { i: id, a: String(on) }); }
    catch { throw new AuthError(400, 'A client can check up to 50 keywords in AI Mode. Turn some off first.'); }
  }
  async function checkNow(m: Member, clientId: string) { need(m, clientId, 'edit'); return checkClient(clientId, m.email); }
  /** The daily job: clients with keywords not checked today, whose agency has DataForSEO and may act (billing). */
  async function runDue(): Promise<number> {
    const due = q<string[]>(`SELECT coalesce(json_agg(DISTINCT t.client_id), '[]') FROM tracked_keywords t JOIN clients c ON c.id = t.client_id JOIN agencies a ON a.id = c.agency_id
      WHERE t.active AND c.archived_at IS NULL AND c.domain IS NOT NULL AND a.status = 'active' AND agency_may_act(a.id)
        AND EXISTS (SELECT 1 FROM agency_api_keys k WHERE k.agency_id = a.id AND k.provider = 'dataforseo')
        AND NOT EXISTS (SELECT 1 FROM keyword_ranks r WHERE r.tracked_id = t.id AND r.checked_on = current_date);`);
    for (const id of due.slice(0, 10)) { try { await checkClient(id, 'system:rank-tracker'); } catch (e) { if (!(e instanceof AuthError)) console.error(e); } }
    return Math.min(due.length, 10);
  }

  function overview(m: Member, clientId: string) {
    need(m, clientId, 'view');
    const d = as<Record<string, any>>(m, `SELECT json_build_object(
      'edit', current_can('seo', 'edit'),
      'connected', EXISTS (SELECT 1 FROM clients c JOIN agency_api_keys k ON k.agency_id = c.agency_id AND k.provider = 'dataforseo' WHERE c.id = :'c'::uuid),
      'research', (SELECT json_build_object('at', pulled_at, 'by', pulled_by, 'result', result) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'keyword_ideas' AND error IS NULL ORDER BY pulled_at DESC LIMIT 1),
      'ranking', (SELECT json_build_object('at', pulled_at, 'by', pulled_by, 'result', result) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'ranked_keywords' AND error IS NULL ORDER BY pulled_at DESC LIMIT 1),
      'gap', (SELECT json_build_object('at', pulled_at, 'by', pulled_by, 'result', result) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'content_gap' AND error IS NULL ORDER BY pulled_at DESC LIMIT 1),
      'domain', (SELECT domain FROM clients WHERE id = :'c'::uuid),
      'competitors', (SELECT coalesce(json_agg(domain ORDER BY created_at), '[]') FROM client_competitors WHERE client_id = :'c'::uuid AND status = 'confirmed'),
      'lastError', (SELECT json_build_object('at', pulled_at, 'kind', kind, 'error', error) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind IN ('keyword_ideas', 'ranked_keywords', 'rank_check', 'content_gap') ORDER BY pulled_at DESC LIMIT 1),
      'spentThisMonth', (SELECT coalesce(sum(cost_usd), 0) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind IN ('keyword_ideas', 'ranked_keywords', 'rank_check', 'content_gap') AND pulled_at > date_trunc('month', now())),
      'tracked', (SELECT coalesce(json_agg(x ORDER BY x.active DESC, x.position NULLS LAST, x.keyword), '[]') FROM (
        SELECT t.id, t.keyword, t.location, t.device, t.volume, t.difficulty, t.cpc, t.active, l.position, l.url, l.features, l.checked_on AS "checkedOn", l.rivals, l.ai_overview AS "aiOverview", l.ai_cited AS "aiCited",
          t.ai_mode AS "aiMode", l.ai_mode_cited AS "aiModeCited", l.ai_mode_rivals AS "aiModeRivals", l.ai_mode_sources AS "aiModeSources",
          (SELECT r.position FROM keyword_ranks r WHERE r.tracked_id = t.id AND r.checked_on <= current_date - 7 ORDER BY r.checked_on DESC LIMIT 1) AS "weekAgo",
          (SELECT min(r.position) FROM keyword_ranks r WHERE r.tracked_id = t.id) AS best,
          (SELECT coalesce(json_agg(h.position ORDER BY h.checked_on), '[]') FROM (SELECT * FROM keyword_ranks r WHERE r.tracked_id = t.id ORDER BY r.checked_on DESC LIMIT 30) h) AS history
        FROM tracked_keywords t LEFT JOIN LATERAL (SELECT * FROM keyword_ranks r WHERE r.tracked_id = t.id ORDER BY r.checked_on DESC LIMIT 1) l ON true
        WHERE t.client_id = :'c'::uuid) x));`, { c: clientId });
    const live = (d.tracked as { active: boolean; position: number | null; volume: number | null; rivals: Record<string, number | null> | null; aiOverview: boolean | null; aiCited: boolean | null }[]).filter(t => t.active);
    const checked = live.filter(t => t.aiOverview !== null && t.aiOverview !== undefined);
    const am = (live as unknown as { aiModeCited: boolean | null; aiModeRivals: Record<string, boolean> | null; aiModeSources: string[] | null }[]).filter(t => t.aiModeCited !== null && t.aiModeCited !== undefined);
    const tally = (list: string[]) => { const n = new Map<string, number>(); for (const x of list) n.set(x, (n.get(x) ?? 0) + 1); return [...n].map(([domain, count]) => ({ domain, count })).sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain)); };
    const aiMode = { checked: am.length, cited: am.filter(t => t.aiModeCited).length,
      rivals: tally(am.flatMap(t => Object.entries(t.aiModeRivals ?? {}).filter(([, v]) => v).map(([k]) => k))),
      sources: tally(am.flatMap(t => t.aiModeSources ?? [])).slice(0, 10) };
    return { ...d, spentThisMonth: Number(d.spentThisMonth), shareOfVoice: d.domain ? shareOfVoice(live, d.domain) : [],
      ai: { checked: checked.length, overviews: checked.filter(t => t.aiOverview).length, cited: checked.filter(t => t.aiCited).length }, aiMode,
      summary: { tracked: live.length, top3: live.filter(t => t.position && t.position <= 3).length,
      top10: live.filter(t => t.position && t.position <= 10).length, top100: live.filter(t => t.position).length } };
  }

  return { research, ranking, gap, track, setActive, setAiMode, checkNow, runDue, overview };
}
export type Keywords = ReturnType<typeof createKeywords>;
