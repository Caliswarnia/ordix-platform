// Client approval links (071): someone with Social approve access makes a private link for a client
// (/review/<token>; only the token's SHA-256 is stored). Whoever has it sees the posts waiting for approval and can
// approve each one or ask for changes with a comment, without signing in. A link lasts 14 days, can be removed at
// any time, and stops working as soon as its maker loses Social approve access to the client (or leaves, or the
// agency can't act). Every answer is kept in social_review_decisions and the post's audit trail names the reviewer.
//
//   GET    /api/clients/:id/review-links            the client's links                         social: view
//   POST   /api/clients/:id/review-links {label}    a new link (the address is shown once)     social: approve
//   POST   /api/review-links/:id/remove             stop a link working                        social: approve
//   GET    /review/:token (page) and /api/review/:token          the posts, no session
//   POST   /api/review/:token/posts/:post {decision, name, comment}   approve or ask for changes, no session
import { createHash, randomBytes } from 'node:crypto';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';

type Member = SignedIn & { workspace: Workspace };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const REVIEW_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const NETWORK_NAMES: Record<string, string> = { facebook: 'Facebook', instagram: 'Instagram', x: 'X', linkedin: 'LinkedIn', google: 'Google Business Profile',
  tiktok: 'TikTok', youtube: 'YouTube', threads: 'Threads', bluesky: 'Bluesky' };

interface Social { decideFromLink(actor: string, id: string, ok: boolean, note: string): Promise<{ status: string }>; videoUrl(id: string): string | null }

export function createReview(o: { db: DbConfig; social: Social; publicUrl: string; now?: () => Date }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const base = () => o.publicUrl.replace(/\/$/, '');

  function list(m: Member, clientId: string) {
    const ok = as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', 'view'));`, { c: clientId });
    if (!ok) throw new AuthError(403, 'Your role doesn’t include social for this client');
    return { links: as<unknown[]>(m, `SELECT coalesce(json_agg(json_build_object('id', l.id, 'label', l.label, 'createdBy', l.created_by, 'createdAt', l.created_at,
        'expiresAt', l.expires_at, 'revokedAt', l.revoked_at, 'lastUsedAt', l.last_used_at, 'active', l.revoked_at IS NULL AND l.expires_at > now(),
        'answers', (SELECT count(*) FROM social_review_decisions d WHERE d.link_id = l.id)) ORDER BY l.created_at DESC), '[]')
      FROM (SELECT id, label, created_by, created_at, expires_at, revoked_at, last_used_at FROM social_review_links WHERE client_id = :'c'::uuid ORDER BY created_at DESC LIMIT 20) l;`, { c: clientId }),
      canMake: as<boolean>(m, `SELECT to_json(current_can('social', 'approve'));`) };
  }

  function make(m: Member, clientId: string, labelIn: unknown) {
    const ok = as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', 'approve'));`, { c: clientId });
    if (!ok) throw new AuthError(403, 'Only someone with Social approve access can share posts for approval');
    const label = String(labelIn ?? '').trim().slice(0, 100);
    const token = randomBytes(32).toString('base64url');
    const r = q<{ id: string; expiresAt: string }>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO social_review_links (agency_id, client_id, token_sha256, label, membership_id, created_by)
        SELECT agency_id, id, :'h', :'label', :'mem'::uuid, :'actor' FROM clients WHERE id = :'c'::uuid
        RETURNING json_build_object('id', id, 'expiresAt', expires_at); COMMIT;`, { actor: m.email, c: clientId, h: sha(token), label, mem: m.workspace.membershipId });
    return { ...r, url: `${base()}/review/${token}` };
  }

  function remove(m: Member, linkId: string) {
    const l = as<{ clientId: string; may: boolean } | null>(m, `SELECT json_build_object('clientId', client_id, 'may', current_can('social', 'approve')) FROM social_review_links WHERE id = :'l'::uuid;`, { l: linkId });
    if (!l) throw new AuthError(404, 'Link not found');
    if (!l.may) throw new AuthError(403, 'Only someone with Social approve access can remove links');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      UPDATE social_review_links SET revoked_at = now(), revoked_by = :'actor' WHERE id = :'l'::uuid AND revoked_at IS NULL; COMMIT;`, { actor: m.email, l: linkId });
    return { ok: true };
  }

  /** The link behind a token, if it still works. */
  function link(token: string) {
    if (!REVIEW_TOKEN.test(token)) throw new AuthError(404, 'This link doesn’t work. Ask for a new one.');
    const l = q<{ id: string; clientId: string; agencyId: string; ok: boolean; expired: boolean } | null>(`
      SELECT json_build_object('id', l.id, 'clientId', l.client_id, 'agencyId', l.agency_id, 'expired', l.revoked_at IS NOT NULL OR l.expires_at <= now(),
        'ok', EXISTS (SELECT 1 FROM memberships m JOIN agencies a ON a.id = m.agency_id JOIN clients c ON c.id = l.client_id
                      WHERE m.id = l.membership_id AND m.active AND a.status = 'active' AND c.archived_at IS NULL
                        AND (m.client_id IS NULL OR m.client_id = l.client_id) AND has_access(m.id, 'social', 'approve'))
              AND agency_may_act(l.agency_id))
      FROM social_review_links l WHERE token_sha256 = :'h';`, { h: sha(token) });
    if (!l || l.expired) throw new AuthError(404, 'This link has expired or was removed. Ask for a new one.');
    if (!l.ok) throw new AuthError(403, 'This link no longer works. Ask for a new one.');
    return l;
  }

  function view(token: string) {
    const l = link(token);
    q(`UPDATE social_review_links SET last_used_at = now() WHERE id = :'l'::uuid AND (last_used_at IS NULL OR last_used_at < now() - interval '5 minutes'); SELECT 'null'::json;`, { l: l.id });
    const d = q<{ agency: string; client: string; posts: any[]; recent: any[] }>(`SELECT json_build_object(
      'agency', (SELECT name FROM agencies WHERE id = :'a'::uuid), 'client', (SELECT name FROM clients WHERE id = :'c'::uuid),
      'posts', (SELECT coalesce(json_agg(json_build_object('id', p.id, 'networks', p.networks, 'message', p.message, 'link', nullif(p.link_url, ''),
          'image', nullif(p.image_url, ''), 'videoId', p.video_id, 'firstComment', nullif(p.first_comment, ''), 'youtubeTitle', nullif(p.youtube_title, ''),
          'scheduledAt', p.scheduled_at, 'by', p.created_by) ORDER BY p.scheduled_at NULLS LAST, p.created_at), '[]')
        FROM social_posts p WHERE p.client_id = :'c'::uuid AND p.status = 'waiting_approval'),
      'recent', (SELECT coalesce(json_agg(x ORDER BY x.at DESC), '[]') FROM (SELECT d.decision, d.reviewer, d.comment, d.decided_at AS at, left(p.message, 120) AS message
        FROM social_review_decisions d JOIN social_posts p ON p.id = d.post_id WHERE d.link_id = :'l'::uuid ORDER BY d.decided_at DESC LIMIT 20) x));`,
      { a: l.agencyId, c: l.clientId, l: l.id });
    return { agency: d.agency, client: d.client, recent: d.recent,
      posts: d.posts.map(p => ({ ...p, video: p.videoId ? o.social.videoUrl(p.videoId) : null, videoId: undefined, networks: (p.networks as string[]).map(n => NETWORK_NAMES[n] ?? n) })) };
  }

  async function answer(token: string, postId: string, b: Record<string, unknown>) {
    const l = link(token);
    const decision = b.decision === 'approved' || b.decision === 'changes' ? b.decision : null;
    if (!decision) throw new AuthError(400, 'Choose approve or ask for changes');
    const name = String(b.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!name) throw new AuthError(400, 'Enter your name, so the team knows who answered');
    const comment = String(b.comment ?? '').trim().slice(0, 2000);
    if (decision === 'changes' && !comment) throw new AuthError(400, 'Say what should change');
    const owns = q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM social_posts WHERE id = :'p'::uuid AND client_id = :'c'::uuid));`, { p: postId, c: l.clientId });
    if (!/^[0-9a-f-]{36}$/i.test(postId) || !owns) throw new AuthError(404, 'Post not found');
    const actor = `review link: ${name}`;
    const post = await o.social.decideFromLink(actor, postId, decision === 'approved', comment ? `${name}: ${comment}` : '');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO social_review_decisions (link_id, post_id, agency_id, client_id, decision, reviewer, comment)
        VALUES (:'l'::uuid, :'p'::uuid, :'a'::uuid, :'c'::uuid, :'d', :'n', :'cm'); COMMIT;`,
      { actor, l: l.id, p: postId, a: l.agencyId, c: l.clientId, d: decision, n: name, cm: comment });
    return { status: post.status };
  }

  return { list, make, remove, view, answer };
}
export type Review = ReturnType<typeof createReview>;
