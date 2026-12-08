// Social posting: drafts for a client's Facebook Page, linked Instagram account, X account, LinkedIn company page and
// Google Business Profile (the location chosen in Connected accounts; recorded in gbp_posts like the Local tab's posts), published now or
// on a schedule (Ordix publishes due posts itself), with the agency's live-actions setting deciding whether a post
// needs approval first. Images can be uploaded; they're served at /media/<random name> so Meta can fetch them
// (X and LinkedIn get the image uploaded to them directly). X posts are limited to 280 characters (a link counts as 23).
//
// Drafts are written as the member (row-level security: social edit). Scheduling, approval and publishing run
// after the access checks with the member (or the scheduler) as the recorded actor.
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { MetaError, type Meta } from './meta.ts';
import { XError, createX, xLength, type X } from './x.ts';
import { LinkedInError, createLinkedIn, type LinkedIn } from './linkedin.ts';
import { GoogleError, type Google } from './google.ts';
import { gbpError } from './gbp.ts';
import type { Connections } from './connections.ts';

type Member = SignedIn & { workspace: Workspace };
type Network = 'facebook' | 'instagram' | 'x' | 'linkedin' | 'google';
const NETWORKS: Network[] = ['facebook', 'instagram', 'x', 'linkedin', 'google'];
export const GBP_LIMIT = 1500;
const GBP_PER_DAY = 10;
export const X_LIMIT = 280;
export interface Post {
  id: string; client_id: string; page_id: string; networks: Network[]; message: string; link_url: string; image_url: string;
  scheduled_at: string | null; status: string; results: Partial<Record<Network, { id?: string; url?: string; error?: string }>>;
  created_by: string; created_at: string; published_at: string | null;
}
const dbMessage = (e: unknown, fallback: string) => {
  const m = String((e as { stderr?: string }).stderr ?? '').match(/ERROR:\s+(.*)/);
  if (!m) return fallback;
  const msg = m[1].trim();
  if (/instagram_needs_image/.test(msg)) return 'Instagram posts need an image';
  if (/something_to_post/.test(msg)) return 'Write something or add an image';
  if (/link_url_check|image_url_check/.test(msg)) return 'Links and images must start with https://';
  if (/networks_check/.test(msg)) return 'Choose where to post';
  if (/message_check/.test(msg)) return 'Posts can be up to 2,200 characters';
  if (/row-level security|permission denied/.test(msg)) return 'Your role doesn’t allow this';
  if (/violates (check|not-null|foreign key|unique)/.test(msg)) return fallback;
  return msg;
};
const MEDIA_TYPES: Record<string, { ext: string; magic: number[] }> = {
  'image/jpeg': { ext: 'jpg', magic: [0xff, 0xd8, 0xff] },
  'image/png': { ext: 'png', magic: [0x89, 0x50, 0x4e, 0x47] },
};
export const MEDIA_NAME = /^[0-9a-f]{32}\.(jpg|png)$/;

export function createSocial(o: { db: DbConfig; connections: Connections; meta: Meta; x?: X; linkedIn?: LinkedIn; google?: Google; mediaDir: string; publicUrl: string; now?: () => Date }) {
  const now = o.now ?? (() => new Date());
  const x = o.x ?? createX();
  const li = o.linkedIn ?? createLinkedIn();
  /** The client's chosen Business Profile location on an open Google connection. */
  const gbpLocation = (clientId: string) => o.connections.selected(clientId, ['gbp_location']).find(l => l.status === 'connected') ?? null;
  /** The client's chosen LinkedIn company page (the selected one, else the only one) on an open connection. */
  const linkedInPage = (clientId: string) => q<{ conn: string; org: string; label: string } | null>(`
    SELECT json_build_object('conn', c.id, 'org', p.external_id, 'label', p.label) FROM connection_properties p JOIN connections c ON c.id = p.connection_id
    WHERE p.client_id = :'c'::uuid AND p.kind = 'linkedin_page' AND c.status = 'connected'
      AND (p.selected OR (SELECT count(*) FROM connection_properties y WHERE y.connection_id = c.id AND y.kind = 'linkedin_page') = 1)
    ORDER BY p.selected DESC, c.connected_at DESC LIMIT 1;`, { c: clientId });
  /** The client's connected X account (the newest open connection). */
  const xAccount = (clientId: string) => q<{ conn: string; username: string } | null>(`
    SELECT json_build_object('conn', c.id, 'username', ltrim(p.label, '@')) FROM connection_properties p JOIN connections c ON c.id = p.connection_id
    WHERE p.client_id = :'c'::uuid AND p.kind = 'x_account' AND c.status = 'connected' ORDER BY c.connected_at DESC LIMIT 1;`, { c: clientId });
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const sys = (actor: string, id: string, set: string, vars: Record<string, string> = {}) =>
    q<Post>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      UPDATE social_posts SET ${set} WHERE id = :'id'::uuid RETURNING to_json(social_posts.*); COMMIT;`, { ...vars, actor, id });

  function context(m: Member, id: string) {
    const c = as<{ edit: boolean; approve: boolean; mode: string; post: Post | null }>(m, `
      SELECT json_build_object('edit', current_can('social', 'edit'), 'approve', current_can('social', 'approve'),
        'mode', (SELECT live_actions FROM agencies WHERE id = current_agency_id()),
        'post', (SELECT to_json(p) FROM social_posts p WHERE p.id = :'id'::uuid));`, { id });
    if (!c.post) throw new AuthError(404, 'Post not found');
    return c as { edit: boolean; approve: boolean; mode: string; post: Post };
  }

  function overview(m: Member, clientId: string) {
    const d = as<{ ok: boolean; edit: boolean; approve: boolean; mode: string; posts: Post[] }>(m, `
      SELECT json_build_object('ok', can_reach_client(:'c'::uuid) AND current_can('social', 'view'),
        'edit', current_can('social', 'edit'), 'approve', current_can('social', 'approve'),
        'mode', (SELECT live_actions FROM agencies WHERE id = current_agency_id()),
        'posts', (SELECT coalesce(json_agg(to_json(p) ORDER BY coalesce(p.scheduled_at, p.published_at, p.created_at) DESC), '[]')
                  FROM social_posts p WHERE p.client_id = :'c'::uuid));`, { c: clientId });
    if (!d.ok) throw new AuthError(403, 'Your role doesn’t include social for this client');
    const pages = q<{ id: string; label: string }[]>(`
      SELECT coalesce(json_agg(DISTINCT jsonb_build_object('id', p.external_id, 'label', p.label)), '[]')
      FROM connection_properties p JOIN connections c ON c.id = p.connection_id
      WHERE p.client_id = :'c'::uuid AND p.kind = 'meta_page' AND c.status <> 'disconnected';`, { c: clientId });
    const xa = xAccount(clientId);
    const lp = linkedInPage(clientId), gl = gbpLocation(clientId);
    return { ...d, pages, xAccount: xa ? `@${xa.username}` : null, xLimit: X_LIMIT, linkedInPage: lp ? lp.label : null, gbpLocation: gl ? gl.label : null, gbpLimit: GBP_LIMIT };
  }

  function saveDraft(m: Member, clientId: string, id: string | null, b: Record<string, unknown>): Post {
    const s = (k: string, max = 2200) => (typeof b[k] === 'string' ? (b[k] as string).trim().slice(0, max) : '');
    const nets = (Array.isArray(b.networks) ? b.networks : ['facebook']).map(String).filter(n => (NETWORKS as string[]).includes(n));
    if (!nets.length) throw new AuthError(400, 'Choose where to post');
    const at = s('scheduled_at', 40);
    if (at && Number.isNaN(Date.parse(at))) throw new AuthError(400, 'Choose a valid date and time');
    const v = { page: s('page_id', 40), nets: `{${[...new Set(nets)].join(',')}}`, msg: s('message'), link: s('link_url', 500), img: s('image_url', 500),
                at: at ? new Date(at).toISOString() : '' };
    const cols = `page_id = :'page', networks = :'nets'::text[], message = :'msg', link_url = :'link', image_url = :'img', scheduled_at = nullif(:'at', '')::timestamptz`;
    try {
      if (id) {
        const r = as<Post | null>(m, `UPDATE social_posts SET ${cols} WHERE id = :'id'::uuid AND client_id = :'c'::uuid RETURNING to_json(social_posts.*);`, { ...v, id, c: clientId });
        if (!r) throw new AuthError(403, 'Only drafts can be edited, by someone with Social edit access');
        return r;
      }
      return as<Post>(m, `
        INSERT INTO social_posts (client_id) VALUES (:'c'::uuid) RETURNING id \\gset
        UPDATE social_posts SET ${cols} WHERE id = :'id'::uuid RETURNING to_json(social_posts.*);`, { ...v, c: clientId });
    } catch (e) {
      if (e instanceof AuthError) throw e;
      throw new AuthError(400, dbMessage(e, 'Check the post'));
    }
  }

  const xText = (p: Post) => (p.link_url && !p.message.includes(p.link_url) ? `${p.message}\n\n${p.link_url}` : p.message).trim();
  function ready(p: Post) {
    const meta = p.networks.some(n => n === 'facebook' || n === 'instagram');
    if (meta && !p.page_id) throw new AuthError(400, 'Choose the Facebook Page to post as');
    if (!p.message && !p.image_url) throw new AuthError(400, 'Write something or add an image');
    if (p.networks.includes('instagram') && !p.image_url) throw new AuthError(400, 'Instagram posts need an image');
    if (p.networks.includes('x')) {
      if (!xAccount(p.client_id)) throw new AuthError(400, 'Connect the client’s X account first (Connected accounts)');
      const n = xLength(xText(p));
      if (n > X_LIMIT) throw new AuthError(400, `X posts can be up to ${X_LIMIT} characters (a link counts as 23); this one is ${n}`);
      if (p.image_url && !localMedia(p.image_url)) throw new AuthError(400, 'For X, upload the image in Ordix');
    }
    if (p.networks.includes('google')) {
      if (!gbpLocation(p.client_id)) throw new AuthError(400, 'Choose the client’s Business Profile location first (Connected accounts, Google)');
      if (!p.message) throw new AuthError(400, 'Google Business Profile posts need text');
      if (p.message.length > GBP_LIMIT) throw new AuthError(400, `Google Business Profile posts can be up to ${GBP_LIMIT.toLocaleString('en-US')} characters; this one is ${p.message.length}`);
    }
    if (p.networks.includes('linkedin')) {
      if (!linkedInPage(p.client_id)) throw new AuthError(400, 'Connect the client’s LinkedIn page first (Connected accounts)');
      if (p.image_url && !localMedia(p.image_url)) throw new AuthError(400, 'For LinkedIn, upload the image in Ordix');
    }
  }
  /** An image uploaded to Ordix (needed for X, which takes the image's bytes rather than an address). */
  function localMedia(url: string): Buffer | null {
    const prefix = `${o.publicUrl.replace(/\/$/, '')}/media/`;
    if (!url.startsWith(prefix)) return null;
    const f = media(url.slice(prefix.length));
    return f ? f.body : null;
  }
  const future = (p: Post) => !!p.scheduled_at && Date.parse(p.scheduled_at) > now().getTime() + 30_000;

  /** Publishes to each chosen network; one failing doesn't stop the other. */
  async function publish(actor: string, p: Post): Promise<Post> {
    sys(actor, p.id, `status = 'publishing'`);
    const results: Post['results'] = {};
    const known = (e: unknown) => e instanceof MetaError || e instanceof AuthError || e instanceof XError || e instanceof LinkedInError || e instanceof GoogleError;
    const metaNets = p.networks.filter(n => n === 'facebook' || n === 'instagram');
    if (metaNets.length) {
      const conn = q<string | null>(`
        SELECT to_json(c.id) FROM connection_properties pr JOIN connections c ON c.id = pr.connection_id
        WHERE pr.client_id = :'c'::uuid AND pr.kind = 'meta_page' AND pr.external_id = :'pg' AND c.status = 'connected'
        ORDER BY c.connected_at DESC LIMIT 1;`, { c: p.client_id, pg: p.page_id });
      try {
        if (!conn) throw new AuthError(409, 'The Meta account for this Page isn’t connected. Reconnect it in Connected accounts.');
        const token = await o.connections.accessToken(conn);
        for (const n of metaNets) {
          try {
            results[n] = n === 'facebook'
              ? await o.meta.publishToPage(token, p.page_id, { message: p.message, link: p.link_url || undefined, image: p.image_url || undefined })
              : await o.meta.publishToInstagram(token, p.page_id, { caption: [p.message, p.link_url].filter(Boolean).join('\n\n'), image: p.image_url });
          } catch (e) {
            if (!known(e)) throw e;
            results[n] = { error: (e as Error).message };
          }
        }
      } catch (e) {
        const msg = known(e) ? (e as Error).message : 'Publishing failed. Try again.';
        for (const n of metaNets) results[n] ??= { error: msg };
      }
    }
    if (p.networks.includes('x')) {
      try {
        const acct = xAccount(p.client_id);
        if (!acct) throw new AuthError(409, 'The client’s X account isn’t connected. Reconnect it in Connected accounts.');
        const token = await o.connections.accessToken(acct.conn);
        const img = p.image_url ? localMedia(p.image_url) : null;
        if (p.image_url && !img) throw new AuthError(400, 'For X, upload the image in Ordix');
        const mediaIds = img ? [await x.uploadImage(token, img)] : [];
        results.x = await x.post(token, acct.username, { text: xText(p), mediaIds });
      } catch (e) {
        results.x = { error: known(e) ? (e as Error).message : 'Publishing to X failed. Try again.' };
      }
    }
    if (p.networks.includes('linkedin')) {
      try {
        const page = linkedInPage(p.client_id);
        if (!page) throw new AuthError(409, 'The client’s LinkedIn page isn’t connected. Reconnect LinkedIn in Connected accounts.');
        const token = await o.connections.accessToken(page.conn);
        const img = p.image_url ? localMedia(p.image_url) : null;
        if (p.image_url && !img) throw new AuthError(400, 'For LinkedIn, upload the image in Ordix');
        const image = img ? await li.uploadImage(token, page.org, img) : undefined;
        results.linkedin = await li.post(token, page.org, { text: xText(p), image });
      } catch (e) {
        results.linkedin = { error: known(e) ? (e as Error).message : 'Publishing to LinkedIn failed. Try again.' };
      }
    }
    if (p.networks.includes('google')) {
      try {
        if (!o.google) throw new AuthError(503, 'Google Business Profile posting isn’t set up');
        const loc = gbpLocation(p.client_id);
        if (!loc) throw new AuthError(409, 'The client’s Google connection or Business Profile location isn’t ready. Reconnect Google in Connected accounts.');
        const today = q<number>(`SELECT to_json(count(*)) FROM gbp_posts WHERE client_id = :'c'::uuid AND posted_at > now() - interval '1 day';`, { c: p.client_id });
        if (today >= GBP_PER_DAY) throw new AuthError(429, `That’s ${GBP_PER_DAY} Business Profile posts for this client today`);
        const cta = /^https:\/\//.test(p.link_url) ? { callToAction: { actionType: 'LEARN_MORE', url: p.link_url } } : {};
        const media = p.image_url ? { media: [{ mediaFormat: 'PHOTO' as const, sourceUrl: p.image_url }] } : {};
        let made: { name: string; searchUrl?: string };
        try { made = await o.google.gbpCreatePost(await o.connections.accessToken(loc.conn), loc.ext, { summary: p.message, ...cta, ...media }); }
        catch (e) { throw gbpError(e); }
        q(`BEGIN; SELECT set_config('app.actor', :'by', true) \\g /dev/null
          INSERT INTO gbp_posts (agency_id, client_id, location, google_name, summary, cta_type, cta_url, search_url, posted_by)
            SELECT agency_id, id, :'l', :'n', :'s', nullif(:'ct', ''), nullif(:'cu', ''), nullif(:'su', ''), :'by' FROM clients WHERE id = :'c'::uuid; SELECT 'null'::json; COMMIT;`,
          { by: actor, c: p.client_id, l: loc.ext, n: String(made.name ?? ''), s: p.message, ct: 'callToAction' in cta ? 'LEARN_MORE' : '', cu: 'callToAction' in cta ? p.link_url : '', su: made.searchUrl ?? '' });
        results.google = { id: String(made.name ?? ''), ...(made.searchUrl ? { url: made.searchUrl } : {}) };
      } catch (e) {
        results.google = { error: known(e) ? (e as Error).message : 'Publishing to Google Business Profile failed. Try again.' };
      }
    }
    const ok = p.networks.filter(n => results[n]?.id).length;
    const status = ok === p.networks.length ? 'published' : ok ? 'partly_published' : 'failed';
    return sys(actor, p.id, `status = :'s', results = :'r'::jsonb, published_at = CASE WHEN :'s' = 'failed' THEN published_at ELSE now() END`,
      { s: status, r: JSON.stringify(results) });
  }

  /** Publish now or schedule; with approve-first, someone without approve access sends it for approval instead. */
  async function submit(m: Member, id: string): Promise<{ post: Post; waiting: boolean }> {
    const { edit, approve, mode, post } = context(m, id);
    if (!edit) throw new AuthError(403, 'Your role doesn’t allow posting');
    if (!['draft', 'failed', 'rejected'].includes(post.status)) throw new AuthError(409, `This post is ${post.status.replace('_', ' ')}`);
    ready(post);
    if (post.scheduled_at && !future(post) && Date.parse(post.scheduled_at) < now().getTime() - 60_000)
      throw new AuthError(400, 'That time has passed. Pick a new time, or clear it to post now.');
    if (mode === 'approve_first' && !approve) return { post: sys(m.email, id, `status = 'waiting_approval', results = '{}'`), waiting: true };
    if (future(post)) return { post: sys(m.email, id, `status = 'scheduled', results = '{}'`), waiting: false };
    return { post: await publish(m.email, post), waiting: false };
  }

  async function decide(m: Member, id: string, ok: boolean): Promise<Post> {
    const { approve, post } = context(m, id);
    if (!approve) throw new AuthError(403, 'Only someone with Social approve access can decide this');
    if (post.status !== 'waiting_approval') throw new AuthError(409, 'This post isn’t waiting for approval');
    if (!ok) return sys(m.email, id, `status = 'rejected'`);
    if (future(post)) return sys(m.email, id, `status = 'scheduled'`);
    return publish(m.email, post);
  }

  /** Takes a scheduled or waiting post back to a draft. */
  function unschedule(m: Member, id: string): Post {
    const { edit, post } = context(m, id);
    if (!edit) throw new AuthError(403, 'Your role doesn’t allow posting');
    if (post.status !== 'scheduled' && post.status !== 'waiting_approval') throw new AuthError(409, 'Only scheduled or waiting posts can go back to drafts');
    return sys(m.email, id, `status = 'draft'`);
  }

  /** Publishes scheduled posts that are due. Each is claimed first, so two runs never publish the same post. */
  async function runDue(): Promise<number> {
    const due = q<Post[]>(`BEGIN; SELECT set_config('app.actor', 'system:scheduler', true) \\g /dev/null
      WITH p AS (UPDATE social_posts SET status = 'publishing' WHERE id IN (
          SELECT id FROM social_posts WHERE status = 'scheduled' AND scheduled_at <= now() AND agency_may_act(agency_id) ORDER BY scheduled_at LIMIT 20 FOR UPDATE SKIP LOCKED)
        RETURNING *)
      SELECT coalesce(json_agg(to_json(p)), '[]') FROM p; COMMIT;`);
    for (const p of due ?? []) await publish('system:scheduler', p);
    return due?.length ?? 0;
  }

  /** Saves an uploaded JPEG or PNG (a data: URL from the browser) and returns its public address. */
  function upload(m: Member, clientId: string, dataUrl: string, originalName: string): { url: string } {
    const mt = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!mt) throw new AuthError(400, 'Upload a JPEG or PNG image');
    const t = MEDIA_TYPES[mt[1]], bytes = Buffer.from(mt[2], 'base64');
    if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw new AuthError(400, 'Images can be up to 8 MB');
    if (!t.magic.every((x, i) => bytes[i] === x)) throw new AuthError(400, 'That file isn’t a JPEG or PNG image');
    const name = `${randomBytes(16).toString('hex')}.${t.ext}`;
    mkdirSync(o.mediaDir, { recursive: true });
    const path = join(o.mediaDir, name);
    writeFileSync(path, bytes, { flag: 'wx' });
    try {
      as(m, `INSERT INTO media_files (client_id, file_name, content_type, bytes, original_name) VALUES (:'c'::uuid, :'n', :'t', :'b'::int, :'o'); SELECT 'null'::json;`,
        { c: clientId, n: name, t: mt[1], b: String(bytes.length), o: originalName.slice(0, 200) });
    } catch (e) {
      unlinkSync(path);
      throw new AuthError(403, dbMessage(e, 'Your role doesn’t allow uploading for this client'));
    }
    return { url: `${o.publicUrl.replace(/\/$/, '')}/media/${name}` };
  }

  /** The file behind /media/<name>, if Ordix has it on record. */
  function media(name: string): { body: Buffer; type: string } | null {
    if (!MEDIA_NAME.test(name)) return null;
    const type = q<string | null>(`SELECT to_json(content_type) FROM media_files WHERE file_name = :'n';`, { n: name });
    if (!type) return null;
    try { return { body: readFileSync(join(o.mediaDir, name)), type }; } catch { return null; }
  }

  return { overview, saveDraft, submit, decide, unschedule, runDue, upload, media };
}
export type Social = ReturnType<typeof createSocial>;
