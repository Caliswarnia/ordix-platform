// Web analytics (036): channel and device rules, the script, what the collector keeps and drops, the daily salt,
// the numbers the overview gives, the public /a.js and /a/e routes, and who can see and turn the script on.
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
import { channelOf, deviceOf, script, createWebStats } from '../src/webstats.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('webanalytics');
let server: Server, base = '';
const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const NOW = new Date('2026-12-08T12:00:00Z');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Safari/605.1.15';
const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148 Safari/604.1';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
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
let owner: ReturnType<typeof client>, analyst: ReturnType<typeof client>, buyer: ReturnType<typeof client>, echelon = '', key = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets, now: () => NOW, webFlushMs: 30, publicUrl: 'https://app.ordix.example' });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon', domain: 'https://www.echelon.example/' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Ana Lyst', email: 'ana@ordix.example', template: 'analyst' });
  await owner('POST', '/api/team', { fullName: 'Max Buyer', email: 'max@ordix.example', template: 'media_buyer' });
  analyst = await onboard('ana@ordix.example'); buyer = await onboard('max@ordix.example');
});
after(async () => { await new Promise(r => server.close(r)); drop(); });

test('channels, devices and the script', () => {
  const none = { source: '', medium: '' };
  assert.equal(channelOf('', 'echelon.example', none), 'direct');
  assert.equal(channelOf('google.com', 'echelon.example', none), 'search');
  assert.equal(channelOf('bing.com', 'echelon.example', none), 'search');
  assert.equal(channelOf('chatgpt.com', 'echelon.example', none), 'ai');
  assert.equal(channelOf('perplexity.ai', 'echelon.example', none), 'ai');
  assert.equal(channelOf('', 'echelon.example', { source: 'chatgpt.com', medium: '' }), 'ai');
  assert.equal(channelOf('facebook.com', 'echelon.example', none), 'social');
  assert.equal(channelOf('google.com', 'echelon.example', { source: 'google', medium: 'cpc' }), 'paid');
  assert.equal(channelOf('', 'echelon.example', { source: 'mailchimp', medium: 'email' }), 'email');
  assert.equal(channelOf('news.example', 'echelon.example', none), 'referral');
  assert.equal(channelOf('blog.echelon.example', 'echelon.example', none), 'direct');
  assert.equal(deviceOf(PHONE), 'mobile');
  assert.equal(deviceOf('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)'), 'tablet');
  assert.equal(deviceOf('Mozilla/5.0 (Linux; Android 14; SM-X200) Safari'), 'tablet');
  assert.equal(deviceOf(UA), 'desktop');
  const js = script('https://app.ordix.example/');
  assert.ok(js.includes('"https://app.ordix.example/a/e"'));
  assert.ok(js.includes('sendBeacon') && js.includes('pushState') && js.includes('data-site'));
  assert.ok(!/cookie|localStorage|sessionStorage/.test(js), 'no cookies or storage');
  assert.ok(js.length < 1500);
});

test('who can turn the script on, and who can see it', async () => {
  assert.equal((await analyst('POST', `/api/clients/${echelon}/web-analytics/enable`)).status, 403);
  assert.equal((await buyer('GET', `/api/clients/${echelon}/web-analytics`)).status, 403);
  const off = (await analyst('GET', `/api/clients/${echelon}/web-analytics`)).data;
  assert.equal(off.site, null); assert.equal(off.manage, false); assert.equal(off.domain, 'echelon.example');
  const on = await owner('POST', `/api/clients/${echelon}/web-analytics/enable`);
  assert.equal(on.status, 200); assert.match(on.data.key, /^[a-z0-9]{20}$/); assert.equal(on.data.active, true);
  key = on.data.key;
  const again = (await owner('POST', `/api/clients/${echelon}/web-analytics/enable`)).data;
  assert.equal(again.key, key, 'turning on again keeps the key');
  const seen = (await analyst('GET', `/api/clients/${echelon}/web-analytics`)).data;
  assert.deepEqual(seen.site, { key, active: true }); assert.equal(seen.firstAt, null);
  assert.equal((await owner('GET', `/api/clients/${echelon}/web-analytics`)).data.manage, true);
  assert.equal(query<number>(cfg, `SELECT to_json(count(*)) FROM audit_log WHERE entity_id = '${echelon}' AND entity = 'web_sites';`) >= 1, true);
});

test('/a.js and /a/e are public and cross-site', async () => {
  const js = await fetch(base + '/a.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type') ?? '', /javascript/);
  assert.equal(js.headers.get('access-control-allow-origin'), '*');
  assert.equal(js.headers.get('cross-origin-resource-policy'), 'cross-origin');
  assert.ok((await js.text()).includes('https://app.ordix.example/a/e'));
  const pre = await fetch(base + '/a/e', { method: 'OPTIONS' });
  assert.equal(pre.status, 202); assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  const beacon = (body: object, ua = UA) => fetch(base + '/a/e', { method: 'POST', headers: { 'content-type': 'text/plain', 'user-agent': ua }, body: JSON.stringify(body) });
  const r = await beacon({ k: key, u: 'https://www.echelon.example/jobs/?utm_source=newsletter&utm_medium=email&utm_campaign=dec', r: '' });
  assert.equal(r.status, 202);
  assert.equal((await beacon({ k: key, u: 'https://elsewhere.example/', r: '' })).status, 202, 'dropped, still 202');
  assert.equal((await beacon({ k: 'x', u: 'nonsense' })).status, 202);
  await sleep(150);
  const rows = query<{ path: string; channel: string; campaign: string }[]>(cfg, `SELECT coalesce(json_agg(json_build_object('path', path, 'channel', channel, 'campaign', campaign)), '[]') FROM web_events;`);
  assert.deepEqual(rows, [{ path: '/jobs/', channel: 'email', campaign: 'dec' }]);
  psql(cfg, `DELETE FROM web_events;`);
});

test('the collector keeps real page views on the site and counts them', () => {
  const web = createWebStats({ db: cfg, now: () => NOW });
  psql(cfg, `INSERT INTO web_salts (day, salt) VALUES ('2026-12-01', 'old');`);
  const ev = (u: string, r = '', ip = '203.0.113.1', ua = UA) => web.collect(JSON.stringify({ k: key, u, r }), ip, ua);
  assert.equal(ev('https://echelon.example/'), true);
  assert.equal(query<number>(cfg, `SELECT to_json(count(*)) FROM web_salts;`), 1, 'older salts are deleted');
  assert.equal(query<string>(cfg, `SELECT to_json(day::text) FROM web_salts;`), '2026-12-08');
  assert.equal(ev('https://echelon.example/jobs/', 'https://echelon.example/'), true);                  // same visitor, internal
  assert.equal(ev('https://echelon.example/jobs/', 'https://www.google.com/', '203.0.113.2'), true);
  assert.equal(ev('https://blog.echelon.example/post', 'https://chatgpt.com/', '203.0.113.3', PHONE), true);
  assert.equal(ev('https://echelon.example/', 'https://news.example/story', '203.0.113.4'), true);
  // dropped: other domains, lookalikes, bots, no user agent, bad keys, non-http pages, oversized bodies
  assert.equal(ev('https://evil.example/'), false);
  assert.equal(ev('https://notechelon.example/'), false);
  assert.equal(ev('https://echelon.example/', '', '203.0.113.9', 'Googlebot/2.1 (+http://www.google.com/bot.html)'), false);
  assert.equal(ev('https://echelon.example/', '', '203.0.113.9', 'HeadlessChrome/120'), false);
  assert.equal(ev('https://echelon.example/', '', '203.0.113.9', ''), false);
  assert.equal(ev('ftp://echelon.example/'), false);
  assert.equal(web.collect(JSON.stringify({ k: 'a'.repeat(20), u: 'https://echelon.example/' }), '203.0.113.9', UA), false);
  assert.equal(web.collect('not json', '203.0.113.9', UA), false);
  assert.equal(web.collect(JSON.stringify({ k: key, u: 'https://echelon.example/' + 'x'.repeat(3000) }), '203.0.113.9', UA), false);
  // 120 a minute per address
  let kept = 0; for (let i = 0; i < 130; i++) if (ev('https://echelon.example/p' + i, '', '198.51.100.7')) kept++;
  assert.equal(kept, 120);
  assert.equal(web.flush(), 125);
  assert.equal(web.flush(), 0);
  assert.equal(query<number>(cfg, `SELECT to_json(count(*)) FROM web_events WHERE referrer = 'echelon.example';`), 0, 'own pages are not referrers');
  // two events last month, to compare against
  psql(cfg, `INSERT INTO web_events (client_id, at, path, channel, device, visitor) VALUES ('${echelon}', '2026-10-20', '/', 'search', 'desktop', 1), ('${echelon}', '2026-10-21', '/', 'direct', 'desktop', 2);`);
});

test('overview numbers', async () => {
  const d = (await analyst('GET', `/api/clients/${echelon}/web-analytics`)).data;
  assert.equal(d.pageviews, 125); assert.equal(d.pageviewsPrev, 2);
  assert.equal(d.visitors, 5); assert.equal(d.visitorsPrev, 2); assert.equal(d.live, 5);
  assert.deepEqual(d.days, [{ day: '2026-12-08', visitors: 5, pageviews: 125 }]);
  const ch = Object.fromEntries(d.channels.map((c: any) => [c.channel, [c.visitors, c.visitorsPrev]]));
  assert.deepEqual(ch, { direct: [2, 1], search: [1, 1], ai: [1, 0], referral: [1, 0] });
  assert.deepEqual(d.sources.map((s: any) => s.source).sort(), ['chatgpt.com', 'google.com', 'news.example']);
  const pv = Object.fromEntries(d.pages.map((p: any) => [p.path, p.pageviews]));
  assert.equal(pv['/'], 2); assert.equal(pv['/jobs/'], 2); assert.equal(d.pages.length, 50, 'top 50 pages');
  assert.deepEqual(d.devices, { desktop: 4, mobile: 1 });
  assert.ok(d.firstAt);
});

test('turning off stops counting; a new key replaces the old one', async () => {
  const web = createWebStats({ db: cfg, now: () => NOW });
  assert.equal((await owner('POST', `/api/clients/${echelon}/web-analytics/disable`)).data.active, false);
  assert.equal(web.collect(JSON.stringify({ k: key, u: 'https://echelon.example/' }), '203.0.113.20', UA), false);
  const on = (await owner('POST', `/api/clients/${echelon}/web-analytics/enable`)).data;
  assert.equal(on.key, key);
  const rot = (await owner('POST', `/api/clients/${echelon}/web-analytics/rotate`)).data;
  assert.notEqual(rot.key, key); assert.equal(rot.active, true);
  const fresh = createWebStats({ db: cfg, now: () => NOW });
  assert.equal(fresh.collect(JSON.stringify({ k: key, u: 'https://echelon.example/' }), '203.0.113.21', UA), false);
  assert.equal(fresh.collect(JSON.stringify({ k: rot.key, u: 'https://echelon.example/' }), '203.0.113.21', UA), true);
  assert.throws(() => psql(cfg, `DELETE FROM web_sites;`), /forbid|not allowed|cannot|change/i);
});
