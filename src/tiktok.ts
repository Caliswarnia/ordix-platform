// TikTok posting (065): Login Kit for web and the Content Posting API (Direct Post), as the connected creator.
// A separate TikTok developer app from TikTok Ads (TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET). Access tokens last 2
// hours; refresh tokens 180 days and rotate on every refresh, so the newest one is stored each time.
//   authorize: https://www.tiktok.com/v2/auth/authorize/ (client_key, scope comma-separated, response_type=code, redirect_uri, state)
//   token/refresh: POST https://open.tiktokapis.com/v2/oauth/token/ (form)   user: GET /v2/user/info/?fields=open_id,display_name,avatar_url
//   creator: POST /v2/post/publish/creator_info/query/   init: POST /v2/post/publish/video/init/ (FILE_UPLOAD; no domain check needed)
//   upload: PUT upload_url with Content-Range per chunk   status: POST /v2/post/publish/status/fetch/ {publish_id}
// Apps TikTok hasn't audited can only post SELF_ONLY to private accounts (unaudited_client_can_only_post_to_private_accounts).
import { BRAND } from './brand.ts';

export class TikTokError extends Error {
  status: number; reconnect: boolean; code: string;
  constructor(status: number, message: string, reconnect = false, code = '') { super(message); this.status = status; this.reconnect = reconnect; this.code = code; }
}
export interface TikTokApp { clientId: string; clientSecret: string; redirectUri: string }
export const TIKTOK_SCOPES = ['user.info.basic', 'video.publish', 'video.list'];   // video.list: post numbers (066)
export const TIKTOK_PRIVACY = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY'] as const;
export const TIKTOK_TITLE_LIMIT = 2200;
const API = 'https://open.tiktokapis.com/v2';
const MB = 1024 * 1024;

export function tiktokLoginUrl(app: TikTokApp, state: string): string {
  const p = new URLSearchParams({ client_key: app.clientId, scope: TIKTOK_SCOPES.join(','), response_type: 'code', redirect_uri: app.redirectUri, state });
  return `https://www.tiktok.com/v2/auth/authorize/?${p}`;
}

/** Chunks for FILE_UPLOAD: one chunk up to 64 MB; above that 32 MB chunks, the last one taking the rest (under 64 MB). */
export function tiktokChunks(size: number): { chunkSize: number; count: number } {
  if (size <= 64 * MB) return { chunkSize: size, count: 1 };
  const chunkSize = 32 * MB;
  return { chunkSize, count: Math.floor(size / chunkSize) };
}

const FAIL: Record<string, string> = {
  file_format_check_failed: 'TikTok couldn’t read the video format (use MP4 with H.264)', duration_check_failed: 'The video is too long or too short for this TikTok account',
  frame_rate_check_failed: 'TikTok needs 23 to 60 frames a second', picture_size_check_failed: 'TikTok needs 360 to 4096 pixels on each side',
  auth_removed: 'The TikTok account removed ' + BRAND + '’s access. Reconnect it.', spam_risk_too_many_posts: 'TikTok’s daily post limit for this account is reached. Try tomorrow.',
  spam_risk_user_banned_from_posting: 'TikTok has stopped this account from posting', spam_risk_text: 'TikTok refused the caption', spam_risk: 'TikTok refused the post as a spam risk',
  publish_cancelled: 'The post was cancelled on TikTok', internal: 'TikTok had a problem publishing. Try again.',
};
const CODES: Record<string, string> = {
  unaudited_client_can_only_post_to_private_accounts: 'This TikTok app isn’t audited yet, so it can only post “Only me” videos to private accounts',
  privacy_level_option_mismatch: 'That audience isn’t available for this TikTok account. Choose another.',
  reached_active_user_cap: 'This TikTok app has reached its daily limit of accounts posting', ...FAIL,
};

export function createTikTok(fetchFn: typeof fetch = fetch) {
  async function call(method: string, url: string, init: { token?: string; form?: Record<string, string>; json?: unknown } = {}) {
    const headers: Record<string, string> = { accept: 'application/json', 'user-agent': BRAND };
    let body: string | undefined;
    if (init.token) headers.authorization = `Bearer ${init.token}`;
    if (init.form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(init.form).toString(); }
    if (init.json !== undefined) { headers['content-type'] = 'application/json; charset=UTF-8'; body = JSON.stringify(init.json); }
    let r: Response;
    try { r = await fetchFn(url, { method, headers, body, redirect: 'error' }); }
    catch { throw new TikTokError(502, BRAND + ' couldn’t reach TikTok. Try again.'); }
    const d: any = await r.json().catch(() => ({}));
    // OAuth errors are flat ({error, error_description}); the rest use {data, error: {code, message}} even on HTTP 200.
    const code = String(typeof d?.error === 'string' ? d.error : d?.error?.code ?? (r.ok ? 'ok' : r.status));
    if (code === 'ok' && r.ok) return d;
    const detail = String(d?.error_description ?? d?.error?.message ?? '').slice(0, 200);
    if (code === 'scope_not_authorized') throw new TikTokError(403, 'TikTok didn’t grant this permission. Reconnect the TikTok account and allow it.', false, code);
    if (code === 'access_token_invalid' || code === 'invalid_grant' || r.status === 401)
      throw new TikTokError(401, 'TikTok sign-in expired or was revoked. Reconnect the TikTok account.', true, code);
    if (code === 'rate_limit_exceeded' || r.status === 429) throw new TikTokError(429, 'TikTok asked ' + BRAND + ' to slow down. Try again in a few minutes.', false, code);
    if (CODES[code]) throw new TikTokError(r.status === 200 ? 403 : r.status, CODES[code], false, code);
    throw new TikTokError(r.status >= 500 ? 502 : 400, `TikTok couldn’t do that (${code}${detail ? `: ${detail}` : ''}).`, false, code);
  }
  const tokens = (d: any) => {
    if (!d?.access_token) throw new TikTokError(502, 'TikTok didn’t return a token');
    return { accessToken: String(d.access_token), refreshToken: d.refresh_token ? String(d.refresh_token) : null, expiresIn: Number(d.expires_in) || 7200,
      openId: String(d.open_id ?? ''), scopes: String(d.scope ?? '').split(/[,\s]+/).filter(Boolean) };
  };

  return {
    async exchangeCode(app: TikTokApp, code: string) {
      const t = tokens(await call('POST', `${API}/oauth/token/`, { form: { client_key: app.clientId, client_secret: app.clientSecret, code, grant_type: 'authorization_code', redirect_uri: app.redirectUri } }));
      if (!t.refreshToken) throw new TikTokError(400, 'TikTok didn’t allow staying connected. Connect again.');
      if (t.scopes.length && !t.scopes.includes('video.publish')) throw new TikTokError(400, 'TikTok didn’t grant posting (video.publish). Connect again and allow it.');
      const me = await call('GET', `${API}/user/info/?fields=open_id,display_name,avatar_url`, { token: t.accessToken });
      const u = me?.data?.user;
      if (!u?.open_id && !t.openId) throw new TikTokError(502, 'TikTok didn’t say which account this is');
      return { ...t, refreshToken: t.refreshToken, user: { id: String(u?.open_id ?? t.openId), name: String(u?.display_name ?? 'TikTok account') } };
    },
    async refresh(app: TikTokApp, refreshToken: string) {
      return tokens(await call('POST', `${API}/oauth/token/`, { form: { client_key: app.clientId, client_secret: app.clientSecret, grant_type: 'refresh_token', refresh_token: refreshToken } }));
    },
    /** Who will post and what they may choose (TikTok asks apps to show these before posting). */
    async creator(token: string) {
      const d = (await call('POST', `${API}/post/publish/creator_info/query/`, { token, json: {} }))?.data ?? {};
      return { nickname: String(d.creator_nickname ?? ''), username: String(d.creator_username ?? ''), privacy: (d.privacy_level_options ?? []).map(String) as string[],
        commentOff: !!d.comment_disabled, duetOff: !!d.duet_disabled, stitchOff: !!d.stitch_disabled, maxSeconds: Number(d.max_video_post_duration_sec) || 180 };
    },
    /** Starts a Direct Post and uploads the video; TikTok then publishes in the background (see status). */
    async postVideo(token: string, p: { title: string; privacy: string; comments: boolean; duet: boolean; stitch: boolean; promo: 'none' | 'own_brand' | 'paid_partnership';
                                         bytes: number; type: string; chunk: (offset: number, length: number) => Promise<Buffer> }): Promise<string> {
      const { chunkSize, count } = tiktokChunks(p.bytes);
      const d = (await call('POST', `${API}/post/publish/video/init/`, { token, json: {
        post_info: { title: p.title, privacy_level: p.privacy, disable_comment: !p.comments, disable_duet: !p.duet, disable_stitch: !p.stitch,
          brand_content_toggle: p.promo === 'paid_partnership', brand_organic_toggle: p.promo === 'own_brand' },
        source_info: { source: 'FILE_UPLOAD', video_size: p.bytes, chunk_size: chunkSize, total_chunk_count: count } } }))?.data ?? {};
      if (!d.publish_id || !d.upload_url) throw new TikTokError(502, 'TikTok didn’t start the upload');
      for (let i = 0; i < count; i++) {
        const first = i * chunkSize, last = i === count - 1 ? p.bytes - 1 : first + chunkSize - 1;
        const bytes = await p.chunk(first, last - first + 1);
        let r: Response;
        try {
          r = await fetchFn(String(d.upload_url), { method: 'PUT', redirect: 'error', body: new Uint8Array(bytes),
            headers: { 'content-type': /quicktime/.test(p.type) ? 'video/quicktime' : /webm/.test(p.type) ? 'video/webm' : 'video/mp4', 'content-length': String(bytes.length), 'content-range': `bytes ${first}-${last}/${p.bytes}` } });
        } catch { throw new TikTokError(502, BRAND + ' couldn’t upload the video to TikTok. Try again.'); }
        if (!r.ok) throw new TikTokError(502, `TikTok refused the video upload (${r.status})`);
      }
      return String(d.publish_id);
    },
    /** Likes, comments, shares and views for the account's own videos (video.list scope), 20 ids at a time. */
    async metrics(token: string, ids: string[]): Promise<Record<string, { likes: number | null; comments: number | null; shares: number | null; views: number | null }>> {
      const out: Record<string, { likes: number | null; comments: number | null; shares: number | null; views: number | null }> = {};
      const num = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
      for (let i = 0; i < ids.length; i += 20) {
        const d = (await call('POST', `${API}/video/query/?fields=id,like_count,comment_count,share_count,view_count`, { token, json: { filters: { video_ids: ids.slice(i, i + 20) } } }))?.data ?? {};
        for (const v of d.videos ?? []) out[String(v.id)] = { likes: num(v.like_count), comments: num(v.comment_count), shares: num(v.share_count), views: num(v.view_count) };
      }
      return out;
    },
    /** Where a Direct Post stands: still working, posted (with the post id once it's public) or failed. */
    async status(token: string, publishId: string): Promise<{ state: 'working' | 'done' | 'failed'; postId?: string; error?: string }> {
      const d = (await call('POST', `${API}/post/publish/status/fetch/`, { token, json: { publish_id: publishId } }))?.data ?? {};
      const s = String(d.status ?? '');
      if (s === 'PUBLISH_COMPLETE' || s === 'SEND_TO_USER_INBOX') {
        const id = (d.publicaly_available_post_id ?? d.publicly_available_post_id ?? [])[0];
        return { state: 'done', ...(id ? { postId: String(id) } : {}) };
      }
      if (s === 'FAILED') return { state: 'failed', error: FAIL[String(d.fail_reason)] ?? `TikTok couldn’t publish it (${String(d.fail_reason ?? 'unknown')})` };
      return { state: 'working' };
    },
  };
}
export type TikTok = ReturnType<typeof createTikTok>;
