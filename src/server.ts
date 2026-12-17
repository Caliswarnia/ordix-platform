// The Ordix web app: sign-in (/auth/*), the JSON API (/api/*) and the browser screens (public/).
//
//   PGHOST=... PGDATABASE=ordix SECRETS_KEY=<64 hex> node src/server.ts     (PORT, default 8800)
//
// Production runs behind HTTPS with SECURE_COOKIES=1 and AWS Secrets Manager in place of the local store.
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createAuth, AuthError, ipOf } from './auth.ts';
import { createApi } from './api.ts';
import { LocalEncryptedStore, type SecretStore } from './secrets.ts';
import { createConnections, type Provider } from './connections.ts';
import { createAiSearch, type Engines } from './aisearch.ts';
import { createCompetitors } from './competitors.ts';
import { createBacklinks } from './backlinks.ts';
import { createOps, type OpsFetch } from './ops.ts';
import type { CrawlOptions } from './crawl.ts';
import { createGoogle, type Google } from './google.ts';
import { createMeta, type Meta } from './meta.ts';
import { createX, type X } from './x.ts';
import { createLinkedIn, type LinkedIn } from './linkedin.ts';
import { createPaidMedia } from './paidmedia.ts';
import { createGoogleAds, type GoogleAds } from './googleads.ts';
import { createMicrosoftAds, type MicrosoftAds } from './microsoftads.ts';
import { createTikTokAds, type TikTokAds } from './tiktokads.ts';
import { createTikTok, type TikTok } from './tiktok.ts';
import { createYouTube, type YouTube } from './youtube.ts';
import { createThreads, type Threads } from './threads.ts';
import { createPinterest, type Pinterest } from './pinterest.ts';
import { createBluesky, type Bluesky } from './bluesky.ts';
import { createLinkedInAds, type LinkedInAds } from './linkedinads.ts';
import { createPinterestAds, type PinterestAds } from './pinterestads.ts';
import { createMediaBuying } from './mediabuying.ts';
import { createMediaRules } from './mediarules.ts';
import { createSocial } from './social.ts';
import { createSiteHealth } from './sitehealth.ts';
import { createAssistant } from './assistant.ts';
import { createSitePrs } from './sitepr.ts';
import { createSiteCms } from './sitecms.ts';
import { createMarketData } from './marketdata.ts';
import { createStudio, createStudioAi, PAGE_HEADERS, type StudioAi } from './studio.ts';
import { createVideo, type Runner } from './video.ts';
import { createInfra } from './infra.ts';
import { createKeywords } from './keywords.ts';
import { createAutoPull } from './autopull.ts';
import { createTraffic } from './traffic.ts';
import { createLinkProfile } from './linkprofile.ts';
import { createWriting } from './writing.ts';
import { createLocal } from './local.ts';
import { createAlerts } from './alerts.ts';
import { createReports } from './reports.ts';
import { createMentions } from './mentions.ts';
import { createBatch } from './batch.ts';
import { createAdResearch } from './adresearch.ts';
import { createVolatility } from './volatility.ts';
import { createLogs, type Verify } from './logs.ts';
import { createClusters } from './clusters.ts';
import { createInventory } from './inventory.ts';
import { createIndexNow } from './indexnow.ts';
import { createGbp } from './gbp.ts';
import { createFixAi } from './fixai.ts';
import { createPortfolios } from './portfolios.ts';
import { createFeeds } from './feeds.ts';
import { createWebStats } from './webstats.ts';
import { createSesMailer, sesFromEnv, type Mailer } from './mail.ts';
import { createBilling, LAPSED_MESSAGE, type StripeConfig, type BillingFetch } from './billing.ts';
import { createPublicApi } from './publicapi.ts';
import { createReview } from './review.ts';
import { createBio, BIO_HEADERS } from './bio.ts';
import { createJobs } from './jobs.ts';
import { createLeads } from './leads.ts';
import { createPostNotes } from './postnotes.ts';
import type { DbConfig } from './db.ts';
import { BRAND } from './brand.ts';

const STATIC: Record<string, [string, string]> = {
  '/': ['app.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/oauth/google/callback': ['oauth.html', 'text/html; charset=utf-8'],
  '/oauth/meta/callback': ['oauth.html', 'text/html; charset=utf-8'],
  '/oauth/x/callback': ['oauth.html', 'text/html; charset=utf-8'],
  '/oauth/linkedin/callback': ['oauth.html', 'text/html; charset=utf-8'],
  '/oauth/microsoft/callback': ['oauth.html', 'text/html; charset=utf-8'],
  '/oauth/tiktok/callback': ['oauth.html', 'text/html; charset=utf-8'],
  '/oauth/tiktok_social/callback': ['oauth.html', 'text/html; charset=utf-8'],
  '/oauth/threads/callback': ['oauth.html', 'text/html; charset=utf-8'],
  '/oauth/pinterest/callback': ['oauth.html', 'text/html; charset=utf-8'],
  '/oauth.js': ['oauth.js', 'text/javascript; charset=utf-8'],
  '/review.js': ['review.js', 'text/javascript; charset=utf-8'],
  '/lead-link.css': ['lead-link.css', 'text/css; charset=utf-8'],
};
/** app.html carries the product name (BRAND_NAME) in a meta tag that app.js reads; other files pass through. */
function brandPage(file: string, body: Buffer): Buffer {
  if (file !== 'app.html') return body;
  const safe = BRAND.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  return Buffer.from(body.toString('utf8').replace('<meta name="brand" content="">', `<meta name="brand" content="${safe}">`));
}
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'none'; form-action 'self'",
};

export interface AppOptions {
  db: DbConfig; secrets: SecretStore; secureCookies?: boolean;
  publicUrl?: string;                                     // e.g. https://app.ordixit.com
  google?: Google; meta?: Meta; googleAds?: GoogleAds;    // injected in tests
  microsoftAds?: MicrosoftAds;                            // Microsoft Advertising (developer token from MICROSOFT_ADS_DEVELOPER_TOKEN)
  microsoftApp?: { clientId: string; clientSecret: string }; // Ordix's own Microsoft (Entra) app
  youtube?: YouTube;
  bluesky?: Bluesky;
  threads?: Threads; threadsApp?: { clientId: string; clientSecret: string };   // Threads posting (069): THREADS_APP_ID / THREADS_APP_SECRET
  pinterest?: Pinterest; pinterestApp?: { clientId: string; clientSecret: string };   // Pinterest posting (073): PINTEREST_APP_ID / PINTEREST_APP_SECRET
  tiktok?: TikTok; tiktokSocialApp?: { clientId: string; clientSecret: string };   // TikTok posting: Login Kit app (client key, secret)
  tiktokAds?: TikTokAds; tiktokApp?: { clientId: string; clientSecret: string };   // TikTok API for Business app (app id, secret)
  googleApp?: { clientId: string; clientSecret: string }; // Ordix's own Google OAuth app
  metaApp?: { clientId: string; clientSecret: string };   // Ordix's own Meta app
  xApp?: { clientId: string; clientSecret: string };      // Ordix's own X app (OAuth 2.0 client id and secret)
  linkedInApp?: { clientId: string; clientSecret: string };   // Ordix's own LinkedIn app (Community Management API)
  linkedIn?: LinkedIn;
  linkedInAds?: LinkedInAds;   // only when Ordix's LinkedIn app has Advertising API access (LINKEDIN_ADS=1)
  pinterestAds?: PinterestAds;   // only when Ordix's Pinterest app has ads access (PINTEREST_ADS=1)
  x?: X;                                                  // X API (tests pass one built on a fake fetch)
  aiEngines?: Engines;                                    // answer-engine APIs (tests pass a fake)
  aiSchedule?: boolean;                                   // run the monthly AI search job (off in tests)
  crawl?: CrawlOptions;                                   // crawler settings (tests pass a fake fetch)
  mediaDir?: string;                                      // uploaded images (served at /media/<name>)
  socialSchedule?: boolean;                               // publish scheduled posts when due (off in tests)
  siteSchedule?: boolean;                                 // weekly site health audits (off in tests)
  indexNowFetch?: typeof fetch;                           // key-file checks and IndexNow sends (tests pass a fake)
  indexNowSchedule?: boolean;                             // every 5 minutes: send pages of fixes just done (off in tests)
  autoAnalyze?: boolean;                                  // compare sites as soon as a new competitor is added (off in tests)
  portfolioSchedule?: boolean;                            // hourly: weekly portfolio refreshes that are due (off in tests)
  webFlushMs?: number;                                    // how often web analytics events are written (default 5 s)
  reportsSchedule?: boolean;                              // hourly: scheduled PDF reports that are due (off in tests)
  now?: () => Date;                                       // the clock for reports (tests)
  alertsSchedule?: boolean;                               // hourly alert checks and email digests (off in tests)
  mailer?: Mailer;                                        // outgoing email (Amazon SES); tests pass a fake
  localSchedule?: boolean;                                // weekly map-pack grid scans for local keywords (off in tests)
  mediaRulesSchedule?: boolean;                           // hourly: media buying rules due their daily check (off in tests)
  autoPullSchedule?: boolean;                             // auto DataForSEO refreshes for clients in auto mode (off in tests)
  rankSchedule?: boolean;                                 // daily rank checks for tracked keywords (off in tests)
  opsFetch?: OpsFetch;                                    // Cloudflare/GitHub/GoDaddy/AWS calls for the ops agent and agency infrastructure (tests pass a fake)
  assistantFetch?: typeof fetch;                          // the assistant's calls to Claude (tests pass a fake)
  githubFetch?: typeof fetch;                             // GitHub calls for site-fix pull requests (tests pass a fake)
  prSyncMs?: number;                                      // how often pull request status is re-read (tests: 0)
  marketFetch?: typeof fetch;                             // DataForSEO calls for competitor market data (tests pass a fake)
  cmsFetch?: typeof fetch;                                // WordPress and Webflow calls for applying site fixes (tests pass a fake)
  logVerify?: Verify;                                     // log analysis: bot address checks by DNS (tests pass a fake)
  studioAi?: StudioAi;                                    // the AI studio's calls to Claude, ChatGPT and Gemini (tests pass a fake)
  videoRunner?: Runner;                                   // FFmpeg and ffprobe (tests pass a fake)
  stripe?: StripeConfig;                                  // billing for agencies (off without it)
  billingFetch?: BillingFetch;                            // Stripe API calls (tests pass a fake)
  billingSchedule?: boolean;                              // hourly per-client quantity sync (off in tests)
}

export function createAppServer(o: AppOptions): Server {
  const auth = createAuth({ db: o.db, secrets: o.secrets, secureCookies: o.secureCookies });
  const metaApi = o.meta ?? createMeta();
  const xApi = o.x ?? createX();
  const googleApi = o.google ?? createGoogle();
  const googleAdsApi = o.googleAds ?? createGoogleAds();
  const microsoftAdsApi = o.microsoftAds ?? createMicrosoftAds();
  const tiktokAdsApi = o.tiktokAds ?? createTikTokAds();
  const tiktokApi = o.tiktok ?? createTikTok();
  const youtubeApi = o.youtube ?? createYouTube();
  const threadsApi = o.threads ?? createThreads();
  const pinterestApi = o.pinterest ?? createPinterest();
  const blueskyApi = o.bluesky ?? createBluesky();
  const connections = createConnections({ db: o.db, secrets: o.secrets, google: googleApi, googleAds: googleAdsApi, microsoftAds: microsoftAdsApi, microsoftApp: o.microsoftApp, tiktokAds: tiktokAdsApi, tiktokApp: o.tiktokApp, tiktok: tiktokApi, tiktokSocialApp: o.tiktokSocialApp, youtube: youtubeApi, threads: threadsApi, threadsApp: o.threadsApp, pinterest: pinterestApi, pinterestApp: o.pinterestApp, bluesky: blueskyApi, meta: metaApi,
    googleApp: o.googleApp, metaApp: o.metaApp, xApp: o.xApp, x: xApi, linkedInApp: o.linkedInApp, linkedIn: o.linkedIn, linkedInAds: o.linkedInAds, pinterestAds: o.pinterestAds,
    publicUrl: o.publicUrl ?? 'http://127.0.0.1:8800' });
  const ai = createAiSearch({ db: o.db, secrets: o.secrets, engines: o.aiEngines });
  if (o.aiSchedule) {
    // AI search checks: every hour, monthly questions not yet asked this month, then daily ones not yet asked today.
    const tick = () => { ai.runDue().then(() => ai.runDaily()).catch(() => {}); };
    setTimeout(tick, 60_000).unref(); setInterval(tick, 3600_000).unref();
  }
  const competitors = createCompetitors({ db: o.db, crawl: o.crawl, autoAnalyze: o.autoAnalyze });
  const ops = createOps({ db: o.db, secrets: o.secrets, fetchFn: o.opsFetch });
  const paid = createPaidMedia({ db: o.db, connections, meta: metaApi, googleAds: googleAdsApi, microsoftAds: microsoftAdsApi, tiktokAds: tiktokAdsApi, linkedInAds: o.linkedInAds, pinterestAds: o.pinterestAds });
  const media = createMediaBuying({ db: o.db, secrets: o.secrets, connections, paid, fetchFn: o.assistantFetch });
  const rules = createMediaRules({ db: o.db, connections, paid, media });
  if (o.mediaRulesSchedule) {
    // Hourly: media buying rules that are on and haven't been checked for about a day.
    const tick = () => { rules.tick().catch(e => console.error(e)); };
    setTimeout(tick, 25 * 60_000).unref(); setInterval(tick, 3600_000).unref();
  }
  const social = createSocial({ db: o.db, connections, meta: metaApi, x: xApi, linkedIn: o.linkedIn, tiktok: tiktokApi, youtube: youtubeApi, threads: threadsApi, bluesky: blueskyApi, pinterest: pinterestApi, google: googleApi, mediaDir: o.mediaDir ?? '.media', publicUrl: o.publicUrl ?? 'http://127.0.0.1:8800', mailer: o.mailer ?? createSesMailer(null) });
  const feeds = createFeeds({ db: o.db, crawl: o.crawl });
  const postNotes = createPostNotes({ db: o.db, publicUrl: o.publicUrl ?? 'http://127.0.0.1:8800', mailer: o.mailer ?? createSesMailer(null) });
  const leads = createLeads({ db: o.db, connections, meta: metaApi, brand: BRAND, mailer: o.mailer ?? createSesMailer(null), publicUrl: o.publicUrl ?? 'http://127.0.0.1:8800' });
  const bio = createBio({ db: o.db, publicUrl: o.publicUrl ?? 'http://127.0.0.1:8800' });
  const review = createReview({ db: o.db, social, publicUrl: o.publicUrl ?? 'http://127.0.0.1:8800', mailer: o.mailer ?? createSesMailer(null) });
  if (o.socialSchedule) {
    // Scheduled posts: look every minute for posts that are due.
    const tick = () => { social.runDue().then(() => social.notify()).then(() => social.commentNudge()).catch(e => console.error(e)); };
    setInterval(tick, 60_000).unref();
    // How published posts are doing: read back hourly (each post every 3 hours at first, then daily, for 30 days);
    // job openings past their closing date are closed in the same run.
    const jobs = createJobs({ db: o.db });
    const stats = () => { social.refreshStats().catch(e => console.error(e)); try { jobs.expire(); } catch (e) { console.error(e); } };
    setTimeout(stats, 3 * 60_000).unref(); setInterval(stats, 3600_000).unref();
    // Blog feeds: new items become drafts, each feed about hourly.
    const feedTick = () => { feeds.runFeeds().catch(e => console.error(e)); };
    setTimeout(feedTick, 7 * 60_000).unref(); setInterval(feedTick, 15 * 60_000).unref();
    // Lead ads: new leads from each connected Page, about every 15 minutes.
    const leadTick = () => { leads.tick().catch(e => console.error(e)); };
    setTimeout(leadTick, 4 * 60_000).unref(); setInterval(leadTick, 15 * 60_000).unref();
  }
  const site = createSiteHealth({ db: o.db, crawl: o.crawl, afterAudit: id => fixAi.afterAudit(id) });
  if (o.siteSchedule) {
    // Weekly site audits: look every hour for clients not audited in the last 7 days (a few at a time).
    const tick = () => { site.runDue().catch(e => console.error(e)); };
    setTimeout(tick, 5 * 60_000).unref(); setInterval(tick, 3600_000).unref();
  }
  const backlinks = createBacklinks({ db: o.db });
  const assistant = createAssistant({ db: o.db, secrets: o.secrets, connections, ai, competitors, backlinks, paid, media, social, site, fetchFn: o.assistantFetch });
  const sitePrs = createSitePrs({ db: o.db, secrets: o.secrets, fetchFn: o.githubFetch, syncEveryMs: o.prSyncMs });
  const siteCms = createSiteCms({ db: o.db, secrets: o.secrets, mayPublish: sitePrs.mayMerge, fetchFn: o.cmsFetch });
  const market = createMarketData({ db: o.db, secrets: o.secrets, backlinks, fetchFn: o.marketFetch });
  const studio = createStudio({ db: o.db, secrets: o.secrets, social, ai: o.studioAi, publicUrl: o.publicUrl ?? 'http://127.0.0.1:8800' });
  const fixAi = createFixAi({ db: o.db, ai: o.studioAi ?? createStudioAi(), aiFor: studio.aiFor, crawl: o.crawl });
  const video = createVideo({ db: o.db, mediaDir: o.mediaDir ?? '.media', publicUrl: o.publicUrl ?? 'http://127.0.0.1:8800', runner: o.videoRunner });
  const infra = createInfra({ db: o.db, secrets: o.secrets, fetchFn: o.opsFetch });
  const billing = createBilling({ db: o.db, stripe: o.stripe, fetchFn: o.billingFetch, publicUrl: o.publicUrl ?? 'http://127.0.0.1:8800' });
  if (o.billingSchedule && billing.enabled) {
    // Keep each subscription's quantity equal to the agency's active clients.
    const tick = () => { billing.syncAll().catch(e => console.error(e)); };
    setTimeout(tick, 2 * 60_000).unref(); setInterval(tick, 3600_000).unref();
  }
  const keywords = createKeywords({ db: o.db, secrets: o.secrets, fetchFn: o.marketFetch });
  if (o.rankSchedule) {
    // Daily rank checks: look every hour for clients whose tracked keywords weren't checked today (10 clients a pass).
    const tick = () => { keywords.runDue().catch(e => console.error(e)); };
    setTimeout(tick, 10 * 60_000).unref(); setInterval(tick, 3600_000).unref();
  }
  const traffic = createTraffic({ db: o.db, secrets: o.secrets, fetchFn: o.marketFetch });
  if (o.autoPullSchedule) {
    // Auto mode (087): every 5 minutes, refresh the market data of clients whose budget is in auto mode, when due.
    const auto = createAutoPull({ db: o.db, jobs: [
      { kind: 'ranked_keywords', run: (m, c) => keywords.ranking(m, c) },
      { kind: 'domain_overview', run: (m, c) => traffic.compare(m, c) },
      { kind: 'ad_keywords', run: (m, c) => market.adKeywords(m, c) },
      { kind: 'backlinks', run: (m, c) => market.backlinkGap(m, c) }] });
    const tick = () => { auto.tick().catch(e => console.error(e)); };
    setTimeout(tick, 6 * 60_000).unref(); setInterval(tick, 5 * 60_000).unref();
  }
  const linkProfile = createLinkProfile({ db: o.db, secrets: o.secrets, fetchFn: o.marketFetch });
  const writing = createWriting({ db: o.db, secrets: o.secrets, fetchFn: o.marketFetch, crawl: o.crawl });
  const local = createLocal({ db: o.db, secrets: o.secrets, fetchFn: o.marketFetch, crawl: o.crawl });
  if (o.localSchedule) {
    // Weekly map grids: look every 3 hours for local keywords not scanned in 7 days (20 a pass).
    const tick = () => { local.runDue().catch(e => console.error(e)); };
    setTimeout(tick, 20 * 60_000).unref(); setInterval(tick, 3 * 3600_000).unref();
  }
  const alerts = createAlerts({ db: o.db, secrets: o.secrets, mailer: o.mailer ?? createSesMailer(null), fetchFn: o.marketFetch, publicUrl: o.publicUrl ?? 'http://127.0.0.1:8800' });
  const web = createWebStats({ db: o.db, now: o.now });
  const webJs = web.script(o.publicUrl ?? 'http://127.0.0.1:8800');
  setInterval(() => { try { web.flush(); } catch (e) { console.error(e); } }, o.webFlushMs ?? 5000).unref();
  const inventory = createInventory({ db: o.db, connections, now: o.now });
  const clusters = createClusters({ db: o.db, secrets: o.secrets, fetchFn: o.marketFetch });
  const batch = createBatch({ db: o.db, secrets: o.secrets, fetchFn: o.marketFetch });
  const volatility = createVolatility({ db: o.db });
  const logs = createLogs({ db: o.db, verify: o.logVerify });
  const adResearch = createAdResearch({ db: o.db, secrets: o.secrets, fetchFn: o.marketFetch });
  const portfolios = createPortfolios({ db: o.db, secrets: o.secrets, fetchFn: o.marketFetch });
  if (o.portfolioSchedule) {
    const tick = () => { portfolios.runWeekly().catch(e => console.error(e)); };
    setTimeout(tick, 40 * 60_000).unref(); setInterval(tick, 3600_000).unref();
  }
  const mentions = createMentions({ db: o.db, secrets: o.secrets, fetchFn: o.marketFetch, crawl: o.crawl });
  if (o.alertsSchedule) {
    // Hourly: record what changed, watch links weekly, email digests.
    const tick = () => { mentions.runWeekly().catch(e => console.error(e)).then(() => alerts.run()).catch(e => console.error(e)); };
    setTimeout(tick, 30 * 60_000).unref(); setInterval(tick, 3600_000).unref();
  }
  const reports = createReports({ db: o.db, mailer: o.mailer ?? createSesMailer(null), connections, siteScores: id => site.scores(id), now: o.now });
  if (o.reportsSchedule) {
    const tick = () => { reports.runDue().catch(e => console.error(e)); };
    setTimeout(tick, 15 * 60_000).unref(); setInterval(tick, 3600_000).unref();
  }
  const gbp = createGbp({ db: o.db, google: googleApi, connections });
  const indexNow = createIndexNow({ db: o.db, fetchFn: o.indexNowFetch, prs: sitePrs });
  if (o.indexNowSchedule) {
    const tick = () => { indexNow.run().catch(e => console.error(e)); };
    setTimeout(tick, 3 * 60_000).unref(); setInterval(tick, 5 * 60_000).unref();
  }
  // api is defined on the next line; the closure only runs per request.
  const publicApi = createPublicApi({ db: o.db, handle: (req, path, m) => api.handle(req, null as never, path, m) });
  const api = createApi({ db: o.db, connections, ai, competitors, backlinks, ops, paid, media, rules, social, site, assistant, sitePrs, siteCms, market, studio, video, infra, billing, keywords, traffic, linkProfile, writing, local, alerts, reports, mentions, batch, adResearch, volatility, logs, clusters, inventory, web, indexNow, gbp, fixAi, portfolios , publicApi, feeds, review, bio, leads, postNotes });
  const files = new Map(Object.entries(STATIC).map(([route, [file, type]]) =>
    [route, { body: brandPage(file, readFileSync(new URL(`../public/${file}`, import.meta.url))), type }]));
  const reviewPage = readFileSync(new URL('../public/review.html', import.meta.url));

  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const send = (code: number, data: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    try {
      const f = files.get(path);
      if (f && req.method === 'GET') { res.writeHead(200, { 'content-type': f.type, 'cache-control': 'no-cache' }); res.end(f.body); return; }
      // Uploaded images, public so Facebook and Instagram can fetch them (random 128-bit names).
      const md = path.match(/^\/media\/([^/]+)$/);
      if (md && req.method === 'GET') {
        const file = social.media(md[1]);
        if (!file) return send(404, { error: 'Not found' });
        res.writeHead(200, { 'content-type': file.type, 'cache-control': 'public, max-age=31536000, immutable', 'content-security-policy': "default-src 'none'" });
        res.end(file.body); return;
      }
      // Videos and their poster images, public by unguessable name (byte ranges for players).
      const vd = path.match(/^\/video\/([^/]+)$/);
      if (vd && (req.method === 'GET' || req.method === 'HEAD')) { if (!video.serve(vd[1], req, res)) send(404, { error: 'Not found' }); return; }
      // Pages published from the AI studio: public, sandboxed (no scripts or forms), not indexed.
      const pg = path.match(/^\/p\/([0-9a-f]{32})$/);
      if (pg && req.method === 'GET') {
        const html = studio.page(pg[1]);
        if (html === null) return send(404, { error: 'Not found' });
        res.writeHead(200, PAGE_HEADERS); res.end(html); return;
      }
      // Web analytics: the script client sites load, and the page-view collector (public, cross-site, no cookies).
      if (path === '/a.js' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600', 'cross-origin-resource-policy': 'cross-origin', 'access-control-allow-origin': '*' });
        res.end(webJs); return;
      }
      if (path === '/a/e' && (req.method === 'POST' || req.method === 'OPTIONS')) {
        if (req.method === 'POST') { let raw = ''; for await (const c of req) { raw += c; if (raw.length > 3000) break; }
          web.collect(raw, ipOf(req), String(req.headers['user-agent'] ?? '').slice(0, 400)); }
        res.writeHead(202, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type', 'cache-control': 'no-store' });
        res.end(); return;
      }
      // Stripe's webhook (signed; no session).
      if (path === '/stripe/webhook' && req.method === 'POST') {
        let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1e6) throw new AuthError(413, 'Request too large'); }
        return send(200, billing.webhook(raw, String(req.headers['stripe-signature'] ?? '')));
      }
      // Link-in-bio pages (public): the page, a page per open job (with Google job data), and the click counter that
      // redirects to a saved address.
      const sm = path.match(/^\/bio\/([a-z0-9-]{3,60})\/sitemap\.xml$/);
      if (sm && req.method === 'GET') {
        const xml = bio.sitemap(sm[1]);
        if (xml === null) return send(404, { error: 'Not found' });
        res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' }); res.end(xml); return;
      }
      const jf = path.match(/^\/bio\/([a-z0-9-]{3,60})\/jobs\.xml$/);
      if (jf && req.method === 'GET') {
        const xml = bio.jobFeed(jf[1]);
        if (xml === null) return send(404, { error: 'Not found' });
        res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' }); res.end(xml); return;
      }
      const bj = path.match(/^\/bio\/([a-z0-9-]{3,60})\/jobs\/([0-9a-f-]{36})$/);
      if (bj && req.method === 'GET') {
        const r = bio.jobPage(bj[1], bj[2], String(req.headers['user-agent'] ?? ''),
          { utm: new URL(req.url ?? '/', 'http://localhost').searchParams.get('utm_source') ?? '', referrer: String(req.headers.referer ?? '') });
        if (!r) { res.writeHead(404, { ...BIO_HEADERS, 'cache-control': 'no-store' }); res.end('<!DOCTYPE html><title>Not found</title><p style="font-family:system-ui;text-align:center;margin-top:20vh">This page isn’t available.</p>'); return; }
        // Not cached, so every visit reaches the view counter.
        res.writeHead(r.status, { ...BIO_HEADERS, 'cache-control': r.status === 200 ? 'no-cache' : 'no-store' }); res.end(r.html); return;
      }
      const bp = path.match(/^\/bio\/([a-z0-9-]{3,60})(?:\/go\/([a-z0-9-]{2,36}))?$/);
      if (bp && req.method === 'GET') {
        if (bp[2]) {
          const to = bio.go(bp[1], bp[2], new URL(req.url ?? '/', 'http://localhost').searchParams.get('s') ?? '');
          if (!to) return send(404, { error: 'Not found' });
          res.writeHead(302, { location: to, 'cache-control': 'no-store', 'referrer-policy': 'strict-origin-when-cross-origin' }); res.end(); return;
        }
        const html = bio.page(bp[1]);
        if (html === null) { res.writeHead(404, { ...BIO_HEADERS, 'cache-control': 'no-store' }); res.end('<!DOCTYPE html><title>Not found</title><p style="font-family:system-ui;text-align:center;margin-top:20vh">This page isn’t available.</p>'); return; }
        res.writeHead(200, BIO_HEADERS); res.end(html); return;
      }
      // Calendar feeds (no session; the token is the access, checked against the person's membership each time).
      const cf = path.match(/^\/calendar\/([A-Za-z0-9_-]{43})\.ics$/);
      if (cf && req.method === 'GET') {
        const ics = social.calendarIcs(cf[1]);
        if (ics === null) { res.writeHead(404, { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end('This calendar link doesn’t work any more. Make a new one on the Dashboard.'); return; }
        res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }); res.end(ics); return;
      }
      // One-tap lead updates from email (no session; the token is the access, checked against the recipient's access).
      const ll = path.match(/^\/lead-link\/([A-Za-z0-9_-]{43})$/);
      if (ll && (req.method === 'GET' || req.method === 'POST')) {
        let status: string | undefined;
        if (req.method === 'POST') {
          let raw = ''; for await (const c of req) { raw += c; if (raw.length > 2000) throw new AuthError(413, 'Request too large'); }
          status = new URLSearchParams(raw).get('status') ?? '';
        }
        const r = await leads.linkPage(ll[1], status);
        res.writeHead(r.status, { ...SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        res.end(r.html); return;
      }
      // Website lead forms: a client's own site posts its form here (no session, no request header: a plain HTML form post).
      const lf = path.match(/^\/lead-form\/([A-Za-z0-9_-]{43})$/);
      if (lf && req.method === 'POST') {
        let raw = ''; for await (const c of req) { raw += c; if (raw.length > 20000) throw new AuthError(413, 'Request too large'); }
        const r = await leads.receiveWeb(lf[1], new URLSearchParams(raw), ipOf(req));
        if (r.redirect) { res.writeHead(303, { location: r.redirect, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }); res.end(); return; }
        res.writeHead(r.status, { ...SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        res.end(r.html); return;
      }
      // Client approval links (no session; the token is the access): the page, its data and the answers.
      const rv = path.match(/^\/review\/([A-Za-z0-9_-]{43})$/);
      if (rv && req.method === 'GET') {
        res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(reviewPage); return;
      }
      const ra = path.match(/^\/api\/review\/([A-Za-z0-9_-]{43})(?:\/posts\/([0-9a-f-]{36}))?$/);
      if (ra) {
        if (req.headers['x-requested-with'] !== 'ordix') throw new AuthError(403, 'Missing request header');
        if (req.method === 'GET' && !ra[2]) return send(200, review.view(ra[1]));
        if (req.method === 'POST' && ra[2]) {
          let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1e4) throw new AuthError(413, 'Request too large'); }
          let b: Record<string, unknown> = {}; try { b = raw ? JSON.parse(raw) : {}; } catch { throw new AuthError(400, 'Body must be JSON'); }
          return send(200, await review.answer(ra[1], ra[2], b));
        }
        return send(404, { error: 'Not found' });
      }
      if (await auth.handle(req, res, path)) return;
      // Video uploads stream straight to disk (up to 2 GB), so they skip the JSON body reader.
      const vu = path.match(/^\/api\/clients\/([0-9a-f-]{36})\/videos\/upload$/);
      if (vu && req.method === 'POST') {
        const m = auth.require(req);
        if (!billing.mayAct(m)) throw new AuthError(402, LAPSED_MESSAGE);
        return send(200, await video.upload(m, vu[1], req, new URL(req.url ?? '/', 'http://localhost').searchParams.get('name') ?? ''));
      }
      // An FCPXML project for Final Cut Pro or DaVinci Resolve.
      const fx = path.match(/^\/api\/videos\/([0-9a-f-]{36})\/fcpxml$/);
      if (fx && req.method === 'GET') {
        const p = video.project(auth.require(req), fx[1]);
        res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': `attachment; filename="${p.fileName}"` });
        res.end(p.xml); return;
      }
      // A batch analysis as CSV (competitors view).
      const lc = path.match(/^\/api\/clients\/([0-9a-f-]{36})\/leads\/csv$/);
      if (lc && req.method === 'GET') {
        const r = leads.csv(auth.require(req), lc[1]);
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
          'content-disposition': `attachment; filename="${r.name.replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '-').slice(0, 80) || 'leads'}.csv"` });
        res.end(r.csv); return;
      }
      const bc = path.match(/^\/api\/batches\/([0-9a-f-]{36})\/csv$/);
      if (bc && req.method === 'GET') {
        const r = batch.csv(auth.require(req), bc[1]);
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
          'content-disposition': `attachment; filename="${r.name.replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '-').slice(0, 80) || 'batch'}.csv"` });
        res.end(r.csv); return;
      }
      // A report's PDF (reports view).
      const rp = path.match(/^\/api\/reports\/([0-9a-f-]{36})\/pdf$/);
      if (rp && req.method === 'GET') {
        const r = reports.download(auth.require(req), rp[1]);
        res.writeHead(200, { 'content-type': 'application/pdf', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
          'content-disposition': `attachment; filename="${r.title.replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '-').slice(0, 80) || 'report'}.pdf"` });
        res.end(r.pdf); return;
      }
      // A draft page from the AI studio, for the signed-in person (opens in a new tab; ?download=1 saves it).
      const pv = path.match(/^\/studio\/preview\/([0-9a-f-]{36})$/);
      if (pv && req.method === 'GET') {
        const p = studio.preview(auth.require(req), pv[1]);
        const dl = new URL(req.url ?? '/', 'http://localhost').searchParams.get('download') === '1';
        res.writeHead(200, { ...PAGE_HEADERS, 'cache-control': 'no-store',
          ...(dl ? { 'content-disposition': `attachment; filename="${(p.title || 'page').replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'page'}.html"` } : {}) });
        res.end(p.html); return;
      }
      // The provider sends the browser back to /oauth/<provider>/callback (a page that needs no session, because
      // SameSite=Strict cookies aren't sent on that cross-site return); its script then posts here, same-site.
      const fin = path.match(/^\/oauth\/(google|meta|x|linkedin|microsoft|tiktok|tiktok_social|threads|pinterest)\/finish$/);
      if (fin && req.method === 'POST') {
        if (req.headers['x-requested-with'] !== 'ordix') throw new AuthError(403, 'Missing request header');
        let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1e4) throw new AuthError(413, 'Request too large'); }
        const params = new URLSearchParams(String(JSON.parse(raw || '{}').query ?? '').replace(/^\?/, ''));
        return send(200, { clientId: await connections.finish(fin[1] as Provider, auth.current(req), params) });
      }
      // The ops agent (a token, no session): read and propose only; approval stays with Ordix staff.
      if (path.startsWith('/ops-agent/')) {
        const actor = ops.agent(req.headers.authorization);
        let raw = ''; if (req.method === 'POST') for await (const c of req) { raw += c; if (raw.length > 5e5) throw new AuthError(413, 'Request too large'); }
        let b: Record<string, any> = {}; try { b = raw ? JSON.parse(raw) : {}; } catch { throw new AuthError(400, 'Body must be JSON'); }
        const s = (k: string) => (typeof b[k] === 'string' ? b[k].trim() : '');
        const params = b.params && typeof b.params === 'object' ? b.params : {};
        const a = path.match(/^\/ops-agent\/actions\/([0-9a-f-]{36})$/);
        if (req.method === 'GET' && path === '/ops-agent/clients') return send(200, ops.clientsForAgent());
        if (req.method === 'GET' && a) return send(200, ops.action(a[1]));
        if (req.method === 'POST' && path === '/ops-agent/read') return send(200, await ops.read(s('clientId'), s('provider'), s('what'), s('target'), params));
        if (req.method === 'POST' && path === '/ops-agent/actions') return send(200, { id: await ops.propose(actor, s('clientId'), s('provider'), s('action'), s('target'), params), next: `An ${BRAND} staff member approves it in the app` });
        return send(404, { error: 'Not found' });
      }
      // The public API and MCP server (an API key, no session; read-only, with the key owner's access).
      if (path.startsWith('/v1/')) return send(200, await publicApi.v1(req, path));
      if (path === '/mcp') {
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'Use POST (MCP Streamable HTTP, JSON answers)' })); return; }
        let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1e6) throw new AuthError(413, 'Request too large'); }
        const out = await publicApi.mcp(req, raw);
        if (out === null) { res.writeHead(202); res.end(); return; }
        return send(200, out);
      }
      if (path.startsWith('/api/')) return send(200, await api.handle(req, res, path, auth.require(req)));
      send(404, { error: 'Not found' });
    } catch (e) {
      const err = e instanceof AuthError ? e : new AuthError(500, 'Something went wrong. Try again.');
      if (!(e instanceof AuthError)) console.error(e);
      send(err.status, { error: err.message });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const db: DbConfig = { host: process.env.PGHOST ?? '/var/run/postgresql', port: Number(process.env.PGPORT ?? 5432),
    user: process.env.PGUSER ?? 'postgres', database: process.env.PGDATABASE ?? 'ordix' };
  const key = process.env.SECRETS_KEY ?? '';
  const secrets = new LocalEncryptedStore(process.env.SECRETS_FILE ?? '.secrets.json', key);
  const port = Number(process.env.PORT ?? 8800);
  const googleApp = process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
    ? { clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET } : undefined;
  const metaApp = process.env.META_APP_ID && process.env.META_APP_SECRET
    ? { clientId: process.env.META_APP_ID, clientSecret: process.env.META_APP_SECRET } : undefined;
  const linkedInApp = process.env.LINKEDIN_CLIENT_ID && process.env.LINKEDIN_CLIENT_SECRET
    ? { clientId: process.env.LINKEDIN_CLIENT_ID, clientSecret: process.env.LINKEDIN_CLIENT_SECRET } : undefined;
  const microsoftApp = process.env.MICROSOFT_CLIENT_ID && process.env.MICROSOFT_CLIENT_SECRET
    ? { clientId: process.env.MICROSOFT_CLIENT_ID, clientSecret: process.env.MICROSOFT_CLIENT_SECRET } : undefined;
  const tiktokApp = process.env.TIKTOK_APP_ID && process.env.TIKTOK_APP_SECRET
    ? { clientId: process.env.TIKTOK_APP_ID, clientSecret: process.env.TIKTOK_APP_SECRET } : undefined;
  const tiktokSocialApp = process.env.TIKTOK_CLIENT_KEY && process.env.TIKTOK_CLIENT_SECRET
    ? { clientId: process.env.TIKTOK_CLIENT_KEY, clientSecret: process.env.TIKTOK_CLIENT_SECRET } : undefined;
  const threadsApp = process.env.THREADS_APP_ID && process.env.THREADS_APP_SECRET
    ? { clientId: process.env.THREADS_APP_ID, clientSecret: process.env.THREADS_APP_SECRET } : undefined;
  const pinterestApp = process.env.PINTEREST_APP_ID && process.env.PINTEREST_APP_SECRET
    ? { clientId: process.env.PINTEREST_APP_ID, clientSecret: process.env.PINTEREST_APP_SECRET } : undefined;
  const xApp = process.env.X_CLIENT_ID && process.env.X_CLIENT_SECRET
    ? { clientId: process.env.X_CLIENT_ID, clientSecret: process.env.X_CLIENT_SECRET } : undefined;
  const stripe = process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET && process.env.STRIPE_PRICE_ID
    ? { secretKey: process.env.STRIPE_SECRET_KEY, webhookSecret: process.env.STRIPE_WEBHOOK_SECRET, priceId: process.env.STRIPE_PRICE_ID } : undefined;
  createAppServer({ db, secrets, stripe, billingSchedule: true, indexNowSchedule: process.env.INDEXNOW_SCHEDULE !== '0', autoAnalyze: true, portfolioSchedule: true, secureCookies: process.env.SECURE_COOKIES === '1', publicUrl: process.env.PUBLIC_URL, googleApp, metaApp, xApp, linkedInApp, microsoftApp, tiktokApp, tiktokSocialApp, threadsApp, pinterestApp, microsoftAds: createMicrosoftAds({ developerToken: process.env.MICROSOFT_ADS_DEVELOPER_TOKEN || undefined }), linkedIn: createLinkedIn(fetch, process.env.LINKEDIN_API_VERSION || undefined),
    linkedInAds: process.env.LINKEDIN_ADS === '1' ? createLinkedInAds(fetch, process.env.LINKEDIN_API_VERSION || undefined) : undefined,
    pinterestAds: process.env.PINTEREST_ADS === '1' ? createPinterestAds() : undefined, aiSchedule: process.env.AI_SCHEDULE !== '0',
    socialSchedule: process.env.SOCIAL_SCHEDULE !== '0', siteSchedule: process.env.SITE_SCHEDULE !== '0', rankSchedule: process.env.RANK_SCHEDULE !== '0', autoPullSchedule: process.env.AUTO_PULL_SCHEDULE !== '0', mediaRulesSchedule: process.env.MEDIA_RULES_SCHEDULE !== '0', localSchedule: process.env.LOCAL_SCHEDULE !== '0', alertsSchedule: process.env.ALERTS_SCHEDULE !== '0', reportsSchedule: process.env.REPORTS_SCHEDULE !== '0', mailer: createSesMailer(sesFromEnv(process.env)), mediaDir: process.env.MEDIA_DIR ?? '.media' })
    .listen(port, process.env.HOST ?? '127.0.0.1', () => console.log(`${BRAND} at http://127.0.0.1:${port}`));
}
