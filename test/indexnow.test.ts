// IndexNow (037): the key and its file (found on www. after the bare domain redirects), a pull request adding the
// file, manual sends (pasted pages, all audited pages, other hosts dropped, 10 a day), automatic sends of the pages of
// fixes marked done (once each, cursor kept on failure only when worth retrying), a 403 un-checking the key, and who
// can see and change what.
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
import { urlsFor, createIndexNow, ENDPOINT } from '../src/indexnow.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('indexnow');
let server: Server, base = '';
const TOKEN = 'github_pat_' + 'b'.repeat(40);
let served = '', answer = 200;
const sent: any[] = [], ghWrites: { method: string; path: string; body: any }[] = [];
const fakeNet = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url));
  if (String(url) === ENDPOINT) { sent.push(JSON.parse(String(init?.body))); return new Response('', { status: answer }); }
  if (u.hostname === 'e.example') return new Response('', { status: 301, headers: { location: `https://www.e.example${u.pathname}` } });
  if (u.hostname === 'www.e.example' && served && u.pathname === `/${served}.txt`) return new Response(served + '\n', { status: 200 });
  return new Response('not found', { status: 404 });
}) as typeof fetch;
const fakeGitHub = (async (url: string | URL | Request, init?: RequestInit) => {
  const p = new URL(String(url)).pathname, method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined;
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (method !== 'GET') ghWrites.push({ method, path: p, body });
  if (p === '/repos/acme/site') return json(200, { default_branch: 'main', permissions: { push: true } });
  if (p === '/repos/acme/site/branches/main') return json(200, { name: 'main' });
  if (p === '/repos/acme/site/git/ref/heads/main') return json(200, { object: { sha: 'base-sha' } });
  if (p === '/repos/acme/site/git/trees/base-sha') return json(200, { tree: [{ path: 'site/index.html', type: 'blob', sha: 's1', size: 10 }] });
  if (p === '/repos/acme/site/git/refs' && method === 'POST') return json(201, {});
  if (p.startsWith('/repos/acme/site/contents/') && method === 'PUT') return json(201, {});
  if (p === '/repos/acme/site/pulls' && method === 'POST') return json(201, { number: 3, html_url: 'https://github.com/acme/site/pull/3' });
  return json(404, { message: 'Not Found' });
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
const CRAWL = '00000000-0000-0000-0000-0000000000a1';
function doneFix(url: string, at: string) {
  psql(cfg, `INSERT INTO site_fixes (agency_id, client_id, crawl_id, check_key, severity, target_url, title, detail, fingerprint, status, decided_by, decided_at, done_by, done_at)
    SELECT agency_id, id, '${CRAWL}', 'title_long', 'low', '${url}', 'Title too long', 'd', 'title_long|${url}|${at}', 'done', 't', now(), 't', '${at}' FROM clients WHERE id = '${echelon}';`);
}
let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, analyst: ReturnType<typeof client>, buyer: ReturnType<typeof client>, echelon = '', key = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64)), githubFetch: fakeGitHub, indexNowFetch: fakeNet, prSyncMs: 0 });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon', domain: 'e.example' })).data.id;
  for (const [n, e, t] of [['Sam Patel', 'sam', 'seo_specialist'], ['Ana Lyst', 'ana', 'analyst'], ['Max Buyer', 'max', 'media_buyer']])
    await owner('POST', '/api/team', { fullName: n, email: `${e}@ordix.example`, template: t });
  seo = await onboard('sam@ordix.example'); analyst = await onboard('ana@ordix.example'); buyer = await onboard('max@ordix.example');
  psql(cfg, `INSERT INTO site_crawls (id, agency_id, client_id, domain, role, started_by, purpose, finished_at) SELECT '${CRAWL}', agency_id, id, 'e.example', 'client', 't', 'audit', now() FROM clients WHERE id = '${echelon}';
    INSERT INTO crawl_pages (crawl_id, agency_id, client_id, url, status, ms, title, words, noindex, canonical) SELECT '${CRAWL}', agency_id, id, x.u, x.s, 100, 't', 100, x.n, '' FROM clients,
      (VALUES ('https://www.e.example/', 200, false), ('https://www.e.example/jobs/', 200, false), ('https://www.e.example/thanks', 200, true), ('https://www.e.example/gone', 404, false)) x(u, s, n) WHERE id = '${echelon}';`);
});
after(async () => { await new Promise(r => server.close(r)); drop(); });

test('only pages on the key’s host are sent, once each', () => {
  assert.deepEqual(urlsFor('www.e.example', ['https://www.e.example/a#top', 'https://www.e.example/a', 'http://www.e.example/b', 'https://e.example/c', 'https://evil.example/', 'ftp://www.e.example/x', 'nonsense', 7]),
    ['https://www.e.example/a', 'http://www.e.example/b']);
});

test('who can see and turn it on; the key and its file', async () => {
  assert.equal((await buyer('GET', `/api/clients/${echelon}/indexnow`)).status, 403);
  const off = (await analyst('GET', `/api/clients/${echelon}/indexnow`)).data;
  assert.equal(off.site, null); assert.equal(off.manage, false);
  assert.equal((await analyst('POST', `/api/clients/${echelon}/indexnow/enable`)).status, 403);
  assert.equal((await seo('POST', `/api/clients/${echelon}/indexnow/submit`, { urls: ['https://e.example/'] })).status, 409, 'not on yet');
  const on = await seo('POST', `/api/clients/${echelon}/indexnow/enable`);
  assert.equal(on.status, 200, JSON.stringify(on.data));
  key = on.data.site.key;
  assert.match(key, /^[a-f0-9]{32}$/); assert.equal(on.data.site.host, 'e.example'); assert.equal(on.data.site.verifiedAt, null);
  const notYet = (await seo('POST', `/api/clients/${echelon}/indexnow/verify`)).data;
  assert.equal(notYet.site.verifiedAt, null); assert.match(notYet.site.checkError, /answered 404/);
  assert.match((await seo('POST', `/api/clients/${echelon}/indexnow/submit`, { urls: ['https://www.e.example/'] })).data.error, /can’t find the key file/);
  served = key;
  const ok = (await seo('POST', `/api/clients/${echelon}/indexnow/verify`)).data;
  assert.ok(ok.site.verifiedAt); assert.equal(ok.site.host, 'www.e.example', 'the bare domain redirects, so the key lives on www.');
  assert.equal(ok.site.keyUrl, `https://www.e.example/${key}.txt`); assert.equal(ok.site.checkError, null);
  assert.ok(query<number>(cfg, `SELECT to_json(count(*)) FROM audit_log WHERE entity = 'indexnow_sites';`) >= 3);
});

test('a pull request adds the key file when the repository is connected', async () => {
  assert.equal((await seo('POST', `/api/clients/${echelon}/indexnow/key-pr`)).status, 409, 'no repository yet');
  assert.equal((await owner('POST', `/api/clients/${echelon}/repo`, { repo: 'acme/site', branch: 'main', root: 'site', token: TOKEN })).status, 200);
  assert.equal((await analyst('POST', `/api/clients/${echelon}/indexnow/key-pr`)).status, 403);
  const r = await seo('POST', `/api/clients/${echelon}/indexnow/key-pr`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data, { url: 'https://github.com/acme/site/pull/3', exists: false, path: `site/${key}.txt` });
  const put = ghWrites.find(w => w.method === 'PUT')!;
  assert.equal(put.path, `/repos/acme/site/contents/site/${key}.txt`);
  assert.equal(Buffer.from(put.body.content, 'base64').toString(), `${key}\n`);
  assert.notEqual(put.body.branch, 'main');
  assert.equal(ghWrites.find(w => w.path === '/repos/acme/site/pulls')!.body.base, 'main');
});

test('sending pages by hand', async () => {
  const r = await seo('POST', `/api/clients/${echelon}/indexnow/submit`, { urls: ['https://www.e.example/jobs/', 'https://evil.example/x', 'https://www.e.example/jobs/'] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data, { ok: true, status: 200, message: 'Sent', sent: 1 });
  assert.deepEqual(sent.pop(), { host: 'www.e.example', key, keyLocation: `https://www.e.example/${key}.txt`, urlList: ['https://www.e.example/jobs/'] });
  assert.match((await seo('POST', `/api/clients/${echelon}/indexnow/submit`, { urls: ['https://evil.example/'] })).data.error, /on www\.e\.example/);
  const all = await seo('POST', `/api/clients/${echelon}/indexnow/submit`, { all: true });
  assert.equal(all.data.sent, 2, 'live, indexable audited pages only');
  assert.deepEqual(sent.pop().urlList.sort(), ['https://www.e.example/', 'https://www.e.example/jobs/']);
  psql(cfg, `INSERT INTO indexnow_pings (client_id, trigger, urls, ok, sent_by) SELECT '${echelon}', 'manual', ARRAY['x'], true, 't' FROM generate_series(1, 8);`);
  assert.equal((await seo('POST', `/api/clients/${echelon}/indexnow/submit`, { all: true })).status, 429);
  const seen = (await analyst('GET', `/api/clients/${echelon}/indexnow`)).data;
  assert.equal(seen.pings.length, 10); assert.equal(seen.manage, false);
  assert.throws(() => psql(cfg, `UPDATE indexnow_pings SET ok = false;`));
});

test('pages of fixes done are sent automatically, once', async () => {
  let syncs = 0;
  const ix = createIndexNow({ db: cfg, fetchFn: fakeNet, prs: { sync: async () => { syncs++; }, addFile: async () => ({ url: null, exists: true, path: '' }) } });
  psql(cfg, `UPDATE indexnow_sites SET fixes_through = '2026-12-01';`);
  assert.equal(await ix.run(), 0); assert.equal(syncs, 1);
  doneFix('https://www.e.example/a', '2026-12-02T10:00:00Z');
  doneFix('https://www.e.example/b', '2026-12-02T11:00:00Z');
  doneFix('https://other.example/c', '2026-12-02T12:00:00Z');
  assert.equal((await analyst('GET', `/api/clients/${echelon}/indexnow`)).data.waiting, 3);
  answer = 429;
  assert.equal(await ix.run(), 0);
  assert.equal(sent.length, 1); sent.length = 0;
  assert.equal((await analyst('GET', `/api/clients/${echelon}/indexnow`)).data.waiting, 3, '“slow down” is tried again');
  answer = 202;
  assert.equal(await ix.run(), 2);
  assert.deepEqual(sent.pop().urlList, ['https://www.e.example/a', 'https://www.e.example/b']);
  assert.equal(await ix.run(), 0, 'not sent twice'); assert.equal(sent.length, 0);
  const last = (await analyst('GET', `/api/clients/${echelon}/indexnow`)).data;
  assert.equal(last.waiting, 0); assert.equal(last.pings[0].trigger, 'fix'); assert.equal(last.pings[0].by, 'system:indexnow');
  // A 403 means the key file is gone: the key is un-checked, and nothing is sent until the file is back.
  doneFix('https://www.e.example/d', '2026-12-03T10:00:00Z');
  answer = 403;
  await ix.run();
  assert.equal(query<string | null>(cfg, `SELECT to_json(verified_at) FROM indexnow_sites;`), null);
  served = ''; sent.length = 0;
  await ix.run();
  assert.equal(sent.length, 0, 'not sent while the key file is missing');
  served = key; answer = 200;
  assert.equal(await ix.run(), 1);
  // Turned off: nothing sent.
  assert.equal((await seo('POST', `/api/clients/${echelon}/indexnow/disable`)).data.site.active, false);
  doneFix('https://www.e.example/e', '2026-12-04T10:00:00Z');
  sent.length = 0; await ix.run(); assert.equal(sent.length, 0);
  const rot = (await seo('POST', `/api/clients/${echelon}/indexnow/rotate`)).data.site;
  assert.notEqual(rot.key, key); assert.equal(rot.active, true); assert.equal(rot.verifiedAt, null);
  assert.throws(() => psql(cfg, `DELETE FROM indexnow_sites;`));
});
