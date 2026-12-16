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

  /** The public page's HTML, or null when there is no showing page at that address. */
  function page(slug: string): string | null {
    const p = live(slug);
    if (!p) return null;
    const title = p.title || p.client;
    const go = (t: string) => `/bio/${p.slug}/go/${t}`;
    const buttons = p.links.map((l, i) => `<a class="b" href="${esc(go('l' + i))}" rel="nofollow">${esc(l.label)}</a>`).join('');
    const openJobs = jobs(p).map(j => {
      const meta = [j.location, j.pay, j.schedule].filter(Boolean).map(esc).join(' · ');
      return `<li><b>${esc(j.title)}</b>${meta ? `<span>${meta}</span>` : ''}${j.apply ? `<a class="a" href="${esc(go(j.id))}" rel="nofollow">Apply</a>` : ''}</li>`;
    }).join('');
    const tiles = posts(p).map(x => {
      const img = `<img src="${esc(x.image)}" alt="${esc(x.alt || x.message)}" loading="lazy">`;
      return x.link ? `<a class="t" href="${esc(go(x.id))}" rel="nofollow">${img}</a>` : `<div class="t">${img}</div>`;
    }).join('');
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(p.intro || title)}"><meta property="og:title" content="${esc(title)}">
<style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f4f4f2;color:#1d1d1b}
main{max-width:520px;margin:0 auto;padding:40px 18px 24px;text-align:center}h1{font-size:24px;margin:0 0 8px}
p.i{margin:0 0 22px;color:#4a4a46;white-space:pre-line;line-height:1.45}
a.b{display:block;margin:0 0 12px;padding:15px 16px;border-radius:12px;background:#1d1d1b;color:#fff;text-decoration:none;font-weight:600}
a.b:hover,a.b:focus-visible{background:#3a3a36}a.b:focus-visible,a.t:focus-visible{outline:3px solid #2f6f5e;outline-offset:2px}
.g{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:22px}.t{display:block;aspect-ratio:1;overflow:hidden;border-radius:6px;background:#ddd}
.t img{width:100%;height:100%;object-fit:cover;display:block}
h2{font-size:17px;margin:26px 0 10px}ul.j{list-style:none;margin:0;padding:0;text-align:left}ul.j li{background:#fff;border-radius:12px;padding:13px 14px;margin:0 0 10px;display:grid;grid-template-columns:1fr auto;gap:2px 12px;align-items:center}
ul.j span{grid-column:1;font-size:14px;color:#4a4a46}a.a{grid-column:2;grid-row:1/span 2;padding:9px 14px;border-radius:10px;background:#2f6f5e;color:#fff;text-decoration:none;font-weight:600}
a.a:focus-visible{outline:3px solid #1d1d1b;outline-offset:2px}footer{margin-top:28px;font-size:12px;color:#77776f}
</style></head><body><main><h1>${esc(title)}</h1>${p.intro ? `<p class="i">${esc(p.intro)}</p>` : ''}${buttons}
${openJobs ? `<h2>Open jobs</h2><ul class="j">${openJobs}</ul>` : ''}${tiles ? `<div class="g">${tiles}</div>` : ''}<footer>Page by ${esc(p.agency)}</footer></main></body></html>`;
  }

  /** Counts a click and gives the address to send the visitor to, or null. */
  function go(slug: string, target: string): string | null {
    const p = live(slug);
    if (!p) return null;
    let url = '', label = '';
    const li = target.match(/^l([0-9]{1,2})$/);
    if (li) { const l = p.links[Number(li[1])]; if (!l) return null; url = l.url; label = l.label; }
    else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(target)) {
      const x = posts(p).find(y => y.id === target), j = x ? null : jobs(p).find(y => y.id === target);
      if (x?.link) { url = x.link; label = x.message.replace(/\s+/g, ' ').slice(0, 80) || 'Image post'; }
      else if (j?.apply) { url = j.apply; label = `Apply: ${j.title}`.slice(0, 200); }
      else return null;
    } else return null;
    q(`INSERT INTO bio_clicks (page_id, client_id, target, label, n) VALUES (:'p'::uuid, :'c'::uuid, :'t', :'l', 1)
      ON CONFLICT (page_id, day, target) DO UPDATE SET n = bio_clicks.n + 1, label = EXCLUDED.label; SELECT 'null'::json;`, { p: p.id, c: p.clientId, t: target, l: label });
    return url;
  }

  return { get, save, page, go };
}
export type Bio = ReturnType<typeof createBio>;
