// Content inventory (035): crawl pages joined with Search Console clicks (stubbed) and sitemap dates, flagged with a
// suggested action; decisions recorded per page on the client's site only; who sees and decides; the crawler keeps
// each page's sitemap <lastmod>.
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
import { assess, createInventory } from '../src/inventory.ts';
import { crawlSite, pathKey } from '../src/crawl.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('inventory');
let server: Server, base = '';
const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const NOW = new Date('2026-12-08T12:00:00Z');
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
  server = createAppServer({ db: cfg, secrets, now: () => NOW });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon', domain: 'echelon.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Ana Lyst', email: 'ana@ordix.example', template: 'analyst' });
  await owner('POST', '/api/team', { fullName: 'Max Buyer', email: 'max@ordix.example', template: 'media_buyer' });
  analyst = await onboard('ana@ordix.example'); buyer = await onboard('max@ordix.example');
  psql(cfg, `INSERT INTO site_crawls (id, agency_id, client_id, domain, role, started_by, purpose, finished_at) SELECT '00000000-0000-0000-0000-0000000000c1', agency_id, id, 'echelon.example', 'client', 't', 'audit', now() FROM clients WHERE id = '${echelon}';
    INSERT INTO crawl_pages (crawl_id, agency_id, client_id, url, status, ms, title, words, noindex, canonical, lastmod) SELECT '00000000-0000-0000-0000-0000000000c1', agency_id, id, x.u, x.s, 100, x.t, x.w, x.n, x.c, x.l
    FROM clients, (VALUES ('https://echelon.example/', 200, 'Echelon Staffing', 900, false, '', '2026-11-01'),
      ('https://echelon.example/jobs/', 200, 'Jobs in Phoenix', 1200, false, '', '2026-12-01'),
      ('https://www.echelon.example/blog/best-agencies-2024', 200, 'Best agencies 2024', 1500, false, '', '2024-02-01'),
      ('https://echelon.example/old-promo', 200, 'Promo', 120, false, '', null),
      ('https://echelon.example/thanks', 200, 'Thanks', 40, true, '', null),
      ('https://echelon.example/gone', 404, '', 0, false, '', null)) x(u, s, t, w, n, c, l) WHERE id = '${echelon}';`);
});
after(() => { server.close(); drop(); });

test('assess: flags and suggested actions', () => {
  const p = (o: object) => ({ key: 'a.example/x', status: 200, title: 'X', words: 800, noindex: false, canonical: '', lastmod: '2026-10-01', gsc: { clicks: 50, clicksPrev: 50, clicks90: 150, impressions90: 3000 }, ...o });
  assert.deepEqual(assess(p({}), NOW, true), { flags: [], suggest: 'keep', why: '' });
  assert.equal(assess(p({ gsc: { clicks: 10, clicksPrev: 40, clicks90: 80, impressions90: 900 } }), NOW, true).suggest, 'update');
  assert.deepEqual(assess(p({ words: 100, gsc: null }), NOW, true).flags, ['no_traffic', 'thin']); assert.equal(assess(p({ words: 100, gsc: null }), NOW, true).suggest, 'merge');
  assert.deepEqual(assess(p({ words: 100, gsc: null }), NOW, false).flags, ['thin'], 'no Search Console: no-traffic not judged');
  assert.deepEqual(assess(p({ title: 'Guide 2025' }), NOW, true).flags, ['outdated']);
  assert.deepEqual(assess(p({ lastmod: '2025-06-01' }), NOW, true).flags, ['outdated']);
  assert.equal(assess(p({ status: 404, gsc: { clicks: 0, clicksPrev: 0, clicks90: 5, impressions90: 50 } }), NOW, true).suggest, 'redirect');
  assert.deepEqual(assess(p({ noindex: true, words: 10, gsc: null }), NOW, true), { flags: ['noindex'], suggest: 'keep', why: 'Kept out of Google on purpose (noindex): check that’s intended' });
  assert.deepEqual(assess(p({ canonical: 'https://a.example/y' }), NOW, true).flags, ['canonical']);
  assert.deepEqual(assess(p({ canonical: 'https://www.a.example/x/' }), NOW, true).flags, [], 'self-canonical');
});

test('crawler keeps each page’s sitemap date', async () => {
  const site: Record<string, string> = {
    'https://echelon.example/robots.txt': '',
    'https://echelon.example/sitemap.xml': '<urlset><url><loc>https://www.echelon.example/about/</loc><lastmod>2025-01-02</lastmod></url><url><loc>https://echelon.example/</loc></url></urlset>',
    'https://echelon.example/': '<html><title>Home</title><a href="/about">About</a></html>', 'https://www.echelon.example/about/': '<html><title>About</title></html>' };
  const f = async (u: string) => site[u] !== undefined ? new Response(site[u], { status: 200, headers: { 'content-type': u.endsWith('.xml') ? 'application/xml' : 'text/html' } }) : new Response('', { status: 404, headers: { 'content-type': 'text/html' } });
  const r = await crawlSite('echelon.example', { fetchFn: f as any, delayMs: 0, checkHost: async () => true, maxPages: 5 });
  const about = r.pages.find(p => pathKey(p.url) === 'echelon.example/about');
  assert.equal(about?.lastmod, '2025-01-02'); assert.equal(r.pages.find(p => pathKey(p.url) === 'echelon.example')?.lastmod, null);
});

test('overview: crawl and Search Console joined; pages only Google knows; without Search Console', async () => {
  const gsc = { connected: true, through: '2026-12-05', pages: [
    { page: 'https://echelon.example/', clicks: 300, impressions: 5000, position: 3, clicksPrev: 280, clicks90: 900, impressions90: 15000 },
    { page: 'https://echelon.example/jobs', clicks: 20, impressions: 900, position: 8, clicksPrev: 60, clicks90: 150, impressions90: 3000 },
    { page: 'https://echelon.example/gone', clicks: 0, impressions: 5, position: 30, clicksPrev: 3, clicks90: 4, impressions90: 40 },
    { page: 'https://echelon.example/deep/page', clicks: 7, impressions: 100, position: 9, clicksPrev: 6, clicks90: 20, impressions90: 400 }] };
  const inv = createInventory({ db: cfg, connections: { pageData: async () => gsc } as any, now: () => NOW });
  const m = { email: 'owner@ordix.example', workspace: { membershipId: query<string>(cfg, `SELECT to_json(m.id) FROM memberships m JOIN people p ON p.id = m.person_id WHERE p.email = 'owner@ordix.example';`) } } as any;
  const o = await inv.overview(m, echelon);
  const by = (k: string) => o.pages.find((p: any) => p.key === k)!;
  assert.deepEqual([by('echelon.example').suggest, by('echelon.example').flags], ['keep', []]);
  assert.deepEqual([by('echelon.example/jobs').suggest, by('echelon.example/jobs').flags, by('echelon.example/jobs').clicks], ['update', ['declining'], 20], 'trailing slash matched');
  assert.deepEqual(by('echelon.example/blog/best-agencies-2024').flags, ['no_traffic', 'outdated']);
  assert.equal(by('echelon.example/old-promo').suggest, 'merge');
  assert.equal(by('echelon.example/thanks').suggest, 'keep');
  assert.equal(by('echelon.example/gone').suggest, 'redirect');
  assert.equal(by('echelon.example/deep/page').crawled, false);
  assert.deepEqual(o.counts, { pages: 7, needsWork: 4, declining: 1, noTraffic: 2, outdated: 1, thin: 1, broken: 1, notCrawled: 1, decided: 0 });
  assert.equal(o.pages[0].suggest !== 'keep', true, 'pages that need work first');
  // Through the app, without Search Console: no-traffic isn't judged.
  const a = (await analyst('GET', `/api/clients/${echelon}/inventory`)).data;
  assert.equal(a.search.connected, false); assert.equal(a.edit, false); assert.equal(a.counts.noTraffic, 0); assert.equal(a.counts.pages, 6);
});

test('decisions: SEO edit, client’s own pages, replaced not deleted; who sees', async () => {
  assert.equal((await analyst('POST', `/api/clients/${echelon}/inventory/decide`, { url: 'https://echelon.example/old-promo', action: 'merge' })).status, 403);
  assert.equal((await buyer('GET', `/api/clients/${echelon}/inventory`)).status, 403);
  assert.equal((await owner('POST', `/api/clients/${echelon}/inventory/decide`, { url: 'https://evil.example/x', action: 'merge' })).status, 400);
  assert.equal((await owner('POST', `/api/clients/${echelon}/inventory/decide`, { url: 'https://echelon.example/x', action: 'burn' })).status, 400);
  const d = await owner('POST', `/api/clients/${echelon}/inventory/decide`, { url: 'https://www.echelon.example/old-promo/', action: 'merge', note: 'Into /jobs' });
  assert.equal(d.status, 200); assert.deepEqual(d.data, { page: 'echelon.example/old-promo', action: 'merge' });
  assert.equal((await owner('POST', `/api/clients/${echelon}/inventory/decide`, { url: 'https://echelon.example/old-promo', action: 'remove' })).status, 200);
  const a = (await analyst('GET', `/api/clients/${echelon}/inventory`)).data;
  const p = a.pages.find((x: any) => x.key === 'echelon.example/old-promo');
  assert.equal(p.decision.action, 'remove'); assert.equal(p.decision.by, 'owner@ordix.example'); assert.equal(a.counts.decided, 1);
  assert.equal(query<number>(cfg, `SELECT to_json(count(*)) FROM audit_log WHERE entity = 'content_decisions';`), 2);
  assert.throws(() => psql(cfg, `DELETE FROM content_decisions;`));
});
