// Site fixes as GitHub pull requests, against a simulated GitHub: connecting a repo (token checked, kept in the
// secret store), one pull request on a new branch with exact edits (text found once in a generated site's source,
// a canonical link in a plain HTML page, a new robots.txt), skipped fixes with reasons, the base branch never
// written, merged pull requests marking fixes done, closed ones freeing them again, and who may do what.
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
import { htmlCandidates } from '../src/sitepr.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('sitepr');
let server: Server, base = '';
const TOKEN = 'github_pat_' + 'a'.repeat(40);
const DESC = 'Industrial and manufacturing staffing: machine operators, assemblers, machinists and production crews for plants nationwide, on site in as little as 3 days.';
const files: Record<string, string> = {
  'divisions.py': `DIVISIONS = [{\n  "slug": "industrial-staffing",\n  "description": "${DESC}",\n}]\n`,
  'build.py': `TITLE = "Jobs | Echelon"\nOTHER = "Jobs | Echelon"\n`,
  'site/index.html': '<html><head><title>Home</title></head><body></body></html>',
  'site/about/index.html': '<html><head><title>About</title><link rel="canonical" href="https://e.example/about/"></head></html>',
  'node_modules/x/index.js': `"${DESC}"`,
};
const writes: { method: string; path: string; body: any }[] = [];
const prs = new Map<number, { state: string; merged_at: string | null; merged_by?: { login: string }; mergeable?: boolean | null; mergeable_state?: string; head?: { sha: string }; title?: string }>();
const fakeGitHub = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined;
  const auth = new Headers(init?.headers as HeadersInit).get('authorization');
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (auth === 'Bearer bad-token-0000000000000000000') return json(401, { message: 'Bad credentials' });
  const p = u.pathname;
  if (method !== 'GET') writes.push({ method, path: p, body });
  if (p === '/repos/acme/readonly') return json(200, { default_branch: 'main', permissions: { push: false } });
  if (p === '/repos/acme/site') return json(200, { default_branch: 'main', permissions: { push: true } });
  if (p === '/repos/acme/site/branches/main') return json(200, { name: 'main' });
  if (p.startsWith('/repos/acme/site/branches/')) return json(404, { message: 'Branch not found' });
  if (p === '/repos/acme/site/git/ref/heads/main') return json(200, { object: { sha: 'base-sha' } });
  if (p === '/repos/acme/site/git/trees/base-sha') return json(200, { tree: Object.entries(files).map(([path, t]) => ({ path, type: 'blob', sha: `sha-${path}`, size: t.length })) });
  if (p.startsWith('/repos/acme/site/git/blobs/sha-')) return json(200, { content: Buffer.from(files[p.slice('/repos/acme/site/git/blobs/sha-'.length)]).toString('base64') });
  if (p === '/repos/acme/site/git/refs' && method === 'POST') return json(201, { ref: body.ref });
  if (p.startsWith('/repos/acme/site/contents/') && method === 'PUT') return json(body.sha ? 200 : 201, { content: {} });
  if (p === '/repos/acme/site/pulls' && method === 'POST') { const n = prs.size + 7; prs.set(n, { state: 'open', merged_at: null, mergeable: true, mergeable_state: 'clean', head: { sha: `head-${n}` }, title: body.title }); return json(201, { number: n, html_url: `https://github.com/acme/site/pull/${n}` }); }
  const mg = p.match(/^\/repos\/acme\/site\/pulls\/(\d+)\/merge$/);
  if (mg && method === 'PUT') { const x = prs.get(Number(mg[1]))!; x.state = 'closed'; x.merged_at = '2026-12-05T12:00:00Z'; x.merged_by = { login: 'ordix-token-owner' }; return json(200, { sha: 'merged-sha', merged: true }); }
  if (p.startsWith('/repos/acme/site/git/refs/heads/') && method === 'DELETE') return new Response(null, { status: 204 });
  const pr = p.match(/^\/repos\/acme\/site\/pulls\/(\d+)$/);
  if (pr && prs.has(Number(pr[1]))) return json(200, prs.get(Number(pr[1])));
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
function fix(key: string, url: string | null, title: string, current = '', suggestion = '') {
  psql(cfg, `INSERT INTO site_fixes (agency_id, client_id, crawl_id, check_key, severity, target_url, title, detail, suggestion, fingerprint, current_value, status, decided_by, decided_at)
    SELECT c.agency_id, c.id, (SELECT id FROM site_crawls LIMIT 1), '${key}', 'low', ${url ? `'${url}'` : 'NULL'}, '${title}', 'd', '${suggestion.replace(/'/g, "''")}', '${key}|${url}', '${current.replace(/'/g, "''")}',
      'approved', 'owner@ordix.example', now() FROM clients c WHERE c.name = 'Echelon Staffing Solutions';`);
}

let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, other: ReturnType<typeof client>;
let echelon = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64)), githubFetch: fakeGitHub, prSyncMs: 0 });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'e.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@ordix.example', template: 'seo_specialist' });   // site edit, accounts view
  seo = await onboard('sam@ordix.example');
  psql(cfg, `INSERT INTO site_crawls (agency_id, client_id, domain, role, started_by, purpose) SELECT agency_id, id, 'e.example', 'client', 't', 'audit' FROM clients WHERE id = '${echelon}';`);
});
after(() => { server.close(); drop(); });

test('page addresses map to the files a plain HTML site serves them from', () => {
  assert.deepEqual(htmlCandidates('/', 'site/'), ['site/index.html']);
  assert.deepEqual(htmlCandidates('/about/', ''), ['about/index.html']);
  assert.deepEqual(htmlCandidates('/jobs', ''), ['jobs.html', 'jobs/index.html']);
});

test('connecting the repo checks the token with GitHub and keeps it in the secret store', async () => {
  assert.equal((await seo('POST', `/api/clients/${echelon}/repo`, { repo: 'acme/site', token: TOKEN })).status, 403, 'needs Connected accounts edit');
  assert.match((await owner('POST', `/api/clients/${echelon}/repo`, { repo: 'acme/site', token: 'bad-token-0000000000000000000' })).data.error, /rejected the token/);
  assert.match((await owner('POST', `/api/clients/${echelon}/repo`, { repo: 'acme/readonly', token: TOKEN })).data.error, /only read/);
  assert.match((await owner('POST', `/api/clients/${echelon}/repo`, { repo: 'acme/site', branch: 'live', token: TOKEN })).data.error, /no branch called live/);
  const ok = await owner('POST', `/api/clients/${echelon}/repo`, { repo: 'https://github.com/acme/site.git', branch: 'main', root: 'site', token: TOKEN });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.deepEqual(ok.data, { repo: 'acme/site', branch: 'main', root: 'site/' });
  assert.equal((await seo('GET', `/api/clients/${echelon}/repo`)).data.repo.repo, 'acme/site');
  assert.equal((await other('GET', `/api/clients/${echelon}/repo`)).data.repo, null, 'another agency sees nothing');
  assert.ok(!query<string>(cfg, `SELECT to_json(coalesce(string_agg(after::text, ''), '')) FROM audit_log;`).includes(TOKEN));
});

test('one pull request on a new branch with the exact edits; the rest are listed with reasons', async () => {
  assert.match((await seo('POST', `/api/clients/${echelon}/site/pr`, {})).data.error, /No approved fixes/);
  fix('desc_long', 'https://e.example/industrial-staffing/', 'Meta description too long', DESC,
    'Industrial and manufacturing staffing: machine operators, assemblers, machinists and production crews for plants nationwide');
  fix('title_long', 'https://e.example/jobs/', 'Title too long', 'Jobs | Echelon', 'Jobs');
  fix('canonical_missing', 'https://e.example/', 'No canonical link');
  fix('canonical_missing', 'https://e.example/about/', 'No canonical link (about)');
  fix('robots_missing', null, 'No robots.txt');
  fix('title_long', 'https://e.example/x/', 'Old fix', '', '');
  const r = await seo('POST', `/api/clients/${echelon}/site/pr`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.url, 'https://github.com/acme/site/pull/7');
  assert.equal(r.data.applied, 3);
  const why = Object.fromEntries(r.data.skipped.map((s: { title: string; why: string }) => [s.title, s.why]));
  assert.match(why['Title too long'], /appears in 2 places/);
  assert.match(why['No canonical link (about)'], /already has a canonical/);
  assert.match(why['Old fix'], /new audit/);

  const ref = writes.find(w => w.path === '/repos/acme/site/git/refs')!;
  assert.match(ref.body.ref, /^refs\/heads\/ordix\/site-fixes-\d{4}-\d{2}-\d{2}-[0-9a-f]{6}$/);
  assert.equal(ref.body.sha, 'base-sha');
  const puts = writes.filter(w => w.method === 'PUT');
  assert.ok(puts.every(w => w.body.branch === ref.body.ref.slice('refs/heads/'.length)), 'every commit goes to the new branch, never main');
  const text = (path: string) => Buffer.from(puts.find(w => w.path === `/repos/acme/site/contents/${path}`)!.body.content, 'base64').toString();
  assert.match(text('divisions.py'), /"description": "Industrial and manufacturing staffing: machine operators, assemblers, machinists and production crews for plants nationwide",/);
  assert.equal(puts.find(w => w.path.endsWith('divisions.py'))!.body.sha, 'sha-divisions.py');
  assert.match(text('site/index.html'), /<link rel="canonical" href="https:\/\/e\.example\/">\n<\/head>/);
  assert.equal(text('site/robots.txt'), 'User-agent: *\nAllow: /\n\nSitemap: https://e.example/sitemap.xml\n');
  assert.ok(!puts.some(w => w.path.includes('node_modules')), 'dependency folders aren’t searched');
  const pull = writes.find(w => w.path === '/repos/acme/site/pulls')!.body;
  assert.equal(pull.base, 'main');
  assert.match(pull.body, /merge here or from One Health/);
  assert.match(pull.body, /Not included[\s\S]*appears in 2 places/);
  assert.ok(!writes.some(w => /merge/.test(w.path)), 'opening a pull request doesn\u2019t merge it');

  const fixes = (await seo('GET', `/api/clients/${echelon}/site`)).data.fixes;
  assert.equal(fixes.filter((x: { prUrl: string | null }) => x.prUrl === 'https://github.com/acme/site/pull/7').length, 3);
  assert.equal((await seo('POST', `/api/clients/${echelon}/site/pr`, {})).data.applied, 0, 'nothing new to send; the skipped ones still are');
  assert.equal((await other('POST', `/api/clients/${echelon}/site/pr`, {})).status, 403);
});

test('a merged pull request marks its fixes done; a closed one frees them to send again', async () => {
  prs.set(7, { state: 'closed', merged_at: '2026-12-05T10:00:00Z', merged_by: { login: 'mj' } });
  const after = (await owner('GET', `/api/clients/${echelon}/site`)).data;
  const merged = after.fixes.filter((x: { prUrl: string | null }) => x.prUrl === 'https://github.com/acme/site/pull/7');
  assert.equal(merged.length, 3);
  assert.ok(merged.every((x: { status: string; doneBy: string }) => x.status === 'done' && x.doneBy === 'github:mj'));
  assert.equal(after.repo.repo, 'acme/site');

  fix('desc_long', 'https://e.example/b/', 'Second description', DESC, 'Shorter');
  const r = await seo('POST', `/api/clients/${echelon}/site/pr`, {});
  const n = Number(r.data.url.split('/').pop());
  prs.set(n, { state: 'closed', merged_at: null });
  const again = (await owner('GET', `/api/clients/${echelon}/site`)).data.fixes;
  const second = again.find((x: { title: string }) => x.title === 'Second description');
  assert.equal(second.status, 'approved');
  assert.equal(second.prUrl, null, 'closed without merging: ready to send again');
  assert.equal((await owner('POST', `/api/clients/${echelon}/repo/disconnect`, {})).status, 200);
  assert.equal((await owner('GET', `/api/clients/${echelon}/repo`)).data.repo, null);
});

test('merging from Ordix follows the agency\u2019s live-actions setting, checks GitHub can merge, then cleans up', async () => {
  await owner('POST', `/api/clients/${echelon}/repo`, { repo: 'acme/site', branch: 'main', root: 'site', token: TOKEN });
  fix('desc_long', 'https://e.example/c/', 'Third description', DESC, 'Shorter still');
  const pr = await seo('POST', `/api/clients/${echelon}/site/pr`, {});
  const n = Number(pr.data.url.split('/').pop());
  await owner('POST', '/api/agency/live-actions', { mode: 'approve_first' });
  assert.equal((await seo('GET', `/api/clients/${echelon}/site`)).data.mayMerge, false);
  assert.match((await seo('POST', `/api/clients/${echelon}/site/pr/${n}/merge`, {})).data.error, /approve access/);
  prs.get(n)!.mergeable = false;
  assert.match((await owner('POST', `/api/clients/${echelon}/site/pr/${n}/merge`, {})).data.error, /can\u2019t merge this pull request cleanly/);
  prs.get(n)!.mergeable = true;
  assert.equal((await owner('POST', `/api/clients/${echelon}/site/pr/999/merge`, {})).status, 404, 'only pull requests Ordix opened for this client');
  const ok = await owner('POST', `/api/clients/${echelon}/site/pr/${n}/merge`, {});
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const put = writes.find(w => w.path === `/repos/acme/site/pulls/${n}/merge`)!;
  assert.deepEqual([put.body.merge_method, put.body.sha], ['squash', `head-${n}`], 'squash, and only the commit Ordix saw');
  assert.ok(writes.some(w => w.method === 'DELETE' && w.path.startsWith('/repos/acme/site/git/refs/heads/ordix/site-fixes-')), 'the branch is deleted');
  const merged = (await owner('GET', `/api/clients/${echelon}/site`)).data.fixes.filter((x: { prNumber: number }) => x.prNumber === n);
  assert.ok(merged.length >= 1);
  assert.ok(merged.every((x: { status: string; doneBy: string }) => x.status === 'done' && x.doneBy === 'owner@ordix.example'), JSON.stringify(merged));
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'site_fixes' AND actor = 'owner@ordix.example';`) >= 1);

  await owner('POST', '/api/agency/live-actions', { mode: 'immediate' });
  fix('desc_long', 'https://e.example/d/', 'Fourth description', DESC, 'Shortest');
  const both = await seo('POST', `/api/clients/${echelon}/site/pr`, { publish: true });
  assert.equal(both.status, 200, JSON.stringify(both.data));
  assert.equal(both.data.merged, true, 'Fix and publish opens and merges in one step when live actions run at once');
  const m2 = Number(both.data.url.split('/').pop());
  const published = (await seo('GET', `/api/clients/${echelon}/site`)).data.fixes.filter((x: { prNumber: number }) => x.prNumber === m2);
  assert.ok(published.length >= 1);
  assert.ok(published.every((x: { status: string; doneBy: string }) => x.status === 'done' && x.doneBy === 'sam@ordix.example'));
});
