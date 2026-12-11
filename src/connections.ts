// Connected accounts: starting a provider sign-in (Google, Meta, X, LinkedIn, Microsoft or TikTok), finishing it, keeping tokens usable,
// reading dashboard data and disconnecting. Tokens and app secrets live only in the secret store.
import { createHash, randomBytes } from 'node:crypto';
import { query, asMember, type DbConfig } from './db.ts';
import type { SecretStore } from './secrets.ts';
import { authUrl, GoogleError, type Google } from './google.ts';
import { GoogleAdsError, type GoogleAds } from './googleads.ts';
import { metaAuthUrl, MetaError, type Meta } from './meta.ts';
import { xAuthUrl, pkcePair, createX, XError, type X } from './x.ts';
import { linkedInAuthUrl, createLinkedIn, LinkedInError, type LinkedIn } from './linkedin.ts';
import { microsoftAuthUrl, MicrosoftAdsError, type MicrosoftAds } from './microsoftads.ts';
import { LinkedInAdsError, type LinkedInAds } from './linkedinads.ts';
import { PinterestAdsError, PINTEREST_AD_SCOPES, type PinterestAds } from './pinterestads.ts';
import { tiktokAuthUrl, TikTokAdsError, type TikTokAds } from './tiktokads.ts';
import { tiktokLoginUrl, createTikTok, TikTokError, type TikTok } from './tiktok.ts';
import { YouTubeError, type YouTube } from './youtube.ts';
import { createBluesky, BlueskyError, type Bluesky } from './bluesky.ts';
import { pinterestAuthUrl, createPinterest, PinterestError, type Pinterest } from './pinterest.ts';
import { threadsAuthUrl, createThreads, ThreadsError, type Threads } from './threads.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';

type Member = SignedIn & { workspace: Workspace };
export type Provider = 'google' | 'meta' | 'x' | 'linkedin' | 'microsoft' | 'tiktok' | 'tiktok_social' | 'threads' | 'bluesky' | 'pinterest';
export const PROVIDERS: Provider[] = ['google', 'meta', 'x', 'linkedin', 'microsoft', 'tiktok', 'tiktok_social', 'threads', 'bluesky', 'pinterest'];
const NAMES: Record<Provider, string> = { google: 'Google', meta: 'Meta', x: 'X', linkedin: 'LinkedIn', microsoft: 'Microsoft', tiktok: 'TikTok', tiktok_social: 'TikTok', threads: 'Threads', bluesky: 'Bluesky', pinterest: 'Pinterest' };
const sha = (t: string) => createHash('sha256').update(t).digest('hex');
const day = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86400000);
const dbMessage = (e: unknown, fallback: string) => {
  const m = String((e as { stderr?: string }).stderr ?? '').match(/ERROR:\s+(.*)/);
  return m ? m[1].trim() : fallback;
};
const providerError = (e: unknown) => e instanceof GoogleError || e instanceof GoogleAdsError || e instanceof MetaError || e instanceof XError || e instanceof LinkedInError || e instanceof MicrosoftAdsError || e instanceof TikTokAdsError || e instanceof LinkedInAdsError || e instanceof PinterestAdsError || e instanceof TikTokError || e instanceof YouTubeError || e instanceof ThreadsError || e instanceof BlueskyError || e instanceof PinterestError;

export interface ConnectionsConfig {
  db: DbConfig;
  secrets: SecretStore;
  google: Google;
  googleAds?: GoogleAds;
  meta: Meta;
  /** Ordix's own OAuth apps, used unless the agency brings its own. */
  googleApp?: { clientId: string; clientSecret: string };
  metaApp?: { clientId: string; clientSecret: string };
  xApp?: { clientId: string; clientSecret: string };
  linkedInApp?: { clientId: string; clientSecret: string };
  microsoftApp?: { clientId: string; clientSecret: string };
  microsoftAds?: MicrosoftAds;
  tiktokApp?: { clientId: string; clientSecret: string };
  tiktokAds?: TikTokAds;
  tiktokSocialApp?: { clientId: string; clientSecret: string };   // TikTok posting (065): Login Kit app, separate from TikTok Ads
  tiktok?: TikTok;
  youtube?: YouTube;   // YouTube posting (068): channels listed on the Google connection
  bluesky?: Bluesky;   // Bluesky posting (070): handle + app password, no developer app
  pinterest?: Pinterest; pinterestApp?: { clientId: string; clientSecret: string };   // Pinterest posting (073): PINTEREST_APP_ID / PINTEREST_APP_SECRET
  threads?: Threads; threadsApp?: { clientId: string; clientSecret: string };   // Threads posting (069): the Meta app's Threads app id and secret
  x?: X;
  linkedIn?: LinkedIn;
  linkedInAds?: LinkedInAds;   // LinkedIn Ads (064): only when Ordix's LinkedIn app has Advertising API access
  pinterestAds?: PinterestAds;   // Pinterest Ads (075): only when Ordix's Pinterest app has ads access (PINTEREST_ADS=1)
  publicUrl: string;   // e.g. https://app.ordixit.com
  now?: () => Date;
}

/** Whether a GA4 session source is an AI assistant (ChatGPT, Perplexity, Gemini, Copilot, Claude and others). */
export const isAiSource = (s: string) => /(^|\.)(chatgpt\.com|chat\.openai\.com|openai\.com|perplexity\.ai|gemini\.google\.com|bard\.google\.com|copilot\.microsoft\.com|claude\.ai|deepseek\.com|chat\.deepseek\.com|meta\.ai|grok\.com|you\.com|phind\.com|chat\.mistral\.ai)$|^(chatgpt|perplexity|gemini|copilot|claude)$/i.test(String(s ?? '').trim());

export function createConnections(o: ConnectionsConfig) {
  const now = o.now ?? (() => new Date());
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const redirectUri = (p: Provider) => `${o.publicUrl.replace(/\/$/, '')}/oauth/${p}/callback`;
  const tokens = new Map<string, { token: string; until: number }>();
  const cache = new Map<string, { data: unknown; until: number }>();
  const x = o.x ?? createX();
  const li = o.linkedIn ?? createLinkedIn();
  const tt = o.tiktok ?? createTikTok();
  const th = o.threads ?? createThreads();
  const bs = o.bluesky ?? createBluesky();
  const pi = o.pinterest ?? createPinterest();
  const bsSessions = new Map<string, { server: string; did: string; handle: string; accessJwt: string; until: number }>();
  const refreshing = new Map<string, Promise<string>>();   // X refresh tokens rotate: one refresh per connection at a time

  /** The agency's own app for a provider if it has one, else Ordix's. */
  function appFor(agencyId: string, p: Provider) {
    const own = q<{ clientId: string; secretRef: string } | null>(
      `SELECT json_build_object('clientId', app_client_id, 'secretRef', secret_ref) FROM oauth_apps WHERE agency_id = :'a'::uuid AND provider = :'p';`, { a: agencyId, p });
    if (own) return { clientId: own.clientId, clientSecret: o.secrets.get(own.secretRef), redirectUri: redirectUri(p), viaAgency: true };
    const ours = p === 'google' ? o.googleApp : p === 'meta' ? o.metaApp : p === 'x' ? o.xApp : p === 'microsoft' ? o.microsoftApp : p === 'tiktok' ? o.tiktokApp : p === 'tiktok_social' ? o.tiktokSocialApp : p === 'threads' ? o.threadsApp : p === 'pinterest' ? o.pinterestApp : o.linkedInApp;
    if (!ours) throw new AuthError(503, `${NAMES[p]} connections aren’t set up yet`);
    return { ...ours, redirectUri: redirectUri(p), viaAgency: false };
  }

  function markReconnect(connectionId: string) {
    q(`BEGIN; SELECT set_config('app.actor', 'system:token-check', true) \\g /dev/null
      UPDATE connections SET status = 'needs_reconnect' WHERE id = :'c'::uuid AND status = 'connected'; SELECT 'null'::json; COMMIT;`, { c: connectionId });
  }

  /** Step 1: a signed-in member asks to connect a client's account; returns where to send their browser. */
  function start(m: Member, clientId: string, p: Provider): string {
    if (p === 'microsoft' && !o.microsoftAds?.configured) throw new AuthError(503, 'Microsoft Advertising isn’t set up on this server yet (it needs a developer token)');
    const state = randomBytes(24).toString('base64url');
    try { asMember(o.db, m.workspace.membershipId, m.email, `SELECT begin_connection(:'c'::uuid, :'p', :'s'); SELECT 'null'::json;`, { c: clientId, p, s: sha(state) }); }
    catch (e) { throw new AuthError(403, dbMessage(e, 'You can’t connect accounts for this client')); }
    const agencyId = q<string>(`SELECT to_json(agency_id) FROM memberships WHERE id = :'m'::uuid;`, { m: m.workspace.membershipId });
    const app = appFor(agencyId, p);
    if (p === 'x') {
      const pk = pkcePair();
      q(`UPDATE oauth_states SET pkce_verifier = :'v' WHERE state_sha256 = :'s' AND used_at IS NULL; SELECT 'null'::json;`, { v: pk.verifier, s: sha(state) });
      return xAuthUrl(app, state, pk.challenge);
    }
    if (p === 'linkedin') return linkedInAuthUrl(app, state, !!o.linkedInAds);
    if (p === 'microsoft') return microsoftAuthUrl(app, state);
    if (p === 'tiktok') return tiktokAuthUrl(app, state);
    if (p === 'tiktok_social') return tiktokLoginUrl(app, state);
    if (p === 'threads') return threadsAuthUrl(app, state);
    if (p === 'pinterest') return pinterestAuthUrl(app, state, !!o.pinterestAds);
    return p === 'google' ? authUrl(app, state) : metaAuthUrl(app, state, o.meta.version);
  }

  /** Step 2: the provider sends the browser back. Returns the client id to show. */
  async function finish(p: Provider, signedIn: SignedIn | null, params: URLSearchParams): Promise<string> {
    let s: { membershipId: string; clientId: string; agencyId: string; personId: string; provider: Provider; verifier: string | null };
    try { s = q(`SELECT consume_oauth_state(:'s');`, { s: sha(params.get('state') ?? '') }); }
    catch (e) { throw new AuthError(400, dbMessage(e, 'This sign-in link has expired. Start again.')); }
    if (s.provider !== p) throw new AuthError(400, 'This sign-in link is for a different service. Start again.');
    // The browser coming back must belong to the person who started, so a link can't be replayed into someone else's session.
    if (!signedIn || signedIn.personId !== s.personId) throw new AuthError(403, 'Sign in as the person who started connecting, then try again.');
    if (params.get('error')) throw new AuthError(400, /denied/.test(params.get('error') ?? '') ? `${NAMES[p]} access wasn’t granted.` : `${NAMES[p]} didn’t complete the sign-in.`);
    const app = p === 'bluesky' ? { clientId: '', clientSecret: '', redirectUri: '', viaAgency: false } : appFor(s.agencyId, p);
    const code = params.get('code') ?? params.get('auth_code') ?? '';   // TikTok calls it auth_code

    let secret: string, access: string, ttl: number, email: string | null, scopes: string[], expiresAt: string | null = null;
    let xUser: { id: string; username: string; name: string } | null = null;
    let liPages: { id: string; label: string }[] = [];
    let ttAccounts: { id: string; label: string }[] = [];
    let liAds: { id: string; label: string }[] = [], piAds: { id: string; label: string }[] = [];
    let ttUser: { id: string; name: string } | null = null;
    let thUser: { id: string; username: string } | null = null;
    let bsUser: { did: string; handle: string } | null = null;
    let piBoards: { id: string; label: string }[] = [];
    try {
      if (p === 'google') {
        const t = await o.google.exchangeCode(app, code);
        secret = JSON.stringify({ refreshToken: t.refreshToken }); access = t.accessToken; ttl = t.expiresIn; email = t.email; scopes = t.scopes;
      } else if (p === 'x') {
        if (!s.verifier) throw new Error('This sign-in link has expired. Start again.');
        const t = await x.exchangeCode(app, code, s.verifier);
        xUser = t.user;
        secret = JSON.stringify({ refreshToken: t.refreshToken }); access = t.accessToken; ttl = t.expiresIn; email = `@${t.user.username}`; scopes = t.scopes;
      } else if (p === 'microsoft') {
        const t = await o.microsoftAds!.exchangeCode(app, code);
        if (!t.refreshToken) throw new Error('Microsoft didn’t allow staying signed in. Connect again and accept.');
        secret = JSON.stringify({ refreshToken: t.refreshToken }); access = t.accessToken; ttl = t.expiresIn; email = t.email; scopes = t.scopes;
      } else if (p === 'tiktok_social') {
        const t = await tt.exchangeCode(app, code);
        ttUser = t.user;
        secret = JSON.stringify({ refreshToken: t.refreshToken }); access = t.accessToken; ttl = t.expiresIn; scopes = t.scopes; email = `TikTok: ${t.user.name}`.slice(0, 200);
      } else if (p === 'bluesky') {
        // No OAuth: the handle and app password come straight from the form (connectBluesky). The app password is
        // kept so a lapsed session can sign in again; the refresh token rotates on every use.
        const id = params.get('identifier') ?? '', pw = params.get('password') ?? '';
        const t = await bs.signIn(id, pw);
        bsUser = { did: t.did, handle: t.handle };
        secret = JSON.stringify({ server: t.server, did: t.did, handle: t.handle, refreshJwt: t.refreshJwt, identifier: id.trim().replace(/^@/, ''), appPassword: pw.trim() });
        access = t.accessJwt; ttl = 5400; scopes = []; email = `Bluesky: @${t.handle}`.slice(0, 200);
        bsSessions.set('pending', { server: t.server, did: t.did, handle: t.handle, accessJwt: t.accessJwt, until: Date.now() + 5400_000 });
      } else if (p === 'pinterest') {
        // Pinterest access tokens last about 30 days; the refresh token (about a year) gets new ones (accessToken).
        const t = await pi.exchangeCode(app, code);
        piBoards = await pi.boards(t.accessToken);
        if (!piBoards.length) throw new Error('This Pinterest account has no boards. Make a board in Pinterest, then connect again.');
        expiresAt = new Date(now().getTime() + t.expiresIn * 1000).toISOString();
        const refreshExpiresAt = t.refreshToken && t.refreshExpiresIn ? new Date(now().getTime() + t.refreshExpiresIn * 1000).toISOString() : null;
        secret = JSON.stringify({ accessToken: t.accessToken, expiresAt, refreshToken: t.refreshToken, refreshExpiresAt });
        access = t.accessToken; ttl = t.expiresIn; scopes = ['boards:read', 'pins:read', 'pins:write', 'user_accounts:read'];
        // Ad accounts only when ads are on; a person without any (or who didn't allow ads) still connects for posting.
        if (o.pinterestAds) { piAds = await o.pinterestAds.accounts(t.accessToken).catch(() => []); if (piAds.length) scopes.push(...PINTEREST_AD_SCOPES); }
        email = `Pinterest: ${t.user.username}`.slice(0, 200);
      } else if (p === 'threads') {
        // Threads tokens last 60 days and are refreshed before they lapse (accessToken).
        const t = await th.exchangeCode(app, code);
        thUser = t.user;
        expiresAt = new Date(now().getTime() + t.expiresIn * 1000).toISOString();
        secret = JSON.stringify({ accessToken: t.accessToken, expiresAt, issuedAt: now().toISOString() }); access = t.accessToken; ttl = 3600; scopes = ['threads_basic', 'threads_content_publish', 'threads_manage_insights'];
        email = `Threads: @${t.user.username}`.slice(0, 200);
      } else if (p === 'tiktok') {
        // TikTok's advertiser tokens don't expire; they last until the advertiser removes the app.
        const t = await o.tiktokAds!.exchangeCode(app, code);
        ttAccounts = await o.tiktokAds!.accounts(app, t.accessToken).catch(() => []);
        secret = JSON.stringify({ accessToken: t.accessToken }); access = t.accessToken; ttl = 3600; scopes = t.scopes;
        email = ttAccounts.length ? `TikTok: ${ttAccounts.map(x => x.label.replace(/ \(.*$/, '')).sort().join(', ')}`.slice(0, 200) : 'TikTok';
      } else if (p === 'linkedin') {
        const t = await li.exchangeCode(app, code);
        liPages = await li.pages(t.accessToken);
        if (o.linkedInAds && t.scopes.includes('rw_ads')) liAds = await o.linkedInAds.accounts(t.accessToken).catch(() => []);
        if (!liPages.length) throw new Error('This LinkedIn login isn’t an admin of any company page. Connect with a page admin’s login.');
        expiresAt = new Date(now().getTime() + t.expiresIn * 1000).toISOString();
        const refreshExpiresAt = t.refreshToken && t.refreshExpiresIn ? new Date(now().getTime() + t.refreshExpiresIn * 1000).toISOString() : null;
        secret = JSON.stringify({ accessToken: t.accessToken, expiresAt, refreshToken: t.refreshToken, refreshExpiresAt });
        access = t.accessToken; ttl = t.expiresIn; scopes = t.scopes;
        email = `LinkedIn: ${liPages.map(x => x.label).sort().join(', ')}`.slice(0, 200);
      } else {
        const t = await o.meta.exchangeCode(app, code);
        expiresAt = new Date(now().getTime() + t.expiresIn * 1000).toISOString();
        secret = JSON.stringify({ accessToken: t.accessToken, expiresAt }); access = t.accessToken; ttl = t.expiresIn; email = t.email; scopes = t.scopes;
      }
    } catch (e) { throw new AuthError(400, (e as Error).message); }

    const tokenRef = o.secrets.put(secret);
    let connectionId: string;
    try {
      connectionId = q<string>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
        INSERT INTO connections (agency_id, client_id, provider, account_email, scopes, token_ref, via_agency_app, connected_by, token_expires_at)
          VALUES (:'a'::uuid, :'c'::uuid, :'p', nullif(:'email', ''), coalesce(string_to_array(nullif(:'scopes', ''), ' '), '{}'), :'ref', :'via'::boolean, :'actor', nullif(:'exp', '')::timestamptz)
          RETURNING to_json(id); COMMIT;`,
        { actor: signedIn.email, a: s.agencyId, c: s.clientId, p, email: email ?? '', scopes: scopes.join(' '), ref: tokenRef, via: String(app.viaAgency), exp: expiresAt ?? '' });
    } catch (e) { o.secrets.delete(tokenRef); throw e; }
    tokens.set(connectionId, { token: access, until: Date.now() + Math.min(ttl - 120, 3600) * 1000 });
    if (p === 'bluesky') { bsSessions.set(connectionId, bsSessions.get('pending')!); bsSessions.delete('pending'); }

    const rows = p === 'x' ? [{ id: xUser!.id, label: `@${xUser!.username}`, kind: 'x_account' }]
      : p === 'linkedin' ? [...liPages.map(x => ({ ...x, kind: 'linkedin_page' })), ...liAds.map(x => ({ ...x, kind: 'linkedin_ad_account' }))]
      : p === 'tiktok_social' ? [{ id: ttUser!.id, label: ttUser!.name, kind: 'tiktok_account' }]
      : p === 'bluesky' ? [{ id: bsUser!.did, label: `@${bsUser!.handle}`, kind: 'bluesky_account' }]
      : p === 'threads' ? [{ id: thUser!.id, label: `@${thUser!.username}`, kind: 'threads_account' }]
      : p === 'pinterest' ? [...piBoards.map(x => ({ ...x, kind: 'pinterest_board' })), ...piAds.map(x => ({ ...x, kind: 'pinterest_ad_account' }))]
      : p === 'tiktok' ? ttAccounts.map(x => ({ ...x, kind: 'tiktok_ad_account' }))
      : p === 'microsoft' ? (await o.microsoftAds!.accounts(access).catch(() => [])).map(x => ({ ...x, kind: 'microsoft_ads_account' }))
      : p === 'google'
      ? (await Promise.all([o.google.searchConsoleSites(access).catch(() => []), o.google.analyticsProperties(access).catch(() => []), o.google.gbpLocations(access).catch(() => []),
            o.googleAds && scopes.includes('https://www.googleapis.com/auth/adwords') ? o.googleAds.accounts(access).catch(() => []) : Promise.resolve([]),
            o.youtube && scopes.includes('https://www.googleapis.com/auth/youtube.readonly') ? o.youtube.channels(access).catch(() => []) : Promise.resolve([])]))
          .flatMap((list, i) => list.map(x => ({ ...x, kind: ['search_console_site', 'ga4_property', 'gbp_location', 'google_ads_account', 'youtube_channel'][i] })))
      : (await Promise.all([o.meta.adAccounts(access).catch(() => []), o.meta.pages(access).catch(() => [])]))
          .flatMap((list, i) => list.map(x => ({ ...x, kind: i === 0 ? 'meta_ad_account' : 'meta_page' })));
    // Store what came back, replace any earlier connection of the same login for this client (keeping its
    // dashboard choices), then select the only one of a kind when the client still has none selected.
    const replaced = q<string[]>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
        INSERT INTO connection_properties (connection_id, agency_id, client_id, kind, external_id, label)
          SELECT :'conn'::uuid, :'a'::uuid, :'c'::uuid, r->>'kind', r->>'id', r->>'label' FROM jsonb_array_elements(:'rows'::jsonb) r
          ON CONFLICT DO NOTHING;
        CREATE TEMP TABLE replaced ON COMMIT DROP AS SELECT supersede_connections(:'conn'::uuid) AS refs;
        UPDATE connection_properties p SET selected = true WHERE p.connection_id = :'conn'::uuid
          AND (SELECT count(*) FROM connection_properties x WHERE x.connection_id = p.connection_id AND x.kind = p.kind) = 1
          AND NOT EXISTS (SELECT 1 FROM connection_properties y WHERE y.client_id = p.client_id AND y.kind = p.kind AND y.selected);
        SELECT to_json(refs) FROM replaced; COMMIT;`, { actor: signedIn.email, conn: connectionId, a: s.agencyId, c: s.clientId, rows: JSON.stringify(rows) });
    // The replaced tokens are only deleted here, never revoked: revoking would cut off the new connection too.
    for (const ref of replaced ?? []) { try { o.secrets.delete(ref); } catch { /* already gone */ } }
    cache.clear();
    return s.clientId;
  }

  /** A usable access token. Google: refreshed when needed. Meta: the long-lived token until it expires. */
  async function accessToken(connectionId: string): Promise<string> {
    const hit = tokens.get(connectionId);
    if (hit && hit.until > Date.now()) return hit.token;
    const c = q<{ ref: string | null; agencyId: string; status: string; provider: Provider } | null>(
      `SELECT json_build_object('ref', token_ref, 'agencyId', agency_id, 'status', status, 'provider', provider) FROM connections WHERE id = :'c'::uuid;`, { c: connectionId });
    if (!c || !c.ref || c.status !== 'connected') throw new AuthError(409, 'Reconnect this account');
    const stored = JSON.parse(o.secrets.get(c.ref));
    if (c.provider === 'meta') {
      if (Date.parse(stored.expiresAt) <= now().getTime()) { markReconnect(connectionId); throw new MetaError(401, 'Meta sign-in expired. Reconnect the account.', true); }
      tokens.set(connectionId, { token: stored.accessToken, until: Math.min(Date.parse(stored.expiresAt), Date.now() + 3600_000) });
      return stored.accessToken;
    }
    if (c.provider === 'bluesky') return (await blueskySession(connectionId)).accessJwt;
    if (c.provider === 'threads') {
      const exp = Date.parse(stored.expiresAt), t = now().getTime();
      if (exp <= t) { markReconnect(connectionId); throw new ThreadsError(401, 'Threads sign-in expired. Reconnect Threads.', true); }
      // Inside the last 10 days, and once the token is a day old, trade it for another 60 days.
      if (exp - t < 10 * 86400_000 && t - Date.parse(stored.issuedAt ?? 0) > 86400_000) {
        const busy = refreshing.get(connectionId);
        if (busy) return busy;
        const run = (async () => {
          try {
            const r = await th.refresh(stored.accessToken);
            const expiresAt = new Date(now().getTime() + r.expiresIn * 1000).toISOString();
            const ref = o.secrets.put(JSON.stringify({ accessToken: r.accessToken, expiresAt, issuedAt: now().toISOString() }));
            const swapped = q<boolean>(`BEGIN; SELECT set_config('app.actor', 'system:token-refresh', true) \\g /dev/null
              UPDATE connections SET token_ref = :'new', token_expires_at = :'exp'::timestamptz WHERE id = :'c'::uuid AND token_ref = :'old' AND status = 'connected' RETURNING to_json(true); COMMIT;`,
              { new: ref, exp: expiresAt, c: connectionId, old: c.ref! });
            if (swapped) o.secrets.delete(c.ref!); else o.secrets.delete(ref);
            tokens.set(connectionId, { token: r.accessToken, until: Date.now() + 3600_000 });
            return r.accessToken;
          } catch (e) {
            if (e instanceof ThreadsError && e.reconnect) markReconnect(connectionId);
            throw e;
          } finally { refreshing.delete(connectionId); }
        })();
        refreshing.set(connectionId, run);
        return run;
      }
      tokens.set(connectionId, { token: stored.accessToken, until: Math.min(exp, Date.now() + 3600_000) });
      return stored.accessToken;
    }
    if (c.provider === 'tiktok') {
      tokens.set(connectionId, { token: stored.accessToken, until: Date.now() + 3600_000 });
      return stored.accessToken;
    }
    if (c.provider === 'pinterest') {
      if (Date.parse(stored.expiresAt) > now().getTime() + 600_000) {
        tokens.set(connectionId, { token: stored.accessToken, until: Math.min(Date.parse(stored.expiresAt) - 600_000, Date.now() + 3600_000) });
        return stored.accessToken;
      }
      if (!stored.refreshToken || (stored.refreshExpiresAt && Date.parse(stored.refreshExpiresAt) <= now().getTime())) {
        markReconnect(connectionId); throw new PinterestError(401, 'Pinterest sign-in expired. Reconnect Pinterest.', true);
      }
      const busy = refreshing.get(connectionId);
      if (busy) return busy;
      const run = (async () => {
        try {
          const r = await pi.refresh(appFor(c.agencyId, 'pinterest'), stored.refreshToken);
          const expiresAt = new Date(now().getTime() + r.expiresIn * 1000).toISOString();
          const ref = o.secrets.put(JSON.stringify({ accessToken: r.accessToken, expiresAt, refreshToken: r.refreshToken ?? stored.refreshToken,
            refreshExpiresAt: r.refreshToken && r.refreshExpiresIn ? new Date(now().getTime() + r.refreshExpiresIn * 1000).toISOString() : stored.refreshExpiresAt ?? null }));
          const swapped = q<boolean>(`BEGIN; SELECT set_config('app.actor', 'system:token-refresh', true) \\g /dev/null
            UPDATE connections SET token_ref = :'new', token_expires_at = :'exp'::timestamptz WHERE id = :'c'::uuid AND token_ref = :'old' AND status = 'connected' RETURNING to_json(true); COMMIT;`,
            { new: ref, exp: expiresAt, c: connectionId, old: c.ref! });
          if (swapped) o.secrets.delete(c.ref!); else o.secrets.delete(ref);
          tokens.set(connectionId, { token: r.accessToken, until: Date.now() + 3600_000 });
          return r.accessToken;
        } catch (e) {
          if (e instanceof PinterestError && e.reconnect) markReconnect(connectionId);
          throw e;
        } finally { refreshing.delete(connectionId); }
      })();
      refreshing.set(connectionId, run);
      return run;
    }
    if (c.provider === 'linkedin') {
      if (Date.parse(stored.expiresAt) > now().getTime() + 600_000) {
        tokens.set(connectionId, { token: stored.accessToken, until: Math.min(Date.parse(stored.expiresAt) - 600_000, Date.now() + 3600_000) });
        return stored.accessToken;
      }
      // Only some LinkedIn apps get refresh tokens; without one (or once it lapses) the account must be reconnected.
      if (!stored.refreshToken || (stored.refreshExpiresAt && Date.parse(stored.refreshExpiresAt) <= now().getTime())) {
        markReconnect(connectionId); throw new LinkedInError(401, 'LinkedIn sign-in expired. Reconnect LinkedIn.', true);
      }
      try {
        const r = await li.refresh(appFor(c.agencyId, 'linkedin'), stored.refreshToken);
        const expiresAt = new Date(now().getTime() + r.expiresIn * 1000).toISOString();
        const ref = o.secrets.put(JSON.stringify({ accessToken: r.accessToken, expiresAt, refreshToken: r.refreshToken ?? stored.refreshToken,
          refreshExpiresAt: r.refreshToken && r.refreshExpiresIn ? new Date(now().getTime() + r.refreshExpiresIn * 1000).toISOString() : stored.refreshExpiresAt ?? null }));
        const swapped = q<boolean>(`BEGIN; SELECT set_config('app.actor', 'system:token-refresh', true) \\g /dev/null
          UPDATE connections SET token_ref = :'new', token_expires_at = :'exp'::timestamptz WHERE id = :'c'::uuid AND token_ref = :'old' AND status = 'connected' RETURNING to_json(true); COMMIT;`,
          { new: ref, exp: expiresAt, c: connectionId, old: c.ref });
        if (swapped) o.secrets.delete(c.ref); else o.secrets.delete(ref);
        tokens.set(connectionId, { token: r.accessToken, until: Date.now() + 3600_000 });
        return r.accessToken;
      } catch (e) {
        if (e instanceof LinkedInError && e.reconnect) markReconnect(connectionId);
        throw e;
      }
    }
    if (c.provider === 'microsoft') {
      const busy = refreshing.get(connectionId);
      if (busy) return busy;
      const run = (async () => {
        try {
          const r = await o.microsoftAds!.refresh(appFor(c.agencyId, 'microsoft'), stored.refreshToken);
          // Microsoft hands out a new refresh token each time; keep the newest.
          if (r.refreshToken && r.refreshToken !== stored.refreshToken) {
            const ref = o.secrets.put(JSON.stringify({ refreshToken: r.refreshToken }));
            const swapped = q<boolean>(`BEGIN; SELECT set_config('app.actor', 'system:token-refresh', true) \\g /dev/null
              UPDATE connections SET token_ref = :'new' WHERE id = :'c'::uuid AND token_ref = :'old' AND status = 'connected' RETURNING to_json(true); COMMIT;`,
              { new: ref, c: connectionId, old: c.ref! });
            if (swapped) o.secrets.delete(c.ref!); else o.secrets.delete(ref);
          }
          tokens.set(connectionId, { token: r.accessToken, until: Date.now() + (Math.min(r.expiresIn, 3600) - 120) * 1000 });
          return r.accessToken;
        } catch (e) {
          if (e instanceof MicrosoftAdsError && e.reconnect) markReconnect(connectionId);
          throw e;
        } finally { refreshing.delete(connectionId); }
      })();
      refreshing.set(connectionId, run);
      return run;
    }
    if (c.provider === 'tiktok_social') {
      const busy = refreshing.get(connectionId);
      if (busy) return busy;
      const run = (async () => {
        try {
          const r = await tt.refresh(appFor(c.agencyId, 'tiktok_social'), stored.refreshToken);
          // TikTok refresh tokens rotate too: store the new one before anything else.
          if (r.refreshToken && r.refreshToken !== stored.refreshToken) {
            const ref = o.secrets.put(JSON.stringify({ refreshToken: r.refreshToken }));
            const swapped = q<boolean>(`BEGIN; SELECT set_config('app.actor', 'system:token-refresh', true) \\g /dev/null
              UPDATE connections SET token_ref = :'new' WHERE id = :'c'::uuid AND token_ref = :'old' AND status = 'connected' RETURNING to_json(true); COMMIT;`,
              { new: ref, c: connectionId, old: c.ref! });
            if (swapped) o.secrets.delete(c.ref!); else o.secrets.delete(ref);
          }
          tokens.set(connectionId, { token: r.accessToken, until: Date.now() + (Math.min(r.expiresIn, 7200) - 120) * 1000 });
          return r.accessToken;
        } catch (e) {
          if (e instanceof TikTokError && e.reconnect) markReconnect(connectionId);
          throw e;
        } finally { refreshing.delete(connectionId); }
      })();
      refreshing.set(connectionId, run);
      return run;
    }
    if (c.provider === 'x') {
      const busy = refreshing.get(connectionId);
      if (busy) return busy;
      const run = (async () => {
        try {
          const r = await x.refresh(appFor(c.agencyId, 'x'), stored.refreshToken);
          // The old refresh token stops working now, so the new one replaces it before anything else happens.
          if (r.refreshToken) {
            const ref = o.secrets.put(JSON.stringify({ refreshToken: r.refreshToken }));
            const swapped = q<boolean>(`BEGIN; SELECT set_config('app.actor', 'system:token-refresh', true) \\g /dev/null
              UPDATE connections SET token_ref = :'new' WHERE id = :'c'::uuid AND token_ref = :'old' AND status = 'connected' RETURNING to_json(true); COMMIT;`,
              { new: ref, c: connectionId, old: c.ref! });
            if (swapped) o.secrets.delete(c.ref!); else o.secrets.delete(ref);
          }
          tokens.set(connectionId, { token: r.accessToken, until: Date.now() + (Math.min(r.expiresIn, 7200) - 120) * 1000 });
          return r.accessToken;
        } catch (e) {
          if (e instanceof XError && e.reconnect) markReconnect(connectionId);
          throw e;
        } finally { refreshing.delete(connectionId); }
      })();
      refreshing.set(connectionId, run);
      return run;
    }
    try {
      const r = await o.google.refresh(appFor(c.agencyId, 'google'), stored.refreshToken);
      tokens.set(connectionId, { token: r.accessToken, until: Date.now() + (r.expiresIn - 120) * 1000 });
      return r.accessToken;
    } catch (e) {
      if (e instanceof GoogleError && e.reconnect) markReconnect(connectionId);
      throw e;
    }
  }

  /** Connections and properties a member can see for a client. */
  function list(m: Member, clientId: string) {
    return asMember(o.db, m.workspace.membershipId, m.email, `
      SELECT coalesce(json_agg(json_build_object('id', c.id, 'provider', c.provider, 'account', c.account_email, 'status', c.status,
        'connectedBy', c.connected_by, 'connectedAt', c.connected_at, 'agencyApp', c.via_agency_app, 'expiresAt', c.token_expires_at,
        'properties', (SELECT coalesce(json_agg(json_build_object('id', p.id, 'kind', p.kind, 'label', p.label, 'selected', p.selected) ORDER BY p.kind, p.label), '[]')
                       FROM connection_properties p WHERE p.connection_id = c.id)) ORDER BY c.provider, c.connected_at DESC), '[]')
      FROM connections c WHERE c.client_id = :'c'::uuid AND c.status <> 'disconnected';`, { c: clientId });
  }

  function selectProperty(m: Member, propertyId: string): void {
    try { asMember(o.db, m.workspace.membershipId, m.email, `SELECT select_property(:'p'::uuid); SELECT 'null'::json;`, { p: propertyId }); }
    catch (e) { throw new AuthError(403, dbMessage(e, 'You can’t change this')); }
    cache.clear();
  }

  /** Connects a client's Bluesky account from its handle and an app password (no redirect). */
  async function connectBluesky(m: Member, clientId: string, b: Record<string, unknown>): Promise<string> {
    const state = randomBytes(24).toString('base64url');
    try { asMember(o.db, m.workspace.membershipId, m.email, `SELECT begin_connection(:'c'::uuid, 'bluesky', :'s'); SELECT 'null'::json;`, { c: clientId, s: sha(state) }); }
    catch (e) { throw new AuthError(403, dbMessage(e, 'You can’t connect accounts for this client')); }
    return finish('bluesky', m, new URLSearchParams({ state, identifier: String(b.handle ?? '').slice(0, 300), password: String(b.app_password ?? '').slice(0, 200) }));
  }

  /** The Bluesky account's server, DID, handle and a current access token: refreshed with the rotating refresh
   *  token, or signed in again with the stored app password when the session has lapsed. */
  async function blueskySession(connectionId: string) {
    const hit = bsSessions.get(connectionId);
    if (hit && hit.until > Date.now()) return hit;
    const busy = refreshing.get(connectionId);
    if (busy) { await busy; return bsSessions.get(connectionId)!; }
    const run = (async () => {
      const c = q<{ ref: string | null; status: string } | null>(`SELECT json_build_object('ref', token_ref, 'status', status) FROM connections WHERE id = :'c'::uuid AND provider = 'bluesky';`, { c: connectionId });
      if (!c || !c.ref || c.status !== 'connected') throw new AuthError(409, 'Reconnect Bluesky');
      const stored = JSON.parse(o.secrets.get(c.ref));
      let t;
      try { t = await bs.refresh(stored.server, stored.refreshJwt); }
      catch (e) {
        if (!(e instanceof BlueskyError) || !e.reconnect) throw e;
        try { t = await bs.signIn(stored.identifier, stored.appPassword); }
        catch (e2) { if (e2 instanceof BlueskyError && (e2.status === 401 || e2.status === 400)) { markReconnect(connectionId); throw new BlueskyError(401, 'Bluesky no longer accepts this app password. Reconnect Bluesky.', true); } throw e2; }
      }
      const ref = o.secrets.put(JSON.stringify({ ...stored, server: t.server, handle: t.handle, refreshJwt: t.refreshJwt }));
      const swapped = q<boolean>(`BEGIN; SELECT set_config('app.actor', 'system:token-refresh', true) \\g /dev/null
        UPDATE connections SET token_ref = :'new' WHERE id = :'c'::uuid AND token_ref = :'old' AND status = 'connected' RETURNING to_json(true); COMMIT;`,
        { new: ref, c: connectionId, old: c.ref });
      if (swapped) o.secrets.delete(c.ref); else o.secrets.delete(ref);
      bsSessions.set(connectionId, { server: t.server, did: t.did, handle: t.handle, accessJwt: t.accessJwt, until: Date.now() + 5400_000 });
      return t.accessJwt;
    })();
    refreshing.set(connectionId, run);
    try { await run; } finally { refreshing.delete(connectionId); }
    return bsSessions.get(connectionId)!;
  }

  async function disconnect(m: Member, connectionId: string): Promise<void> {
    const provider = q<Provider | null>(`SELECT to_json(provider) FROM connections WHERE id = :'c'::uuid;`, { c: connectionId });
    let ref: string | null;
    try { ref = asMember<string | null>(o.db, m.workspace.membershipId, m.email, `SELECT to_json(disconnect_connection(:'c'::uuid));`, { c: connectionId }); }
    catch (e) { throw new AuthError(/not found/i.test(dbMessage(e, '')) ? 404 : 403, dbMessage(e, 'You can’t disconnect this account')); }
    tokens.delete(connectionId); cache.clear();
    if (!ref) return;
    // Revoking ends the provider's whole grant for that login and app, so skip it while another open
    // connection (this or another client) still uses the same login; the local token is deleted either way.
    const shared = q<boolean>(`SELECT to_json(grant_shared(:'c'::uuid));`, { c: connectionId });
    if (shared) { o.secrets.delete(ref); return; }
    try {
      const stored = JSON.parse(o.secrets.get(ref));
      if (provider === 'meta') await o.meta.revoke(stored.accessToken);
      else if (provider === 'linkedin') await li.revoke(appFor(q<string>(`SELECT to_json(agency_id) FROM connections WHERE id = :'c'::uuid;`, { c: connectionId }), 'linkedin'), stored.accessToken);
      else if (provider === 'bluesky') { /* the person deletes the app password in Bluesky, Settings, Privacy and security, App passwords */ }
      else if (provider === 'pinterest') { /* the person removes the app in Pinterest, Settings, Security and logins, Apps */ }
      else if (provider === 'threads') { /* Threads has no revoke call; the person removes the app in Threads, Settings, Account, Website permissions */ }
      else if (provider === 'tiktok' || provider === 'tiktok_social') { /* TikTok has no revoke call; the advertiser removes the app in TikTok Ads Manager */ }
      else if (provider === 'microsoft') { /* Microsoft has no revoke call; the person removes the app in their Microsoft account */ }
      else if (provider === 'x') await x.revoke(appFor(q<string>(`SELECT to_json(agency_id) FROM connections WHERE id = :'c'::uuid;`, { c: connectionId }), 'x'), stored.refreshToken);
      else await o.google.revoke(stored.refreshToken);
    } catch { /* the token is deleted either way */ }
    o.secrets.delete(ref);
  }

  /** The selected property of a kind for a client (any status but disconnected). */
  function selected(clientId: string, kinds: string[]) {
    return q<{ kind: string; ext: string; label: string; conn: string; status: string }[]>(`
      SELECT coalesce(json_agg(json_build_object('kind', p.kind, 'ext', p.external_id, 'label', p.label, 'conn', c.id, 'status', c.status)), '[]')
      FROM connection_properties p JOIN connections c ON c.id = p.connection_id
      WHERE p.client_id = :'c'::uuid AND p.selected AND c.status <> 'disconnected' AND p.kind = ANY (string_to_array(:'k', ','));`, { c: clientId, k: kinds.join(',') });
  }
  function allowed(m: Member, clientId: string, area: string) {
    const ok = asMember<boolean>(o.db, m.workspace.membershipId, m.email, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can(:'a', 'view'));`, { c: clientId, a: area });
    if (!ok) throw new AuthError(403, 'Your role doesn’t include this area for this client');
  }
  async function cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    if (hit && hit.until > Date.now()) return hit.data as T;
    const data = await fn();
    cache.set(key, { data, until: Date.now() + 30 * 60_000 });
    return data;
  }

  /** The SEO tab: Search Console clicks by week, totals, top queries and pages, plus Analytics totals. */
  async function seo(m: Member, clientId: string) { allowed(m, clientId, 'seo'); return seoData(clientId); }
  /** The same without a signed-in person (scheduled reports; the caller checks access). */
  async function seoData(clientId: string): Promise<Record<string, any>> {
    const sel = selected(clientId, ['search_console_site', 'ga4_property']);
    const site = sel.find(x => x.kind === 'search_console_site'), ga = sel.find(x => x.kind === 'ga4_property');
    if (!site && !ga) return { connected: false };
    try {
      return await cached(`seo|${clientId}|${site?.ext}|${ga?.ext}`, async () => {
        const end = addDays(now(), -3);            // Search Console data settles after about 3 days
        const out: Record<string, unknown> = { connected: true, site: site?.label ?? null, property: ga?.label ?? null, through: day(end) };
        if (site) {
          if (site.status !== 'connected') throw new GoogleError(409, 'Reconnect this Google account', true);
          const token = await accessToken(site.conn);
          const range = (from: number, to: number) => ({ startDate: day(addDays(end, from)), endDate: day(addDays(end, to)) });
          const [daily, queries, pages] = await Promise.all([
            o.google.searchAnalytics(token, site.ext, { ...range(-83, 0), dimensions: ['date'], rowLimit: 100 }),
            o.google.searchAnalytics(token, site.ext, { ...range(-27, 0), dimensions: ['query'], rowLimit: 10 }),
            o.google.searchAnalytics(token, site.ext, { ...range(-27, 0), dimensions: ['page'], rowLimit: 10 }),
          ]);
          const weeks = Array.from({ length: 12 }, (_, i) => ({ weekEnding: day(addDays(end, -7 * (11 - i))), clicks: 0, impressions: 0 }));
          for (const r of daily) {
            const back = Math.floor((Date.parse(day(end)) - Date.parse(r.keys[0])) / 86400000 / 7);
            const w = weeks[11 - back];
            if (w) { w.clicks += r.clicks; w.impressions += r.impressions; }
          }
          const inRange = (from: number, to: number) => daily.filter(r => { const d = Date.parse(r.keys[0]); return d >= Date.parse(day(addDays(end, from))) && d <= Date.parse(day(addDays(end, to))); });
          const cur = inRange(-27, 0), prev = inRange(-55, -28);
          const impressions = cur.reduce((a, r) => a + r.impressions, 0);
          out.weeks = weeks;
          out.totals = { clicks: cur.reduce((a, r) => a + r.clicks, 0), clicksPrev: prev.reduce((a, r) => a + r.clicks, 0), impressions,
            position: impressions ? cur.reduce((a, r) => a + r.position * r.impressions, 0) / impressions : null };
          out.queries = queries.map(r => ({ query: r.keys[0], clicks: r.clicks, impressions: r.impressions, position: r.position }));
          out.pages = pages.map(r => ({ page: r.keys[0], clicks: r.clicks, impressions: r.impressions, position: r.position }));
        }
        if (ga) {
          if (ga.status !== 'connected') throw new GoogleError(409, 'Reconnect this Google account', true);
          out.analytics = await o.google.analyticsTotals(await accessToken(ga.conn), ga.ext, day(addDays(end, -27)), day(end));
        }
        return out;
      });
    } catch (e) {
      if (providerError(e)) return { connected: true, error: (e as Error).message, reconnect: (e as GoogleError).reconnect };
      throw e;
    }
  }

  /** Traffic sources (Ahrefs Traffic Explorer, from the client's own GA4): sessions by channel for the last 28 days
   *  against the 28 before, referring sites, visits from AI assistants, landing pages and 12 weeks by channel.
   *  Read live, cached 30 minutes. */
  async function trafficSources(m: Member, clientId: string) { allowed(m, clientId, 'seo'); return trafficData(clientId); }
  async function trafficData(clientId: string): Promise<Record<string, any>> {
    const ga = selected(clientId, ['ga4_property'])[0];
    if (!ga) return { connected: false };
    try {
      return await cached(`traffic|${clientId}|${ga.ext}`, async () => {
        if (ga.status !== 'connected') throw new GoogleError(409, 'Reconnect this Google account', true);
        const token = await accessToken(ga.conn);
        const end = addDays(now(), -1);
        const rep = (from: number, to: number, dimensions: string[], metrics: string[], limit = 1000) =>
          o.google.analyticsReport(token, ga.ext, { startDate: day(addDays(end, from)), endDate: day(addDays(end, to)), dimensions, metrics, limit });
        const M = ['sessions', 'engagedSessions', 'keyEvents', 'totalUsers'];
        const [ch, chPrev, src, srcPrev, land, weekly] = await Promise.all([
          rep(-27, 0, ['sessionDefaultChannelGroup'], M), rep(-55, -28, ['sessionDefaultChannelGroup'], M),
          rep(-27, 0, ['sessionSource', 'sessionMedium'], ['sessions', 'engagedSessions', 'keyEvents'], 500), rep(-55, -28, ['sessionSource', 'sessionMedium'], ['sessions'], 500),
          rep(-27, 0, ['landingPage', 'sessionDefaultChannelGroup'], ['sessions', 'keyEvents'], 2000),
          rep(-83, 0, ['isoYearIsoWeek', 'sessionDefaultChannelGroup'], ['sessions'], 2000)]);
        const prevCh = new Map(chPrev.map(r => [r.dims[0], r.mets[0]])), total = ch.reduce((a, r) => a + r.mets[0], 0), totalPrev = chPrev.reduce((a, r) => a + r.mets[0], 0);
        const channels = ch.map(r => ({ channel: r.dims[0], sessions: r.mets[0], sessionsPrev: prevCh.get(r.dims[0]) ?? 0, engaged: r.mets[1], keyEvents: r.mets[2], users: r.mets[3],
          share: total ? Math.round(1000 * r.mets[0] / total) / 10 : 0 }));
        for (const [k, v] of prevCh) if (!channels.some(c2 => c2.channel === k)) channels.push({ channel: k, sessions: 0, sessionsPrev: v, engaged: 0, keyEvents: 0, users: 0, share: 0 });
        const pk = (s: string, md: string) => `${s}|${md}`, prevSrc = new Map(srcPrev.map(r => [pk(r.dims[0], r.dims[1]), r.mets[0]]));
        const sources = src.map(r => ({ source: r.dims[0], medium: r.dims[1], sessions: r.mets[0], engaged: r.mets[1], keyEvents: r.mets[2], sessionsPrev: prevSrc.get(pk(r.dims[0], r.dims[1])) ?? 0 }));
        const ai = sources.filter(s => isAiSource(s.source));
        const referrers = sources.filter(s => s.medium === 'referral' && !isAiSource(s.source));
        const pages = new Map<string, { page: string; sessions: number; keyEvents: number; channels: Record<string, number> }>();
        for (const r of land) { const p = pages.get(r.dims[0]) ?? { page: r.dims[0], sessions: 0, keyEvents: 0, channels: {} };
          p.sessions += r.mets[0]; p.keyEvents += r.mets[1]; p.channels[r.dims[1]] = (p.channels[r.dims[1]] ?? 0) + r.mets[0]; pages.set(r.dims[0], p); }
        const weeks = new Map<string, Record<string, number>>();
        for (const r of weekly) { const w = weeks.get(r.dims[0]) ?? {}; w[r.dims[1]] = (w[r.dims[1]] ?? 0) + r.mets[0]; weeks.set(r.dims[0], w); }
        return { connected: true, property: ga.label, from: day(addDays(end, -27)), through: day(end),
          totals: { sessions: total, sessionsPrev: totalPrev, nonSearch: channels.filter(c2 => !/search/i.test(c2.channel)).reduce((a, c2) => a + c2.sessions, 0),
            ai: ai.reduce((a, s) => a + s.sessions, 0), aiPrev: ai.reduce((a, s) => a + s.sessionsPrev, 0) },
          channels: channels.sort((a, b) => b.sessions - a.sessions), referrers: referrers.slice(0, 50), ai: ai.slice(0, 20), sources: sources.slice(0, 100),
          landing: [...pages.values()].sort((a, b) => b.sessions - a.sessions).slice(0, 50),
          weeks: [...weeks.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-12).map(([week, by]) => ({ week, total: Object.values(by).reduce((a, v) => a + v, 0), channels: by })) };
      });
    } catch (e) {
      if (providerError(e)) return { connected: true, error: (e as Error).message, reconnect: (e as GoogleError).reconnect };
      throw e;
    }
  }

  /** Search Console clicks per page, the last 28 days against the 28 before and the last 90 days, without a signed-in
   *  person (Content inventory; the caller checks access). Cached 30 minutes. */
  async function pageData(clientId: string): Promise<{ connected: boolean; error?: string; through?: string; pages?: { page: string; clicks: number; impressions: number; position: number | null; clicksPrev: number; clicks90: number; impressions90: number }[] }> {
    const site = selected(clientId, ['search_console_site'])[0];
    if (!site) return { connected: false };
    try {
      return await cached(`pages|${clientId}|${site.ext}`, async () => {
        if (site.status !== 'connected') throw new GoogleError(409, 'Reconnect this Google account', true);
        const token = await accessToken(site.conn);
        const end = addDays(now(), -3), r = (from: number, to: number) => ({ startDate: day(addDays(end, from)), endDate: day(addDays(end, to)), dimensions: ['page'], rowLimit: 5000 });
        const [cur, prev, q90] = await Promise.all([o.google.searchAnalytics(token, site.ext, r(-27, 0)), o.google.searchAnalytics(token, site.ext, r(-55, -28)), o.google.searchAnalytics(token, site.ext, r(-89, 0))]);
        const all = new Map<string, { page: string; clicks: number; impressions: number; position: number | null; clicksPrev: number; clicks90: number; impressions90: number }>();
        const row = (p: string) => all.get(p) ?? (all.set(p, { page: p, clicks: 0, impressions: 0, position: null, clicksPrev: 0, clicks90: 0, impressions90: 0 }), all.get(p)!);
        for (const x of cur) Object.assign(row(x.keys[0]), { clicks: x.clicks, impressions: x.impressions, position: Math.round(x.position * 10) / 10 });
        for (const x of prev) row(x.keys[0]).clicksPrev = x.clicks;
        for (const x of q90) Object.assign(row(x.keys[0]), { clicks90: x.clicks, impressions90: x.impressions });
        return { connected: true, through: day(end), pages: [...all.values()] };
      });
    } catch (e) {
      if (providerError(e)) return { connected: true, error: (e as Error).message };
      throw e;
    }
  }

  /** Search Console insights (Ahrefs GSC Insights): every query and page for the last 28 days against the 28 before,
   *  clicks from anonymous queries, devices and countries, positions 4-20 with impressions (striking distance),
   *  top-5 queries with low click-through, falling queries, and queries where several pages compete. Read live, cached 30 minutes. */
  async function searchInsights(m: Member, clientId: string) {
    allowed(m, clientId, 'seo');
    const site = selected(clientId, ['search_console_site'])[0];
    if (!site) return { connected: false };
    try {
      return await cached(`gsc|${clientId}|${site.ext}`, async () => {
        if (site.status !== 'connected') throw new GoogleError(409, 'Reconnect this Google account', true);
        const token = await accessToken(site.conn);
        const end = addDays(now(), -3);
        const cur = { startDate: day(addDays(end, -27)), endDate: day(end) }, prev = { startDate: day(addDays(end, -55)), endDate: day(addDays(end, -28)) };
        const sa = (r: { startDate: string; endDate: string }, dimensions: string[], rowLimit: number) => o.google.searchAnalytics(token, site.ext, { ...r, dimensions, rowLimit });
        const [tot, totPrev, q, qp, pg, pgp, dev, ctry, qpage] = await Promise.all([sa(cur, [], 1), sa(prev, [], 1), sa(cur, ['query'], 25000), sa(prev, ['query'], 25000),
          sa(cur, ['page'], 5000), sa(prev, ['page'], 5000), sa(cur, ['device'], 10), sa(cur, ['country'], 10), sa(cur, ['query', 'page'], 25000)]);
        const t = tot[0] ?? { clicks: 0, impressions: 0, ctr: 0, position: 0 }, tp = totPrev[0] ?? { clicks: 0, impressions: 0, ctr: 0, position: 0 };
        const named = q.reduce((a, r) => a + r.clicks, 0);
        const join = (a: typeof q, b: typeof q) => { const old = new Map(b.map(r => [r.keys[0], r]));
          return a.map(r => { const o2 = old.get(r.keys[0]); return { key: r.keys[0], clicks: r.clicks, impressions: r.impressions, ctr: Math.round(r.ctr * 1000) / 10, position: Math.round(r.position * 10) / 10,
            clicksPrev: o2?.clicks ?? 0, positionPrev: o2 ? Math.round(o2.position * 10) / 10 : null }; }); };
        const queries = join(q, qp), pages = join(pg, pgp);
        const CTR = [0, 0.28, 0.15, 0.11, 0.08, 0.07];
        const lost = new Map(qp.map(r => [r.keys[0], r]));
        for (const r of q) lost.delete(r.keys[0]);
        const byQuery = new Map<string, { page: string; impressions: number; clicks: number; position: number }[]>();
        for (const r of qpage) { const l = byQuery.get(r.keys[0]) ?? []; l.push({ page: r.keys[1], impressions: r.impressions, clicks: r.clicks, position: Math.round(r.position * 10) / 10 }); byQuery.set(r.keys[0], l); }
        const cannibal = [...byQuery.entries()].map(([query, l]) => { const imp = l.reduce((a, x) => a + x.impressions, 0);
          return { query, impressions: imp, pages: l.filter(x => x.impressions >= Math.max(10, imp * 0.1)).sort((a, b) => b.impressions - a.impressions).slice(0, 5) }; })
          .filter(x => x.pages.length >= 2 && x.impressions >= 50).sort((a, b) => b.impressions - a.impressions).slice(0, 30);
        return { connected: true, site: site.label, from: cur.startDate, through: cur.endDate,
          totals: { clicks: t.clicks, clicksPrev: tp.clicks, impressions: t.impressions, impressionsPrev: tp.impressions, ctr: Math.round(t.ctr * 1000) / 10,
            position: Math.round(t.position * 10) / 10, positionPrev: Math.round(tp.position * 10) / 10, queries: q.length, pages: pg.length,
            anonymousClicks: Math.max(0, t.clicks - named), anonymousShare: t.clicks ? Math.round(1000 * Math.max(0, t.clicks - named) / t.clicks) / 10 : 0 },
          queries: queries.slice(0, 300), pages: pages.slice(0, 200),
          devices: dev.map(r => ({ device: r.keys[0], clicks: r.clicks, impressions: r.impressions })),
          countries: ctry.map(r => ({ country: r.keys[0], clicks: r.clicks, impressions: r.impressions })),
          striking: queries.filter(r => r.position >= 4 && r.position <= 20 && r.impressions >= 50).sort((a, b) => b.impressions - a.impressions).slice(0, 50),
          lowCtr: queries.filter(r => r.position <= 5 && r.impressions >= 100 && r.ctr / 100 < CTR[Math.max(1, Math.round(r.position))] / 2).sort((a, b) => b.impressions - a.impressions).slice(0, 30),
          falling: [...queries.filter(r => r.clicksPrev - r.clicks >= 5 && r.clicks <= r.clicksPrev * 0.7),
            ...[...lost.values()].filter(r => r.clicks >= 5).map(r => ({ key: r.keys[0], clicks: 0, impressions: 0, ctr: 0, position: null as unknown as number, clicksPrev: r.clicks, positionPrev: Math.round(r.position * 10) / 10 }))]
            .sort((a, b) => (b.clicksPrev - b.clicks) - (a.clicksPrev - a.clicks)).slice(0, 50),
          cannibal };
      });
    } catch (e) {
      if (providerError(e)) return { connected: true, error: (e as Error).message, reconnect: (e as GoogleError).reconnect };
      throw e;
    }
  }

  /** The Paid media tab: Meta ad spend by week, totals and top campaigns for the selected ad account. */
  async function ads(m: Member, clientId: string) { allowed(m, clientId, 'ads'); return adsData(clientId); }
  async function adsData(clientId: string): Promise<Record<string, any>> {
    const acct = selected(clientId, ['meta_ad_account'])[0];
    if (!acct) return { connected: false };
    try {
      return await cached(`ads|${clientId}|${acct.ext}`, async () => {
        if (acct.status !== 'connected') throw new MetaError(409, 'Reconnect this Meta account', true);
        const token = await accessToken(acct.conn);
        const until = day(addDays(now(), -1));
        const r = await o.meta.adReport(token, acct.ext, day(addDays(now(), -84)), until, day(addDays(now(), -56)), day(addDays(now(), -29)));
        return { connected: true, account: acct.label, through: until, ...r };
      });
    } catch (e) {
      if (providerError(e)) return { connected: true, account: acct.label, error: (e as Error).message, reconnect: (e as MetaError).reconnect };
      throw e;
    }
  }

  /** Meta ads that look tired this week (high frequency, falling click rate), for Media buying. */
  async function adFatigue(m: Member, clientId: string): Promise<Record<string, any>> {
    allowed(m, clientId, 'ads');
    const acct = selected(clientId, ['meta_ad_account'])[0];
    if (!acct) return { connected: false };
    try {
      return await cached(`fatigue|${clientId}|${acct.ext}`, async () => {
        if (acct.status !== 'connected') throw new MetaError(409, 'Reconnect this Meta account', true);
        return { connected: true, account: acct.label, ...(await o.meta.adFatigueData(await accessToken(acct.conn), acct.ext, day(addDays(now(), -1)))) };
      });
    } catch (e) {
      if (providerError(e)) return { connected: true, account: acct.label, error: (e as Error).message, reconnect: (e as MetaError).reconnect };
      throw e;
    }
  }

  /** Google Ads results for the last 30 days, with the search terms that triggered ads (Media buying, SEO paid). */
  async function googleAdsReport(m: Member, clientId: string) { allowed(m, clientId, 'ads'); return googleAdsData(clientId); }
  async function googleAdsData(clientId: string): Promise<Record<string, any>> {
    const acct = selected(clientId, ['google_ads_account'])[0];
    if (!acct || !o.googleAds) return { connected: false };
    try {
      return await cached(`gads|${clientId}|${acct.ext}`, async () => {
        if (acct.status !== 'connected') throw new GoogleAdsError(409, 'Reconnect this Google account', true);
        return { connected: true, account: acct.label, ...(await o.googleAds!.report(await accessToken(acct.conn), acct.ext)) };
      });
    } catch (e) {
      if (providerError(e)) return { connected: true, account: acct.label, error: (e as Error).message, reconnect: (e as GoogleAdsError).reconnect };
      throw e;
    }
  }

  /** Pinterest Ads results for the last 30 days (Media buying). */
  async function pinterestAdsReport(m: Member, clientId: string) { allowed(m, clientId, 'ads'); return pinterestAdsData(clientId); }
  async function pinterestAdsData(clientId: string): Promise<Record<string, any>> {
    const acct = selected(clientId, ['pinterest_ad_account'])[0];
    if (!acct || !o.pinterestAds) return { connected: false };
    try {
      return await cached(`piads|${clientId}|${acct.ext}`, async () => {
        if (acct.status !== 'connected') throw new PinterestAdsError(409, 'Reconnect this Pinterest account', true);
        return { connected: true, account: acct.label, ...(await o.pinterestAds!.report(await accessToken(acct.conn), acct.ext)) };
      });
    } catch (e) {
      if (providerError(e) || e instanceof PinterestError) return { connected: true, account: acct.label, error: (e as Error).message, reconnect: !!(e as PinterestAdsError).reconnect };
      throw e;
    }
  }

  /** LinkedIn Ads results for the last 30 days (Media buying). */
  async function linkedInAdsReport(m: Member, clientId: string) { allowed(m, clientId, 'ads'); return linkedInAdsData(clientId); }
  async function linkedInAdsData(clientId: string): Promise<Record<string, any>> {
    const acct = selected(clientId, ['linkedin_ad_account'])[0];
    if (!acct || !o.linkedInAds) return { connected: false };
    try {
      return await cached(`liads|${clientId}|${acct.ext}`, async () => {
        if (acct.status !== 'connected') throw new LinkedInAdsError(409, 'Reconnect this LinkedIn account', true);
        return { connected: true, account: acct.label, ...(await o.linkedInAds!.report(await accessToken(acct.conn), acct.ext)) };
      });
    } catch (e) {
      if (providerError(e)) return { connected: true, account: acct.label, error: (e as Error).message, reconnect: (e as LinkedInAdsError).reconnect };
      throw e;
    }
  }

  /** TikTok Ads results for the last 30 days (TikTok tab, Media buying). */
  async function tiktokAdsReport(m: Member, clientId: string) { allowed(m, clientId, 'ads'); return tiktokAdsData(clientId); }
  async function tiktokAdsData(clientId: string): Promise<Record<string, any>> {
    const acct = selected(clientId, ['tiktok_ad_account'])[0];
    if (!acct || !o.tiktokAds) return { connected: false };
    try {
      return await cached(`tiktok|${clientId}|${acct.ext}`, async () => {
        if (acct.status !== 'connected') throw new TikTokAdsError(409, 'Reconnect this TikTok account', true);
        return { connected: true, account: acct.label, ...(await o.tiktokAds!.report(await accessToken(acct.conn), acct.ext)) };
      });
    } catch (e) {
      if (e instanceof TikTokAdsError && e.reconnect) markReconnect(acct.conn);
      if (providerError(e)) return { connected: true, account: acct.label, error: (e as Error).message, reconnect: (e as TikTokAdsError).reconnect };
      throw e;
    }
  }

  /** Microsoft Advertising results for the last 30 days, with search terms (Media buying, SEO paid). */
  async function microsoftAdsReport(m: Member, clientId: string) { allowed(m, clientId, 'ads'); return microsoftAdsData(clientId); }
  async function microsoftAdsData(clientId: string): Promise<Record<string, any>> {
    const acct = selected(clientId, ['microsoft_ads_account'])[0];
    if (!acct || !o.microsoftAds) return { connected: false };
    try {
      return await cached(`msads|${clientId}|${acct.ext}`, async () => {
        if (acct.status !== 'connected') throw new MicrosoftAdsError(409, 'Reconnect this Microsoft account', true);
        return { connected: true, account: acct.label, ...(await o.microsoftAds!.report(await accessToken(acct.conn), acct.ext)) };
      });
    } catch (e) {
      if (providerError(e)) return { connected: true, account: acct.label, error: (e as Error).message, reconnect: (e as MicrosoftAdsError).reconnect };
      throw e;
    }
  }

  /** The Social tab: the selected Facebook Page's followers and recent posts. */
  async function social(m: Member, clientId: string) {
    allowed(m, clientId, 'social');
    const pg = selected(clientId, ['meta_page'])[0];
    if (!pg) return { connected: false, pages: q<number>(`SELECT count(*) FROM connection_properties p JOIN connections c ON c.id = p.connection_id
      WHERE p.client_id = :'c'::uuid AND p.kind = 'meta_page' AND c.status <> 'disconnected';`, { c: clientId }) };
    try {
      return await cached(`social|${clientId}|${pg.ext}`, async () => {
        if (pg.status !== 'connected') throw new MetaError(409, 'Reconnect this Meta account', true);
        const token = await accessToken(pg.conn);
        return { connected: true, ...(await o.meta.pageReport(token, pg.ext)) };
      });
    } catch (e) {
      if (providerError(e)) return { connected: true, page: pg.label, error: (e as Error).message, reconnect: (e as MetaError).reconnect };
      throw e;
    }
  }

  /** Agency owners can bring their own OAuth app; the secret goes to the secret store. */
  function saveAgencyApp(m: Member, provider: Provider, appClientId: string, appSecret: string): void {
    const isOwner = asMember<boolean>(o.db, m.workspace.membershipId, m.email, `SELECT to_json(coalesce((current_membership()).is_owner, false));`);
    if (!isOwner) throw new AuthError(403, 'Only the agency owner can change API keys');
    if (!appClientId.trim() || appSecret.trim().length < 8) throw new AuthError(400, 'Enter the client ID and client secret');
    const agencyId = q<string>(`SELECT to_json(agency_id) FROM memberships WHERE id = :'m'::uuid;`, { m: m.workspace.membershipId });
    const ref = o.secrets.put(appSecret.trim());
    const old = q<string | null>(`SELECT to_json(secret_ref) FROM oauth_apps WHERE agency_id = :'a'::uuid AND provider = :'p';`, { a: agencyId, p: provider });
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO oauth_apps (agency_id, provider, app_client_id, secret_ref) VALUES (:'a'::uuid, :'p', :'cid', :'ref')
      ON CONFLICT (agency_id, provider) DO UPDATE SET app_client_id = EXCLUDED.app_client_id, secret_ref = EXCLUDED.secret_ref;
      SELECT 'null'::json; COMMIT;`, { actor: m.email, a: agencyId, p: provider, cid: appClientId.trim(), ref });
    if (old) o.secrets.delete(old);
  }

  /** Folds duplicate connections made before reconnecting replaced them: the newest of each login stays. */
  function tidyDuplicates(): number {
    const refs = q<string[]>(`BEGIN; SELECT set_config('app.actor', 'ordix:tidy', true) \\g /dev/null
      SELECT coalesce(to_json(array_agg(r)), '[]') FROM (
        SELECT unnest(supersede_connections(id)) AS r FROM (
          SELECT DISTINCT ON (client_id, provider, lower(account_email), via_agency_app) id
            FROM connections WHERE status <> 'disconnected' AND account_email IS NOT NULL
           ORDER BY client_id, provider, lower(account_email), via_agency_app, connected_at DESC) newest) x; COMMIT;`, {});
    for (const ref of refs ?? []) { try { o.secrets.delete(ref); } catch { /* already gone */ } }
    if (refs?.length) cache.clear();
    return refs?.length ?? 0;
  }
  tidyDuplicates();

  return { start, finish, connectBluesky, blueskySession, list, selectProperty, disconnect, seo, seoData, pageData, trafficSources, trafficData, searchInsights, ads, adsData, adFatigue, googleAdsReport, googleAdsData, microsoftAdsReport, microsoftAdsData, tiktokAdsReport, tiktokAdsData, linkedInAdsReport, linkedInAdsData, pinterestAdsReport, pinterestAdsData, social, saveAgencyApp, accessToken, selected, tidyDuplicates };
}
export type Connections = ReturnType<typeof createConnections>;
