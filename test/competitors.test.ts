// Competitor analysis: robots.txt, page facts, proposals, the background crawl, and the approval queue.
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
import { robotsAllows, parsePage, crawlSite } from '../src/crawl.ts';
import { propose } from '../src/competitors.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('cmp');
let server: Server, base = '';
const fetched: string[] = [];
const page = (title: string, h1: string, extra = '') => `<html><head><title>${title}</title><meta name="description" content="${title} description"></head><body><h1>${h1}</h1>${extra}<p>Some words here for counting.</p></body></html>`;
const SITES: Record<string, Record<string, string>> = {
  'echelon.example': { '/robots.txt': '', '/': page('Echelon Staffing Solutions | National Staffing and Contingency Workforce Planning Experts', 'National staffing', '<a href="/healthcare/">Healthcare</a>'), '/healthcare/': page('Healthcare staffing', 'Healthcare staffing') },
  'rival-one.example': { '/robots.txt': 'User-agent: *\nDisallow: /private/', '/': page('Rival One', 'Rival One', '<a href="/shutdown/">Shutdown</a><a href="/private/x">x</a><script type="application/ld+json">{"@type":"FAQPage"}</script>'),
    '/shutdown/': page('Shutdown turnaround crews', 'Shutdown turnaround crews', '<script type="application/ld+json">{"@type":"FAQPage"}</script>'), '/private/x': page('secret', 'secret') },
  'rival-two.example': { '/robots.txt': 'User-agent: OrdixBot\nDisallow: /', '/': page('Rival Two', 'Rival Two') },
  'rival-three.example': { '/robots.txt': '', '/': page('Rival Three', 'Rival Three', '<a href="/turnaround/">t</a>'), '/turnaround/': page('Turnaround maintenance crews', 'Turnaround crews') },
};
const fakeFetch = async (url: string) => {
  fetched.push(url);
  const u = new URL(url); const body = SITES[u.hostname.replace(/^www\./, '')]?.[u.pathname];
  const headers = new Headers({ 'content-type': u.pathname.endsWith('.txt') ? 'text/plain' : 'text/html' });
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
let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, other: ReturnType<typeof client>, echelon = '';
before(async () => {
  createAgency(cfg, { name: 'Brightline Digital', slug: 'brightline', ownerEmail: 'dana@brightline.example', ownerName: 'Dana Ortiz' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'e'.repeat(64)),
    crawl: { fetchFn: fakeFetch as any, delayMs: 0, checkHost: async () => true }, autoAnalyze: true });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('dana@brightline.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelon.example', cms: 'other' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@brightline.example', template: 'seo_specialist' });
  seo = await onboard('sam@brightline.example');
});
after(() => { server.close(); drop(); });

test('robots.txt rules: our group first, longest match wins, Allow beats Disallow on a tie', () => {
  const a = robotsAllows('User-agent: *\nDisallow: /\n\nUser-agent: OrdixBot\nDisallow: /private\nAllow: /private/ok\nDisallow: /*.pdf$');
  assert.equal(a('/'), true); assert.equal(a('/private/x'), false); assert.equal(a('/private/ok/1'), true); assert.equal(a('/file.pdf'), false);
  assert.equal(robotsAllows('User-agent: *\nDisallow:')('/anything'), true);
});

test('page facts keep titles and structure, never body text', () => {
  const p = parsePage(page('A &amp; B', 'Head', '<a href="/x">x</a><a href="https://other.example/">o</a><script type="application/ld+json">[{"@type":["Organization","LocalBusiness"]}]</script>'), 'https://s.example/', 200, 12);
  assert.equal(p.title, 'A & B'); assert.equal(p.h1, 'Head'); assert.deepEqual(p.schemaTypes, ['LocalBusiness', 'Organization']); assert.equal(p.internalLinks, 1);
  assert.ok(!('text' in p));
});

test('the crawler refuses private networks and redirects off the site', async () => {
  await assert.rejects(crawlSite('echelon.example', { fetchFn: fakeFetch as any, delayMs: 0, checkHost: async () => false }), /public internet/);
  const bounce = async (url: string) => (url.endsWith('/robots.txt') || url.endsWith('/sitemap.xml'))
    ? { ok: false, status: 404, headers: new Headers(), text: async () => '' } as any
    : { ok: false, status: 302, headers: new Headers({ location: 'http://169.254.169.254/latest/meta-data/' }), text: async () => '' } as any;
  const r = await crawlSite('bounce.example', { fetchFn: bounce, delayMs: 0, checkHost: async () => true });
  assert.equal(r.pages.length, 0, 'a redirect to another host is not followed');
});

test('proposals: topics two rivals cover, schema most use, and the client’s own page fixes', () => {
  const pg = (url: string, title: string, schema: string[] = []) => ({ url, status: 200, ms: 100, title, description: 'd', h1: title, words: 300, schemaTypes: schema, internalLinks: 5 });
  const props = propose({ domain: 'me.example', name: 'Me Staffing', pages: [pg('https://me.example/', 'Me Staffing home')] },
    [{ domain: 'a.example', pages: [pg('https://a.example/t', 'Turnaround crews', ['FAQPage'])] }, { domain: 'b.example', pages: [pg('https://b.example/t', 'Turnaround planning', ['FAQPage'])] }]);
  assert.ok(props.some(p => p.kind === 'new_page' && p.title.includes('turnaround')));
  assert.ok(props.some(p => p.kind === 'schema' && p.title.includes('FAQPage')));
});

test('analysis runs in the background, obeys robots.txt and queues proposals; approval rules hold', async () => {
  assert.equal((await owner('POST', `/api/clients/${echelon}/competitors/analyze`, {})).status, 400, 'needs a confirmed competitor');
  // Adding the first competitor starts the comparison at once; the next ones arrive while it runs.
  const added = [];
  for (const d of ['rival-one.example', 'rival-two.example', 'rival-three.example']) added.push((await owner('POST', `/api/clients/${echelon}/competitors`, { name: d, domain: d })).data.analysis);
  assert.equal(added[0], 'started');
  assert.ok(added.slice(1).every(a => a === 'started' || a === 'running'), JSON.stringify(added));
  for (let i = 0; i < 50 && (await owner('GET', `/api/clients/${echelon}/competitors/analysis`)).data.running; i++) await new Promise(r => setTimeout(r, 100));
  if (added.slice(1).includes('running')) {        // the ones added mid-run weren't crawled: "Analyze now" picks them up
    psql(cfg, `UPDATE site_crawls SET started_at = now() - interval '7 hours';`);
    assert.equal((await owner('POST', `/api/clients/${echelon}/competitors/analyze`, {})).status, 200);
  }
  let d: any;
  for (let i = 0; i < 50; i++) { d = (await owner('GET', `/api/clients/${echelon}/competitors/analysis`)).data; if (!d.running) break; await new Promise(r => setTimeout(r, 100)); }
  assert.equal(d.running, false);
  assert.ok(!fetched.some(u => u.includes('/private/')), 'robots.txt Disallow obeyed');
  assert.ok(!fetched.some(u => u === 'https://rival-two.example/'), 'a site that disallows OrdixBot is not read');
  assert.equal(d.sites.find((s: any) => s.domain === 'rival-one.example').blocked, 1);
  assert.ok(d.queue.some((c: any) => c.kind === 'new_page' && /turnaround|crews/.test(c.title)), JSON.stringify(d.queue.map((c: any) => c.title)));
  assert.ok(d.queue.some((c: any) => c.kind === 'rewrite' && c.detail.includes('title is')), 'the client’s long title is flagged');
  assert.equal((await owner('POST', `/api/clients/${echelon}/competitors/analyze`, {})).status, 429, 'not again within 6 hours');

  const id = d.queue[0].id;
  assert.equal((await seo('POST', `/api/changes/${id}`, { status: 'approved' })).status, 403, 'editors can’t approve');
  assert.equal((await other('POST', `/api/changes/${id}`, { status: 'approved' })).status, 404, 'other agencies can’t even see it');
  assert.equal((await owner('POST', `/api/changes/${id}`, { status: 'done' })).status, 409, 'proposed can’t jump to done');
  assert.equal((await owner('POST', `/api/changes/${id}`, { status: 'approved' })).status, 200);
  assert.equal((await seo('POST', `/api/changes/${id}`, { status: 'done' })).status, 200, 'editors mark approved work done');
  assert.throws(() => psql(cfg, `UPDATE change_queue SET status = 'proposed' WHERE id = '${id}';`), /proposed to approved/);
  assert.throws(() => psql(cfg, `DELETE FROM change_queue;`), /append-only/);
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'change_queue' AND actor = 'dana@brightline.example';`) >= 1);
});
