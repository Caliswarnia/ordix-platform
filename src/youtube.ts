// YouTube (068): video uploads to a client's channel through the client's Google connection (scopes youtube.upload and
// youtube.readonly, added to the Google sign-in), and views, likes and comments for uploaded videos.
//   channels: GET https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true
//   upload: POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status
//           (X-Upload-Content-Length / -Type, JSON video resource) → Location = session; PUT pieces with Content-Range
//           (a multiple of 256 KB except the last) → 308 Resume Incomplete until the last, which answers 201 with the video
//   numbers: GET /youtube/v3/videos?part=statistics&id=a,b (up to 50)
// Vertical or square videos up to 3 minutes become Shorts on their own; there is no API field for it. Since 2026-06-01
// uploads have their own quota (100 a day per Google Cloud project by default), and since 2026-11-02 unverified
// projects may upload public videos.
import { BRAND } from './brand.ts';

export class YouTubeError extends Error {
  status: number; reconnect: boolean;
  constructor(status: number, message: string, reconnect = false) { super(message); this.status = status; this.reconnect = reconnect; }
}
export const YOUTUBE_SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'];
export const YOUTUBE_TITLE_LIMIT = 100;
export const YOUTUBE_DESCRIPTION_LIMIT = 5000;
const PIECE = 8 * 1024 * 1024;   // 32 × 256 KB

/** A YouTube title from the post: the first line, without < and >, up to 100 characters. */
export function youtubeTitle(title: string, message: string): string {
  const t = (title.trim() || message.trim().split('\n')[0] || '').replace(/[<>]/g, '').trim();
  return [...t].length > YOUTUBE_TITLE_LIMIT ? [...t].slice(0, YOUTUBE_TITLE_LIMIT - 1).join('') + '…' : t;
}

const REASONS: Record<string, string> = {
  youtubeSignupRequired: 'This Google account has no YouTube channel. Create one, or connect the Google account that owns the channel.',
  quotaExceeded: 'The Google Cloud project’s YouTube limit for today is used up. Try again tomorrow.',
  uploadLimitExceeded: 'This YouTube channel has reached its daily upload limit. Try again tomorrow.',
  rateLimitExceeded: 'YouTube asked ' + BRAND + ' to slow down. Try again in a few minutes.',
  invalidTitle: 'YouTube refused the title', invalidDescription: 'YouTube refused the description (up to 5,000 characters, no < or >)',
  forbidden: 'YouTube refused the upload (the channel may have uploads paused)', insufficientPermissions: 'Google didn’t grant YouTube access. Reconnect Google and allow YouTube.',
};

export function createYouTube(fetchFn: typeof fetch = fetch) {
  async function send(url: string, init: RequestInit): Promise<Response> {
    try { return await fetchFn(url, { ...init, redirect: 'error' }); }
    catch { throw new YouTubeError(502, BRAND + ' couldn’t reach YouTube. Try again.'); }
  }
  async function fail(r: Response): Promise<never> {
    const d: any = await r.json().catch(() => ({}));
    const reason = String(d?.error?.errors?.[0]?.reason ?? d?.error?.status ?? '');
    if (reason === 'youtubeSignupRequired') throw new YouTubeError(409, REASONS[reason]);
    if (r.status === 401) throw new YouTubeError(401, 'Google sign-in expired. Reconnect Google.', true);
    if (r.status === 403 && /insufficient|scope/i.test(String(d?.error?.message ?? '') + reason)) throw new YouTubeError(403, REASONS.insufficientPermissions);
    if (REASONS[reason]) throw new YouTubeError(r.status === 400 ? 400 : r.status === 429 || reason === 'rateLimitExceeded' ? 429 : 403, REASONS[reason]);
    throw new YouTubeError(r.status >= 500 ? 502 : 400, `YouTube couldn’t do that (${r.status}${d?.error?.message ? `: ${String(d.error.message).slice(0, 200)}` : ''}).`);
  }
  const get = async (url: string, token: string) => {
    const r = await send(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
    if (!r.ok) await fail(r);
    return r.json() as Promise<any>;
  };

  return {
    /** The channels this login owns. */
    async channels(token: string): Promise<{ id: string; label: string }[]> {
      const d = await get('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true&maxResults=50', token);
      return (d.items ?? []).map((c: any) => ({ id: String(c.id), label: `${c.snippet?.title ?? c.id}${c.snippet?.customUrl ? ` (${c.snippet.customUrl})` : ''}` }));
    },
    /** Uploads a video in 8 MB pieces; returns its id once YouTube has the whole file. */
    async upload(token: string, v: { title: string; description: string; privacy: 'public' | 'unlisted' | 'private'; forKids: boolean; synthetic: boolean;
                                   bytes: number; type: string; chunk: (offset: number, length: number) => Promise<Buffer> }): Promise<string> {
      const start = await send('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': String(v.bytes), 'x-upload-content-type': v.type || 'video/*' },
        body: JSON.stringify({ snippet: { title: v.title, description: v.description, categoryId: '22' },
          status: { privacyStatus: v.privacy, selfDeclaredMadeForKids: v.forKids, containsSyntheticMedia: v.synthetic } }) });
      if (!start.ok) await fail(start);
      const session = start.headers.get('location');
      if (!session) throw new YouTubeError(502, 'YouTube didn’t start the upload');
      for (let first = 0; first < v.bytes; first += PIECE) {
        const last = Math.min(first + PIECE, v.bytes) - 1;
        const bytes = await v.chunk(first, last - first + 1);
        const r = await send(session, { method: 'PUT', body: new Uint8Array(bytes),
          headers: { authorization: `Bearer ${token}`, 'content-length': String(bytes.length), 'content-range': `bytes ${first}-${last}/${v.bytes}` } });
        if (r.status === 308) continue;
        if (r.status === 200 || r.status === 201) {
          const d: any = await r.json().catch(() => ({}));
          if (!d.id) throw new YouTubeError(502, 'YouTube didn’t return the video');
          return String(d.id);
        }
        await fail(r);
      }
      throw new YouTubeError(502, 'YouTube didn’t confirm the upload');
    },
    /** Views, likes and comments for videos, 50 at a time. */
    async metrics(token: string, ids: string[]): Promise<Record<string, { views: number | null; likes: number | null; comments: number | null }>> {
      const out: Record<string, { views: number | null; likes: number | null; comments: number | null }> = {};
      const num = (x: unknown) => (x == null || !Number.isFinite(Number(x)) ? null : Number(x));
      for (let i = 0; i < ids.length; i += 50) {
        const d = await get(`https://www.googleapis.com/youtube/v3/videos?part=statistics&id=${ids.slice(i, i + 50).map(encodeURIComponent).join(',')}`, token);
        for (const x of d.items ?? []) out[String(x.id)] = { views: num(x.statistics?.viewCount), likes: num(x.statistics?.likeCount), comments: num(x.statistics?.commentCount) };
      }
      return out;
    },
  };
}
export type YouTube = ReturnType<typeof createYouTube>;
