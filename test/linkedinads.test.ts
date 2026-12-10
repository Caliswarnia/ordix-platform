// LinkedIn Ads against a simulated LinkedIn (OAuth, pages, Advertising API): the connection asks for the ad scopes
// and lists ad accounts next to pages, Sponsored Content drafts, launching piece by piece (group, draft campaign with
// countries looked up by name, a direct sponsored post with an uploaded image, creative; resumed after a refused
// creative without duplicates), budget, pause and resume as partial updates, the 30-day report, and a rule.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppServer } from '../src/server.ts';
import { LocalEncryptedStore } from '../src/secrets.ts';
import { createAgency } from '../src/access.ts';
import { issueTemporaryPassword, totp, fromBase32 } from '../src/auth.ts';
import { createLinkedIn, linkedInAuthUrl } from '../src/linkedin.ts';
import { createLinkedInAds } from '../src/linkedinads.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('linkedinads');
let server: Server, base = '', n = 500, failCreativeOnce = false, campaignId = '';
const calls: { method: string; url: string; headers: Headers; body: any }[] = [];
const json = (status: number, body: unknown, id?: string) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...(id ? { 'x-restli-id': id } : {}) } });

const fake = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input), headers = new Headers(init?.headers as HeadersInit);
  const body = init?.body && !Buffer.isBuffer(init.body) && typeof init.body === 'string' ? (init.body.startsWith('{') ? JSON.parse(init.body) : init.body) : init?.body;
  calls.push({ method: init?.method ?? 'GET', url, headers, body });
  if (url === 'https://cdn.echelon.example/ad.png') return new Response(Buffer.from('png-bytes'));
  if (url === 'https://www.linkedin.com/oauth/v2/accessToken') return json(200, { access_token: 'li-token', expires_in: 5184000, scope: 'w_organization_social,r_organization_social,rw_organization_admin,r_ads,rw_ads,r_ads_reporting' });
  if (url.startsWith('https://www.linkedin.com/dms-uploads/')) return new Response(null, { status: 201 });
  if (headers.get('authorization') !== 'Bearer li-token') return json(401, { status: 401, message: 'Invalid access token' });
  if (url.startsWith('https://api.linkedin.com/rest/') && (headers.get('linkedin-version') !== '202611' || headers.get('x-restli-protocol-version') !== '2.0.0')) return json(400, { message: 'VERSION_MISSING' });
  const p = url.replace('https://api.linkedin.com/rest', '');
  if (p.startsWith('/organizationAcls')) return json(200, { elements: [{ organization: 'urn:li:organization:4242', role: 'ADMINISTRATOR' }] });
  if (p === '/organizations/4242') return json(200, { localizedName: 'Echelon Staffing Solutions' });
  if (p === '/adAccountUsers?q=authenticatedUser') return json(200, { elements: [{ account: 'urn:li:sponsoredAccount:508000', role: 'CAMPAIGN_MANAGER' }, { account: 'urn:li:sponsoredAccount:509000', role: 'VIEWER' }] });
  if (p === '/adAccounts/508000') return json(200, { id: 508000, name: 'Echelon Ads', currency: 'USD', status: 'ACTIVE', reference: 'urn:li:organization:4242' });
  if (p.startsWith('/adTargetingEntities?q=typeahead')) {
    const q = new URL(url).searchParams.get('query');
    return json(200, { elements: q === 'United States' ? [{ urn: 'urn:li:geo:103644278', name: 'United States' }, { urn: 'urn:li:geo:1', name: 'United States Minor Outlying Islands' }] : [{ urn: 'urn:li:geo:101174742', name: 'Canada' }] });
  }
  if (p === '/adAccounts/508000/adCampaignGroups') return json(201, {}, String(++n));
  if (p === '/adAccounts/508000/adCampaigns' && init?.method === 'POST') { campaignId = String(++n); return json(201, {}, campaignId); }
  if (p.startsWith('/adAccounts/508000/adCampaigns?q=search')) return json(200, { elements: [{ id: Number(campaignId), name: 'Hiring managers' }] });
  if (p.startsWith('/adAccounts/508000/adCampaigns/')) return new Response(null, { status: 204 });
  if (p === '/images?action=initializeUpload') return json(200, { value: { uploadUrl: 'https://www.linkedin.com/dms-uploads/abc', image: 'urn:li:image:C4E' } });
  if (p === '/posts') return json(201, {}, `urn:li:share:${++n}`);
  if (p === '/adAccounts/508000/creatives') {
    if (failCreativeOnce) { failCreativeOnce = false; return json(400, { status: 400, message: 'Creative content is not approved for sponsorship' }); }
    return json(201, {}, encodeURIComponent(`urn:li:sponsoredCreative:${++n}`));
  }
  if (p.startsWith('/adAnalytics?q=analytics')) return json(200, { elements: [{ pivotValues: [`urn:li:sponsoredCampaign:${campaignId}`], costInLocalCurrency: '640.5512', clicks: 210, impressions: 30000, externalWebsiteConversions: 0 }] });
  return json(404, { message: `no ${p}` });
}) as typeof fetch;

function client() {
  let cookie = '';
  return async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-requested-with': 'ordix', cookie }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    return { status: r.status, data: (r.headers.get('content-type') ?? '').includes('json') ? await r.json() as any : await r.text() };
  };
}
const personId = (email: string) => query<string>(cfg, `SELECT to_json(id) FROM people WHERE email = '${email}';`);
async function onboard(email: string) {
  const temp = issueTemporaryPassword(cfg, personId(email), { resetMfa: false }, 't').temporaryPassword;
  const call = client();
  const r = await call('POST', '/auth/sign-in', { email, password: temp });
  psql(cfg, `UPDATE person_sign_in SET last_totp_step = NULL WHERE person_id = '${personId(email)}';`);
  await call('POST', '/auth/verify', { challenge: r.data.challenge, code: totp(fromBase32(r.data.secret), Math.floor(Date.now() / 30000)) });
  await call('POST', '/auth/password', { current: temp, next: `${email}-passphrase` });
  return call;
}

let owner: ReturnType<typeof client>, buyer: ReturnType<typeof client>;
let echelon = '', camp = '';
const draft = { channel: 'linkedin', name: 'Hiring managers', countries: 'US, CA', daily_budget: 50, page_id: '4242', link_url: 'https://echelonstaffingsolutions.com/employers',
  primary_text: 'Need 20 screened warehouse workers by Monday? We staff Phoenix teams in 48 hours.', headline: 'Staff your next shift in 48 hours', image_url: 'https://cdn.echelon.example/ad.png' };
const row = () => query<any>(cfg, `SELECT to_json(p) FROM paid_campaigns p WHERE id = '${camp}';`);
const sent = (path: string, method = 'POST') => calls.filter(c => c.method === method && c.url === `https://api.linkedin.com/rest${path}`);

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'e'.repeat(64)),
    linkedIn: createLinkedIn(fake), linkedInAds: createLinkedInAds(fake), linkedInApp: { clientId: 'li-id', clientSecret: 'li-secret' }, publicUrl: 'https://app.ordixit.com' });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Max Buyer', email: 'max@ordix.example', template: 'media_buyer' });
  buyer = await onboard('max@ordix.example');
});
after(async () => { await new Promise(r => server.close(r)); drop(); });

test('connecting LinkedIn asks for the ad scopes and lists the manageable ad accounts next to pages', async () => {
  const r = await owner('POST', `/api/clients/${echelon}/connections/linkedin`, {});
  const url = new URL(r.data.url);
  assert.match(url.searchParams.get('scope')!, /w_organization_social.*r_ads rw_ads r_ads_reporting/);
  assert.equal((await owner('POST', '/oauth/linkedin/finish', { query: `?state=${url.searchParams.get('state')}&code=good` })).status, 200);
  const conn = (await owner('GET', `/api/clients/${echelon}/connections`)).data[0];
  assert.deepEqual(conn.properties.map((p: any) => [p.kind, p.label, p.selected]).sort(),
    [['linkedin_ad_account', 'Echelon Ads (508000, USD)', true], ['linkedin_page', 'Echelon Staffing Solutions', true]], 'viewer-only accounts are left out');
  const paid = (await buyer('GET', `/api/clients/${echelon}/paid`)).data;
  assert.deepEqual([paid.linkedInReady, paid.linkedInAccount.label, paid.linkedInPages], [true, 'Echelon Ads (508000, USD)', [{ id: '4242', label: 'Echelon Staffing Solutions' }]]);
});

test('LinkedIn drafts are checked, and launching builds group, draft campaign, sponsored post and creative, resuming after a refusal', async () => {
  assert.match((await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, primary_text: 'x'.repeat(601) })).data.error, /600 characters/);
  assert.match((await buyer('POST', `/api/paid/${(await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, page_id: '' })).data.id}/launch`, {})).data.error, /Add the company page/);
  camp = (await buyer('POST', `/api/clients/${echelon}/paid`, draft)).data.id;
  failCreativeOnce = true;
  const first = await buyer('POST', `/api/paid/${camp}/launch`, {});
  assert.equal(first.status, 502);
  assert.match(first.data.error, /not approved for sponsorship/);
  const again = await buyer('POST', `/api/paid/${camp}/launch`, {});
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.campaign.status, 'active');
  assert.equal(sent('/adAccounts/508000/adCampaignGroups').length, 1);
  assert.equal(sent('/adAccounts/508000/adCampaigns').length, 1);
  assert.equal(sent('/posts').length, 1, 'the post is made once');
  const c = sent('/adAccounts/508000/adCampaigns')[0].body;
  assert.deepEqual([c.objectiveType, c.optimizationTargetType, c.status, c.dailyBudget, c.associatedEntity, c.campaignGroup],
    ['WEBSITE_VISIT', 'MAX_CLICK', 'DRAFT', { amount: '50.00', currencyCode: 'USD' }, 'urn:li:organization:4242', `urn:li:sponsoredCampaignGroup:${row().ext_budget}`]);
  assert.deepEqual(c.targetingCriteria.include.and[0].or['urn:li:adTargetingFacet:locations'], ['urn:li:geo:103644278', 'urn:li:geo:101174742'], 'exact country names, not look-alikes');
  const post = sent('/posts')[0].body;
  assert.deepEqual([post.author, post.distribution.feedDistribution, post.content.article, post.adContext.dscAdAccount],
    ['urn:li:organization:4242', 'NONE', { source: draft.link_url, title: draft.headline, thumbnail: 'urn:li:image:C4E' }, 'urn:li:sponsoredAccount:508000']);
  assert.equal(calls.find(x => x.url === 'https://www.linkedin.com/dms-uploads/abc')!.method, 'PUT');
  assert.deepEqual(sent('/adAccounts/508000/creatives').at(-1)!.body, { campaign: `urn:li:sponsoredCampaign:${campaignId}`, content: { reference: row().ext_creative }, intendedStatus: 'ACTIVE' });
  assert.ok(row().ext_ad && !row().ext_ad.includes(':'), 'the creative id is kept without its URN prefix');
  const on = sent(`/adAccounts/508000/adCampaigns/${campaignId}`).at(-1)!;
  assert.deepEqual([on.headers.get('x-restli-method'), on.body], ['PARTIAL_UPDATE', { patch: { $set: { status: 'ACTIVE' } } }]);
});

test('budget, pause and resume are partial updates; the report and a rule work on LinkedIn numbers', async () => {
  assert.equal((await buyer('POST', `/api/paid/${camp}/budget`, { dailyBudget: 60 })).status, 200);
  assert.deepEqual(sent(`/adAccounts/508000/adCampaigns/${campaignId}`).at(-1)!.body, { patch: { $set: { dailyBudget: { amount: '60.00', currencyCode: 'USD' } } } });
  assert.equal((await buyer('POST', `/api/paid/${camp}/pause`, {})).data.campaign.status, 'paused');
  assert.equal((await buyer('POST', `/api/paid/${camp}/resume`, {})).data.campaign.status, 'active');

  const r = await buyer('GET', `/api/clients/${echelon}/linkedin-ads`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual([r.data.totals.cost, r.data.currency, r.data.campaigns[0].name, r.data.campaigns[0].id], [640.55, 'USD', 'Hiring managers', campaignId]);
  const a = calls.find(x => x.url.includes('/adAnalytics'))!.url;
  assert.match(a, /accounts=List\(urn%3Ali%3AsponsoredAccount%3A508000\)/);
  assert.match(a, /dateRange=\(start:\(year:\d+,month:\d+,day:\d+\),end:\(year:/);
  assert.equal((await buyer('GET', `/api/clients/${echelon}/media-buying`)).data.pacing.linkedinSpend30, 640.55);

  const rule = await owner('POST', `/api/clients/${echelon}/media-rules`, { name: 'No conversions', channel: 'linkedin', metric: 'spend_no_conversions', threshold: 500, action: 'pause', mode: 'act' });
  assert.equal(rule.status, 200, JSON.stringify(rule.data));
  assert.equal((await owner('POST', `/api/clients/${echelon}/media-rules/run`, {})).data.hits, 1);
  assert.equal(row().status, 'paused');
});

test('without Advertising API access LinkedIn asks only for the page scopes', () => {
  const app = { clientId: 'li-id', clientSecret: 'li-secret', redirectUri: 'https://app.ordixit.com/oauth/linkedin/callback' };
  assert.doesNotMatch(new URL(linkedInAuthUrl(app, 's')).searchParams.get('scope')!, /r_ads/);
  assert.match(new URL(linkedInAuthUrl(app, 's', true)).searchParams.get('scope')!, /rw_ads/);
});
