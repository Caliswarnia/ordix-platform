// AI-written site fixes (040), against a simulated website, AI and GitHub: what the AI is shown and what of its
// answer is kept, who can run it and change the settings, the AI text frozen once a fix is decided, auto-approve
// for the chosen kinds, and the written title, description, alt text and schema placed in a pull request.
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
import { pageFacts, parseJson, checkAnswer } from '../src/fixai.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('fixai');
let server: Server, base = '';
const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
const HOME = `<html><head><title>Home</title></head><body><main><h1>Warehouse staffing in Phoenix</h1><img src="/img/team.jpg"><img src="/img/logo.png" alt="Echelon logo">
  <a href="/about">About</a><a href="/jobs">Jobs</a><a href="/contact">Contact</a><a href="/careers">Careers</a><p>Echelon places forklift drivers and pickers. ${words(400)}</p></main></body></html>`;
const sub = (t: string) => `<html><head><title>${t} | Echelon Staffing Phoenix</title><meta name="description" content="${t} at Echelon Staffing: warehouse and light industrial jobs across Phoenix, with shifts that start this week."><link rel="canonical" href="https://e.example/${t.toLowerCase()}"></head>
  <body><h1>${t}</h1><a href="/">Home</a><a href="/about">About</a><a href="/jobs">Jobs</a><a href="/contact">Contact</a><p>${words(400)}</p></body></html>`;
const site: Record<string, string> = {
  '/': HOME, '/about': sub('About'), '/jobs': sub('Jobs'), '/contact': sub('Contact'), '/careers': sub('Careers'),
  '/robots.txt': 'User-agent: *\nAllow: /\n', '/sitemap.xml': `<urlset><url><loc>https://e.example/</loc><lastmod>${new Date().toISOString().slice(0, 10)}</lastmod></url></urlset>`,
};
const fakeFetch = async (url: string) => {
  const u = new URL(url), body = site[u.pathname];
  const headers = new Headers({ 'content-type': u.pathname.endsWith('.txt') ? 'text/plain' : u.pathname.endsWith('.xml') ? 'application/xml' : 'text/html' });
  return { ok: body !== undefined, status: body === undefined ? 404 : 200, headers, text: async () => body ?? '', json: async () => ({}) } as any;
};

// The AI: answers with what was asked for, plus things it must not be trusted with.
const asked: string[] = [];
let failAi = false;
const fakeAi = {
  async write(provider: string, key: string, _model: string, _system: string, prompt: string) {
    if (failAi) throw new Error('down');
    asked.push(`${provider}|${key}|${prompt}`);
    return { input: 900, output: 200, text: '```json\n' + JSON.stringify({
      title: 'Warehouse Staffing in Phoenix | Echelon Staffing',
      description: 'Forklift drivers, pickers and packers for Phoenix warehouses, on site in as little as a day. Call Echelon Staffing for a quote [phone].',
      alt: [{ src: '/img/team.jpg', alt: 'Echelon staff in a Phoenix warehouse' }, { src: '/img/logo.png', alt: 'should be ignored' }, { src: '/img/made-up.jpg', alt: 'invented' }],
      schema: { '@context': 'https://schema.org', '@type': 'EmploymentAgency', name: 'Echelon Staffing', telephone: '[phone]' },
    }) + '\n```' };
  },
} as any;

const TOKEN = 'github_pat_' + 'a'.repeat(40);
const repoFiles: Record<string, string> = { 'site/index.html': HOME.replace('<main>', '<main>\n') };
const puts: { path: string; text: string }[] = [];
let prCount = 0;
const fakeGitHub = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined, p = u.pathname;
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (p === '/repos/acme/site') return json(200, { default_branch: 'main', permissions: { push: true } });
  if (p === '/repos/acme/site/branches/main') return json(200, { name: 'main' });
  if (p.startsWith('/repos/acme/site/branches/')) return json(404, { message: 'Branch not found' });
  if (p === '/repos/acme/site/git/ref/heads/main') return json(200, { object: { sha: 'base-sha' } });
  if (p === '/repos/acme/site/git/trees/base-sha') return json(200, { tree: Object.entries(repoFiles).map(([path, t]) => ({ path, type: 'blob', sha: `sha-${path}`, size: t.length })) });
  if (p.startsWith('/repos/acme/site/git/blobs/sha-')) return json(200, { content: Buffer.from(repoFiles[p.slice('/repos/acme/site/git/blobs/sha-'.length)]).toString('base64') });
  if (p === '/repos/acme/site/git/refs' && method === 'POST') return json(201, { ref: body.ref });
  if (p.startsWith('/repos/acme/site/contents/') && method === 'PUT') { puts.push({ path: p.slice('/repos/acme/site/contents/'.length), text: Buffer.from(body.content, 'base64').toString() }); return json(200, { content: {} }); }
  if (p === '/repos/acme/site/pulls' && method === 'POST') { prCount++; return json(201, { number: 40 + prCount, html_url: `https://github.com/acme/site/pull/${40 + prCount}` }); }
  if (/^\/repos\/acme\/site\/pulls\/\d+$/.test(p)) return json(200, { state: 'open', merged_at: null });
  return json(404, { message: `Not Found ${method} ${p}` });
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
async function auditNow(call: ReturnType<typeof client>, clientId: string) {
  const r = await call('POST', `/api/clients/${clientId}/site/audit`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  for (let i = 0; i < 200; i++) { const o = await call('GET', `/api/clients/${clientId}/site`); if (!o.data.running) return o; await new Promise(x => setTimeout(x, 30)); }
  throw new Error('audit never finished');
}
const fixOf = (o: any, key: string) => o.data.fixes.find((f: { key: string }) => f.key === key);

let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, viewer: ReturnType<typeof client>, other: ReturnType<typeof client>;
let echelon = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64)),
    crawl: { fetchFn: fakeFetch as any, delayMs: 0, checkHost: async () => true }, studioAi: fakeAi, githubFetch: fakeGitHub, prSyncMs: 0 });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing', domain: 'e.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@ordix.example', template: 'seo_specialist' });   // site edit
  seo = await onboard('sam@ordix.example');
  await owner('POST', '/api/team', { fullName: 'Vic Viewer', email: 'vic@e.example', template: 'client_viewer', clientId: echelon });
  viewer = await onboard('vic@e.example');
});
after(() => { server.close(); drop(); });

test('the AI is shown the page’s facts, and only checked parts of its answer are kept', () => {
  const f = pageFacts(HOME.replace('</head>', '<script>var secret = 1</script></head>'));
  assert.equal(f.title, 'Home'); assert.equal(f.description, ''); assert.equal(f.h1, 'Warehouse staffing in Phoenix');
  assert.deepEqual(f.noAlt, ['/img/team.jpg'], 'only images without alt text');
  assert.doesNotMatch(f.text, /secret/);
  assert.deepEqual(parseJson('Sure!\n```json\n{"title":"x"}\n```'), { title: 'x' });
  assert.equal(parseJson('no json here'), null);
  const ctx = { noAlt: ['/a.jpg'], pages: ['https://e.example/', 'https://e.example/jobs'], self: 'https://e.example/' };
  assert.equal(checkAnswer('title_short', { title: 'x'.repeat(61) }, ctx), null, 'titles over 60 characters are refused');
  assert.equal(checkAnswer('desc_missing', { description: 'too short' }, ctx), null);
  assert.deepEqual(checkAnswer('img_alt', { alt: [{ src: '/a.jpg', alt: 'A' }, { src: '/b.jpg', alt: 'B' }] }, ctx), { alt: [{ src: '/a.jpg', alt: 'A' }] });
  assert.equal(checkAnswer('schema_home', { schema: { '@type': 'Organization' } }, ctx), null, 'schema must be schema.org');
  assert.equal(checkAnswer('schema_home', { schema: { '@context': 'https://schema.org', '@type': 'Organization', name: '</script><script>x' } }, ctx), null);
  assert.deepEqual(checkAnswer('few_links', { links: [{ url: 'https://e.example/jobs', anchor: 'open jobs' }, { url: 'https://evil.example/', anchor: 'x' }, { url: 'https://e.example/', anchor: 'self' }] }, ctx),
    { links: [{ url: 'https://e.example/jobs', anchor: 'open jobs' }] }, 'links only to audited pages, never to itself');
});

test('with no AI it says what to set up; with the agency’s Claude key it writes the waiting fixes', async () => {
  const o = await auditNow(seo, echelon);
  for (const k of ['title_short', 'desc_missing', 'img_alt', 'schema_home']) assert.ok(fixOf(o, k), `audit finds ${k}`);
  let r = await seo('GET', `/api/clients/${echelon}/site/ai`);
  assert.equal(r.status, 200); assert.equal(r.data.ai, null); assert.equal(r.data.aiDrafts, false);
  assert.match((await seo('POST', `/api/clients/${echelon}/site/ai/write`, {})).data.error, /Ask One Health/);
  assert.equal((await owner('POST', '/api/assistant/key', { key: 'sk-ant-' + 'k'.repeat(30) })).status, 200);
  assert.deepEqual((await seo('GET', `/api/clients/${echelon}/site/ai`)).data.ai, { name: 'Claude', own: false });

  assert.equal((await viewer('POST', `/api/clients/${echelon}/site/ai/write`, {})).status, 403);
  assert.equal((await other('POST', `/api/clients/${echelon}/site/ai/write`, {})).status, 403);
  r = await seo('POST', `/api/clients/${echelon}/site/ai/write`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.pages, 1, 'one request per page'); assert.equal(r.data.fixes, 4);
  assert.match(asked[0], /^anthropic\|sk-ant-k+\|/); assert.match(asked[0], /\/img\/team\.jpg/); assert.match(asked[0], /Echelon places forklift drivers/);

  const s = await seo('GET', `/api/clients/${echelon}/site`);
  assert.equal(fixOf(s, 'title_short').ai.text, 'Warehouse Staffing in Phoenix | Echelon Staffing');
  assert.equal(fixOf(s, 'title_short').ai.by, 'anthropic');
  assert.deepEqual(fixOf(s, 'img_alt').ai.alt, [{ src: '/img/team.jpg', alt: 'Echelon staff in a Phoenix warehouse' }], 'invented and already-described images dropped');
  assert.equal(fixOf(s, 'schema_home').ai.schema['@type'], 'EmploymentAgency');
  const run = (await seo('GET', `/api/clients/${echelon}/site/ai`)).data.runs[0];
  assert.equal(run.by, 'sam@ordix.example'); assert.equal(run.fixes, 4);
  assert.equal(query<number>(cfg, `SELECT to_json(input_tokens) FROM site_fix_ai_runs LIMIT 1;`), 900);

  r = await seo('POST', `/api/clients/${echelon}/site/ai/write`, {});
  assert.equal(r.data.fixes, 0, 'fixes already written aren’t written again');
  psql(cfg, `INSERT INTO site_fix_ai_runs (agency_id, client_id, run_by, provider, model, pages, fixes) SELECT agency_id, id, 'sam@ordix.example', 'anthropic', 'm', 0, 0 FROM clients, generate_series(1, 3) WHERE id = '${echelon}';`);
  assert.equal((await seo('POST', `/api/clients/${echelon}/site/ai/write`, {})).status, 429, 'five runs an hour');
  assert.throws(() => psql(cfg, `DELETE FROM site_fix_ai_runs;`), 'runs are kept');
});

test('the AI text is frozen once a fix is decided', async () => {
  const id = fixOf(await owner('GET', `/api/clients/${echelon}/site`), 'schema_home').id;
  assert.equal((await owner('POST', `/api/site-fixes/${id}`, { status: 'approved' })).status, 200);
  assert.throws(() => psql(cfg, `UPDATE site_fixes SET ai = '{"text":"changed"}' WHERE id = '${id}';`));
});

test('site approve chooses the kinds approved automatically; a specialist can’t', async () => {
  assert.equal((await seo('POST', `/api/clients/${echelon}/site/ai`, { autoApprove: ['title_short'] })).status, 403);
  const r = await owner('POST', `/api/clients/${echelon}/site/ai`, { aiDrafts: true, autoApprove: ['title_short', 'desc_missing', 'img_alt', 'not_a_kind'] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.autoApprove.sort(), ['desc_missing', 'img_alt', 'title_short']);
  assert.equal(r.data.aiDrafts, true); assert.equal(r.data.approved, 3);
  const s = await owner('GET', `/api/clients/${echelon}/site`);
  for (const k of ['title_short', 'desc_missing', 'img_alt']) { assert.equal(fixOf(s, k).status, 'approved'); assert.equal(fixOf(s, k).decidedBy, 'system:auto-approve'); }
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'site_fix_settings' AND actor = 'owner@ordix.example';`) >= 1);
});

test('the written fixes go into the page’s HTML file in a pull request', async () => {
  assert.equal((await owner('POST', `/api/clients/${echelon}/repo`, { repo: 'acme/site', branch: 'main', root: 'site', token: TOKEN })).status, 200);
  const r = await seo('POST', `/api/clients/${echelon}/site/pr`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const page = puts.find(p => p.path === 'site/index.html')!.text;
  assert.match(page, /<title>Warehouse Staffing in Phoenix \| Echelon Staffing<\/title>/);
  assert.doesNotMatch(page, /<title>Home<\/title>/);
  assert.match(page, /<meta name="description" content="Forklift drivers, pickers/);
  assert.match(page, /<img alt="Echelon staff in a Phoenix warehouse" src="\/img\/team.jpg">/);
  assert.match(page, /<img src="\/img\/logo.png" alt="Echelon logo">/, 'images with alt text are left alone');
  assert.match(page, /<script type="application\/ld\+json">[\s\S]*"EmploymentAgency"[\s\S]*<\/script>\n<\/head>/);
});

test('an audit writes new fixes when the client’s setting says so, and a failing AI is logged', async () => {
  site['/about'] = site['/about'].replace(/<meta name="description"[^>]*>/, '');
  psql(cfg, `UPDATE site_crawls SET started_at = started_at - interval '2 hours';`);
  const o = await auditNow(owner, echelon);
  const d = o.data.fixes.find((f: { key: string; url: string }) => f.key === 'desc_missing' && /about$/.test(f.url));
  assert.ok(d?.ai?.text, 'written after the audit');
  assert.equal(d.status, 'approved', 'and approved automatically');
  assert.equal((await owner('GET', `/api/clients/${echelon}/site/ai`)).data.runs[0].by, 'system:ai-fixes');

  failAi = true;
  site['/jobs'] = site['/jobs'].replace(/<meta name="description"[^>]*>/, '');
  psql(cfg, `UPDATE site_crawls SET started_at = started_at - interval '2 hours';`);
  await auditNow(owner, echelon);
  const last = (await owner('GET', `/api/clients/${echelon}/site/ai`)).data.runs[0];
  assert.equal(last.fixes, 0); assert.ok(last.error);
  failAi = false;
});
