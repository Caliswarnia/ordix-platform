// Portfolios (039): groups of sites per client, refreshed into snapshots (simulated DataForSEO bulk calls) with totals,
// once a day by hand and weekly on their own; the snapshot before for changes; limits, archive, and who may do what.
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
import { createPortfolios, totalsOf } from '../src/portfolios.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('portfolios');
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
let owner: ReturnType<typeof client>, analyst: ReturnType<typeof client>, buyer: ReturnType<typeof client>, other: ReturnType<typeof client>, echelon = '', pid = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets, marketFetch: fake });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example'); other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon', domain: 'echelon.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Ana Lyst', email: 'ana@ordix.example', template: 'analyst' });
  await owner('POST', '/api/team', { fullName: 'Max Buyer', email: 'max@ordix.example', template: 'media_buyer' });
  analyst = await onboard('ana@ordix.example'); buyer = await onboard('max@ordix.example');
});
after(() => { server.close(); drop(); });

test('totals add up per site; authority is averaged', () => {
  const row = (target: string, rank: number | null, traffic: number) => ({ target, type: 'domain' as const, rank, backlinks: 10, refDomains: 5, refMainDomains: 4, spam: 1, traffic, keywords: 2, paidTraffic: 1, paidKeywords: 0 });
  assert.deepEqual(totalsOf([row('a.example', 100, 50), row('b.example', 201, 25), row('c.example', null, 0)]),
    { sites: 3, traffic: 75, keywords: 6, paidTraffic: 3, backlinks: 30, refDomains: 15, avgRank: 151 });
});

test('creating: who may, names, limits', async () => {
  const url = `/api/clients/${echelon}/portfolios`;
  assert.equal((await buyer('GET', url)).status, 403);
  assert.equal((await analyst('GET', url)).data.edit, false);
  assert.equal((await analyst('POST', url, { name: 'X', text: 'a.example' })).status, 403);
  assert.equal((await owner('POST', url, { name: '', text: 'a.example' })).status, 400);
  assert.equal((await owner('POST', url, { name: 'X', text: 'junk' })).status, 400);
  assert.match((await owner('POST', url, { name: 'X', text: Array.from({ length: 201 }, (_, i) => `s${i}.example`).join('\n') })).data.error, /Up to 200/);
  const r = await owner('POST', url, { name: 'Phoenix competitors', text: 'echelon.example\nrival-one.example\nWWW.rival-two.example\nbad_one', weekly: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.sites, 3); assert.deepEqual(r.data.invalid, ['bad_one']);
  pid = r.data.id;
  for (let i = 1; i < 10; i++) assert.equal((await owner('POST', url, { name: `P${i}`, text: 'a.example' })).status, 200);
  assert.match((await owner('POST', url, { name: 'Eleventh', text: 'a.example' })).data.error, /10 portfolios/);
  const list = (await analyst('GET', url)).data;
  assert.equal(list.portfolios.length, 10); assert.equal(list.portfolios[0].last, null); assert.equal(list.domain, 'echelon.example');
  assert.equal((await other('GET', `/api/portfolios/${pid}`)).status, 404, 'another agency can’t see it');
  assert.equal((await buyer('GET', `/api/portfolios/${pid}`)).status, 404);
  assert.ok(query<number>(cfg, `SELECT to_json(count(*)) FROM audit_log WHERE entity = 'portfolios';`) >= 10);
});

test('refreshing: a snapshot with totals, recorded as a pull, once a day by hand; weekly after', async () => {
  assert.equal((await owner('POST', `/api/portfolios/${pid}/refresh`)).status, 409, 'needs DataForSEO');
  assert.equal((await owner('POST', '/api/agency/dataforseo', { login: LOGIN, password: PASS })).status, 200);
  assert.equal((await analyst('POST', `/api/portfolios/${pid}/refresh`)).status, 403);
  const r = await owner('POST', `/api/portfolios/${pid}/refresh`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.totals.sites, 3); assert.equal(r.data.cost, 0.1);
  assert.equal(r.data.totals.traffic, ['echelon.example', 'rival-one.example', 'rival-two.example'].reduce((a, x) => a + Math.round(h(x) * 2.4), 0));
  assert.equal((await owner('POST', `/api/portfolios/${pid}/refresh`)).status, 429);
  assert.equal(query<number>(cfg, `SELECT to_json(count(*)) FROM market_data_pulls WHERE kind = 'portfolio' AND error IS NULL;`), 1);
  let g = (await analyst('GET', `/api/portfolios/${pid}`)).data;
  assert.equal(g.rows.length, 3); assert.equal(g.rows[0].prev, null); assert.equal(g.today, true); assert.equal(g.snapshots.length, 1);

  // An older snapshot doesn't make it due: the latest one counts.
  psql(cfg, `INSERT INTO portfolio_snapshots (portfolio_id, agency_id, client_id, at, rows, totals, taken_by)
    SELECT portfolio_id, agency_id, client_id, now() - interval '8 days', jsonb_build_array(jsonb_build_object('target', 'echelon.example', 'type', 'domain', 'rank', 1, 'traffic', 1, 'refDomains', 1)),
      '{"sites":1,"traffic":1}', 't' FROM portfolio_snapshots WHERE portfolio_id = '${pid}';`);
  const p = createPortfolios({ db: cfg, secrets, fetchFn: fake });
  assert.equal(await p.runWeekly(), 0, 'the latest snapshot is today');
  // Editing the sites keeps the history.
  const q2 = await owner('POST', `/api/portfolios/${pid}`, { text: 'echelon.example\nrival-one.example', weekly: true });
  assert.equal(q2.status, 200); assert.equal(q2.data.sites, 2);
  g = (await analyst('GET', `/api/portfolios/${pid}`)).data;
  assert.equal(g.snapshots.length, 2);
  assert.equal(g.targets.length, 2);
  assert.throws(() => psql(cfg, `UPDATE portfolio_snapshots SET taken_by = 'x';`));
  assert.throws(() => psql(cfg, `DELETE FROM portfolio_snapshots;`));
});

test('the weekly run refreshes portfolios whose last snapshot is a week old', async () => {
  const url = `/api/clients/${echelon}/portfolios`;
  const ids = (await owner('GET', url)).data.portfolios.map((x: { id: string }) => x.id).filter((x: string) => x !== pid);
  assert.equal((await owner('POST', `/api/portfolios/${ids[0]}`, { archive: true })).data.archived, true);
  const weekOld = (await owner('POST', url, { name: 'Week old', text: 'echelon.example\nrival-one.example' })).data.id;
  psql(cfg, `INSERT INTO portfolio_snapshots (portfolio_id, agency_id, client_id, at, rows, totals, taken_by)
    SELECT id, agency_id, client_id, now() - interval '8 days', '[{"target":"echelon.example","type":"domain","rank":1,"traffic":1,"refDomains":1}]', '{"sites":1,"traffic":1}', 'owner@ordix.example'
    FROM portfolios WHERE id = '${weekOld}';`);
  const p = createPortfolios({ db: cfg, secrets, fetchFn: fake });
  assert.equal(await p.runWeekly(), 1, 'only the week-old one (never-refreshed portfolios cost nothing)');
  const g = (await analyst('GET', `/api/portfolios/${weekOld}`)).data;
  assert.equal(g.snapshots.length, 2); assert.equal(g.snapshots[1].by, 'system:portfolios');
  const e = g.rows.find((r: { target: string }) => r.target === 'echelon.example');
  assert.deepEqual(e.prev, { rank: 1, traffic: 1, refDomains: 1 }, 'each site against the snapshot before');
  assert.equal(g.today, false, 'the weekly refresh doesn’t use up the daily one');
  assert.equal((await owner('POST', `/api/portfolios/${ids[0]}/refresh`)).status, 409, 'archived');
  assert.equal((await owner('GET', url)).data.portfolios.some((x: { id: string }) => x.id === ids[0]), false);
});
