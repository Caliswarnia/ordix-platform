// Google Business Profile management (038, Ahrefs parity): reviews with replies, and posts, for the Business Profile
// location chosen in Connected accounts (kind gbp_location, from the client's Google connection). See db/038_gbp.sql.
//   - SEO view: reviews (newest first, 50), the rating, which reviews have no reply, and the latest 20 posts;
//   - publishing (replies, posts, deleting either) is public, so it follows the agency's live_actions setting:
//     'immediate' lets SEO edit do it, 'approve_first' needs SEO approve. Posts: 10 a day per client;
//   - what Google sends is cached 5 minutes per location; anything Ordix publishes clears it.
// Google answers 403 until the Ordix Google project is approved for the Business Profile APIs, or when the
// connected login doesn't manage the location; both are said plainly.
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { GoogleError, type Google } from './google.ts';
import type { Connections } from './connections.ts';
import { BRAND } from './brand.ts';

type Member = SignedIn & { workspace: Workspace };
const STARS: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
export const CTA = ['LEARN_MORE', 'BOOK', 'ORDER', 'SHOP', 'SIGN_UP', 'CALL'];
const POSTS_PER_DAY = 10;
const clean = (v: unknown, max: number) => typeof v === 'string' ? v.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f]/g, '').trim().slice(0, max + 1) : '';

/** Google's error, in words a person can act on. */
export function gbpError(e: unknown): AuthError {
  if (e instanceof AuthError) return e;
  if (e instanceof GoogleError) {
    if (e.status === 401) return new AuthError(502, 'Google sign-in expired. Reconnect Google in Connected accounts.');
    if (e.status === 403) return new AuthError(502, 'Google refused. The connected Google login must be an owner or manager of this Business Profile, and Google must have approved ' + BRAND + ' for the Business Profile APIs.');
    if (e.status === 429) return new AuthError(429, e.message);
    return new AuthError(502, e.message);
  }
  throw e;
}

export function createGbp(o: { db: DbConfig; google: Google; connections: Pick<Connections, 'selected' | 'accessToken'> }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const cache = new Map<string, { until: number; data: any }>();
  const rights = (m: Member, clientId: string) => as<{ view: boolean; edit: boolean; publish: boolean }>(m, `SELECT json_build_object(
      'view', can_reach_client(:'c'::uuid) AND current_can('seo', 'view'),
      'edit', can_reach_client(:'c'::uuid) AND current_can('seo', 'edit'),
      'publish', can_reach_client(:'c'::uuid) AND (current_can('seo', 'approve') OR (current_can('seo', 'edit') AND (SELECT live_actions FROM agencies WHERE id = current_agency_id()) = 'immediate')));`, { c: clientId });
  const location = (clientId: string) => o.connections.selected(clientId, ['gbp_location'])[0] ?? null;
  const needPublish = (m: Member, clientId: string) => {
    const r = rights(m, clientId);
    if (!r.view) throw new AuthError(403, 'Your role doesn’t include this area for this client');
    if (!r.publish) throw new AuthError(403, r.edit ? 'Replies and posts are public. Your agency asks for someone with SEO approve access to publish them.' : 'Your role doesn’t allow this');
    const loc = location(clientId);
    if (!loc) throw new AuthError(409, 'Choose this client’s Business Profile location in Connected accounts first');
    return loc;
  };
  async function fetchAll(loc: { ext: string; conn: string }) {
    const hit = cache.get(loc.ext);
    if (hit && hit.until > Date.now()) return hit.data as { reviews: any; posts: any[] };
    const token = await o.connections.accessToken(loc.conn);
    const [reviews, posts] = await Promise.all([o.google.gbpReviews(token, loc.ext), o.google.gbpPosts(token, loc.ext)]);
    const data = { reviews, posts };
    cache.set(loc.ext, { until: Date.now() + 5 * 60_000, data });
    return data;
  }
  const reviewOf = (r: any) => ({ id: String(r.reviewId ?? String(r.name ?? '').split('/').pop()), reviewer: r.reviewer?.isAnonymous ? 'A Google user' : String(r.reviewer?.displayName ?? 'A Google user'),
    rating: STARS[r.starRating] ?? null, comment: String(r.comment ?? ''), at: r.updateTime ?? r.createTime ?? null,
    reply: r.reviewReply?.comment ? { comment: String(r.reviewReply.comment), at: r.reviewReply.updateTime ?? null } : null });

  async function overview(m: Member, clientId: string) {
    const r = rights(m, clientId);
    if (!r.view) throw new AuthError(403, 'Your role doesn’t include this area for this client');
    const loc = location(clientId);
    const base = { edit: r.edit, publish: r.publish, ctas: CTA };
    if (!loc) return { ...base, connected: false, google: q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM connections WHERE client_id = :'c'::uuid AND provider = 'google' AND status <> 'disconnected'));`, { c: clientId }) };
    const info = { ...base, connected: true, location: loc.label, status: loc.status };
    let d;
    try { d = await fetchAll(loc); } catch (e) { return { ...info, error: gbpError(e).message }; }
    const reviews = (d.reviews.reviews ?? []).map(reviewOf);
    const ours = q<{ name: string; by: string }[]>(`SELECT coalesce(json_agg(json_build_object('name', google_name, 'by', posted_by)), '[]') FROM gbp_posts WHERE client_id = :'c'::uuid;`, { c: clientId });
    const by = new Map(ours.map(x => [x.name, x.by]));
    const replies = q<unknown[]>(`SELECT coalesce(json_agg(json_build_object('reviewId', review_id, 'reviewer', reviewer, 'rating', rating, 'action', action, 'by', by_email, 'at', at) ORDER BY at DESC), '[]')
      FROM (SELECT * FROM gbp_replies WHERE client_id = :'c'::uuid ORDER BY at DESC LIMIT 20) x;`, { c: clientId });
    return { ...info, rating: d.reviews.averageRating ?? null, total: d.reviews.totalReviewCount ?? reviews.length, reviews,
      unanswered: reviews.filter((x: { reply: unknown }) => !x.reply).length,
      posts: d.posts.map(p => ({ name: String(p.name), summary: String(p.summary ?? ''), state: p.state ?? null, at: p.createTime ?? null, url: p.searchUrl ?? null,
        cta: p.callToAction?.actionType ?? null, by: by.get(String(p.name)) ?? null })),
      replies };
  }

  async function reply(m: Member, clientId: string, reviewId: string, text: unknown) {
    const loc = needPublish(m, clientId);
    const comment = clean(text, 4096);
    if (!comment) throw new AuthError(400, 'Write the reply first');
    if (comment.length > 4096) throw new AuthError(400, 'Replies can be up to 4,096 characters');
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(reviewId)) throw new AuthError(404, 'Review not found');
    try {
      const rv = (await fetchAll(loc)).reviews.reviews?.map(reviewOf).find((x: { id: string }) => x.id === reviewId);
      if (!rv) throw new AuthError(404, 'That review isn’t on this location (it may have been removed)');
      await o.google.gbpReply(await o.connections.accessToken(loc.conn), loc.ext, reviewId, comment);
      log(m, clientId, loc.ext, rv, 'reply', comment);
    } catch (e) { throw gbpError(e); }
    cache.delete(loc.ext);
    return { ok: true };
  }
  async function deleteReply(m: Member, clientId: string, reviewId: string) {
    const loc = needPublish(m, clientId);
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(reviewId)) throw new AuthError(404, 'Review not found');
    try {
      const rv = (await fetchAll(loc)).reviews.reviews?.map(reviewOf).find((x: { id: string }) => x.id === reviewId);
      if (!rv?.reply) throw new AuthError(404, 'That review has no reply');
      await o.google.gbpDeleteReply(await o.connections.accessToken(loc.conn), loc.ext, reviewId);
      log(m, clientId, loc.ext, rv, 'delete', null);
    } catch (e) { throw gbpError(e); }
    cache.delete(loc.ext);
    return { ok: true };
  }
  function log(m: Member, clientId: string, location: string, rv: { id: string; rating: number | null; reviewer: string }, action: string, text: string | null) {
    q(`INSERT INTO gbp_replies (agency_id, client_id, location, review_id, rating, reviewer, action, reply, by_email)
       SELECT agency_id, id, :'l', :'r', nullif(:'s', '')::int, :'who', :'a', nullif(:'t', ''), :'by' FROM clients WHERE id = :'c'::uuid; SELECT 'null'::json;`,
      { c: clientId, l: location, r: rv.id, s: rv.rating == null ? '' : String(rv.rating), who: rv.reviewer.slice(0, 200), a: action, t: text ?? '', by: m.email });
  }

  async function post(m: Member, clientId: string, b: { summary?: unknown; ctaType?: unknown; ctaUrl?: unknown }) {
    const loc = needPublish(m, clientId);
    const summary = clean(b.summary, 1500);
    if (!summary) throw new AuthError(400, 'Write the post first');
    if (summary.length > 1500) throw new AuthError(400, 'Posts can be up to 1,500 characters');
    const ctaType = typeof b.ctaType === 'string' && b.ctaType ? b.ctaType : '';
    if (ctaType && !CTA.includes(ctaType)) throw new AuthError(400, 'Choose a button from the list');
    const ctaUrl = ctaType && ctaType !== 'CALL' ? clean(b.ctaUrl, 500) : '';
    if (ctaType && ctaType !== 'CALL') { let ok = false; try { ok = new URL(ctaUrl).protocol === 'https:'; } catch { /* not an address */ } if (!ok) throw new AuthError(400, 'The button needs a web address starting with https://'); }
    const today = q<number>(`SELECT to_json(count(*)) FROM gbp_posts WHERE client_id = :'c'::uuid AND posted_at > now() - interval '1 day';`, { c: clientId });
    if (today >= POSTS_PER_DAY) throw new AuthError(429, `That’s ${POSTS_PER_DAY} posts for this client today`);
    let made: { name: string; searchUrl?: string };
    try {
      made = await o.google.gbpCreatePost(await o.connections.accessToken(loc.conn), loc.ext, { summary, ...(ctaType ? { callToAction: { actionType: ctaType, ...(ctaUrl ? { url: ctaUrl } : {}) } } : {}) });
    } catch (e) { throw gbpError(e); }
    const id = q<string>(`BEGIN; SELECT set_config('app.actor', :'by', true) \\g /dev/null
      INSERT INTO gbp_posts (agency_id, client_id, location, google_name, summary, cta_type, cta_url, search_url, posted_by)
        SELECT agency_id, id, :'l', :'n', :'s', nullif(:'ct', ''), nullif(:'cu', ''), nullif(:'su', ''), :'by' FROM clients WHERE id = :'c'::uuid RETURNING to_json(id); COMMIT;`,
      { by: m.email, c: clientId, l: loc.ext, n: String(made.name ?? ''), s: summary, ct: ctaType, cu: ctaUrl, su: made.searchUrl ?? '' });
    cache.delete(loc.ext);
    return { id, name: made.name, url: made.searchUrl ?? null };
  }
  async function deletePost(m: Member, clientId: string, name: string) {
    const loc = needPublish(m, clientId);
    if (!name.startsWith(`${loc.ext}/localPosts/`) || !/^[A-Za-z0-9/_-]+$/.test(name)) throw new AuthError(404, 'That post isn’t on this location');
    try { await o.google.gbpDeletePost(await o.connections.accessToken(loc.conn), name); } catch (e) { throw gbpError(e); }
    q(`BEGIN; SELECT set_config('app.actor', :'by', true) \\g /dev/null
       UPDATE gbp_posts SET deleted_by = :'by', deleted_at = now() WHERE client_id = :'c'::uuid AND google_name = :'n' AND deleted_at IS NULL; SELECT 'null'::json; COMMIT;`, { by: m.email, c: clientId, n: name });
    cache.delete(loc.ext);
    return { ok: true };
  }

  return { overview, reply, deleteReply, post, deletePost };
}
export type Gbp = ReturnType<typeof createGbp>;
