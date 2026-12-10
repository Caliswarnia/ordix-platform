// Google Ads execution against a simulated Google Ads API: the adwords scope, accounts found directly and through
// a manager account (login-customer-id), Search campaign drafts and their checks, launching piece by piece (created
// paused, resumed after a failure without duplicates), budget changes under the guardrails, pause, negative
// keywords, the 30-day report with search terms, the AI media buyer blocking search terms, and the message when
// the Google Cloud project has no Google Ads API access yet.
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
import { createGoogle, GOOGLE_SCOPES, type FetchFn } from '../src/google.ts';
import { createGoogleAds } from '../src/googleads.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('googleads');
let server: Server, base = '';
const KEY = 'sk-ant-api03-' + 'g'.repeat(40);
const ADS = 'https://googleads.googleapis.com/v26/';
const mutations: { service: string; customer: string; login: string; ops: any[] }[] = [];
let failAdOnce = false, notApproved = false, n = 0;
const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`;

const fakeFetch: FetchFn = async (url, init) => {
  const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
  if (url === 'https://oauth2.googleapis.com/token') {
    const form = new URLSearchParams(init?.body ?? '');
    if (form.get('grant_type') === 'authorization_code') return json(200, { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, scope: GOOGLE_SCOPES.join(' '), id_token: idToken('lena@echelon.example') });
    return json(200, { access_token: 'access-2', expires_in: 3600 });
  }
  if (!url.startsWith(ADS)) return json(200, {});
  const headers = init?.headers ?? {}, login = headers['login-customer-id'] ?? '';
  if (!/^Bearer access-/.test(headers.authorization ?? '')) return json(401, { error: { message: 'unauthenticated' } });
  const path = url.slice(ADS.length), body = init?.body ? JSON.parse(init.body) : {};
  if (path === 'customers:listAccessibleCustomers') return json(200, { resourceNames: ['customers/9990001111', 'customers/5550002222'] });
  const m = path.match(/^customers\/(\d+)\/(\w+)(:mutate|:search)$/) ?? path.match(/^customers\/(\d+)\/(googleAds):(search)$/);
  if (!m) return json(404, {});
  const customer = m[1];
  if (path.endsWith('googleAds:search')) {
    const qy: string = body.query;
    if (/FROM customer_client/.test(qy)) return json(200, { results: [{ customerClient: { id: '1234567890', descriptiveName: 'Echelon Staffing', currencyCode: 'USD', manager: false, status: 'ENABLED' } },
      { customerClient: { id: '9990001111', descriptiveName: 'Ordix MCC', manager: true } }] });
    if (/FROM customer LIMIT 1/.test(qy)) return json(200, { results: [{ customer: customer === '9990001111' ? { id: customer, descriptiveName: 'Ordix MCC', manager: true } : { id: customer, descriptiveName: 'Other Biz', currencyCode: 'USD', manager: false } }] });
    if (/FROM customer WHERE/.test(qy)) return json(200, { results: [{ customer: { currencyCode: 'USD' }, metrics: { costMicros: '512340000', clicks: '310', impressions: '9000', conversions: 12, conversionsValue: 0 } }] });
    if (/FROM campaign /.test(qy)) return json(200, { results: [{ campaign: { id: '77', name: 'Hiring: Phoenix search', status: 'ENABLED', resourceName: 'customers/1234567890/campaigns/77' }, metrics: { costMicros: '512340000', clicks: '310', impressions: '9000', conversions: 12 } }] });
    if (/FROM search_term_view/.test(qy)) return json(200, { results: [
      { searchTermView: { searchTerm: 'staffing agency phoenix' }, campaign: { resourceName: 'customers/1234567890/campaigns/77', name: 'Hiring: Phoenix search' }, metrics: { costMicros: '200000000', clicks: '90', impressions: '2000', conversions: 9 } },
      { searchTermView: { searchTerm: 'free job posting sites' }, campaign: { resourceName: 'customers/1234567890/campaigns/77', name: 'Hiring: Phoenix search' }, metrics: { costMicros: '61500000', clicks: '41', impressions: '900', conversions: 0 } }] });
    return json(200, { results: [] });
  }
  const service = m[2];
  mutations.push({ service, customer, login, ops: body.operations });
  if (notApproved) return json(403, { error: { code: 403, message: 'The caller does not have permission', details: [{ errors: [{ errorCode: { authorizationError: 'CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION' }, message: 'The Google Cloud project is not approved.' }] }] } });
  if (service === 'adGroupAds' && failAdOnce) { failAdOnce = false; return json(400, { error: { code: 400, message: 'Request contains an invalid argument.', details: [{ errors: [{ errorCode: { policyFindingError: 'POLICY_FINDING' }, message: 'A headline uses excessive capitalization.' }] }] } }); }
  const kind: Record<string, string> = { campaignBudgets: 'campaignBudgets', campaigns: 'campaigns', campaignCriteria: 'campaignCriteria', adGroups: 'adGroups', adGroupCriteria: 'adGroupCriteria', adGroupAds: 'adGroupAds' };
  return json(200, { results: body.operations.map((op: any) => ({ resourceName: op.update?.resourceName ?? `customers/${customer}/${kind[service]}/${++n}` })) });
};

let plan: () => any = () => ({ summary: '', proposals: [] });
const fakeClaude = (async (_u: string | URL | Request, init?: RequestInit) => {
  const headers = new Headers(init?.headers as HeadersInit);
  if (headers.get('authorization') !== `Bearer ${KEY}` && headers.get('x-api-key') !== KEY) return new Response('{}', { status: 401 });
  return new Response(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use', stop_sequence: null,
    content: [{ type: 'tool_use', id: 'toolu_1', name: 'submit_plan', input: plan() }], usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200, headers: { 'content-type': 'application/json' } });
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
const draft = { channel: 'google', name: 'Hiring: Phoenix search', countries: 'US', daily_budget: 30, link_url: 'https://echelonstaffingsolutions.com/jobs',
  keywords: 'staffing agency phoenix, temp agency phoenix\nwarehouse staffing', negatives: 'free', match_type: 'phrase',
  headlines: 'Staffing in Phoenix\nCrews Ready in 24 Hours\nCall Echelon Today', descriptions: 'Screened, qualified workers for warehouses and plants.\nNationwide staffing for 30 years. Get a quote today.' };

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'b'.repeat(64)),
    google: createGoogle({ fetchFn: fakeFetch }), googleAds: createGoogleAds({ fetchFn: fakeFetch }), assistantFetch: fakeClaude,
    googleApp: { clientId: 'ordix-client-id', clientSecret: 'ordix-secret' }, publicUrl: 'https://app.ordixit.com' });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Max Buyer', email: 'max@ordix.example', template: 'media_buyer' });
  buyer = await onboard('max@ordix.example');
});
after(async () => { await new Promise(r => server.close(r)); drop(); });

test('connecting Google asks for Google Ads and lists accounts, including client accounts under a manager', async () => {
  const r = await owner('POST', `/api/clients/${echelon}/connections/google`, {});
  assert.match(new URL(r.data.url).searchParams.get('scope')!, /auth\/adwords/);
  assert.equal((await owner('POST', '/oauth/google/finish', { query: `?state=${new URL(r.data.url).searchParams.get('state')}&code=good` })).status, 200);
  const props = (await owner('GET', `/api/clients/${echelon}/connections`)).data[0].properties.filter((p: any) => p.kind === 'google_ads_account');
  assert.deepEqual(props.map((p: any) => p.label).sort(), ['Echelon Staffing (1234567890, USD, via Ordix MCC)', 'Other Biz (5550002222, USD)']);
  assert.equal(query<string>(cfg, `SELECT to_json(external_id) FROM connection_properties WHERE label LIKE 'Echelon Staffing%';`), '9990001111>1234567890');
  assert.equal((await owner('POST', `/api/properties/${props.find((p: any) => p.label.startsWith('Echelon')).id}/select`, {})).status, 200);
  assert.equal((await buyer('GET', `/api/clients/${echelon}/paid`)).data.googleAccount.label, 'Echelon Staffing (1234567890, USD, via Ordix MCC)');
});

test('Google drafts are checked against Google’s limits', async () => {
  const bad = async (x: Record<string, unknown>) => (await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, ...x })).data.error;
  assert.match(await bad({ headlines: 'This headline is far too long for Google' }), /30 characters/);
  assert.match(await bad({ descriptions: 'x'.repeat(91) }), /90 characters/);
  assert.match(await bad({ countries: 'US, ZZ' }), /not ZZ/);
  assert.match(await bad({ max_cpc: 5000 }), /0\.01 and 1,000/);
  const d = (await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, special_category: 'employment', headlines: 'Staffing in Phoenix\nCrews Ready' })).data;
  assert.equal(d.channel, 'google');
  assert.deepEqual(d.keywords, ['staffing agency phoenix', 'temp agency phoenix', 'warehouse staffing']);
  assert.equal(d.special_category, 'none', 'Google has no special ad category declaration');
  camp = d.id;
  assert.match((await buyer('POST', `/api/paid/${camp}/launch`, {})).data.error, /at least 3 headlines/);
  assert.equal((await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, id: camp })).status, 200);
});

test('launching builds the Search campaign paused through the manager account, resumes after a failure, then enables it', async () => {
  failAdOnce = true;
  const first = await buyer('POST', `/api/paid/${camp}/launch`, {});
  assert.equal(first.status, 502);
  assert.match(first.data.error, /excessive capitalization/, 'Google’s own message is passed on');
  const row = (await buyer('GET', `/api/clients/${echelon}/paid`)).data.campaigns.find((c: any) => c.id === camp);
  assert.equal(row.status, 'failed');
  assert.deepEqual(row.google_steps, ['targeting', 'keywords']);

  const again = await buyer('POST', `/api/paid/${camp}/launch`, {});
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.campaign.status, 'active');
  const by = (s: string) => mutations.filter(x => x.service === s);
  assert.equal(by('campaignBudgets').length, 1, 'the budget isn’t created twice');
  assert.equal(by('campaigns').filter(x => x.ops[0].create).length, 1);
  assert.equal(by('adGroupCriteria').length, 1, 'keywords aren’t added twice');
  assert.ok(mutations.every(x => x.login === '9990001111' && x.customer === '1234567890'), 'through the manager account');
  assert.equal(by('campaignBudgets')[0].ops[0].create.amountMicros, '30000000');
  const c = by('campaigns')[0].ops[0].create;
  assert.equal(c.status, 'PAUSED');
  assert.equal(c.advertisingChannelType, 'SEARCH');
  assert.deepEqual(c.targetSpend, {});
  assert.equal(c.networkSettings.targetContentNetwork, false);
  assert.equal(c.containsEuPoliticalAdvertising, 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING');
  const crit = by('campaignCriteria')[0].ops.map((o: any) => o.create);
  assert.equal(crit[0].location.geoTargetConstant, 'geoTargetConstants/2840');
  assert.equal(crit[1].language.languageConstant, 'languageConstants/1000');
  assert.deepEqual(crit[2], { campaign: c && crit[2].campaign, negative: true, keyword: { text: 'free', matchType: 'PHRASE' } });
  assert.deepEqual(by('adGroupCriteria')[0].ops.map((o: any) => o.create.keyword), [
    { text: 'staffing agency phoenix', matchType: 'PHRASE' }, { text: 'temp agency phoenix', matchType: 'PHRASE' }, { text: 'warehouse staffing', matchType: 'PHRASE' }]);
  const ad = by('adGroupAds').at(-1)!.ops[0].create.ad;
  assert.deepEqual(ad.finalUrls, ['https://echelonstaffingsolutions.com/jobs']);
  assert.equal(ad.responsiveSearchAd.headlines.length, 3);
  const on = by('campaigns').at(-1)!.ops[0];
  assert.deepEqual([on.update.status, on.updateMask], ['ENABLED', 'status']);
  assert.match((await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, id: camp, headlines: 'A\nB\nC' })).data.error, /Only drafts/);
});

test('budget changes follow the guardrails; pause; negative keywords are added and never removed', async () => {
  await owner('POST', `/api/clients/${echelon}/guardrails`, { dailyCap: 100, maxIncreasePct: 50 });
  assert.match((await buyer('POST', `/api/paid/${camp}/budget`, { dailyBudget: 60 })).data.error, /50% in one change/);
  const b = await buyer('POST', `/api/paid/${camp}/budget`, { dailyBudget: 45 });
  assert.equal(b.status, 200, JSON.stringify(b.data));
  const upd = mutations.at(-1)!;
  assert.equal(upd.service, 'campaignBudgets');
  assert.deepEqual([upd.ops[0].update.amountMicros, upd.ops[0].updateMask], ['45000000', 'amount_micros']);

  const neg = await buyer('POST', `/api/paid/${camp}/negatives`, { keywords: 'Free, jobs hiring near me' });
  assert.equal(neg.status, 200, JSON.stringify(neg.data));
  assert.deepEqual(neg.data.campaign.negatives, ['free', 'jobs hiring near me'], 'one already there is skipped');
  assert.deepEqual(mutations.at(-1)!.ops.map((o: any) => o.create.keyword.text), ['jobs hiring near me']);
  assert.match((await buyer('POST', `/api/paid/${camp}/negatives`, { keywords: 'free' })).data.error, /aren’t on this campaign yet/);
  assert.throws(() => psql(cfg, `UPDATE paid_campaigns SET negatives = '{}' WHERE id = '${camp}';`), /only be added/);

  const p = await buyer('POST', `/api/paid/${camp}/pause`, {});
  assert.equal(p.data.campaign.status, 'paused');
  assert.equal(mutations.at(-1)!.ops[0].update.status, 'PAUSED');
  assert.equal((await buyer('POST', `/api/paid/${camp}/resume`, {})).data.campaign.status, 'active');
});

test('the 30-day Google report with search terms feeds Media buying, and the media buyer can block wasted search terms', async () => {
  const r = await buyer('GET', `/api/clients/${echelon}/google-ads`);
  assert.equal(r.status, 200);
  assert.equal(r.data.totals.cost, 512.34);
  assert.equal(r.data.searchTerms[1].term, 'free job posting sites');
  const view = (await buyer('GET', `/api/clients/${echelon}/media-buying`)).data;
  assert.equal(view.pacing.googleSpend30, 512.34);
  assert.equal(view.google.searchTerms.length, 2);

  await owner('POST', '/api/assistant/key', { key: KEY });
  plan = () => ({ summary: 'One search term wastes money.', proposals: [
    { kind: 'negatives', campaign_id: camp, budget: 0, keywords: ['free job posting sites'], title: 'Block “free job posting sites”', rationale: '61.50 spent, 0 conversions', impact: 'Saves about 60 a month' }] });
  const run = await buyer('POST', `/api/clients/${echelon}/media-agent`, {});
  assert.equal(run.data.proposals, 1, JSON.stringify(run.data));
  const prop = (await buyer('GET', `/api/clients/${echelon}/media-buying`)).data.proposals[0];
  assert.equal(prop.kind, 'negatives');
  const a = await buyer('POST', `/api/proposals/${prop.id}/apply`, {});
  assert.equal(a.data.status, 'applied', JSON.stringify(a.data));
  assert.deepEqual(mutations.at(-1)!.ops.map((o: any) => o.create.keyword.text), ['free job posting sites']);
});

test('a Google Cloud project without Google Ads API access gets a clear message', async () => {
  const d = (await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, name: 'Hiring: Mesa search' })).data;
  notApproved = true;
  const r = await buyer('POST', `/api/paid/${d.id}/launch`, {});
  notApproved = false;
  assert.equal(r.status, 409);
  assert.match(r.data.error, /Google Ads API access .* Google Cloud Console/);
});
