// Alerts (029): rank, AI Overview, map-pack and site health changes recorded once each; the weekly link watch
// (simulated DataForSEO) only for clients someone watches; digests by email (fake mailer) only for the alerts each
// person chose in areas they can see, never twice; SigV4 signing for SES; who sees what.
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
import { createAlerts, rankChange } from '../src/alerts.ts';
import { signV4, createSesMailer, type Mail } from '../src/mail.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('alerts');
let server: Server, base = '';
const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const LOGIN = 'ops@ordixit.com', PASS = 'dfs-api-password-123';
const GOOD = `Basic ${Buffer.from(`${LOGIN}:${PASS}`).toString('base64')}`;
const calls: { path: string; task: any }[] = [];
const ok = (cost: number, result: unknown) => ({ status_code: 20000, status_message: 'Ok.', cost, tasks: [{ id: 't1', status_code: 20000, status_message: 'Ok.', cost, result: [result] }] });
const fake = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), auth = new Headers(init?.headers as HeadersInit).get('authorization');
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (auth !== GOOD) return json(401, { status_code: 40100, status_message: 'You are not authorized' });
  const p = u.pathname.replace(/^\/v3/, ''), task = init?.body ? JSON.parse(String(init.body))[0] : null;
  calls.push({ path: p, task });
  if (p === '/appendix/user_data') return json(200, ok(0, { login: LOGIN, money: { balance: 100 } }));
  if (p === '/backlinks/backlinks/live') return json(200, ok(0.02, { items: [
    { domain_from: 'news.example', url_from: 'https://news.example/a', url_to: 'https://echelon.example/', domain_from_rank: 400, is_new: true, is_lost: false },
    { domain_from: 'old.example', url_from: 'https://old.example/b', url_to: 'https://echelon.example/', domain_from_rank: 120, is_lost: true, lost_date: '2026-12-07 00:00:00 +00:00' }] }));
  return json(404, { status_code: 40400, status_message: 'Not Found' });
}) as typeof fetch;
const sent: Mail[] = [];
const mailer = { enabled: true, async send(m: Mail) { if (m.to.startsWith('fail')) throw new Error('SES 400: rejected'); sent.push(m); } };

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
let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, echelon = '';
const alerts = () => createAlerts({ db: cfg, secrets, mailer, fetchFn: fake, publicUrl: 'https://app.ordixit.com' });
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets, marketFetch: fake, mailer });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon', domain: 'echelon.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@ordix.example', template: 'seo_specialist' });
  seo = await onboard('sam@ordix.example');
  // History: two days of rank checks, two map scans, one new high-severity site issue.
  psql(cfg, `INSERT INTO tracked_keywords (id, agency_id, client_id, keyword, added_by) SELECT k.id, c.agency_id, c.id, k.kw, 't' FROM clients c,
      (VALUES ('00000000-0000-0000-0000-000000000001'::uuid, 'temp agency'), ('00000000-0000-0000-0000-000000000002'::uuid, 'forklift jobs'), ('00000000-0000-0000-0000-000000000003'::uuid, 'steady one')) k(id, kw) WHERE c.id = '${echelon}';
    INSERT INTO keyword_ranks (tracked_id, checked_on, position, ai_cited, ai_mode_cited) VALUES
      ('00000000-0000-0000-0000-000000000001', current_date - 1, 12, false, null), ('00000000-0000-0000-0000-000000000001', current_date, 8, true, true),
      ('00000000-0000-0000-0000-000000000002', current_date - 1, 2, null, null), ('00000000-0000-0000-0000-000000000002', current_date, NULL, null, null),
      ('00000000-0000-0000-0000-000000000003', current_date - 1, 30, null, true), ('00000000-0000-0000-0000-000000000003', current_date, 31, null, false);
    INSERT INTO local_keywords (id, agency_id, client_id, keyword, added_by) SELECT '00000000-0000-0000-0000-00000000000a', agency_id, id, 'staffing', 't' FROM clients WHERE id = '${echelon}';
    INSERT INTO local_scans (keyword_id, scanned_at, scanned_by, grid, spacing_km, points, avg_rank, found, top3) VALUES
      ('00000000-0000-0000-0000-00000000000a', now() - interval '7 days', 't', 3, 1, '[1,2,3,4,5,6,7,8,9]', 9, 9, 1),
      ('00000000-0000-0000-0000-00000000000a', now(), 't', 3, 1, '[1,2,3,4,5,6,7,8,9]', 4, 9, 5);
    INSERT INTO site_crawls (id, agency_id, client_id, domain, role, started_by, purpose) SELECT '00000000-0000-0000-0000-0000000000c1', agency_id, id, 'echelon.example', 'client', 't', 'audit' FROM clients WHERE id = '${echelon}';
    INSERT INTO site_fixes (agency_id, client_id, crawl_id, check_key, severity, title, detail, fingerprint) SELECT agency_id, id, '00000000-0000-0000-0000-0000000000c1', 'noindex', 'high', 'Home page is noindex', 'x', 'f1' FROM clients WHERE id = '${echelon}';`);
});
after(() => { server.close(); drop(); });

test('helpers: which moves alert; SigV4 headers; mail off without settings', async () => {
  assert.deepEqual(rankChange(12, 8), { alert: true, good: true });
  assert.deepEqual(rankChange(2, null), { alert: true, good: false });
  assert.equal(rankChange(30, 31).alert, false); assert.equal(rankChange(4, 5).alert, false); assert.equal(rankChange(3, 4).alert, true, 'left the top 3');
  assert.equal(rankChange(40, 60).alert, false, 'outside the top 20'); assert.equal(rankChange(null, null).alert, false);
  const h = signV4({ method: 'POST', host: 'email.us-east-1.amazonaws.com', path: '/v2/email/outbound-emails', body: '{}', region: 'us-east-1', service: 'ses',
    accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', now: new Date('2026-12-08T12:00:00Z') });
  assert.equal(h['x-amz-date'], '20261208T120000Z');
  assert.match(h.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261208\/us-east-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  assert.equal(createSesMailer(null).enabled, false);
  let req: any; const ses = createSesMailer({ region: 'us-east-1', accessKeyId: 'AK', secretAccessKey: 'SK', from: 'alerts@ordixit.com' }, (async (u: any, i: any) => { req = { u, i }; return new Response('{}', { status: 200 }); }) as typeof fetch);
  await ses.send({ to: 'a@b.example', subject: 'Hi\r\nBcc: x', text: 't', html: '<b>h</b>', fromName: 'Echelon "Agency"', replyTo: 'hello@echelon.example' });
  const b = JSON.parse(req.i.body);
  assert.equal(req.u, 'https://email.us-east-1.amazonaws.com/v2/email/outbound-emails');
  assert.equal(b.FromEmailAddress, '"Echelon  Agency" <alerts@ordixit.com>'); assert.equal(b.Content.Simple.Subject.Data, 'Hi  Bcc: x'); assert.deepEqual(b.ReplyToAddresses, ['hello@echelon.example']);
});

test('detection: each change recorded once; analysts see only their areas', async () => {
  const a = alerts();
  assert.equal(a.detect(), 6, 'an AI Mode change counts only when both checks asked AI Mode');
  assert.equal(a.detect(), 0, 'never twice');
  const o = (await seo('GET', `/api/clients/${echelon}/alerts`)).data;
  const titles = o.alerts.map((x: any) => x.title).sort();
  assert.deepEqual(titles, ['Google’s AI Overview for “temp agency” now cites the site', 'Map pack for “staffing”: top 3 at 5 of 9 points (was 1), average 4 (was 9)',
    'Google AI Mode for “steady one” no longer cites the site', 'New site issue: Home page is noindex', '“forklift jobs” fell from #2 to not in the top 100', '“temp agency” rose from #12 to #8'].sort().filter(t => o.kinds.includes('site') || !t.startsWith('New site')));
  assert.equal(o.mail, true); assert.equal(o.prefs, null);
  assert.throws(() => psql(cfg, `DELETE FROM alerts;`));
});

test('preferences: own only, only areas the person can see; digests once, by kind, failures recorded', async () => {
  const o = (await seo('GET', `/api/clients/${echelon}/alerts`)).data;
  const p = await seo('POST', `/api/clients/${echelon}/alerts/prefs`, { kinds: ['rank', 'ai', 'links', 'site', 'bogus'], email: true });
  assert.equal(p.status, 200); assert.deepEqual(p.data.kinds, ['rank', 'ai', 'links', 'site'].filter(k => o.kinds.includes(k)));
  assert.equal((await owner('POST', `/api/clients/${echelon}/alerts/prefs`, { kinds: ['local'], email: true })).status, 200);
  const a = alerts();
  assert.equal(await a.deliver(), 2);
  const sam = sent.find(m => m.to === 'sam@ordix.example')!, pat = sent.find(m => m.to === 'owner@ordix.example')!;
  assert.match(sam.text, /rose from #12 to #8/); assert.doesNotMatch(sam.text, /Map pack/); assert.equal(sam.fromName, 'Ordix');
  assert.match(sam.text, new RegExp(`https://app.ordixit.com/\\?client=${echelon}&tab=alerts`));
  assert.match(pat.text, /Map pack/); assert.doesNotMatch(pat.text, /rose from/);
  assert.equal(await a.deliver(), 0, 'nothing new');
  psql(cfg, `UPDATE people SET email = 'fail-sam@ordix.example' WHERE email = 'sam@ordix.example';
    INSERT INTO keyword_ranks (tracked_id, checked_on, position) VALUES ('00000000-0000-0000-0000-000000000003', current_date + 1, 5);`);
  assert.equal(a.detect(), 1);
  assert.equal(await a.deliver(), 0);
  assert.equal(query<string>(cfg, `SELECT to_json(error) FROM alert_emails WHERE status = 'failed';`), 'SES 400: rejected');
  psql(cfg, `UPDATE people SET email = 'sam@ordix.example' WHERE email = 'fail-sam@ordix.example';`);
  assert.equal(await a.deliver(), 1, 'retried after a failure'); assert.match(sent.at(-1)!.text, /steady one/);
});

test('link watch: weekly, only when someone watches links, recorded with its cost', async () => {
  const a = alerts();
  assert.equal(await a.watchLinks(), 0, 'no DataForSEO login yet');
  assert.equal((await owner('POST', '/api/agency/dataforseo', { login: LOGIN, password: PASS })).status, 200);
  psql(cfg, `UPDATE alert_prefs SET kinds = '{rank}';`);
  assert.equal(await a.watchLinks(), 0, 'nobody watches links');
  psql(cfg, `UPDATE alert_prefs SET kinds = '{rank,links}' WHERE membership_id = (SELECT m.id FROM memberships m JOIN people p ON p.id = m.person_id WHERE p.email = 'owner@ordix.example');`);
  assert.equal(await a.watchLinks(), 1);
  assert.deepEqual(calls.at(-1)!.task.filters[1], 'or'); assert.equal(calls.at(-1)!.task.target, 'echelon.example');
  const al = query<any>(cfg, `SELECT to_json(a) FROM alerts a WHERE kind = 'links';`);
  assert.equal(al.title, '1 new and 1 lost linking sites this week'); assert.equal(al.detail.gained[0].from, 'news.example');
  assert.equal(await a.watchLinks(), 0, 'weekly');
  assert.equal(query<number>(cfg, `SELECT to_json(cost_usd) FROM market_data_pulls WHERE kind = 'link_watch';`), 0.02);
  assert.equal(await a.deliver(), 1); assert.match(sent.at(-1)!.text, /New and lost backlinks/);
});
