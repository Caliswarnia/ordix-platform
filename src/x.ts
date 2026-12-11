// X (Twitter) API v2: OAuth 2.0 with PKCE (confidential client), posting and image upload, as the connected
// account. Access tokens last about two hours; the refresh token (offline.access) rotates on every refresh, so the
// newest one must be stored each time. X bills posting per request (pay-per-use credits in the X Developer Console),
// so the app must have credits before posts go through.
//   authorize: https://x.com/i/oauth2/authorize   token/refresh: POST https://api.x.com/2/oauth2/token   revoke: POST https://api.x.com/2/oauth2/revoke
//   me: GET /2/users/me   image: POST /2/media/upload { media (base64), media_category: tweet_image }   post: POST /2/tweets { text, media: { media_ids } }
import { createHash, randomBytes } from 'node:crypto';
import { BRAND } from './brand.ts';

export class XError extends Error {
  status: number; reconnect: boolean;
  constructor(status: number, message: string, reconnect = false) { super(message); this.status = status; this.reconnect = reconnect; }
}
export interface XApp { clientId: string; clientSecret: string; redirectUri: string }
export const X_SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'media.write', 'offline.access'];
export const pkcePair = () => {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

export function xAuthUrl(app: XApp, state: string, challenge: string): string {
  const p = new URLSearchParams({ response_type: 'code', client_id: app.clientId, redirect_uri: app.redirectUri, scope: X_SCOPES.join(' '),
    state, code_challenge: challenge, code_challenge_method: 'S256' });
  return `https://x.com/i/oauth2/authorize?${p}`;
}

/** X counts a link as 23 characters and allows 280 for standard accounts. */
export function xLength(text: string): number {
  return [...text.replace(/https?:\/\/\S+/g, '#'.repeat(23))].length;
}

export function createX(fetchFn: typeof fetch = fetch) {
  const basic = (app: XApp) => `Basic ${Buffer.from(`${encodeURIComponent(app.clientId)}:${encodeURIComponent(app.clientSecret)}`).toString('base64')}`;
  async function call(method: string, url: string, init: { token?: string; app?: XApp; form?: Record<string, string>; json?: unknown; multipart?: FormData }) {
    const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'Ordix' };
    let body: string | FormData | undefined;
    if (init.token) headers.authorization = `Bearer ${init.token}`;
    if (init.app) headers.authorization = basic(init.app);
    if (init.form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(init.form).toString(); }
    if (init.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(init.json); }
    if (init.multipart) body = init.multipart;                  // fetch sets the multipart boundary itself
    let r: Response;
    try { r = await fetchFn(url, { method, headers, body, redirect: 'error' }); }
    catch { throw new XError(502, BRAND + ' couldn’t reach X. Try again.'); }
    const data: any = await r.json().catch(() => ({}));
    if (r.ok) return data;
    const detail = String(data?.detail ?? data?.error_description ?? data?.title ?? data?.errors?.[0]?.message ?? data?.error ?? '').slice(0, 200);
    // The token endpoint answers 400 invalid_request when a refresh token was revoked or already used.
    if (r.status === 401 || data?.error === 'invalid_grant' || (url.endsWith('/oauth2/token') && init.form?.grant_type === 'refresh_token' && r.status === 400))
      throw new XError(401, 'X sign-in expired or was revoked. Reconnect the X account.', true);
    if (r.status === 402 || /credit|CreditsDepleted|payment/i.test(detail)) throw new XError(402, 'X refused: the X developer app has no API credits left. Add credits in the X Developer Console.');
    if (r.status === 403) throw new XError(403, `X refused${detail ? `: ${detail}` : ''}.`);
    if (r.status === 429) throw new XError(429, 'X asked ' + BRAND + ' to slow down. Try again in a few minutes.');
    throw new XError(r.status >= 500 ? 502 : 400, `X couldn’t do that (${r.status}${detail ? `: ${detail}` : ''}).`);
  }
  const tokens = (d: any) => {
    if (!d?.access_token) throw new XError(502, 'X didn’t return a token');
    return { accessToken: String(d.access_token), refreshToken: d.refresh_token ? String(d.refresh_token) : null,
      expiresIn: Number(d.expires_in) || 7200, scopes: String(d.scope ?? '').split(/\s+/).filter(Boolean) };
  };

  return {
    async exchangeCode(app: XApp, code: string, verifier: string) {
      const t = tokens(await call('POST', 'https://api.x.com/2/oauth2/token', { app, form: { grant_type: 'authorization_code', code, redirect_uri: app.redirectUri, code_verifier: verifier } }));
      if (!t.refreshToken) throw new XError(400, 'X didn’t allow staying connected (offline access). Connect again and allow it.');
      const missing = ['tweet.write', 'media.write'].filter(s => t.scopes.length && !t.scopes.includes(s));
      if (missing.length) throw new XError(400, `X didn’t grant ${missing.join(' and ')}. Connect again and allow posting.`);
      const me = await call('GET', 'https://api.x.com/2/users/me?user.fields=username,name', { token: t.accessToken });
      if (!me?.data?.id || !me?.data?.username) throw new XError(502, 'X didn’t say which account this is');
      return { ...t, refreshToken: t.refreshToken, user: { id: String(me.data.id), username: String(me.data.username), name: String(me.data.name ?? me.data.username) } };
    },
    async refresh(app: XApp, refreshToken: string) {
      return tokens(await call('POST', 'https://api.x.com/2/oauth2/token', { app, form: { grant_type: 'refresh_token', refresh_token: refreshToken } }));
    },
    async revoke(app: XApp, token: string) {
      await call('POST', 'https://api.x.com/2/oauth2/revoke', { app, form: { token, token_type_hint: 'refresh_token' } });
    },
    async uploadImage(token: string, bytes: Buffer): Promise<string> {
      const d = await call('POST', 'https://api.x.com/2/media/upload', { token, json: { media: bytes.toString('base64'), media_category: 'tweet_image' } });
      const id = d?.data?.id ?? d?.media_id_string;
      if (!id) throw new XError(502, 'X didn’t accept the image');
      return String(id);
    },
    /** An image's description (alt text, up to 1,000 characters), set after its upload. */
    async altText(token: string, mediaId: string, text: string) {
      await call('POST', 'https://api.x.com/2/media/metadata', { token, json: { id: mediaId, metadata: { alt_text: { text: text.slice(0, 1000) } } } });
    },
    /** Uploads a video in 4 MB pieces (initialize, append, finalize), then waits (up to 5 minutes) for X to process it.
     *  `chunk(offset, length)` reads the file a piece at a time, so large videos never sit in memory whole. */
    async uploadVideo(token: string, v: { bytes: number; type: string; chunk: (offset: number, length: number) => Promise<Buffer> }, sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))): Promise<string> {
      const init = await call('POST', 'https://api.x.com/2/media/upload/initialize', { token, json: { media_type: v.type, total_bytes: v.bytes, media_category: 'tweet_video' } });
      const id = String(init?.data?.id ?? '');
      if (!/^\d+$/.test(id)) throw new XError(502, 'X didn’t accept the video');
      const size = 4 * 1024 * 1024;
      for (let i = 0, off = 0; off < v.bytes; i++, off += size) {
        const form = new FormData();
        form.append('segment_index', String(i));
        form.append('media', new Blob([new Uint8Array(await v.chunk(off, Math.min(size, v.bytes - off)))], { type: 'application/octet-stream' }), 'chunk');
        await call('POST', `https://api.x.com/2/media/upload/${id}/append`, { token, multipart: form });
      }
      let info = (await call('POST', `https://api.x.com/2/media/upload/${id}/finalize`, { token }))?.data?.processing_info;
      for (let t = 0; info && info.state !== 'succeeded'; t++) {
        if (info.state === 'failed') throw new XError(400, `X couldn’t process the video${info.error?.message ? `: ${String(info.error.message).slice(0, 200)}` : ''}. X takes MP4 up to 2 minutes 20 seconds.`);
        if (t >= 60) throw new XError(504, 'X is still processing the video. Try again in a few minutes.');
        await sleep(Math.min(Math.max(Number(info.check_after_secs) || 5, 1), 30) * 1000);
        info = (await call('GET', `https://api.x.com/2/media/upload?command=STATUS&media_id=${id}`, { token }))?.data?.processing_info;
      }
      return id;
    },
    /** Likes, replies, reposts (with quotes) and views of up to 100 posts. Each read uses the app's X credits. */
    async metrics(token: string, ids: string[]) {
      const d = await call('GET', `https://api.x.com/2/tweets?ids=${ids.slice(0, 100).map(encodeURIComponent).join(',')}&tweet.fields=public_metrics`, { token });
      const out: Record<string, { likes: number; comments: number; shares: number; views: number | null }> = {};
      for (const t of d?.data ?? []) { const m = t.public_metrics ?? {};
        out[String(t.id)] = { likes: m.like_count ?? 0, comments: m.reply_count ?? 0, shares: (m.retweet_count ?? 0) + (m.quote_count ?? 0), views: m.impression_count ?? null }; }
      return out;
    },
    async post(token: string, username: string, p: { text: string; mediaIds?: string[] }) {
      const d = await call('POST', 'https://api.x.com/2/tweets', { token, json: { ...(p.text ? { text: p.text } : {}), ...(p.mediaIds?.length ? { media: { media_ids: p.mediaIds } } : {}) } });
      if (!d?.data?.id) throw new XError(502, 'X didn’t confirm the post');
      return { id: String(d.data.id), url: `https://x.com/${username}/status/${d.data.id}` };
    },
  };
}
export type X = ReturnType<typeof createX>;
