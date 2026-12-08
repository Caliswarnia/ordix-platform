// Competitor analysis: crawl the client's site and each confirmed competitor's public pages, compare
// them, and queue proposed changes. Every change waits for an approver; nothing is applied here.
import { createHash } from 'node:crypto';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { crawlSite, type CrawlOptions, type PageFacts } from './crawl.ts';

type Member = SignedIn & { workspace: Workspace };
const STOP = new Set(('about home contact page services service company companies solutions solution staffing your with from that this what when where which more best near find team news blog privacy policy terms cookie '
  + 'careers career jobs login sign learn read view welcome inc llc group the and for our you are how why can get all new us of to in on a an').split(' '));
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/).filter(w => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w));
const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const fp = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 16);

export interface Proposal { kind: 'new_page' | 'rewrite' | 'schema' | 'link' | 'speed'; target: string | null; title: string; detail: string; evidence: unknown; key: string }

/** Compares the client's pages with competitors' and returns proposed changes. */
export function propose(client: { domain: string; name: string; pages: PageFacts[] }, rivals: { domain: string; pages: PageFacts[] }[]): Proposal[] {
  const out: Proposal[] = [];
  const own = new Set(client.pages.flatMap(p => words(`${p.title} ${p.h1}`)));
  const brand = new Set([...words(client.name), ...client.domain.split('.')]);
  // Topics two or more competitors have pages for (one, if there's only one competitor) and the client doesn't.
  const topic = new Map<string, { sites: Set<string>; urls: string[] }>();
  for (const r of rivals) {
    const rb = new Set(r.domain.split('.').flatMap(words));
    for (const p of r.pages) for (const w of new Set(words(`${p.title} ${p.h1}`))) {
      if (own.has(w) || brand.has(w) || rb.has(w)) continue;
      const t = topic.get(w) ?? { sites: new Set(), urls: [] };
      t.sites.add(r.domain); if (t.urls.length < 3) t.urls.push(p.url); topic.set(w, t);
    }
  }
  const need = Math.min(2, rivals.length);
  [...topic].filter(([, t]) => t.sites.size >= need).sort((a, b) => b[1].sites.size - a[1].sites.size).slice(0, 8).forEach(([w, t]) => out.push({
    kind: 'new_page', target: null, title: `Add a page about “${w}”`, key: `topic:${w}`,
    detail: `${t.sites.size} competitor${t.sites.size > 1 ? 's have' : ' has'} pages on this and ${client.domain} has none. Write an original page that answers it better; don't copy their wording.`,
    evidence: { competitors: [...t.sites], examples: t.urls } }));
  // Structured data most competitors use and the client doesn't.
  const ownTypes = new Set(client.pages.flatMap(p => p.schemaTypes));
  const typeSites = new Map<string, Set<string>>();
  for (const r of rivals) for (const t of new Set(r.pages.flatMap(p => p.schemaTypes))) (typeSites.get(t) ?? typeSites.set(t, new Set()).get(t)!).add(r.domain);
  for (const [t, sites] of typeSites) if (!ownTypes.has(t) && sites.size * 2 >= rivals.length && ['FAQPage', 'Organization', 'LocalBusiness', 'Service', 'JobPosting', 'BreadcrumbList', 'Review', 'AggregateRating', 'HowTo', 'Article'].includes(t))
    out.push({ kind: 'schema', target: null, title: `Add ${t} structured data`, key: `schema:${t}`, detail: `${sites.size} of ${rivals.length} competitors mark up their pages as ${t}; ${client.domain} doesn't.`, evidence: { competitors: [...sites] } });
  // The client's own pages: titles, descriptions, headings, internal links.
  for (const p of client.pages.filter(p => p.status === 200)) {
    const issues: string[] = [];
    if (!p.title) issues.push('no title'); else if (p.title.length > 60) issues.push(`title is ${p.title.length} characters (keep under 60)`);
    if (!p.description) issues.push('no meta description'); else if (p.description.length > 160) issues.push(`description is ${p.description.length} characters (keep under 160)`);
    if (!p.h1) issues.push('no main heading (H1)');
    if (issues.length) out.push({ kind: 'rewrite', target: p.url, title: `Fix ${new URL(p.url).pathname}`, key: `rewrite:${p.url}`, detail: issues.join('; ') + '.', evidence: { title: p.title, description: p.description } });
  }
  for (const p of client.pages.filter(p => p.status === 200 && p.internalLinks < 3).slice(0, 5))
    out.push({ kind: 'link', target: p.url, title: `Link to ${new URL(p.url).pathname} from related pages`, key: `link:${p.url}`, detail: `Only ${p.internalLinks} internal link${p.internalLinks === 1 ? '' : 's'} on this page; search engines and AI tools find well-linked pages more easily.`, evidence: {} });
  // Speed against the field.
  const mine = median(client.pages.map(p => p.ms)), theirs = median(rivals.flatMap(r => r.pages.map(p => p.ms)));
  if (mine > 800 && theirs > 0 && mine > theirs * 1.5)
    out.push({ kind: 'speed', target: null, title: 'Speed up page loads', key: 'speed', detail: `Pages answer in about ${mine} ms; competitors in about ${theirs} ms.`, evidence: { client: mine, competitors: theirs } });
  return out;
}

/** Crawls one site and stores the page facts (never page text). Errors are recorded on the crawl, not thrown. */
export async function recordCrawl(db: DbConfig, opts: CrawlOptions | undefined,
  c: { agencyId: string; clientId: string; domain: string; role: string; actor: string; purpose: 'competitors' | 'audit' }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(db, sql, vars);
  const id = q<string>(`INSERT INTO site_crawls (agency_id, client_id, domain, role, started_by, purpose) VALUES (:'a'::uuid, :'c'::uuid, :'d', :'r', :'by', :'pu') RETURNING to_json(id);`,
    { a: c.agencyId, c: c.clientId, d: c.domain, r: c.role, by: c.actor, pu: c.purpose });
  try {
    const { pages, blocked, site } = await crawlSite(c.domain, opts);
    q(`INSERT INTO crawl_pages (crawl_id, agency_id, client_id, url, status, ms, title, description, h1, words, schema_types, internal_links, canonical, noindex, images, images_no_alt, lastmod)
         SELECT :'id'::uuid, :'a'::uuid, :'c'::uuid, p->>'url', (p->>'status')::int, (p->>'ms')::int, p->>'title', p->>'description', p->>'h1', (p->>'words')::int,
                ARRAY(SELECT jsonb_array_elements_text(p->'schemaTypes')), (p->>'internalLinks')::int,
                coalesce(p->>'canonical', ''), coalesce((p->>'noindex')::boolean, false), coalesce((p->>'images')::int, 0), coalesce((p->>'imagesNoAlt')::int, 0), nullif(p->>'lastmod', '')
         FROM jsonb_array_elements(:'p'::jsonb) p ON CONFLICT DO NOTHING;
       UPDATE site_crawls SET finished_at = now(), pages = :'n'::int, blocked = :'b'::int, site = :'s'::jsonb WHERE id = :'id'::uuid; SELECT 'null'::json;`,
      { id, a: c.agencyId, c: c.clientId, p: JSON.stringify(pages), n: String(pages.length), b: String(blocked), s: JSON.stringify(site) });
    return { id, pages, site, error: null as string | null };
  } catch (e) {
    const msg = String((e as Error).message).slice(0, 300);
    q(`UPDATE site_crawls SET finished_at = now(), error = :'e' WHERE id = :'id'::uuid; SELECT 'null'::json;`, { id, e: msg });
    return { id, pages: [] as PageFacts[], site: null, error: msg };
  }
}

export function createCompetitors(o: { db: DbConfig; crawl?: CrawlOptions; autoAnalyze?: boolean }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: string) => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('competitors', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include this area for this client' : 'Your role doesn’t allow this');
  };
  const running = new Set<string>();

  const crawlOne = async (agencyId: string, clientId: string, domain: string, role: string, actor: string) =>
    (await recordCrawl(o.db, o.crawl, { agencyId, clientId, domain, role, actor, purpose: 'competitors' })).pages;

  /** Crawls the client and every confirmed competitor, then queues proposals. Returns how many were queued. */
  async function analyze(clientId: string, actor: string): Promise<number> {
    const c = q<{ agencyId: string; name: string; domain: string | null; rivals: string[] }>(`
      SELECT json_build_object('agencyId', agency_id, 'name', name, 'domain', domain,
        'rivals', (SELECT coalesce(json_agg(domain), '[]') FROM client_competitors WHERE client_id = c.id AND status = 'confirmed'))
      FROM clients c WHERE id = :'c'::uuid;`, { c: clientId });
    if (!c.domain) throw new AuthError(400, 'Add the client’s website first');
    if (!c.rivals.length) throw new AuthError(400, 'Confirm at least one competitor first');
    // Sites are crawled side by side; politeness (robots.txt, 1 second between requests) is per site, so each
    // site still sees one request a second. About 40 seconds for a full run instead of minutes.
    const [own, ...rivalPages] = await Promise.all([
      crawlOne(c.agencyId, clientId, c.domain, 'client', actor),
      ...c.rivals.slice(0, 8).map(d => crawlOne(c.agencyId, clientId, d, 'competitor', actor)),
    ]);
    const rivals = c.rivals.slice(0, 8).map((d, i) => ({ domain: d, pages: rivalPages[i] }));
    if (!own.length) return 0;
    const props = propose({ domain: c.domain, name: c.name, pages: own }, rivals.filter(r => r.pages.length));
    if (!props.length) return 0;
    return q<number>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      WITH ins AS (INSERT INTO change_queue (agency_id, client_id, kind, target_url, title, detail, evidence, fingerprint)
        SELECT :'a'::uuid, :'c'::uuid, p->>'kind', p->>'target', p->>'title', p->>'detail', p->'evidence', p->>'fp' FROM jsonb_array_elements(:'p'::jsonb) p
        ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*) FROM ins; COMMIT;`,
      { actor, a: c.agencyId, c: clientId, p: JSON.stringify(props.map(x => ({ ...x, fp: fp(x.key) }))) });
  }

  /** "Analyze now" (competitors edit): runs in the background; the tab shows progress. */
  function start(m: Member, clientId: string) {
    need(m, clientId, 'edit');
    if (running.has(clientId)) throw new AuthError(409, 'An analysis is already running');
    const ready = q<{ domain: boolean; rivals: boolean }>(`SELECT json_build_object('domain', domain IS NOT NULL,
      'rivals', EXISTS (SELECT 1 FROM client_competitors WHERE client_id = c.id AND status = 'confirmed')) FROM clients c WHERE id = :'c'::uuid;`, { c: clientId });
    if (!ready.domain) throw new AuthError(400, 'Add the client’s website first');
    if (!ready.rivals) throw new AuthError(400, 'Confirm at least one competitor first');
    if (q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM site_crawls WHERE client_id = :'c'::uuid AND started_at > now() - interval '6 hours'));`, { c: clientId }))
      throw new AuthError(429, 'Analyzed in the last 6 hours. Try again later.');
    return { started: true, done: launch(clientId, m.email) };
  }
  const launch = (clientId: string, actor: string) => {
    running.add(clientId);
    return analyze(clientId, actor).catch(e => { if (!(e instanceof AuthError)) console.error(e); return 0; }).finally(() => running.delete(clientId));
  };

  /** After a competitor is added or confirmed: compare sites at once when a confirmed competitor has never been
   *  crawled for this client (the 6-hour limit is for re-running "Analyze now", not for new competitors). */
  function startForNew(m: Member, clientId: string): { analysis: 'started' | 'running' | 'none'; done?: Promise<number> } {
    if (!o.autoAnalyze) return { analysis: 'none' };
    if (running.has(clientId)) return { analysis: 'running' };
    const ok = as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('competitors', 'edit'));`, { c: clientId });
    const fresh = ok && q<boolean>(`SELECT to_json((SELECT domain IS NOT NULL FROM clients WHERE id = :'c'::uuid) AND EXISTS (SELECT 1 FROM client_competitors k WHERE k.client_id = :'c'::uuid
        AND k.status = 'confirmed' AND NOT EXISTS (SELECT 1 FROM site_crawls s WHERE s.client_id = k.client_id AND s.role = 'competitor' AND s.domain = k.domain)));`, { c: clientId });
    if (!fresh) return { analysis: 'none' };
    return { analysis: 'started', done: launch(clientId, m.email) };
  }

  function overview(m: Member, clientId: string) {
    need(m, clientId, 'view');
    return { running: running.has(clientId), ...as<object>(m, `SELECT json_build_object(
      'sites', (SELECT coalesce(json_agg(s ORDER BY s.role, s.domain), '[]') FROM (
          SELECT DISTINCT ON (domain) domain, role, id, started_at AS "startedAt", finished_at AS "finishedAt", pages, blocked, error,
            (SELECT round(avg(words)) FROM crawl_pages p WHERE p.crawl_id = sc.id) AS "avgWords",
            (SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY ms) FROM crawl_pages p WHERE p.crawl_id = sc.id) AS "medianMs",
            (SELECT coalesce(array_agg(DISTINCT t), '{}') FROM crawl_pages p, unnest(p.schema_types) t WHERE p.crawl_id = sc.id) AS "schemaTypes"
          FROM site_crawls sc WHERE client_id = :'c'::uuid ORDER BY domain, started_at DESC) s),
      'queue', (SELECT coalesce(json_agg(json_build_object('id', id, 'kind', kind, 'target', target_url, 'title', title, 'detail', detail, 'evidence', evidence,
                  'status', status, 'decidedBy', decided_by) ORDER BY (status = 'proposed') DESC, proposed_at DESC), '[]')
                FROM change_queue WHERE client_id = :'c'::uuid AND status <> 'rejected'));`, { c: clientId }) };
  }

  /** Approve or reject (competitors approve), or mark an approved change done (competitors edit). */
  function decide(m: Member, changeId: string, status: 'approved' | 'rejected' | 'done') {
    const clientId = as<string | null>(m, `SELECT to_json(client_id) FROM change_queue WHERE id = :'i'::uuid;`, { i: changeId });
    if (!clientId) throw new AuthError(404, 'Change not found');
    need(m, clientId, status === 'done' ? 'edit' : 'approve');
    let changed: string | null;
    try {
      changed = as<string | null>(m, `UPDATE change_queue SET status = :'s', decided_by = coalesce(decided_by, :'by'), decided_at = coalesce(decided_at, now()) WHERE id = :'i'::uuid RETURNING to_json(id);`,
        { i: changeId, s: status, by: m.email });
    } catch (e) {
      const msg = String((e as { stderr?: string }).stderr ?? '').match(/ERROR:\s+(.*)/)?.[1];
      throw new AuthError(409, msg ?? 'That change can’t move to that state');
    }
    // Row-level security hides rows a person can't change (e.g. marking a change done before it's approved).
    if (!changed) throw new AuthError(409, status === 'done' ? 'A change has to be approved before it’s marked done' : 'That change can’t move to that state');
  }

  return { start, startForNew, overview, decide, analyze };
}
export type Competitors = ReturnType<typeof createCompetitors>;
