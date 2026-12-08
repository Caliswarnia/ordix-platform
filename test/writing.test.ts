// Writing help (026): topic research from Google's top 10 (simulated DataForSEO), the writing assistant's checks
// and score, related terms and questions, the on-page check of a live page on the client's own site (simulated
// site: robots.txt obeyed, other sites refused), reuse for 3 days, who may do what, nothing stored but research.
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
import { analyze, readability, topTerms, toBrief } from '../src/writing.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('writing');
let server: Server, base = '';
const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const LOGIN = 'ops@ordixit.com', PASS = 'dfs-api-password-123';
const GOOD = `Basic ${Buffer.from(`${LOGIN}:${PASS}`).toString('base64')}`;
const calls: { path: string; task: any }[] = [];
const ok = (cost: number, result: unknown) => ({ status_code: 20000, status_message: 'Ok.', cost, tasks: [{ id: 't1', status_code: 20000, status_message: 'Ok.', cost, result: [result] }] });
const SERP = { items: [
  { type: 'organic', rank_group: 2, title: 'Temp Staffing Agency Phoenix | Same-Day Workers', url: 'https://a.example/', domain: 'a.example', description: 'Light industrial and warehouse staffing with same-day workers.' },
  { type: 'organic', rank_group: 1, title: 'Phoenix Temp Staffing &amp; Warehouse Jobs', url: 'https://b.example/', domain: 'www.b.example', description: 'Warehouse staffing and light industrial jobs, same-day.' },
  { type: 'organic', rank_group: 3, title: 'Light Industrial Staffing Phoenix', url: 'https://c.example/', domain: 'c.example', description: 'Warehouse staffing, forklift operators, same-day placement.' },
  { type: 'organic', rank_group: 4, title: 'Bad', url: 'javascript:alert(1)', domain: 'x' },
  { type: 'people_also_ask', items: [{ title: 'How much do temp staffing agencies charge?' }, { title: 'Do temp agencies pay weekly?' }] },
  { type: 'related_searches', items: ['warehouse staffing phoenix', 'Light Industrial Staffing Phoenix'] },
] };
const fake = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), auth = new Headers(init?.headers as HeadersInit).get('authorization');
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (auth !== GOOD) return json(401, { status_code: 40100, status_message: 'You are not authorized' });
  const p = u.pathname.replace(/^\/v3/, ''), task = init?.body ? JSON.parse(String(init.body))[0] : null;
  calls.push({ path: p, task });
  if (p === '/appendix/user_data') return json(200, ok(0, { login: LOGIN, money: { balance: 100 } }));
  if (p === '/serp/google/organic/live/advanced') return json(200, ok(0.006, { keyword: task.keyword, ...SERP }));
  return json(404, { status_code: 40400, status_message: 'Not Found' });
}) as typeof fetch;
const body = 'We place same-day workers across Phoenix. Our temp staffing team fills warehouse staffing and light industrial roles fast. ' +
  'How much do temp staffing agencies charge? Rates depend on the role. Do temp agencies pay weekly? Yes, we pay every week. '.repeat(1) + 'Workers show up ready. '.repeat(140);
const pages: Record<string, string> = {
  '/robots.txt': 'User-agent: *\nDisallow: /private',
  '/temp-staffing': `<html><head><title>Temp Staffing in Phoenix | Echelon</title><meta name="description" content="Temp staffing in Phoenix for warehouses and light industrial work, with same-day workers.">
    <link rel="canonical" href="https://echelon.example/temp-staffing"><script type="application/ld+json">{"@type":"LocalBusiness"}</script></head>
    <body><nav>Menu words</nav><h1>Temp staffing in Phoenix</h1><h2>Warehouse staffing</h2><img src="a.jpg"><p>${body}</p><footer>Footer</footer></body></html>`,
  '/private': '<html><title>Private</title></html>',
};
const siteFetch = async (url: string) => {
  const u = new URL(url), b = pages[u.pathname];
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

test('helpers: readability, shared terms, the brief, the score', () => {
  assert.ok(readability('The cat sat. The dog ran. We all went home.').flesch > 90);
  assert.ok(readability('Notwithstanding organizational considerations, comprehensive implementation necessitates interdepartmental collaboration.').flesch < 20);
  assert.deepEqual(readability(''), { flesch: 0, grade: 0, avgSentence: 0 });
  assert.deepEqual(topTerms(['Warehouse staffing jobs', 'warehouse staffing pay', 'Warehouse staffing near me', 'temp jobs'], 'temp jobs').slice(0, 2), ['warehouse staffing', 'staffing']);
  const b = toBrief('temp staffing phoenix', 'United States', SERP);
  assert.deepEqual(b.results.map(r => [r.rank, r.domain]), [[1, 'b.example'], [2, 'a.example'], [3, 'c.example']]);
  assert.equal(b.results[0].title, 'Phoenix Temp Staffing & Warehouse Jobs');
  assert.deepEqual(b.questions, ['How much do temp staffing agencies charge?', 'Do temp agencies pay weekly?']);
  assert.deepEqual(b.related, ['warehouse staffing phoenix', 'light industrial staffing phoenix']);
  assert.ok(b.terms.includes('warehouse staffing') && b.terms.includes('same-day') && b.terms.includes('light industrial'), b.terms.join(','));
  const bad = analyze({ keyword: 'temp staffing phoenix', title: 'Home', description: '', text: 'Hello there.' }, b);
  assert.ok(bad.score < 20); assert.equal(bad.checks.find(c => c.label === 'Keyword in the title')!.ok, false);
});

test('topic research: Google’s top 10, questions, terms; reused for 3 days; SEO edit to spend', async () => {
  assert.match((await seo('POST', `/api/clients/${echelon}/writing/research`, { keyword: 'temp staffing phoenix' })).data.error, /DataForSEO API login first/);
  assert.equal((await owner('POST', '/api/agency/dataforseo', { login: LOGIN, password: PASS })).status, 200);
  assert.equal((await an('POST', `/api/clients/${echelon}/writing/research`, { keyword: 'temp staffing phoenix' })).status, 403);
  const r = await seo('POST', `/api/clients/${echelon}/writing/research`, { keyword: 'Temp Staffing Phoenix', location: 'Phoenix, Arizona, United States' });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.reused, false); assert.equal(r.data.results.length, 3);
  assert.deepEqual([calls.at(-1)!.task.keyword, calls.at(-1)!.task.location_name, calls.at(-1)!.task.depth], ['temp staffing phoenix', 'Phoenix,Arizona,United States', 10]);
  const n = calls.length;
  assert.equal((await seo('POST', `/api/clients/${echelon}/writing/research`, { keyword: 'temp staffing phoenix', location: 'Phoenix,Arizona,United States' })).data.reused, true);
  assert.equal(calls.length, n);
  const o = (await an('GET', `/api/clients/${echelon}/writing`)).data;
  assert.equal(o.edit, false); assert.equal(o.briefs.length, 1); assert.equal(o.spentThisMonth, 0.006);
});

test('writing assistant: a good draft scores high, uses the research, and nothing is stored', async () => {
  const before = query<number>(cfg, `SELECT count(*) FROM audit_log;`);
  const r = await seo('POST', `/api/clients/${echelon}/writing/check`, { keyword: 'temp staffing phoenix', location: 'Phoenix,Arizona,United States',
    title: 'Temp Staffing Phoenix | Same-Day Warehouse Workers', description: 'Temp staffing Phoenix: warehouse staffing and light industrial workers, same-day, paid weekly. Call Echelon today.',
    text: 'Temp staffing Phoenix businesses trust. ' + body });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.research, true);
  assert.ok(r.data.score >= 80, JSON.stringify(r.data.checks.filter((c: any) => !c.ok)));
  assert.ok(r.data.terms.find((t: any) => t.term === 'warehouse staffing').used);
  assert.equal(r.data.checks.find((c: any) => c.label === 'Questions people ask').ok, true);
  assert.equal(query<number>(cfg, `SELECT count(*) FROM audit_log;`), before, 'the draft isn’t stored');
  assert.equal((await seo('POST', `/api/clients/${echelon}/writing/check`, { keyword: 'temp staffing phoenix', text: '' })).status, 400);
  assert.equal((await an('POST', `/api/clients/${echelon}/writing/check`, { keyword: 'x y', text: 'abc' })).status, 403);
});

test('on-page check: the client’s own pages only, robots.txt obeyed, page facts checked', async () => {
  const r = await seo('POST', `/api/clients/${echelon}/writing/page`, { url: 'https://www.echelon.example/temp-staffing', keyword: 'temp staffing phoenix', location: 'Phoenix,Arizona,United States' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.h1, 'Temp staffing in Phoenix'); assert.deepEqual(r.data.headings, ['Warehouse staffing']);
  const c = Object.fromEntries(r.data.checks.map((x: any) => [x.label, x]));
  assert.equal(c['One main heading (H1)'].ok, true); assert.equal(c['Image alt text'].ok, false); assert.equal(c['Structured data (schema)'].detail, 'LocalBusiness');
  assert.equal(c['Keyword in the main heading (H1)'].ok, false, '“temp staffing in phoenix” isn’t the exact phrase');
  assert.match((await seo('POST', `/api/clients/${echelon}/writing/page`, { url: 'https://other.example/', keyword: 'temp staffing' })).data.error, /Only pages on echelon.example/);
  assert.match((await seo('POST', `/api/clients/${echelon}/writing/page`, { url: 'https://echelon.example/private', keyword: 'temp staffing' })).data.error, /robots.txt/);
  assert.match((await seo('POST', `/api/clients/${echelon}/writing/page`, { url: 'https://echelon.example:8443/x', keyword: 'temp staffing' })).data.error, /Only pages/);
  assert.match((await seo('POST', `/api/clients/${echelon}/writing/page`, { url: 'https://echelon.example/missing', keyword: 'temp staffing' })).data.error, /answered 404/);
  assert.equal(query<number>(cfg, `SELECT count(*) FROM market_data_pulls WHERE kind = 'serp_brief';`), 1, 'only the research is stored');
});
