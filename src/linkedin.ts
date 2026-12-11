import { BRAND } from './brand.ts';
// LinkedIn company pages (Community Management API): OAuth 2.0 (authorization code), the pages the member
// administers, image upload and posting as the page. Access tokens last 60 days; LinkedIn gives refresh tokens
// only to some apps (programmatic refresh), so without one the connection asks to be reconnected when it expires.
//   authorize: https://www.linkedin.com/oauth/v2/authorization   token/refresh: POST https://www.linkedin.com/oauth/v2/accessToken
//   revoke: POST https://www.linkedin.com/oauth/v2/revoke
//   pages: GET /rest/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED, names: GET /rest/organizations/{id}
//   image: POST /rest/images?action=initializeUpload { initializeUploadRequest: { owner } }, then PUT the bytes to uploadUrl
//   post: POST /rest/posts (201; the post URN comes back in the x-restli-id header)
//   likes and comments: GET /rest/socialActions/{post URN} (r_organization_social)
// Every /rest call sends Linkedin-Version (YYYYMM; LINKEDIN_API_VERSION, default below) and X-Restli-Protocol-Version 2.0.0.

export class LinkedInError extends Error {
  status: number; reconnect: boolean;
  constructor(status: number, message: string, reconnect = false) { super(message); this.status = status; this.reconnect = reconnect; }
}
export interface LinkedInApp { clientId: string; clientSecret: string; redirectUri: string }
export const LINKEDIN_SCOPES = ['w_organization_social', 'r_organization_social', 'rw_organization_admin'];
/** Asked for only when Ordix's LinkedIn app has Advertising API access (LinkedIn refuses scopes an app wasn't granted). */
export const LINKEDIN_AD_SCOPES = ['r_ads', 'rw_ads', 'r_ads_reporting'];
export const LINKEDIN_VERSION = '202611';
export const LINKEDIN_LIMIT = 3000;

export function linkedInAuthUrl(app: LinkedInApp, state: string, ads = false): string {
  const p = new URLSearchParams({ response_type: 'code', client_id: app.clientId, redirect_uri: app.redirectUri, state, scope: [...LINKEDIN_SCOPES, ...(ads ? LINKEDIN_AD_SCOPES : [])].join(' ') });
  return `https://www.linkedin.com/oauth/v2/authorization?${p}`;
}

/** LinkedIn post text is "little text": these characters must be escaped or the post is cut short or refused. */
export function littleText(s: string): string {
  return s.replace(/[\\|{}@[\]()<>#*_~]/g, c => `\\${c}`);
}

export function createLinkedIn(fetchFn: typeof fetch = fetch, version = LINKEDIN_VERSION) {
  async function call(method: string, url: string, init: { token?: string; form?: Record<string, string>; json?: unknown; bytes?: Buffer }) {
    const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'Ordix' };
    let body: string | Buffer | undefined;
    if (init.token) headers.authorization = `Bearer ${init.token}`;
    if (url.startsWith('https://api.linkedin.com/rest/')) { headers['linkedin-version'] = version; headers['x-restli-protocol-version'] = '2.0.0'; }
    if (init.form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(init.form).toString(); }
    if (init.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(init.json); }
    if (init.bytes) { headers['content-type'] = 'application/octet-stream'; body = init.bytes; }
    let r: Response;
    try { r = await fetchFn(url, { method, headers, body, redirect: 'error' }); }
    catch { throw new LinkedInError(502, BRAND + ' couldn’t reach LinkedIn. Try again.'); }
    const data: any = await r.json().catch(() => ({}));
    if (r.ok) return { data, headers: r.headers };
    const detail = String(data?.message ?? data?.error_description ?? data?.error ?? '').slice(0, 200);
    if (r.status === 401 || data?.error === 'invalid_grant') throw new LinkedInError(401, 'LinkedIn sign-in expired or was revoked. Reconnect LinkedIn.', true);
    if (r.status === 403) throw new LinkedInError(403, `LinkedIn refused${detail ? `: ${detail}` : ''}. The person who connected must be an admin of the page.`);
    if (r.status === 429) throw new LinkedInError(429, 'LinkedIn asked ' + BRAND + ' to slow down. Try again later.');
    throw new LinkedInError(r.status >= 500 ? 502 : 400, `LinkedIn couldn’t do that (${r.status}${detail ? `: ${detail}` : ''}).`);
  }
  const tokens = (d: any) => {
    if (!d?.access_token) throw new LinkedInError(502, 'LinkedIn didn’t return a token');
    return { accessToken: String(d.access_token), expiresIn: Number(d.expires_in) || 5184000,
      refreshToken: d.refresh_token ? String(d.refresh_token) : null, refreshExpiresIn: Number(d.refresh_token_expires_in) || null,
      scopes: String(d.scope ?? '').split(/[\s,]+/).filter(Boolean) };
  };
  const orgId = (urn: unknown) => { const m = /^urn:li:organization:(\d+)$/.exec(String(urn ?? '')); return m ? m[1] : null; };

  /** Pages (organizations) the member administers, with their names. */
  async function pages(token: string): Promise<{ id: string; label: string }[]> {
    const { data } = await call('GET', 'https://api.linkedin.com/rest/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED&count=100', { token });
    const ids = [...new Set((data?.elements ?? []).map((e: any) => orgId(e?.organization ?? e?.organizationTarget)).filter(Boolean) as string[])].slice(0, 50);
    return Promise.all(ids.map(async id => {
      try { const { data: o } = await call('GET', `https://api.linkedin.com/rest/organizations/${id}`, { token }); return { id, label: String(o?.localizedName ?? `LinkedIn page ${id}`).slice(0, 200) }; }
      catch { return { id, label: `LinkedIn page ${id}` }; }
    }));
  }

  return {
    pages,
    async exchangeCode(app: LinkedInApp, code: string) {
      const t = tokens((await call('POST', 'https://www.linkedin.com/oauth/v2/accessToken', { form: { grant_type: 'authorization_code', code, redirect_uri: app.redirectUri, client_id: app.clientId, client_secret: app.clientSecret } })).data);
      if (t.scopes.length && !t.scopes.includes('w_organization_social')) throw new LinkedInError(400, 'LinkedIn didn’t allow posting to company pages. Connect again and allow it.');
      return t;
    },
    async refresh(app: LinkedInApp, refreshToken: string) {
      return tokens((await call('POST', 'https://www.linkedin.com/oauth/v2/accessToken', { form: { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: app.clientId, client_secret: app.clientSecret } })).data);
    },
    async revoke(app: LinkedInApp, token: string) {
      await call('POST', 'https://www.linkedin.com/oauth/v2/revoke', { form: { token, client_id: app.clientId, client_secret: app.clientSecret } });
    },
    async uploadImage(token: string, org: string, bytes: Buffer): Promise<string> {
      const { data } = await call('POST', 'https://api.linkedin.com/rest/images?action=initializeUpload', { token, json: { initializeUploadRequest: { owner: `urn:li:organization:${org}` } } });
      const url = String(data?.value?.uploadUrl ?? ''), image = String(data?.value?.image ?? '');
      if (!/^https:\/\/[^/]*linkedin\.com\//.test(url) || !image.startsWith('urn:li:image:')) throw new LinkedInError(502, 'LinkedIn didn’t accept the image');
      await call('PUT', url, { token, bytes });
      return image;
    },
    /** Uploads a video as the page: initializeUpload, PUT each part (keeping its ETag), finalizeUpload, then waits (up to
     *  5 minutes) until LinkedIn says it's AVAILABLE. Parts are read from disk one at a time. */
    async uploadVideo(token: string, org: string, v: { bytes: number; chunk: (offset: number, length: number) => Promise<Buffer> }, sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))): Promise<string> {
      const { data } = await call('POST', 'https://api.linkedin.com/rest/videos?action=initializeUpload', { token,
        json: { initializeUploadRequest: { owner: `urn:li:organization:${org}`, fileSizeBytes: v.bytes, uploadCaptions: false, uploadThumbnail: false } } });
      const video = String(data?.value?.video ?? ''), parts = (data?.value?.uploadInstructions ?? []) as { uploadUrl: string; firstByte: number; lastByte: number }[];
      if (!video.startsWith('urn:li:video:') || !parts.length) throw new LinkedInError(502, 'LinkedIn didn’t accept the video');
      const etags: string[] = [];
      for (const part of parts) {
        if (!/^https:\/\/[^/]*linkedin\.com\//.test(String(part.uploadUrl))) throw new LinkedInError(502, 'LinkedIn didn’t accept the video');
        const { headers } = await call('PUT', part.uploadUrl, { token, bytes: await v.chunk(Number(part.firstByte), Number(part.lastByte) - Number(part.firstByte) + 1) });
        etags.push(String(headers.get('etag') ?? ''));
      }
      await call('POST', 'https://api.linkedin.com/rest/videos?action=finalizeUpload', { token,
        json: { finalizeUploadRequest: { video, uploadToken: String(data?.value?.uploadToken ?? ''), uploadedPartIds: etags } } });
      for (let t = 0; ; t++) {
        const st = String((await call('GET', `https://api.linkedin.com/rest/videos/${encodeURIComponent(video)}`, { token })).data?.status ?? '');
        if (st === 'AVAILABLE') return video;
        if (st === 'PROCESSING_FAILED') throw new LinkedInError(400, 'LinkedIn couldn’t process the video. LinkedIn takes MP4 from 3 seconds to 30 minutes, up to 500 MB.');
        if (t >= 60) throw new LinkedInError(504, 'LinkedIn is still processing the video. Try again in a few minutes.');
        await sleep(5000);
      }
    },
    /** Likes and comments on a post (needs r_organization_social; connections made before it was asked for lack it). */
    async stats(token: string, urn: string) {
      const { data } = await call('GET', `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(urn)}`, { token });
      return { likes: Number(data?.likesSummary?.totalLikes ?? 0), comments: Number(data?.commentsSummary?.aggregatedTotalComments ?? data?.commentsSummary?.totalFirstLevelComments ?? 0), shares: null, views: null };
    },
    /** Comments on a post (newest 50). Commenters are members, shown without names (LinkedIn needs more access for those). */
    async comments(token: string, urn: string) {
      const { data } = await call('GET', `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(urn)}/comments?count=50`, { token });
      return (data?.elements ?? []).map((c: any) => ({ id: String(c.commentUrn ?? c.$URN ?? c.id ?? ''), author: String(c.actor ?? '').startsWith('urn:li:organization:') ? 'A LinkedIn page' : 'A LinkedIn member',
        text: String(c.message?.text ?? ''), at: c.created?.time ? new Date(Number(c.created.time)).toISOString() : null, ownActor: String(c.actor ?? '') }))
        .filter((c: { id: string; text: string }) => c.id && c.text);
    },
    /** Comments on a post as the page (the first comment). */
    async comment(token: string, org: string, postUrn: string, text: string) {
      const { headers } = await call('POST', `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(postUrn)}/comments`, { token,
        json: { actor: `urn:li:organization:${org}`, object: postUrn, message: { text } } });
      return { id: headers.get('x-restli-id') ?? '' };
    },
    /** Replies to a comment as the page. */
    async reply(token: string, org: string, postUrn: string, commentUrn: string, text: string) {
      const { headers } = await call('POST', `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(commentUrn)}/comments`, { token,
        json: { actor: `urn:li:organization:${org}`, object: postUrn, parentComment: commentUrn, message: { text } } });
      return { id: headers.get('x-restli-id') ?? '' };
    },
    async post(token: string, org: string, p: { text: string; image?: string; images?: string[]; altText?: string; alts?: string[] }) {
      const { headers } = await call('POST', 'https://api.linkedin.com/rest/posts', { token, json: {
        author: `urn:li:organization:${org}`, commentary: littleText(p.text), visibility: 'PUBLIC',
        distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
        ...(p.images && p.images.length > 1 ? { content: { multiImage: { images: p.images.map((id, i) => ({ id, ...(p.alts?.[i] ? { altText: p.alts[i].slice(0, 4086) } : {}) })) } } }
          : p.image ? { content: { media: { id: p.image, ...(p.altText ? { altText: p.altText.slice(0, 4086) } : {}) } } } : {}),
        lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false } });
      const id = headers.get('x-restli-id');
      if (!id) throw new LinkedInError(502, 'LinkedIn didn’t confirm the post');
      return { id, url: `https://www.linkedin.com/feed/update/${id}/` };
    },
  };
}
export type LinkedIn = ReturnType<typeof createLinkedIn>;
