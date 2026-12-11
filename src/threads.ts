// Threads (069): a client's Threads profile, connected with Threads' own OAuth (the Threads app id and secret of a Meta
// app with the Threads use case), then text, image and video posts and their numbers.
//   sign-in: https://threads.com/oauth/authorize (client_id is the Threads App ID, not the Meta app id)
//            → POST https://graph.threads.com/oauth/access_token (1-hour token)
//            → GET /access_token?grant_type=th_exchange_token (60 days) → GET /refresh_access_token (another 60 days,
//            once the token is a day old and not expired)
//   post: POST /{user}/threads (media_type TEXT | IMAGE | VIDEO, text, image_url / video_url fetched by Threads from a
//         public address, link_attachment for text posts) → container id; wait until its status is FINISHED;
//         POST /{user}/threads_publish?creation_id → the post id. A reply (first comment) is a post with reply_to_id.
//   numbers: GET /{post}/insights?metric=views,likes,replies,reposts,quotes,shares
// Posts are up to 500 characters (an emoji counts as its UTF-8 bytes) with at most 5 links; videos up to 5 minutes and
// 1 GB; a profile can publish 250 posts a day. Threads has no scheduling of its own: scheduled posts wait in Ordix.
import { BRAND } from './brand.ts';

export class ThreadsError extends Error {
  status: number; reconnect: boolean;
  constructor(status: number, message: string, reconnect = false) { super(message); this.status = status; this.reconnect = reconnect; }
}
export const THREADS_SCOPES = ['threads_basic', 'threads_content_publish', 'threads_manage_insights'];
export const THREADS_LIMIT = 500;
export const THREADS_MAX_LINKS = 5;
export const THREADS_MAX_SECONDS = 300;
/** Threads' length: one per character, except emoji, which count as their UTF-8 bytes. */
export function threadsLength(text: string): number {
  let n = 0;
  for (const ch of text) n += /\p{Extended_Pictographic}/u.test(ch) ? Buffer.byteLength(ch) : 1;
  return n;
}
/** Distinct links in the text, plus an attached link that isn't one of them. */
export function threadsLinks(text: string, link = ''): number {
  const set = new Set((text.match(/https?:\/\/[^\s]+/g) ?? []).map(u => u.replace(/[.,;:!?)]+$/, '')));
  if (link) set.add(link);
  return set.size;
}
const G = 'https://graph.threads.com';
const V = `${G}/v1.0`;

export function threadsAuthUrl(app: { clientId: string; redirectUri: string }, state: string): string {
  const q = new URLSearchParams({ client_id: app.clientId, redirect_uri: app.redirectUri, scope: THREADS_SCOPES.join(','), response_type: 'code', state });
  return `https://threads.com/oauth/authorize?${q}`;
}

export function createThreads(fetchFn: typeof fetch = fetch, o: { wait?: (ms: number) => Promise<void>; tries?: number } = {}) {
  const wait = o.wait ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  async function send(url: string, init: RequestInit = {}): Promise<any> {
    let r: Response;
    try { r = await fetchFn(url, { ...init, redirect: 'error' }); }
    catch { throw new ThreadsError(502, BRAND + ' couldn’t reach Threads. Try again.'); }
    const d: any = await r.json().catch(() => ({}));
    if (r.ok && !d?.error) return d;
    // Graph-style {error:{message,code}} or the token endpoints' flat {error_type, code, error_message}.
    const e = d?.error && typeof d.error === 'object' ? d.error : d ?? {}, msg = String(e.error_user_msg ?? e.message ?? e.error_message ?? '').slice(0, 300);
    if (/LINK_LIMIT/i.test(msg)) throw new ThreadsError(400, `Threads posts can have up to ${THREADS_MAX_LINKS} links`);
    if (e.code === 190 || r.status === 401 || /session has expired|invalid oauth access token|error validating access token/i.test(msg)) throw new ThreadsError(401, 'Threads sign-in expired. Reconnect Threads.', true);
    if (e.code === 10 || /permission/i.test(msg)) throw new ThreadsError(403, 'Threads didn’t grant that permission. Reconnect Threads and allow it.');
    if (e.code === 4 || e.code === 17 || e.code === 32 || e.code === 613 || r.status === 429) throw new ThreadsError(429, 'Threads’ limit was reached (a profile can publish 250 posts a day). Try again later.');
    throw new ThreadsError(r.status >= 500 ? 502 : 400, `Threads couldn’t do that${msg ? `: ${msg}` : ` (${r.status})`}`);
  }
  const form = (data: Record<string, string>) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data).toString() });
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  return {
    /** The code from the redirect → a 60-day token and the profile. */
    async exchangeCode(app: { clientId: string; clientSecret: string; redirectUri: string }, code: string) {
      const short = await send(`${G}/oauth/access_token`, form({ client_id: app.clientId, client_secret: app.clientSecret, grant_type: 'authorization_code', redirect_uri: app.redirectUri, code }));
      const long = await send(`${G}/access_token?${new URLSearchParams({ grant_type: 'th_exchange_token', client_secret: app.clientSecret, access_token: String(short.access_token) })}`);
      const me = await send(`${V}/me?fields=id,username,name`, { headers: auth(long.access_token) });
      return { accessToken: String(long.access_token), expiresIn: Number(long.expires_in ?? 5184000), user: { id: String(me.id), username: String(me.username ?? ''), name: String(me.name ?? me.username ?? '') } };
    },
    /** Another 60 days for a token that is at least a day old and not expired. */
    async refresh(token: string) {
      const d = await send(`${G}/refresh_access_token?${new URLSearchParams({ grant_type: 'th_refresh_token', access_token: token })}`);
      return { accessToken: String(d.access_token), expiresIn: Number(d.expires_in ?? 5184000) };
    },
    /** Publishes one post (or a reply) and returns its id and address. */
    async post(token: string, userId: string, p: { text: string; image?: string; images?: string[]; alts?: string[]; video?: string; link?: string; replyTo?: string }): Promise<{ id: string; url?: string }> {
      const many = !p.video && p.images && p.images.length > 1;
      const body: Record<string, string> = { media_type: p.video ? 'VIDEO' : many ? 'CAROUSEL' : p.image ? 'IMAGE' : 'TEXT' };
      if (p.text) body.text = p.text;
      if (many) {                                       // a carousel: one item container per image, then the carousel
        const ids: string[] = [];
        for (const [i, url] of p.images!.entries()) { const it: Record<string, string> = { media_type: 'IMAGE', image_url: url, is_carousel_item: 'true', ...(p.alts?.[i] ? { alt_text: p.alts[i] } : {}) };
          ids.push(String((await send(`${V}/${encodeURIComponent(userId)}/threads`, { ...form(it), headers: { ...form(it).headers, ...auth(token) } })).id)); }
        body.children = ids.join(',');
      } else if (p.video) body.video_url = p.video; else if (p.image) { body.image_url = p.image; if (p.alts?.[0]) body.alt_text = p.alts[0]; }
      else if (p.link) body.link_attachment = p.link;
      if (p.replyTo) body.reply_to_id = p.replyTo;
      const c = await send(`${V}/${encodeURIComponent(userId)}/threads`, { ...form(body), headers: { ...form(body).headers, ...auth(token) } });
      const container = String(c.id);
      // Threads fetches the media itself; publish once the container says FINISHED.
      for (let i = 0, tries = o.tries ?? (p.video ? 31 : 13); ; i++) {
        const s = await send(`${V}/${encodeURIComponent(container)}?fields=status,error_message`, { headers: auth(token) });
        if (s.status === 'FINISHED') break;
        if (s.status === 'ERROR' || s.status === 'EXPIRED') throw new ThreadsError(400, `Threads couldn’t use the ${p.video ? 'video' : many ? 'images' : p.image ? 'image' : 'post'}${s.error_message ? ` (${String(s.error_message).slice(0, 200)})` : ''}`);
        if (s.status === 'PUBLISHED') break;
        if (i + 1 >= tries) throw new ThreadsError(504, 'Threads is still processing the media. Try posting again in a few minutes.');
        await wait(i === 0 ? 3000 : 10_000);
      }
      const pub = { creation_id: container };
      const d = await send(`${V}/${encodeURIComponent(userId)}/threads_publish`, { ...form(pub), headers: { ...form(pub).headers, ...auth(token) } });
      const id = String(d.id);
      const link = await send(`${V}/${encodeURIComponent(id)}?fields=permalink`, { headers: auth(token) }).catch(() => ({}));
      return { id, ...(link.permalink ? { url: String(link.permalink) } : {}) };
    },
    /** Views, likes, replies and reposts + quotes + shares, one post at a time. */
    async metrics(token: string, ids: string[]): Promise<Record<string, { views: number | null; likes: number | null; comments: number | null; shares: number | null }>> {
      const out: Record<string, { views: number | null; likes: number | null; comments: number | null; shares: number | null }> = {};
      for (const id of ids) {
        const d = await send(`${V}/${encodeURIComponent(id)}/insights?metric=views,likes,replies,reposts,quotes,shares`, { headers: auth(token) });
        const v: Record<string, number> = {};
        for (const m of d.data ?? []) { const x = m.total_value?.value ?? m.values?.[0]?.value; if (Number.isFinite(Number(x))) v[m.name] = Number(x); }
        const has = (k: string) => k in v;
        out[id] = { views: has('views') ? v.views : null, likes: has('likes') ? v.likes : null, comments: has('replies') ? v.replies : null,
                    shares: has('reposts') || has('quotes') || has('shares') ? (v.reposts ?? 0) + (v.quotes ?? 0) + (v.shares ?? 0) : null };
      }
      return out;
    },
  };
}
export type Threads = ReturnType<typeof createThreads>;
