// Batch Analysis (033): pasted lists parsed and capped; five DataForSEO bulk calls per 1,000 (simulated), merged per
// target; batches kept as history; CSV safe for spreadsheets; daily limit; who sees and runs.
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
import { parseTargets, csvCell } from '../src/batch.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('batch');
let server: Server, base = '';
const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const LOGIN = 'ops@ordixit.com', PASS = 'dfs-api-password-123';
const GOOD = `Basic ${Buffer.from(`${LOGIN}:${PASS}`).toString('base64')}`;
const calls: { path: string; task: any }[] = [];
let failSpam = false;
const ok = (cost: number, result: unknown) => ({ status_code: 20000, status_message: 'Ok.', cost, tasks: [{ id: 't1', status_code: 20000, status_message: 'Ok.', cost, result: [result] }] });
const h = (t: string) => [...t].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 997, 7);
const fake = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), auth = new Headers(init?.headers as HeadersInit).get('authorization');
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (auth !== GOOD) return json(401, { status_code: 40100, status_message: 'You are not authorized' });
  const p = u.pathname.replace(/^\/v3/, ''), task = init?.body ? JSON.parse(String(init.body))[0] : null;
  calls.push({ path: p, task });
  if (p === '/appendix/user_data') return json(200, ok(0, { login: LOGIN, money: { balance: 100 } }));
  const t: string[] = task?.targets ?? [];
  if (t.length > 1000) return json(200, { status_code: 20000, cost: 0, tasks: [{ status_code: 40501, status_message: 'Invalid Field: targets.', cost: 0 }] });
  const items = (f: (x: string) => object) => ok(0.02, { items_count: t.length, items: t.filter(x => !x.startsWith('missing')).map(x => ({ target: x, ...f(x) })) });
  if (p === '/backlinks/bulk_ranks/live') return json(200, items(x => ({ rank: h(x) })));
  if (p === '/backlinks/bulk_backlinks/live') return json(200, items(x => ({ backlinks: h(x) * 10 })));
  if (p === '/backlinks/bulk_referring_domains/live') return json(200, items(x => ({ referring_domains: h(x) + 1, referring_main_domains: h(x), referring_domains_nofollow: 0 })));
  if (p === '/backlinks/bulk_spam_score/live') return failSpam ? json(200, { status_code: 20000, cost: 0, tasks: [{ status_code: 50000, status_message: 'Internal Error.', cost: 0 }] })
    : json(200, items(x => ({ type: 'backlinks_bulk_spam_score', spam_score: x === 'spammy.example' ? 88 : 3 })));
  if (p === '/dataforseo_labs/google/bulk_traffic_estimation/live') return json(200, items(x => ({ se_type: 'google', metrics: { organic: { etv: h(x) * 2.4, count: h(x) }, paid: x === 'echelon.example' ? { etv: 12.6, count: 3 } : null } })));
  return json(404, { status_code: 40400, status_message: 'Not Found' });
}) as typeof fetch;

function client() {
  let cookie = '';
  return async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-requested-with': 'ordix', cookie }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    return { status: r.status, headers: r.headers, data: (r.headers.get('content-type') ?? '').includes('json') ? await r.json() as any : await r.text() };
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
});
after(() => { server.close(); drop(); });

test('parsing: domains without www, pages kept as URLs, duplicates and junk dropped; CSV cells', () => {
  const r = parseTargets('WWW.Echelon.example/\nhttps://www.echelon.example\nhttps://News.example/a?b=1, blog.example;bad_domain\nftp://x.example\nhttp://user:pw@x.example/\njavascript:alert(1)');
  assert.deepEqual(r.targets, [{ target: 'echelon.example', type: 'domain' }, { target: 'https://news.example/a?b=1', type: 'page' }, { target: 'blog.example', type: 'domain' }]);
  assert.deepEqual(r.invalid, ['bad_domain', 'ftp://x.example', 'http://user:pw@x.example/', 'javascript:alert(1)']);
  assert.equal(csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`); assert.equal(csvCell(null), '""'); assert.equal(csvCell(42), '"42"');
});

test('run: needs DataForSEO; 1,000 per request, merged per target; kept; CSV; failures recorded', async () => {
  assert.equal((await owner('POST', `/api/clients/${echelon}/batch`, { text: 'a.example' })).status, 409);
  assert.equal((await owner('POST', '/api/agency/dataforseo', { login: LOGIN, password: PASS })).status, 200);
  assert.equal((await owner('POST', `/api/clients/${echelon}/batch`, { text: 'not a list' })).status, 400);
  const many = Array.from({ length: 2001 }, (_, i) => `site${i}.example`).join('\n');
  assert.match((await owner('POST', `/api/clients/${echelon}/batch`, { text: many })).data.error, /Up to 2,000/);
  const list = Array.from({ length: 1500 }, (_, i) => `site${i}.example`).concat(['echelon.example', 'spammy.example', 'missing.example', 'https://news.example/story', 'oops']).join('\n');
  calls.length = 0;
  const r = await owner('POST', `/api/clients/${echelon}/batch`, { name: '=cmd()', text: list });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.targets, 1504); assert.equal(r.data.invalidCount, 1); assert.equal(r.data.cost, 0.2);
  assert.equal(calls.length, 10); assert.ok(calls.every(c => c.task.targets.length <= 1000));
  assert.deepEqual(calls.find(c => c.path.includes('traffic'))!.task.location_code, 2840);
  const b = (await analyst('GET', `/api/batches/${r.data.id}`)).data;
  const row = (t: string) => b.rows.find((x: any) => x.target === t);
  assert.deepEqual(row('echelon.example'), { target: 'echelon.example', type: 'domain', rank: h('echelon.example'), backlinks: h('echelon.example') * 10, refDomains: h('echelon.example') + 1,
    refMainDomains: h('echelon.example'), spam: 3, traffic: Math.round(h('echelon.example') * 2.4), keywords: h('echelon.example'), paidTraffic: 13, paidKeywords: 3 });
  assert.equal(row('spammy.example').spam, 88); assert.equal(row('https://news.example/story').type, 'page');
  assert.equal(row('missing.example').rank, null, 'no data stays empty'); assert.equal(row('site1499.example').rank, h('site1499.example'), 'second request merged');
  const c = await analyst('GET', `/api/batches/${r.data.id}/csv`);
  assert.equal(c.status, 200); assert.match(c.headers.get('content-type')!, /^text\/csv/); assert.match(c.headers.get('content-disposition')!, /filename="cmd\.csv"/);
  assert.equal(c.data.split('\r\n').length, 1504 + 2); assert.match(c.data, /^"Target","Type","Authority/);   // fetch's text() drops the BOM
  assert.equal(b.name, "=cmd()"); assert.match(c.data, /"spammy\.example","domain","\d+"/);
  const o = (await analyst('GET', `/api/clients/${echelon}/batch`)).data;
  assert.equal(o.edit, false); assert.equal(o.batches.length, 1); assert.equal(o.today, 1); assert.equal(o.batches[0].rows, undefined, 'rows only on open');
  assert.throws(() => psql(cfg, `DELETE FROM batch_runs;`)); assert.throws(() => psql(cfg, `UPDATE batch_runs SET name = 'x';`));
  failSpam = true;
  const f = await owner('POST', `/api/clients/${echelon}/batch`, { text: 'a.example\nb.example' });
  assert.equal(f.status, 502); failSpam = false;
  assert.equal(query<string>(cfg, `SELECT to_json(cost_usd::text) FROM market_data_pulls WHERE kind = 'batch' AND error IS NOT NULL;`), '0.0800', 'what was charged is recorded');
  assert.equal(query<number>(cfg, `SELECT to_json(count(*)) FROM batch_runs;`), 1);
});

test('limits and access: 5 a day; analysts view only; media buyers none', async () => {
  for (let i = 0; i < 4; i++) assert.equal((await owner('POST', `/api/clients/${echelon}/batch`, { text: `x${i}.example` })).status, 200);
  assert.equal((await owner('POST', `/api/clients/${echelon}/batch`, { text: 'y.example' })).status, 429);
  assert.equal((await analyst('POST', `/api/clients/${echelon}/batch`, { text: 'y.example' })).status, 403);
  const id = (await owner('GET', `/api/clients/${echelon}/batch`)).data.batches[0].id;
  assert.equal((await buyer('GET', `/api/clients/${echelon}/batch`)).status, 403);
  assert.equal((await buyer('GET', `/api/batches/${id}`)).status, 404, 'not visible');
  assert.equal((await buyer('GET', `/api/batches/${id}/csv`)).status, 404);
  assert.equal((await owner('GET', `/api/batches/00000000-0000-0000-0000-0000000000ff`)).status, 404);
});
