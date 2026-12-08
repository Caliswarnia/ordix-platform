// Backlink analytics (025) against a simulated DataForSEO Backlinks API: summary, follow share, 12-month history,
// strongest links one per site, anchors, linking sites, lost links in 90 days; the client by default or any domain;
// reuse for 20 hours; 20 a day; who may do what; untrusted values cleaned.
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
import { toProfile } from '../src/linkprofile.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('linkprofile');
let server: Server, base = '';
const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const LOGIN = 'ops@ordixit.com', PASS = 'dfs-api-password-123';
const GOOD = `Basic ${Buffer.from(`${LOGIN}:${PASS}`).toString('base64')}`;
const calls: { path: string; task: any }[] = [];
const ok = (cost: number, result: unknown) => ({ status_code: 20000, status_message: 'Ok.', cost, tasks: [{ id: 't1', status_code: 20000, status_message: 'Ok.', cost, result: [result] }] });
const fake = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), auth = new Headers(init?.headers as HeadersInit).get('authorization');
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (auth !== GOOD) return json(401, { status_code: 40100, status_message: 'You are not authorized' });
  const p = u.pathname.replace(/^\/v3/, ''), task = init?.body ? JSON.parse(String(init.body))[0] : null;
  calls.push({ path: p, task });
  if (p === '/appendix/user_data') return json(200, ok(0, { login: LOGIN, money: { balance: 100 } }));
  if (p === '/backlinks/summary/live') return json(200, ok(0.02, { target: task.target, rank: 212, backlinks: 400, referring_main_domains: 57, referring_links_attributes: { nofollow: 100 }, backlinks_spam_score: 4, broken_backlinks: 3 }));
  if (p === '/backlinks/history/live') return json(200, ok(0.02, { items: [{ date: '2026-11-01 00:00:00 +00:00', backlinks: 400, referring_main_domains: 57, new_referring_main_domains: 5, lost_referring_main_domains: 2 },
    { date: '2026-10-01 00:00:00 +00:00', backlinks: 380, referring_main_domains: 54 }, { date: 'garbage' }] }));
  if (p === '/backlinks/backlinks/live' && task.mode === 'one_per_domain') return json(200, ok(0.021, { items: [
    { domain_from: 'www.chamber.example', url_from: 'https://www.chamber.example/members', url_to: `https://${task.target}/`, anchor: 'Echelon\u0007 Staffing', dofollow: true, domain_from_rank: 480, first_seen: '2024-03-02 10:00:00 +00:00' },
    { domain_from: 'blog.example', url_from: 'javascript:alert(1)', url_to: `https://${task.target}/jobs`, anchor: '', dofollow: false, domain_from_rank: 90 }] }));
  if (p === '/backlinks/backlinks/live' && task.mode === 'as_is') return json(200, ok(0.02, { items: [
    { domain_from: 'oldnews.example', url_from: 'https://oldnews.example/a', url_to: `https://${task.target}/`, anchor: 'staffing', domain_from_rank: 300, is_lost: true, lost_date: '2026-11-20 00:00:00 +00:00' }] }));
  if (p === '/backlinks/anchors/live') return json(200, ok(0.02, { items: [{ anchor: 'echelon staffing', backlinks: 120, referring_main_domains: 30 }] }));
  if (p === '/backlinks/referring_domains/live') return json(200, ok(0.02, { items: [{ domain: 'chamber.example', rank: 480, backlinks: 3, first_seen: '2024-03-02 10:00:00 +00:00' }] }));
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

test('toProfile: copes with missing data', () => {
  const p = toProfile('x.example', { summary: null, history: null, links: null, anchors: null, domains: null, lost: null });
  assert.deepEqual(p.summary, { authority: 0, backlinks: 0, referringDomains: 0, followShare: null, spamScore: 0, broken: 0 });
  assert.deepEqual([p.history, p.links, p.anchors, p.domains, p.lost], [[], [], [], [], []]);
});

test('the client’s profile by default: summary, history, strongest links, anchors, sites, lost links; costs recorded', async () => {
  assert.match((await seo('POST', `/api/clients/${echelon}/link-profile`, {})).data.error, /DataForSEO API login first/);
  assert.equal((await owner('POST', '/api/agency/dataforseo', { login: LOGIN, password: PASS })).status, 200);
  const r = await seo('POST', `/api/clients/${echelon}/link-profile`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.domain, 'echelon.example'); assert.equal(r.data.reused, false);
  assert.deepEqual(r.data.summary, { authority: 212, backlinks: 400, referringDomains: 57, followShare: 75, spamScore: 4, broken: 3 });
  assert.deepEqual(r.data.history, [{ month: '2026-10', backlinks: 380, referringDomains: 54, newDomains: 0, lostDomains: 0 }, { month: '2026-11', backlinks: 400, referringDomains: 57, newDomains: 5, lostDomains: 2 }]);
  assert.deepEqual(r.data.links[0], { from: 'chamber.example', fromUrl: 'https://www.chamber.example/members', to: 'https://echelon.example/', anchor: 'Echelon  Staffing', authority: 480, follow: true, firstSeen: '2024-03-02' });
  assert.equal(r.data.links[1].fromUrl, null, 'only web addresses');
  assert.deepEqual(r.data.lost, [{ from: 'oldnews.example', fromUrl: 'https://oldnews.example/a', to: 'https://echelon.example/', anchor: 'staffing', authority: 300, lostOn: '2026-11-20' }]);
  assert.equal(r.data.anchors[0].referringDomains, 30); assert.equal(r.data.domains[0].domain, 'chamber.example');
  const lost = calls.find(c => c.path === '/backlinks/backlinks/live' && c.task.mode === 'as_is')!;
  assert.deepEqual(lost.task.filters[0], ['is_lost', '=', true]);
  assert.ok(calls.filter(c => c.path.startsWith('/backlinks/')).every(c => c.task.target === 'echelon.example'));
  const o = (await an('GET', `/api/clients/${echelon}/link-profile`)).data;
  assert.equal(o.edit, false); assert.equal(o.profiles[0].role, 'client'); assert.equal(o.spentThisMonth, 0.121);
});

test('any domain; reuse for 20 hours; analysts see but can’t spend; 20 a day', async () => {
  assert.equal((await an('POST', `/api/clients/${echelon}/link-profile`, { domain: 'rival.example' })).status, 403);
  assert.equal((await seo('POST', `/api/clients/${echelon}/link-profile`, { domain: 'nope' })).status, 400);
  const n = calls.length;
  assert.equal((await seo('POST', `/api/clients/${echelon}/link-profile`, { domain: 'https://www.Rival.example/x' })).data.domain, 'rival.example');
  assert.equal(calls.length, n + 6);
  assert.equal((await seo('POST', `/api/clients/${echelon}/link-profile`, { domain: 'rival.example' })).data.reused, true);
  assert.equal(calls.length, n + 6, 'no new charge');
  psql(cfg, `INSERT INTO market_data_pulls (agency_id, client_id, kind, pulled_by, result)
    SELECT agency_id, id, 'backlink_profile', 't', jsonb_build_object('domain', 'filler' || g || '.example') FROM clients, generate_series(1, 18) g WHERE id = '${echelon}';`);
  const x = await seo('POST', `/api/clients/${echelon}/link-profile`, { domain: 'third.example' });
  assert.equal(x.status, 429); assert.match(x.data.error, /20 backlink look-ups/);
  assert.equal(query<number>(cfg, `SELECT count(*) FROM market_data_pulls WHERE kind = 'backlink_profile' AND error IS NOT NULL;`), 0, 'refused before anything was spent, so nothing to record');
});
