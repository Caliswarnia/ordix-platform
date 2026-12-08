// AI search visibility: does a client show up when buyers ask AI answer engines?
// Each month every active buyer question is asked of each engine the agency has a key for, through the
// engine's official API. Ordix records whether the client is named or linked, which confirmed competitors
// are, and the sources cited; the gap list says where competitors appear and the client doesn't.
// Google AI Overviews have no official API, so they're not checked automatically.
import { query, asMember, type DbConfig } from './db.ts';
import type { SecretStore } from './secrets.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { FetchFn } from './google.ts';

type Member = SignedIn & { workspace: Workspace };
export type Engine = 'openai' | 'perplexity' | 'gemini';
export const ENGINES: Engine[] = ['openai', 'perplexity', 'gemini'];
export const ENGINE_NAMES: Record<Engine, string> = { openai: 'ChatGPT', perplexity: 'Perplexity', gemini: 'Gemini' };
const DEFAULT_MODEL: Record<Engine, string> = { openai: 'gpt-4.1-mini', perplexity: 'sonar', gemini: 'gemini-2.5-flash' };
// Big general sites are never suggested as competitors.
const GENERIC = /(^|\.)(wikipedia\.org|indeed\.com|linkedin\.com|glassdoor\.com|reddit\.com|youtube\.com|facebook\.com|google\.com|bls\.gov|forbes\.com|yelp\.com|quora\.com|ziprecruiter\.com|amazon\.com|x\.com|twitter\.com|instagram\.com|medium\.com|\.gov|\.edu)$/;

export interface Answer { text: string; sources: string[] }

/** Calls each engine's official API with web search turned on and returns the answer text and cited URLs. */
export function createEngines(fetchFn: FetchFn = (u, i) => fetch(u, i as RequestInit) as unknown as ReturnType<FetchFn>) {
  async function post(url: string, headers: Record<string, string>, body: unknown) {
    const r = await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d?.error?.message ?? `HTTP ${r.status}`);
    return d as any;
  }
  return {
    async ask(engine: Engine, key: string, model: string, question: string): Promise<Answer> {
      if (engine === 'openai') {
        const d = await post('https://api.openai.com/v1/responses', { authorization: `Bearer ${key}` }, { model, tools: [{ type: 'web_search' }], input: question });
        const parts = (d.output ?? []).flatMap((o: any) => o.content ?? []).filter((c: any) => c.type === 'output_text');
        return { text: parts.map((p: any) => p.text).join('\n'),
                 sources: parts.flatMap((p: any) => (p.annotations ?? []).filter((a: any) => a.url).map((a: any) => a.url)) };
      }
      if (engine === 'perplexity') {
        const d = await post('https://api.perplexity.ai/chat/completions', { authorization: `Bearer ${key}` }, { model, messages: [{ role: 'user', content: question }] });
        return { text: d.choices?.[0]?.message?.content ?? '',
                 sources: (d.search_results ?? []).map((s: any) => s.url).concat(d.citations ?? []).filter(Boolean) };
      }
      if (engine !== 'gemini') throw new Error('Not an answer engine');
      const d = await post(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, { 'x-goog-api-key': key },
        { contents: [{ parts: [{ text: question }] }], tools: [{ google_search: {} }] });
      const c = d.candidates?.[0];
      return { text: (c?.content?.parts ?? []).map((p: any) => p.text ?? '').join('\n'),
               sources: (c?.groundingMetadata?.groundingChunks ?? []).map((g: any) => g.web?.uri).filter(Boolean) };
    },
  };
}
export type Engines = ReturnType<typeof createEngines>;

export const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };
const sameSite = (host: string, domain: string) => host === domain || host.endsWith('.' + domain);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const namedIn = (text: string, name: string) => name.trim().length > 2 && new RegExp(`\\b${escapeRe(name.trim())}\\b`, 'i').test(text);

const POS = /\b(best|top|leading|trusted|reliable|recommended|recommend|excellent|outstanding|great|highly rated|well[- ]reviewed|reputable|praised|popular|known for|fast|responsive|affordable|award[- ]winning|experienced|professional|friendly|5[- ]star|five[- ]star)\b/gi;
const NEG = /\b(avoid|complaints?|poor|bad|worst|negative reviews?|lawsuits?|scam|slow|overpriced|unreliable|unprofessional|issues|problems|mixed reviews|low[- ]rated|declined|controversy|criticized|criticised|1[- ]star|one[- ]star)\b/gi;
/** Estimated tone toward a brand: positive and negative words in the sentences that name it. */
export function sentimentAbout(text: string, names: string[]): 'positive' | 'neutral' | 'negative' | null {
  const ns = names.map(n => n.trim().toLowerCase()).filter(n => n.length > 2);
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).filter(x => ns.some(n => x.toLowerCase().includes(n)));
  if (!sentences.length) return null;
  const t = sentences.join(' '), score = (t.match(POS)?.length ?? 0) - 1.5 * (t.match(NEG)?.length ?? 0);
  return score >= 1 ? 'positive' : score < 0 ? 'negative' : 'neutral';
}
/** Where a brand first appears in the text (name or domain), or -1. */
const firstAt = (text: string, name: string, domain: string) => {
  const l = text.toLowerCase(), hits = [name.trim().length > 2 ? l.search(new RegExp(`\\b${escapeRe(name.trim().toLowerCase())}\\b`)) : -1, domain ? l.indexOf(domain) : -1].filter(i => i >= 0);
  return hits.length ? Math.min(...hits) : -1;
};

/** Did the answer name or link the client, which competitors did it name or link, in what order, and in what tone? */
export function analyze(a: Answer, client: { name: string; domain: string }, competitors: { name: string; domain: string }[]) {
  const hosts = a.sources.map(hostOf).filter(Boolean);
  const linked = Boolean(client.domain) && hosts.some(h => sameSite(h, client.domain));
  const mentioned = linked || namedIn(a.text, client.name) || (Boolean(client.domain) && a.text.toLowerCase().includes(client.domain));
  const named = competitors.filter(c => namedIn(a.text, c.name) || a.text.toLowerCase().includes(c.domain) || hosts.some(h => sameSite(h, c.domain))).map(c => c.domain);
  const order = [{ domain: client.domain || client.name, at: firstAt(a.text, client.name, client.domain), own: true },
    ...competitors.map(c => ({ domain: c.domain, at: firstAt(a.text, c.name, c.domain), own: false }))].filter(x => x.at >= 0).sort((x, y) => x.at - y.at);
  const rank = order.findIndex(x => x.own);
  return { mentioned, linked, competitors: named, hosts, brands: order.map(x => x.domain), rank: rank >= 0 ? rank + 1 : null,
    sentiment: mentioned ? sentimentAbout(a.text, [client.name, client.domain]) ?? 'neutral' : null };
}

/** Starter buyer questions from what the client sells and where. */
export function seedQuestions(p: { industry: string; services: string[]; locations: string[] }): string[] {
  const svc = p.services.filter(Boolean).slice(0, 5);
  const loc = p.locations.filter(Boolean).slice(0, 4);
  const out: string[] = [];
  const add = (q: string) => { if (!out.some(x => x.toLowerCase() === q.toLowerCase())) out.push(q); };
  for (const s of svc) {
    add(`Who are the best ${s} companies?`);
    add(`How do I choose a ${s} provider?`);
    add(`What does ${s} cost?`);
    for (const l of loc) add(`Best ${s} companies in ${l}`);
  }
  if (p.industry) { add(`Top ${p.industry} companies to work with`); add(`Which ${p.industry} company responds fastest?`); }
  for (const s of svc) add(`Which ${s} companies can start in a few days?`);
  return out.slice(0, 20);
}

const monthOf = (d: Date) => `${d.toISOString().slice(0, 7)}-01`;
const dayOf = (d: Date) => d.toISOString().slice(0, 10);

export function createAiSearch(o: { db: DbConfig; secrets: SecretStore; engines?: Engines; now?: () => Date }) {
  const engines = o.engines ?? createEngines();
  const now = o.now ?? (() => new Date());
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const can = (m: Member, clientId: string, mod: string, lvl: string) =>
    as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can(:'m', :'l'));`, { c: clientId, m: mod, l: lvl });
  const need = (m: Member, clientId: string, mod: string, lvl: string) => {
    if (!can(m, clientId, mod, lvl)) throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include this area for this client' : 'Your role doesn’t allow changes here');
  };

  /** The AI search tab: profile, questions, monthly trend by engine, and the gap list for the latest month. */
  function overview(m: Member, clientId: string) {
    need(m, clientId, 'ai', 'view');
    return as(m, `
      WITH latest AS (SELECT max(run_month) AS mo FROM ai_checks WHERE client_id = :'c'::uuid)
      SELECT json_build_object(
        'profile', (SELECT json_build_object('industry', industry, 'services', services, 'locations', locations) FROM client_profiles WHERE client_id = :'c'::uuid),
        'questions', (SELECT coalesce(json_agg(json_build_object('id', id, 'question', question, 'active', active, 'daily', daily) ORDER BY active DESC, daily DESC, created_at), '[]') FROM ai_questions WHERE client_id = :'c'::uuid),
        'tracked', (SELECT coalesce(json_agg(t ORDER BY t.question), '[]') FROM (
            SELECT q.id, q.question, (SELECT coalesce(json_agg(json_build_object('engine', l.engine, 'day', l.run_day, 'mentioned', l.mentioned, 'linked', l.linked, 'sentiment', l.sentiment,
                     'rank', l.rank_in_answer, 'brands', l.brands, 'error', l.error) ORDER BY l.engine), '[]')
                   FROM (SELECT DISTINCT ON (engine) * FROM ai_checks x WHERE x.question_id = q.id ORDER BY engine, run_day DESC) l) AS latest,
                 (SELECT coalesce(json_agg(h ORDER BY h.day), '[]') FROM (SELECT run_day AS day, round(100.0 * count(*) FILTER (WHERE mentioned) / nullif(count(*) FILTER (WHERE error IS NULL), 0)) AS pct
                   FROM ai_checks x WHERE x.question_id = q.id AND run_day > :'day'::date - 30 GROUP BY run_day) h) AS history
            FROM ai_questions q WHERE q.client_id = :'c'::uuid AND q.daily AND q.active) t),
        'recent', (SELECT json_build_object('answers', count(*), 'mentioned', count(*) FILTER (WHERE mentioned), 'linked', count(*) FILTER (WHERE linked),
            'positive', count(*) FILTER (WHERE sentiment = 'positive'), 'neutral', count(*) FILTER (WHERE sentiment = 'neutral'), 'negative', count(*) FILTER (WHERE sentiment = 'negative'),
            'avgRank', round(avg(rank_in_answer), 1))
          FROM ai_checks WHERE client_id = :'c'::uuid AND error IS NULL AND run_day > :'day'::date - 30),
        'voice', (SELECT coalesce(json_agg(v ORDER BY v.answers DESC), '[]') FROM (
            SELECT b AS brand, count(*) AS answers FROM ai_checks x, unnest(x.brands) b WHERE x.client_id = :'c'::uuid AND x.error IS NULL AND x.run_day > :'day'::date - 30 GROUP BY b) v),
        'cited', (SELECT coalesce(json_agg(s ORDER BY s.n DESC, s.host), '[]') FROM (
            SELECT e ->> 'host' AS host, bool_or((e ->> 'own')::boolean) AS own, count(DISTINCT x.id) AS n
            FROM ai_checks x, jsonb_array_elements(x.sources) e WHERE x.client_id = :'c'::uuid AND x.error IS NULL AND x.run_day > :'day'::date - 30 AND e ->> 'host' <> ''
            GROUP BY 1 ORDER BY 3 DESC LIMIT 20) s),
        'engines', (SELECT coalesce(json_agg(provider), '[]') FROM agency_api_keys WHERE provider IN ('openai','perplexity','gemini')),
        'trend', (SELECT coalesce(json_agg(t ORDER BY t.month, t.engine), '[]') FROM (
            SELECT run_month AS month, engine, count(*) FILTER (WHERE error IS NULL) AS asked,
                   count(*) FILTER (WHERE mentioned) AS mentioned, count(*) FILTER (WHERE linked) AS linked
            FROM ai_checks WHERE client_id = :'c'::uuid GROUP BY 1, 2) t),
        'latestMonth', (SELECT mo FROM latest),
        'gaps', (SELECT coalesce(json_agg(g ORDER BY g.question), '[]') FROM (
            SELECT q.question, array_agg(DISTINCT ch.engine) AS engines,
                   (SELECT array_agg(DISTINCT x) FROM ai_checks c2, unnest(c2.competitors) x WHERE c2.question_id = q.id AND c2.run_month = (SELECT mo FROM latest)) AS competitors,
                   (SELECT array_agg(DISTINCT s ->> 'host') FROM ai_checks c3, jsonb_array_elements(c3.sources) s
                     WHERE c3.question_id = q.id AND c3.run_month = (SELECT mo FROM latest) AND NOT (s ->> 'own')::boolean) AS sources
            FROM ai_checks ch JOIN ai_questions q ON q.id = ch.question_id
            WHERE ch.client_id = :'c'::uuid AND ch.run_month = (SELECT mo FROM latest) AND ch.error IS NULL AND NOT ch.mentioned
              AND cardinality(ch.competitors) > 0
            GROUP BY q.id, q.question) g),
        'competitors', (SELECT coalesce(json_agg(json_build_object('id', id, 'name', name, 'domain', domain, 'status', status, 'source', source) ORDER BY status, name), '[]')
                        FROM client_competitors WHERE client_id = :'c'::uuid AND status <> 'rejected'),
        'lastRun', (SELECT max(checked_at) FROM ai_checks WHERE client_id = :'c'::uuid));`, { c: clientId, day: dayOf(now()) });
  }

  function saveProfile(m: Member, clientId: string, p: { industry: string; services: string[]; locations: string[] }) {
    need(m, clientId, 'ai', 'edit');
    const arr = (a: string[]) => `{${a.map(x => `"${x.replace(/["\\]/g, '')}"`).join(',')}}`;
    as(m, `INSERT INTO client_profiles (client_id, agency_id, industry, services, locations)
             SELECT :'c'::uuid, agency_id, :'i', :'s'::text[], :'l'::text[] FROM clients WHERE id = :'c'::uuid
           ON CONFLICT (client_id) DO UPDATE SET industry = EXCLUDED.industry, services = EXCLUDED.services, locations = EXCLUDED.locations, updated_at = now();
           SELECT 'null'::json;`, { c: clientId, i: p.industry, s: arr(p.services), l: arr(p.locations) });
  }

  function addQuestions(m: Member, clientId: string, questions: string[]): number {
    need(m, clientId, 'ai', 'edit');
    const clean = questions.map(x => x.trim().replace(/\s+/g, ' ')).filter(x => x.length >= 8 && x.length <= 300);
    if (!clean.length) throw new AuthError(400, 'Enter a question (8 to 300 characters)');
    return as<number>(m, `WITH ins AS (INSERT INTO ai_questions (agency_id, client_id, question)
             SELECT c.agency_id, c.id, x FROM clients c, jsonb_array_elements_text(:'q'::jsonb) x WHERE c.id = :'c'::uuid
             ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*) FROM ins;`, { c: clientId, q: JSON.stringify(clean) });
  }

  function seed(m: Member, clientId: string): number {
    need(m, clientId, 'ai', 'edit');
    const p = as<{ industry: string; services: string[]; locations: string[] } | null>(m,
      `SELECT json_build_object('industry', industry, 'services', services, 'locations', locations) FROM client_profiles WHERE client_id = :'c'::uuid;`, { c: clientId });
    if (!p || !p.services.length) throw new AuthError(400, 'Add the client’s services first');
    return addQuestions(m, clientId, seedQuestions(p));
  }

  function setQuestion(m: Member, questionId: string, patch: { active?: boolean; question?: string; daily?: boolean }) {
    const clientId = as<string | null>(m, `SELECT to_json(client_id) FROM ai_questions WHERE id = :'q'::uuid;`, { q: questionId });
    if (!clientId) throw new AuthError(404, 'Question not found');
    need(m, clientId, 'ai', 'edit');
    try {
      as(m, `UPDATE ai_questions SET active = coalesce(nullif(:'a', '')::boolean, active), question = coalesce(nullif(:'t', ''), question), daily = coalesce(nullif(:'d', '')::boolean, daily)
             WHERE id = :'q'::uuid; SELECT 'null'::json;`,
        { q: questionId, a: patch.active === undefined ? '' : String(patch.active), t: patch.question?.trim() ?? '', d: patch.daily === undefined ? '' : String(patch.daily) });
    } catch (e) {
      if (/up to 25 questions daily/.test(String((e as { stderr?: string }).stderr ?? ''))) throw new AuthError(400, 'A client can track up to 25 questions daily. Stop tracking one first.');
      throw e;
    }
  }

  /** Owner only: an answer-engine key for the agency. */
  function saveKey(m: Member, provider: Engine, key: string, model: string) {
    const isOwner = as<boolean>(m, `SELECT to_json(coalesce((current_membership()).is_owner, false));`);
    if (!isOwner) throw new AuthError(403, 'Only the agency owner can change API keys');
    if (!ENGINES.includes(provider)) throw new AuthError(400, 'Choose ChatGPT, Perplexity or Gemini');
    if (key.trim().length < 16) throw new AuthError(400, 'Paste the full API key');
    const agencyId = q<string>(`SELECT to_json(agency_id) FROM memberships WHERE id = :'m'::uuid;`, { m: m.workspace.membershipId });
    const ref = o.secrets.put(key.trim());
    const old = q<string | null>(`SELECT to_json(secret_ref) FROM agency_api_keys WHERE agency_id = :'a'::uuid AND provider = :'p';`, { a: agencyId, p: provider });
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO agency_api_keys (agency_id, provider, model, secret_ref) VALUES (:'a'::uuid, :'p', :'model', :'ref')
       ON CONFLICT (agency_id, provider) DO UPDATE SET model = EXCLUDED.model, secret_ref = EXCLUDED.secret_ref;
       SELECT 'null'::json; COMMIT;`, { actor: m.email, a: agencyId, p: provider, model: model.trim() || DEFAULT_MODEL[provider], ref });
    if (old) o.secrets.delete(old);
  }

  /** Asks every active question of every engine the agency has a key for, once per month. */
  async function runClient(clientId: string, actor = 'ordix:ai-search', mode: 'monthly' | 'daily' | 'all' = 'monthly'): Promise<{ asked: number; skipped: number }> {
    const ctx = q<{ agencyId: string; name: string; domain: string;
                    keys: { provider: Engine; model: string; ref: string }[];
                    questions: { id: string; question: string }[];
                    competitors: { name: string; domain: string }[] }>(`
      SELECT json_build_object('agencyId', c.agency_id, 'name', c.name, 'domain', lower(coalesce(c.domain, '')),
        'keys', (SELECT coalesce(json_agg(json_build_object('provider', provider, 'model', model, 'ref', secret_ref)), '[]') FROM agency_api_keys k WHERE k.agency_id = c.agency_id AND k.provider IN ('openai','perplexity','gemini')),
        'questions', (SELECT coalesce(json_agg(json_build_object('id', id, 'question', question, 'daily', daily)), '[]') FROM ai_questions WHERE client_id = c.id AND active
                        AND (:'mode' = 'all' OR daily = (:'mode' = 'daily'))),
        'competitors', (SELECT coalesce(json_agg(json_build_object('name', name, 'domain', domain)), '[]') FROM client_competitors WHERE client_id = c.id AND status = 'confirmed'))
      FROM clients c WHERE c.id = :'c'::uuid;`, { c: clientId, mode });
    const month = monthOf(now()), today = dayOf(now());
    // Monthly questions are asked once a month, daily ones once a day.
    const done = new Set(q<string[]>(`SELECT coalesce(json_agg(x.question_id || '|' || x.engine), '[]') FROM ai_checks x JOIN ai_questions q ON q.id = x.question_id
      WHERE x.client_id = :'c'::uuid AND (x.run_day = :'day'::date OR (NOT q.daily AND x.run_month = :'mo'::date));`, { c: clientId, mo: month, day: today }));
    const domain = ctx.domain.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
    let asked = 0, skipped = 0;
    const hostCount = new Map<string, number>();
    for (const k of ctx.keys) {
      const key = o.secrets.get(k.ref);
      for (const qu of ctx.questions) {
        if (done.has(`${qu.id}|${k.provider}`)) { skipped++; continue; }
        let row: Record<string, string>;
        try {
          const a = await engines.ask(k.provider, key, k.model, qu.question);
          const r = analyze(a, { name: ctx.name, domain }, ctx.competitors);
          for (const h of new Set(r.hosts)) if (h !== domain && !GENERIC.test(h)) hostCount.set(h, (hostCount.get(h) ?? 0) + 1);
          row = { mentioned: String(r.mentioned), linked: String(r.linked), comps: JSON.stringify(r.competitors), err: '', sentiment: r.sentiment ?? '', rank: r.rank === null ? '' : String(r.rank), brands: JSON.stringify(r.brands),
                  sources: JSON.stringify([...new Set(a.sources)].slice(0, 15).map(u => ({ url: u, host: hostOf(u), own: Boolean(domain) && sameSite(hostOf(u), domain) }))),
                  excerpt: a.text.replace(/\s+/g, ' ').slice(0, 600) };
        } catch (e) {
          row = { mentioned: 'false', linked: 'false', comps: '[]', sources: '[]', excerpt: '', err: String((e as Error).message).slice(0, 300), sentiment: '', rank: '', brands: '[]' };
        }
        q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
           INSERT INTO ai_checks (agency_id, client_id, question_id, engine, run_month, run_day, mentioned, linked, competitors, sources, excerpt, error, sentiment, rank_in_answer, brands)
           SELECT :'a'::uuid, :'c'::uuid, :'q'::uuid, :'e', :'mo'::date, :'day'::date, :'mentioned'::boolean, :'linked'::boolean,
                  ARRAY(SELECT jsonb_array_elements_text(:'comps'::jsonb)), :'sources'::jsonb, :'excerpt', nullif(:'err', ''), nullif(:'sentiment', ''), nullif(:'rank', '')::int,
                  ARRAY(SELECT jsonb_array_elements_text(:'brands'::jsonb))
           ON CONFLICT DO NOTHING; SELECT 'null'::json; COMMIT;`,
          { actor, a: ctx.agencyId, c: clientId, q: qu.id, e: k.provider, mo: month, day: today, ...row });
        asked++;
      }
    }
    // Sites cited by two or more answers become suggested competitors for the agency to confirm.
    const suggest = [...hostCount].filter(([, n]) => n >= 2).map(([h]) => h).slice(0, 10);
    if (suggest.length) q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
        INSERT INTO client_competitors (agency_id, client_id, name, domain, source)
          SELECT :'a'::uuid, :'c'::uuid, h, h, 'ai_search' FROM jsonb_array_elements_text(:'h'::jsonb) h WHERE h ~ '^[a-z0-9.-]+\\.[a-z]{2,}$'
          ON CONFLICT DO NOTHING; SELECT 'null'::json; COMMIT;`, { actor, a: ctx.agencyId, c: clientId, h: JSON.stringify(suggest) });
    return { asked, skipped };
  }

  /** "Run now" from the tab (AI search edit), at most once a day per client. */
  async function runNow(m: Member, clientId: string) {
    need(m, clientId, 'ai', 'edit');
    const recent = q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM ai_checks WHERE client_id = :'c'::uuid AND checked_at > now() - interval '1 day'));`, { c: clientId });
    if (recent) throw new AuthError(429, 'Already checked in the last day. Results update monthly.');
    if (!q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM agency_api_keys k JOIN clients c ON c.agency_id = k.agency_id WHERE c.id = :'c'::uuid AND k.provider IN ('openai','perplexity','gemini')));`, { c: clientId }))
      throw new AuthError(400, 'Add a ChatGPT, Perplexity or Gemini API key first');
    return runClient(clientId, m.email, 'all');
  }

  /** The monthly job: every client with active questions and an agency key, not yet checked this month. */
  async function runDue(): Promise<number> {
    const due = q<string[]>(`SELECT coalesce(json_agg(c.id), '[]') FROM clients c
      WHERE c.archived_at IS NULL AND EXISTS (SELECT 1 FROM ai_questions q WHERE q.client_id = c.id AND q.active)
        AND EXISTS (SELECT 1 FROM agency_api_keys k WHERE k.agency_id = c.agency_id AND k.provider IN ('openai','perplexity','gemini'))
        AND NOT EXISTS (SELECT 1 FROM ai_checks x JOIN ai_questions q2 ON q2.id = x.question_id WHERE x.client_id = c.id AND x.run_month = :'mo'::date AND NOT q2.daily)
        AND EXISTS (SELECT 1 FROM ai_questions q3 WHERE q3.client_id = c.id AND q3.active AND NOT q3.daily)
        AND EXISTS (SELECT 1 FROM agencies a WHERE a.id = c.agency_id AND a.status = 'active') AND agency_may_act(c.agency_id);`, { mo: monthOf(now()) });
    for (const id of due) { try { await runClient(id); } catch { /* the next pass retries */ } }
    return due.length;
  }

  /** The daily job: clients with daily questions not yet asked today (agency has a key and may act). */
  async function runDaily(): Promise<number> {
    const due = q<string[]>(`SELECT coalesce(json_agg(c.id), '[]') FROM clients c
      WHERE c.archived_at IS NULL AND EXISTS (SELECT 1 FROM agency_api_keys k WHERE k.agency_id = c.agency_id AND k.provider IN ('openai','perplexity','gemini'))
        AND EXISTS (SELECT 1 FROM ai_questions q WHERE q.client_id = c.id AND q.active AND q.daily
                    AND NOT EXISTS (SELECT 1 FROM ai_checks x WHERE x.question_id = q.id AND x.run_day = :'day'::date))
        AND EXISTS (SELECT 1 FROM agencies a WHERE a.id = c.agency_id AND a.status = 'active') AND agency_may_act(c.agency_id);`, { day: dayOf(now()) });
    for (const id of due) { try { await runClient(id, 'ordix:ai-search', 'daily'); } catch { /* the next pass retries */ } }
    return due.length;
  }

  function competitors(m: Member, clientId: string) {
    need(m, clientId, 'competitors', 'view');
    return as(m, `SELECT coalesce(json_agg(json_build_object('id', id, 'name', name, 'domain', domain, 'status', status, 'source', source) ORDER BY status, name), '[]')
                  FROM client_competitors WHERE client_id = :'c'::uuid;`, { c: clientId });
  }
  function addCompetitor(m: Member, clientId: string, name: string, domain: string) {
    need(m, clientId, 'competitors', 'edit');
    const d = hostOf(/^https?:\/\//.test(domain) ? domain : `https://${domain}`);
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) throw new AuthError(400, 'Enter the competitor’s website, like example.com');
    as(m, `INSERT INTO client_competitors (agency_id, client_id, name, domain, source, status, decided_by)
             SELECT agency_id, id, :'n', :'d', 'agency', 'confirmed', :'by' FROM clients WHERE id = :'c'::uuid
           ON CONFLICT (client_id, domain) DO UPDATE SET status = 'confirmed', decided_by = EXCLUDED.decided_by;
           SELECT 'null'::json;`, { c: clientId, n: name.trim() || d, d, by: m.email });
  }
  function decideCompetitor(m: Member, id: string, status: 'confirmed' | 'rejected') {
    const clientId = as<string | null>(m, `SELECT to_json(client_id) FROM client_competitors WHERE id = :'i'::uuid;`, { i: id });
    if (!clientId) throw new AuthError(404, 'Competitor not found');
    need(m, clientId, 'competitors', 'edit');
    as(m, `UPDATE client_competitors SET status = :'s', decided_by = :'by' WHERE id = :'i'::uuid; SELECT 'null'::json;`, { i: id, s: status, by: m.email });
  }

  return { overview, saveProfile, addQuestions, seed, setQuestion, saveKey, runClient, runNow, runDue, runDaily, competitors, addCompetitor, decideCompetitor };
}
export type AiSearch = ReturnType<typeof createAiSearch>;
