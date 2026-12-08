// Server log analysis (045): combined and JSON log lines, bots by user agent, fake Googlebots caught by DNS, Googlebot's
// crawl, errors and audited pages it skipped, only totals stored (no IPs), and who may analyse or see it.
import { parseLine, botOf, analyze } from '../src/logs.ts';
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
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('logs');
let server: Server, base = '';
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
let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, other: ReturnType<typeof client>;
let echelon = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64)), logVerify: async (ip: string, domains: string[]) => ip.startsWith('66.249.') && domains.includes('googlebot.com') });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon', domain: 'echelon.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@ordix.example', template: 'seo_specialist' });
  seo = await onboard('sam@ordix.example');
});
after(() => { server.close(); drop(); });

const G = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const line = (ip: string, day: string, path: string, status: number, ua: string) => `${ip} - - [${day}/Dec/2026:10:00:00 +0000] "GET ${path} HTTP/1.1" ${status} 512 "-" "${ua}"`;
const LOG = [
  line('66.249.66.1', '01', '/', 200, G), line('66.249.66.1', '01', '/services?x=1', 200, G), line('66.249.66.2', '02', '/old-page', 404, G), line('66.249.66.2', '02', '/old-page', 404, G),
  line('6.6.6.6', '02', '/wp-login.php', 404, G),
  line('20.1.1.1', '02', '/', 301, 'Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)'), line('20.1.1.2', '02', '/about', 200, 'Mozilla/5.0 AppleWebKit (KHTML, like Gecko; compatible; ClaudeBot/1.0)'),
  line('5.5.5.5', '02', '/', 200, 'Mozilla/5.0 (compatible; AhrefsBot/7.0)'), line('9.9.9.9', '02', '/', 200, 'Mozilla/5.0 (Macintosh) Safari/605'), line('9.9.9.9', '02', '/x', 500, 'python-requests/2.31'),
  'garbage line', '',
  JSON.stringify({ ClientIP: '66.249.66.3', ClientRequestURI: '/contact', EdgeResponseStatus: 200, ClientRequestUserAgent: G, EdgeStartTimestamp: Date.parse('2026-12-03T09:00:00Z') * 1e6 }),
].join('\n');

test('log lines in both formats, and bots by user agent', () => {
  assert.deepEqual(parseLine(line('1.2.3.4', '05', '/a/b?q=1#x', 304, 'UA')), { ip: '1.2.3.4', at: new Date('2026-12-05T10:00:00Z'), path: '/a/b', status: 304, ua: 'UA' });
  assert.deepEqual(parseLine('{"ip":"1.1.1.1","url":"https://e.example/p?z","status":503,"user_agent":"x","time":"2026-12-01T00:00:00Z"}'), { ip: '1.1.1.1', at: new Date('2026-12-01T00:00:00Z'), path: '/p', status: 503, ua: 'x' });
  assert.equal(parseLine('127.0.0.1 - - [01/Dec/2026:10:00:00 +0000] "-" 400 0'), null);
  assert.equal(parseLine('{"bad json'), null);
  assert.equal(botOf(G)!.name, 'Googlebot'); assert.equal(botOf('OAI-SearchBot/1.0')!.kind, 'ai'); assert.equal(botOf('curl/8.1')!.name, 'Other bots'); assert.equal(botOf('Mozilla/5.0 Firefox/120'), null);
});

test('totals: bots, fake Googlebots, Googlebot errors and audited pages it skipped', async () => {
  const s = await analyze(LOG, { audited: ['/', '/services/', '/contact', '/team'], verify: async ip => ip.startsWith('66.249.') });
  assert.equal(s.lines, 12); assert.equal(s.parsed, 11); assert.equal(s.people, 1);
  assert.equal(s.from, '2026-12-01T10:00:00.000Z'); assert.equal(s.to, '2026-12-03T09:00:00.000Z');
  const g = s.bots.find(b => b.name === 'Googlebot')!;
  assert.deepEqual([g.hits, g.pages, g.statuses['4xx'], g.verified], [6, 5, 3, { checked: 4, real: 3, fakeHits: 1 }]);
  assert.deepEqual(s.bots.map(b => b.name).sort(), ['AhrefsBot', 'ClaudeBot (Anthropic)', 'GPTBot (OpenAI)', 'Googlebot', 'Other bots']);
  assert.deepEqual(s.googlebot.errors, [{ path: '/old-page', status: 404, hits: 2 }, { path: '/wp-login.php', status: 404, hits: 1 }]);
  assert.deepEqual(s.googlebot.notCrawled, ['/team']); assert.equal(s.googlebot.notCrawledCount, 1);
  assert.deepEqual(s.days.map(d => [d.day, d.google, d.ai]), [['2026-12-01', 2, 0], ['2026-12-02', 3, 2], ['2026-12-03', 1, 0]]);
  assert.ok(!JSON.stringify(s).includes('66.249'), 'no addresses kept');
  await assert.rejects(analyze('nonsense\nmore nonsense', { audited: [], verify: async () => true }), /aren’t a web server access log/);
});

test('over HTTP: site edit analyses, site view sees, 10 a day, nothing stored but totals', async () => {
  psql(cfg, `INSERT INTO site_crawls (agency_id, client_id, domain, role, started_by, purpose, finished_at) SELECT agency_id, id, 'echelon.example', 'client', 't', 'audit', now() FROM clients WHERE id = '${echelon}';
    INSERT INTO crawl_pages (crawl_id, agency_id, client_id, url, status, ms) SELECT s.id, s.agency_id, s.client_id, u, 200, 100 FROM site_crawls s, unnest(ARRAY['https://echelon.example/', 'https://echelon.example/services', 'https://echelon.example/team']) u WHERE s.client_id = '${echelon}';`);
  const r = await seo('POST', `/api/clients/${echelon}/logs`, { text: LOG, name: 'December' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.name, 'December'); assert.deepEqual(r.data.googlebot.notCrawled, ['/team']); assert.equal(r.data.googlebot.auditedPages, 3);
  assert.equal(r.data.bots.find((b: any) => b.name === 'Googlebot').verified.fakeHits, 1);
  const stored = query<string>(cfg, `SELECT to_json(summary::text) FROM log_analyses;`);
  assert.ok(!stored.includes('66.249') && !stored.includes('6.6.6.6') && !stored.includes('Safari'));
  assert.equal((await seo('POST', `/api/clients/${echelon}/logs`, { text: '' })).status, 400);
  const ov = (await owner('GET', `/api/clients/${echelon}/logs`)).data;
  assert.equal(ov.latest.id, r.data.id); assert.equal(ov.analyses.length, 1);
  await owner('POST', '/api/team', { fullName: 'Vic Viewer', email: 'vic@echelon.example', template: 'client_viewer', clientId: echelon });
  const viewer = await onboard('vic@echelon.example');
  assert.equal((await viewer('GET', `/api/clients/${echelon}/logs`)).status, 403);
  assert.equal((await viewer('GET', `/api/log-analyses/${r.data.id}`)).status, 404);
  for (let i = 0; i < 9; i++) assert.equal((await seo('POST', `/api/clients/${echelon}/logs`, { text: LOG })).status, 200);
  assert.match((await seo('POST', `/api/clients/${echelon}/logs`, { text: LOG })).data.error, /10 log analyses/);
  assert.throws(() => psql(cfg, `DELETE FROM log_analyses;`));
});
