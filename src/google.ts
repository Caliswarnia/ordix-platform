// Google: OAuth sign-in for a client's own account, then read-only Search Console and Analytics data.
// Every network call goes through `fetchFn`, so tests run against a simulated Google.
//
// Search Console and Analytics are read-only. Business Profile (business.manage, 038) is the one write scope: Ordix
// publishes posts and review replies only when a person with the right access does it in the Local tab.
// Testing-mode note: until Google verifies the Ordix app, refresh tokens expire after 7 days;
// a failed refresh marks the connection "needs reconnect".

export const GOOGLE_SCOPES = [
  'openid', 'email',
  'https://www.googleapis.com/auth/webmasters.readonly',
  'https://www.googleapis.com/auth/analytics.readonly',
  'https://www.googleapis.com/auth/business.manage',
  'https://www.googleapis.com/auth/adwords',            // Google Ads (060): campaigns built and run from the Media buying tab
  'https://www.googleapis.com/auth/youtube.upload',     // YouTube posting (068): videos uploaded from the Social tab
  'https://www.googleapis.com/auth/youtube.readonly',   // YouTube posting (068): the login's channels and video numbers
];
const GBP = 'https://mybusiness.googleapis.com/v4';

export type FetchFn = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

export interface GoogleApp { clientId: string; clientSecret: string; redirectUri: string }
export class GoogleError extends Error {
  status: number; reconnect: boolean;
  constructor(status: number, msg: string, reconnect = false) { super(msg); this.status = status; this.reconnect = reconnect; }
}

export function authUrl(app: GoogleApp, state: string, loginHint?: string): string {
  const q = new URLSearchParams({
    client_id: app.clientId, redirect_uri: app.redirectUri, response_type: 'code', scope: GOOGLE_SCOPES.join(' '),
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
  });
  if (loginHint) q.set('login_hint', loginHint);
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

function emailFromIdToken(idToken: string | undefined): string | null {
  if (!idToken) return null;
  try { return JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8')).email ?? null; } catch { return null; }
}

export function createGoogle(o: { fetchFn?: FetchFn } = {}) {
  const f: FetchFn = o.fetchFn ?? ((url, init) => fetch(url, init) as unknown as ReturnType<FetchFn>);
  const form = (data: Record<string, string>) => ({
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data).toString(),
  });

  async function call(url: string, token: string, init: { method?: string; body?: unknown } = {}) {
    const r = await f(url, { method: init.method ?? 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body) });
    if (r.status === 401) throw new GoogleError(401, 'Google sign-in expired', true);
    if (r.status === 403) throw new GoogleError(403, 'This Google account doesn’t have access to that data');
    if (r.status === 429) throw new GoogleError(429, 'Google’s limit for this API was reached. Try again in a minute.');
    if (!r.ok) throw new GoogleError(502, `Google returned an error (${r.status})`);
    return r.json().catch(() => ({}));
  }

  return {
    /** Exchanges the code from the redirect for tokens. */
    async exchangeCode(app: GoogleApp, code: string) {
      const r = await f('https://oauth2.googleapis.com/token', form({ code, client_id: app.clientId, client_secret: app.clientSecret, redirect_uri: app.redirectUri, grant_type: 'authorization_code' }));
      const d = await r.json();
      if (!r.ok || !d.refresh_token) throw new GoogleError(400, d.error_description ?? 'Google didn’t complete the sign-in. Try again.');
      return { refreshToken: d.refresh_token as string, accessToken: d.access_token as string, expiresIn: Number(d.expires_in ?? 3600),
               scopes: String(d.scope ?? '').split(' ').filter(Boolean), email: emailFromIdToken(d.id_token) };
    },
    /** A fresh access token; an invalid_grant means the person must reconnect. */
    async refresh(app: { clientId: string; clientSecret: string }, refreshToken: string) {
      const r = await f('https://oauth2.googleapis.com/token', form({ refresh_token: refreshToken, client_id: app.clientId, client_secret: app.clientSecret, grant_type: 'refresh_token' }));
      const d = await r.json();
      if (!r.ok) throw new GoogleError(401, 'Google sign-in expired. Reconnect the account.', d.error === 'invalid_grant' || r.status === 400 || r.status === 401);
      return { accessToken: d.access_token as string, expiresIn: Number(d.expires_in ?? 3600) };
    },
    async revoke(token: string) {
      try { await f(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: 'POST' }); } catch { /* best effort */ }
    },
    async searchConsoleSites(token: string): Promise<{ id: string; label: string }[]> {
      const d = await call('https://www.googleapis.com/webmasters/v3/sites', token);
      return (d.siteEntry ?? [])
        .filter((s: { permissionLevel: string }) => s.permissionLevel !== 'siteUnverifiedUser')
        .map((s: { siteUrl: string }) => ({ id: s.siteUrl, label: s.siteUrl.replace(/^sc-domain:/, '').replace(/^https?:\/\//, '').replace(/\/$/, '') }));
    },
    async analyticsProperties(token: string): Promise<{ id: string; label: string }[]> {
      const d = await call('https://analyticsadmin.googleapis.com/v1beta/accountSummaries?pageSize=200', token);
      const out: { id: string; label: string }[] = [];
      for (const a of d.accountSummaries ?? []) for (const p of a.propertySummaries ?? []) out.push({ id: p.property, label: `${p.displayName} (${a.displayName})` });
      return out;
    },
    /** Search Console rows for a date range, grouped by the given dimensions. */
    async searchAnalytics(token: string, siteUrl: string, body: { startDate: string; endDate: string; dimensions: string[]; rowLimit?: number }) {
      const d = await call(`https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`, token, { method: 'POST', body: { ...body, dataState: 'final' } });
      return (d.rows ?? []) as { keys: string[]; clicks: number; impressions: number; ctr: number; position: number }[];
    },
    /** GA4 totals for a date range. */
    async analyticsTotals(token: string, property: string, startDate: string, endDate: string) {
      const d = await call(`https://analyticsdata.googleapis.com/v1beta/${property}:runReport`, token, { method: 'POST',
        body: { dateRanges: [{ startDate, endDate }], metrics: [{ name: 'sessions' }, { name: 'keyEvents' }, { name: 'totalUsers' }] } });
      const v = d.rows?.[0]?.metricValues ?? [];
      return { sessions: Number(v[0]?.value ?? 0), keyEvents: Number(v[1]?.value ?? 0), users: Number(v[2]?.value ?? 0) };
    },
    /** A GA4 report: rows of dimension values and numeric metric values, in the order asked. */
    async analyticsReport(token: string, property: string, r: { startDate: string; endDate: string; dimensions: string[]; metrics: string[]; limit?: number }) {
      const d = await call(`https://analyticsdata.googleapis.com/v1beta/${property}:runReport`, token, { method: 'POST',
        body: { dateRanges: [{ startDate: r.startDate, endDate: r.endDate }], dimensions: r.dimensions.map(name => ({ name })), metrics: r.metrics.map(name => ({ name })),
          limit: r.limit ?? 1000, orderBys: [{ metric: { metricName: r.metrics[0] }, desc: true }] } });
      return ((d.rows ?? []) as any[]).map(x => ({ dims: (x.dimensionValues ?? []).map((v: any) => String(v?.value ?? '')), mets: (x.metricValues ?? []).map((v: any) => Number(v?.value ?? 0) || 0) }));
    },
    /** Business Profile locations this login manages, as "accounts/A/locations/L". */
    async gbpLocations(token: string): Promise<{ id: string; label: string }[]> {
      const a = await call('https://mybusinessaccountmanagement.googleapis.com/v1/accounts?pageSize=20', token);
      const out: { id: string; label: string }[] = [];
      for (const acct of (a.accounts ?? []).slice(0, 20)) {
        const d = await call(`https://mybusinessbusinessinformation.googleapis.com/v1/${acct.name}/locations?readMask=name,title,storefrontAddress&pageSize=100`, token);
        for (const l of d.locations ?? []) {
          const addr = l.storefrontAddress ? [...(l.storefrontAddress.addressLines ?? []), l.storefrontAddress.locality].filter(Boolean).join(', ') : '';
          out.push({ id: `${acct.name}/${l.name}`, label: `${l.title ?? l.name}${addr ? ` (${addr})` : ''}` });
        }
      }
      return out;
    },
    async gbpReviews(token: string, location: string) {
      return call(`${GBP}/${location}/reviews?pageSize=50&orderBy=updateTime%20desc`, token) as Promise<{ reviews?: any[]; averageRating?: number; totalReviewCount?: number }>;
    },
    async gbpReply(token: string, location: string, reviewId: string, comment: string) {
      return call(`${GBP}/${location}/reviews/${encodeURIComponent(reviewId)}/reply`, token, { method: 'PUT', body: { comment } });
    },
    async gbpDeleteReply(token: string, location: string, reviewId: string) {
      return call(`${GBP}/${location}/reviews/${encodeURIComponent(reviewId)}/reply`, token, { method: 'DELETE' });
    },
    async gbpPosts(token: string, location: string) {
      return ((await call(`${GBP}/${location}/localPosts?pageSize=20`, token)).localPosts ?? []) as any[];
    },
    async gbpCreatePost(token: string, location: string, post: { summary: string; callToAction?: { actionType: string; url?: string }; media?: { mediaFormat: 'PHOTO'; sourceUrl: string }[] }) {
      return call(`${GBP}/${location}/localPosts`, token, { method: 'POST', body: { languageCode: 'en-US', topicType: 'STANDARD', ...post } }) as Promise<{ name: string; searchUrl?: string; state?: string }>;
    },
    async gbpDeletePost(token: string, name: string) {
      return call(`${GBP}/${name}`, token, { method: 'DELETE' });
    },
  };
}
export type Google = ReturnType<typeof createGoogle>;
