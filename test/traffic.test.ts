// Traffic estimates (024) against a simulated DataForSEO: organic and paid estimates, top 3/10, traffic value,
// 12-month history, top pages; the client vs confirmed competitors; any domain; reuse for 20 hours; 30 a day;
// who may do what; costs recorded.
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
import { toOverview } from '../src/traffic.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('traffic');
let server: Server, base = '';
const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const LOGIN = 'ops@ordixit.com', PASS = 'dfs-api-password-123';
const GOOD = `Basic ${Buffer.from(`${LOGIN}:${PASS}`).toString('base64')}`;
const calls: { path: string; task: any }[] = [];
const ok = (cost: number, result: unknown) => ({ status_code: 20000, status_message: 'Ok.', cost, tasks: [{ id: 't1', status_code: 20000, status_message: 'Ok.', cost, result: [result] }] });
const size: Record<string, number> = { 'echelon.example': 800, 'rival-one.example': 5400 };
const fake = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), auth = new Headers(init?.headers as HeadersInit).get('authorization');
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (auth !== GOOD) return json(401, { status_code: 40100, status_message: 'You are not authorized' });
  const p = u.pathname.replace(/^\/v3/, ''), task = init?.body ? JSON.parse(String(init.body))[0] : null;
  calls.push({ path: p, task });
  const etv = size[task?.target] ?? 100;
  if (p === '/appendix/user_data') return json(200, ok(0, { login: LOGIN, money: { balance: 100 } }));
  if (p === '/dataforseo_labs/google/domain_rank_overview/live') return json(200, ok(0.0101, { target: task.target, items: [{ metrics: {
    organic: { pos_1: 3, pos_2_3: 7, pos_4_10: 20, count: 410, etv: etv + 0.4, estimated_paid_traffic_cost: etv * 3.2 }, paid: { count: 12, etv: 90.6, estimated_paid_traffic_cost: 300 } } }] }));
  if (p === '/dataforseo_labs/google/historical_rank_overview/live') return json(200, ok(0.0105, { target: task.target, items: [
    { year: 2026, month: 11, metrics: { organic: { etv, count: 410 }, paid: { etv: 90 } } }, { year: 2026, month: 10, metrics: { organic: { etv: etv / 2, count: 300 } } }, { year: 2026, month: 13 } ] }));
  if (p === '/dataforseo_labs/google/relevant_pages/live') return json(200, ok(0.0102, { target: task.target, items: [
    { page_address: `https://${task.target}/jobs`, metrics: { organic: { etv: etv / 4, count: 40 } } }, { page_address: `https://${task.target}/`, metrics: { organic: { etv: etv / 2, count: 90 } } },
    { page_address: 'javascript:alert(1)', metrics: { organic: { etv: 9e9 } } } ] }));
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
let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, an: ReturnType<typeof client>, echelon = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets, marketFetch: fake });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon', domain: 'echelon.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@ordix.example', template: 'seo_specialist' });
  await owner('POST', '/api/team', { fullName: 'Ana Ruiz', email: 'ana@ordix.example', template: 'analyst' });
  seo = await onboard('sam@ordix.example');
  an = await onboard('ana@ordix.example');
});
after(() => { server.close(); drop(); });

test('toOverview: positions summed, history sorted and checked, only web pages, sorted by traffic', () => {
  const o = toOverview('x.example', { items: [{ metrics: { organic: { pos_1: 1, pos_2_3: 2, pos_4_10: 3, count: 9, etv: 10.6, estimated_paid_traffic_cost: 22 } } }] },
    { items: [{ year: 2026, month: 2, metrics: { organic: { etv: 5 } } }, { year: 2026, month: 1, metrics: { organic: { etv: 4 } } }, { year: 'x', month: 1 }] },
    { items: [{ page_address: 'https://x.example/a', metrics: { organic: { etv: 1 } } }, { page_address: 'https://x.example/b', metrics: { organic: { etv: 3 } } }, { page_address: 'ftp://x' }] });
  assert.deepEqual(o.organic, { traffic: 11, keywords: 9, top3: 3, top10: 6, value: 22 });
  assert.deepEqual(o.paid, { traffic: 0, keywords: 0, value: 0 });
  assert.deepEqual(o.history.map(h => h.month), ['2026-01', '2026-02']);
  assert.deepEqual(o.pages.map(p => p.url), ['https://x.example/b', 'https://x.example/a']);
  assert.deepEqual(toOverview('y.example', null, null, null).pages, []);
});

test('compare: the client and confirmed competitors, reused for 20 hours, costs recorded', async () => {
  assert.match((await seo('POST', `/api/clients/${echelon}/traffic/compare`)).data.error, /DataForSEO API login first/);
  assert.equal((await owner('POST', '/api/agency/dataforseo', { login: LOGIN, password: PASS })).status, 200);
  await owner('POST', `/api/clients/${echelon}/competitors`, { name: 'Rival One', domain: 'rival-one.example' });
  let r = await seo('POST', `/api/clients/${echelon}/traffic/compare`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.sites.map((s: any) => [s.domain, s.organic.traffic, s.reused]), [['echelon.example', 800, false], ['rival-one.example', 5400, false]]);
  assert.deepEqual(r.data.sites[0].organic, { traffic: 800, keywords: 410, top3: 10, top10: 30, value: 2560 });
  assert.deepEqual(r.data.sites[0].history, [{ month: '2026-10', organic: 400, paid: 0, keywords: 300 }, { month: '2026-11', organic: 800, paid: 90, keywords: 410 }]);
  assert.deepEqual(r.data.sites[0].pages.map((p: any) => p.url), ['https://echelon.example/', 'https://echelon.example/jobs']);
  assert.deepEqual(calls.at(-1)!.task.location_code, 2840);
  const n = calls.length;
  r = await seo('POST', `/api/clients/${echelon}/traffic/compare`);
  assert.ok(r.data.sites.every((s: any) => s.reused)); assert.equal(calls.length, n, 'no new charge');
  const o = (await an('GET', `/api/clients/${echelon}/traffic`)).data;
  assert.equal(o.edit, false); assert.equal(o.client, 'echelon.example'); assert.deepEqual(o.rivals, ['rival-one.example']);
  assert.deepEqual(o.sites.map((s: any) => [s.domain, s.role]).sort(), [['echelon.example', 'client'], ['rival-one.example', 'competitor']]);
  assert.equal(o.spentThisMonth, 0.0616);
});

test('any domain; checked; analysts can see but not spend; 30 new look-ups a day', async () => {
  assert.equal((await an('POST', `/api/clients/${echelon}/traffic/lookup`, { domain: 'other.example' })).status, 403);
  assert.equal((await seo('POST', `/api/clients/${echelon}/traffic/lookup`, { domain: 'not a domain' })).status, 400);
  const r = await seo('POST', `/api/clients/${echelon}/traffic/lookup`, { domain: 'https://WWW.Other.example/path' });
  assert.equal(r.status, 200); assert.equal(r.data.domain, 'other.example'); assert.equal(r.data.organic.traffic, 100);
  assert.equal((await an('GET', `/api/clients/${echelon}/traffic`)).data.sites.find((s: any) => s.domain === 'other.example').role, 'other');
  psql(cfg, `INSERT INTO market_data_pulls (agency_id, client_id, kind, pulled_by, result)
    SELECT agency_id, id, 'domain_overview', 't', jsonb_build_object('domain', 'filler' || g || '.example') FROM clients, generate_series(1, 27) g WHERE id = '${echelon}';`);
  const x = await seo('POST', `/api/clients/${echelon}/traffic/lookup`, { domain: 'one-more.example' });
  assert.equal(x.status, 429); assert.match(x.data.error, /30 traffic look-ups/);
  assert.equal((await seo('POST', `/api/clients/${echelon}/traffic/lookup`, { domain: 'other.example' })).data.reused, true, 'reuse still works');
  assert.throws(() => psql(cfg, `UPDATE market_data_pulls SET cost_usd = 0;`), /append-only/);
});
