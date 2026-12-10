// Bluesky (070): a client's Bluesky account, connected with its handle and an app password (Bluesky, Settings,
// Privacy and security, App passwords), then text and image posts and their numbers. No developer app or review.
//   sign-in: POST {server}/xrpc/com.atproto.server.createSession {identifier, password} → did, handle, accessJwt
//            (short-lived), refreshJwt (rotates on use: com.atproto.server.refreshSession); the account's own
//            server comes from the DID document in the reply
//   post:    com.atproto.repo.uploadBlob (images up to 1,000,000 bytes, up to 4) → com.atproto.repo.createRecord
//            app.bsky.feed.post {text (300 graphemes), facets for links and hashtags in UTF-8 byte offsets,
//            embed app.bsky.embed.images, reply for the first comment} → uri, cid
//   numbers: the public AppView app.bsky.feed.getPosts?uris= (25 at a time): likes, replies, reposts + quotes
import { BRAND } from './brand.ts';

export class BlueskyError extends Error {
  status: number; reconnect: boolean;
  constructor(status: number, message: string, reconnect = false) { super(message); this.status = status; this.reconnect = reconnect; }
}
export const BLUESKY_LIMIT = 300;
export const BLUESKY_IMAGE_BYTES = 1_000_000;
const ENTRY = 'https://bsky.social';
const APPVIEW = 'https://public.api.bsky.app';

/** Bluesky's length: graphemes (an emoji is one). */
export function blueskyLength(text: string): number {
  return [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)].length;
}

/** Links and hashtags in the text as Bluesky facets (UTF-8 byte offsets). */
export function blueskyFacets(text: string) {
  const out: { index: { byteStart: number; byteEnd: number }; features: Record<string, string>[] }[] = [];
  const byteAt = (i: number) => Buffer.byteLength(text.slice(0, i));
  for (const m of text.matchAll(/https?:\/\/[^\s<>"]+/g)) {
    const uri = m[0].replace(/[.,;:!?)\]]+$/, '');
    out.push({ index: { byteStart: byteAt(m.index!), byteEnd: byteAt(m.index! + uri.length) }, features: [{ $type: 'app.bsky.richtext.facet#link', uri }] });
  }
  for (const m of text.matchAll(/(^|\s)#([\p{L}\p{N}_]*\p{L}[\p{L}\p{N}_]*)/gu)) {
    const start = m.index! + m[1].length, tag = m[2].slice(0, 64);
    out.push({ index: { byteStart: byteAt(start), byteEnd: byteAt(start + 1 + m[2].length) }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag }] });
  }
  return out.sort((a, b) => a.index.byteStart - b.index.byteStart);
}

export interface BlueskySession { did: string; handle: string; server: string; accessJwt: string; refreshJwt: string }

export function createBluesky(fetchFn: typeof fetch = fetch, o: { now?: () => Date } = {}) {
  const now = o.now ?? (() => new Date());
  async function send(url: string, init: RequestInit = {}): Promise<any> {
    let r: Response;
    try { r = await fetchFn(url, { ...init, redirect: 'error' }); }
    catch { throw new BlueskyError(502, BRAND + ' couldn’t reach Bluesky. Try again.'); }
    const d: any = await r.json().catch(() => ({}));
    if (r.ok) return d;
    const code = String(d?.error ?? ''), msg = String(d?.message ?? '').slice(0, 300);
    if (code === 'AuthFactorTokenRequired') throw new BlueskyError(400, 'Use an app password (Bluesky, Settings, Privacy and security, App passwords), not the account password.');
    if (code === 'AccountTakedown' || code === 'AccountDeactivated') throw new BlueskyError(403, 'This Bluesky account is deactivated or suspended.');
    if (code === 'ExpiredToken' || code === 'InvalidToken' || r.status === 401) throw new BlueskyError(401, /identifier or password/i.test(msg) ? 'Bluesky didn’t accept that handle and app password.' : 'Bluesky sign-in expired. Reconnect Bluesky.', !/identifier or password/i.test(msg));
    if (r.status === 429 || code === 'RateLimitExceeded') throw new BlueskyError(429, 'Bluesky’s limit was reached. Try again later.');
    if (code === 'BlobTooLarge') throw new BlueskyError(400, 'Bluesky takes images up to 1 MB');
    throw new BlueskyError(r.status >= 500 ? 502 : 400, `Bluesky couldn’t do that${msg ? `: ${msg}` : ` (${r.status})`}`);
  }
  const json = (body: unknown, token?: string) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const serverOf = (d: any) => String((d?.didDoc?.service ?? []).find((s: any) => s?.type === 'AtprotoPersonalDataServer')?.serviceEndpoint ?? ENTRY).replace(/\/$/, '');
  const session = (d: any): BlueskySession => ({ did: String(d.did), handle: String(d.handle), server: serverOf(d), accessJwt: String(d.accessJwt), refreshJwt: String(d.refreshJwt) });

  return {
    /** Signs in with a handle (or email) and an app password. */
    async signIn(identifier: string, appPassword: string): Promise<BlueskySession> {
      const id = identifier.trim().replace(/^@/, '');
      if (!id || !appPassword.trim()) throw new BlueskyError(400, 'Enter the Bluesky handle and an app password');
      return session(await send(`${ENTRY}/xrpc/com.atproto.server.createSession`, json({ identifier: id, password: appPassword.trim() })));
    },
    /** A new access token; the refresh token rotates, so the caller stores the new one. */
    async refresh(server: string, refreshJwt: string): Promise<BlueskySession> {
      return session(await send(`${server}/xrpc/com.atproto.server.refreshSession`, { method: 'POST', headers: { authorization: `Bearer ${refreshJwt}` } }));
    },
    /** Posts (or replies), returning the record's uri, cid and web address. */
    async post(s: { server: string; did: string; handle: string; accessJwt: string }, p: { text: string; images?: { body: Buffer; type: string; alt?: string }[]; replyTo?: { uri: string; cid: string } }) {
      const images = [];
      for (const img of (p.images ?? []).slice(0, 4)) {
        if (img.body.length > BLUESKY_IMAGE_BYTES) throw new BlueskyError(400, 'Bluesky takes images up to 1 MB');
        const b = await send(`${s.server}/xrpc/com.atproto.repo.uploadBlob`, { method: 'POST', headers: { 'content-type': img.type, authorization: `Bearer ${s.accessJwt}` }, body: new Uint8Array(img.body) });
        images.push({ alt: img.alt ?? '', image: b.blob });
      }
      const facets = blueskyFacets(p.text);
      const record: Record<string, unknown> = { $type: 'app.bsky.feed.post', text: p.text, createdAt: now().toISOString(),
        ...(facets.length ? { facets } : {}), ...(images.length ? { embed: { $type: 'app.bsky.embed.images', images } } : {}),
        ...(p.replyTo ? { reply: { root: p.replyTo, parent: p.replyTo } } : {}) };
      const d = await send(`${s.server}/xrpc/com.atproto.repo.createRecord`, json({ repo: s.did, collection: 'app.bsky.feed.post', record }, s.accessJwt));
      const uri = String(d.uri), rkey = uri.split('/').pop();
      return { id: uri, cid: String(d.cid), url: `https://bsky.app/profile/${s.handle}/post/${rkey}` };
    },
    /** Likes, replies and reposts + quotes, read from the public AppView (no sign-in needed). */
    async metrics(uris: string[]): Promise<Record<string, { likes: number | null; comments: number | null; shares: number | null }>> {
      const out: Record<string, { likes: number | null; comments: number | null; shares: number | null }> = {};
      const n = (x: unknown) => (Number.isFinite(Number(x)) ? Number(x) : null);
      for (let i = 0; i < uris.length; i += 25) {
        const qs = uris.slice(i, i + 25).map(u => `uris=${encodeURIComponent(u)}`).join('&');
        const d = await send(`${APPVIEW}/xrpc/app.bsky.feed.getPosts?${qs}`);
        for (const p of d.posts ?? []) out[String(p.uri)] = { likes: n(p.likeCount), comments: n(p.replyCount), shares: n(p.repostCount) == null && n(p.quoteCount) == null ? null : (n(p.repostCount) ?? 0) + (n(p.quoteCount) ?? 0) };
      }
      return out;
    },
  };
}
export type Bluesky = ReturnType<typeof createBluesky>;
