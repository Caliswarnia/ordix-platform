// Paid media builder against a simulated Meta Marketing API: drafts, launch (created paused, then switched
// on), resuming after a failure, pause, the agency's approve-first setting, budget changes, isolation and audit.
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
import { createMeta } from '../src/meta.ts';
import { createGoogle, type FetchFn } from '../src/google.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('paid');
let server: Server, base = '';
const posts: { path: string; body: URLSearchParams }[] = [];
let failAdSetOnce = false, n = 0;

const fakeMeta: FetchFn = async (url, init) => {
  const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
  const u = new URL(url), p = u.pathname.replace(/^\/v\d+\.\d+\//, ''), q = u.searchParams;
  if (init?.method === 'POST') {
    const body = new URLSearchParams(init.body ?? '');
    posts.push({ path: p, body });
    if (body.get('access_token') !== 'long-token') return json(400, { error: { code: 190 } });
    if (p.endsWith('/adsets') && failAdSetOnce) { failAdSetOnce = false; return json(400, { error: { code: 100, error_user_msg: 'Daily budget is too low for this currency' } }); }
    if (/^act_111\/(campaigns|adsets|adcreatives|ads)$/.test(p)) return json(200, { id: `${p.split('/')[1]}-${++n}` });
    return json(200, { success: true });                                     // status or budget updates
  }
  if (p === 'oauth/access_token' && q.get('code')) return json(200, { access_token: 'short-token' });
  if (p === 'oauth/access_token') return json(200, { access_token: 'long-token', expires_in: 60 * 86400 });
  if (p === 'me') return json(200, { id: '1', name: 'Lena Ruiz', email: 'lena@echelon.example' });
  if (p === 'me/permissions') return json(200, { data: [{ permission: 'ads_management', status: 'granted' }] });
  if (p === 'me/adaccounts') return json(200, { data: [{ id: 'act_111', name: 'Echelon', currency: 'USD', account_status: 1 }] });
  if (p === 'me/accounts') return json(200, { data: [{ id: '222', name: 'Echelon Staffing Solutions' }] });
  return json(404, { error: { message: 'unknown' } });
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

let owner: ReturnType<typeof client>, buyer: ReturnType<typeof client>, other: ReturnType<typeof client>;
let echelon = '';
const draft = { name: 'Hiring: warehouse associates', objective: 'traffic', special_category: 'employment', countries: 'US', daily_budget: 25,
  page_id: '222', headline: 'Now hiring in Phoenix', primary_text: 'Weekly pay, flexible shifts. Apply in two minutes.',
  link_url: 'https://echelonstaffingsolutions.com/jobs', image_url: 'https://echelonstaffingsolutions.com/hero.jpg', call_to_action: 'APPLY_NOW' };

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64)),
    google: createGoogle({ fetchFn: fakeMeta }), meta: createMeta({ fetchFn: fakeMeta, version: 'v25.0' }),
    metaApp: { clientId: 'ordix-meta-app', clientSecret: 'ordix-meta-secret' }, publicUrl: 'https://app.ordixit.com' });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Max Buyer', email: 'max@ordix.example', template: 'media_buyer' });
  buyer = await onboard('max@ordix.example');
  const start = await owner('POST', `/api/clients/${echelon}/connections/meta`, {});
  await owner('POST', '/oauth/meta/finish', { query: `?state=${new URL(start.data.url).searchParams.get('state')}&code=good` });
});
after(() => { server.close(); drop(); });

test('the builder shows the ad account, the client’s Pages and the agency’s live-action mode', async () => {
  const r = await owner('GET', `/api/clients/${echelon}/paid`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.mode, 'immediate', 'live actions run at once by default');
  assert.match(r.data.adAccount.label, /Echelon/);
  assert.deepEqual(r.data.pages, [{ id: '222', label: 'Echelon Staffing Solutions' }]);
  assert.deepEqual(r.data.campaigns, []);
  assert.equal((await other('GET', `/api/clients/${echelon}/paid`)).status, 403, 'another agency can’t open it');
});

test('drafts are checked: Meta’s rules for employment ads, https links, a name', async () => {
  assert.match((await owner('POST', `/api/clients/${echelon}/paid`, { ...draft, age_min: 25 })).data.error, /18 to 65/);
  assert.match((await owner('POST', `/api/clients/${echelon}/paid`, { ...draft, link_url: 'http://x.example' })).data.error, /https/);
  assert.match((await owner('POST', `/api/clients/${echelon}/paid`, { ...draft, name: '' })).data.error, /name/);
  assert.match((await owner('POST', `/api/clients/${echelon}/paid`, { ...draft, countries: 'USA' })).data.error, /two-letter/);
});

test('launching creates the campaign paused, builds it, then switches it on; a failure resumes where it stopped', async () => {
  const d = (await buyer('POST', `/api/clients/${echelon}/paid`, draft)).data;
  assert.equal(d.status, 'draft');
  assert.deepEqual(d.countries, ['US']);

  failAdSetOnce = true;
  const first = await buyer('POST', `/api/paid/${d.id}/launch`, {});
  assert.equal(first.status, 502);
  assert.match(first.data.error, /Daily budget is too low/, 'Meta’s own message is passed on');
  let row = (await owner('GET', `/api/clients/${echelon}/paid`)).data.campaigns[0];
  assert.equal(row.status, 'failed');
  assert.ok(row.ext_campaign && !row.ext_adset);

  const again = await buyer('POST', `/api/paid/${d.id}/launch`, {});
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.waiting, false);
  row = again.data.campaign;
  assert.equal(row.status, 'active');
  assert.equal(posts.filter(x => x.path === 'act_111/campaigns').length, 1, 'the campaign isn’t created twice');
  const camp = posts.find(x => x.path === 'act_111/campaigns')!.body;
  assert.equal(camp.get('status'), 'PAUSED');
  assert.equal(camp.get('objective'), 'OUTCOME_TRAFFIC');
  assert.equal(camp.get('special_ad_categories'), '["EMPLOYMENT"]');
  const adset = posts.filter(x => x.path === 'act_111/adsets').at(-1)!.body;
  assert.equal(adset.get('daily_budget'), '2500', 'budgets go to Meta in cents');
  assert.deepEqual(JSON.parse(adset.get('targeting')!), { geo_locations: { countries: ['US'] }, age_min: 18, age_max: 65 });
  const creative = JSON.parse(posts.find(x => x.path === 'act_111/adcreatives')!.body.get('object_story_spec')!);
  assert.equal(creative.page_id, '222');
  assert.equal(creative.link_data.call_to_action.type, 'APPLY_NOW');
  assert.deepEqual(posts.at(-1), { path: row.ext_campaign, body: posts.at(-1)!.body });
  assert.equal(posts.at(-1)!.body.get('status'), 'ACTIVE', 'switched on last');

  assert.match((await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, id: d.id, headline: 'Changed' })).data.error, /Only drafts/);
  const paused = await buyer('POST', `/api/paid/${d.id}/pause`, {});
  assert.equal(paused.data.campaign.status, 'paused');
  assert.equal(posts.at(-1)!.body.get('status'), 'PAUSED');
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'paid_campaigns' AND actor = 'max@ordix.example';`) >= 5, 'every step is audited');
});

test('approve first: only the owner sets it; launches, resumes and budget changes then wait for an approver', async () => {
  assert.equal((await buyer('POST', '/api/agency/live-actions', { mode: 'approve_first' })).status, 403);
  assert.equal((await owner('POST', '/api/agency/live-actions', { mode: 'approve_first' })).status, 200);

  const d = (await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, name: 'Hiring: forklift drivers' })).data;
  const before = posts.length;
  const w = await buyer('POST', `/api/paid/${d.id}/launch`, {});
  assert.equal(w.data.waiting, true);
  assert.equal(w.data.campaign.status, 'waiting_approval');
  assert.equal(posts.length, before, 'nothing reaches Meta until approved');
  assert.equal((await buyer('POST', `/api/paid/${d.id}/approve`, {})).status, 403, 'a media buyer can’t approve their own launch');
  const ok = await owner('POST', `/api/paid/${d.id}/approve`, {});
  assert.equal(ok.data.campaign.status, 'active', JSON.stringify(ok.data));

  const b = await buyer('POST', `/api/paid/${d.id}/budget`, { dailyBudget: 60 });
  assert.equal(b.data.campaign.status, 'waiting_approval');
  const r = await owner('POST', `/api/paid/${d.id}/reject`, {});
  assert.equal(r.data.campaign.status, 'active', 'a rejected budget change leaves it running as it was');
  assert.equal(Number(r.data.campaign.daily_budget), 25);

  const p = await buyer('POST', `/api/paid/${d.id}/pause`, {});
  assert.equal(p.data.campaign.status, 'paused', 'pausing never waits');
  const own = await owner('POST', `/api/paid/${d.id}/budget`, { dailyBudget: 40 });
  assert.equal(own.data.waiting, false, 'an approver’s own change runs at once');
  assert.equal(Number(own.data.campaign.daily_budget), 40);
  assert.equal(own.data.campaign.status, 'paused');
  assert.equal(posts.at(-1)!.body.get('daily_budget'), '4000');
  await owner('POST', '/api/agency/live-actions', { mode: 'immediate' });
});

test('campaigns are never deleted and another agency can’t act on them', async () => {
  const id = (await owner('GET', `/api/clients/${echelon}/paid`)).data.campaigns[0].id;
  assert.equal((await other('POST', `/api/paid/${id}/pause`, {})).status, 404);
  assert.throws(() => psql(cfg, `DELETE FROM paid_campaigns WHERE id = '${id}';`));
});
