// Local SEO (027): the business details, finding the Google Business Profile (simulated DataForSEO), the listings
// check against Google and the client's home page (simulated site), map-pack grid scans, the 20-keyword limit,
// once-a-day scans, history that can't be edited, who may do what, and the weekly job.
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
import { normPhone, normAddress, sameAddress, gridPoints, findInMaps, pageNap } from '../src/local.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('local');
let server: Server, base = '';
const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const LOGIN = 'ops@ordixit.com', PASS = 'dfs-api-password-123';
const GOOD = `Basic ${Buffer.from(`${LOGIN}:${PASS}`).toString('base64')}`;
const calls: { path: string; task: any }[] = [];
const ok = (cost: number, result: unknown) => ({ status_code: 20000, status_message: 'Ok.', cost, tasks: [{ id: 't1', status_code: 20000, status_message: 'Ok.', cost, result: [result] }] });
const GBP = { items: [{ type: 'google_business_info', title: 'Echelon Staffing', address: '100 North Central Avenue, Suite 200, Phoenix, AZ 85004', phone: '+1 602-555-0100',
  url: 'https://www.echelon.example/', domain: 'www.echelon.example', category: 'Employment agency', additional_categories: ['Temp agency'], rating: { value: 4.64, votes_count: 37 },
  is_claimed: true, cid: '1234567890123', place_id: 'ChIJabc', latitude: 33.4484, longitude: -112.074, work_time: { work_hours: { timetable: {} } }, description: 'Staffing' }] };
let mapsCalls = 0;
const fake = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), auth = new Headers(init?.headers as HeadersInit).get('authorization');
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (auth !== GOOD) return json(401, { status_code: 40100, status_message: 'You are not authorized' });
  const p = u.pathname.replace(/^\/v3/, ''), task = init?.body ? JSON.parse(String(init.body))[0] : null;
  calls.push({ path: p, task });
  if (p === '/appendix/user_data') return json(200, ok(0, { login: LOGIN, money: { balance: 100 } }));
  if (p === '/business_data/google/my_business_info/live') return json(200, ok(0.0054, GBP));
  if (p === '/serp/google/maps/live/advanced') {
    mapsCalls++;
    const [lat] = String(task.location_coordinate).split(',').map(Number);
    // North of the business: not in the top 20; at or south of it: 2nd (by Google id) or 12th (by website).
    const items = lat > 33.45 ? [{ type: 'maps_search', rank_group: 1, title: 'Rival Staffing', cid: '999', domain: 'rival.example' }]
      : lat > 33.44 ? [{ type: 'maps_search', rank_group: 1, title: 'Rival Staffing', cid: '999' }, { type: 'maps_search', rank_group: 2, title: 'Echelon Staffing', cid: '1234567890123' }]
      : [{ type: 'maps_search', rank_group: 1, title: 'Rival Staffing', cid: '999' }, { type: 'maps_search', rank_group: 12, title: 'Echelon', domain: 'echelon.example' }];
    return json(200, ok(0.002, { keyword: task.keyword, items }));
  }
  return json(404, { status_code: 40400, status_message: 'Not Found' });
}) as typeof fetch;
const home = `<html><head><title>Echelon</title><script type="application/ld+json">{"@type":"EmploymentAgency","telephone":"(602) 555-0100","address":{"streetAddress":"100 N Central Ave Ste 200","addressLocality":"Phoenix"}}</script></head>
  <body><p>Call <a href="tel:+16025550100">602.555.0100</a></p><p>100 N. Central Ave., Suite 200, Phoenix AZ</p></body></html>`;
const siteFetch = async (url: string) => {
  const u = new URL(url), b = u.pathname === '/' ? home : u.pathname === '/robots.txt' ? 'User-agent: *\nDisallow:' : undefined;
  return { ok: b !== undefined, status: b === undefined ? 404 : 200, headers: new Headers({ 'content-type': u.pathname.endsWith('.txt') ? 'text/plain' : 'text/html' }), text: async () => b ?? '' } as any;
};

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
  server = createAppServer({ db: cfg, secrets, marketFetch: fake, crawl: { fetchFn: siteFetch as any, delayMs: 0, checkHost: async () => true } });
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

test('helpers: phones, addresses, the grid, map positions, what a page shows', () => {
  assert.equal(normPhone('+1 (602) 555-0100'), '6025550100');
  assert.equal(normAddress('100 North Central Avenue, Suite 200, Phoenix, AZ'), '100 n central ave ste 200 phoenix az');
  assert.ok(sameAddress('100 N. Central Ave., Ste 200, Phoenix AZ 85004', '100 North Central Avenue, Suite 200, Phoenix, AZ 85004, USA'));
  assert.ok(!sameAddress('101 N Central Ave, Phoenix', '100 N Central Ave, Phoenix'));
  const g = gridPoints(33.4484, -112.074, 3, 1);
  assert.equal(g.length, 9); assert.deepEqual(g[4], { lat: 33.4484, lng: -112.074 });
  assert.ok(g[0].lat > g[4].lat && g[0].lng < g[4].lng, 'starts north-west'); assert.ok(Math.abs(g[1].lat - g[4].lat - 1 / 111) < 1e-5);
  assert.deepEqual(findInMaps([{ type: 'maps_search', rank_group: 3, cid: '5', title: 'Us' }, { type: 'maps_search', rank_group: 1, title: 'Them' }], '5', ''), { rank: 3, first: 'Them' });
  assert.deepEqual(findInMaps([{ type: 'maps_search', rank_group: 1, title: 'Them', domain: 'them.example' }], '5', 'us.example'), { rank: null, first: 'Them' });
  const n = pageNap(home);
  assert.deepEqual(n.phones, ['6025550100']); assert.ok(n.addresses.some(a => sameAddress(a, '100 N Central Ave Ste 200 Phoenix')), n.addresses.join('|'));
});

test('business details and finding the Google profile: SEO edit, 5 a day, recorded with its cost', async () => {
  assert.equal((await an('POST', `/api/clients/${echelon}/local/profile`, { name: 'Echelon Staffing' })).status, 403);
  assert.equal((await seo('POST', `/api/clients/${echelon}/local/profile`, { name: '' })).status, 400);
  assert.equal((await seo('POST', `/api/clients/${echelon}/local/profile`, { name: 'Echelon Staffing', website: 'not a url' })).status, 400);
  assert.equal((await seo('POST', `/api/clients/${echelon}/local/profile`, { name: 'Echelon Staffing', address: '100 N Central Ave, Ste 200, Phoenix, AZ 85004', phone: '(602) 555-0100', website: 'https://echelon.example' })).status, 200);
  assert.match((await seo('POST', `/api/clients/${echelon}/local/find`)).data.error, /DataForSEO API login first/);
  assert.equal((await owner('POST', '/api/agency/dataforseo', { login: LOGIN, password: PASS })).status, 200);
  assert.equal((await an('POST', `/api/clients/${echelon}/local/find`)).status, 403);
  const r = await seo('POST', `/api/clients/${echelon}/local/find`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.gbp.rating, 4.6); assert.equal(r.data.gbp.domain, 'echelon.example'); assert.equal(r.data.gbp.claimed, true);
  assert.equal(calls.at(-1)!.task.keyword, 'Echelon Staffing 100 N Central Ave, Ste 200, Phoenix, AZ 85004');
  const o = (await an('GET', `/api/clients/${echelon}/local`)).data;
  assert.equal(o.edit, false); assert.equal(o.profile.gbp.title, 'Echelon Staffing'); assert.equal(Number(o.profile.lat), 33.4484); assert.equal(o.spentThisMonth, 0.0054);
  for (let i = 0; i < 4; i++) assert.equal((await seo('POST', `/api/clients/${echelon}/local/find`)).status, 200);
  assert.equal((await seo('POST', `/api/clients/${echelon}/local/find`)).status, 429);
  assert.throws(() => psql(cfg, `DELETE FROM local_profiles;`));
});

test('listings check: official details against Google and the home page, nothing spent', async () => {
  const n = calls.length;
  const r = await seo('POST', `/api/clients/${echelon}/local/audit`);
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(calls.length, n);
  const c = Object.fromEntries(r.data.checks.map((x: any) => [x.label, x.ok]));
  assert.equal(c['Google name matches'], true); assert.equal(c['Google address matches'], true); assert.equal(c['Google phone matches'], true);
  assert.equal(c['Google links to the website'], true); assert.equal(c['Website shows the phone'], true); assert.equal(c['Website shows the address'], true);
  assert.equal(c['LocalBusiness schema'], true); assert.equal(c['Reviews'], true);
  assert.equal(r.data.score, 100);
  assert.ok(r.data.links.find((l: any) => l.name === 'Yelp').url.startsWith('https://www.yelp.com/search?'));
  await seo('POST', `/api/clients/${echelon}/local/profile`, { name: 'Echelon Staffing', address: '100 N Central Ave, Ste 200, Phoenix, AZ 85004', phone: '(602) 555-0199', website: 'https://echelon.example' });
  const r2 = await seo('POST', `/api/clients/${echelon}/local/audit`);
  assert.equal(r2.data.checks.find((x: any) => x.label === 'Google phone matches').ok, false); assert.ok(r2.data.score < 100);
  assert.equal((await an('POST', `/api/clients/${echelon}/local/audit`)).status, 403);
});

test('map grids: a scan per point, the business found by Google id or website, once a day, history kept', async () => {
  assert.equal((await an('POST', `/api/clients/${echelon}/local/keywords`, { keyword: 'temp agency' })).status, 403);
  const k = await seo('POST', `/api/clients/${echelon}/local/keywords`, { keyword: '  Temp Agency ', grid: 3, spacing: 1 });
  assert.equal(k.status, 200, JSON.stringify(k.data));
  const s = await seo('POST', `/api/local-keywords/${k.data.id}/scan`);
  assert.equal(s.status, 200, JSON.stringify(s.data));
  assert.equal(mapsCalls, 9); assert.equal(calls.at(-1)!.task.keyword, 'temp agency'); assert.match(calls.at(-1)!.task.location_coordinate, /^-?\d+\.\d+,-?\d+\.\d+,15z$/);
  assert.deepEqual(s.data.points.map((p: any) => p.rank), [null, null, null, 2, 2, 2, 12, 12, 12]);
  assert.equal(s.data.found, 6); assert.equal(s.data.top3, 3); assert.equal(s.data.avg, 7); assert.equal(s.data.cost, 0.018);
  assert.equal((await seo('POST', `/api/local-keywords/${k.data.id}/scan`)).status, 429);
  assert.equal(mapsCalls, 9);
  const o = (await an('GET', `/api/clients/${echelon}/local`)).data;
  assert.equal(o.keywords[0].latest.points.length, 9); assert.equal(o.keywords[0].latest.points[0].first, 'Rival Staffing'); assert.equal(o.keywords[0].history.length, 1);
  assert.equal((await an('POST', `/api/local-keywords/${k.data.id}/scan`)).status, 403);
  assert.throws(() => psql(cfg, `UPDATE local_scans SET found = 9;`)); assert.throws(() => psql(cfg, `DELETE FROM local_keywords;`));
  assert.equal(query<string>(cfg, `SELECT to_json(actor) FROM audit_log WHERE entity = 'local_keywords' ORDER BY id DESC LIMIT 1;`), 'sam@ordix.example');
});

test('20 local keywords at most, pause and resume, analysts read only', async () => {
  for (let i = 0; i < 19; i++) assert.equal((await seo('POST', `/api/clients/${echelon}/local/keywords`, { keyword: `keyword ${i}` })).status, 200);
  const over = await seo('POST', `/api/clients/${echelon}/local/keywords`, { keyword: 'one too many' });
  assert.equal(over.status, 400); assert.match(over.data.error, /up to 20/);
  const id = (await an('GET', `/api/clients/${echelon}/local`)).data.keywords.find((k: any) => k.keyword === 'keyword 0').id;
  assert.equal((await an('POST', `/api/local-keywords/${id}/pause`)).status, 403);
  assert.equal((await seo('POST', `/api/local-keywords/${id}/pause`)).status, 200);
  assert.equal((await seo('POST', `/api/clients/${echelon}/local/keywords`, { keyword: 'one too many' })).status, 200);
  assert.equal((await seo('POST', `/api/local-keywords/${id}/resume`)).status, 400);
});
