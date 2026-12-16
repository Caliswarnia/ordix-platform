// Reports (031): white-label PDFs made from the data on hand, downloaded or emailed as attachments (fake mailer);
// schedules (at most 5 active, lowercase emails) that the hourly job runs once each; who may see and make what.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppServer } from '../src/server.ts';
import { LocalEncryptedStore } from '../src/secrets.ts';
import { createAgency } from '../src/access.ts';
import { issueTemporaryPassword, totp, fromBase32 } from '../src/auth.ts';
import { periodFor, nextRun } from '../src/reports.ts';
import { mime, type Mail } from '../src/mail.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('reports');
let server: Server, base = '';
const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const sent: Mail[] = [];
const mailer = { enabled: true, async send(m: Mail) { if (m.to.startsWith('fail')) throw new Error('SES 400: rejected'); sent.push(m); } };
let clock = new Date('2026-12-08T12:00:00Z');

function client() {
  let cookie = '';
  return async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-requested-with': 'ordix', cookie }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    const ct = r.headers.get('content-type') ?? '';
    return { status: r.status, headers: r.headers, data: ct.includes('json') ? await r.json() as any : ct.includes('pdf') ? Buffer.from(await r.arrayBuffer()) : await r.text() };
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
let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, echelon = '', other = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets, mailer, now: () => clock });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon', domain: 'echelon.example' })).data.id;
  other = (await owner('POST', '/api/clients', { name: 'Other Co', domain: 'other.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@ordix.example', template: 'seo_specialist' });
  seo = await onboard('sam@ordix.example');
  psql(cfg, `INSERT INTO tracked_keywords (id, agency_id, client_id, keyword, added_by) SELECT '00000000-0000-0000-0000-000000000001', agency_id, id, 'temp agency', 't' FROM clients WHERE id = '${echelon}';
    INSERT INTO keyword_ranks (tracked_id, checked_on, position, ai_mode_cited) VALUES ('00000000-0000-0000-0000-000000000001', current_date - 20, 12, true), ('00000000-0000-0000-0000-000000000001', current_date, 4, null);`);
});
after(() => { server.close(); drop(); });

test('helpers: periods, next runs, MIME with an attachment', () => {
  const now = new Date('2026-12-08T12:00:00Z');
  assert.deepEqual([periodFor('last_month', now).start, periodFor('last_month', now).end], ['2026-11-01', '2026-11-30']);
  assert.equal(periodFor('last_7', now).end, '2026-12-07');
  assert.equal(nextRun('weekly', now).toISOString(), '2026-12-14T13:00:00.000Z');
  assert.equal(nextRun('monthly', now).toISOString(), '2027-01-01T13:00:00.000Z');
  const raw = mime('"Ordix" <reports@ordixit.com>', { to: 'a@b.example', subject: 'Report\r\nBcc: x', text: 'hi', html: '<b>hi</b>', attachments: [{ name: 'r.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4') }] }, 'BND');
  assert.match(raw, /^From: "Ordix" <reports@ordixit.com>\r?\nTo: a@b.example/);
  assert.doesNotMatch(raw, /\nBcc:/);
  assert.match(raw, /Content-Type: application\/pdf; name="r.pdf"/);
  assert.ok(raw.includes(Buffer.from('%PDF-1.4').toString('base64')));
  assert.match(raw, /--BND--\s*$/);
});

test('make: a parseable branded PDF, downloadable by viewers, emailed as an attachment', async () => {
  const r = await owner('POST', `/api/clients/${echelon}/reports`, { sections: ['keywords', 'search', 'site', 'bogus'], period: 'last_30', note: 'Good month.', recipients: ['Client@Echelon.example'] });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.sent, 1);
  const m = sent.at(-1)!;
  assert.equal(m.to, 'client@echelon.example'); assert.equal(m.fromName, 'Ordix'); assert.match(m.text, /Good month\./);
  assert.equal(m.attachments?.length, 1); assert.equal(m.attachments![0].type, 'application/pdf');
  if (process.env.REPORT_OUT) writeFileSync(process.env.REPORT_OUT, m.attachments![0].data);   // to look at by hand
  const pdf = m.attachments![0].data.toString('latin1');
  assert.ok(pdf.startsWith('%PDF-')); assert.ok(pdf.trimEnd().endsWith('%%EOF'));
  assert.match(pdf, /Echelon/); assert.match(pdf, /temp agency/); assert.match(pdf, /Keyword rankings/);
  assert.match(pdf, /Google AI Mode cited the site for 1 of the 1 keywords/);
  // Downloads: the SEO specialist (reports view) can; the PDF bytes never come back through the overview.
  const d = await seo('GET', `/api/reports/${r.data.id}/pdf`);
  assert.equal(d.status, 200); assert.equal(d.headers.get('content-type'), 'application/pdf');
  assert.match(d.headers.get('content-disposition')!, /^attachment; filename=".+\.pdf"$/);
  assert.ok(d.data.equals(m.attachments![0].data));
  const o = (await seo('GET', `/api/clients/${echelon}/reports`)).data;
  assert.equal(o.edit, false); assert.equal(o.reports.length, 1); assert.equal(o.reports[0].sends[0].to, 'client@echelon.example');
  assert.equal(JSON.stringify(o).includes('JVBER'), false, 'no PDF in the overview');
  // View-only can't make or send; nobody else's report is reachable.
  assert.equal((await seo('POST', `/api/clients/${echelon}/reports`, { sections: ['search'] })).status, 403);
  assert.equal((await seo('POST', `/api/reports/${r.data.id}/send`, { recipients: ['x@y.example'] })).status, 403);
  assert.equal((await owner('GET', `/api/reports/00000000-0000-0000-0000-0000000000ff/pdf`)).status, 404);
  assert.equal((await client()('GET', `/api/reports/${r.data.id}/pdf`)).status, 401);
  assert.throws(() => psql(cfg, `UPDATE reports SET title = 'x';`)); assert.throws(() => psql(cfg, `DELETE FROM reports;`));
});

test('send: failures recorded, bad addresses refused', async () => {
  const id = (await owner('GET', `/api/clients/${echelon}/reports`)).data.reports[0].id;
  assert.equal((await owner('POST', `/api/reports/${id}/send`, { recipients: ['ok@x.example', 'not-an-email'] })).status, 400, 'a bad address stops the send');
  const s = await owner('POST', `/api/reports/${id}/send`, { recipients: ['fail@x.example', 'ok@x.example'] });
  assert.equal(s.status, 200); assert.deepEqual([s.data.sent, s.data.failed], [1, 1]);
  assert.equal((await owner('POST', `/api/reports/${id}/send`, { recipients: ['nope'] })).status, 400);
  assert.equal(query<number>(cfg, `SELECT to_json(count(*)) FROM report_sends WHERE status = 'failed';`), 1);
});

test('schedules: at most 5 active, edit only, the hourly job runs each once and moves it on', async () => {
  assert.equal((await seo('POST', `/api/clients/${echelon}/reports/schedules`, { name: 'x', sections: ['search'], frequency: 'weekly', recipients: [] })).status, 403);
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await owner('POST', `/api/clients/${echelon}/reports/schedules`, { name: `S${i}`, sections: ['keywords'], frequency: i ? 'monthly' : 'weekly', recipients: ['Boss@Echelon.example'], note: '' });
    assert.equal(r.status, 200, JSON.stringify(r.data)); ids.push(r.data.id);
  }
  const six = await owner('POST', `/api/clients/${echelon}/reports/schedules`, { name: 'S5', sections: ['keywords'], frequency: 'weekly', recipients: [] });
  assert.equal(six.status, 400); assert.match(six.data.error, /up to 5/);
  // Turn four off; only the weekly one stays on.
  for (const id of ids.slice(1)) assert.equal((await owner('POST', `/api/clients/${echelon}/reports/schedules`, { id, name: 'off', sections: ['keywords'], frequency: 'monthly', recipients: [], active: false })).status, 200);
  assert.equal((await owner('POST', `/api/clients/${other}/reports/schedules`, { id: ids[0], name: 'x', sections: ['search'], frequency: 'weekly', recipients: [] })).status, 404, 'another client’s schedule');
  assert.throws(() => psql(cfg, `DELETE FROM report_schedules;`));
  // Not due yet; then due on Monday 14 Dec.
  const before = sent.length;
  psql(cfg, `UPDATE report_schedules SET next_run_at = '2026-12-14T13:00:00Z' WHERE id = '${ids[0]}';`);
  const { createReports } = await import('../src/reports.ts');
  const reportsCount = () => query<number>(cfg, `SELECT to_json(count(*)) FROM reports WHERE schedule_id = '${ids[0]}';`);
  const connections = { seoData: async () => null, adsData: async () => null } as any;
  const r = createReports({ db: cfg, mailer, connections, siteScores: () => [], now: () => clock });
  assert.equal(await r.runDue(), 0);
  clock = new Date('2026-12-14T13:05:00Z');
  assert.equal(await r.runDue(), 1);
  assert.equal(await r.runDue(), 0, 'moved on to the next Monday');
  assert.equal(reportsCount(), 1);
  assert.equal(sent.length, before + 1); assert.equal(sent.at(-1)!.to, 'boss@echelon.example'); assert.equal(sent.at(-1)!.attachments!.length, 1);
  assert.equal(query<string>(cfg, `SELECT to_json(next_run_at AT TIME ZONE 'UTC') FROM report_schedules WHERE id = '${ids[0]}';`), '2026-12-21T13:00:00');
});

test('the ads section puts every connected ad channel side by side, then each channel on its own', async () => {
  psql(cfg, `UPDATE report_schedules SET sections = '{ads}', next_run_at = '2026-12-01T00:00:00Z' WHERE active;`);
  const { createReports } = await import('../src/reports.ts');
  const camp = (name: string, cost: number, conversions: number) => ({ name, cost, clicks: 100, impressions: 5000, conversions });
  const connections = {
    adsData: async () => ({ connected: true, account: 'Echelon (act_1)', through: '2026-12-13', currency: 'USD', totals: { spend: 560, clicks: 700, impressions: 70000, leads: 28, purchases: 0 }, campaigns: [{ name: 'Hiring: forklift', spend: 560, clicks: 700, leads: 28 }] }),
    googleAdsData: async () => ({ connected: true, account: 'Echelon (123-456-7890)', currency: 'USD', totals: { cost: 900, clicks: 300, impressions: 6000, conversions: 9 }, campaigns: [camp('Phoenix search', 900, 9)] }),
    microsoftAdsData: async () => ({ connected: false }),
    tiktokAdsData: async () => ({ connected: true, account: 'Echelon TikTok', error: 'Reconnect this TikTok account' }),
    linkedInAdsData: async () => { throw new Error('boom'); },
  } as any;
  const before = sent.length;
  const r = createReports({ db: cfg, mailer, connections, siteScores: () => [], now: () => new Date('2026-12-14T13:05:00Z') });
  assert.equal(await r.runDue(), 1);
  assert.equal(sent.length, before + 1);
  const pdf = sent.at(-1)!.attachments![0].data.toString('latin1');
  assert.match(pdf, /All ad channels side by side/);
  assert.match(pdf, /Meta \\\(cheapest\\\)/, "escaped parentheses in the PDF string");
  assert.match(pdf, /Google Ads ads, the last 30 days/);
  assert.match(pdf, /Phoenix search/);
  assert.match(pdf, /100\.00/, 'Google cost per conversion');
  assert.match(pdf, /Reconnect this TikTok account/);
  assert.match(pdf, /LinkedIn couldn/);
  assert.doesNotMatch(pdf, /Microsoft Advertising/, 'not connected, not listed');
});

test('the leads section counts lead form leads by form and follow-up step; the social section adds link-in-bio clicks', async () => {
  psql(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, campaign, name, email, status, submitted_at, replied_at)
      SELECT agency_id, id, 'r-' || g, 'Forklift applicants', 'Forklift hiring', 'Secret Person ' || g, 'secret' || g || '@example.com',
        (ARRAY['new','contacted','qualified','qualified'])[g], '2026-12-01T15:00:00Z', CASE WHEN g < 3 THEN now() END FROM clients, generate_series(1, 4) g WHERE id = '${echelon}';
    INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, submitted_at) SELECT agency_id, id, 'r-old', 'Forklift applicants', 'Old', '2026-10-20T15:00:00Z' FROM clients WHERE id = '${echelon}';
    INSERT INTO bio_pages (agency_id, client_id, slug, links, updated_by) SELECT agency_id, id, 'echelon', '[{"label":"Open jobs","url":"https://x.example"}]', 't' FROM clients WHERE id = '${echelon}';
    INSERT INTO bio_clicks (page_id, client_id, day, target, label, n) SELECT id, client_id, '2026-12-02', 'l0', 'Open jobs', 7 FROM bio_pages;
    WITH p AS (INSERT INTO social_posts (agency_id, client_id, networks, message, status, published_at, created_by) SELECT agency_id, id, '{facebook}', 'Hiring', 'published', '2026-12-11T15:00:00Z', 't' FROM clients WHERE id = '${echelon}' RETURNING id, agency_id, client_id),
      k AS (INSERT INTO social_comments (post_id, network, agency_id, client_id, ext_id, author, body, commented_at, done_at, hidden_at)
        SELECT p.id, 'facebook', p.agency_id, p.client_id, x.e, 'Fan', 'Hi', '2026-12-12T15:00:00Z'::timestamptz, CASE WHEN x.done THEN now() END, CASE WHEN x.hid THEN now() END
        FROM p, (VALUES ('rc1', false, false), ('rc2', true, false), ('rc3', false, false), ('rc4', false, false), ('rc5', false, true)) x(e, done, hid) RETURNING id, ext_id, agency_id, client_id, commented_at)
      INSERT INTO social_replies (comment_id, agency_id, client_id, body, sent_by, sent_at) SELECT id, agency_id, client_id, 'Thanks', 't', commented_at + interval '90 minutes' FROM k WHERE ext_id = 'rc1';`);
  assert.equal((await owner('POST', `/api/clients/${echelon}/lead-goal`, { leads: 30 })).status, 200);
  const r = await owner('POST', `/api/clients/${echelon}/reports`, { sections: ['leads', 'social'], period: 'last_30', note: '', recipients: ['client@echelon.example'] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const pdf = sent.at(-1)!.attachments![0].data.toString('latin1');
  assert.match(pdf, /Leads from lead forms/);
  assert.match(pdf, /Forklift applicants/); assert.match(pdf, /Forklift hiring/);
  assert.match(pdf, /Got the automatic reply/);
  assert.match(pdf, /Monthly goal for [A-Z][a-z]+ \d{4}: 30 leads, \d+ (so far|came in) \\\(\d+%\\\)\./);
  assert.match(pdf, /Median time from a lead coming in to the team reaching them: \d+ days?/);
  assert.doesNotMatch(pdf, /Secret Person|secret\d@example/, 'no names or contact details');
  assert.match(pdf, /Link-in-bio page: 7 clicks in this period/);
  assert.doesNotMatch(pdf, /Applicants by job/, 'no job openings, no table');
  assert.match(pdf, /Comments on posts: 4 in this period, 2 answered \\\(50%\\\); replies typically went out within 1 h 30 min/, 'hidden left out; PDF strings escape parentheses');
  const sched = await owner('POST', `/api/clients/${echelon}/reports/schedules`, { name: 'Leads monthly', sections: ['leads'], frequency: 'monthly', recipients: ['client@echelon.example'], note: '', active: true });
  assert.equal(sched.status, 200, JSON.stringify(sched.data));
});

test('the leads section adds applicants by job when job ads brought leads in the period', async () => {
  psql(cfg, `INSERT INTO job_openings (agency_id, client_id, title, location, status, created_by, updated_by)
      SELECT agency_id, id, t, l, st, 't', 't' FROM clients, (VALUES ('Forklift driver', 'Phoenix, AZ', 'open'), ('Night picker', '', 'filled'), ('Receptionist', '', 'open')) v(t, l, st) WHERE id = '${echelon}';
    INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, campaign, name, status, submitted_at)
      SELECT agency_id, id, 'jb-' || g, 'Apply', (ARRAY['Job: Forklift driver, Phoenix, AZ', 'Job: Forklift driver', 'Job: Night picker', 'Job: Forklift driver'])[g], 'Applicant ' || g,
        (ARRAY['won', 'qualified', 'new', 'new'])[g], (ARRAY['2026-12-02', '2026-12-03', '2026-12-04', '2026-10-01'])[g]::timestamptz FROM clients, generate_series(1, 4) g WHERE id = '${echelon}';`);
  const r = await owner('POST', `/api/clients/${echelon}/reports`, { sections: ['leads'], period: 'last_30', note: '', recipients: ['client@echelon.example'] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const pdf = sent.at(-1)!.attachments![0].data.toString('latin1');
  assert.match(pdf, /Applicants by job/);
  assert.match(pdf, /\(Forklift driver, Phoenix, AZ\) Tj[\s\S]*?\(2\) Tj[\s\S]*?\(1\) Tj[\s\S]*?\(1\) Tj/, 'the October lead is outside the period');
  assert.match(pdf, /Night picker \\\(filled\\\)/);
  assert.doesNotMatch(pdf, /Receptionist/, 'no applicants, not listed');
  assert.doesNotMatch(pdf, /Applicant \d/, 'no names');
});

test('the social section adds job page views, Apply clicks and top sources for the period', async () => {
  psql(cfg, `INSERT INTO job_page_views (job_id, client_id, day, source, n, applies)
      SELECT j.id, j.client_id, d::date, s, n, a FROM job_openings j, (VALUES ('2026-12-02', 'facebook', 9, 2), ('2026-12-03', 'google', 4, 1), ('2026-12-03', 'direct', 2, 0),
        ('2026-12-05', 'linkedin', 1, 0), ('2026-10-01', 'indeed', 50, 9)) v(d, s, n, a) WHERE j.title = 'Forklift driver' AND j.client_id = '${echelon}';`);
  const r = await owner('POST', `/api/clients/${echelon}/reports`, { sections: ['social'], period: 'last_30', note: '', recipients: ['client@echelon.example'] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const pdf = sent.at(-1)!.attachments![0].data.toString('latin1');
  assert.match(pdf, /Job pages: visits/);
  assert.match(pdf, /\(Forklift driver, Phoenix, AZ\) Tj[\s\S]*?\(16\) Tj[\s\S]*?\(3\) Tj[\s\S]*?\(Facebook 9, Google 4, Direct 2\) Tj/, 'October (Indeed) is outside the period; top 3 sources');
  assert.doesNotMatch(pdf, /Indeed/);
});
