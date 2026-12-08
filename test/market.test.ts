// Market data (018) against a simulated DataForSEO: the owner's API login checked and kept secret, competitor
// discovery as suggestions only, competitors' Google Ads keywords, backlinks side by side with the link gap added to
// Backlinks as graded opportunities, costs recorded, once a day per kind, ad library links, and who may do what.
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
import { adLibraryLinks } from '../src/marketdata.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('market');
let server: Server, base = '';
const LOGIN = 'ops@ordixit.com', PASS = 'dfs-api-password-123';
const GOOD = `Basic ${Buffer.from(`${LOGIN}:${PASS}`).toString('base64')}`;
const calls: { path: string; task: any }[] = [];
const ok = (cost: number, result: unknown) => ({ version: '0.1', status_code: 20000, status_message: 'Ok.', cost, tasks_count: 1, tasks_error: 0,
  tasks: [{ id: 't1', status_code: 20000, status_message: 'Ok.', cost, result_count: 1, result: [result] }] });
const linking: Record<string, string[]> = {
  'echelon.example': ['localnews.example', 'chamber.example'],
  'rival-one.example': ['staffingdirectory.example', 'chamber.example', 'industryblog.example', 'reddit.com'],
  'rival-two.example': ['staffingdirectory.example', 'rival-one.example'],
};
const fake = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), auth = new Headers(init?.headers as HeadersInit).get('authorization');
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (auth !== GOOD) return json(401, { status_code: 40100, status_message: 'You are not authorized' });
  const p = u.pathname.replace(/^\/v3/, ''), task = init?.body ? JSON.parse(String(init.body))[0] : null;
  calls.push({ path: p, task });
  if (p === '/appendix/user_data') return json(200, ok(0, { login: LOGIN, money: { total: 50, balance: 48.5 } }));
  if (p === '/dataforseo_labs/google/competitors_domain/live') return json(200, ok(0.0136, { target: task.target, total_count: 4, items: [
    { domain: 'echelon.example', intersections: 900, avg_position: 4 },
    { domain: 'www.rival-one.example', intersections: 120, avg_position: 8.43, full_domain_metrics: { organic: { etv: 5400.7 }, paid: { count: 35 } } },
    { domain: 'rival-three.example', intersections: 60, avg_position: 15.1, full_domain_metrics: { organic: { etv: 800 }, paid: { count: 0 } } },
    { domain: 'indeed.com', intersections: 500, avg_position: 3 },
  ] }));
  if (p === '/dataforseo_labs/google/ranked_keywords/live') return json(200, ok(0.0124, { target: task.target, total_count: task.target === 'rival-one.example' ? 35 : 0,
    items: task.target === 'rival-one.example' ? [{ keyword_data: { keyword: 'staffing agency columbus', keyword_info: { search_volume: 1300, cpc: 14.237 } }, ranked_serp_element: { serp_item: { type: 'paid', rank_group: 1 } } }] : [] }));
  if (p === '/backlinks/summary/live') return json(200, ok(0.02, { target: task.target, rank: task.target === 'echelon.example' ? 120 : 310, backlinks: 900, referring_main_domains: linking[task.target]?.length ?? 0 }));
  if (p === '/backlinks/referring_domains/live') return json(200, ok(0.0201, { target: task.target, items: (linking[task.target] ?? []).map((d, i) => ({ type: 'backlinks_referring_domain', domain: d, rank: 400 - i * 10, backlinks: 3 })) }));
  return json(404, { status_code: 40400, status_message: 'Not Found' });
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
let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, other: ReturnType<typeof client>;
let echelon = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64)), marketFetch: fake });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon', domain: 'echelon.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@ordix.example', template: 'seo_specialist' });
  seo = await onboard('sam@ordix.example');
});
after(() => { server.close(); drop(); });

test('only the owner connects DataForSEO; the login is checked and never stored in the clear', async () => {
  assert.match((await owner('POST', `/api/clients/${echelon}/market/discover`, {})).data.error, /DataForSEO API login first/);
  assert.equal((await seo('POST', '/api/agency/dataforseo', { login: LOGIN, password: PASS })).status, 403);
  assert.match((await owner('POST', '/api/agency/dataforseo', { login: LOGIN, password: 'wrong-password' })).data.error, /rejected the API login/);
  const r = await owner('POST', '/api/agency/dataforseo', { login: LOGIN, password: PASS });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.balance, 48.5);
  const audit = query<string>(cfg, `SELECT to_json(coalesce(string_agg(coalesce(after::text, '') || coalesce(before::text, ''), ''), '')) FROM audit_log;`);
  assert.ok(!audit.includes(PASS));
  const ov = (await seo('GET', `/api/clients/${echelon}/market`)).data;
  assert.equal(ov.connected, true);
  assert.equal((await other('GET', `/api/clients/${echelon}/market`)).status, 403, 'another agency can’t see it');
});

test('finding competitors adds suggestions only (never the client, big sites or known ones), records the cost, once a day', async () => {
  const r = await seo('POST', `/api/clients/${echelon}/market/discover`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.found.map((x: { domain: string }) => x.domain), ['rival-one.example', 'rival-three.example']);
  assert.equal(r.data.suggested, 2);
  assert.equal(r.data.cost, 0.0136);
  assert.deepEqual(calls.find(c => c.path.includes('competitors_domain'))!.task, { target: 'echelon.example', location_code: 2840, language_code: 'en', limit: 30, exclude_top_domains: true, item_types: ['organic', 'paid'] });
  const list = (await seo('GET', `/api/clients/${echelon}/competitors`)).data;
  assert.deepEqual(list.map((c: { domain: string; status: string; source: string }) => [c.domain, c.status, c.source]).sort(),
    [['rival-one.example', 'suggested', 'serp'], ['rival-three.example', 'suggested', 'serp']]);
  assert.match((await seo('POST', `/api/clients/${echelon}/market/discover`, {})).data.error, /Already pulled today/);
  const ov = (await seo('GET', `/api/clients/${echelon}/market`)).data;
  assert.equal(ov.pulls.discover.result.found.length, 2);
  assert.equal(ov.spentThisMonth, 0.0136);
});

test('ad keywords and the backlink gap need a confirmed competitor; ad library links are listed', async () => {
  assert.match((await seo('POST', `/api/clients/${echelon}/market/ad-keywords`, {})).data.error, /Confirm at least one competitor/);
  const list = (await seo('GET', `/api/clients/${echelon}/competitors`)).data;
  for (const c of list) if (c.domain === 'rival-one.example') await seo('POST', `/api/competitors/${c.id}`, { status: 'confirmed' });
  await seo('POST', `/api/clients/${echelon}/competitors`, { name: 'Rival Two', domain: 'rival-two.example' });
  const ads = await seo('POST', `/api/clients/${echelon}/market/ad-keywords`, {});
  assert.equal(ads.status, 200, JSON.stringify(ads.data));
  const one = ads.data.rivals.find((x: { domain: string }) => x.domain === 'rival-one.example');
  assert.deepEqual(one, { domain: 'rival-one.example', total: 35, keywords: [{ keyword: 'staffing agency columbus', volume: 1300, cpc: 14.24, position: 1 }] });
  assert.equal(calls.filter(c => c.path.includes('ranked_keywords')).every(c => c.task.item_types[0] === 'paid' && c.task.item_types.length === 1), true);
  const ov = (await seo('GET', `/api/clients/${echelon}/market`)).data;
  const two = ov.ads.find((a: { domain: string }) => a.domain === 'rival-two.example');
  assert.deepEqual(two, { domain: 'rival-two.example', name: two.name, ...adLibraryLinks('rival-two.example', two.name) });
  assert.match(adLibraryLinks('stromengineering.com', 'Strom Engineering').meta, /^https:\/\/www\.facebook\.com\/ads\/library\/\?.*q=Strom%20Engineering$/);
  assert.match(adLibraryLinks('stromengineering.com').meta, /q=stromengineering$/, 'no name: the domain without its ending');
  assert.equal(adLibraryLinks('stromengineering.com', 'Strom').google, 'https://adstransparency.google.com/?region=US&domain=stromengineering.com');
});

test('the backlink gap goes to Backlinks graded; links the client already has are not opportunities', async () => {
  const r = await seo('POST', `/api/clients/${echelon}/market/backlinks`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.sites.map((s: { domain: string; role: string; rank: number }) => [s.domain, s.role, s.rank]),
    [['echelon.example', 'client', 120], ['rival-one.example', 'competitor', 310], ['rival-two.example', 'competitor', 310]]);
  assert.equal(r.data.gap, 2, 'staffingdirectory and industryblog; chamber already links to the client, competitors themselves and reddit are left out');
  assert.equal(r.data.added, 2);
  const bl = (await seo('GET', `/api/clients/${echelon}/backlinks`)).data;
  const sd = bl.find((o: { domain: string }) => o.domain === 'staffingdirectory.example');
  assert.equal(sd.source, 'market_data');
  assert.equal(sd.kind, 'competitor_link');
  assert.deepEqual(sd.competitors.sort(), ['rival-one.example', 'rival-two.example']);
  assert.match(sd.reasons[0], /Links to 2 competitors, not to the client/);
  assert.ok(!bl.some((o: { domain: string }) => o.domain === 'reddit.com' || o.domain === 'chamber.example'));
  const spent = query<number>(cfg, `SELECT to_json(sum(cost_usd)) FROM market_data_pulls WHERE kind = 'backlinks';`);
  assert.equal(Number(spent), Number((3 * (0.02 + 0.0201)).toFixed(4)));
  assert.equal((await other('POST', `/api/clients/${echelon}/market/backlinks`, {})).status, 403);
});
