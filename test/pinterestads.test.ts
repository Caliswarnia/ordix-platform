// Pinterest Ads (075) against a simulated Pinterest API v5: the connection asks for the ad scopes and lists ad accounts
// next to boards, Pin-ad drafts, launching piece by piece (paused Consideration campaign, ad group with the daily
// budget in micro-units and countries, the ad's Pin on the chosen board, the ad; resumed after a refused ad without
// duplicates), budget on the ad group, pause and resume on the campaign, the 30-day report, a rule, and the
// cross-channel view.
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
import { createPinterest, pinterestAuthUrl } from '../src/pinterest.ts';
import { createPinterestAds } from '../src/pinterestads.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('pinterestads');
const API = 'https://api.pinterest.com/v5';
let server: Server, base = '', n = 700, failAdOnce = false, campaignId = '';
const calls: { method: string; url: string; body: any }[] = [];
const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const bulk = (id: string) => json(200, { items: [{ data: { id }, exceptions: [] }] });

const fake = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input), method = init?.method ?? 'GET', h = new Headers(init?.headers as HeadersInit);
  const raw = typeof init?.body === 'string' ? init.body : '';
  const body = raw.startsWith('[') || raw.startsWith('{') ? JSON.parse(raw) : raw;
  calls.push({ method, url, body });
  if (url === `${API}/oauth/token`) return json(200, { access_token: 'pina-1', refresh_token: 'pinr-1', expires_in: 2592000, refresh_token_expires_in: 31536000 });
  if (h.get('authorization') !== 'Bearer pina-1') return json(401, { code: 2, message: 'Authentication failed.' });
  const p = url.slice(API.length);
  if (p === '/user_account') return json(200, { username: 'echelonstaffing' });
  if (p.startsWith('/boards?')) return json(200, { items: [{ id: 'b1', name: 'Jobs in Phoenix', privacy: 'PUBLIC' }], bookmark: null });
  if (p.startsWith('/ad_accounts?')) return json(200, { items: [{ id: '549755885175', name: 'Echelon Ads', currency: 'USD' }], bookmark: null });
  if (p === '/ad_accounts/549755885175/campaigns' && method === 'POST') { campaignId = String(++n); return bulk(campaignId); }
  if (p === '/ad_accounts/549755885175/campaigns' && method === 'PATCH') return bulk(body[0].id);
  if (p === '/ad_accounts/549755885175/ad_groups' && method === 'POST') return bulk(String(++n));
  if (p === '/ad_accounts/549755885175/ad_groups' && method === 'PATCH') return bulk(body[0].id);
  if (p === '/pins' && method === 'POST') return json(201, { id: `pin-${++n}` });
  if (p === '/ad_accounts/549755885175/ads' && method === 'POST') {
    if (failAdOnce) { failAdOnce = false; return json(200, { items: [{ data: null, exceptions: [{ code: 2723, message: 'Pin is not eligible for promotion' }] }] }); }
    return bulk(String(++n));
  }
  if (p.startsWith('/ad_accounts/549755885175/campaigns?')) return json(200, { items: [{ id: campaignId, name: 'Pin hiring' }] });
  if (p.startsWith('/ad_accounts/549755885175/campaigns/analytics?')) return json(200, [{ CAMPAIGN_ID: campaignId, SPEND_IN_DOLLAR: 312.456, TOTAL_IMPRESSION: 40000, TOTAL_CLICKTHROUGH: 520, TOTAL_CONVERSIONS: 0 }]);
  return json(404, { code: 404, message: `no ${method} ${p}` });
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
const draft = { channel: 'pinterest', name: 'Pin hiring', countries: 'US, CA', daily_budget: 40, page_id: 'b1', link_url: 'https://echelonstaffingsolutions.com/jobs',
  headline: 'Warehouse jobs in Phoenix', primary_text: 'Weekly pay, shifts that fit. Apply in 5 minutes.', image_url: 'https://app.ordixit.com/media/ad.jpg' };
const row = () => query<any>(cfg, `SELECT to_json(p) FROM paid_campaigns p WHERE id = '${camp}';`);
const sent = (path: string, method = 'POST') => calls.filter(c => c.method === method && c.url === `${API}${path}`);

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'e'.repeat(64)),
    pinterest: createPinterest(fake), pinterestAds: createPinterestAds(fake), pinterestApp: { clientId: 'pin-app', clientSecret: 'pin-secret' }, publicUrl: 'https://app.ordixit.com' });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Max Buyer', email: 'max@ordix.example', template: 'media_buyer' });
  buyer = await onboard('max@ordix.example');
});
after(async () => { await new Promise(r => server.close(r)); drop(); });

test('connecting Pinterest asks for the ad scopes and lists ad accounts next to boards', async () => {
  const r = await owner('POST', `/api/clients/${echelon}/connections/pinterest`, {});
  const url = new URL(r.data.url);
  assert.match(url.searchParams.get('scope')!, /pins:write.*ads:read,ads:write/);
  const fin = await owner('POST', '/oauth/pinterest/finish', { query: `?state=${url.searchParams.get('state')}&code=good` });
  assert.equal(fin.status, 200, JSON.stringify(fin.data));
  const conn = (await owner('GET', `/api/clients/${echelon}/connections`)).data[0];
  assert.deepEqual(conn.properties.map((p: any) => [p.kind, p.label, p.selected]).sort(),
    [['pinterest_ad_account', 'Echelon Ads (549755885175, USD)', true], ['pinterest_board', 'Jobs in Phoenix', true]]);
  const paid = (await buyer('GET', `/api/clients/${echelon}/paid`)).data;
  assert.deepEqual([paid.pinterestReady, paid.pinterestAccount.label, paid.pinterestBoards], [true, 'Echelon Ads (549755885175, USD)', [{ id: 'b1', label: 'Jobs in Phoenix' }]]);
});

test('Pinterest drafts are checked, and launching builds campaign, ad group, Pin and ad, resuming after a refusal', async () => {
  assert.match((await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, headline: 'x'.repeat(101) })).data.error, /Pin titles can be up to 100/);
  assert.match((await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, primary_text: 'x'.repeat(501) })).data.error, /up to 500/);
  assert.match((await buyer('POST', `/api/paid/${(await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, image_url: '' })).data.id}/launch`, {})).data.error, /Add an image/);
  camp = (await buyer('POST', `/api/clients/${echelon}/paid`, draft)).data.id;
  failAdOnce = true;
  const first = await buyer('POST', `/api/paid/${camp}/launch`, {});
  assert.equal(first.status, 502);
  assert.match(first.data.error, /not eligible for promotion/);
  assert.equal(row().status, 'failed');
  const again = await buyer('POST', `/api/paid/${camp}/launch`, {});
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.campaign.status, 'active');
  for (const p of ['/ad_accounts/549755885175/campaigns', '/ad_accounts/549755885175/ad_groups', '/pins']) assert.equal(sent(p).length, 1, `${p} made once`);
  const c = sent('/ad_accounts/549755885175/campaigns')[0].body[0];
  assert.deepEqual([c.objective_type, c.status, c.ad_account_id], ['CONSIDERATION', 'PAUSED', '549755885175']);
  const g = sent('/ad_accounts/549755885175/ad_groups')[0].body[0];
  assert.deepEqual([g.campaign_id, g.budget_type, g.budget_in_micro_currency, g.billable_event, g.bid_strategy_type, g.targeting_spec],
    [campaignId, 'DAILY', 40_000_000, 'CLICKTHROUGH', 'AUTOMATIC_BID', { GEO: ['US', 'CA'] }]);
  assert.deepEqual(sent('/pins')[0].body, { board_id: 'b1', title: draft.headline, description: draft.primary_text, link: draft.link_url, media_source: { source_type: 'image_url', url: draft.image_url } });
  assert.deepEqual(sent('/ad_accounts/549755885175/ads').at(-1)!.body[0], { ad_group_id: row().ext_adset, creative_type: 'REGULAR', pin_id: row().ext_creative, name: 'Pin hiring · ad', status: 'ACTIVE' });
  assert.deepEqual(sent('/ad_accounts/549755885175/campaigns', 'PATCH').at(-1)!.body, [{ id: campaignId, ad_account_id: '549755885175', status: 'ACTIVE' }], 'switched on last');
});

test('budget goes on the ad group, pause and resume on the campaign; the report, a rule and the cross-channel view use Pinterest numbers', async () => {
  assert.equal((await buyer('POST', `/api/paid/${camp}/budget`, { dailyBudget: 45.5 })).status, 200);
  assert.deepEqual(sent('/ad_accounts/549755885175/ad_groups', 'PATCH').at(-1)!.body, [{ id: row().ext_adset, ad_account_id: '549755885175', budget_in_micro_currency: 45_500_000 }]);
  assert.equal((await buyer('POST', `/api/paid/${camp}/pause`, {})).data.campaign.status, 'paused');
  assert.equal(sent('/ad_accounts/549755885175/campaigns', 'PATCH').at(-1)!.body[0].status, 'PAUSED');
  assert.equal((await buyer('POST', `/api/paid/${camp}/resume`, {})).data.campaign.status, 'active');

  const r = await buyer('GET', `/api/clients/${echelon}/pinterest-ads`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual([r.data.totals.cost, r.data.totals.clicks, r.data.currency, r.data.campaigns[0].name, r.data.campaigns[0].id], [312.46, 520, 'USD', 'Pin hiring', campaignId]);
  const a = new URL(calls.find(x => x.url.includes('/campaigns/analytics'))!.url).searchParams;
  assert.deepEqual([a.get('campaign_ids'), a.get('granularity')], [campaignId, 'TOTAL']);
  assert.match(a.get('start_date')!, /^\d{4}-\d{2}-\d{2}$/);
  const mb = (await buyer('GET', `/api/clients/${echelon}/media-buying`)).data;
  assert.equal(mb.pacing.pinterestSpend30, 312.46);
  assert.deepEqual(mb.pinterest.campaigns.map((x: any) => x.id), [campaignId]);
  assert.ok(mb.channels.rows.some((x: any) => x.channel === 'pinterest' && x.name === 'Pinterest'), 'in the cross-channel view');

  const rule = await owner('POST', `/api/clients/${echelon}/media-rules`, { name: 'No conversions', channel: 'pinterest', metric: 'spend_no_conversions', threshold: 300, action: 'pause', mode: 'act' });
  assert.equal(rule.status, 200, JSON.stringify(rule.data));
  assert.equal((await owner('POST', `/api/clients/${echelon}/media-rules/run`, {})).data.hits, 1);
  assert.equal(row().status, 'paused');
});

test('without ads access Pinterest asks only for the posting scopes', () => {
  const app = { clientId: 'pin-app', redirectUri: 'https://app.ordixit.com/oauth/pinterest/callback' };
  assert.doesNotMatch(new URL(pinterestAuthUrl(app, 's')).searchParams.get('scope')!, /ads:/);
  assert.match(new URL(pinterestAuthUrl(app, 's', true)).searchParams.get('scope')!, /ads:read,ads:write/);
});
