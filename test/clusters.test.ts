// Keyword clustering (034): by wording (free) and by shared Google results (simulated DataForSEO); hubs biggest first
// so clusters don't chain; pasted or tracked keywords; limits; runs kept; who sees and runs.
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
import { stem, mainWords, parseKeywords, clusterByWords, clusterBySerp, pageKey, type Kw } from '../src/clusters.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('clusters');
let server: Server, base = '';
const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const LOGIN = 'ops@ordixit.com', PASS = 'dfs-api-password-123';
const GOOD = `Basic ${Buffer.from(`${LOGIN}:${PASS}`).toString('base64')}`;
const calls: { path: string; task: any }[] = [];
let failSerp = '';
const ok = (cost: number, result: unknown) => ({ status_code: 20000, status_message: 'Ok.', cost, tasks: [{ id: 't1', status_code: 20000, status_message: 'Ok.', cost, result: [result] }] });
// Two topics in Google: staffing agencies (pages s1-s5) and forklift jobs (f1-f5); "phoenix weather" shares nothing.
const SERP: Record<string, string[]> = {
  'temp agency phoenix': ['s1', 's2', 's3', 's4', 's5', 'x1'], 'staffing agencies in phoenix': ['s1', 's2', 's3', 'y1', 'y2'], 'temporary employment phoenix': ['s2', 's3', 's4', 'z9'],
  'forklift jobs': ['f1', 'f2', 'f3', 'f4'], 'forklift operator jobs near me': ['f1', 'f2', 'f3', 'q'], 'phoenix weather': ['w1', 'w2', 's1'] };
const VOL: Record<string, number> = { 'temp agency phoenix': 1900, 'staffing agencies in phoenix': 1300, 'temporary employment phoenix': 90, 'forklift jobs': 5400, 'forklift operator jobs near me': 720, 'phoenix weather': 90000 };
const fake = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), auth = new Headers(init?.headers as HeadersInit).get('authorization');
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (auth !== GOOD) return json(401, { status_code: 40100, status_message: 'You are not authorized' });
  const p = u.pathname.replace(/^\/v3/, ''), task = init?.body ? JSON.parse(String(init.body))[0] : null;
  calls.push({ path: p, task });
  if (p === '/appendix/user_data') return json(200, ok(0, { login: LOGIN, money: { balance: 100 } }));
  if (p === '/dataforseo_labs/google/keyword_overview/live') return json(200, ok(0.01, { items: task.keywords.map((k: string) => ({ keyword: k,
    keyword_info: { search_volume: VOL[k] ?? 10 }, keyword_properties: { keyword_difficulty: 30 }, search_intent_info: { main_intent: k.includes('jobs') ? 'transactional' : 'commercial' } })) }));
  if (p === '/serp/google/organic/live/advanced') {
    if (task.keyword === failSerp) return json(200, { status_code: 20000, cost: 0, tasks: [{ status_code: 50000, status_message: 'Internal Error.', cost: 0 }] });
    return json(200, ok(0.002, { items: [{ type: 'ai_overview' }, ...(SERP[task.keyword] ?? []).map(s => ({ type: 'organic', url: `https://www.${s}.example/page/` }))] }));
  }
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
let owner: ReturnType<typeof client>, analyst: ReturnType<typeof client>, buyer: ReturnType<typeof client>, echelon = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets, marketFetch: fake });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon', domain: 'echelon.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Ana Lyst', email: 'ana@ordix.example', template: 'analyst' });
  await owner('POST', '/api/team', { fullName: 'Max Buyer', email: 'max@ordix.example', template: 'media_buyer' });
  analyst = await onboard('ana@ordix.example'); buyer = await onboard('max@ordix.example');
  psql(cfg, `INSERT INTO tracked_keywords (agency_id, client_id, keyword, location, volume, added_by) SELECT agency_id, id, k, l, v, 't' FROM clients,
    (VALUES ('forklift jobs', 'United States', 5400), ('forklift jobs', 'Phoenix,Arizona,United States', 300), ('forklift job', 'United States', 50)) x(k, l, v) WHERE id = '${echelon}';`);
});
after(() => { server.close(); drop(); });

const kw = (keyword: string, volume: number | null = null): Kw => ({ keyword, volume, difficulty: null, intent: null });

test('helpers: stems, main words, parsing, page keys', () => {
  assert.deepEqual(['agencies', 'boxes', 'jobs', 'staffing', 'business', 'class'].map(stem), ['agency', 'box', 'job', 'staff', 'business', 'class']);
  assert.deepEqual(mainWords('Best staffing agencies near me in Phoenix'), ['agency', 'phoenix', 'staff']);
  assert.deepEqual(mainWords('how to'), ['how', 'to'], 'all filler: keep the words');
  assert.deepEqual(parseKeywords('Forklift Jobs\nforklift jobs, temp agency;x\n\n'), ['forklift jobs', 'temp agency']);
  assert.equal(pageKey('https://www.A.example/x/?q=1'), 'a.example/x'); assert.equal(pageKey('nope'), '');
});

test('by wording: plurals and filler words ignored; the biggest keyword leads; no chaining', () => {
  const c = clusterByWords([kw('staffing agency phoenix', 500), kw('staffing agencies in phoenix', 900), kw('best staffing agencies phoenix az', 50), kw('forklift jobs', 5400),
    kw('forklift job', 30), kw('forklift operator jobs', 700), kw('phoenix weather', 9000), kw('agency', 10)]);
  const names = c.map(x => [x.name, x.keywords.map(k => k.keyword)]);
  assert.deepEqual(names, [
    ['phoenix weather', ['phoenix weather']],
    ['forklift jobs', ['forklift jobs', 'forklift operator jobs', 'forklift job']],
    ['staffing agencies in phoenix', ['staffing agencies in phoenix', 'staffing agency phoenix', 'best staffing agencies phoenix az']],
    ['agency', ['agency']]]);
  assert.equal(c[1].volume, 6130);
});

test('by Google results: 3 shared pages joins the hub; hubs biggest first', () => {
  const serps = new Map(Object.entries(SERP).map(([k, v]) => [k, v.map(s => `${s}.example/page`)]));
  const c = clusterBySerp(Object.keys(SERP).map(k => kw(k, VOL[k])), serps);
  assert.deepEqual(c.map(x => x.keywords.map(k => k.keyword)), [['phoenix weather'], ['forklift jobs', 'forklift operator jobs near me'],
    ['temp agency phoenix', 'staffing agencies in phoenix', 'temporary employment phoenix']]);
  assert.deepEqual(c[2].pages, ['s2.example/page', 's3.example/page', 's1.example/page']);
});

test('runs: wording is free; Google results need DataForSEO, cost recorded; tracked keywords; kept; limits; access', async () => {
  const w = await owner('POST', `/api/clients/${echelon}/clusters`, { method: 'words', source: 'tracked' });
  assert.equal(w.status, 200, JSON.stringify(w.data)); assert.deepEqual([w.data.keywords, w.data.clusters, w.data.cost], [2, 1, 0]);
  const g1 = (await analyst('GET', `/api/clusters/${w.data.id}`)).data;
  assert.equal(g1.clusters[0].name, 'forklift jobs'); assert.equal(g1.clusters[0].keywords[0].volume, 5400, 'volume from tracking');
  assert.equal((await owner('POST', `/api/clients/${echelon}/clusters`, { method: 'serp', text: Object.keys(SERP).join('\n') })).status, 409);
  assert.equal((await owner('POST', '/api/agency/dataforseo', { login: LOGIN, password: PASS })).status, 200);
  assert.match((await owner('POST', `/api/clients/${echelon}/clusters`, { method: 'serp', text: Array.from({ length: 201 }, (_, i) => `kw ${i}`).join('\n') })).data.error, /Up to 200/);
  calls.length = 0;
  const s = await owner('POST', `/api/clients/${echelon}/clusters`, { name: 'Phoenix', method: 'serp', text: Object.keys(SERP).join('\n') });
  assert.equal(s.status, 200, JSON.stringify(s.data)); assert.deepEqual([s.data.keywords, s.data.clusters, s.data.cost], [6, 3, 0.022]);
  assert.equal(calls.filter(c => c.path.includes('serp/')).length, 6); assert.equal(calls.find(c => c.path.includes('serp/'))!.task.depth, 10);
  const g2 = (await analyst('GET', `/api/clusters/${s.data.id}`)).data;
  const staff = g2.clusters.find((c: any) => c.name === 'temp agency phoenix');
  assert.equal(staff.keywords.length, 3); assert.equal(staff.intent, 'commercial'); assert.equal(staff.keywords[0].difficulty, 30);
  assert.deepEqual(staff.pages, ['s2.example/page', 's3.example/page', 's1.example/page']);
  failSerp = 'forklift jobs';
  assert.equal((await owner('POST', `/api/clients/${echelon}/clusters`, { method: 'serp', text: 'forklift jobs\nforklift job' })).status, 502); failSerp = '';
  assert.ok(Number(query<string>(cfg, `SELECT to_json(cost_usd) FROM market_data_pulls WHERE kind = 'clusters' AND error IS NOT NULL;`)) > 0, 'what was charged is recorded');
  assert.equal((await owner('POST', `/api/clients/${echelon}/clusters`, { method: 'serp', text: 'a b\nc d' })).status, 200);
  assert.equal((await owner('POST', `/api/clients/${echelon}/clusters`, { method: 'serp', text: 'a b\nc d' })).status, 200);
  assert.equal((await owner('POST', `/api/clients/${echelon}/clusters`, { method: 'serp', text: 'a b\nc d' })).status, 429, '3 a day');
  assert.equal((await owner('POST', `/api/clients/${echelon}/clusters`, { method: 'words', text: 'only one' })).status, 400);
  const o = (await analyst('GET', `/api/clients/${echelon}/clusters`)).data;
  assert.equal(o.edit, false); assert.equal(o.runs.length, 4); assert.equal(o.tracked, 2); assert.equal(o.runs[0].clusters, 2, 'two unrelated keywords');
  assert.equal((await analyst('POST', `/api/clients/${echelon}/clusters`, { method: 'words', text: 'a b\nc d' })).status, 403);
  assert.equal((await buyer('GET', `/api/clients/${echelon}/clusters`)).status, 403);
  assert.equal((await buyer('GET', `/api/clusters/${s.data.id}`)).status, 404);
  assert.throws(() => psql(cfg, `DELETE FROM keyword_clusters;`));
});
