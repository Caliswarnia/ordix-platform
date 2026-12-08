// Content Explorer (032): brand mentions from DataForSEO Content Analysis (simulated), kept once per page; the link
// check reads each page (fake sites) and finds link prospects; prospects go to Backlinks outreach; the weekly look
// makes 'mention' alerts; limits, history and who sees what.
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
import { createMentions, cleanTerm, sentimentOf, linksTo } from '../src/mentions.ts';
import { createAlerts } from '../src/alerts.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('mentions');
let server: Server, base = '';
const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const LOGIN = 'ops@ordixit.com', PASS = 'dfs-api-password-123';
const GOOD = `Basic ${Buffer.from(`${LOGIN}:${PASS}`).toString('base64')}`;
const calls: { path: string; task: any }[] = [];
let extra: any[] = [];
const item = (url: string, domain: string, title: string, conn: object, date: string | null, rank = 300) => ({ type: 'content_analysis_search', url, domain, main_domain: domain, domain_rank: rank,
  content_info: { title, snippet: `… ${title} <b>Echelon Staffing</b> …`, connotation_types: conn, date_published: date, group_date: date ?? '2026-12-01 00:00:00 +00:00' } });
const ok = (cost: number, result: unknown) => ({ status_code: 20000, status_message: 'Ok.', cost, tasks: [{ id: 't1', status_code: 20000, status_message: 'Ok.', cost, result: [result] }] });
const fake = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), auth = new Headers(init?.headers as HeadersInit).get('authorization');
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (auth !== GOOD) return json(401, { status_code: 40100, status_message: 'You are not authorized' });
  const p = u.pathname.replace(/^\/v3/, ''), task = init?.body ? JSON.parse(String(init.body))[0] : null;
  calls.push({ path: p, task });
  if (p === '/appendix/user_data') return json(200, ok(0, { login: LOGIN, money: { balance: 100 } }));
  if (p === '/content_analysis/search/live') return json(200, ok(0.02, { total_count: 4, items: [
    item('https://news.example/story', 'news.example', 'Phoenix hiring boom', { positive: 0.8, negative: 0.1, neutral: 0.1 }, '2026-12-01 10:00:00 +00:00', 500),
    item('https://blog.example/post', 'blog.example', 'Best staffing agencies', { positive: 0.3, negative: 0.2, neutral: 0.5 }, null),
    item('https://gripes.example/thread', 'gripes.example', 'Bad experience', { positive: 0.05, negative: 0.9, neutral: 0.05 }, '2026-11-20 00:00:00 +00:00'),
    item('https://echelon.example/about', 'echelon.example', 'Our own page', {}, null),
    item('javascript:alert(1)', 'bad.example', 'x', {}, null), ...extra] }));
  return json(404, { status_code: 40400, status_message: 'Not Found' });
}) as typeof fetch;
const pages: Record<string, string> = {
  'https://news.example/story': '<html><body><a href="https://www.echelon.example/jobs">Echelon</a></body></html>',
  'https://blog.example/post': '<html><body><p>Echelon Staffing is great</p><a href="https://other.example/">x</a></body></html>',
  'https://gripes.example/thread': '<html><body><a href="//echelon.example.evil.example/">nope</a></body></html>',
  'https://later.example/new': '<html><body>no links</body></html>',
};
const siteFetch = async (url: string) => {
  const u = new URL(url);
  if (u.pathname === '/robots.txt') return new Response(u.hostname === 'blocked.example' ? 'User-agent: *\nDisallow: /' : '', { status: 200 });
  const h = pages[url];
  return h ? new Response(h, { status: 200, headers: { 'content-type': 'text/html' } }) : new Response('nf', { status: 404, headers: { 'content-type': 'text/html' } });
};
const crawl = { fetchFn: siteFetch as any, delayMs: 0, checkHost: async () => true };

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
let owner: ReturnType<typeof client>, buyer: ReturnType<typeof client>, analyst: ReturnType<typeof client>, echelon = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets, marketFetch: fake, crawl });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing', domain: 'echelon.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Max Buyer', email: 'max@ordix.example', template: 'media_buyer' });
  await owner('POST', '/api/team', { fullName: 'Ana Lyst', email: 'ana@ordix.example', template: 'analyst' });
  buyer = await onboard('max@ordix.example'); analyst = await onboard('ana@ordix.example');
});
after(() => { server.close(); drop(); });

test('helpers: terms, tone, links to the domain', () => {
  assert.equal(cleanTerm('  "Echelon"\n Staffing '), 'Echelon Staffing');
  assert.equal(sentimentOf({ positive: 0.8, negative: 0.1 }), 'positive'); assert.equal(sentimentOf({ positive: 0.3, negative: 0.6 }), 'negative');
  assert.equal(sentimentOf({ positive: 0.4, negative: 0.4 }), 'neutral'); assert.equal(sentimentOf(null), null);
  assert.equal(linksTo('<a href="https://www.echelon.example/x">', 'echelon.example'), true);
  assert.equal(linksTo('<a class=x href=//jobs.echelon.example>', 'echelon.example'), true);
  assert.equal(linksTo('<a href="https://echelon.example.evil.example/">', 'echelon.example'), false);
  assert.equal(linksTo('<p>https://echelon.example</p>', 'echelon.example'), false, 'text, not a link');
});

test('search: needs DataForSEO; exact phrases, own site left out, kept once, recorded with cost; 3 a day', async () => {
  const o = (await owner('GET', `/api/clients/${echelon}/mentions`)).data;
  assert.deepEqual(o.watch, { terms: ['Echelon Staffing'], exclude: [], weekly: false }); assert.equal(o.connected, false);
  assert.equal((await owner('POST', `/api/clients/${echelon}/mentions/search`)).status, 409);
  assert.equal((await owner('POST', '/api/agency/dataforseo', { login: LOGIN, password: PASS })).status, 200);
  const s = await owner('POST', `/api/clients/${echelon}/mentions/search`);
  assert.equal(s.status, 200, JSON.stringify(s.data)); assert.deepEqual([s.data.found, s.data.added, s.data.cost], [3, 3, 0.02]);
  const t = calls.at(-1)!.task;
  assert.equal(t.keyword, '"Echelon Staffing"'); assert.equal(t.search_mode, 'one_per_domain'); assert.deepEqual(t.filters, ['main_domain', 'not_in', ['echelon.example']]);
  assert.equal((await owner('POST', `/api/clients/${echelon}/mentions/search`)).data.added, 0, 'kept once');
  const v = (await analyst('GET', `/api/clients/${echelon}/mentions`)).data;
  assert.equal(v.edit, false); assert.equal(v.counts.all, 3); assert.equal(v.counts.positive, 1); assert.equal(v.counts.negative, 1);
  const news = v.mentions.find((x: any) => x.domain === 'news.example');
  assert.equal(news.snippet, '… Phoenix hiring boom Echelon Staffing …', 'tags stripped'); assert.equal(news.rank, 500); assert.ok(news.published.startsWith('2026-12-01'));
  assert.equal(Number(v.spentThisMonth), 0.04);
  assert.equal((await owner('POST', `/api/clients/${echelon}/mentions/search`)).status, 200);
  assert.equal((await owner('POST', `/api/clients/${echelon}/mentions/search`)).status, 429);
  assert.throws(() => psql(cfg, `DELETE FROM mentions;`)); assert.throws(() => psql(cfg, `UPDATE mentions SET title = 'x';`));
});

test('who: analysts see, only Backlinks edit changes; media buyers don’t see it', async () => {
  assert.equal((await analyst('POST', `/api/clients/${echelon}/mentions/check`)).status, 403);
  assert.equal((await analyst('POST', `/api/clients/${echelon}/mentions/watch`, { terms: ['x y'] })).status, 403);
  assert.equal((await buyer('GET', `/api/clients/${echelon}/mentions`)).status, 403);
});

test('link check: reads each page once; prospects go to outreach once', async () => {
  const c = await owner('POST', `/api/clients/${echelon}/mentions/check`);
  assert.equal(c.status, 200); assert.deepEqual([c.data.checked, c.data.linked], [3, 1]);
  assert.equal((await owner('POST', `/api/clients/${echelon}/mentions/check`)).data.checked, 0);
  const o = (await owner('GET', `/api/clients/${echelon}/mentions`)).data;
  assert.deepEqual([o.counts.linked, o.counts.prospects, o.counts.unchecked], [1, 2, 0]);
  const blog = o.mentions.find((x: any) => x.domain === 'blog.example');
  assert.equal(blog.links, false);
  assert.equal((await analyst('POST', `/api/mentions/${blog.id}/outreach`)).status, 403);
  const a = await owner('POST', `/api/mentions/${blog.id}/outreach`);
  assert.equal(a.status, 200); assert.equal(a.data.added, true);
  assert.equal((await owner('POST', `/api/mentions/${blog.id}/outreach`)).data.added, false);
  const opp = query<any>(cfg, `SELECT to_json(b) FROM backlink_opportunities b WHERE domain = 'blog.example';`);
  assert.equal(opp.source, 'mention'); assert.equal(opp.url, 'https://blog.example/post'); assert.match(opp.reasons[0], /Mentions “Echelon Staffing”/);
  assert.equal((await owner('GET', `/api/clients/${echelon}/mentions`)).data.mentions.find((x: any) => x.id === blog.id).outreach, true);
});

test('watch: terms saved and checked; the weekly look alerts on new finds only', async () => {
  assert.equal((await owner('POST', `/api/clients/${echelon}/mentions/watch`, { terms: ['a', ''], exclude: [] })).status, 400);
  assert.equal((await owner('POST', `/api/clients/${echelon}/mentions/watch`, { terms: ['1 1', '2 2', '3 3', '4 4', '5 5', '6 6'] })).status, 400);
  const w = await owner('POST', `/api/clients/${echelon}/mentions/watch`, { terms: ['Echelon Staffing', 'Echelon Staffing'], exclude: ['https://www.Yelp.com/biz', 'not a domain'], weekly: true });
  assert.deepEqual(w.data, { terms: ['Echelon Staffing'], exclude: ['yelp.com'], weekly: true });
  extra = [item('https://later.example/new', 'later.example', 'New coverage', { positive: 0.9 }, '2026-12-07 00:00:00 +00:00')];
  const m = createMentions({ db: cfg, secrets, fetchFn: fake, crawl });
  assert.equal(await m.runWeekly(), 1);
  assert.deepEqual(calls.at(-1)!.task.filters, ['main_domain', 'not_in', ['echelon.example', 'yelp.com']]);
  assert.equal(await m.runWeekly(), 0, 'weekly');
  const later = query<any>(cfg, `SELECT to_json(x) FROM mentions x WHERE domain = 'later.example';`);
  assert.equal(later.via, 'watch'); assert.equal(later.links_to_client, false, 'checked by the weekly run');
  const alerts = createAlerts({ db: cfg, secrets, mailer: { enabled: false, async send() {} }, fetchFn: fake, publicUrl: 'https://app.ordixit.com' });
  assert.equal(alerts.detect(), 1, 'only the weekly find');
  const al = query<any>(cfg, `SELECT to_json(a) FROM alerts a WHERE kind = 'mention';`);
  assert.equal(al.area, 'backlinks'); assert.equal(al.good, true); assert.equal(al.title, '“Echelon Staffing” mentioned on later.example: New coverage (no link yet)');
  const p = await analyst('POST', `/api/clients/${echelon}/alerts/prefs`, { kinds: ['mention'], email: true });
  assert.deepEqual(p.data.kinds, ['mention']);
  assert.equal((await buyer('POST', `/api/clients/${echelon}/alerts/prefs`, { kinds: ['mention'], email: true })).data.kinds.length, 0);
});
