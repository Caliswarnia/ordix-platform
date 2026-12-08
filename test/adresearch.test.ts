// Ad research (043) against a simulated DataForSEO: text ads (top or bottom, landing pages checked) and Shopping
// products read from Google results, advertisers and sellers summed across keywords and marked client, competitor or
// new, the run kept and costed, 5 a day, and who may see or run it.
import { adsOnPage, summarize } from '../src/adresearch.ts';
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
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('adresearch');
let server: Server, base = '';
const LOGIN = 'ops@ordixit.com', PASS = 'dfs-api-password-123';
const GOOD = `Basic ${Buffer.from(`${LOGIN}:${PASS}`).toString('base64')}`;
const calls: { path: string; task: any }[] = [];
const ok = (cost: number, result: unknown) => ({ version: '0.1', status_code: 20000, status_message: 'Ok.', cost, tasks_count: 1, tasks_error: 0,
  tasks: [{ id: 't1', status_code: 20000, status_message: 'Ok.', cost, result_count: 1, result: [result] }] });
const serps: Record<string, any[]> = {
  'emergency plumber': [
    { type: 'paid', rank_group: 1, rank_absolute: 1, domain: 'www.rival-one.example', title: 'Plumber in 30 Minutes', description: '24/7 emergency plumbing.  Call now.', url: 'https://www.rival-one.example/ppc' },
    { type: 'paid', rank_group: 2, rank_absolute: 2, domain: 'echelon.example', title: 'Echelon Plumbing', description: 'Licensed plumbers.', url: 'https://echelon.example/' },
    { type: 'organic', rank_group: 1, rank_absolute: 3, domain: 'echelon.example', url: 'https://echelon.example/' },
    { type: 'shopping', rank_absolute: 4, items: [{ type: 'shopping_element', title: 'Plunger Pro', source: 'HomeMart', price: { current: 12.5, currency: 'USD' }, url: 'https://homemart.example/p' },
      { title: 'Plunger Pro', source: 'HomeMart', price: { current: 12.5 } }, { title: 'Pipe Kit', source: 'ToolBarn', price: { current: 10, max_value: 20, is_price_range: true, currency: 'USD' } }] },
    { type: 'paid', rank_group: 1, rank_absolute: 9, domain: 'cheap-pipes.example', title: 'Cheap Pipes', description: 'Bottom ad', url: 'javascript:alert(1)' },
  ],
  'water heater repair': [
    { type: 'organic', rank_group: 1, rank_absolute: 1, domain: 'other.example', url: 'https://other.example/' },
    { type: 'paid', rank_group: 1, rank_absolute: 5, domain: 'rival-one.example', title: 'Water Heaters Fixed', description: 'Same day.', url: 'https://rival-one.example/wh' },
  ],
  'no ads here': [{ type: 'organic', rank_group: 1, rank_absolute: 1, domain: 'x.example', url: 'https://x.example/' }],
};
const fake = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), auth = new Headers(init?.headers as HeadersInit).get('authorization');
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (auth !== GOOD) return json(401, { status_code: 40100, status_message: 'You are not authorized' });
  const p = u.pathname.replace(/^\/v3/, ''), task = init?.body ? JSON.parse(String(init.body))[0] : null;
  calls.push({ path: p, task });
  if (p === '/appendix/user_data') return json(200, ok(0, { login: LOGIN, money: { total: 50, balance: 48.5 } }));
  if (p === '/serp/google/organic/live/advanced') return json(200, ok(0.002, { keyword: task.keyword, items: serps[task.keyword] ?? [] }));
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

const run = (b: object) => seo('POST', `/api/clients/${echelon}/ad-research`, b);

test('ads and Shopping products are read from a results page', () => {
  const { ads, shopping } = adsOnPage(serps['emergency plumber']);
  assert.deepEqual(ads.map(a => [a.domain, a.where, a.rank]), [['rival-one.example', 'top', 1], ['echelon.example', 'top', 2], ['cheap-pipes.example', 'bottom', 1]]);
  assert.equal(ads[0].description, '24/7 emergency plumbing. Call now.');
  assert.equal(ads[2].url, 'https://cheap-pipes.example/', 'only http(s) landing pages are kept');
  assert.deepEqual(shopping, [{ title: 'Plunger Pro', seller: 'HomeMart', price: '$12.50', url: 'https://homemart.example/p' }, { title: 'Pipe Kit', seller: 'ToolBarn', price: '$10.00 – $20.00', url: null }]);
  assert.deepEqual(adsOnPage(null as any), { ads: [], shopping: [] });
  const s = summarize([{ keyword: 'a', ...adsOnPage(serps['emergency plumber']) }, { keyword: 'b', ...adsOnPage(serps['water heater repair']) }], { client: 'https://www.echelon.example', rivals: ['rival-one.example'], before: ['echelon.example'] });
  assert.deepEqual(s.advertisers.map(a => [a.domain, a.keywords, a.share, a.top, a.client, a.competitor, a.new]),
    [['rival-one.example', 2, 100, 1, false, true, true], ['echelon.example', 1, 50, 1, true, false, false], ['cheap-pipes.example', 1, 50, 0, false, false, true]]);
});

test('a run finds who advertises, keeps it with its cost, and marks new advertisers next time', async () => {
  assert.match((await run({ text: 'emergency plumber' })).data.error, /DataForSEO API login first/);
  assert.equal((await owner('POST', '/api/agency/dataforseo', { login: LOGIN, password: PASS })).status, 200);
  await owner('POST', `/api/clients/${echelon}/competitors`, { name: 'Rival One', domain: 'rival-one.example' });
  assert.equal((await run({ text: '' })).status, 400);
  assert.equal((await run({ text: Array.from({ length: 21 }, (_, i) => `k${i}`).join('\n') })).status, 400, 'up to 20 keywords');
  assert.equal((await run({ text: 'x', location: 'Mars <script>' })).status, 400);
  const r = await run({ text: 'Emergency plumber\nwater heater repair\nno ads here\nemergency plumber', location: 'Phoenix, Arizona, United States' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.location, 'Phoenix,Arizona,United States');
  assert.equal(r.data.keywords.length, 3, 'duplicates dropped');
  assert.equal(r.data.withAds, 2); assert.equal(r.data.withShopping, 1); assert.equal(r.data.cost, 0.006);
  assert.equal(calls.filter(c => c.path === '/serp/google/organic/live/advanced')[0].task.location_name, 'Phoenix,Arizona,United States');
  assert.deepEqual(r.data.advertisers[0], { domain: 'rival-one.example', keywords: 2, share: 67, top: 1, avgRank: 1, title: 'Plumber in 30 Minutes', description: '24/7 emergency plumbing. Call now.', client: false, competitor: true, new: false });
  assert.equal(r.data.advertisers.find((a: any) => a.domain === 'echelon.example').client, true);
  assert.equal(r.data.sellers[0].seller, 'HomeMart');

  serps['no ads here'] = [{ type: 'paid', rank_group: 1, rank_absolute: 1, domain: 'newcomer.example', title: 'New', description: 'd', url: 'https://newcomer.example/' }];
  const again = await run({ text: 'emergency plumber\nno ads here', location: 'Phoenix,Arizona,United States' });
  assert.deepEqual(again.data.advertisers.filter((a: any) => a.new).map((a: any) => a.domain), ['newcomer.example']);
  const ov = (await seo('GET', `/api/clients/${echelon}/ad-research`)).data;
  assert.equal(ov.runs.length, 2); assert.equal(ov.latest.id, again.data.id); assert.equal(ov.today, 2);
  assert.equal((await seo('GET', `/api/ad-research/${r.data.id}`)).data.keywords.length, 3);
  assert.equal(query<string>(cfg, `SELECT to_json(kind) FROM market_data_pulls WHERE id = '${r.data.id}';`), 'ad_research');
});

test('5 runs a day; others can’t see or run it', async () => {
  for (let i = 0; i < 3; i++) assert.equal((await run({ text: 'emergency plumber' })).status, 200);
  assert.match((await run({ text: 'emergency plumber' })).data.error, /5 ad research runs/);
  assert.equal((await other('GET', `/api/clients/${echelon}/ad-research`)).status, 403);
  const id = (await seo('GET', `/api/clients/${echelon}/ad-research`)).data.runs[0].id;
  assert.equal((await other('GET', `/api/ad-research/${id}`)).status, 404);
  await owner('POST', '/api/team', { fullName: 'Vic Viewer', email: 'vic@echelon.example', template: 'client_viewer', clientId: echelon });
  const viewer = await onboard('vic@echelon.example');
  const v = await viewer('POST', `/api/clients/${echelon}/ad-research`, { text: 'x' });
  assert.equal(v.status, 403);
});
