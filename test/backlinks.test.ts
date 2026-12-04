// Backlinks: grading, CSV imports, discovery, outreach tracking and the Avoid rule.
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
import { grade, domainsFromCsv, outreachDraft } from '../src/backlinks.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('blk');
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
let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, analyst: ReturnType<typeof client>, other: ReturnType<typeof client>, echelon = '';
before(async () => {
  createAgency(cfg, { name: 'Brightline Digital', slug: 'brightline', ownerEmail: 'dana@brightline.example', ownerName: 'Dana Ortiz' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'e'.repeat(64)) });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('dana@brightline.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelon.example', cms: 'other' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@brightline.example', template: 'seo_specialist' });
  await owner('POST', '/api/team', { fullName: 'Ana Ruiz', email: 'ana@brightline.example', template: 'analyst' });
  seo = await onboard('sam@brightline.example');
  analyst = await onboard('ana@brightline.example');
});
after(() => { server.close(); drop(); });

test('grading: spam and link-network patterns are Avoid with reasons; signals raise quality', () => {
  for (const d of ['best-seo-links.xyz', 'buy-links-now.com', 'top-casino-reviews.net', 'free-guest-post-sites.info', 'a-b-c-d.com'])
    { const g = grade(d, { industryWords: [] }); assert.equal(g.quality, 'avoid', d); assert.ok(g.reasons.length > 0); }
  assert.equal(grade('dol.gov', { industryWords: [] }).quality, 'high');
  assert.equal(grade('staffingnews.example', { industryWords: ['staffing'], competitorCount: 2 }).quality, 'high');
  assert.equal(grade('localpaper.example', { industryWords: [], citedTimes: 1 }).quality, 'medium');
  assert.equal(grade('random.example', { industryWords: [] }).quality, 'low');
});

test('CSV exports: first website in each row, de-duplicated, own site and competitors left out later', () => {
  const csv = 'Referring page URL,Domain rating,Anchor\n"https://www.trade-journal.example/article/1",54,x\nhttps://trade-journal.example/other,54,y\nchamber.example,40,z\nnot a site,1,2';
  assert.deepEqual(domainsFromCsv(csv).map(d => d.domain), ['trade-journal.example', 'chamber.example']);
});

test('outreach drafts are text to copy, never sent', () => {
  const t = outreachDraft({ client: 'Echelon', website: 'https://echelon.example', site: 'bbb.org', kind: 'directory', services: ['industrial staffing'] });
  assert.match(t, /listed in your directory/); assert.match(t, /https:\/\/echelon\.example/);
});

test('discovery, imports, outreach tracking, access and the Avoid rule', async () => {
  await owner('POST', `/api/clients/${echelon}/ai/profile`, { industry: 'Staffing', services: ['industrial staffing', 'contingency staffing'], locations: ['Ohio'] });
  await owner('POST', `/api/clients/${echelon}/competitors`, { name: 'Rival', domain: 'rival.example' });
  // An AI answer citing a trade site twice and a redirect host.
  const q = query<string>(cfg, `INSERT INTO ai_questions (agency_id, client_id, question) SELECT agency_id, id, 'best staffing agency' FROM clients WHERE id = '${echelon}' RETURNING to_json(id);`);
  psql(cfg, `INSERT INTO ai_checks (agency_id, client_id, question_id, engine, run_month, mentioned, linked, sources)
    SELECT agency_id, id, '${q}', e, date_trunc('month', now())::date, false, false, '[{"url":"https://staffing-weekly.example/x","host":"staffing-weekly.example","own":false},{"url":"https://reddit.com/r/x","host":"reddit.com","own":false}]'
    FROM clients, unnest(ARRAY['openai','perplexity']) e WHERE id = '${echelon}';`);
  assert.equal((await analyst('POST', `/api/clients/${echelon}/backlinks/discover`, {})).status, 403, 'view-only roles can’t add');
  const found = await seo('POST', `/api/clients/${echelon}/backlinks/discover`, {});
  assert.equal(found.status, 200); assert.ok(found.data.added >= 5);
  let list = (await analyst('GET', `/api/clients/${echelon}/backlinks`)).data as any[];
  assert.ok(list.some(o => o.domain === 'americanstaffing.net' && o.quality === 'high'), 'industry association for a staffing client');
  assert.ok(!list.some(o => o.domain === 'legitscript.com'), 'other industries’ entries are left out');
  assert.ok(list.some(o => o.domain === 'staffing-weekly.example' && o.source === 'ai_search' && o.quality === 'high'));
  assert.ok(!list.some(o => o.domain === 'reddit.com'));
  assert.equal((await seo('POST', `/api/clients/${echelon}/backlinks/discover`, {})).data.added, 0, 'running again adds nothing twice');

  // Two competitors' link exports: a site linking to both becomes High; a spam site is Avoid.
  const csv1 = 'url\nhttps://ohio-trade.example/members\nhttps://best-seo-links.xyz/p\nhttps://echelon.example/\nhttps://rival.example/';
  assert.equal((await seo('POST', `/api/clients/${echelon}/backlinks/import`, { csv: csv1, of: 'competitor', competitor: 'rival.example' })).data.added, 2);
  await seo('POST', `/api/clients/${echelon}/backlinks/import`, { csv: 'url\nohio-trade.example', of: 'competitor', competitor: 'other-rival.example' });
  list = (await seo('GET', `/api/clients/${echelon}/backlinks`)).data;
  const trade = list.find(o => o.domain === 'ohio-trade.example'), spam = list.find(o => o.domain === 'best-seo-links.xyz');
  assert.equal(trade.quality, 'high'); assert.deepEqual(trade.competitors.sort(), ['other-rival.example', 'rival.example']);
  assert.equal(spam.quality, 'avoid'); assert.ok(!list.some(o => o.domain === 'echelon.example' || o.domain === 'rival.example'));
  // The client's own links are recorded as won.
  await seo('POST', `/api/clients/${echelon}/backlinks/import`, { csv: 'url\nhttps://partner.example/', of: 'client' });
  assert.equal((await seo('GET', `/api/clients/${echelon}/backlinks`)).data.find((o: any) => o.domain === 'partner.example').status, 'won');

  // Outreach: drafts and statuses, history kept; Avoid sites can't be worked.
  const d = await seo('POST', `/api/backlinks/${trade.id}`, { draft: true });
  assert.equal(d.status, 200); assert.match(d.data.draft, /Echelon Staffing Solutions/);
  assert.equal((await seo('POST', `/api/backlinks/${trade.id}`, { status: 'contacted', note: 'Emailed the membership desk' })).status, 200);
  assert.equal((await seo('POST', `/api/backlinks/${spam.id}`, { status: 'contacted' })).status, 409, 'Avoid sites can’t be pursued');
  assert.equal((await seo('POST', `/api/backlinks/${spam.id}`, { status: 'skipped' })).status, 200);
  assert.equal((await analyst('POST', `/api/backlinks/${trade.id}`, { status: 'won' })).status, 403);
  assert.equal((await other('POST', `/api/backlinks/${trade.id}`, { status: 'won' })).status, 404, 'other agencies can’t see it');
  assert.equal((await other('GET', `/api/clients/${echelon}/backlinks`)).status, 404);
  assert.equal(query<number>(cfg, `SELECT count(*) FROM backlink_events WHERE opportunity_id = '${trade.id}' AND actor = 'sam@brightline.example';`), 2);
  assert.throws(() => psql(cfg, `DELETE FROM backlink_opportunities;`), /append-only/);
  assert.throws(() => psql(cfg, `UPDATE backlink_events SET note = 'x';`), /append-only/);
  assert.throws(() => psql(cfg, `UPDATE backlink_opportunities SET status = 'won' WHERE id = '${spam.id}';`), /Avoid/);
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'backlink_opportunities' AND actor = 'sam@brightline.example';`) >= 3);
});
