// JSON API for the agency and client screens. Every request runs as the signed-in member
// (asMember), so row-level security decides what each person sees; these handlers add
// friendly checks and messages on top, never instead.
//
//   GET  /api/session                     who you are, your workspace, your access, your agency's branding
//   GET  /api/clients                     clients you can see
//   GET  /api/api-keys                    your API keys (every key in the agency for the owner)
//   POST /api/api-keys                    { name, days: 30|90|365|0 } a read-only key acting as you; shown once (5 active)
//   POST /api/api-keys/:id/revoke         your key, or any key for the owner
//   (server.ts) GET /v1/...  and  POST /mcp  with Authorization: Bearer <key>: read routes and MCP tools (publicapi.ts)
//   POST /api/clients                     { name, domain, cms }                         team: edit
//   GET  /api/team                        people and their access                       team: view
//   POST /api/team                        { email, fullName, template, clientId? }      team: edit
//   POST /api/team/owner                  { email, fullName, password?, clientId? } add another owner (clientId: a client owner, full access to that client only); new people get that password (keep or change at first sign-in)   owners
//   POST /api/team/:id/access             { module, level }                             team: edit
//   POST /api/team/:id/active             { active }                                    team: edit
//   POST /api/agency/branding             { name, brandColor, portalDomain }            branding: edit
//   GET  /api/activity                    recent changes                                team: view
//   GET  /api/clients/:id/connections     connected accounts for a client               accounts: view
//   POST /api/clients/:id/connections/:provider  google|meta|x -> { url } to send the browser to  accounts: edit
//   POST /api/clients/:id/connections/bluesky  {handle, app_password}: connect Bluesky (no redirect)            accounts: edit
//   POST /api/connections/:id/disconnect                                                accounts: edit
//   POST /api/properties/:id/select       which site/property feeds the dashboards      accounts: edit
//   GET  /api/clients/:id/seo             Search Console and Analytics numbers          seo: view
//   GET  /api/clients/:id/ads             Meta ad spend and results                     ads: view
//   GET  /api/clients/:id/paid            paid media builder: campaigns, ad account, Pages, live-action mode   ads: view
//   POST /api/clients/:id/paid            { id?, ...fields } save a draft                ads: edit
//   POST /api/paid/:id/launch|resume      run now, or wait for approval (approve_first)  ads: edit
//   POST /api/paid/:id/budget             { dailyBudget }                                ads: edit
//   POST /api/paid/:id/pause              always at once                                 ads: edit
//   POST /api/paid/:id/approve|reject     the waiting live action                        ads: approve
//   GET  /api/clients/:id/media-buying    guardrails, pacing, AI media buyer proposals, paid keyword analysis   ads: view
//   POST /api/clients/:id/media-buying/move {from, to, amount}   applies the cross-channel budget suggestion   ads: edit
//   POST /api/clients/:id/guardrails      { dailyCap, monthlyCap, maxIncreasePct, alertPct }   ads: approve (or owner)
//   POST /api/clients/:id/media-agent     run the AI media buyer (proposals only; 10 a day)   ads: edit
//   GET  /api/clients/:id/media-rules     rules and what they did                              ads: view
//   POST /api/clients/:id/media-rules     add or change a rule (one that acts: ads approve or owner)   ads: edit
//   POST /api/clients/:id/media-rules/run run the client's rules now                             ads: edit
//   POST /api/media-rules/:id/on|off|remove                                                    ads: edit (on for one that acts: approve)
//   POST /api/proposals/:id/apply|dismiss apply through the paid media builder, or dismiss   ads: edit
//   GET  /api/clients/:id/google-ads      Google Ads results and search terms, last 30 days   ads: view
//   GET  /api/clients/:id/linkedin-ads    LinkedIn Ads results, last 30 days   ads: view
//   GET  /api/clients/:id/pinterest-ads   Pinterest Ads results, last 30 days  ads: view
//   GET  /api/clients/:id/tiktok-creator  the TikTok account's posting options (audiences, max length)   social: view
//   GET  /api/clients/:id/tiktok-ads      TikTok Ads results, last 30 days   ads: view
//   GET  /api/clients/:id/microsoft-ads   Microsoft Advertising results and search terms, last 30 days   ads: view
//   POST /api/paid/:id/negatives          { keywords } Google: add negative keywords        ads: edit
//   POST /api/agency/live-actions         { mode: immediate | approve_first }            owner
//   GET  /api/assistant                   whether the assistant has a key; whether you're the owner
//   POST /api/assistant/key               { key } the agency's Anthropic API key           owner
//   POST /api/assistant/chat              { messages: [{ role, text }], clientId?, page? } -> { answer }   (reads as you)
//   GET  /api/clients/:id/repo            the website's connected GitHub repository       site or accounts: view
//   POST /api/clients/:id/repo            { repo, branch, root, token }                   accounts: edit
//   POST /api/clients/:id/repo/disconnect                                                  accounts: edit
//   POST /api/clients/:id/site/pr         { publish? } one pull request for approved fixes (publish: and merge it)   site: edit (publish: as merge)
//   POST /api/clients/:id/site/pr/:n/merge   squash-merge it (publishes)   site: approve, or site: edit when live actions run at once
//   GET  /api/clients/:id/cms             the client's connected WordPress or Webflow site  site or accounts: view
//   POST /api/clients/:id/cms             { platform, siteUrl, username, password } | { platform, token, siteId? }   accounts: edit
//   POST /api/clients/:id/cms/disconnect                                                   accounts: edit
//   POST /api/clients/:id/site/apply      { publish? } apply approved title/description fixes in WordPress/Webflow (publish:false stages in Webflow)   as merge (staging: site edit)
//   POST /api/clients/:id/site/publish    publish changes staged in Webflow             as merge
//   GET  /api/clients/:id/site            site health: score history, latest audit, fix queue   site: view
//   POST /api/clients/:id/site/audit      audit now (background, once an hour)           site: edit
//   POST /api/site-fixes/:id              { status: approved | rejected | done }         site: approve (done: edit)
//   GET  /api/clients/:id/posts           social posts, Pages and the live-action mode   social: view
//   POST /api/clients/:id/posts           { id?, page_id, networks, message, link_url, image_url, scheduled_at }  social: edit
//   POST /api/clients/:id/posts/bulk      { csv, tz, go? } check (and with go, schedule) up to 100 posts from a CSV   social: edit
//   GET  /api/clients/:id/social-comments comments on published posts, open ones first   social: view
//   POST /api/social-comments/:id/reply   { text } reply publicly as the page   social: approve, or edit when live actions are immediate
//   POST /api/leads/:id/message-ideas {channel: email|text}  three first messages from the client's AI, nothing stored or sent   ads: edit
//   POST /api/clients/:id/studio/adapt {text, link, networks}  a version of the post per network from the client's AI, nothing stored   social: edit
//   POST /api/social-comments/:id/reply-ideas  three reply options from the client's AI, nothing stored or sent   social: edit
//   POST /api/social-comments/:id/done|reopen  mark handled without replying   social: edit
//   GET/POST /api/clients/:id/jobs, POST /api/jobs/:id   job openings to post and advertise (jobs.ts)   social: view / edit
//   GET/POST /api/clients/:id/saved-replies, POST /api/saved-replies/:id/remove   saved replies to comments (savedreplies.ts)   social: view / edit
//   GET/POST /api/clients/:id/lead-templates, POST /api/lead-templates/:id/remove   lead message templates (savedreplies.ts, 098)   ads: view / edit
//   POST /api/posts/:id/submit            publish now or schedule (approve_first: waits)  social: edit
//   POST /api/posts/:id/unschedule        back to a draft                                 social: edit
//   POST /api/posts/:id/queue             schedule a draft at the client's next free posting time    social: edit
//   GET  /api/clients/:id/posting-queue  weekly posting times, next free ones, best times so far   social: view
//   POST /api/clients/:id/posting-queue  { tz, slots: [{ day: 0-6, time: 'HH:MM' }] }   social: edit
//   POST /api/posts/:id/duplicate         a new draft with the same content                social: edit
//   GET  /api/calendar-feed, POST /api/calendar-feed (new link, stops the old), POST /api/calendar-feed/stop   the person's .ics feed of posts (105)
//   POST /api/posts/:id/copy-to {clientIds}  drafts of the post for other clients (no Page, no video); skipped ones listed   social: edit per client
//   GET  /api/clients/:id/snippets       saved snippets (hashtag sets, sign-offs)          social: view
//   POST /api/clients/:id/snippets       { name, body }                                     social: edit
//   GET  /api/clients/:id/media          image library (uploads and AI images), use counts    social or ads: view
//   POST /api/posts/:id/labels           { labels } on any post (labels stay in Ordix)            social: edit
//   POST /api/snippets/:id/remove         archive a snippet                                  social: edit
//   POST /api/clients/:id/link-tracking  { enabled, campaign } UTM tags on post links         social: edit
//   GET  /api/clients/:id/feeds          blog feeds whose new items become drafts           social: view
//   POST /api/clients/:id/feeds          { url, networks, page_id }                         social: edit
//   POST /api/feeds/:id/remove|check      turn off, or check now                            social: edit
//   POST /api/posts/:id/approve|reject                                                    social: approve
//   POST /api/clients/:id/media           { data: data:image/...;base64, name } -> { url }  social or ads: edit
//   GET  /api/clients/:id/social          Facebook Page followers and recent posts       social: view
//   GET  /api/clients/:id/ai              AI search: questions, trend, gaps              ai: view
//   POST /api/clients/:id/ai/profile      industry, services, locations                  ai: edit
//   POST /api/clients/:id/ai/questions    add questions { questions: [] }                ai: edit
//   POST /api/clients/:id/ai/seed         starter questions from the profile             ai: edit
//   POST /api/clients/:id/ai/run          check now (once a day)                         ai: edit
//   POST /api/ai-questions/:id            { active?, question?, daily? }                       ai: edit
//   POST /api/agency/ai-keys              { provider, key, model? }                      owner
//   GET  /api/clients/:id/competitors     competitor list                                competitors: view
//   POST /api/clients/:id/competitors     { name, domain } (confirmed)                   competitors: edit
//   POST /api/competitors/:id             { status: confirmed | rejected }               competitors: edit
//   GET  /api/clients/:id/competitors/analysis  crawls, comparison and change queue      competitors: view
//   POST /api/clients/:id/competitors/analyze   crawl and compare now (background)       competitors: edit
//   GET  /api/clients/:id/market          market data: discovered competitors, their ad keywords, backlink gap, ad library links   competitors: view
//   POST /api/clients/:id/market/discover | ad-keywords   paid DataForSEO pull (once a day)   competitors: edit
//   POST /api/clients/:id/market/backlinks   authority and link gap, added to Backlinks   competitors: view + backlinks: edit
//   POST /api/agency/dataforseo           { login, password } the agency's DataForSEO API login   owner
//   GET  /api/agency/budgets              DataForSEO monthly budgets (agency and per client) and this month's spend   owner
//   POST /api/agency/budgets              { clientId?, monthlyUsd, cooldownMinutes?, mode? (manual|auto), active? } set one (no clientId: every client)   owner
//   POST /api/changes/:id                 { status: approved | rejected | done }         competitors: approve (done: edit)
//   GET  /api/clients/:id/backlinks       link opportunities with quality and outreach   backlinks: view
//   POST /api/clients/:id/backlinks/discover   directories, associations, AI-cited sites backlinks: edit
//   POST /api/clients/:id/backlinks/import     { csv, of: competitor|client, competitor }  backlinks: edit
//   POST /api/clients/:id/backlinks       { url, kind }                                  backlinks: edit
//   POST /api/backlinks/:id               { status?, contact?, note?, draft? } (never sends)  backlinks: edit
//   /api/ops/...                          Ordix staff only (ordix_staff); 404 for everyone else — see handleOps
//   GET  /api/clients/:id/studio          AI studio: the client's AI, page and post drafts   site, social or accounts: view
//   POST /api/clients/:id/studio/ai       { provider, model, imageModel, key, purpose: text|image } the client's own AI key   accounts: edit
//   POST /api/clients/:id/studio/ai/disconnect {purpose}                                         accounts: edit
//   POST /api/clients/:id/studio/generate { kind: landing_page|site_page|social_post, brief, linkUrl, networks }   site edit (pages) / social edit (posts)
//   POST /api/clients/:id/alt-text   { images: [own /media/ urls], text } -> { alts } image descriptions from the client's AI looking at each image   social: edit
//   POST /api/clients/:id/studio/assist   { mode: write|shorter|friendlier|professional|hashtags|fix, text, brief, networks } -> three options, nothing stored   social: edit
//   POST /api/studio/:id                  { title?, content? } edit a draft                  as generate
//   POST /api/studio/:id/publish|unpublish  publish at /p/<name> (as merge) or take it down (site edit)
//   POST /api/studio/:id/to-social        the post becomes a Social draft                  social: edit
//   POST /api/studio/:id/image            { prompt? } an image from ChatGPT or Gemini      social: edit
//   GET  /api/clients/:id/videos          the client's video library                       social or ads: view
//   POST /api/clients/:id/videos/upload?name=   raw MP4/MOV body, up to 2 GB (server.ts)    social or ads: edit
//   POST /api/videos/:id/edit             { start, end, shape, fit, size, mute } a new edited copy (FFmpeg)   social or ads: edit
//   POST /api/videos/:id/remove           delete the files, keep the record               social or ads: edit
//   GET  /api/videos/:id/fcpxml           Final Cut Pro / DaVinci Resolve project (server.ts)   social or ads: view
//   GET  /api/clients/:id/infra           infrastructure: allowed list, credentials, actions   agency owner only (404 otherwise)
//   POST /api/clients/:id/infra/scope     { cloudflareZones, pagesProjects, githubRepos, godaddyDomains, awsAccount, awsRegion, awsServices }   owner
//   POST /api/clients/:id/infra/credentials   { provider, secret, note }                 owner
//   POST /api/infra/credentials/:id/revoke                                                 owner
//   POST /api/clients/:id/infra/read      { provider, what, target, params }  runs at once    owner
//   POST /api/clients/:id/infra/actions   { provider, action, target, params } -> diff, waits for approval   owner
//   POST /api/infra/actions/:id/approve   { code } authenticator code; non-destructive runs   owner
//   POST /api/infra/actions/:id/confirm   { target } typed target; destructive runs        owner
//   POST /api/infra/actions/:id/reject                                                     owner
//   GET  /api/clients/:id/keywords        keyword research, what the site ranks for, tracked keywords with positions   seo: view
//   POST /api/clients/:id/keywords/research   { seed, location } keyword ideas (DataForSEO; 40 a day)   seo: edit
//   POST /api/clients/:id/keywords/ranking    what the site ranks for now (once a day)       seo: edit
//   POST /api/clients/:id/keywords/track      { keywords: [{ keyword, volume, difficulty, cpc }], location, device }   seo: edit
//   POST /api/clients/:id/keywords/gap        { domains? } Content Gap vs up to 3 competitors (3 a day)   seo: edit
//   POST /api/clients/:id/keywords/check      check today's positions now                 seo: edit
//   POST /api/keywords/:id/pause|resume                                                    seo: edit
//   POST /api/keywords/:id/ai-mode          { on } also check it in Google AI Mode daily (up to 50)   seo: edit
//   GET  /api/clients/:id/traffic         traffic estimates: the client, competitors, looked-up domains   competitors: view
//   POST /api/clients/:id/traffic/compare the client and confirmed competitors (DataForSEO)   competitors: edit
//   POST /api/clients/:id/traffic/lookup  { domain } any domain (reused 20 hours; 30 a day)   competitors: edit
//   GET  /api/clients/:id/link-profile    backlink analytics: the client and looked-up domains   backlinks: view
//   POST /api/clients/:id/link-profile    { domain? } the client (empty) or any domain (reused 20 hours; 20 a day)   backlinks: edit
//   GET  /api/clients/:id/web-analytics   Ordix's own page-view stats, last 30 days vs the 30 before   seo: view
//   POST /api/clients/:id/web-analytics/enable|disable|rotate  the tracking script and its key   site: edit
//   GET  /api/posts/:id/notes             team notes on a post (POST adds one, @name emails; /api/post-notes/:id/remove)   social: view
//   GET  /api/clients/:id/leads           lead ads leads (POST .../leads/sync reads new ones; /api/leads/:id marks, /erase clears)   ads: view / edit
//   GET  /api/clients/:id/bio             link-in-bio page settings and clicks (POST saves it)          social: view / edit
//   GET  /api/clients/:id/gbp             Business Profile reviews, rating, posts (live from Google)   seo: view
//   POST /api/clients/:id/gbp/posts       { summary, ctaType?, ctaUrl? } publish a post, 10 a day   seo: approve, or edit when live actions are immediate
//   POST /api/clients/:id/gbp/posts/delete  { name } delete a post on Google                     same
//   POST /api/clients/:id/gbp/reviews/:rid/reply[/delete]  { text } reply to a review, or remove the reply   same
//   GET  /api/clients/:id/site/ai        AI-written fixes: which AI, settings, recent runs        site: view
//   POST /api/clients/:id/site/ai        { aiDrafts?, autoApprove? } write after audits; kinds approved automatically   site: approve
//   POST /api/clients/:id/site/ai/write  the AI writes waiting fixes now (5 runs an hour)       site: edit
//   GET  /api/clients/:id/indexnow        IndexNow key, whether the key file was found, recent sends   site: view
//   POST /api/clients/:id/indexnow/enable|disable|rotate|verify   key on/off/new, check the key file   site: edit
//   POST /api/clients/:id/indexnow/key-pr  pull request adding the key file (repository connected)   site: edit
//   POST /api/clients/:id/indexnow/submit  { urls } or { all: true } (latest audit's pages), 10 a day   site: edit
//   GET  /api/clients/:id/inventory       every page with clicks, flags and suggested action  seo: view
//   POST /api/clients/:id/inventory/decide { url, action, note } what to do with a page    seo: edit
//   GET  /api/clients/:id/clusters        past keyword groupings                            seo: view
//   POST /api/clients/:id/clusters        { name, method: words|serp, source: text|tracked, text }   seo: edit
//   GET  /api/clusters/:id                one grouping with its clusters                    seo: view
//   GET  /api/clients/:id/batch           past batch analyses                               competitors: view
//   POST /api/clients/:id/batch           { name, text } metrics for up to 2,000 domains/URLs (DataForSEO, 5 a day)   competitors: edit
//   GET  /api/batches/:id                 one batch with its rows                           competitors: view
//   GET  /api/clients/:id/ad-research     Google ads and Shopping research runs, the latest in full   competitors: view
//   POST /api/clients/:id/ad-research     { source: tracked|list, text, location } ads for up to 20 keywords (DataForSEO, 5 a day)   competitors: edit
//   GET  /api/ad-research/:id             one run                                           competitors: view
//   GET  /api/clients/:id/logs            server log analyses (bots, Googlebot crawl), the latest in full   site: view
//   POST /api/clients/:id/logs            { name?, text } analyse an access log (up to 30 MB, 10 a day)   site: edit
//   GET  /api/log-analyses/:id            one analysis                                      site: view
//   GET  /api/clients/:id/volatility      Google results volatility for the tracked keywords (and the agency's)   seo: view
//   GET  /api/batches/:id/csv             the same as CSV (server.ts)                       competitors: view
//   GET  /api/clients/:id/portfolios      portfolios with their latest totals                competitors: view
//   POST /api/clients/:id/portfolios      { name, text, weekly } a group of up to 200 sites (10 per client)   competitors: edit
//   GET  /api/portfolios/:id              sites, latest snapshot vs the one before, totals history   competitors: view
//   POST /api/portfolios/:id              { name?, text?, weekly?, archive? }                competitors: edit
//   POST /api/portfolios/:id/refresh      new snapshot (DataForSEO), once a day by hand      competitors: edit
//   GET  /api/clients/:id/mentions        brand mentions, link prospects, search terms      backlinks: view
//   POST /api/clients/:id/mentions/watch  { terms, exclude, weekly }                        backlinks: edit
//   POST /api/clients/:id/mentions/search search the web now (DataForSEO, 3 a day)          backlinks: edit
//   POST /api/clients/:id/mentions/check  check up to 20 pages for a link to the site      backlinks: edit
//   POST /api/mentions/:id/outreach       add the mention's site to Backlinks outreach      backlinks: edit
//   GET  /api/clients/:id/reports         reports made, schedules                         reports: view
//   POST /api/clients/:id/reports         { sections, period, note, recipients } make a PDF now (and email it)   reports: edit
//   POST /api/clients/:id/reports/schedules  { id?, name, sections, frequency, recipients, note, active }   reports: edit
//   POST /api/reports/:id/send            { recipients, note } email a report                reports: edit
//   GET  /api/reports/:id/pdf             the PDF (server.ts)                              reports: view
//   GET  /api/clients/:id/traffic-sources GA4: sessions by channel, referring sites, AI assistants, landing pages, 12 weeks   seo: view
//   GET  /api/clients/:id/search-console  Search Console insights: all queries and pages vs the prior 28 days, opportunities   seo: view
//   GET  /api/clients/:id/alerts          the client's alerts (areas the person can see) and their own choices   any of seo/site/backlinks view
//   POST /api/clients/:id/alerts/prefs    { kinds, email } which alerts this person gets                  (their own)
//   GET  /api/clients/:id/local           business profile, listings, local keywords with their latest map grid   seo: view
//   POST /api/clients/:id/local/profile   { name, address, phone, website } the official details   seo: edit
//   POST /api/clients/:id/local/find      find the Google Business Profile (DataForSEO; 5 a day)   seo: edit
//   POST /api/clients/:id/local/audit     listings check: official vs Google vs the website (not stored)   seo: edit
//   POST /api/clients/:id/local/keywords  { keyword, grid, spacing } track a map-pack keyword (up to 20)   seo: edit
//   POST /api/local-keywords/:id/scan|pause|resume   scan the grid now (once a day) / stop / restart   seo: edit
//   GET  /api/clients/:id/writing         topic research done for this client              seo: view
//   POST /api/clients/:id/writing/research   { keyword, location } Google's top 10, questions, terms (reused 3 days; 30 a day)   seo: edit
//   POST /api/clients/:id/writing/check   { keyword, location, title, description, text } score a draft (not stored)   seo: edit
//   POST /api/clients/:id/writing/page    { url, keyword, location } check a live page on the client's site (not stored)   seo: edit
//   GET  /api/billing                     plan, standing, subscription, price          agency owner only (404 otherwise)
//   POST /api/billing/checkout            -> { url } Stripe Checkout for the subscription   owner
//   POST /api/billing/portal              -> { url } Stripe's customer portal (card, invoices, cancel)   owner
//   While billing has lapsed every POST is refused (402) except billing and stopping things (see MAY_STOP).
//   GET  /api/agency/oauth-app            whether the agency uses its own Google/Meta/X app   team: view
//   POST /api/agency/oauth-app            { provider, clientId, clientSecret }           owner only
import type { IncomingMessage, ServerResponse } from 'node:http';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, issueTemporaryPassword, passwordProblem, type SignedIn, type Workspace } from './auth.ts';
import { addClient, addMember, setAccess, TEMPLATES, type Level, type Module } from './access.ts';
import type { Connections } from './connections.ts';
import type { AiSearch, Engine } from './aisearch.ts';
import type { Competitors } from './competitors.ts';
import type { Backlinks, Kind } from './backlinks.ts';
import type { Ops } from './ops.ts';
import type { PaidMedia } from './paidmedia.ts';
import type { MediaBuying } from './mediabuying.ts';
import type { MediaRules } from './mediarules.ts';
import type { Social } from './social.ts';
import type { Feeds } from './feeds.ts';
import type { Review } from './review.ts';
import type { Bio } from './bio.ts';
import type { Leads } from './leads.ts';
import type { PostNotes } from './postnotes.ts';
import type { SiteHealth } from './sitehealth.ts';
import type { Assistant } from './assistant.ts';
import type { SitePrs } from './sitepr.ts';
import type { IndexNow } from './indexnow.ts';
import type { Gbp } from './gbp.ts';
import type { FixAi } from './fixai.ts';
import type { Portfolios } from './portfolios.ts';
import type { PublicApi } from './publicapi.ts';
import type { SiteCms } from './sitecms.ts';
import type { Studio } from './studio.ts';
import type { Video } from './video.ts';
import type { Infra } from './infra.ts';
import type { MarketData } from './marketdata.ts';
import { createBudgets } from './budget.ts';
import { createSavedReplies } from './savedreplies.ts';
import { createJobs } from './jobs.ts';
import { LAPSED_MESSAGE, type Billing } from './billing.ts';
import type { Keywords } from './keywords.ts';
import type { Traffic } from './traffic.ts';
import type { LinkProfiles } from './linkprofile.ts';
import type { Writing } from './writing.ts';
import type { Local } from './local.ts';
import type { Alerts } from './alerts.ts';
import type { Reports } from './reports.ts';
import type { Mentions } from './mentions.ts';
import type { Batch } from './batch.ts';
import type { AdResearch } from './adresearch.ts';
import type { Volatility } from './volatility.ts';
import type { Logs } from './logs.ts';
import type { Clusters } from './clusters.ts';
import type { Inventory } from './inventory.ts';
import type { WebStats } from './webstats.ts';

type Member = SignedIn & { workspace: Workspace };
const LEVELS = ['none', 'view', 'edit', 'approve'];
const MODULES = ['seo', 'site', 'ads', 'social', 'ai', 'competitors', 'backlinks', 'reports', 'accounts', 'margins', 'team', 'branding'];
const KINDS = ['directory', 'association', 'citation_source', 'competitor_link', 'local', 'industry', 'media', 'other'];
// Allowed while billing has lapsed: billing itself, and stopping, taking down or disconnecting things.
const MAY_STOP = [/^\/api\/api-keys\/[^/]+\/revoke$/, /^\/api\/clients\/[^/]+\/web-analytics\/disable$/, /^\/api\/clients\/[^/]+\/indexnow\/disable$/, /^\/api\/billing\//, /^\/api\/team\/[^/]+\/active$/, /^\/api\/paid\/[^/]+\/(pause|reject)$/, /^\/api\/posts\/[^/]+\/(unschedule|reject)$/, /^\/api\/feeds\/[^/]+\/remove$/,
  /^\/api\/connections\/[^/]+\/disconnect$/, /^\/api\/clients\/[^/]+\/(repo|cms|studio\/ai)\/disconnect$/, /^\/api\/studio\/[^/]+\/unpublish$/,
  /^\/api\/videos\/[^/]+\/remove$/, /^\/api\/infra\/credentials\/[^/]+\/revoke$/, /^\/api\/infra\/actions\/[^/]+\/reject$/, /^\/api\/assistant\/chat$/, /^\/api\/keywords\/[^/]+\/pause$/, /^\/api\/local-keywords\/[^/]+\/pause$/, /^\/api\/clients\/[^/]+\/alerts\/prefs$/];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function dbMessage(e: unknown, fallback: string): string {
  const m = String((e as { stderr?: string }).stderr ?? '').match(/ERROR:\s+(.*)/);
  if (!m) return fallback;
  const msg = m[1].trim();
  if (/duplicate key value.*memberships_agency_id_person_id/.test(msg)) return 'That person is already on your team';
  if (/violates check constraint "clients_domain_check"/.test(msg)) return 'Enter a domain like example.com';
  if (/violates check constraint "agencies_portal_domain_check"/.test(msg)) return 'Enter a portal address like portal.youragency.com';
  if (/duplicate key value.*agencies_portal_domain_key/.test(msg)) return 'That portal address is already in use';
  if (/violates (check|not-null|foreign key|unique)/.test(msg)) return fallback;
  return msg;
}

export function createApi(o: { db: DbConfig; connections: Connections; ai: AiSearch; competitors: Competitors; backlinks: Backlinks; ops: Ops; paid: PaidMedia; media: MediaBuying; rules: MediaRules; social: Social; site: SiteHealth; assistant: Assistant; sitePrs: SitePrs; siteCms: SiteCms; market: MarketData; studio: Studio; video: Video; infra: Infra; billing: Billing; keywords: Keywords; traffic: Traffic; linkProfile: LinkProfiles; writing: Writing; local: Local; alerts: Alerts; reports: Reports; mentions: Mentions; batch: Batch; adResearch: AdResearch; volatility: Volatility; logs: Logs; clusters: Clusters; inventory: Inventory; web: WebStats; indexNow: IndexNow; gbp: Gbp; fixAi: FixAi; publicApi: PublicApi; portfolios: Portfolios; feeds: Feeds; review: Review; bio: Bio; leads: Leads; postNotes: PostNotes }) {
  const budgets = createBudgets({ db: o.db });
  const jobs = createJobs({ db: o.db, bioBase: o.bio.base });
  const savedReplies = createSavedReplies({ db: o.db }), leadTemplates = createSavedReplies({ db: o.db, kind: 'leads' });
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const access = (m: Member) => as<Record<Module, Level>>(m, `SELECT json_object_agg(module, level) FROM v_my_access;`);
  const need = (m: Member, mod: Module, lvl: Level) => {
    if (LEVELS.indexOf(access(m)[mod]) < LEVELS.indexOf(lvl)) throw new AuthError(403, 'Your role doesn’t allow this');
  };

  async function body(req: IncomingMessage, max = 1e5): Promise<Record<string, unknown>> {
    let raw = '';
    for await (const c of req) { raw += c; if (raw.length > max) throw new AuthError(413, 'Request too large'); }
    try { return raw ? JSON.parse(raw) : {}; } catch { throw new AuthError(400, 'Body must be JSON'); }
  }
  const str = (b: Record<string, unknown>, k: string, max = 200) => (typeof b[k] === 'string' ? (b[k] as string).trim().slice(0, max) : '');

  /** Ordix staff ops: clients Ordix operates, credentials, reads, proposals, approvals (with an authenticator code). */
  async function handleOps(req: IncomingMessage, method: string, parts: string[], m: Member): Promise<unknown> {
    if (!o.ops.isStaff(m.personId)) throw new AuthError(404, 'Not found');
    const who = m.email, id = parts[3] ?? '';
    const list = (b: Record<string, unknown>, k: string) => (Array.isArray(b[k]) ? b[k] as unknown[] : String(b[k] ?? '').split(/[\s,]+/)).map(x => String(x).trim()).filter(Boolean).slice(0, 20);
    if (method === 'GET' && parts.length === 2) return o.ops.overview(m.personId);
    if (method !== 'POST') throw new AuthError(405, 'Method not allowed');
    const b = await body(req, 5e5);
    if (parts[2] === 'clients' && parts.length === 3)
      return { id: o.ops.saveClient(m.personId, who, { id: UUID.test(str(b, 'id')) ? str(b, 'id') : undefined, name: str(b, 'name', 120), agreement: str(b, 'agreement', 500), scope: str(b, 'scope'),
        cloudflareZones: list(b, 'cloudflareZones'), pagesProjects: list(b, 'pagesProjects'), githubRepos: list(b, 'githubRepos'), awsAccount: str(b, 'awsAccount', 12), awsRegion: str(b, 'awsRegion', 30), awsServices: list(b, 'awsServices') }) };
    if (parts[2] === 'clients' && UUID.test(id) && parts[4] === 'credentials') { o.ops.addCredential(m.personId, who, id, str(b, 'provider'), typeof b.secret === 'string' ? b.secret.trim() : '', str(b, 'note', 200)); return { ok: true }; }
    if (parts[2] === 'credentials' && UUID.test(id) && parts[4] === 'revoke') { o.ops.revokeCredential(m.personId, who, id); return { ok: true }; }
    const params = (b.params && typeof b.params === 'object' ? b.params : {}) as Record<string, unknown>;
    if (parts[2] === 'read' && parts.length === 3) return o.ops.read(str(b, 'clientId'), str(b, 'provider'), str(b, 'what'), str(b, 'target', 200), params);
    if (parts[2] === 'actions' && parts.length === 3) return { id: await o.ops.propose(who, str(b, 'clientId'), str(b, 'provider'), str(b, 'action'), str(b, 'target', 200), params) };
    if (parts[2] === 'actions' && UUID.test(id) && parts[4] === 'approve') return o.ops.approve(m.personId, who, id, str(b, 'code', 10));
    if (parts[2] === 'actions' && UUID.test(id) && parts[4] === 'confirm') return o.ops.confirm(m.personId, who, id, str(b, 'target', 200));
    if (parts[2] === 'actions' && UUID.test(id) && parts[4] === 'reject') { o.ops.reject(m.personId, who, id); return { ok: true }; }
    if (parts[2] === 'tokens' && parts.length === 3) return o.ops.createToken(m.personId, who, str(b, 'name', 80));
    if (parts[2] === 'tokens' && UUID.test(id) && parts[4] === 'revoke') { o.ops.revokeToken(m.personId, who, id); return { ok: true }; }
    throw new AuthError(404, 'Not found');
  }

  /** Handles /api/*; the caller has already required a signed-in member. */
  async function handle(req: IncomingMessage, res: ServerResponse, path: string, m: Member): Promise<unknown> {
    const method = req.method ?? 'GET';
    const parts = path.split('/').filter(Boolean);   // ['api', ...]

    if (parts[1] === 'ops') return handleOps(req, method, parts, m);
    if (method !== 'GET' && !MAY_STOP.some(r => r.test(path)) && !o.billing.mayAct(m)) throw new AuthError(402, LAPSED_MESSAGE);

    if (method === 'GET' && path === '/api/billing') return o.billing.overview(m);
    if (method === 'POST' && path === '/api/billing/checkout') return o.billing.checkout(m);
    if (method === 'POST' && path === '/api/billing/portal') return o.billing.portal(m);

    if (method === 'GET' && path === '/api/session') {
      const agency = as<{ name: string; brandColor: string; portalDomain: string | null; slug: string }>(m,
        `SELECT json_build_object('name', name, 'slug', slug, 'brandColor', brand_color, 'portalDomain', portal_domain) FROM agencies;`);
      return { person: { email: m.email, fullName: m.fullName }, staff: o.ops.isStaff(m.personId), workspace: m.workspace, workspaces: m.workspaces, access: access(m), agency,
               billing: o.billing.enabled ? o.billing.standing(m) : null,
               templates: Object.entries(TEMPLATES).map(([key, t]) => ({ key, title: t.title, clientLevel: t.clientLevel })) };
    }

    if (method === 'GET' && path === '/api/api-keys') return o.publicApi.list(m);
    if (method === 'POST' && path === '/api/api-keys') return o.publicApi.create(m, await body(req));
    if (method === 'POST' && parts[1] === 'api-keys' && UUID.test(parts[2] ?? '') && parts[3] === 'revoke' && parts.length === 4) return o.publicApi.revoke(m, parts[2]);

    if (method === 'GET' && path === '/api/week') return o.social.week(m);
    if (method === 'GET' && path === '/api/calendar-feed') return o.social.calendarFeed(m);
    if (method === 'POST' && path === '/api/calendar-feed') return o.social.makeCalendarFeed(m);
    if (method === 'POST' && path === '/api/calendar-feed/stop') return o.social.stopCalendarFeed(m);
    if (method === 'GET' && path === '/api/clients') {
      return as(m, `SELECT coalesce(json_agg(json_build_object('id', c.id, 'name', c.name, 'domain', c.domain, 'cms', c.cms,
                      'connected', (SELECT count(*) FROM connections x WHERE x.client_id = c.id AND x.status = 'connected')) ORDER BY c.name), '[]')
                    FROM clients c WHERE c.archived_at IS NULL;`);
    }
    if (method === 'POST' && path === '/api/clients') {
      need(m, 'team', 'edit');
      const b = await body(req);
      const name = str(b, 'name', 120);
      if (!name) throw new AuthError(400, 'Enter the client’s name');
      const cms = ['wordpress', 'webflow', 'other'].includes(str(b, 'cms')) ? str(b, 'cms') as 'wordpress' | 'webflow' | 'other' : 'other';
      const domain = str(b, 'domain').toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
      let id: string;
      try { id = addClient(o.db, m.workspace.membershipId, m.email, { name, domain, cms }); }
      catch (e) { throw new AuthError(400, dbMessage(e, 'Check the client details')); }
      o.billing.afterClientAdded(m);   // the subscription follows the number of active clients
      return { id };
    }

    if (method === 'GET' && path === '/api/team') {
      need(m, 'team', 'view');
      return as(m, `
        SELECT coalesce(json_agg(json_build_object(
          'id', mb.id, 'name', p.full_name, 'email', p.email, 'title', mb.title, 'isOwner', mb.is_owner, 'active', mb.active,
          'clientId', mb.client_id, 'client', c.name,
          'access', (SELECT json_object_agg(mo.code, access_level(mb.id, mo.code)) FROM modules mo)
        ) ORDER BY mb.is_owner DESC, mb.client_id NULLS FIRST, p.full_name), '[]')
        FROM memberships mb JOIN people p ON p.id = mb.person_id LEFT JOIN clients c ON c.id = mb.client_id;`);
    }
    if (method === 'POST' && path === '/api/team/owner') {
      // Owners only: add another owner (full access everywhere). A person new to Ordix gets the password the owner typed
      // (or a generated one), which they may keep or change at first sign-in; anyone already known keeps their sign-in.
      if (!m.workspace.isOwner || m.workspace.clientId) throw new AuthError(403, 'Only an owner can add another owner');
      const b = await body(req);
      const email = str(b, 'email').toLowerCase(), fullName = str(b, 'fullName', 120), typed = typeof b.password === 'string' ? b.password : '';
      const forClient = str(b, 'clientId');   // set: an owner of that one client (its team, full access there; owners proper are agency-wide)
      if (forClient && !(UUID.test(forClient) && query<boolean>(o.db, `SELECT to_json(EXISTS (SELECT 1 FROM clients WHERE id = :'c'::uuid AND agency_id = (SELECT agency_id FROM memberships WHERE id = :'me'::uuid) AND archived_at IS NULL));`, { c: forClient, me: m.workspace.membershipId })))
        throw new AuthError(400, 'Choose one of your clients');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AuthError(400, 'Enter a valid email');
      if (!fullName) throw new AuthError(400, 'Enter their name');
      if (typed) { const problem = passwordProblem(typed); if (problem) throw new AuthError(400, `Password: ${problem.charAt(0).toLowerCase()}${problem.slice(1)}`); }
      let membershipId: string;
      try {
        if (forClient) {
          const access = Object.fromEntries(query<string[]>(o.db, `SELECT coalesce(json_agg(code), '[]') FROM modules WHERE NOT agency_only;`).map(c => [c, 'approve']));
          membershipId = addMember(o.db, m.workspace.membershipId, m.email, { email, fullName, template: 'client_admin', clientId: forClient, title: 'Client owner', access });
        } else membershipId = addMember(o.db, m.workspace.membershipId, m.email, { email, fullName, template: 'analyst', title: 'Owner' });
        if (!forClient) query(o.db, `BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
          UPDATE memberships SET is_owner = true WHERE id = :'id'::uuid AND agency_id = (SELECT agency_id FROM memberships WHERE id = :'me'::uuid); SELECT 'null'::json; COMMIT;`,
          { actor: m.email, id: membershipId, me: m.workspace.membershipId });
      } catch (e) { throw new AuthError(400, dbMessage(e, 'Check the details and try again')); }
      const personId = query<string>(o.db, `SELECT to_json(person_id) FROM memberships WHERE id = :'m'::uuid;`, { m: membershipId });
      const isNew = query<boolean>(o.db, `SELECT to_json(NOT EXISTS (SELECT 1 FROM person_sign_in WHERE person_id = :'p'::uuid)
          AND (SELECT count(*) FROM memberships WHERE person_id = :'p'::uuid) = 1);`, { p: personId });
      const password = isNew ? issueTemporaryPassword(o.db, personId, { resetMfa: false, password: typed || undefined, mayKeep: true }, m.email).temporaryPassword : null;
      return { membershipId, password, existing: !isNew };
    }
    if (method === 'POST' && path === '/api/team') {
      need(m, 'team', 'edit');
      const b = await body(req);
      const email = str(b, 'email').toLowerCase(), fullName = str(b, 'fullName', 120), template = str(b, 'template');
      const clientId = str(b, 'clientId');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AuthError(400, 'Enter a valid email');
      if (!fullName) throw new AuthError(400, 'Enter their name');
      if (!TEMPLATES[template]) throw new AuthError(400, 'Choose a role');
      if (TEMPLATES[template].clientLevel && !UUID.test(clientId)) throw new AuthError(400, 'Choose which client they work for');
      let membershipId: string;
      try {
        membershipId = addMember(o.db, m.workspace.membershipId, m.email, { email, fullName, template, clientId: TEMPLATES[template].clientLevel ? clientId : undefined });
      } catch (e) { throw new AuthError(400, dbMessage(e, 'Check the details and try again')); }
      // A brand-new person gets a one-time temporary password to pass on (until invite emails exist).
      // Anyone already known to Ordix (a login, or a place in any other agency) keeps their own
      // sign-in untouched: one agency must never be able to set a password for another agency's person.
      const personId = query<string>(o.db, `SELECT to_json(person_id) FROM memberships WHERE id = :'m'::uuid;`, { m: membershipId });
      const isNew = query<boolean>(o.db, `SELECT to_json(NOT EXISTS (SELECT 1 FROM person_sign_in WHERE person_id = :'p'::uuid)
          AND (SELECT count(*) FROM memberships WHERE person_id = :'p'::uuid) = 1);`, { p: personId });
      const temporaryPassword = isNew ? issueTemporaryPassword(o.db, personId, { resetMfa: false }, m.email).temporaryPassword : null;
      return { membershipId, temporaryPassword };
    }
    if (method === 'POST' && parts[1] === 'team' && UUID.test(parts[2] ?? '') && (parts[3] === 'access' || parts[3] === 'active') && parts.length === 4) {
      need(m, 'team', 'edit');
      const b = await body(req);
      const target = parts[2];
      if (target === m.workspace.membershipId && parts[3] === 'active') throw new AuthError(400, 'You can’t deactivate yourself');
      try {
        if (parts[3] === 'access') {
          const mod = str(b, 'module'), lvl = str(b, 'level');
          if (!MODULES.includes(mod) || !LEVELS.includes(lvl)) throw new AuthError(400, 'Choose an area and a level');
          setAccess(o.db, m.workspace.membershipId, m.email, target, mod as Module, lvl as Level);
        } else {
          const n = as<number>(m, `WITH u AS (UPDATE memberships SET active = :'a'::boolean WHERE id = :'t'::uuid RETURNING 1) SELECT count(*) FROM u;`,
            { a: String(b.active === true), t: target });
          if (!n) throw new AuthError(404, 'Person not found');
        }
      } catch (e) { if (e instanceof AuthError) throw e; throw new AuthError(400, dbMessage(e, 'That change isn’t allowed')); }
      return { ok: true };
    }

    if (method === 'POST' && path === '/api/agency/live-actions') { o.paid.setMode(m, str(await body(req), 'mode')); return { ok: true }; }
    if (parts[1] === 'assistant') {
      if (method === 'GET' && parts.length === 2) return o.assistant.status(m);
      if (method === 'POST' && parts[2] === 'key' && parts.length === 3) { o.assistant.saveKey(m, str(await body(req), 'key', 300)); return { ok: true }; }
      if (method === 'POST' && parts[2] === 'chat' && parts.length === 3) {
        const b = await body(req, 2e5);
        return o.assistant.chat(m, Array.isArray(b.messages) ? b.messages as { role: string; text: string }[] : [], { clientId: str(b, 'clientId', 40) || undefined, page: str(b, 'page', 40) || undefined });
      }
      throw new AuthError(404, 'Not found');
    }
    if (parts[1] === 'site-fixes' && UUID.test(parts[2] ?? '') && parts.length === 3 && method === 'POST') {
      const st = str(await body(req), 'status');
      if (st !== 'approved' && st !== 'rejected' && st !== 'done') throw new AuthError(400, 'Choose approved, rejected or done');
      o.site.decide(m, parts[2], st); return { ok: true };
    }
    if (parts[1] === 'posts' && UUID.test(parts[2] ?? '') && parts.length === 4 && method === 'POST') {
      const id = parts[2];
      if (parts[3] === 'submit') return o.social.submit(m, id);
      if (parts[3] === 'unschedule') return { post: o.social.unschedule(m, id) };
      if (parts[3] === 'queue') return o.social.addToQueue(m, id);
      if (parts[3] === 'duplicate') return { post: o.social.duplicate(m, id) };
      if (parts[3] === 'copy-to') return o.social.copyTo(m, id, (await body(req)).clientIds);
      if (parts[3] === 'stop-repeat') return { post: o.social.stopRepeat(m, id) };
      if (parts[3] === 'notes') return await o.postNotes.add(m, id, await body(req));
      if (parts[3] === 'labels') { const b = await body(req); return { post: o.social.setLabels(m, id, b.labels) }; }
      if (parts[3] === 'approve' || parts[3] === 'reject') return { post: await o.social.decide(m, id, parts[3] === 'approve') };
      throw new AuthError(404, 'Not found');
    }
    if (parts[1] === 'media-rules' && UUID.test(parts[2] ?? '') && parts.length === 4 && method === 'POST' && ['on', 'off', 'remove'].includes(parts[3]))
      return o.rules.setState(m, parts[2], parts[3] as 'on' | 'off' | 'remove');
    if (parts[1] === 'proposals' && UUID.test(parts[2] ?? '') && parts.length === 4 && method === 'POST') {
      if (parts[3] === 'apply') return o.media.apply(m, parts[2]);
      if (parts[3] === 'dismiss') return o.media.dismiss(m, parts[2]);
      throw new AuthError(404, 'Not found');
    }
    if (parts[1] === 'paid' && UUID.test(parts[2] ?? '') && parts.length === 4 && method === 'POST') {
      const b = await body(req), id = parts[2];
      if (parts[3] === 'launch' || parts[3] === 'resume') return o.paid.live(m, id, parts[3]);
      if (parts[3] === 'budget') return o.paid.live(m, id, 'budget', Number(b.dailyBudget));
      if (parts[3] === 'pause') return { campaign: await o.paid.pause(m, id) };
      if (parts[3] === 'negatives') return { campaign: await o.paid.addNegatives(m, id, b.keywords) };
      if (parts[3] === 'approve' || parts[3] === 'reject') return { campaign: await o.paid.decide(m, id, parts[3] === 'approve') };
      throw new AuthError(404, 'Not found');
    }

    if (method === 'POST' && path === '/api/agency/branding') {
      need(m, 'branding', 'edit');
      const b = await body(req);
      const name = str(b, 'name', 80), color = str(b, 'brandColor'), portal = str(b, 'portalDomain').toLowerCase();
      if (!name) throw new AuthError(400, 'Enter your agency’s name');
      if (!/^#[0-9A-Fa-f]{6}$/.test(color)) throw new AuthError(400, 'Choose a color');
      try {
        as(m, `UPDATE agencies SET name = :'n', brand_color = :'c', portal_domain = nullif(:'p', '') WHERE id = current_agency_id(); SELECT 'null'::json;`,
          { n: name, c: color, p: portal });
      } catch (e) { throw new AuthError(400, dbMessage(e, 'Check the branding details')); }
      return { ok: true };
    }

    if (method === 'GET' && path === '/api/activity') {
      need(m, 'team', 'view');
      return as(m, `SELECT coalesce(json_agg(r), '[]') FROM (
        SELECT at, actor, action, entity, entity_id AS "entityId",
          CASE WHEN entity = 'memberships' THEN (SELECT full_name FROM people WHERE id = (coalesce(after, before) ->> 'person_id')::uuid)
               WHEN entity = 'membership_access' THEN (SELECT p.full_name FROM memberships mb JOIN people p ON p.id = mb.person_id
                                                        WHERE mb.id = (coalesce(after, before) ->> 'membership_id')::uuid)
               ELSE coalesce(after ->> 'name', before ->> 'name') END AS label,
          coalesce(after ->> 'title', before ->> 'title') AS title,
          CASE WHEN action = 'update' THEN (SELECT json_agg(k) FROM jsonb_object_keys(after) k WHERE after -> k IS DISTINCT FROM before -> k) END AS changed,
          after ->> 'module' AS module, after ->> 'level' AS level
        FROM audit_log ORDER BY id DESC LIMIT 100) r;`);
    }

    // Connected accounts
    if (parts[1] === 'clients' && UUID.test(parts[2] ?? '')) {
      const clientId = parts[2];
      if (method === 'GET' && parts[3] === 'connections' && parts.length === 4) { need(m, 'accounts', 'view'); return o.connections.list(m, clientId); }
      if (method === 'POST' && parts[3] === 'connections' && (parts[4] === 'google' || parts[4] === 'meta' || parts[4] === 'x' || parts[4] === 'linkedin' || parts[4] === 'microsoft' || parts[4] === 'tiktok' || parts[4] === 'tiktok_social' || parts[4] === 'threads' || parts[4] === 'pinterest') && parts.length === 5)
        return { url: o.connections.start(m, clientId, parts[4]) };
      if (method === 'POST' && parts[3] === 'connections' && parts[4] === 'bluesky' && parts.length === 5) return { clientId: await o.connections.connectBluesky(m, clientId, await body(req)) };
      if (method === 'GET' && parts[3] === 'seo' && parts.length === 4) return o.connections.seo(m, clientId);
      if (method === 'GET' && parts[3] === 'search-console' && parts.length === 4) return o.connections.searchInsights(m, clientId);
      if (method === 'GET' && parts[3] === 'traffic-sources' && parts.length === 4) return o.connections.trafficSources(m, clientId);
      if (method === 'GET' && parts[3] === 'ads' && parts.length === 4) return o.connections.ads(m, clientId);
      if (method === 'GET' && parts[3] === 'ads' && parts[4] === 'fatigue' && parts.length === 5) return o.connections.adFatigue(m, clientId);
      if (method === 'GET' && parts[3] === 'paid' && parts.length === 4) return o.paid.overview(m, clientId);
      if (method === 'GET' && parts[3] === 'posts' && parts.length === 4) return o.social.overview(m, clientId);
      if (method === 'GET' && parts[3] === 'social-comments' && parts.length === 4) return o.social.comments(m, clientId);
      if (method === 'POST' && parts[3] === 'content-mix' && parts.length === 4) return o.social.saveMix(m, clientId, await body(req));
      if (method === 'POST' && parts[3] === 'post-words' && parts.length === 4) return o.social.savePostWords(m, clientId, await body(req));
      if (method === 'POST' && parts[3] === 'comment-filter' && parts.length === 4) return await o.social.saveCommentFilter(m, clientId, await body(req));
      if (parts[3] === 'jobs' && parts.length === 4) {
        if (method === 'GET') return jobs.list(m, clientId);
        if (method === 'POST') return jobs.add(m, clientId, await body(req));
      }
      if (parts[3] === 'saved-replies' && parts.length === 4) {
        if (method === 'GET') return savedReplies.list(m, clientId);
        if (method === 'POST') return savedReplies.add(m, clientId, await body(req));
      }
      if (parts[3] === 'lead-templates' && parts.length === 4) {
        if (method === 'GET') return leadTemplates.list(m, clientId);
        if (method === 'POST') return leadTemplates.add(m, clientId, await body(req));
      }
      if (method === 'GET' && parts[3] === 'posting-queue' && parts.length === 4) return o.social.queue(m, clientId);
      if (method === 'GET' && parts[3] === 'snippets' && parts.length === 4) return o.social.snippets(m, clientId);
      if (method === 'GET' && parts[3] === 'feeds' && parts.length === 4) return o.feeds.feeds(m, clientId);
      if (method === 'GET' && parts[3] === 'review-links' && parts.length === 4) return o.review.list(m, clientId);
      if (method === 'GET' && parts[3] === 'bio' && parts.length === 4) return o.bio.get(m, clientId);
      if (method === 'GET' && parts[3] === 'leads' && parts.length === 4) return o.leads.list(m, clientId);
      if (method === 'GET' && parts[3] === 'lead-reply' && parts.length === 4) return o.leads.getReply(m, clientId);
      if (method === 'GET' && parts[3] === 'lead-web-form' && parts.length === 4) return o.leads.getWebForm(m, clientId);
      if (method === 'POST' && parts[3] === 'lead-web-form' && parts.length === 4) return o.leads.saveWebForm(m, clientId, await body(req));
      if (method === 'GET' && parts[3] === 'lead-rotation' && parts.length === 4) return o.leads.getRotation(m, clientId);
      if (method === 'POST' && parts[3] === 'lead-rotation' && parts.length === 4) return o.leads.saveRotation(m, clientId, await body(req));
      if (method === 'GET' && parts[3] === 'lead-goal' && parts.length === 4) return o.leads.getGoal(m, clientId);
      if (method === 'POST' && parts[3] === 'lead-goal' && parts.length === 4) return o.leads.saveGoal(m, clientId, await body(req));
      if (method === 'GET' && parts[3] === 'lead-quality' && parts.length === 4) return o.leads.getQuality(m, clientId);
      if (method === 'POST' && parts[3] === 'lead-quality' && parts.length === 4) return o.leads.saveQuality(m, clientId, await body(req));
      if (method === 'POST' && parts[3] === 'lead-reply' && parts.length === 4) return await o.leads.saveReply(m, clientId, await body(req));
      if (method === 'POST' && parts[3] === 'leads' && parts[4] === 'sync' && parts.length === 5) return await o.leads.sync(m, clientId);
      if (method === 'GET' && parts[3] === 'leads' && parts[4] === 'campaigns' && parts.length === 5) return await o.leads.byCampaign(m, clientId);
      if (method === 'GET' && parts[3] === 'leads' && parts[4] === 'answers' && parts.length === 5) return o.leads.answers(m, clientId);
      if (method === 'GET' && parts[3] === 'leads' && parts[4] === 'team' && parts.length === 5) return o.leads.teamStats(m, clientId);
      if (method === 'POST' && parts[3] === 'leads' && parts[4] === 'import' && parts.length === 5) return o.leads.importCsv(m, clientId, await body(req, 2.1e6));
      if (method === 'POST' && parts[3] === 'leads' && parts[4] === 'bulk' && parts.length === 5) return await o.leads.bulk(m, clientId, await body(req));
      if (method === 'GET' && parts[3] === 'leads' && parts[4] === 'sources' && parts.length === 5) return o.leads.sourceStats(m, clientId);
      if (method === 'GET' && parts[3] === 'leads' && parts[4] === 'not-fit' && parts.length === 5) return o.leads.notFitStats(m, clientId);
      if (method === 'GET' && parts[3] === 'leads' && parts[4] === 'timing' && parts.length === 5) return o.leads.timing(m, clientId, new URL(req.url ?? '/', 'http://x').searchParams.get('tz') ?? '');
      if (method === 'POST' && parts[3] === 'bio' && parts.length === 4) return o.bio.save(m, clientId, await body(req));
      if (method === 'POST' && parts[3] === 'review-links' && parts.length === 4) return o.review.make(m, clientId, await body(req));
      if (method === 'POST' && parts[3] === 'feeds' && parts.length === 4) return o.feeds.addFeed(m, clientId, await body(req));
      if (method === 'POST' && parts[3] === 'snippets' && parts.length === 4) { const b = await body(req); return o.social.saveSnippet(m, clientId, b.name, b.body); }
      if (method === 'POST' && parts[3] === 'link-tracking' && parts.length === 4) { const b = await body(req); return o.social.setLinkTracking(m, clientId, b.enabled, b.campaign); }
      if (method === 'POST' && parts[3] === 'posting-queue' && parts.length === 4) { const b = await body(req); return o.social.setQueue(m, clientId, b.tz, b.slots); }
      if (method === 'GET' && parts[3] === 'site' && parts.length === 4) {
        o.site.overview(m, clientId);                                     // checks access before anything reaches GitHub
        await o.sitePrs.sync(clientId).catch(e => console.error(e));      // merged pull requests mark their fixes done
        return { ...o.site.overview(m, clientId), repo: o.sitePrs.info(m, clientId), cms: o.siteCms.info(m, clientId), mayMerge: o.sitePrs.mayMerge(m, clientId) };
      }
      if (method === 'POST' && parts[3] === 'site' && parts[4] === 'apply' && parts.length === 5) {
        const b = await body(req);
        return o.siteCms.apply(m, clientId, b.publish !== false);
      }
      if (method === 'POST' && parts[3] === 'site' && parts[4] === 'publish' && parts.length === 5) return o.siteCms.publishStaged(m, clientId);
      if (method === 'GET' && parts[3] === 'cms' && parts.length === 4) return { cms: o.siteCms.info(m, clientId) };
      if (method === 'POST' && parts[3] === 'cms' && parts.length === 4) {
        const b = await body(req);
        const s = (k: string) => typeof b[k] === 'string' ? (b[k] as string).slice(0, 500) : '';
        return { cms: await o.siteCms.connect(m, clientId, { platform: s('platform'), siteUrl: s('siteUrl'), username: s('username'), password: s('password'), token: s('token'), siteId: s('siteId') }) };
      }
      if (method === 'POST' && parts[3] === 'cms' && parts[4] === 'disconnect' && parts.length === 5) { o.siteCms.disconnect(m, clientId); return { ok: true }; }
      if (method === 'POST' && parts[3] === 'site' && parts[4] === 'pr' && parts.length === 5) {
        const b = await body(req);
        return b.publish === true ? o.sitePrs.openAndMerge(m, clientId) : o.sitePrs.open(m, clientId);
      }
      if (method === 'POST' && parts[3] === 'site' && parts[4] === 'pr' && /^\d+$/.test(parts[5] ?? '') && parts[6] === 'merge' && parts.length === 7)
        return o.sitePrs.merge(m, clientId, Number(parts[5]));
      if (method === 'GET' && parts[3] === 'repo' && parts.length === 4) return { repo: o.sitePrs.info(m, clientId) };
      if (method === 'POST' && parts[3] === 'repo' && parts.length === 4) {
        const b = await body(req);
        return o.sitePrs.connect(m, clientId, str(b, 'repo', 200), str(b, 'branch', 100), str(b, 'root', 200), typeof b.token === 'string' ? b.token : '');
      }
      if (method === 'POST' && parts[3] === 'repo' && parts[4] === 'disconnect' && parts.length === 5) { o.sitePrs.disconnect(m, clientId); return { ok: true }; }
      if (parts[3] === 'gbp') {
        if (method === 'GET' && parts.length === 4) return o.gbp.overview(m, clientId);
        if (method === 'POST' && parts[4] === 'posts' && parts.length === 5) return o.gbp.post(m, clientId, await body(req));
        if (method === 'POST' && parts[4] === 'posts' && parts[5] === 'delete' && parts.length === 6) return o.gbp.deletePost(m, clientId, str(await body(req), 'name', 400));
        if (method === 'POST' && parts[4] === 'reviews' && parts[6] === 'reply' && parts.length === 7) return o.gbp.reply(m, clientId, parts[5] ?? '', (await body(req)).text);
        if (method === 'POST' && parts[4] === 'reviews' && parts[6] === 'reply' && parts[7] === 'delete' && parts.length === 8) return o.gbp.deleteReply(m, clientId, parts[5] ?? '');
      }
      if (parts[3] === 'indexnow') {
        if (method === 'GET' && parts.length === 4) return o.indexNow.info(m, clientId);
        if (method === 'POST' && parts.length === 5 && ['enable', 'disable', 'rotate'].includes(parts[4])) return o.indexNow.setup(m, clientId, parts[4] as 'enable' | 'disable' | 'rotate');
        if (method === 'POST' && parts[4] === 'verify' && parts.length === 5) return o.indexNow.verify(m, clientId);
        if (method === 'POST' && parts[4] === 'key-pr' && parts.length === 5) return o.indexNow.keyFilePr(m, clientId);
        if (method === 'POST' && parts[4] === 'submit' && parts.length === 5) return o.indexNow.submit(m, clientId, await body(req));
      }
      if (parts[3] === 'site' && parts[4] === 'ai') {
        if (method === 'GET' && parts.length === 5) return o.fixAi.info(m, clientId);
        if (method === 'POST' && parts.length === 5) return o.fixAi.setSettings(m, clientId, await body(req));
        if (method === 'POST' && parts[5] === 'write' && parts.length === 6) return o.fixAi.draft(m, clientId);
      }
      if (method === 'POST' && parts[3] === 'site' && parts[4] === 'audit' && parts.length === 5) { const { started } = o.site.start(m, clientId); return { started }; }
      if (method === 'POST' && parts[3] === 'posts' && parts[4] === 'bulk' && parts.length === 5) {
        const b = await body(req, 1.2e6);
        return o.social.bulk(m, clientId, typeof b.csv === 'string' ? b.csv : '', str(b, 'tz', 64) || 'UTC', b.go === true);
      }
      if (method === 'POST' && parts[3] === 'posts' && parts.length === 4) {
        const b = await body(req);
        return o.social.saveDraft(m, clientId, UUID.test(str(b, 'id')) ? str(b, 'id') : null, b);
      }
      if (method === 'GET' && parts[3] === 'media' && parts.length === 4) return o.social.library(m, clientId);
      if (method === 'POST' && parts[3] === 'media' && parts.length === 4) {
        const b = await body(req, 12e6);
        return o.social.upload(m, clientId, typeof b.data === 'string' ? b.data : '', str(b, 'name'));
      }
      if (method === 'GET' && parts[3] === 'media-buying' && parts.length === 4) return o.media.overview(m, clientId);
      if (method === 'POST' && parts[3] === 'media-buying' && parts[4] === 'move' && parts.length === 5) return o.media.moveBudget(m, clientId, await body(req));
      if (method === 'GET' && parts[3] === 'google-ads' && parts.length === 4) return o.connections.googleAdsReport(m, clientId);
      if (method === 'GET' && parts[3] === 'microsoft-ads' && parts.length === 4) return o.connections.microsoftAdsReport(m, clientId);
      if (method === 'GET' && parts[3] === 'tiktok-creator' && parts.length === 4) return o.social.tiktokCreator(m, clientId);
      if (method === 'GET' && parts[3] === 'tiktok-ads' && parts.length === 4) return o.connections.tiktokAdsReport(m, clientId);
      if (method === 'GET' && parts[3] === 'linkedin-ads' && parts.length === 4) return o.connections.linkedInAdsReport(m, clientId);
      if (method === 'GET' && parts[3] === 'pinterest-ads' && parts.length === 4) return o.connections.pinterestAdsReport(m, clientId);
      if (method === 'POST' && parts[3] === 'guardrails' && parts.length === 4) return { guardrails: o.media.setGuardrails(m, clientId, await body(req)) };
      if (method === 'POST' && parts[3] === 'media-agent' && parts.length === 4) return o.media.runAgent(m, clientId);
      if (method === 'GET' && parts[3] === 'media-rules' && parts.length === 4) return o.rules.list(m, clientId);
      if (method === 'POST' && parts[3] === 'media-rules' && parts.length === 4) return o.rules.save(m, clientId, await body(req));
      if (method === 'POST' && parts[3] === 'media-rules' && parts[4] === 'run' && parts.length === 5) { const b = await body(req); return o.rules.runNow(m, clientId, typeof b.rule === 'string' ? b.rule : undefined); }
      if (method === 'POST' && parts[3] === 'paid' && parts.length === 4) {
        const b = await body(req);
        return o.paid.saveDraft(m, clientId, UUID.test(str(b, 'id')) ? str(b, 'id') : null, b);
      }
      if (method === 'GET' && parts[3] === 'social' && parts.length === 4) return o.connections.social(m, clientId);
      // AI search
      if (method === 'GET' && parts[3] === 'ai' && parts.length === 4) return o.ai.overview(m, clientId);
      if (method === 'POST' && parts[3] === 'ai' && parts.length === 5) {
        const b = await body(req);
        const list = (k: string) => (Array.isArray(b[k]) ? (b[k] as unknown[]) : []).filter((x): x is string => typeof x === 'string').map(x => x.trim().slice(0, 120)).filter(Boolean).slice(0, 20);
        if (parts[4] === 'profile') { o.ai.saveProfile(m, clientId, { industry: str(b, 'industry', 120), services: list('services'), locations: list('locations') }); return { ok: true }; }
        if (parts[4] === 'questions') return { added: o.ai.addQuestions(m, clientId, (Array.isArray(b.questions) ? b.questions : [b.question]).filter((x): x is string => typeof x === 'string').slice(0, 50)) };
        if (parts[4] === 'seed') return { added: o.ai.seed(m, clientId) };
        if (parts[4] === 'run') return o.ai.runNow(m, clientId);
      }
      // Competitors
      if (parts[3] === 'competitors' && parts.length === 4) {
        if (method === 'GET') return o.ai.competitors(m, clientId);
        if (method === 'POST') { const b = await body(req); o.ai.addCompetitor(m, clientId, str(b, 'name', 120), str(b, 'domain', 200)); return { ok: true, analysis: o.competitors.startForNew(m, clientId).analysis }; }
      }
      if (method === 'GET' && parts[3] === 'competitors' && parts[4] === 'analysis' && parts.length === 5) return o.competitors.overview(m, clientId);
      if (parts[3] === 'infra') {
        if (method === 'GET' && parts.length === 4) return o.infra.overview(m, clientId);
        if (method === 'POST' && parts.length === 5) {
          const b = await body(req, 5e5);
          const list = (k: string) => (Array.isArray(b[k]) ? b[k] as unknown[] : String(b[k] ?? '').split(/[\s,]+/)).map(x => String(x).trim()).filter(Boolean).slice(0, 20);
          const params = (b.params && typeof b.params === 'object' ? b.params : {}) as Record<string, unknown>;
          if (parts[4] === 'scope') { o.infra.saveScope(m, clientId, { cloudflareZones: list('cloudflareZones'), pagesProjects: list('pagesProjects'), githubRepos: list('githubRepos'),
            godaddyDomains: list('godaddyDomains'), awsAccount: str(b, 'awsAccount', 12), awsRegion: str(b, 'awsRegion', 30), awsServices: list('awsServices') }); return { ok: true }; }
          if (parts[4] === 'credentials') { o.infra.addCredential(m, clientId, str(b, 'provider'), typeof b.secret === 'string' ? b.secret.trim().slice(0, 4000) : '', str(b, 'note', 200)); return { ok: true }; }
          if (parts[4] === 'read') return o.infra.read(m, clientId, str(b, 'provider'), str(b, 'what'), str(b, 'target', 200), params);
          if (parts[4] === 'actions') return o.infra.propose(m, clientId, str(b, 'provider'), str(b, 'action'), str(b, 'target', 200), params);
        }
      }
      if (method === 'GET' && parts[3] === 'videos' && parts.length === 4) return o.video.list(m, clientId);
      if (method === 'GET' && parts[3] === 'studio' && parts.length === 4) return o.studio.overview(m, clientId);
      if (method === 'POST' && parts[3] === 'studio' && parts[4] === 'ai' && parts.length === 5) {
        const b = await body(req);
        return o.studio.connect(m, clientId, { provider: str(b, 'provider'), model: str(b, 'model', 100), imageModel: str(b, 'imageModel', 100), key: typeof b.key === 'string' ? b.key.slice(0, 400) : '', purpose: str(b, 'purpose', 10) });
      }
      if (method === 'POST' && parts[3] === 'studio' && parts[4] === 'ai' && parts[5] === 'disconnect' && parts.length === 6) { o.studio.disconnect(m, clientId, str(await body(req), 'purpose', 10)); return { ok: true }; }
      if (method === 'POST' && parts[3] === 'studio' && parts[4] === 'adapt' && parts.length === 5) return o.studio.adapt(m, clientId, await body(req));
      if (method === 'POST' && parts[3] === 'studio' && parts[4] === 'assist' && parts.length === 5) { const b = await body(req); return o.studio.assist(m, clientId, b as never); }
      if (method === 'POST' && parts[3] === 'alt-text' && parts.length === 4) return o.studio.describeImages(m, clientId, await body(req));
      if (method === 'POST' && parts[3] === 'studio' && parts[4] === 'generate' && parts.length === 5) {
        const b = await body(req);
        return o.studio.generate(m, clientId, { kind: str(b, 'kind'), brief: str(b, 'brief', 4000), linkUrl: str(b, 'linkUrl', 500),
          networks: (Array.isArray(b.networks) ? b.networks : []).map(String).slice(0, 3) });
      }
      if (parts[3] === 'keywords') {
        if (method === 'GET' && parts.length === 4) return o.keywords.overview(m, clientId);
        if (method === 'POST' && parts.length === 5) {
          const b = await body(req);
          if (parts[4] === 'research') return o.keywords.research(m, clientId, str(b, 'seed', 120), str(b, 'location', 120));
          if (parts[4] === 'ranking') return o.keywords.ranking(m, clientId);
          if (parts[4] === 'gap') return o.keywords.gap(m, clientId, (Array.isArray(b.domains) ? b.domains : []).slice(0, 3).map(String));
          if (parts[4] === 'check') return o.keywords.checkNow(m, clientId);
          if (parts[4] === 'track') return o.keywords.track(m, clientId, (Array.isArray(b.keywords) ? b.keywords : []).map(k => (k && typeof k === 'object' ? k : { keyword: k }) as { keyword: unknown }),
            str(b, 'location', 120), str(b, 'device'));
        }
      }
      if (parts[3] === 'web-analytics') {
        if (method === 'GET' && parts.length === 4) return o.web.overview(m, clientId);
        if (method === 'POST' && parts.length === 5 && ['enable', 'disable', 'rotate'].includes(parts[4])) return o.web.setup(m, clientId, parts[4] as 'enable' | 'disable' | 'rotate');
      }
      if (parts[3] === 'inventory') {
        if (method === 'GET' && parts.length === 4) return o.inventory.overview(m, clientId);
        if (method === 'POST' && parts[4] === 'decide' && parts.length === 5) { const b = await body(req);
          return o.inventory.decide(m, clientId, str(b, 'url', 2000), str(b, 'action'), str(b, 'note', 500)); }
      }
      if (parts[3] === 'clusters' && parts.length === 4) {
        if (method === 'GET') return o.clusters.overview(m, clientId);
        if (method === 'POST') { const b = await body(req, 3e5);
          return o.clusters.run(m, clientId, { name: str(b, 'name', 120), method: str(b, 'method'), source: str(b, 'source'), text: typeof b.text === 'string' ? b.text.slice(0, 2.5e5) : '' }); }
      }
      if (parts[3] === 'portfolios' && parts.length === 4) {
        if (method === 'GET') return o.portfolios.list(m, clientId);
        if (method === 'POST') { const b = await body(req, 1e5); return o.portfolios.create(m, clientId, { name: b.name, text: typeof b.text === 'string' ? b.text.slice(0, 5e4) : '', weekly: b.weekly }); }
      }
      if (method === 'GET' && parts[3] === 'volatility' && parts.length === 4) return o.volatility.overview(m, clientId);
      if (parts[3] === 'logs' && parts.length === 4) {
        if (method === 'GET') return o.logs.overview(m, clientId);
        if (method === 'POST') { const b = await body(req, 31e6); return o.logs.run(m, clientId, { name: b.name, text: b.text }); }
      }
      if (parts[3] === 'ad-research' && parts.length === 4) {
        if (method === 'GET') return o.adResearch.overview(m, clientId);
        if (method === 'POST') { const b = await body(req, 5e4); return o.adResearch.run(m, clientId, { source: b.source, text: typeof b.text === 'string' ? b.text.slice(0, 2e4) : '', location: b.location }); }
      }
      if (parts[3] === 'batch' && parts.length === 4) {
        if (method === 'GET') return o.batch.overview(m, clientId);
        if (method === 'POST') { const b = await body(req, 3e5); return o.batch.run(m, clientId, { name: str(b, 'name', 120), text: typeof b.text === 'string' ? b.text.slice(0, 2.5e5) : '' }); }
      }
      if (parts[3] === 'mentions') {
        if (method === 'GET' && parts.length === 4) return o.mentions.overview(m, clientId);
        if (method === 'POST' && parts[4] === 'watch' && parts.length === 5) { const b = await body(req);
          return o.mentions.saveWatch(m, clientId, { terms: Array.isArray(b.terms) ? b.terms.slice(0, 20) : [], exclude: Array.isArray(b.exclude) ? b.exclude.slice(0, 50) : [], weekly: b.weekly === true }); }
        if (method === 'POST' && parts[4] === 'search' && parts.length === 5) return o.mentions.search(m, clientId);
        if (method === 'POST' && parts[4] === 'check' && parts.length === 5) return o.mentions.checkLinks(m, clientId);
      }
      if (parts[3] === 'reports') {
        if (method === 'GET' && parts.length === 4) return o.reports.overview(m, clientId);
        if (method === 'POST' && parts.length === 4) { const b = await body(req);
          return o.reports.make(m, clientId, { sections: Array.isArray(b.sections) ? b.sections : [], period: str(b, 'period'), note: str(b, 'note', 2000), recipients: Array.isArray(b.recipients) ? b.recipients.slice(0, 20) : [] }); }
        if (method === 'POST' && parts[4] === 'schedules' && parts.length === 5) { const b = await body(req);
          return o.reports.saveSchedule(m, clientId, { id: UUID.test(str(b, 'id')) ? str(b, 'id') : undefined, name: str(b, 'name', 120), sections: Array.isArray(b.sections) ? b.sections : [],
            frequency: str(b, 'frequency'), recipients: Array.isArray(b.recipients) ? b.recipients.slice(0, 20) : [], note: str(b, 'note', 2000), active: b.active !== false }); }
      }
      if (parts[3] === 'alerts') {
        if (method === 'GET' && parts.length === 4) return o.alerts.overview(m, clientId);
        if (method === 'POST' && parts[4] === 'prefs' && parts.length === 5) { const b = await body(req); return o.alerts.savePrefs(m, clientId, Array.isArray(b.kinds) ? b.kinds.slice(0, 10) : [], b.email !== false); }
      }
      if (parts[3] === 'local') {
        if (method === 'GET' && parts.length === 4) return o.local.overview(m, clientId);
        if (method === 'POST' && parts.length === 5) {
          const b = await body(req);
          if (parts[4] === 'profile') return o.local.saveProfile(m, clientId, { name: str(b, 'name', 200), address: str(b, 'address', 300), phone: str(b, 'phone', 40), website: str(b, 'website', 300) });
          if (parts[4] === 'find') return o.local.findBusiness(m, clientId);
          if (parts[4] === 'audit') return o.local.audit(m, clientId);
          if (parts[4] === 'keywords') return o.local.addKeyword(m, clientId, str(b, 'keyword', 120), b.grid, b.spacing);
        }
      }
      if (parts[3] === 'writing') {
        if (method === 'GET' && parts.length === 4) return o.writing.overview(m, clientId);
        if (method === 'POST' && parts.length === 5) {
          const b = await body(req, 3e5);
          if (parts[4] === 'research') return o.writing.research(m, clientId, str(b, 'keyword', 120), str(b, 'location', 120));
          if (parts[4] === 'check') return o.writing.check(m, clientId, { keyword: str(b, 'keyword', 120), location: str(b, 'location', 120), title: str(b, 'title', 300),
            description: str(b, 'description', 500), text: typeof b.text === 'string' ? b.text.slice(0, 200000) : '' });
          if (parts[4] === 'page') return o.writing.checkPage(m, clientId, str(b, 'url', 2000), str(b, 'keyword', 120), str(b, 'location', 120));
        }
      }
      if (parts[3] === 'link-profile' && parts.length === 4) {
        if (method === 'GET') return o.linkProfile.overview(m, clientId);
        if (method === 'POST') { const b = await body(req); return o.linkProfile.lookup(m, clientId, str(b, 'domain', 253)); }
      }
      if (parts[3] === 'traffic') {
        if (method === 'GET' && parts.length === 4) return o.traffic.overview(m, clientId);
        if (method === 'POST' && parts[4] === 'compare' && parts.length === 5) return o.traffic.compare(m, clientId);
        if (method === 'POST' && parts[4] === 'lookup' && parts.length === 5) { const b = await body(req); return o.traffic.lookup(m, clientId, str(b, 'domain', 253)); }
      }
      if (method === 'GET' && parts[3] === 'market' && parts.length === 4) return o.market.overview(m, clientId);
      if (method === 'POST' && parts[3] === 'market' && parts.length === 5) {
        if (parts[4] === 'discover') return o.market.discover(m, clientId);
        if (parts[4] === 'ad-keywords') return o.market.adKeywords(m, clientId);
        if (parts[4] === 'backlinks') return o.market.backlinkGap(m, clientId);
      }
      if (method === 'POST' && parts[3] === 'competitors' && parts[4] === 'analyze' && parts.length === 5) { o.competitors.start(m, clientId); return { started: true }; }
      // Backlinks
      if (parts[3] === 'backlinks' && parts.length === 4) {
        if (method === 'GET') return o.backlinks.list(m, clientId);
        if (method === 'POST') { const b = await body(req); o.backlinks.add(m, clientId, str(b, 'url', 500), (KINDS.includes(str(b, 'kind')) ? str(b, 'kind') : 'other') as Kind); return { ok: true }; }
      }
      if (method === 'POST' && parts[3] === 'backlinks' && parts[4] === 'discover' && parts.length === 5) return { added: o.backlinks.discover(m, clientId) };
      if (method === 'POST' && parts[3] === 'backlinks' && parts[4] === 'import' && parts.length === 5) {
        const b = await body(req, 2e6);
        const of = str(b, 'of') === 'client' ? 'client' : 'competitor';
        return { added: o.backlinks.importCsv(m, clientId, typeof b.csv === 'string' ? b.csv : '', of, str(b, 'competitor', 200).toLowerCase()) };
      }
    }
    if (method === 'POST' && parts[1] === 'connections' && UUID.test(parts[2] ?? '') && parts[3] === 'disconnect' && parts.length === 4) {
      await o.connections.disconnect(m, parts[2]); return { ok: true };
    }
    if (method === 'POST' && parts[1] === 'properties' && UUID.test(parts[2] ?? '') && parts[3] === 'select' && parts.length === 4) {
      o.connections.selectProperty(m, parts[2]); return { ok: true };
    }
    if (method === 'POST' && parts[1] === 'ai-questions' && UUID.test(parts[2] ?? '') && parts.length === 3) {
      const b = await body(req);
      o.ai.setQuestion(m, parts[2], { active: typeof b.active === 'boolean' ? b.active : undefined, question: str(b, 'question', 300) || undefined, daily: typeof b.daily === 'boolean' ? b.daily : undefined });
      return { ok: true };
    }
    if (method === 'POST' && parts[1] === 'competitors' && UUID.test(parts[2] ?? '') && parts.length === 3) {
      const b = await body(req); const st = str(b, 'status');
      if (st !== 'confirmed' && st !== 'rejected') throw new AuthError(400, 'Choose confirmed or rejected');
      o.ai.decideCompetitor(m, parts[2], st);
      const cid = st === 'confirmed' ? query<string | null>(o.db, `SELECT to_json(client_id) FROM client_competitors WHERE id = :'i'::uuid;`, { i: parts[2] }) : null;
      return { ok: true, analysis: cid ? o.competitors.startForNew(m, cid).analysis : 'none' };
    }
    if (method === 'POST' && parts[1] === 'changes' && UUID.test(parts[2] ?? '') && parts.length === 3) {
      const b = await body(req); const st = str(b, 'status');
      if (st !== 'approved' && st !== 'rejected' && st !== 'done') throw new AuthError(400, 'Choose approved, rejected or done');
      o.competitors.decide(m, parts[2], st); return { ok: true };
    }
    if (method === 'POST' && parts[1] === 'backlinks' && UUID.test(parts[2] ?? '') && parts.length === 3) {
      const b = await body(req);
      return o.backlinks.update(m, parts[2], { status: str(b, 'status') || undefined, contact: str(b, 'contact', 200) || undefined, note: str(b, 'note', 500) || undefined, draft: b.draft === true });
    }
    if (method === 'POST' && parts[1] === 'infra' && UUID.test(parts[3] ?? '') && parts.length === 5) {
      if (parts[2] === 'credentials' && parts[4] === 'revoke') { o.infra.revokeCredential(m, parts[3]); return { ok: true }; }
      if (parts[2] === 'actions') {
        const b = await body(req);
        if (parts[4] === 'approve') return o.infra.approve(m, parts[3], str(b, 'code', 12));
        if (parts[4] === 'confirm') return o.infra.confirm(m, parts[3], str(b, 'target', 200));
        if (parts[4] === 'reject') { o.infra.reject(m, parts[3]); return { ok: true }; }
      }
    }
    if (method === 'POST' && parts[1] === 'snippets' && UUID.test(parts[2] ?? '') && parts[3] === 'remove' && parts.length === 4) return o.social.removeSnippet(m, parts[2]);
    if (method === 'POST' && parts[1] === 'feeds' && UUID.test(parts[2] ?? '') && parts[3] === 'remove' && parts.length === 4) return o.feeds.removeFeed(m, parts[2]);
    if (method === 'GET' && parts[1] === 'posts' && UUID.test(parts[2] ?? '') && parts[3] === 'notes' && parts.length === 4) return o.postNotes.list(m, parts[2]);
    if (method === 'POST' && parts[1] === 'jobs' && UUID.test(parts[2] ?? '') && parts.length === 3) return jobs.update(m, parts[2], await body(req));
    if (method === 'POST' && parts[1] === 'saved-replies' && UUID.test(parts[2] ?? '') && parts[3] === 'remove' && parts.length === 4) return savedReplies.remove(m, parts[2]);
    if (method === 'POST' && parts[1] === 'lead-templates' && UUID.test(parts[2] ?? '') && parts[3] === 'remove' && parts.length === 4) return leadTemplates.remove(m, parts[2]);
    if (method === 'POST' && parts[1] === 'post-notes' && UUID.test(parts[2] ?? '') && parts[3] === 'remove' && parts.length === 4) return o.postNotes.remove(m, parts[2]);
    if (method === 'POST' && parts[1] === 'leads' && UUID.test(parts[2] ?? '') && parts.length === 3) return await o.leads.update(m, parts[2], await body(req));
    if (method === 'POST' && parts[1] === 'leads' && UUID.test(parts[2] ?? '') && parts[3] === 'erase' && parts.length === 4) return o.leads.erase(m, parts[2]);
    if (method === 'POST' && parts[1] === 'leads' && UUID.test(parts[2] ?? '') && parts[3] === 'merge' && parts.length === 4) return o.leads.merge(m, parts[2]);
    if (method === 'POST' && parts[1] === 'leads' && UUID.test(parts[2] ?? '') && parts[3] === 'message-ideas' && parts.length === 4) return o.studio.leadMessageIdeas(m, parts[2], await body(req));
    if (method === 'POST' && parts[1] === 'review-links' && UUID.test(parts[2] ?? '') && parts[3] === 'remove' && parts.length === 4) return o.review.remove(m, parts[2]);
    if (method === 'POST' && parts[1] === 'feeds' && UUID.test(parts[2] ?? '') && parts[3] === 'check' && parts.length === 4) return o.feeds.checkNow(m, parts[2]);
    if (method === 'POST' && parts[1] === 'social-comments' && UUID.test(parts[2] ?? '') && parts.length === 4) {
      if (parts[3] === 'reply') return o.social.replyComment(m, parts[2], (await body(req)).text);
      if (parts[3] === 'reply-ideas') return o.studio.replyIdeas(m, parts[2]);
      if (parts[3] === 'done' || parts[3] === 'reopen') return o.social.markDone(m, parts[2], parts[3] === 'done');
      if (parts[3] === 'hide' || parts[3] === 'unhide') return await o.social.hideComment(m, parts[2], parts[3] === 'hide');
    }
    if (method === 'POST' && parts[1] === 'keywords' && UUID.test(parts[2] ?? '') && parts.length === 4 && (parts[3] === 'pause' || parts[3] === 'resume')) {
      o.keywords.setActive(m, parts[2], parts[3] === 'resume'); return { ok: true };
    }
    if (method === 'POST' && parts[1] === 'keywords' && UUID.test(parts[2] ?? '') && parts.length === 4 && parts[3] === 'ai-mode') {
      o.keywords.setAiMode(m, parts[2], (await body(req)).on === true); return { ok: true };
    }
    if (method === 'GET' && parts[1] === 'clusters' && UUID.test(parts[2] ?? '') && parts.length === 3) return o.clusters.get(m, parts[2]);
    if (method === 'GET' && parts[1] === 'batches' && UUID.test(parts[2] ?? '') && parts.length === 3) return o.batch.get(m, parts[2]);
    if (method === 'GET' && parts[1] === 'ad-research' && UUID.test(parts[2] ?? '') && parts.length === 3) return o.adResearch.get(m, parts[2]);
    if (method === 'GET' && parts[1] === 'log-analyses' && UUID.test(parts[2] ?? '') && parts.length === 3) return o.logs.get(m, parts[2]);
    if (parts[1] === 'portfolios' && UUID.test(parts[2] ?? '')) {
      if (method === 'GET' && parts.length === 3) return o.portfolios.get(m, parts[2]);
      if (method === 'POST' && parts.length === 3) { const b = await body(req, 1e5);
        return o.portfolios.update(m, parts[2], { name: b.name, text: typeof b.text === 'string' ? b.text.slice(0, 5e4) : undefined, weekly: b.weekly, archive: b.archive }); }
      if (method === 'POST' && parts[3] === 'refresh' && parts.length === 4) return o.portfolios.refresh(m, parts[2]);
    }
    if (method === 'POST' && parts[1] === 'mentions' && UUID.test(parts[2] ?? '') && parts[3] === 'outreach' && parts.length === 4) return o.mentions.toOutreach(m, parts[2]);
    if (method === 'POST' && parts[1] === 'reports' && UUID.test(parts[2] ?? '') && parts[3] === 'send' && parts.length === 4) {
      const b = await body(req); return o.reports.send(m, parts[2], Array.isArray(b.recipients) ? b.recipients.slice(0, 20) : [], str(b, 'note', 2000));
    }
    if (method === 'POST' && parts[1] === 'local-keywords' && UUID.test(parts[2] ?? '') && parts.length === 4) {
      if (parts[3] === 'scan') return o.local.scanNow(m, parts[2]);
      if (parts[3] === 'pause' || parts[3] === 'resume') { o.local.setActive(m, parts[2], parts[3] === 'resume'); return { ok: true }; }
    }
    if (method === 'POST' && parts[1] === 'videos' && UUID.test(parts[2] ?? '') && parts.length === 4) {
      if (parts[3] === 'edit') { const { id, status } = o.video.edit(m, parts[2], await body(req)); return { id, status }; }
      if (parts[3] === 'remove') { o.video.remove(m, parts[2]); return { ok: true }; }
    }
    if (method === 'POST' && parts[1] === 'studio' && UUID.test(parts[2] ?? '')) {
      const id = parts[2];
      if (parts.length === 3) {
        const b = await body(req, 3e5);
        return o.studio.save(m, id, { title: typeof b.title === 'string' ? b.title : undefined, content: typeof b.content === 'string' ? b.content : undefined });
      }
      if (parts[3] === 'publish' && parts.length === 4) return o.studio.publish(m, id, true);
      if (parts[3] === 'unpublish' && parts.length === 4) return o.studio.publish(m, id, false);
      if (parts[3] === 'to-social' && parts.length === 4) return o.studio.toSocial(m, id);
      if (parts[3] === 'image' && parts.length === 4) { const b = await body(req); return o.studio.makeImage(m, id, str(b, 'prompt', 500)); }
    }
    if (path === '/api/agency/budgets') {
      if (method === 'GET') return budgets.list(m);
      if (method === 'POST') return budgets.set(m, await body(req));
    }
    if (method === 'POST' && path === '/api/agency/dataforseo') {
      const b = await body(req);
      return o.market.saveKey(m, str(b, 'login', 200), typeof b.password === 'string' ? b.password.slice(0, 200) : '');
    }
    if (method === 'POST' && path === '/api/agency/ai-keys') {
      const b = await body(req);
      o.ai.saveKey(m, str(b, 'provider') as Engine, str(b, 'key', 500), str(b, 'model', 80)); return { ok: true };
    }
    if (path === '/api/agency/oauth-app') {
      if (method === 'GET') {
        need(m, 'team', 'view');
        return as(m, `SELECT coalesce(json_agg(json_build_object('provider', provider, 'clientId', app_client_id, 'since', created_at)), '[]') FROM oauth_apps;`);
      }
      if (method === 'POST') {
        const b = await body(req);
        const provider = str(b, 'provider');
        if (provider !== 'google' && provider !== 'meta' && provider !== 'x' && provider !== 'linkedin' && provider !== 'microsoft' && provider !== 'tiktok' && provider !== 'tiktok_social' && provider !== 'threads' && provider !== 'pinterest') throw new AuthError(400, 'Choose Google, Meta, X, LinkedIn, Microsoft, TikTok, Threads or Pinterest');
        o.connections.saveAgencyApp(m, provider, str(b, 'clientId', 300), str(b, 'clientSecret', 500));
        return { ok: true };
      }
    }

    throw new AuthError(404, 'Not found');
  }

  return { handle };
}
