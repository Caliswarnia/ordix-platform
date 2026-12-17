// Link-in-bio pages (078): one public page per client (/bio/<slug>) for its Instagram, TikTok, Threads or Pinterest
// profile: the client's name, a short intro, up to 20 link buttons and, if wanted, the latest published image posts
// (each opens the post's own link). Clicks go through /bio/<slug>/go/<target> so they are counted per day; only
// saved addresses are ever redirected to. The page names the agency at the bottom, never the product, and shows only
// while published, the client isn't archived and the agency may act.
//
//   GET  /api/clients/:id/bio       the page's settings and clicks over 30 days            social: view
//   POST /api/clients/:id/bio {slug, title, intro, links: [{label, url}], showPosts, published}   save    social: edit
//   GET  /bio/:slug (public page)   GET /bio/:slug/go/:target (counts the click, then redirects)
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';

type Member = SignedIn & { workspace: Workspace };
export const BIO_SLUG = /^[a-z0-9](?:[a-z0-9-]{1,58}[a-z0-9])$/;
const LINK_URL = /^(https?:\/\/[^\s<>"]+|mailto:[^\s<>"]+|tel:[+0-9 ()-]+)$/i;
const MAX_LINKS = 20;
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export const BIO_HEADERS = {
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60',
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'strict-origin-when-cross-origin',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

interface Link { label: string; url: string }
interface Live { id: string; clientId: string; slug: string; title: string; intro: string; links: Link[]; showPosts: boolean; showJobs: boolean; client: string; agency: string }

const SOURCES: [RegExp, string][] = [[/(^|\.)google\./, 'google'], [/(^|\.)(facebook\.com|fb\.com|fb\.me)$/, 'facebook'], [/(^|\.)instagram\.com$/, 'instagram'],
  [/(^|\.)(linkedin\.com|lnkd\.in)$/, 'linkedin'], [/(^|\.)(x\.com|twitter\.com|t\.co)$/, 'x'], [/(^|\.)tiktok\.com$/, 'tiktok'], [/(^|\.)threads\.(net|com)$/, 'threads'],
  [/(^|\.)(bsky\.app|bsky\.social)$/, 'bluesky'], [/(^|\.)(pinterest\.[a-z.]+|pin\.it)$/, 'pinterest'], [/(^|\.)(youtube\.com|youtu\.be)$/, 'youtube'], [/(^|\.)indeed\.com$/, 'indeed'],
  [/(^|\.)(bing\.com|duckduckgo\.com|yahoo\.com)$/, 'search']];
/** Where a visit came from: utm_source (cleaned) when present, else the referring site's name, else "direct".
 *  A referrer on our own host (the link-in-bio page) is "bio". */
export function visitSource(utm: string, referrer: string, ownHost: string): string {
  const u = utm.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 30);
  if (u) return u;
  let host = '';
  try { host = new URL(referrer).hostname.toLowerCase(); } catch { return 'direct'; }
  if (!host) return 'direct';
  if (host === ownHost.toLowerCase()) return 'bio';
  return SOURCES.find(([re]) => re.test(host))?.[1] ?? 'other';
}

/** Pay text like "$19–$21/hr", "$45,000 a year" or "18 per hour" as schema.org MonetaryAmount, or null. */
export function payAmount(pay: string): Record<string, unknown> | null {
  const m = pay.replace(/,/g, '').match(/\$?\s*(\d+(?:\.\d+)?)\s*(?:k\b)?\s*(?:(?:-|–|—|to)\s*\$?\s*(\d+(?:\.\d+)?)\s*(?:k\b)?)?\s*(?:\/|per|an?|each)?\s*(hr|hour|hourly|yr|year|annually|annual|wk|week|weekly|mo|month|monthly|day|daily)\b/i);
  if (!m) return null;
  const k = /\d\s*k\b/i.test(pay) ? 1000 : 1, lo = Number(m[1]) * k, hi = m[2] ? Number(m[2]) * k : null;
  const u = m[3].toLowerCase(), unit = /^(hr|hour)/.test(u) ? 'HOUR' : /^(yr|year|annual)/.test(u) ? 'YEAR' : /^(wk|week)/.test(u) ? 'WEEK' : /^(mo|month)/.test(u) ? 'MONTH' : 'DAY';
  if (!(lo > 0) || (hi !== null && !(hi >= lo))) return null;
  return { '@type': 'MonetaryAmount', currency: 'USD', value: { '@type': 'QuantitativeValue', ...(hi !== null ? { minValue: lo, maxValue: hi } : { value: lo }), unitText: unit } };
}
/** Schedule text as schema.org employmentType values (FULL_TIME, PART_TIME, TEMPORARY, CONTRACTOR, PER_DIEM, INTERN). */
export function employmentTypes(schedule: string): string[] {
  const t = schedule.toLowerCase(), out: string[] = [];
  if (/full[\s-]?time/.test(t)) out.push('FULL_TIME');
  if (/part[\s-]?time/.test(t)) out.push('PART_TIME');
  if (/\btemp(orary)?\b|seasonal|temp[\s-]to[\s-]hire/.test(t)) out.push('TEMPORARY');
  if (/contract/.test(t)) out.push('CONTRACTOR');
  if (/per[\s-]?diem/.test(t)) out.push('PER_DIEM');
  if (/intern/.test(t)) out.push('INTERN');
  return out;
}
/** "Phoenix, AZ" (or "Phoenix, Arizona 85001") as a schema.org PostalAddress in the US; a single word is the city. */
export function placeAddress(location: string): Record<string, string> | null {
  const parts = location.split(',').map(x => x.trim()).filter(Boolean);
  if (!parts.length || /remote/i.test(location)) return null;
  const region = (parts[1] ?? '').replace(/\s*\d{5}(-\d{4})?$/, '').trim(), zip = (parts[1] ?? '').match(/\d{5}(-\d{4})?$/)?.[0];
  return { '@type': 'PostalAddress', addressLocality: parts[0], ...(region ? { addressRegion: region } : {}), ...(zip ? { postalCode: zip } : {}), addressCountry: 'US' };
}

export function createBio(o: { db: DbConfig; publicUrl: string }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const base = () => o.publicUrl.replace(/\/$/, '');

  function get(m: Member, clientId: string) {
    const r = as<{ ok: boolean; edit: boolean; client: string } | null>(m, `SELECT json_build_object('ok', can_reach_client(:'c'::uuid) AND current_can('social', 'view'),
      'edit', current_can('social', 'edit'), 'client', (SELECT name FROM clients WHERE id = :'c'::uuid));`, { c: clientId });
    if (!r?.ok) throw new AuthError(403, 'Your role doesn’t include social for this client');
    const page = as<Record<string, unknown> | null>(m, `SELECT json_build_object('slug', slug, 'title', title, 'intro', intro, 'links', links, 'showPosts', show_posts, 'showJobs', show_jobs,
        'published', published, 'updatedBy', updated_by, 'updatedAt', updated_at) FROM bio_pages WHERE client_id = :'c'::uuid;`, { c: clientId });
    const clicks = as<{ target: string; label: string; n: number }[]>(m, `SELECT coalesce(json_agg(x ORDER BY x.n DESC), '[]') FROM (
        SELECT k.target, max(k.label) AS label, sum(k.n)::int AS n FROM bio_clicks k JOIN bio_pages b ON b.id = k.page_id
        WHERE b.client_id = :'c'::uuid AND k.day > current_date - 30 GROUP BY k.target) x;`, { c: clientId });
    const suggested = r.client.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
    return { page, edit: r.edit, url: page ? `${base()}/bio/${page.slug}` : null, base: `${base()}/bio/`, suggestedSlug: suggested.length >= 3 ? suggested : '',
      clicks, totalClicks: clicks.reduce((s, c) => s + c.n, 0) };
  }

  function save(m: Member, clientId: string, b: Record<string, unknown>) {
    const ok = as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', 'edit'));`, { c: clientId });
    if (!ok) throw new AuthError(403, 'Your role can’t change this client’s social pages');
    const slug = String(b.slug ?? '').trim().toLowerCase();
    if (!BIO_SLUG.test(slug)) throw new AuthError(400, 'The address must be 3 to 60 letters, numbers or dashes, starting and ending with a letter or number');
    const title = String(b.title ?? '').replace(/\s+/g, ' ').trim();
    if (title.length > 100) throw new AuthError(400, 'Keep the title to 100 characters');
    const intro = String(b.intro ?? '').trim();
    if (intro.length > 300) throw new AuthError(400, 'Keep the intro to 300 characters');
    const raw = Array.isArray(b.links) ? b.links : [];
    const links: Link[] = [];
    for (const l of raw as Record<string, unknown>[]) {
      const label = String(l?.label ?? '').replace(/\s+/g, ' ').trim(), url = String(l?.url ?? '').trim();
      if (!label && !url) continue;
      if (!label) throw new AuthError(400, 'Give every link a button label');
      if (label.length > 80) throw new AuthError(400, `Keep “${label.slice(0, 30)}…” to 80 characters`);
      if (!LINK_URL.test(url) || url.length > 2000) throw new AuthError(400, `“${label}” needs an address starting with https://, mailto: or tel:`);
      links.push({ label, url });
    }
    if (links.length > MAX_LINKS) throw new AuthError(400, `Up to ${MAX_LINKS} links`);
    const taken = q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM bio_pages WHERE slug = :'s' AND client_id <> :'c'::uuid));`, { s: slug, c: clientId });
    if (taken) throw new AuthError(409, 'That address is taken. Try another.');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO bio_pages (agency_id, client_id, slug, title, intro, links, show_posts, show_jobs, published, updated_by)
        SELECT agency_id, id, :'s', :'t', :'i', :'l'::jsonb, :'sp'::boolean, :'sj'::boolean, :'pub'::boolean, :'actor' FROM clients WHERE id = :'c'::uuid
      ON CONFLICT (client_id) DO UPDATE SET slug = EXCLUDED.slug, title = EXCLUDED.title, intro = EXCLUDED.intro, links = EXCLUDED.links,
        show_posts = EXCLUDED.show_posts, show_jobs = EXCLUDED.show_jobs, published = EXCLUDED.published, updated_by = EXCLUDED.updated_by, updated_at = now(); COMMIT;`,
      { actor: m.email, c: clientId, s: slug, t: title, i: intro, l: JSON.stringify(links), sp: String(b.showPosts !== false), sj: String(b.showJobs !== false), pub: String(b.published === true) });
    return get(m, clientId);
  }

  /** The page behind a slug, if it is showing. */
  function live(slug: string): Live | null {
    if (!BIO_SLUG.test(slug)) return null;
    return q<Live | null>(`SELECT json_build_object('id', b.id, 'clientId', b.client_id, 'slug', b.slug, 'title', b.title, 'intro', b.intro, 'links', b.links,
        'showPosts', b.show_posts, 'showJobs', b.show_jobs, 'client', c.name, 'agency', a.name)
      FROM bio_pages b JOIN clients c ON c.id = b.client_id JOIN agencies a ON a.id = b.agency_id
      WHERE b.slug = :'s' AND b.published AND c.archived_at IS NULL AND a.status = 'active' AND agency_may_act(b.agency_id);`, { s: slug });
  }

  function posts(p: Live) {
    if (!p.showPosts) return [];
    return q<{ id: string; image: string; alt: string; message: string; link: string }[]>(`SELECT coalesce(json_agg(x ORDER BY x.at DESC), '[]') FROM (
      SELECT id, image_url AS image, coalesce(image_alts[1], '') AS alt, left(message, 140) AS message, link_url AS link, published_at AS at
      FROM social_posts WHERE client_id = :'c'::uuid AND status IN ('published', 'partly_published') AND image_url <> ''
      ORDER BY published_at DESC NULLS LAST LIMIT 12) x;`, { c: p.clientId });
  }

  /** The client's open jobs for the page (newest first, up to 30), when the page shows them. */
  function jobs(p: Live) {
    if (!p.showJobs) return [];
    return q<{ id: string; title: string; location: string; pay: string; schedule: string; apply: string }[]>(`SELECT coalesce(json_agg(x ORDER BY x.at DESC), '[]') FROM (
      SELECT id, title, location, pay, schedule, apply_url AS apply, created_at AS at FROM job_openings WHERE client_id = :'c'::uuid AND status = 'open'
      ORDER BY created_at DESC LIMIT 30) x;`, { c: p.clientId });
  }

  /** Open Graph and X card tags, so a shared link shows a title, text and (when there is one) a picture. */
  function share(o: { title: string; description: string; url: string; site: string; image?: string | null }): string {
    const m = (k: string, v: string, attr = 'property') => `<meta ${attr}="${k}" content="${esc(v)}">`;
    const text = o.description.replace(/\s+/g, ' ').trim();
    return m('og:type', 'website') + m('og:title', o.title) + m('og:description', text) + m('og:url', o.url) + m('og:site_name', o.site) +
      (o.image ? m('og:image', o.image) : '') + m('twitter:card', o.image ? 'summary_large_image' : 'summary', 'name');
  }

  /** The public page's HTML, or null when there is no showing page at that address. */
  function page(slug: string): string | null {
    const p = live(slug);
    if (!p) return null;
    const title = p.title || p.client;
    const go = (t: string) => `/bio/${p.slug}/go/${t}`;
    const buttons = p.links.map((l, i) => `<a class="b" href="${esc(go('l' + i))}" rel="nofollow">${esc(l.label)}</a>`).join('');
    const openJobs = jobs(p).map(j => {
      const meta = [j.location, j.pay, j.schedule].filter(Boolean).map(esc).join(' · ');
      return `<li><a class="jt" href="/bio/${esc(p.slug)}/jobs/${esc(j.id)}"><b>${esc(j.title)}</b></a>${meta ? `<span>${meta}</span>` : ''}${j.apply ? `<a class="a" href="${esc(go(j.id))}" rel="nofollow">Apply</a>` : ''}</li>`;
    }).join('');
    const pics = posts(p), tiles = pics.map(x => {
      const img = `<img src="${esc(x.image)}" alt="${esc(x.alt || x.message)}" loading="lazy">`;
      return x.link ? `<a class="t" href="${esc(go(x.id))}" rel="nofollow">${img}</a>` : `<div class="t">${img}</div>`;
    }).join('');
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(p.intro || title)}">${share({ title, description: p.intro || title, url: `${base()}/bio/${p.slug}`, site: p.client, image: pics[0]?.image })}
<style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f4f4f2;color:#1d1d1b}
main{max-width:520px;margin:0 auto;padding:40px 18px 24px;text-align:center}h1{font-size:24px;margin:0 0 8px}
p.i{margin:0 0 22px;color:#4a4a46;white-space:pre-line;line-height:1.45}
a.b{display:block;margin:0 0 12px;padding:15px 16px;border-radius:12px;background:#1d1d1b;color:#fff;text-decoration:none;font-weight:600}
a.b:hover,a.b:focus-visible{background:#3a3a36}a.b:focus-visible,a.t:focus-visible{outline:3px solid #2f6f5e;outline-offset:2px}
.g{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:22px}.t{display:block;aspect-ratio:1;overflow:hidden;border-radius:6px;background:#ddd}
.t img{width:100%;height:100%;object-fit:cover;display:block}
h2{font-size:17px;margin:26px 0 10px}ul.j{list-style:none;margin:0;padding:0;text-align:left}ul.j li{background:#fff;border-radius:12px;padding:13px 14px;margin:0 0 10px;display:grid;grid-template-columns:1fr auto;gap:2px 12px;align-items:center}
a.jt{color:inherit;text-decoration:none}a.jt:hover b,a.jt:focus-visible b{text-decoration:underline}ul.j span{grid-column:1;font-size:14px;color:#4a4a46}a.a{grid-column:2;grid-row:1/span 2;padding:9px 14px;border-radius:10px;background:#2f6f5e;color:#fff;text-decoration:none;font-weight:600}
a.a:focus-visible{outline:3px solid #1d1d1b;outline-offset:2px}footer{margin-top:28px;font-size:12px;color:#77776f}
</style></head><body><main><h1>${esc(title)}</h1>${p.intro ? `<p class="i">${esc(p.intro)}</p>` : ''}${buttons}
${openJobs ? `<h2>Open jobs</h2><ul class="j">${openJobs}</ul>` : ''}${tiles ? `<div class="g">${tiles}</div>` : ''}<footer>Page by ${esc(p.agency)}</footer></main></body></html>`;
  }

  /** One job's public page with schema.org JobPosting data (for Google's job search). 410 once the job is filled or
   *  closed, null when the page or job doesn't exist or the page doesn't show jobs. */
  function jobPage(slug: string, id: string, ua = '', from = { utm: '', referrer: '' }): { status: 200 | 410; html: string } | null {
    const p = live(slug);
    if (!p || !p.showJobs || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return null;
    const j = q<{ id: string; title: string; location: string; pay: string; schedule: string; apply: string; details: string; status: string; posted: string; closesOn: string | null; image: string | null } | null>(`
      SELECT json_build_object('id', id, 'title', title, 'location', location, 'pay', pay, 'schedule', schedule, 'apply', apply_url, 'details', details, 'status', status,
        'posted', created_at, 'closesOn', closes_on,
        -- The link preview's picture: the newest image from a post about this job (live or on its way out).
        'image', (SELECT x.image_url FROM social_posts x WHERE x.client_id = job_openings.client_id AND x.image_url <> ''
          AND x.status IN ('published', 'partly_published', 'scheduled', 'waiting_approval')
          AND (strpos(x.link_url || ' ' || x.message, '/jobs/' || job_openings.id::text) > 0
            OR (job_openings.apply_url <> '' AND (x.link_url = job_openings.apply_url OR strpos(x.message, job_openings.apply_url) > 0)))
          ORDER BY coalesce(x.published_at, x.scheduled_at) DESC NULLS LAST LIMIT 1))
        FROM job_openings WHERE id = :'i'::uuid AND client_id = :'c'::uuid;`, { i: id, c: p.clientId });
    if (!j) return null;
    const back = `<a class="m" href="/bio/${esc(p.slug)}">See all jobs at ${esc(p.title || p.client)}</a>`;
    const head = (title: string, extra = '') => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>${extra}<style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f4f4f2;color:#1d1d1b}
main{max-width:560px;margin:0 auto;padding:40px 18px 24px}h1{font-size:24px;margin:0 0 6px}p.s{margin:0 0 4px;color:#4a4a46}
.d{background:#fff;border-radius:12px;padding:16px;margin:18px 0;white-space:pre-line;line-height:1.5}
.sh{margin:18px 0;text-align:center}.sh p{margin:0 0 8px;font-size:14px;color:#4a4a46}.sh a{display:inline-block;margin:0 4px 8px;padding:8px 12px;border-radius:10px;border:1px solid #c9c9c3;background:#fff;color:#1d1d1b;text-decoration:none;font-size:14px;font-weight:600}
.sh a:focus-visible{outline:3px solid #2f6f5e;outline-offset:2px}
a.b{display:block;text-align:center;margin:18px 0 12px;padding:15px 16px;border-radius:12px;background:#2f6f5e;color:#fff;text-decoration:none;font-weight:600}
a.b:focus-visible,a.m:focus-visible{outline:3px solid #1d1d1b;outline-offset:2px}a.m{color:#2f6f5e}footer{margin-top:28px;font-size:12px;color:#77776f;text-align:center}
</style></head><body><main>`;
    const foot = `<footer>Page by ${esc(p.agency)}</footer></main></body></html>`;
    if (j.status !== 'open') return { status: 410, html: `${head('This job is no longer open', '<meta name="robots" content="noindex">')}<h1>This job is no longer open</h1><p class="s">${esc(j.title)} has been filled or closed.</p><p>${back}</p>${foot}` };
    // A visit by a person (crawlers and link previews left out) counts as a view, under where it came from.
    const src = visitSource(from.utm, from.referrer, new URL(base()).hostname);
    if (ua && !/bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|whatsapp|telegram|discord|skype|headless|curl|wget|python|okhttp|go-http|java\//i.test(ua))
      q(`INSERT INTO job_page_views (job_id, client_id, source, n) VALUES (:'j'::uuid, :'c'::uuid, :'s', 1)
        ON CONFLICT (job_id, day, source) DO UPDATE SET n = job_page_views.n + 1; SELECT 'null'::json;`,
        { j: j.id, c: p.clientId, s: src });
    const where = j.location || '', company = p.client;
    const description = j.details || `${j.title}${where ? ` in ${where}` : ''}${j.pay ? `. Pay: ${j.pay}` : ''}${j.schedule ? `. Schedule: ${j.schedule}` : ''}.`;
    const addr = placeAddress(where), pay = payAmount(j.pay), types = employmentTypes(j.schedule);
    const data: Record<string, unknown> = { '@context': 'https://schema.org/', '@type': 'JobPosting', title: j.title,
      description: esc(description).replace(/\n/g, '<br>'), datePosted: j.posted.slice(0, 10),
      hiringOrganization: { '@type': 'Organization', name: company },
      ...(j.closesOn ? { validThrough: `${j.closesOn}T23:59:59-10:00` } : {}),
      ...(types.length ? { employmentType: types.length === 1 ? types[0] : types } : {}),
      ...(addr ? { jobLocation: { '@type': 'Place', address: addr } } : /remote/i.test(where) ? { jobLocationType: 'TELECOMMUTE', applicantLocationRequirements: { '@type': 'Country', name: 'USA' } } : {}),
      ...(pay ? { baseSalary: pay } : {}), directApply: false,
      url: `${base()}/bio/${p.slug}/jobs/${j.id}` };
    const ld = JSON.stringify(data).replace(/</g, '\\u003c');
    const meta = [where, j.pay, j.schedule].filter(Boolean).map(esc).join(' · ');
    return { status: 200, html: `${head(`${j.title}${where ? ` – ${where}` : ''} | ${company}`, `<meta name="description" content="${esc(description.slice(0, 160))}"><link rel="canonical" href="${esc(data.url as string)}">${share({ title: `${j.title}${where ? ` – ${where}` : ''}`, description: description.slice(0, 200), url: data.url as string, site: company, image: j.image })}<script type="application/ld+json">${ld}</script>`)}
<p class="s">${esc(company)} is hiring</p><h1>${esc(j.title)}</h1>${meta ? `<p class="s">${meta}</p>` : ''}${j.closesOn ? `<p class="s">Open until ${esc(new Date(j.closesOn + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }))}</p>` : ''}
${j.details ? `<div class="d">${esc(j.details)}</div>` : ''}${j.apply ? `<a class="b" href="/bio/${esc(p.slug)}/go/${esc(j.id)}?s=${esc(src)}" rel="nofollow">Apply</a>` : ''}${shareJob(j.title, company, data.url as string)}<p>${back}</p>${foot}` };
  }

  /** "Know someone?" share links for a job page. The shared address carries utm_source=shared, so those visits count
   *  as shared by visitors. Plain links (the page runs no script). */
  function shareJob(title: string, company: string, url: string): string {
    const u = `${url}?utm_source=shared`, e = encodeURIComponent, text = `${title} at ${company}`;
    const a = (href: string, label: string) => `<a href="${esc(href)}" target="_blank" rel="noopener nofollow">${label}</a>`;
    return `<div class="sh"><p>Know someone who’d be good at this? Share the job:</p>${a(`https://www.facebook.com/sharer/sharer.php?u=${e(u)}`, 'Facebook')}${a(`https://www.linkedin.com/sharing/share-offsite/?url=${e(u)}`, 'LinkedIn')}${a(`https://wa.me/?text=${e(`${text}: ${u}`)}`, 'WhatsApp')}${a(`sms:?&body=${e(`${text}: ${u}`)}`, 'Text')}${a(`mailto:?subject=${e(text)}&body=${e(`This job could be a good fit for you: ${u}`)}`, 'Email')}</div>`;
  }

  /** Counts a click and gives the address to send the visitor to, or null. */
  function go(slug: string, target: string, source = ''): string | null {
    const p = live(slug);
    if (!p) return null;
    let url = '', label = '';
    const li = target.match(/^l([0-9]{1,2})$/);
    if (li) { const l = p.links[Number(li[1])]; if (!l) return null; url = l.url; label = l.label; }
    else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(target)) {
      const x = posts(p).find(y => y.id === target), j = x ? null : jobs(p).find(y => y.id === target);
      if (x?.link) { url = x.link; label = x.message.replace(/\s+/g, ' ').slice(0, 80) || 'Image post'; }
      else if (j?.apply) {
        url = j.apply; label = `Apply: ${j.title}`.slice(0, 200);
        // From the job page: the Apply click also counts for the source the visitor came from.
        if (/^[a-z0-9_-]{1,30}$/.test(source)) q(`INSERT INTO job_page_views (job_id, client_id, source, applies) VALUES (:'j'::uuid, :'c'::uuid, :'s', 1)
          ON CONFLICT (job_id, day, source) DO UPDATE SET applies = job_page_views.applies + 1; SELECT 'null'::json;`, { j: j.id, c: p.clientId, s: source });
      }
      else return null;
    } else return null;
    q(`INSERT INTO bio_clicks (page_id, client_id, target, label, n) VALUES (:'p'::uuid, :'c'::uuid, :'t', :'l', 1)
      ON CONFLICT (page_id, day, target) DO UPDATE SET n = bio_clicks.n + 1, label = EXCLUDED.label; SELECT 'null'::json;`, { p: p.id, c: p.clientId, t: target, l: label });
    return url;
  }

  /** sitemap.xml for a published page: the page and each open job's page (when jobs are shown). */
  function sitemap(slug: string): string | null {
    const p = live(slug);
    if (!p) return null;
    const rows = p.showJobs ? q<{ id: string; at: string }[]>(`SELECT coalesce(json_agg(json_build_object('id', id, 'at', updated_at) ORDER BY created_at DESC), '[]') FROM job_openings WHERE client_id = :'c'::uuid AND status = 'open';`, { c: p.clientId }) : [];
    const u = (loc: string, at?: string) => `<url><loc>${esc(loc)}</loc>${at ? `<lastmod>${esc(at.slice(0, 10))}</lastmod>` : ''}</url>`;
    return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${u(`${base()}/bio/${p.slug}`)}${rows.map(r => u(`${base()}/bio/${p.slug}/jobs/${r.id}`, r.at)).join('')}</urlset>\n`;
  }
  /** The client's open jobs as an XML job feed in Indeed's format (also read by ZipRecruiter, Talent.com, Jooble and
   *  others), so job boards pick up new jobs and drop filled ones on their own. Each job links its job page with
   *  utm_source=jobfeed. Null when the page isn't published or doesn't show jobs. */
  function jobFeed(slug: string): string | null {
    const p = live(slug);
    if (!p || !p.showJobs) return null;
    const rows = q<{ id: string; title: string; location: string; pay: string; schedule: string; details: string; posted: string; closesOn: string | null }[]>(`
      SELECT coalesce(json_agg(json_build_object('id', id, 'title', title, 'location', location, 'pay', pay, 'schedule', schedule, 'details', details,
        'posted', created_at, 'closesOn', closes_on) ORDER BY created_at DESC), '[]') FROM job_openings WHERE client_id = :'c'::uuid AND status = 'open';`, { c: p.clientId });
    const cd = (v: string) => `<![CDATA[${v.replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;
    const t = (k: string, v: string) => `<${k}>${cd(v)}</${k}>`;
    const kinds: Record<string, string> = { FULL_TIME: 'fulltime', PART_TIME: 'parttime', TEMPORARY: 'temporary', CONTRACTOR: 'contract', PER_DIEM: 'perdiem', INTERN: 'internship' };
    const jobsXml = rows.map(j => {
      const a = placeAddress(j.location), remote = /remote/i.test(j.location);
      const description = j.details || `${j.title}${j.location ? ` in ${j.location}` : ''}${j.pay ? `. Pay: ${j.pay}` : ''}${j.schedule ? `. Schedule: ${j.schedule}` : ''}.`;
      return `<job>${t('title', j.title)}${t('date', new Date(j.posted).toUTCString())}${t('referencenumber', j.id)}${t('requisitionid', j.id)}` +
        `${t('url', `${base()}/bio/${p.slug}/jobs/${j.id}?utm_source=jobfeed`)}${t('company', p.client)}` +
        `${t('city', a?.addressLocality ?? '')}${t('state', a?.addressRegion ?? '')}${t('country', 'US')}${t('postalcode', a?.postalCode ?? '')}` +
        `${remote ? t('remotetype', 'Fully remote') : ''}${t('description', description)}${t('salary', j.pay)}` +
        `${t('jobtype', employmentTypes(j.schedule).map(x => kinds[x]).join(', '))}${j.closesOn ? t('expirationdate', j.closesOn) : ''}</job>`;
    }).join('\n');
    return `<?xml version="1.0" encoding="utf-8"?>\n<source>${t('publisher', p.agency)}${t('publisherurl', `${base()}/bio/${p.slug}`)}${t('lastBuildDate', new Date().toUTCString())}\n${jobsXml}${jobsXml ? '\n' : ''}</source>\n`;
  }
  return { get, save, page, go, jobPage, sitemap, jobFeed, base: o.publicUrl };
}
export type Bio = ReturnType<typeof createBio>;
