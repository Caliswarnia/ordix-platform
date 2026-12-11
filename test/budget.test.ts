// DataForSEO budgets (042) against a simulated DataForSEO: only the owner sets them; with a budget, pulls that were
// once a day run again until this month's spend reaches it, with a cooldown between refreshes of the same data; a
// client's own budget wins over the agency's; turned off, the daily limits are back.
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

const { cfg, drop } = freshDb('budget');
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

const discover = () => seo('POST', `/api/clients/${echelon}/market/discover`, {});
const budget = (b: object) => owner('POST', '/api/agency/budgets', b);

test('only the owner sets budgets, for their own agency’s clients', async () => {
  assert.equal((await owner('POST', '/api/agency/dataforseo', { login: LOGIN, password: PASS })).status, 200);
  assert.equal((await seo('GET', '/api/agency/budgets')).status, 403);
  assert.equal((await seo('POST', '/api/agency/budgets', { clientId: echelon, monthlyUsd: 10 })).status, 403);
  assert.equal((await other('POST', '/api/agency/budgets', { clientId: echelon, monthlyUsd: 10 })).status, 404, 'not another agency’s client');
  assert.equal((await budget({ clientId: echelon, monthlyUsd: 0 })).status, 400);
  assert.equal((await budget({ clientId: echelon, monthlyUsd: 5, cooldownMinutes: 5000 })).status, 400);
  assert.equal((await seo('GET', `/api/clients/${echelon}/market`)).data.budget, null);
});

test('without a budget the daily limit holds; with one, pulls run until it’s used up', async () => {
  assert.equal((await discover()).status, 200);
  assert.match((await discover()).data.error, /Already pulled today/);
  let r = await budget({ clientId: echelon, monthlyUsd: 0.02, cooldownMinutes: 0 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.clients[0].budget.monthlyUsd, 0.02);
  assert.equal((await discover()).status, 200, 'pulled again the same day');
  const ov = (await seo('GET', `/api/clients/${echelon}/market`)).data;
  assert.deepEqual({ ...ov.budget, spent: Number(ov.budget.spent) }, { monthlyUsd: 0.02, cooldownMinutes: 0, mode: 'manual', scope: 'client', spent: 0.0272 });
  r = await discover();
  assert.equal(r.status, 429); assert.match(r.data.error, /budget for this client \(\$0\.02\) is used up/);
});

test('the cooldown spaces refreshes of the same data', async () => {
  await budget({ clientId: echelon, monthlyUsd: 25, cooldownMinutes: 30 });
  const r = await discover();
  assert.equal(r.status, 429); assert.match(r.data.error, /Try again in (29|30) min/);
  psql(cfg, `ALTER TABLE market_data_pulls DISABLE TRIGGER USER; UPDATE market_data_pulls SET pulled_at = pulled_at - interval '31 minutes'; ALTER TABLE market_data_pulls ENABLE TRIGGER USER;`);
  assert.equal((await discover()).status, 200);
});

test('a client’s own budget wins; turned off, the agency’s applies, then the daily limits', async () => {
  await budget({ monthlyUsd: 100, cooldownMinutes: 0 });
  assert.equal((await seo('GET', `/api/clients/${echelon}/market`)).data.budget.scope, 'client');
  await budget({ clientId: echelon, monthlyUsd: 25, cooldownMinutes: 30, active: false });
  assert.equal((await seo('GET', `/api/clients/${echelon}/market`)).data.budget.scope, 'agency');
  assert.equal((await discover()).status, 200, 'agency budget, no cooldown');
  const l = (await owner('GET', '/api/agency/budgets')).data;
  assert.equal(l.agency.monthlyUsd, 100); assert.equal(l.clients[0].budget.active, false);
  await budget({ monthlyUsd: 100, active: false });
  assert.match((await discover()).data.error, /Already pulled today/);
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'market_budgets' AND actor = 'owner@ordix.example';`) >= 4);
  assert.throws(() => psql(cfg, `DELETE FROM market_budgets;`));
});

test('auto mode: refreshes due data every so many minutes while the budget has room; manual never pulls by itself', async () => {
  const { createAutoPull, AUTO_ACTOR } = await import('../src/autopull.ts');
  const ran: string[] = [];
  const job = (kind: string) => ({ kind, run: async (m: any, c: string) => {
    ran.push(`${kind}:${m.email}:${m.workspace.isOwner}`);
    query(cfg, `INSERT INTO market_data_pulls (agency_id, client_id, kind, pulled_by, cost_usd, result) SELECT agency_id, id, '${kind}', '${m.email}', 0.01, '{}' FROM clients WHERE id = '${c}'; SELECT 'null'::json;`);
  } });
  const auto = createAutoPull({ db: cfg, jobs: [job('ranked_keywords'), job('ad_keywords')] });
  await budget({ clientId: echelon, monthlyUsd: 50, cooldownMinutes: 30, mode: 'manual' });
  assert.equal(await auto.tick(), 0, 'manual');
  let r = await budget({ clientId: echelon, monthlyUsd: 50, cooldownMinutes: 10, mode: 'auto' });
  assert.equal(r.status, 400); assert.match(r.data.error, /15/);
  assert.equal((await budget({ clientId: echelon, monthlyUsd: 50, cooldownMinutes: 30, mode: 'sometimes' })).status, 400);
  r = await budget({ clientId: echelon, monthlyUsd: 50, cooldownMinutes: 30, mode: 'auto' });
  assert.equal(r.status, 200); assert.equal(r.data.clients[0].budget.mode, 'auto');
  assert.equal((await seo('GET', `/api/clients/${echelon}/market`)).data.budget.mode, 'auto');
  assert.equal(await auto.tick(), 2, JSON.stringify(query(cfg, `SELECT json_build_object('may', agency_may_act(agency_id), 'domain', domain, 'archived', archived_at, 'owner', (SELECT count(*) FROM memberships m WHERE m.agency_id = c.agency_id AND m.is_owner AND m.active), 'spent', (SELECT sum(cost_usd) FROM market_data_pulls p WHERE p.client_id = c.id)) FROM clients c WHERE id = '${echelon}';`)));
  assert.deepEqual(ran, [`ranked_keywords:${AUTO_ACTOR}:true`, `ad_keywords:${AUTO_ACTOR}:true`]);
  assert.equal(await auto.tick(), 0, 'not due for 30 minutes');
  psql(cfg, `ALTER TABLE market_data_pulls DISABLE TRIGGER USER; UPDATE market_data_pulls SET pulled_at = pulled_at - interval '31 minutes' WHERE kind = 'ranked_keywords'; ALTER TABLE market_data_pulls ENABLE TRIGGER USER;`);
  assert.equal(await auto.tick(), 1, 'only the older one');
  await budget({ clientId: echelon, monthlyUsd: 0.01, cooldownMinutes: 30, mode: 'auto' });
  psql(cfg, `ALTER TABLE market_data_pulls DISABLE TRIGGER USER; UPDATE market_data_pulls SET pulled_at = pulled_at - interval '31 minutes'; ALTER TABLE market_data_pulls ENABLE TRIGGER USER;`);
  assert.equal(await auto.tick(), 0, 'budget used up');
  await budget({ clientId: echelon, monthlyUsd: 50, cooldownMinutes: 30, mode: 'manual' });
});
