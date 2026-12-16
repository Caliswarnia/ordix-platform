// Job openings (109): a client's open jobs, kept on the Social tab so posts and Meta job ads can be made from them.
// Social view lists them; Social edit adds, edits and marks them filled, closed or open again (rows stay). Turning
// one into a post or an ad happens in the browser through the existing post editor and Meta campaign builder.
//
//   GET  /api/clients/:id/jobs                       open jobs first, then the latest 20 done, with Apply clicks
//                                                    on the link-in-bio page in the last 30 days (110), and when a post with
//                                                    its apply link last went out and is next scheduled, and applicants: lead
//                                                    form leads from campaigns named "Job: <title>…", and running campaigns built here
//                                                    with such names (both only with Ads view)  social: view
//   POST /api/clients/:id/jobs {title, location, pay, schedule, apply_url, details}   add (up to 100 open)   social: edit
//   (closes_on YYYY-MM-DD, optional: the job closes itself once that day has ended across the US; expire() runs hourly)
//   POST /api/jobs/:id {…same, status}               edit one, or set status open | filled | closed    social: edit
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';

type Member = SignedIn & { workspace: Workspace };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_OPEN = 100;

/** The job's fields from a request body, trimmed and checked. */
export function cleanJob(b: Record<string, unknown>) {
  const s = (k: string) => String(b[k] ?? '').trim().replace(/[ \t]+/g, ' ');
  const j = { title: s('title'), location: s('location'), pay: s('pay'), schedule: s('schedule'), apply_url: s('apply_url'), details: String(b.details ?? '').trim(), closes_on: s('closes_on') };
  if (!j.title || j.title.length > 100) throw new AuthError(400, 'Give the job a title (up to 100 characters)');
  if (j.location.length > 100) throw new AuthError(400, 'The place can be up to 100 characters');
  if (j.pay.length > 60) throw new AuthError(400, 'Pay can be up to 60 characters, like $18–$21/hr');
  if (j.schedule.length > 60) throw new AuthError(400, 'The schedule can be up to 60 characters, like Full time, nights');
  if (j.apply_url && (j.apply_url.length > 500 || !/^https:\/\/\S+$/.test(j.apply_url))) throw new AuthError(400, 'The apply link must start with https://');
  if (j.closes_on && (!/^\d{4}-\d{2}-\d{2}$/.test(j.closes_on) || Number.isNaN(Date.parse(j.closes_on + 'T00:00:00Z')) || new Date(j.closes_on + 'T00:00:00Z').toISOString().slice(0, 10) !== j.closes_on))
    throw new AuthError(400, 'Choose a valid closing date');
  if (j.details.length > 1000) throw new AuthError(400, 'Details can be up to 1,000 characters');
  return j;
}

/** A post is about a job when it links or mentions its apply link or its job page (…/jobs/<id>). Uses aliases p and job_openings. */
export const MENTIONS = `(p.link_url = job_openings.apply_url OR strpos(p.message, job_openings.apply_url) > 0 OR strpos(p.link_url || ' ' || p.message, '/jobs/' || job_openings.id::text) > 0)`;

export function createJobs(o: { db: DbConfig; bioBase?: string }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!UUID.test(clientId)) throw new AuthError(404, 'Not found');
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include social for this client' : 'Your role doesn’t allow this');
  };
  const cols = `'id', id, 'title', title, 'location', location, 'pay', pay, 'schedule', schedule, 'applyUrl', apply_url, 'details', details, 'status', status, 'closesOn', closes_on, 'createdAt', created_at, 'updatedAt', updated_at,
    'pageViews', (SELECT coalesce(sum(v.n), 0) FROM job_page_views v WHERE v.job_id = job_openings.id AND v.day > current_date - 30),
    'viewSources', (SELECT coalesce(json_agg(json_build_object('source', s.source, 'n', s.n, 'applies', s.applies) ORDER BY s.n DESC, s.applies DESC, s.source), '[]') FROM
      (SELECT v.source, sum(v.n)::int n, sum(v.applies)::int applies FROM job_page_views v WHERE v.job_id = job_openings.id AND v.day > current_date - 30 GROUP BY v.source) s),
    'applyClicks', (SELECT coalesce(sum(k.n), 0) FROM bio_clicks k WHERE k.client_id = job_openings.client_id AND k.target = job_openings.id::text AND k.day > current_date - 30),
    'lastPosted', (SELECT max(p.published_at) FROM social_posts p WHERE p.client_id = job_openings.client_id AND job_openings.apply_url <> ''
      AND p.status IN ('published', 'partly_published') AND ${MENTIONS}),
    'nextPost', (SELECT min(p.scheduled_at) FROM social_posts p WHERE p.client_id = job_openings.client_id AND job_openings.apply_url <> ''
      AND p.status IN ('scheduled', 'waiting_approval') AND p.scheduled_at > now() AND ${MENTIONS}),
    'applicants', (SELECT json_build_object('n', count(*), 'qualified', count(*) FILTER (WHERE l.status IN ('qualified', 'won')), 'won', count(*) FILTER (WHERE l.status = 'won'))
      FROM ad_leads l WHERE l.client_id = job_openings.client_id AND l.erased_at IS NULL AND starts_with(lower(l.campaign), lower('job: ' || job_openings.title))),
    'runningAds', (SELECT coalesce(json_agg(json_build_object('id', c.id, 'name', c.name, 'channel', c.channel, 'dailyBudget', c.daily_budget) ORDER BY c.name), '[]')
      FROM paid_campaigns c WHERE c.client_id = job_openings.client_id AND c.status = 'active' AND starts_with(lower(c.name), lower('job: ' || job_openings.title)))`;

  function list(m: Member, clientId: string) {
    need(m, clientId, 'view');
    // The job pages' address, when the client's link-in-bio page is published with jobs shown.
    const slug = as<string | null>(m, `SELECT to_json(slug) FROM bio_pages WHERE client_id = :'c'::uuid AND published AND show_jobs;`, { c: clientId });
    const open = as<unknown[]>(m, `SELECT coalesce(json_agg(json_build_object(${cols}) ORDER BY created_at DESC), '[]') FROM job_openings WHERE client_id = :'c'::uuid AND status = 'open';`, { c: clientId });
    const done = as<unknown[]>(m, `SELECT coalesce(json_agg(x), '[]') FROM (SELECT json_build_object(${cols}) x FROM job_openings WHERE client_id = :'c'::uuid AND status <> 'open' ORDER BY updated_at DESC LIMIT 20) t;`, { c: clientId });
    return { open, done, pageBase: slug && o.bioBase ? `${o.bioBase.replace(/\/$/, '')}/bio/${slug}/jobs/` : null, edit: as<boolean>(m, `SELECT to_json(current_can('social', 'edit'));`), ads: as<boolean>(m, `SELECT to_json(current_can('ads', 'view'));`) };
  }

  function add(m: Member, clientId: string, b: Record<string, unknown>) {
    need(m, clientId, 'edit');
    const j = cleanJob(b);
    if (q<number>(`SELECT to_json(count(*)) FROM job_openings WHERE client_id = :'c'::uuid AND status = 'open';`, { c: clientId }) >= MAX_OPEN)
      throw new AuthError(400, `That’s ${MAX_OPEN} open jobs for this client; mark some filled or closed first`);
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO job_openings (agency_id, client_id, title, location, pay, schedule, apply_url, details, closes_on, created_by, updated_by)
        SELECT agency_id, id, :'t', :'l', :'p', :'s', :'u', :'d', nullif(:'co', '')::date, :'actor', :'actor' FROM clients WHERE id = :'c'::uuid;
      SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, t: j.title, l: j.location, p: j.pay, s: j.schedule, u: j.apply_url, d: j.details, co: j.closes_on });
    return list(m, clientId);
  }

  /** Edits a job (any field given) or sets its status. */
  function update(m: Member, id: string, b: Record<string, unknown>) {
    if (!UUID.test(id)) throw new AuthError(404, 'Not found');
    const cur = as<Record<string, string> | null>(m, `SELECT json_build_object('client_id', client_id, 'title', title, 'location', location, 'pay', pay, 'schedule', schedule, 'apply_url', apply_url, 'details', details, 'closes_on', coalesce(closes_on::text, ''), 'status', status) FROM job_openings WHERE id = :'i'::uuid;`, { i: id });
    if (!cur) throw new AuthError(404, 'Not found');
    need(m, cur.client_id, 'edit');
    const j = cleanJob({ ...cur, ...Object.fromEntries(Object.entries(b).filter(([k]) => ['title', 'location', 'pay', 'schedule', 'apply_url', 'details', 'closes_on'].includes(k))) });
    const status = b.status === undefined ? cur.status : String(b.status);
    if (!['open', 'filled', 'closed'].includes(status)) throw new AuthError(400, 'Status can be open, filled or closed');
    if (status === 'open' && cur.status !== 'open' && q<number>(`SELECT to_json(count(*)) FROM job_openings WHERE client_id = :'c'::uuid AND status = 'open';`, { c: cur.client_id }) >= MAX_OPEN)
      throw new AuthError(400, `That’s ${MAX_OPEN} open jobs for this client; mark some filled or closed first`);
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      UPDATE job_openings SET title = :'t', location = :'l', pay = :'p', schedule = :'s', apply_url = :'u', details = :'d', closes_on = nullif(:'co', '')::date, status = :'st', updated_by = :'actor', updated_at = now() WHERE id = :'i'::uuid;
      SELECT 'null'::json; COMMIT;`, { actor: m.email, i: id, t: j.title, l: j.location, p: j.pay, s: j.schedule, u: j.apply_url, d: j.details, co: j.closes_on, st: status });
    return list(m, cur.client_id);
  }
  /** Closes open jobs whose closing date has ended everywhere in the US (the date in Hawaii is past it). Hourly. */
  function expire(): number {
    return q<number>(`BEGIN; SELECT set_config('app.actor', 'system:jobs', true) \\g /dev/null
      WITH x AS (UPDATE job_openings SET status = 'closed', updated_by = 'system:jobs', updated_at = now()
        WHERE status = 'open' AND closes_on < (now() AT TIME ZONE 'Pacific/Honolulu')::date RETURNING 1) SELECT to_json(count(*)) FROM x; COMMIT;`);
  }
  return { list, add, update, expire };
}
export type Jobs = ReturnType<typeof createJobs>;
