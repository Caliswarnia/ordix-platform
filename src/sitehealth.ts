// Site health: audits the client's own site with the polite crawler, scores it, and queues fixes.
// Checks: broken pages, slow pages, titles and descriptions (missing, too long, duplicated), missing H1,
// thin pages, noindex, missing canonical, images without alt text, weak internal linking, missing schema on
// the home page, robots.txt, sitemap and sitemap dates. Fixes need site approve; nothing changes the site
// automatically. Approved fixes go out in a pull request (sitepr.ts) or through WordPress/Webflow (sitecms.ts), or are
// tasks someone marks done. The AI can write the fix while it waits for a decision (fixai.ts, 040).
import { createHash } from 'node:crypto';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { CrawlOptions, PageFacts, SiteFacts } from './crawl.ts';
import { recordCrawl } from './competitors.ts';

type Member = SignedIn & { workspace: Workspace };
export type Severity = 'high' | 'medium' | 'low';
export interface Issue { key: string; severity: Severity; url: string | null; title: string; detail: string; suggestion: string; fp: string; current?: string }
/** Fixes Ordix can make itself in a pull request when the site's repository is connected. */
export const PR_FIXABLE = ['title_long', 'desc_long', 'canonical_missing', 'robots_missing', 'title_short', 'title_missing', 'desc_missing', 'img_alt', 'schema_home'];
/** Fixes the WordPress and Webflow connectors can apply (the AI's text, or the audit's own for long ones). */
export const CMS_KEYS = ['title_long', 'desc_long', 'title_short', 'title_missing', 'desc_missing'];

const WEIGHT: Record<Severity, number> = { high: 6, medium: 2, low: 0.5 };
/** Shortens text to max characters: at the end of a clause when that keeps most of it, else at a word. */
export const trimAt = (s: string, max: number) => {
  if (s.length <= max) return s;
  const head = s.slice(0, max + 1);
  const clause = Math.max(head.lastIndexOf('. '), head.lastIndexOf(', '), head.lastIndexOf('; '), head.lastIndexOf(': '), head.lastIndexOf(' | '), head.lastIndexOf(' – '), head.lastIndexOf(' — '));
  if (clause >= max * 0.6) return s.slice(0, clause + (s[clause] === '.' ? 1 : 0)).trim();
  const cut = head.replace(/\s+\S*$/, '');
  return (cut.length >= max * 0.6 ? cut : s.slice(0, max)).replace(/[\s,;:|–—-]+$/, '');
};
const path = (u: string) => { try { const x = new URL(u); return x.pathname + x.search; } catch { return u; } };

/** Every issue found in one crawl. Pure: the same pages always give the same issues. */
export function audit(domain: string, pages: PageFacts[], site: SiteFacts | null): Issue[] {
  const out: Issue[] = [];
  const add = (key: string, severity: Severity, url: string | null, title: string, detail: string, suggestion = '', fpExtra = '', current?: string) =>
    out.push({ key, severity, url, title, detail, suggestion, fp: `${key}|${url ?? ''}|${fpExtra}`, ...(current !== undefined ? { current } : {}) });
  const ok = pages.filter(p => p.status >= 200 && p.status < 300);
  const indexable = ok.filter(p => !p.noindex);

  for (const p of pages.filter(p => p.status >= 400))
    add('broken', 'high', p.url, `Broken page (${p.status})`, `${path(p.url)} answers ${p.status}. Fix it or redirect it to the right page, and update links that point to it.`);
  for (const p of ok.filter(p => p.ms > 2000))
    add('slow_page', 'medium', p.url, 'Slow page', `${path(p.url)} took ${(p.ms / 1000).toFixed(1)} s to answer. Compress images, cache the page or reduce scripts.`);

  for (const p of indexable) {
    if (!p.title) add('title_missing', 'high', p.url, 'Missing page title', `${path(p.url)} has no <title>. Search engines show the title as the headline.`);
    else if (p.title.length > 60) add('title_long', 'low', p.url, 'Title too long', `The title is ${p.title.length} characters; Google cuts it off around 60.`, trimAt(p.title, 60), '', p.title);
    else if (p.title.length < 15) add('title_short', 'low', p.url, 'Title too short', `"${p.title}" says little. Name the service and the place, e.g. "Warehouse staffing in Phoenix | Brand".`);
    if (!p.description) add('desc_missing', 'medium', p.url, 'Missing meta description', `${path(p.url)} has no meta description, so Google writes its own snippet. Write about 120–155 characters that sell the page.`);
    else if (p.description.length > 155) add('desc_long', 'low', p.url, 'Meta description too long', `The description is ${p.description.length} characters; Google cuts it off around 155.`, trimAt(p.description, 155), '', p.description);
    if (!p.h1) add('h1_missing', 'medium', p.url, 'Missing main heading (H1)', `${path(p.url)} has no H1. Give each page one clear heading that names its topic.`);
    if (p.words < 200) add('thin', 'low', p.url, 'Thin content', `${path(p.url)} has about ${p.words} words. Pages that rank usually explain the topic in more depth.`);
    if (!p.canonical) add('canonical_missing', 'low', p.url, 'No canonical link', `${path(p.url)} has no rel=canonical. Add one pointing to the page's own address so duplicates don't compete.`);
    if (p.imagesNoAlt > 0) add('img_alt', 'low', p.url, 'Images without alt text', `${p.imagesNoAlt} of ${p.images} images on ${path(p.url)} have no alt text. Describe each image (it also helps accessibility).`);
    if (p.internalLinks < 3 && ok.length > 3) add('few_links', 'low', p.url, 'Few internal links', `${path(p.url)} links to only ${p.internalLinks} other pages on the site. Link related services and locations to spread authority.`);
  }
  for (const p of ok.filter(p => p.noindex))
    add('noindex', 'medium', p.url, 'Hidden from search (noindex)', `${path(p.url)} tells search engines not to index it. Remove noindex unless the page should stay out of Google.`);

  const dup = (field: 'title' | 'description', key: string, sev: Severity, label: string) => {
    const groups = new Map<string, PageFacts[]>();
    for (const p of indexable) if (p[field]) (groups.get(p[field]) ?? groups.set(p[field], []).get(p[field])!).push(p);
    for (const [v, list] of groups) if (list.length > 1)
      add(key, sev, null, `Duplicate ${label}`, `${list.length} pages share the ${label} "${v.slice(0, 80)}": ${list.slice(0, 4).map(p => path(p.url)).join(', ')}${list.length > 4 ? '…' : ''}. Give each page its own.`, '',
        createHash('sha256').update(v).digest('hex').slice(0, 12));
  };
  dup('title', 'title_dup', 'medium', 'title');
  dup('description', 'desc_dup', 'low', 'meta description');

  const home = ok.find(p => path(p.url) === '/' || path(p.url) === '');
  if (home && !home.schemaTypes.some(t => ['Organization', 'LocalBusiness', 'EmploymentAgency', 'ProfessionalService', 'WebSite', 'Corporation'].includes(t)))
    add('schema_home', 'medium', home.url, 'No business schema on the home page', 'Add Organization or LocalBusiness structured data (name, logo, address, phone, sameAs links) so search and AI engines know who the business is.');
  if (ok.length) {
    const ms = [...ok.map(p => p.ms)].sort((a, b) => a - b)[Math.floor(ok.length / 2)];
    if (ms > 1000) add('slow_site', 'medium', null, 'Site answers slowly', `Pages take about ${(ms / 1000).toFixed(1)} s to answer (median). Aim for under 0.8 s with caching or a CDN.`);
  }
  if (site) {
    if (!site.robots) add('robots_missing', 'low', null, 'No robots.txt', `https://${domain}/robots.txt is missing. Add one that allows crawling and lists the sitemap.`);
    if (!site.sitemap) add('sitemap_missing', 'high', null, 'No sitemap', `https://${domain}/sitemap.xml is missing. A sitemap helps Google find every page; submit it in Search Console.`);
    else {
      if (site.sitemapNoLastmod > 0) add('sitemap_lastmod', 'low', null, 'Sitemap without dates', `${site.sitemapNoLastmod} of ${site.sitemapUrls} sitemap entries have no <lastmod>. Dates help Google recrawl changed pages.`);
      if (site.newestLastmod && Date.parse(site.newestLastmod) < Date.now() - 180 * 86400000)
        add('sitemap_stale', 'low', null, 'Sitemap looks stale', `The newest sitemap date is ${site.newestLastmod.slice(0, 10)}. Update dates when pages change, and publish fresh content regularly.`);
    }
  }
  return out;
}

/** 0–100: each check counts at most three times, so one repeated small issue can't sink the score. */
export function score(issues: Issue[]): number {
  const byKey = new Map<string, number>();
  for (const i of issues) byKey.set(i.key, Math.min((byKey.get(i.key) ?? 0) + WEIGHT[i.severity], WEIGHT[i.severity] * 3));
  return Math.max(0, Math.round(100 - [...byKey.values()].reduce((a, b) => a + b, 0)));
}

export function createSiteHealth(o: { db: DbConfig; crawl?: CrawlOptions; afterAudit?: (clientId: string) => Promise<void> }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: string) => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('site', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include site health for this client' : 'Your role doesn’t allow this');
  };
  const running = new Set<string>();
  const crawlOpts = { maxPages: 80, ...o.crawl };

  /** Crawls the client's site, then queues fixes and closes open ones that are no longer found. */
  async function run(clientId: string, actor: string): Promise<{ issues: number; queued: number }> {
    const c = q<{ agencyId: string; domain: string | null }>(`SELECT json_build_object('agencyId', agency_id, 'domain', domain) FROM clients WHERE id = :'c'::uuid;`, { c: clientId });
    if (!c.domain) throw new AuthError(400, 'Add the client’s website first');
    const r = await recordCrawl(o.db, crawlOpts, { agencyId: c.agencyId, clientId, domain: c.domain, role: 'client', actor, purpose: 'audit' });
    if (r.error || !r.pages.length) return { issues: 0, queued: 0 };
    const issues = audit(c.domain, r.pages, r.site);
    const queued = q<number>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      WITH ins AS (INSERT INTO site_fixes (agency_id, client_id, crawl_id, check_key, severity, target_url, title, detail, suggestion, fingerprint, current_value)
        SELECT :'a'::uuid, :'c'::uuid, :'crawl'::uuid, i->>'key', i->>'severity', i->>'url', i->>'title', i->>'detail', i->>'suggestion', i->>'fp', coalesce(i->>'current', '')
        FROM jsonb_array_elements(:'i'::jsonb) i ON CONFLICT DO NOTHING RETURNING 1)
      SELECT count(*) FROM ins \\gset
      SELECT set_config('app.actor', 'system:audit', true) \\g /dev/null
      UPDATE site_fixes SET status = 'done', decided_by = coalesce(decided_by, 'system:audit'), decided_at = coalesce(decided_at, now()), done_by = 'system:audit', done_at = now()
        WHERE client_id = :'c'::uuid AND status IN ('proposed','approved') AND NOT (fingerprint = ANY (SELECT i->>'fp' FROM jsonb_array_elements(:'i'::jsonb) i));
      SELECT to_json(:'count'::int); COMMIT;`, { actor, a: c.agencyId, c: clientId, crawl: r.id, i: JSON.stringify(issues) });
    if (o.afterAudit) await o.afterAudit(clientId);           // AI-written fixes and auto-approve, when the client chose them
    return { issues: issues.length, queued };
  }

  /** "Run audit" (site edit): runs in the background, at most once an hour per client. */
  function start(m: Member, clientId: string) {
    need(m, clientId, 'edit');
    if (running.has(clientId)) throw new AuthError(409, 'An audit is already running');
    if (!q<boolean>(`SELECT to_json(domain IS NOT NULL) FROM clients WHERE id = :'c'::uuid;`, { c: clientId })) throw new AuthError(400, 'Add the client’s website first');
    if (q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM site_crawls WHERE client_id = :'c'::uuid AND purpose = 'audit' AND started_at > now() - interval '1 hour'));`, { c: clientId }))
      throw new AuthError(429, 'Audited in the last hour. Try again later.');
    running.add(clientId);
    const done = run(clientId, m.email).catch(e => { if (!(e instanceof AuthError)) console.error(e); return { issues: 0, queued: 0 }; }).finally(() => running.delete(clientId));
    return { started: true, done };
  }

  /** Weekly audits for every client with a website (and no audit in the last 7 days). */
  async function runDue(): Promise<number> {
    const due = q<string[]>(`SELECT coalesce(json_agg(c.id), '[]') FROM clients c JOIN agencies a ON a.id = c.agency_id
      WHERE c.domain IS NOT NULL AND c.archived_at IS NULL AND a.status = 'active' AND agency_may_act(a.id)
        AND NOT EXISTS (SELECT 1 FROM site_crawls s WHERE s.client_id = c.id AND s.purpose = 'audit' AND s.started_at > now() - interval '7 days');`);
    for (const id of due.slice(0, 5)) if (!running.has(id)) {
      running.add(id);
      try { await run(id, 'system:audit'); } catch (e) { if (!(e instanceof AuthError)) console.error(e); } finally { running.delete(id); }
    }
    return Math.min(due.length, 5);
  }

  function overview(m: Member, clientId: string) {
    need(m, clientId, 'view');
    const d = as<{ edit: boolean; approve: boolean; audits: { id: string; startedAt: string; finishedAt: string | null; pages: number; blocked: number; error: string | null; site: SiteFacts }[];
                   fixes: unknown[] }>(m, `SELECT json_build_object(
      'edit', current_can('site', 'edit'), 'approve', current_can('site', 'approve'),
      'audits', (SELECT coalesce(json_agg(json_build_object('id', id, 'startedAt', started_at, 'finishedAt', finished_at, 'pages', pages, 'blocked', blocked, 'error', error, 'site', site)
                  ORDER BY started_at DESC), '[]') FROM (SELECT * FROM site_crawls WHERE client_id = :'c'::uuid AND purpose = 'audit' ORDER BY started_at DESC LIMIT 8) s),
      'fixes', (SELECT coalesce(json_agg(json_build_object('id', id, 'key', check_key, 'severity', severity, 'url', target_url, 'title', title, 'detail', detail, 'suggestion', suggestion,
                  'status', status, 'decidedBy', decided_by, 'doneBy', done_by, 'doneAt', done_at, 'prUrl', pr_url, 'prNumber', pr_number,
                  'appliedVia', applied_via, 'appliedAt', applied_at, 'canCms', check_key = ANY (string_to_array(:'cms', ',')), 'ai', ai,
                  'canPr', check_key = ANY (string_to_array(:'fixable', ',')))
                  ORDER BY (status = 'proposed') DESC, (status = 'approved') DESC, array_position(ARRAY['high','medium','low'], severity), found_at DESC), '[]')
                FROM (SELECT * FROM site_fixes WHERE client_id = :'c'::uuid AND (status IN ('proposed','approved') OR coalesce(done_at, decided_at) > now() - interval '30 days')) f));`, { c: clientId, fixable: PR_FIXABLE.join(','), cms: CMS_KEYS.join(',') });
    const domain = q<string | null>(`SELECT to_json(domain) FROM clients WHERE id = :'c'::uuid;`, { c: clientId });
    return { running: running.has(clientId), domain, edit: d.edit, approve: d.approve, latest: d.audits[0] ?? null, history: scores(clientId, d.audits), fixes: d.fixes };
  }

  /** Score history: re-run the checks on each stored audit (page facts are kept, so this is cheap). No access check. */
  function scores(clientId: string, auditsIn?: { id: string; finishedAt: string | null; pages: number; error: string | null; site: SiteFacts }[]) {
    const domain = q<string | null>(`SELECT to_json(domain) FROM clients WHERE id = :'c'::uuid;`, { c: clientId });
    const audits = auditsIn ?? q<{ id: string; finishedAt: string | null; pages: number; error: string | null; site: SiteFacts }[]>(`SELECT coalesce(json_agg(json_build_object('id', id, 'finishedAt', finished_at,
      'pages', pages, 'error', error, 'site', site) ORDER BY started_at DESC), '[]') FROM (SELECT * FROM site_crawls WHERE client_id = :'c'::uuid AND role = 'client' AND purpose = 'audit' ORDER BY started_at DESC LIMIT 12) x;`, { c: clientId });
    return audits.filter(a => a.finishedAt && !a.error).map(a => {
      const pages = q<PageFacts[]>(`SELECT coalesce(json_agg(json_build_object('url', url, 'status', status, 'ms', ms, 'title', title, 'description', description, 'h1', h1, 'words', words,
        'schemaTypes', schema_types, 'internalLinks', internal_links, 'canonical', canonical, 'noindex', noindex, 'images', images, 'imagesNoAlt', images_no_alt)), '[]')
        FROM crawl_pages WHERE crawl_id = :'id'::uuid;`, { id: a.id });
      const issues = audit(domain ?? '', pages, a.site && Object.keys(a.site).length ? a.site : null);
      return { at: a.finishedAt, score: score(issues), pages: a.pages,
               counts: { high: issues.filter(i => i.severity === 'high').length, medium: issues.filter(i => i.severity === 'medium').length, low: issues.filter(i => i.severity === 'low').length } };
    });
  }

  /** Approve or reject (site approve), or mark an approved fix done (site edit). */
  function decide(m: Member, fixId: string, status: 'approved' | 'rejected' | 'done') {
    const clientId = as<string | null>(m, `SELECT to_json(client_id) FROM site_fixes WHERE id = :'i'::uuid;`, { i: fixId });
    if (!clientId) throw new AuthError(404, 'Fix not found');
    need(m, clientId, status === 'done' ? 'edit' : 'approve');
    let changed: string | null;
    try {
      changed = as<string | null>(m, `UPDATE site_fixes SET status = :'s', decided_by = coalesce(decided_by, :'by'), decided_at = coalesce(decided_at, now()),
               done_by = CASE WHEN :'s' = 'done' THEN :'by' END, done_at = CASE WHEN :'s' = 'done' THEN now() END
             WHERE id = :'i'::uuid RETURNING to_json(id);`, { i: fixId, s: status, by: m.email });
    } catch (e) {
      const msg = String((e as { stderr?: string }).stderr ?? '').match(/ERROR:\s+(.*)/)?.[1];
      throw new AuthError(409, msg && !/violates/.test(msg) ? msg : 'That fix can’t move to that state');
    }
    // Row-level security hides rows a person can't change (e.g. marking a fix done before it's approved).
    if (!changed) throw new AuthError(409, status === 'done' ? 'A fix has to be approved before it’s marked done' : 'That fix can’t move to that state');
  }

  return { start, run, runDue, overview, scores, decide };
}
export type SiteHealth = ReturnType<typeof createSiteHealth>;
