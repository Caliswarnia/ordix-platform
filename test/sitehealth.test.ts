// Site health: the audit checks on page facts, the score, and the full flow against a simulated website —
// audit in the background, fixes queued once, approve (site approve) and done (site edit), a re-audit closing
// fixes it no longer finds, the hourly limit, and who can see what.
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
import { audit, score } from '../src/sitehealth.ts';
import type { PageFacts } from '../src/crawl.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('site');
let server: Server, base = '';

const long = 'Warehouse, Forklift and Light Industrial Staffing Services in Phoenix Arizona | Echelon';
const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
const site: Record<string, string> = {
  '/': `<html><head><title>Echelon Staffing</title></head><body><h1>Staffing that shows up</h1><img src="a.jpg"><img src="b.jpg" alt="">
        <a href="/about">About</a><a href="/jobs">Jobs</a><a href="/old">Old</a><a href="/contact">Contact</a><a href="/careers">Careers</a><a href="/cdn-cgi/l/email-protection#abc">Email</a><p>${words(300)}</p></body></html>`,
  '/about': `<html><head><title>${long}</title><meta name="description" content="About us"><link rel="canonical" href="https://echelon.example/about"></head>
        <body><h1>About</h1><a href="/">Home</a><a href="/jobs">Jobs</a><a href="/contact">Contact</a><p>${words(400)}</p></body></html>`,
  '/jobs': `<html><head><title>Jobs | Echelon</title><meta name="description" content="Open jobs"><link rel="canonical" href="https://echelon.example/jobs"></head>
        <body><p>${words(250)}</p><a href="/">Home</a><a href="/about">About</a><a href="/contact">Contact</a></body></html>`,
  '/careers': `<html><head><title>Jobs | Echelon</title><meta name="description" content="Careers"><link rel="canonical" href="https://echelon.example/careers"></head>
        <body><h1>Careers</h1><p>${words(300)}</p><a href="/">Home</a><a href="/about">About</a><a href="/jobs">Jobs</a></body></html>`,
  '/contact': `<html><head><title>Jobs | Echelon</title><meta name="robots" content="noindex"></head><body><h1>Contact</h1><p>${words(50)}</p></body></html>`,
  '/sitemap.xml': `<urlset><url><loc>https://echelon.example/</loc></url><url><loc>https://echelon.example/about</loc><lastmod>2026-11-30</lastmod></url></urlset>`,
};
const fakeFetch = async (url: string) => {
  const u = new URL(url), body = site[u.pathname];
  const headers = new Headers({ 'content-type': u.pathname.endsWith('.txt') ? 'text/plain' : u.pathname.endsWith('.xml') ? 'application/xml' : 'text/html' });
  return { ok: body !== undefined, status: body === undefined ? 404 : 200, headers, text: async () => body ?? '', json: async () => ({}) } as any;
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
async function auditNow(call: ReturnType<typeof client>, clientId: string) {
  const r = await call('POST', `/api/clients/${clientId}/site/audit`, {});
  if (r.status !== 200) return r;
  for (let i = 0; i < 100; i++) { const o = await call('GET', `/api/clients/${clientId}/site`); if (!o.data.running) return o; await new Promise(x => setTimeout(x, 30)); }
  throw new Error('audit never finished');
}

let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, viewer: ReturnType<typeof client>, other: ReturnType<typeof client>;
let echelon = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64)),
    crawl: { fetchFn: fakeFetch as any, delayMs: 0, checkHost: async () => true } });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelon.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@ordix.example', template: 'seo_specialist' });   // site: edit
  seo = await onboard('sam@ordix.example');
  await owner('POST', '/api/team', { fullName: 'Vic Viewer', email: 'vic@echelon.example', template: 'client_viewer', clientId: echelon });   // no site access
  viewer = await onboard('vic@echelon.example');
});
after(() => { server.close(); drop(); });

const page = (url: string, x: Partial<PageFacts> = {}): PageFacts => ({ url, status: 200, ms: 200, title: `Warehouse staffing in Phoenix ${url.slice(-2)}`, description: `${url} ${'d'.repeat(110)}`, h1: 'Heading',
  words: 600, schemaTypes: [], internalLinks: 8, canonical: url, noindex: false, images: 0, imagesNoAlt: 0, ...x });

test('the checks find what they should, and a clean site scores 100', () => {
  const clean = [page('https://e.example/', { schemaTypes: ['Organization'] }), page('https://e.example/a')];
  assert.deepEqual(audit('e.example', clean, { robots: true, sitemap: true, sitemapUrls: 2, sitemapNoLastmod: 0, newestLastmod: new Date().toISOString() }), []);
  assert.equal(score([]), 100);
  const t = audit('e.example', [page('https://e.example/', { title: long })], null).find(i => i.key === 'title_long')!;
  assert.ok(t.suggestion.length <= 60 && long.startsWith(t.suggestion) && !/\s$/.test(t.suggestion), 'a shorter title is suggested, cut at a word');
  const many = audit('e.example', Array.from({ length: 30 }, (_, i) => page(`https://e.example/p${i}`, { imagesNoAlt: 2, images: 2 })), null);
  assert.ok(score(many) >= 98, 'one repeated small issue can’t sink the score');
});

test('auditing finds the site’s problems and queues each as a fix once', async () => {
  assert.equal((await seo('GET', `/api/clients/${echelon}/site`)).data.latest, null);
  const o = await auditNow(seo, echelon);
  assert.equal(o.status, 200, JSON.stringify(o.data));
  const keys = o.data.fixes.map((f: { key: string }) => f.key).sort();
  for (const k of ['broken', 'title_long', 'title_dup', 'desc_missing', 'h1_missing', 'noindex', 'schema_home', 'img_alt', 'canonical_missing', 'robots_missing', 'sitemap_lastmod'])
    assert.ok(keys.includes(k), `finds ${k} (got ${keys.join(', ')})`);
  assert.ok(!keys.includes('sitemap_missing'));
  const broken = o.data.fixes.find((f: { key: string }) => f.key === 'broken');
  assert.equal(broken.severity, 'high'); assert.match(broken.url, /\/old$/);
  assert.ok(!o.data.fixes.some((f: { url: string | null }) => /cdn-cgi/.test(f.url ?? '')), 'Cloudflare\u2019s own endpoints aren\u2019t treated as pages');
  assert.match(o.data.fixes.find((f: { key: string }) => f.key === 'title_long').suggestion, /^Warehouse, Forklift/);
  assert.equal(o.data.history.length, 1);
  assert.ok(o.data.history[0].score < 100 && o.data.history[0].score > 0);
  assert.equal(o.data.history[0].counts.high, 1);

  assert.equal((await seo('POST', `/api/clients/${echelon}/site/audit`, {})).status, 429, 'once an hour');
  psql(cfg, `UPDATE site_crawls SET started_at = started_at - interval '2 hours';`);
  const again = await auditNow(seo, echelon);
  assert.equal(again.data.fixes.length, o.data.fixes.length, 'the same issues aren’t queued twice');
});

test('fixes: site approve decides, site edit marks done; others can’t', async () => {
  const fixes = (await owner('GET', `/api/clients/${echelon}/site`)).data.fixes;
  const broken = fixes.find((f: { key: string }) => f.key === 'broken'), alt = fixes.find((f: { key: string }) => f.key === 'img_alt');
  assert.equal((await seo('POST', `/api/site-fixes/${broken.id}`, { status: 'approved' })).status, 403, 'a specialist can’t approve');
  assert.equal((await seo('POST', `/api/site-fixes/${broken.id}`, { status: 'done' })).status, 409, 'not done before approval');
  assert.equal((await owner('POST', `/api/site-fixes/${broken.id}`, { status: 'approved' })).status, 200);
  assert.equal((await owner('POST', `/api/site-fixes/${alt.id}`, { status: 'rejected' })).status, 200);
  assert.equal((await seo('POST', `/api/site-fixes/${broken.id}`, { status: 'done' })).status, 200);
  const after = (await owner('GET', `/api/clients/${echelon}/site`)).data.fixes.find((f: { id: string }) => f.id === broken.id);
  assert.equal(after.status, 'done'); assert.equal(after.doneBy, 'sam@ordix.example');
  assert.equal((await viewer('GET', `/api/clients/${echelon}/site`)).status, 403, 'a client viewer has no site access');
  assert.equal((await other('GET', `/api/clients/${echelon}/site`)).status, 403);
  assert.equal((await other('POST', `/api/site-fixes/${alt.id}`, { status: 'approved' })).status, 404);
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'site_fixes' AND actor = 'owner@ordix.example';`) >= 2);
  assert.throws(() => psql(cfg, `DELETE FROM site_fixes WHERE id = '${alt.id}';`));
});

test('a re-audit closes open fixes it no longer finds', async () => {
  site['/'] = site['/'].replace('<title>Echelon Staffing</title>', '<title>Echelon Staffing</title><meta name="description" content="Staffing in Phoenix">');
  psql(cfg, `UPDATE site_crawls SET started_at = started_at - interval '2 hours';`);
  const o = await auditNow(owner, echelon);
  const desc = o.data.fixes.filter((f: { key: string; url: string }) => f.key === 'desc_missing' && /\/$/.test(f.url));
  assert.equal(desc.length, 1);
  assert.equal(desc[0].status, 'done');
  assert.equal(desc[0].doneBy, 'system:audit');
  assert.equal(o.data.history.length, 3);
  assert.ok(o.data.history[0].score >= o.data.history[1].score, 'the score goes up after a fix');
});
