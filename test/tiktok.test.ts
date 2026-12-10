// TikTok Ads against a simulated TikTok API for Business v1.3: connecting (auth_code, advertisers listed with their
// currency), video ad drafts, launching piece by piece (created switched off, resumed after a refused ad without
// re-uploading, countries from /tool/region/, ages as TikTok age groups), budget, pause and resume, the 30-day
// report, and a rule pausing a campaign that spends without conversions.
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
import { createTikTokAds, ageGroups } from '../src/tiktokads.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('tiktok');
let server: Server, base = '', n = 700;
const calls: { method: string; path: string; token: string | null; body: any }[] = [];
let failAdOnce = false, campaignId = '';
const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, message: 'OK', request_id: 'r', data }), { headers: { 'content-type': 'application/json' } });
const bad = (code: number, message: string) => new Response(JSON.stringify({ code, message, request_id: 'r', data: {} }), { headers: { 'content-type': 'application/json' } });

const fake = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input)), headers = new Headers(init?.headers as HeadersInit);
  const p = u.pathname.replace('/open_api/v1.3', '');
  const body = init?.body ? JSON.parse(String(init.body)) : Object.fromEntries(u.searchParams);
  const token = headers.get('access-token');
  calls.push({ method: init?.method ?? 'GET', path: p, token, body });
  if (p === '/oauth2/access_token/') return body.secret === 'tt-secret' && body.auth_code === 'good' ? ok({ access_token: 'tt-token', advertiser_ids: ['7001'], scope: [4, 5] }) : bad(40002, 'bad code');
  if (token !== 'tt-token') return bad(40105, 'Access token is incorrect');
  switch (p) {
    case '/oauth2/advertiser/get/': return ok({ list: [{ advertiser_id: '7001', advertiser_name: 'Echelon Staffing' }] });
    case '/advertiser/info/': return ok({ list: [{ advertiser_id: '7001', name: 'Echelon Staffing', currency: 'USD' }] });
    case '/tool/region/': return ok({ region_info: [{ location_id: '6252001', name: 'United States', region_code: 'US', level: 'COUNTRY' }, { location_id: '6251999', name: 'Canada', region_code: 'CA', level: 'COUNTRY' },
      { location_id: '5308655', name: 'Phoenix', region_code: 'US', level: 'CITY' }] });
    case '/campaign/create/': campaignId = String(++n); return ok({ campaign_id: campaignId });
    case '/adgroup/create/': return ok({ adgroup_id: String(++n) });
    case '/file/video/ad/upload/': return ok([{ video_id: 'v' + ++n, video_cover_url: 'https://p16.tiktokcdn.example/cover.jpg' }]);
    case '/file/image/ad/upload/': return ok({ image_id: 'img' + ++n });
    case '/identity/create/': return ok({ identity_id: 'id' + ++n });
    case '/ad/create/':
      if (failAdOnce) { failAdOnce = false; return bad(40002, 'Ad text contains prohibited words'); }
      return ok({ ad_ids: [String(++n)] });
    case '/campaign/status/update/': case '/adgroup/status/update/': case '/adgroup/budget/update/': return ok({});
    case '/report/integrated/get/': return ok({ list: [{ dimensions: { campaign_id: campaignId }, metrics: { campaign_name: 'Phoenix video', spend: '412.30', clicks: '900', impressions: '50000', conversion: '0' } }],
      page_info: { page: 1, total_page: 1 } });
  }
  return bad(40002, `no ${p}`);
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
const draft = { channel: 'tiktok', name: 'Phoenix video', countries: 'US, CA', age_min: 18, age_max: 34, daily_budget: 30, link_url: 'https://echelonstaffingsolutions.com/jobs',
  video_url: 'https://cdn.echelon.example/crew.mp4', display_name: 'Echelon Staffing', primary_text: 'Warehouse shifts in Phoenix this week. Apply in two minutes.', call_to_action: 'APPLY_NOW' };
const row = () => query<any>(cfg, `SELECT to_json(p) FROM paid_campaigns p WHERE id = '${camp}';`);
const sent = (path: string) => calls.filter(c => c.path === path);

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'e'.repeat(64)),
    tiktokAds: createTikTokAds({ fetchFn: fake }), tiktokApp: { clientId: 'tt-app', clientSecret: 'tt-secret' }, publicUrl: 'https://app.ordixit.com' });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Max Buyer', email: 'max@ordix.example', template: 'media_buyer' });
  buyer = await onboard('max@ordix.example');
});
after(async () => { await new Promise(r => server.close(r)); drop(); });

test('ages become TikTok age groups (18 to 65 is everyone)', () => {
  assert.deepEqual(ageGroups(18, 65), []);
  assert.deepEqual(ageGroups(18, 34), ['AGE_18_24', 'AGE_25_34']);
  assert.deepEqual(ageGroups(40, 60), ['AGE_35_44', 'AGE_45_54', 'AGE_55_100']);
});

test('connecting TikTok uses the auth_code and lists the advertiser with its currency', async () => {
  const r = await owner('POST', `/api/clients/${echelon}/connections/tiktok`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const url = new URL(r.data.url);
  assert.equal(url.host + url.pathname, 'business-api.tiktok.com/portal/auth');
  assert.equal(url.searchParams.get('app_id'), 'tt-app');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://app.ordixit.com/oauth/tiktok/callback');
  const fin = await owner('POST', '/oauth/tiktok/finish', { query: `?state=${url.searchParams.get('state')}&auth_code=good&code=good` });
  assert.equal(fin.status, 200, JSON.stringify(fin.data));
  const conn = (await owner('GET', `/api/clients/${echelon}/connections`)).data[0];
  assert.equal(conn.provider, 'tiktok');
  assert.deepEqual(conn.properties.map((p: any) => [p.label, p.selected]), [['Echelon Staffing (7001, USD)', true]]);
  assert.equal(sent('/oauth2/advertiser/get/')[0].body.secret, 'tt-secret');
});

test('TikTok drafts keep the ad text within 100 characters and need a video to launch', async () => {
  const r = await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, primary_text: 'x'.repeat(101) });
  assert.match(r.data.error, /up to 100 characters/);
  const d = (await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, video_url: '' })).data;
  camp = d.id;
  assert.match((await buyer('POST', `/api/paid/${camp}/launch`, {})).data.error, /Add a video/);
  const e = await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, id: camp });
  assert.deepEqual([e.data.id, e.data.video_url, e.data.channel], [camp, draft.video_url, 'tiktok'], 'saving with the id edits the draft');
});

test('launching builds the campaign switched off, resumes after a refused ad without re-uploading, then switches it on', async () => {
  failAdOnce = true;
  const first = await buyer('POST', `/api/paid/${camp}/launch`, {});
  assert.equal(first.status, 502, JSON.stringify(first.data));
  assert.match(first.data.error, /prohibited words/);
  const again = await buyer('POST', `/api/paid/${camp}/launch`, {});
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.campaign.status, 'active');
  assert.equal(sent('/campaign/create/').length, 1);
  assert.equal(sent('/file/video/ad/upload/').length, 1, 'the video is uploaded once');
  assert.equal(sent('/identity/create/').length, 1);
  assert.deepEqual(sent('/campaign/create/')[0].body, { advertiser_id: '7001', campaign_name: 'Phoenix video', objective_type: 'TRAFFIC', budget_mode: 'BUDGET_MODE_INFINITE', operation_status: 'DISABLE' });
  const g = sent('/adgroup/create/')[0].body;
  assert.deepEqual([g.location_ids, g.age_groups, g.budget, g.budget_mode, g.placements, g.operation_status], [['6252001', '6251999'], ['AGE_18_24', 'AGE_25_34'], 30, 'BUDGET_MODE_DAY', ['PLACEMENT_TIKTOK'], 'DISABLE']);
  assert.equal(sent('/file/image/ad/upload/')[0].body.image_url, 'https://p16.tiktokcdn.example/cover.jpg', 'the video’s cover becomes the ad’s cover');
  const ad = sent('/ad/create/').at(-1)!.body.creatives[0];
  assert.equal(ad.ad_format, 'SINGLE_VIDEO');
  assert.equal(ad.identity_type, 'CUSTOMIZED_USER');
  assert.deepEqual([ad.ad_text, ad.display_name, ad.call_to_action, ad.landing_page_url], [draft.primary_text, 'Echelon Staffing', 'APPLY_NOW', draft.link_url]);
  assert.equal(sent('/adgroup/status/update/')[0].body.operation_status, 'ENABLE');
  assert.equal(sent('/campaign/status/update/').at(-1)!.body.operation_status, 'ENABLE');
  assert.ok(calls.filter(c => c.path !== '/oauth2/access_token/').every(c => c.token === 'tt-token'));
});

test('budget, pause and resume go to TikTok; negative keywords don’t apply', async () => {
  assert.equal((await buyer('POST', `/api/paid/${camp}/budget`, { dailyBudget: 40 })).status, 200);
  assert.deepEqual(sent('/adgroup/budget/update/')[0].body.scheduled_budget, [{ adgroup_id: row().ext_adset, scheduled_budget: 40 }]);
  assert.equal((await buyer('POST', `/api/paid/${camp}/pause`, {})).data.campaign.status, 'paused');
  assert.equal(sent('/campaign/status/update/').at(-1)!.body.operation_status, 'DISABLE');
  assert.equal((await buyer('POST', `/api/paid/${camp}/resume`, {})).data.campaign.status, 'active');
  assert.match((await buyer('POST', `/api/paid/${camp}/negatives`, { keywords: 'free' })).data.error, /Google and Microsoft/);
});

test('the 30-day report feeds Media buying, and a rule pauses the campaign spending without conversions', async () => {
  const r = await buyer('GET', `/api/clients/${echelon}/tiktok-ads`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual([r.data.totals.cost, r.data.currency, r.data.campaigns[0].name], [412.3, 'USD', 'Phoenix video']);
  const q = sent('/report/integrated/get/')[0].body;
  assert.deepEqual([q.data_level, q.report_type, q.dimensions], ['AUCTION_CAMPAIGN', 'BASIC', '["campaign_id"]']);
  const mb = (await buyer('GET', `/api/clients/${echelon}/media-buying`)).data;
  assert.equal(mb.pacing.tiktokSpend30, 412.3);
  assert.deepEqual(mb.channels.rows.map((x: any) => [x.channel, x.spend, x.runningDaily]), [['tiktok', 412.3, 40]], 'the cross-channel report lists TikTok with its running budget');

  assert.match((await owner('POST', `/api/clients/${echelon}/media-rules`, { name: 'x', channel: 'tiktok', metric: 'search_term_no_conversions', threshold: 5, action: 'block_terms', mode: 'act' })).data.error, /Google and Microsoft/);
  const rule = await owner('POST', `/api/clients/${echelon}/media-rules`, { name: 'No leads', channel: 'tiktok', metric: 'spend_no_conversions', threshold: 300, action: 'pause', mode: 'act' });
  assert.equal(rule.status, 200, JSON.stringify(rule.data));
  const run = await owner('POST', `/api/clients/${echelon}/media-rules/run`, {});
  assert.equal(run.data.hits, 1, JSON.stringify(run.data));
  assert.equal(row().status, 'paused');
});
