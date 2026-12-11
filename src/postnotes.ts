// Team notes on posts (080): an internal thread on each post, for the team only (never sent to a network or shown on
// client approval links). Anyone with Social view for the client reads and adds notes. "@dana" mentions a teammate who
// can see the client's social (matched by the part of their email before @, or their first name); they are emailed,
// and so is the post's author when someone else adds a note. Only a note's author can remove it (text cleared).
//
//   GET  /api/posts/:id/notes                the thread and who can be mentioned     social: view
//   POST /api/posts/:id/notes {body}         add a note                              social: view
//   POST /api/post-notes/:id/remove          remove your own note                    social: view
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { Mailer } from './mail.ts';

type Member = SignedIn & { workspace: Workspace };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX = 2000;
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
interface Mate { email: string; name: string; handle: string; first: string }

export function createPostNotes(o: { db: DbConfig; publicUrl: string; mailer?: Mailer }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);

  /** The post (as this member sees it), or a 404/403. */
  function post(m: Member, postId: string) {
    if (!UUID.test(postId)) throw new AuthError(404, 'Post not found');
    const p = as<{ clientId: string; ok: boolean; author: string; message: string } | null>(m, `SELECT json_build_object('clientId', client_id, 'author', created_by, 'message', message,
        'ok', can_reach_client(client_id) AND current_can('social', 'view')) FROM social_posts WHERE id = :'p'::uuid;`, { p: postId });
    if (!p) throw new AuthError(404, 'Post not found');
    if (!p.ok) throw new AuthError(403, 'Your role doesn’t include social for this client');
    return p;
  }

  /** Teammates who can see this client's social (the people who can be mentioned). */
  function team(clientId: string): Mate[] {
    const rows = q<{ email: string; name: string }[]>(`SELECT coalesce(json_agg(DISTINCT jsonb_build_object('email', pe.email, 'name', pe.full_name)), '[]')
      FROM clients c JOIN memberships m ON m.agency_id = c.agency_id JOIN people pe ON pe.id = m.person_id
      WHERE c.id = :'c'::uuid AND m.active AND (m.client_id IS NULL OR m.client_id = c.id) AND has_access(m.id, 'social', 'view');`, { c: clientId });
    return rows.map(r => ({ ...r, handle: r.email.split('@')[0].toLowerCase(), first: r.name.trim().split(/\s+/)[0].toLowerCase() })).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Emails of the teammates a note mentions. A first name shared by two people mentions neither (use the email name). */
  function mentioned(body: string, mates: Mate[]): string[] {
    const out = new Set<string>();
    for (const [, w] of body.matchAll(/(?:^|[^\w@.])@([A-Za-z0-9._-]{2,64})/g)) {
      const t = w.toLowerCase().replace(/[._-]+$/, '');
      const byHandle = mates.filter(x => x.handle === t), byFirst = mates.filter(x => x.first === t);
      const hit = byHandle.length === 1 ? byHandle[0] : !byHandle.length && byFirst.length === 1 ? byFirst[0] : null;
      if (hit) out.add(hit.email);
    }
    return [...out];
  }

  function list(m: Member, postId: string) {
    const p = post(m, postId);
    const notes = as<{ id: string; author: string; authorName: string | null; body: string; mentions: string[]; createdAt: string; removed: boolean }[]>(m, `
      SELECT coalesce(json_agg(json_build_object('id', n.id, 'author', n.author, 'authorName', pe.full_name, 'body', n.body, 'mentions', n.mentions,
        'createdAt', n.created_at, 'removed', n.removed_at IS NOT NULL) ORDER BY n.created_at), '[]')
      FROM social_post_notes n LEFT JOIN people pe ON pe.email = n.author WHERE n.post_id = :'p'::uuid;`, { p: postId });
    return { notes: notes.map(n => ({ ...n, mine: n.author === m.email })), team: team(p.clientId).map(x => ({ handle: x.handle, name: x.name })) };
  }

  async function add(m: Member, postId: string, b: Record<string, unknown>) {
    const p = post(m, postId);
    const body = String(b.body ?? '').replace(/\r\n/g, '\n').trim();
    if (!body) throw new AuthError(400, 'Write a note first');
    if (body.length > MAX) throw new AuthError(400, `Keep a note to ${MAX.toLocaleString('en-US')} characters`);
    const mates = team(p.clientId);
    const mentions = mentioned(body, mates);
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO social_post_notes (post_id, agency_id, client_id, author, body, mentions)
        SELECT id, agency_id, client_id, :'actor', :'b', ARRAY(SELECT jsonb_array_elements_text(:'mn'::jsonb)) FROM social_posts WHERE id = :'p'::uuid; COMMIT;`,
      { actor: m.email, p: postId, b: body, mn: JSON.stringify(mentions) });
    await tell(m, p, body, mentions, mates).catch(e => console.error('post note email', (e as Error).message));
    return list(m, postId);
  }

  function remove(m: Member, noteId: string) {
    if (!UUID.test(noteId)) throw new AuthError(404, 'Note not found');
    const n = as<{ author: string; postId: string; removed: boolean } | null>(m, `SELECT json_build_object('author', author, 'postId', post_id, 'removed', removed_at IS NOT NULL)
      FROM social_post_notes WHERE id = :'n'::uuid;`, { n: noteId });
    if (!n) throw new AuthError(404, 'Note not found');
    if (n.author !== m.email) throw new AuthError(403, 'Only the person who wrote a note can remove it');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      UPDATE social_post_notes SET body = '', mentions = '{}', removed_at = now() WHERE id = :'n'::uuid AND removed_at IS NULL; COMMIT;`, { actor: m.email, n: noteId });
    return list(m, n.postId);
  }

  /** Emails mentioned teammates, and the post's author (once each, never the note's writer). */
  async function tell(m: Member, p: { clientId: string; author: string; message: string }, body: string, mentions: string[], mates: Mate[]) {
    if (!o.mailer?.enabled) return;
    const reach = new Set(mates.map(x => x.email));
    const to = new Map<string, 'mention' | 'author'>();
    for (const e of mentions) if (e !== m.email) to.set(e, 'mention');
    const author = p.author.toLowerCase();
    if (author !== m.email && reach.has(author) && !to.has(author)) to.set(author, 'author');
    if (!to.size) return;
    const d = q<{ client: string; agency: string }>(`SELECT json_build_object('client', c.name, 'agency', a.name) FROM clients c JOIN agencies a ON a.id = c.agency_id WHERE c.id = :'c'::uuid;`, { c: p.clientId });
    const who = mates.find(x => x.email === m.email)?.name ?? m.email;
    const short = (p.message || '(image or video only)').replace(/\s+/g, ' ').slice(0, 140) + (p.message.length > 140 ? '…' : '');
    const link = `${o.publicUrl.replace(/\/$/, '')}/?client=${p.clientId}&tab=social`;
    for (const [email, why] of to) {
      const subject = `${d.client}: ${who} ${why === 'mention' ? 'mentioned you on a post' : 'added a note to your post'}`;
      const text = `${who} wrote:\n\n${body}\n\nOn the post: “${short}”\n\nOpen Social: ${link}`;
      const html = `<div style="font-family:system-ui,sans-serif;max-width:600px"><h2 style="margin:0 0 8px">${esc(d.client)}</h2><p>${esc(who)} wrote:</p>` +
        `<p style="white-space:pre-wrap;border-left:3px solid #ddd;padding-left:12px">${esc(body)}</p><p style="color:#555">On the post: “${esc(short)}”</p><p><a href="${esc(link)}">Open Social</a></p></div>`;
      await o.mailer.send({ to: email, subject, text, html, fromName: d.agency, replyTo: m.email }).catch(e => console.error('post note email', (e as Error).message));
    }
  }

  return { list, add, remove, mentioned };
}
export type PostNotes = ReturnType<typeof createPostNotes>;
