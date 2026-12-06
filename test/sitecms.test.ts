// Site platform connectors (016), against a simulated WordPress and Webflow: connecting (credentials checked, kept
// in the secret store, the site must be the client's), approved titles and descriptions applied to the right page
// (WordPress SEO plugin fields; Webflow page SEO, then publish or stage), skipped fixes with reasons, and who may
// change the live site under the agency's live-actions setting.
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
import { wpSnippet } from '../src/sitecms.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('sitecms');
let server: Server, base = '';
const WP_PASS = 'abcd efgh ijkl mnop qrst uvwx';
const WF_TOKEN = 'wf-token-' + 'b'.repeat(40);
const calls: { method: string; url: string; body: any }[] = [];
const wpPages: Record<number, { id: number; link: string; slug: string; type: 'pages' | 'posts'; meta?: Record<string, string> }> = {
  10: { id: 10, link: 'https://e.example/', slug: 'home', type: 'pages', meta: { _yoast_wpseo_title: '', _yoast_wpseo_metadesc: '' } },
  11: { id: 11, link: 'https://e.example/industrial-staffing/', slug: 'industrial-staffing', type: 'pages', meta: { _yoast_wpseo_title: '', _yoast_wpseo_metadesc: '' } },
  12: { id: 12, link: 'https://e.example/blog/hiring-tips/', slug: 'hiring-tips', type: 'posts' },   // Yoast fields not open to the API
};
const wfPages = [
  { id: 'p1', title: 'Home', slug: '', parentId: null, collectionId: null, publishedPath: '/', seo: { title: 'Warehouse Staffing | Long Title Co', description: 'd' } },
  { id: 'p2', title: 'About', slug: 'about', parentId: null, collectionId: null, publishedPath: '/about', seo: { title: 'About us | Changed in Designer', description: '' } },
  { id: 'p3', title: 'Post', slug: 'detail_post', parentId: null, collectionId: 'col1', publishedPath: '/blog/detail_post', seo: { title: '', description: '' } },
];
const fake = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined;
  const auth = new Headers(init?.headers as HeadersInit).get('authorization') ?? '';
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  calls.push({ method, url: u.href, body });
  if (u.hostname === 'e.example' || u.hostname === 'editor.e.example') {
    const ok = auth === `Basic ${Buffer.from(`editor:${WP_PASS}`).toString('base64')}`, author = auth === `Basic ${Buffer.from(`author:${WP_PASS}`).toString('base64')}`;
    if (!ok && !author) return json(401, { code: 'invalid_username', message: 'Unknown username' });
    const p = u.pathname.replace(/^\/wp-json/, '');
    if (p === '/wp/v2/users/me') return json(200, { id: 1, capabilities: ok ? { edit_pages: true, edit_posts: true, edit_others_pages: true } : { edit_posts: true } });
    if (p === '/') return json(200, { name: 'Echelon', namespaces: ['wp/v2', 'yoast/v1', 'oembed/1.0'] });
    if (p === '/wp/v2/settings') return json(200, { show_on_front: 'page', page_on_front: 10 });
    const one = p.match(/^\/wp\/v2\/(pages|posts)\/(\d+)$/);
    if (one) {
      const pg = wpPages[Number(one[2])]; if (!pg || pg.type !== one[1]) return json(404, {});
      if (method === 'POST') { if (!pg.meta) return json(400, {}); Object.assign(pg.meta, body.meta); }
      return json(200, { id: pg.id, link: pg.link, ...(pg.meta ? { meta: pg.meta } : { meta: {} }) });
    }
    const list = p.match(/^\/wp\/v2\/(pages|posts)$/);
    if (list) return json(200, Object.values(wpPages).filter(x => x.type === list[1] && x.slug === u.searchParams.get('slug')).map(x => ({ id: x.id, link: x.link, meta: x.meta ?? {} })));
    return json(404, {});
  }
  if (u.hostname === 'api.webflow.com') {
    if (auth !== `Bearer ${WF_TOKEN}`) return json(401, { message: 'Invalid token' });
    const p = u.pathname.replace(/^\/v2/, '');
    const site = { id: 'site1', displayName: 'Whse Co', customDomains: [{ id: 'dom1', url: 'www.w.example' }] };
    if (p === '/sites') return json(200, { sites: [site, { id: 'site2', displayName: 'Other', customDomains: [{ id: 'dom2', url: 'other.example' }] }] });
    if (p === '/sites/site1') return json(200, site);
    if (p === '/sites/site1/pages') return json(200, { pages: wfPages, pagination: { limit: 100, offset: 0, total: wfPages.length } });
    if (p === '/sites/site1/publish' && method === 'POST') return json(202, { customDomains: [] });
    const pg = p.match(/^\/pages\/(\w+)$/);
    if (pg && method === 'PUT') { const x = wfPages.find(w => w.id === pg[1])!; x.seo = body.seo; return json(200, x); }
  }
  return json(404, {});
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
function fix(clientId: string, key: string, url: string, title: string, current: string, suggestion: string) {
  return query<string>(cfg, `INSERT INTO site_fixes (agency_id, client_id, crawl_id, check_key, severity, target_url, title, detail, suggestion, fingerprint, current_value, status, decided_by, decided_at)
    SELECT c.agency_id, c.id, (SELECT id FROM site_crawls LIMIT 1), '${key}', 'low', '${url}', '${title}', 'd', '${suggestion}', '${key}|${url}', '${current}', 'approved', 'owner@ordix.example', now()
    FROM clients c WHERE c.id = '${clientId}' RETURNING to_json(id);`);
}
const fixRow = (id: string) => query<{ status: string; done_by: string | null; applied_via: string | null; applied_ref: string | null }>(cfg,
  `SELECT to_json(x) FROM (SELECT status, done_by, applied_via, applied_ref FROM site_fixes WHERE id = '${id}') x;`);

let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, other: ReturnType<typeof client>;
let wpClient = '', wfClient = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64)), cmsFetch: fake, prSyncMs: 0 });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  wpClient = (await owner('POST', '/api/clients', { name: 'Echelon', domain: 'e.example', cms: 'wordpress' })).data.id;
  wfClient = (await owner('POST', '/api/clients', { name: 'Whse Co', domain: 'w.example', cms: 'webflow' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@ordix.example', template: 'seo_specialist' });   // site edit, accounts view
  seo = await onboard('sam@ordix.example');
  psql(cfg, `INSERT INTO site_crawls (agency_id, client_id, domain, role, started_by, purpose) SELECT agency_id, id, 'e.example', 'client', 't', 'audit' FROM clients WHERE id = '${wpClient}';`);
});
after(() => { server.close(); drop(); });

test('connecting WordPress checks the address, the user and the SEO plugin, and keeps the password secret', async () => {
  const wp = (b: object) => owner('POST', `/api/clients/${wpClient}/cms`, { platform: 'wordpress', siteUrl: 'https://e.example/', username: 'editor', password: WP_PASS, ...b });
  assert.equal((await seo('POST', `/api/clients/${wpClient}/cms`, { platform: 'wordpress', siteUrl: 'https://e.example', username: 'editor', password: WP_PASS })).status, 403, 'needs Connected accounts edit');
  assert.match((await wp({ siteUrl: 'http://e.example' })).data.error, /https/);
  assert.match((await wp({ siteUrl: 'https://not-the-client.example' })).data.error, /isn’t this client’s website/);
  assert.match((await wp({ siteUrl: 'https://127.0.0.1' })).data.error, /public address/);
  assert.match((await wp({ password: 'wrong wrong wrong wrong' })).data.error, /rejected the sign-in/);
  assert.match((await wp({ username: 'author' })).data.error, /Editor or Administrator/);
  const ok = await wp({ siteUrl: 'e.example/wp-admin/' });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.cms.siteUrl, 'https://e.example');
  assert.equal(ok.data.cms.plugin, 'yoast');
  assert.equal(ok.data.cms.pluginName, 'Yoast SEO');
  assert.match(ok.data.cms.snippet, /register_post_meta\(\$type, \$key/);
  assert.equal((await seo('GET', `/api/clients/${wpClient}/cms`)).data.cms.username, 'editor');
  assert.equal((await other('GET', `/api/clients/${wpClient}/cms`)).data.cms, null, 'another agency sees nothing');
  assert.ok(!query<string>(cfg, `SELECT to_json(coalesce(string_agg(coalesce(after::text, '') || coalesce(before::text, ''), ''), '')) FROM audit_log;`).includes(WP_PASS));
  assert.ok(!JSON.stringify(ok.data).includes(WP_PASS));
});

test('WordPress: approved titles and descriptions go into the SEO plugin fields of the right page; the rest are skipped with reasons', async () => {
  const desc = fix(wpClient, 'desc_long', 'https://e.example/industrial-staffing/', 'Description too long', 'Long description text here', 'Short description');
  const home = fix(wpClient, 'title_long', 'https://e.example/', 'Title too long (home)', 'Echelon Staffing | Industrial, Warehouse and Office', 'Echelon Staffing');
  const post = fix(wpClient, 'title_long', 'https://e.example/blog/hiring-tips/', 'Title too long (post)', 'x', 'Hiring tips');
  const gone = fix(wpClient, 'title_long', 'https://e.example/nowhere/', 'Title too long (gone)', 'x', 'Nowhere');
  const r = await seo('POST', `/api/clients/${wpClient}/site/apply`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.applied, 2);
  assert.equal(r.data.published, true);
  assert.equal(wpPages[11].meta!._yoast_wpseo_metadesc, 'Short description');
  assert.equal(wpPages[10].meta!._yoast_wpseo_title, 'Echelon Staffing');
  assert.equal(wpPages[11].meta!._yoast_wpseo_title, '', 'only the field the fix is about changes');
  const why = Object.fromEntries(r.data.skipped.map((s: { id: string; why: string }) => [s.id, s.why]));
  assert.match(why[post], /aren’t open to the WordPress API yet/);
  assert.match(why[gone], /couldn’t find a WordPress page/);
  assert.deepEqual(fixRow(desc), { status: 'done', done_by: 'sam@ordix.example', applied_via: 'wordpress', applied_ref: 'page:11' });
  assert.equal(fixRow(post).status, 'approved');
  const site = (await seo('GET', `/api/clients/${wpClient}/site`)).data;
  assert.equal(site.cms.platform, 'wordpress');
  assert.equal(site.fixes.find((f: { id: string }) => f.id === desc).appliedVia, 'wordpress');
});

test('WordPress changes are live at once, so approve-first agencies need Site health approve to apply', async () => {
  fix(wpClient, 'desc_long', 'https://e.example/', 'Description too long (home)', 'x', 'Home description');
  await owner('POST', '/api/agency/live-actions', { mode: 'approve_first' });
  try {
    const r = await seo('POST', `/api/clients/${wpClient}/site/apply`, {});
    assert.equal(r.status, 403);
    assert.match(r.data.error, /approve access/);
    assert.equal(wpPages[10].meta!._yoast_wpseo_metadesc, '');
    const o = await owner('POST', `/api/clients/${wpClient}/site/apply`, {});
    assert.equal(o.data.applied, 1);
    assert.equal(wpPages[10].meta!._yoast_wpseo_metadesc, 'Home description');
  } finally { await owner('POST', '/api/agency/live-actions', { mode: 'immediate' }); }
  assert.equal((await other('POST', `/api/clients/${wpClient}/site/apply`, {})).status, 403, 'another agency can’t reach the client');
});

test('Webflow: the site is found by the client’s domain; pages are updated only when Webflow matches the live page; staging and publishing', async () => {
  assert.match((await owner('POST', `/api/clients/${wfClient}/cms`, { platform: 'webflow', token: 'nope-' + 'x'.repeat(30) })).data.error, /rejected the sign-in/);
  assert.match((await owner('POST', `/api/clients/${wfClient}/cms`, { platform: 'webflow', token: WF_TOKEN, siteId: 'site2' })).data.error, /isn’t published on this client’s website/);
  const ok = await owner('POST', `/api/clients/${wfClient}/cms`, { platform: 'webflow', token: WF_TOKEN });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.cms.siteId, 'site1');
  const home = fix(wfClient, 'title_long', 'https://w.example/', 'Title too long (home)', 'Warehouse Staffing | Long Title Co', 'Warehouse Staffing');
  const about = fix(wfClient, 'title_long', 'https://w.example/about', 'Title too long (about)', 'About us | Live', 'About us');
  const blog = fix(wfClient, 'desc_long', 'https://w.example/blog/some-post', 'Description too long (blog)', 'x', 'Blog');

  await owner('POST', '/api/agency/live-actions', { mode: 'approve_first' });
  try {
    assert.equal((await seo('POST', `/api/clients/${wfClient}/site/apply`, {})).status, 403, 'publishing needs approve in approve-first agencies');
    calls.length = 0;
    const st = await seo('POST', `/api/clients/${wfClient}/site/apply`, { publish: false });
    assert.equal(st.status, 200, JSON.stringify(st.data));
    assert.deepEqual([st.data.applied, st.data.published], [1, false]);
    assert.ok(!calls.some(c => c.url.endsWith('/publish')), 'staging never publishes');
    assert.deepEqual(wfPages[0].seo, { title: 'Warehouse Staffing', description: 'd' }, 'the other SEO field is kept');
    const why = Object.fromEntries(st.data.skipped.map((s: { id: string; why: string }) => [s.id, s.why]));
    assert.match(why[about], /doesn’t match the live page/);
    assert.match(why[blog], /CMS collection page/);
    assert.deepEqual(fixRow(home), { status: 'approved', done_by: null, applied_via: 'webflow', applied_ref: 'page:p1' });
    assert.equal((await seo('POST', `/api/clients/${wfClient}/site/publish`, {})).status, 403);
    calls.length = 0;
    const pub = await owner('POST', `/api/clients/${wfClient}/site/publish`, {});
    assert.equal(pub.status, 200, JSON.stringify(pub.data));
    assert.equal(pub.data.published, 1);
    assert.deepEqual(calls.find(c => c.url.endsWith('/sites/site1/publish'))?.body, { customDomains: ['dom1'], publishToWebflowSubdomain: true });
    assert.deepEqual(fixRow(home), { status: 'done', done_by: 'owner@ordix.example', applied_via: 'webflow', applied_ref: 'page:p1' });
    assert.match((await owner('POST', `/api/clients/${wfClient}/site/publish`, {})).data.error, /No changes are staged/);
  } finally { await owner('POST', '/api/agency/live-actions', { mode: 'immediate' }); }
});

test('applied fixes aren’t sent again, and disconnecting deletes the credential', async () => {
  calls.length = 0;
  const again = await owner('POST', `/api/clients/${wpClient}/site/apply`, {});
  assert.equal(again.data.applied, 0);
  assert.equal(again.data.skipped.length, 2, 'only the two that couldn’t be placed are tried again');
  assert.ok(!calls.some(c => c.method === 'POST'), 'nothing was written');
  assert.equal((await seo('POST', `/api/clients/${wpClient}/cms/disconnect`, {})).status, 403);
  assert.equal((await owner('POST', `/api/clients/${wpClient}/cms/disconnect`, {})).status, 200);
  assert.equal((await owner('GET', `/api/clients/${wpClient}/cms`)).data.cms, null);
  assert.match((await owner('POST', `/api/clients/${wpClient}/site/apply`, {})).data.error, /Connect the client’s WordPress or Webflow site/);
  assert.match(wpSnippet('rankmath'), /rank_math_title/);
});
