// Client approval links (071): someone with Social approve access makes a private link for a client
// (/review/<token>; only the token's SHA-256 is stored). Whoever has it sees the posts waiting for approval and can
// approve each one or ask for changes with a comment, without signing in. A link lasts 14 days, can be removed at
// any time, and stops working as soon as its maker loses Social approve access to the client (or leaves, or the
// agency can't act). Every answer is kept in social_review_decisions and the post's audit trail names the reviewer.
//
//   GET    /api/clients/:id/review-links            the client's links                         social: view
//   POST   /api/clients/:id/review-links {label, emails?, note?}   a new link (shown once; emailed to up to 5
//                                                    client addresses when given)            social: approve
//   POST   /api/review-links/:id/remove             stop a link working                        social: approve
//   GET    /review/:token (page) and /api/review/:token          the posts, no session
//   POST   /api/review/:token/posts/:post {decision, name, comment}   approve or ask for changes, no session
import { createHash, randomBytes } from 'node:crypto';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { Mailer } from './mail.ts';

type Member = SignedIn & { workspace: Workspace };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const REVIEW_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const NETWORK_NAMES: Record<string, string> = { facebook: 'Facebook', instagram: 'Instagram', x: 'X', linkedin: 'LinkedIn', google: 'Google Business Profile',
  tiktok: 'TikTok', youtube: 'YouTube', threads: 'Threads', bluesky: 'Bluesky' };

interface Social { decideFromLink(actor: string, id: string, ok: boolean, note: string): Promise<{ status: string }>; videoUrl(id: string): string | null }

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const escHtml = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export function createReview(o: { db: DbConfig; social: Social; publicUrl: string; mailer?: Mailer; now?: () => Date }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const base = () => o.publicUrl.replace(/\/$/, '');

  function list(m: Member, clientId: string) {
    const ok = as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', 'view'));`, { c: clientId });
    if (!ok) throw new AuthError(403, 'Your role doesn’t include social for this client');
    return { links: as<unknown[]>(m, `SELECT coalesce(json_agg(json_build_object('id', l.id, 'label', l.label, 'createdBy', l.created_by, 'createdAt', l.created_at,
        'expiresAt', l.expires_at, 'sentTo', l.sent_to, 'revokedAt', l.revoked_at, 'lastUsedAt', l.last_used_at, 'active', l.revoked_at IS NULL AND l.expires_at > now(),
        'answers', (SELECT count(*) FROM social_review_decisions d WHERE d.link_id = l.id)) ORDER BY l.created_at DESC), '[]')
      FROM (SELECT id, label, created_by, created_at, expires_at, revoked_at, last_used_at, sent_to FROM social_review_links WHERE client_id = :'c'::uuid ORDER BY created_at DESC LIMIT 20) l;`, { c: clientId }),
      canMake: as<boolean>(m, `SELECT to_json(current_can('social', 'approve'));`),
      // Answers given through links in the last 90 days: approved, changes asked, posts approved at the first answer, per reviewer.
      stats: as<unknown>(m, `WITH d AS (SELECT * FROM social_review_decisions WHERE client_id = :'c'::uuid AND decided_at > now() - interval '90 days'),
          f AS (SELECT DISTINCT ON (post_id) post_id, decision FROM social_review_decisions WHERE client_id = :'c'::uuid AND post_id IN (SELECT post_id FROM d) ORDER BY post_id, decided_at, id)
        SELECT json_build_object('answers', (SELECT count(*) FROM d), 'approved', (SELECT count(*) FROM d WHERE decision = 'approved'), 'changes', (SELECT count(*) FROM d WHERE decision = 'changes'),
          'posts', (SELECT count(*) FROM f), 'firstTime', (SELECT count(*) FROM f WHERE decision = 'approved'), 'last', (SELECT max(decided_at) FROM d),
          'byReviewer', (SELECT coalesce(json_agg(json_build_object('reviewer', x.reviewer, 'approved', x.a, 'changes', x.c) ORDER BY x.a + x.c DESC, x.reviewer), '[]') FROM (
            SELECT reviewer, count(*) FILTER (WHERE decision = 'approved') AS a, count(*) FILTER (WHERE decision = 'changes') AS c FROM d GROUP BY reviewer) x));`, { c: clientId }) };
  }

  async function make(m: Member, clientId: string, b: Record<string, unknown>) {
    const ok = as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', 'approve'));`, { c: clientId });
    if (!ok) throw new AuthError(403, 'Only someone with Social approve access can share posts for approval');
    const label = String(b.label ?? '').trim().slice(0, 100);
    const emails = [...new Set((Array.isArray(b.emails) ? b.emails : String(b.emails ?? '').split(/[\s,;]+/)).map(x => String(x).trim().toLowerCase()).filter(Boolean))];
    const bad = emails.find(e => !EMAIL.test(e) || e.length > 200);
    if (bad) throw new AuthError(400, `“${bad.slice(0, 60)}” isn’t an email address`);
    if (emails.length > 5) throw new AuthError(400, 'Email the link to up to 5 people');
    if (emails.length && !o.mailer?.enabled) throw new AuthError(503, 'Email isn’t set up on this server yet. Make the link without addresses and send it yourself.');
    const note = String(b.note ?? '').trim().slice(0, 1000);
    const token = randomBytes(32).toString('base64url');
    const r = q<{ id: string; expiresAt: string }>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO social_review_links (agency_id, client_id, token_sha256, label, membership_id, created_by, sent_to)
        SELECT agency_id, id, :'h', :'label', :'mem'::uuid, :'actor', ARRAY(SELECT jsonb_array_elements_text(:'to'::jsonb)) FROM clients WHERE id = :'c'::uuid
        RETURNING json_build_object('id', id, 'expiresAt', expires_at); COMMIT;`, { actor: m.email, c: clientId, h: sha(token), label, mem: m.workspace.membershipId, to: JSON.stringify(emails) });
    const url = `${base()}/review/${token}`;
    const failed: string[] = [];
    if (emails.length) {
      const d = q<{ agency: string; client: string; waiting: number; from: string }>(`SELECT json_build_object('agency', a.name, 'client', c.name, 'from', p.full_name,
          'waiting', (SELECT count(*) FROM social_posts s WHERE s.client_id = c.id AND s.status = 'waiting_approval'))
        FROM clients c JOIN agencies a ON a.id = c.agency_id JOIN people p ON p.email = :'me' WHERE c.id = :'c'::uuid;`, { c: clientId, me: m.email });
      const until = new Date(r.expiresAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
      const subject = `${d.client}: posts to approve`;
      const intro = `${d.from} at ${d.agency} shared ${d.waiting === 1 ? '1 post' : d.waiting ? `${d.waiting} posts` : 'posts'} for you to approve. Open the link to see each one, then approve it or ask for changes. No sign-in needed.`;
      const text = `${intro}\n\n${note ? `${note}\n\n` : ''}${url}\n\nThe link works until ${until}. Keep it to yourself: anyone with it can approve these posts.`;
      const html = `<div style="font-family:system-ui,sans-serif;max-width:600px"><h2 style="margin:0 0 8px">${escHtml(subject)}</h2><p>${escHtml(intro)}</p>` +
        (note ? `<p style="white-space:pre-wrap;border-left:3px solid #ddd;padding-left:12px;color:#333">${escHtml(note)}</p>` : '') +
        `<p><a href="${escHtml(url)}" style="display:inline-block;background:#2f6f5e;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">See the posts</a></p>` +
        `<p style="color:#666;font-size:13px">The link works until ${escHtml(until)}. Keep it to yourself: anyone with it can approve these posts.</p></div>`;
      for (const to of emails) {
        try { await o.mailer!.send({ to, subject, text, html, fromName: d.agency, replyTo: m.email }); }
        catch (e) { failed.push(to); console.error('review link email', (e as Error).message); }
      }
    }
    return { ...r, url, emailed: emails.filter(e => !failed.includes(e)), failed };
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
          'image', nullif(p.image_url, ''), 'moreImages', p.more_images, 'imageAlts', p.image_alts, 'videoId', p.video_id, 'firstComment', nullif(p.first_comment, ''), 'youtubeTitle', nullif(p.youtube_title, ''),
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
    await tell(l, postId, decision, name, comment, post.status).catch(e => console.error('review answer email', (e as Error).message));
    return { status: post.status };
  }

  /** Emails the link's maker and the post's author (each once, while they still reach the client) about an answer. */
  async function tell(l: { id: string; clientId: string }, postId: string, decision: string, name: string, comment: string, status: string) {
    if (!o.mailer?.enabled) return;
    const d = q<{ to: string[]; client: string; agency: string; message: string }>(`SELECT json_build_object('client', c.name, 'agency', a.name, 'message', p.message,
        'to', (SELECT coalesce(json_agg(DISTINCT pe.email), '[]') FROM memberships m JOIN people pe ON pe.id = m.person_id
               WHERE m.agency_id = c.agency_id AND m.active AND (m.client_id IS NULL OR m.client_id = c.id) AND has_access(m.id, 'social', 'view')
                 AND pe.email IN (lower(l.created_by), lower(p.created_by))))
      FROM social_review_links l JOIN clients c ON c.id = l.client_id JOIN agencies a ON a.id = c.agency_id JOIN social_posts p ON p.id = :'p'::uuid
      WHERE l.id = :'l'::uuid;`, { l: l.id, p: postId });
    if (!d?.to.length) return;
    const short = (d.message || '(image or video only)').replace(/\s+/g, ' ').slice(0, 140) + (d.message.length > 140 ? '…' : '');
    const what = decision === 'approved' ? (status === 'scheduled' ? 'approved a post; it’s scheduled' : status === 'failed' || status === 'partly_published' ? 'approved a post, but publishing didn’t fully work' : 'approved a post; it’s published')
      : 'asked for changes to a post; it’s back in drafts';
    const subject = `${d.client}: ${name} ${decision === 'approved' ? 'approved a post' : 'asked for changes'}`;
    const link = `${base()}/?client=${l.clientId}&tab=social`;
    const text = `${name} ${what}.\n\n“${short}”${comment ? `\n\nTheir comment: ${comment}` : ''}\n\nOpen Social: ${link}`;
    const html = `<div style="font-family:system-ui,sans-serif;max-width:600px"><h2 style="margin:0 0 8px">${escHtml(d.client)}</h2><p>${escHtml(name)} ${escHtml(what)}.</p>` +
      `<p style="color:#555">“${escHtml(short)}”</p>${comment ? `<p><b>Their comment:</b> ${escHtml(comment)}</p>` : ''}<p><a href="${escHtml(link)}">Open Social</a></p></div>`;
    for (const to of d.to) await o.mailer.send({ to, subject, text, html, fromName: d.agency }).catch(e => console.error('review answer email', (e as Error).message));
  }

  return { list, make, remove, view, answer };
}
export type Review = ReturnType<typeof createReview>;
