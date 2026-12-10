// Microsoft Advertising against a simulated Microsoft identity platform and Advertising API (REST v13): connecting
// (msads.manage scope, accounts listed with their manager customer), Search campaign drafts, launching piece by piece
// (created paused, resumed after a failure without duplicates, countries from Microsoft's locations file), budget,
// pause and negative keywords, the 30-day report (submitted, polled, zipped CSV), and a rule blocking a search term.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, crc32 } from 'node:zlib';
import { createAppServer } from '../src/server.ts';
import { LocalEncryptedStore } from '../src/secrets.ts';
import { createAgency } from '../src/access.ts';
import { issueTemporaryPassword, totp, fromBase32 } from '../src/auth.ts';
import { createMicrosoftAds, unzipFirst, parseCsv } from '../src/microsoftads.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('microsoft');
let server: Server, base = '', n = 100;
const calls: { method: string; path: string; headers: Headers; body: any }[] = [];
let failAdOnce = false, polls = 0;
const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ preferred_username: email })).toString('base64url')}.y`;

/** A one-file zip archive (deflated), as Microsoft's report downloads are. */
function zip(name: string, text: string): Buffer {
  const data = Buffer.from(text), packed = deflateRawSync(data), nm = Buffer.from(name);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc32(data), 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nm.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc32(data), 16); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nm.length, 28);
  const cdStart = 30 + nm.length + packed.length;
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + nm.length, 12); end.writeUInt32LE(cdStart, 16);
  return Buffer.concat([local, nm, packed, central, nm, end]);
}
let campaignId = '';
const report = (kind: string) => kind.startsWith('Campaign')
  ? `"CampaignId","CampaignName","CurrencyCode","Spend","Clicks","Impressions","ConversionsQualified"\r\n"${campaignId}","Phoenix search","USD","1,204.50","400","12000","8"\r\n`
  : `"SearchQuery","CampaignId","CampaignName","Spend","Clicks","Impressions","ConversionsQualified"\r\n"temp agency phoenix","${campaignId}","Phoenix search","300.00","120","2000","6"\r\n"free resume templates","${campaignId}","Phoenix search","75.25","40","900","0"\r\n`;
const submitted: string[] = [];

const fake = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input), u = new URL(url), headers = new Headers(init?.headers as HeadersInit);
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
    const form = new URLSearchParams(String(init?.body ?? ''));
    if (form.get('client_secret') !== 'ms-secret') return json(401, { error: 'invalid_client' });
    if (form.get('grant_type') === 'authorization_code') return json(200, { access_token: 'ms-access-1', refresh_token: 'ms-refresh-1', expires_in: 3600, scope: 'https://ads.microsoft.com/msads.manage', id_token: idToken('lena@echelon.example') });
    return json(200, { access_token: 'ms-access-2', refresh_token: 'ms-refresh-2', expires_in: 3600 });
  }
  if (u.host === 'download.example') return new Response(u.pathname === '/geo.csv'
    ? 'Location Id,Bing Display Name,Location Type,Replaces,Status,AdWords Location Id\n190,United States,Country,,Active,2840\n32,Canada,Country,,Active,2124\n71000,"Phoenix, Arizona, United States",City,,Active,\n'
    : zip('report.csv', report(u.pathname.slice(1))));
  if (!u.host.endsWith('bingads.microsoft.com')) return json(404, {});
  const body = JSON.parse(String(init?.body ?? '{}'));
  calls.push({ method: init?.method ?? 'GET', path: u.pathname, headers, body });
  if (headers.get('developertoken') !== 'DEV') return json(401, { Code: 105, ErrorCode: 'InvalidCredentials', Message: 'Authentication failed.' });
  if (!/^Bearer ms-access-/.test(headers.get('authorization') ?? '')) return json(401, { Code: 109, ErrorCode: 'AuthenticationTokenExpired', Message: 'Expired' });
  const p = u.pathname;
  if (p.endsWith('/User/Query')) return json(200, { User: { Id: 77, UserName: 'lena' } });
  if (p.endsWith('/Accounts/Search')) return json(200, { Accounts: [
    { Id: 5001, Name: 'Echelon Staffing', Number: 'F12345', CurrencyCode: 'USD', ParentCustomerId: 9001, AccountLifeCycleStatus: 'Active' },
    { Id: 5002, Name: 'Old account', Number: 'F99999', CurrencyCode: 'USD', ParentCustomerId: 9001, AccountLifeCycleStatus: 'Inactive' }] });
  if (p.endsWith('/GeoLocationsFileUrl/Query')) return json(200, { FileUrl: 'https://download.example/geo.csv', FileUrlExpiryTimeUtc: '2026-12-10T12:00:00Z' });
  if (p.endsWith('/GenerateReport/Submit')) { submitted.push(body.ReportRequest.Type); return json(200, { ReportRequestId: body.ReportRequest.Type }); }
  if (p.endsWith('/GenerateReport/Poll')) {
    polls++;
    return json(200, { ReportRequestStatus: polls <= 2 ? { Status: 'Pending', ReportDownloadUrl: null } : { Status: 'Success', ReportDownloadUrl: `https://download.example/${body.ReportRequestId}` } });
  }
  if (p.endsWith('/Campaigns') && init?.method === 'POST') { campaignId = String(++n); return json(200, { CampaignIds: [Number(campaignId)], PartialErrors: [] }); }
  if (p.endsWith('/Campaigns') && init?.method === 'PUT') return json(200, { PartialErrors: [] });
  if (p.endsWith('/CampaignCriterions')) return json(200, { CampaignCriterionIds: [++n], NestedPartialErrors: [] });
  if (p.endsWith('/EntityNegativeKeywords')) return json(200, { NegativeKeywordIds: [{ Ids: [++n] }], NestedPartialErrors: [] });
  if (p.endsWith('/AdGroups')) return json(200, { AdGroupIds: [++n], PartialErrors: [] });
  if (p.endsWith('/Keywords')) return json(200, { KeywordIds: body.Keywords.map(() => ++n), PartialErrors: [] });
  if (p.endsWith('/Ads')) {
    if (failAdOnce) { failAdOnce = false; return json(200, { AdIds: [null], PartialErrors: [{ Code: 1013, ErrorCode: 'CampaignServiceEditorialValidationError', Message: 'The headline uses excessive capitalization.', Index: 0, Type: 'EditorialError' }] }); }
    return json(200, { AdIds: [++n], PartialErrors: [] });
  }
  return json(404, { Code: 0, ErrorCode: 'NotFound', Message: `no ${p}` });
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
const draft = { channel: 'microsoft', name: 'Phoenix search', countries: 'US', daily_budget: 40, link_url: 'https://echelonstaffingsolutions.com/jobs', max_cpc: 3.5,
  keywords: 'temp agency phoenix, staffing agency phoenix', negatives: 'free', match_type: 'exact',
  headlines: 'Staffing in Phoenix\nCrews Ready Fast\nCall Echelon Today', descriptions: 'Screened workers for warehouses.\nThirty years of staffing.' };
const row = () => query<any>(cfg, `SELECT to_json(p) FROM paid_campaigns p WHERE id = '${camp}';`);
const sent = (suffix: string) => calls.filter(c => c.path.endsWith(suffix));

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'e'.repeat(64)),
    microsoftAds: createMicrosoftAds({ fetchFn: fake, developerToken: 'DEV', pollMs: [1, 1] }), microsoftApp: { clientId: 'ms-id', clientSecret: 'ms-secret' },
    publicUrl: 'https://app.ordixit.com' });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Max Buyer', email: 'max@ordix.example', template: 'media_buyer' });
  buyer = await onboard('max@ordix.example');
});
after(async () => { await new Promise(r => server.close(r)); drop(); });

test('the zip reader and CSV parser handle Microsoft’s files; without a developer token nothing connects', () => {
  assert.equal(unzipFirst(zip('a.csv', 'a,b\n1,2\n')), 'a,b\n1,2\n');
  assert.deepEqual(parseCsv('"x","y, z"\r\n"1","say ""hi"""\r\n'), [['x', 'y, z'], ['1', 'say "hi"']]);
  assert.equal(createMicrosoftAds({ fetchFn: fake }).configured, false);
});

test('connecting Microsoft lists the ad accounts the login manages, with their manager customer', async () => {
  const r = await owner('POST', `/api/clients/${echelon}/connections/microsoft`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const url = new URL(r.data.url);
  assert.equal(url.host, 'login.microsoftonline.com');
  assert.match(url.searchParams.get('scope')!, /msads\.manage/);
  assert.match(url.searchParams.get('scope')!, /offline_access/);
  assert.equal((await owner('POST', '/oauth/microsoft/finish', { query: `?state=${url.searchParams.get('state')}&code=good` })).status, 200);
  const conn = (await owner('GET', `/api/clients/${echelon}/connections`)).data[0];
  assert.equal(conn.provider, 'microsoft');
  assert.equal(conn.account, 'lena@echelon.example');
  assert.deepEqual(conn.properties.map((p: any) => p.label), ['Echelon Staffing (F12345, USD)'], 'inactive accounts are left out');
  assert.ok(conn.properties[0].selected, 'the only one is chosen');
  assert.equal(query<string>(cfg, `SELECT to_json(external_id) FROM connection_properties WHERE kind = 'microsoft_ads_account';`), '9001>5001');
  assert.ok(sent('/Accounts/Search').every(c => !c.headers.get('customerid')), 'customer management calls carry no customer headers');
  assert.equal((await buyer('GET', `/api/clients/${echelon}/paid`)).data.microsoftAccount.label, 'Echelon Staffing (F12345, USD)');
});

test('Microsoft drafts are checked like Google’s', async () => {
  const bad = async (x: Record<string, unknown>) => (await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, ...x })).data.error;
  assert.match(await bad({ headlines: 'This headline is far too long for Microsoft' }), /Microsoft allows up to 15 headlines of up to 30/);
  assert.match(await bad({ countries: 'US, ZZ' }), /Microsoft campaigns can target .* \(not ZZ\)/);
  const d = (await buyer('POST', `/api/clients/${echelon}/paid`, draft)).data;
  assert.equal(d.channel, 'microsoft');
  camp = d.id;
});

test('launching builds the Search campaign paused, resumes after a refused ad, then switches it on', async () => {
  failAdOnce = true;
  const first = await buyer('POST', `/api/paid/${camp}/launch`, {});
  assert.equal(first.status, 502);
  assert.match(first.data.error, /excessive capitalization/);
  assert.deepEqual(row().google_steps, ['targeting', 'negatives', 'keywords']);
  const again = await buyer('POST', `/api/paid/${camp}/launch`, {});
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.campaign.status, 'active');
  assert.equal(sent('/Campaigns').filter(c => c.method === 'POST').length, 1, 'one campaign');
  assert.equal(sent('/Keywords').length, 1, 'keywords added once');
  const c = sent('/Campaigns')[0].body;
  assert.equal(c.AccountId, 5001);
  assert.deepEqual(c.Campaigns[0], { Name: 'Phoenix search', CampaignType: 'Search', Status: 'Paused', BudgetType: 'DailyBudgetStandard', DailyBudget: 40, Languages: ['English'],
    BiddingScheme: { Type: 'MaxClicks', MaxCpc: { Amount: 3.5 } } });
  assert.ok(calls.filter(x => !/User|Accounts\/Search/.test(x.path)).every(x => x.headers.get('customerid') === '9001' && x.headers.get('customeraccountid') === '5001' && x.headers.get('developertoken') === 'DEV'));
  const crit = sent('/CampaignCriterions')[0].body;
  assert.equal(crit.CriterionType, 'Targets');
  assert.deepEqual(crit.CampaignCriterions[0].Criterion, { Type: 'LocationCriterion', LocationId: 190 }, 'the United States id from Microsoft’s locations file');
  assert.deepEqual(sent('/EntityNegativeKeywords')[0].body.EntityNegativeKeywords[0].NegativeKeywords, [{ Text: 'free', MatchType: 'Phrase' }]);
  assert.deepEqual(sent('/Keywords')[0].body.Keywords, [{ Text: 'temp agency phoenix', MatchType: 'Exact' }, { Text: 'staffing agency phoenix', MatchType: 'Exact' }]);
  const ad = sent('/Ads').at(-1)!.body.Ads[0];
  assert.equal(ad.Type, 'ResponsiveSearch');
  assert.deepEqual(ad.Headlines[0], { Asset: { Type: 'TextAsset', Text: 'Staffing in Phoenix' } });
  assert.deepEqual(ad.FinalUrls, ['https://echelonstaffingsolutions.com/jobs']);
  const on = sent('/Campaigns').at(-1)!;
  assert.deepEqual([on.method, on.body.Campaigns[0]], ['PUT', { Id: Number(campaignId), Status: 'Active' }]);
});

test('budget, pause and negative keywords go to Microsoft', async () => {
  assert.equal((await buyer('POST', `/api/paid/${camp}/budget`, { dailyBudget: 50 })).status, 200);
  assert.deepEqual(sent('/Campaigns').at(-1)!.body.Campaigns[0], { Id: Number(campaignId), DailyBudget: 50 });
  const neg = await buyer('POST', `/api/paid/${camp}/negatives`, { keywords: 'jobs near me' });
  assert.deepEqual(neg.data.campaign.negatives, ['free', 'jobs near me']);
  assert.equal(sent('/EntityNegativeKeywords').at(-1)!.body.EntityNegativeKeywords[0].EntityType, 'Campaign');
  assert.equal((await buyer('POST', `/api/paid/${camp}/pause`, {})).data.campaign.status, 'paused');
  assert.equal(sent('/Campaigns').at(-1)!.body.Campaigns[0].Status, 'Paused');
  assert.equal((await buyer('POST', `/api/paid/${camp}/resume`, {})).data.campaign.status, 'active');
});

test('the 30-day report is submitted, polled until ready and read from the zipped CSV; a rule blocks the wasted search term', async () => {
  const r = await buyer('GET', `/api/clients/${echelon}/microsoft-ads`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.totals.cost, 1204.5);
  assert.equal(r.data.currency, 'USD');
  assert.deepEqual(r.data.searchTerms.map((s: any) => s.term), ['temp agency phoenix', 'free resume templates']);
  assert.deepEqual(submitted.sort(), ['CampaignPerformanceReportRequest', 'SearchQueryPerformanceReportRequest']);
  const sub = sent('/GenerateReport/Submit')[0].body.ReportRequest;
  assert.deepEqual([sub.Format, sub.Aggregation, sub.Time.PredefinedTime, sub.Scope.AccountIds], ['Csv', 'Summary', 'Last30Days', [5001]]);
  const view = (await buyer('GET', `/api/clients/${echelon}/media-buying`)).data;
  assert.equal(view.pacing.microsoftSpend30, 1204.5);

  const rule = await owner('POST', `/api/clients/${echelon}/media-rules`, { name: 'Junk searches', channel: 'microsoft', metric: 'search_term_no_conversions', threshold: 50, action: 'block_terms', mode: 'act' });
  assert.equal(rule.status, 200, JSON.stringify(rule.data));
  const run = await owner('POST', `/api/clients/${echelon}/media-rules/run`, {});
  assert.equal(run.data.hits, 1, JSON.stringify(run.data));
  assert.deepEqual(row().negatives, ['free', 'jobs near me', 'free resume templates']);
  assert.deepEqual(sent('/EntityNegativeKeywords').at(-1)!.body.EntityNegativeKeywords[0].NegativeKeywords.map((k: any) => k.Text), ['free resume templates']);
});
