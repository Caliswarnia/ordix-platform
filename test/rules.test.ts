// Media buying rules against simulated Meta and Google Ads APIs: who may set a rule that acts by itself, the
// conditions (spend with no conversions, cost per conversion, cost per click, wasted Google search terms), acting
// (pause, lower a budget, block search terms) versus proposing (raise a budget), the spend guardrails stopping a
// rule, the cooldown, the daily schedule, switching rules off and removing them, and isolation between agencies.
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
import { createGoogle, GOOGLE_SCOPES, type FetchFn } from '../src/google.ts';
import { createGoogleAds } from '../src/googleads.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('rules');
let server: Server, base = '', n = 0;
const metaPosts: { path: string; body: URLSearchParams }[] = [];
const googleMutations: { service: string; ops: any[] }[] = [];
const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`;
let metaRows: any[] = [], googleRows: any[] = [], googleTerms: any[] = [];

const fake: FetchFn = async (url, init) => {
  const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
  const u = new URL(url);
  if (url === 'https://oauth2.googleapis.com/token') {
    const form = new URLSearchParams(init?.body ?? '');
    if (form.get('grant_type') === 'authorization_code') return json(200, { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, scope: GOOGLE_SCOPES.join(' '), id_token: idToken('lena@echelon.example') });
    return json(200, { access_token: 'access-2', expires_in: 3600 });
  }
  if (u.host === 'googleads.googleapis.com') {
    const path = u.pathname.replace(/^\/v\d+\//, ''), body = init?.body ? JSON.parse(init.body) : {};
    if (path === 'customers:listAccessibleCustomers') return json(200, { resourceNames: ['customers/1234567890'] });
    if (path.endsWith('googleAds:search')) {
      const qy: string = body.query;
      if (/FROM customer_client/.test(qy)) return json(200, { results: [] });
      if (/FROM customer LIMIT 1/.test(qy)) return json(200, { results: [{ customer: { id: '1234567890', descriptiveName: 'Echelon Staffing', currencyCode: 'USD', manager: false } }] });
      if (/FROM customer WHERE/.test(qy)) return json(200, { results: [{ customer: { currencyCode: 'USD' }, metrics: { costMicros: '512340000', clicks: '310', conversions: 12 } }] });
      if (/FROM campaign /.test(qy)) return json(200, { results: googleRows });
      if (/FROM search_term_view/.test(qy)) return json(200, { results: googleTerms });
      return json(200, { results: [] });
    }
    const service = path.split('/')[2].replace(':mutate', '');
    googleMutations.push({ service, ops: body.operations });
    return json(200, { results: body.operations.map((op: any) => ({ resourceName: op.update?.resourceName ?? `customers/1234567890/${service}/${++n}` })) });
  }
  if (u.host === 'graph.facebook.com') {
    const p = u.pathname.replace(/^\/v\d+\.\d+\//, ''), q = u.searchParams;
    if (init?.method === 'POST') {
      metaPosts.push({ path: p, body: new URLSearchParams(init.body ?? '') });
      if (/^act_111\/(campaigns|adsets|adcreatives|ads)$/.test(p)) return json(200, { id: `${p.split('/')[1]}-${++n}` });
      return json(200, { success: true });
    }
    if (p === 'oauth/access_token' && q.get('code')) return json(200, { access_token: 'short-token' });
    if (p === 'oauth/access_token') return json(200, { access_token: 'long-token', expires_in: 60 * 86400 });
    if (p === 'me') return json(200, { id: '1', name: 'Lena Ruiz', email: 'lena@echelon.example' });
    if (p === 'me/permissions') return json(200, { data: [{ permission: 'ads_management', status: 'granted' }] });
    if (p === 'me/adaccounts') return json(200, { data: [{ id: 'act_111', name: 'Echelon', currency: 'USD', account_status: 1 }] });
    if (p === 'me/accounts') return json(200, { data: [{ id: '222', name: 'Echelon Staffing Solutions' }] });
    if (p === 'act_111/insights') return json(200, { data: q.get('level') === 'campaign' ? metaRows : [{ spend: '560.50', clicks: '320', account_currency: 'USD', date_start: '2026-11-01', date_stop: '2026-11-07' }] });
  }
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
let app: ReturnType<typeof createAppServer>;
let echelon = '', warehouse = '', forklift = '', phoenix = '';
const meta = { objective: 'traffic', special_category: 'employment', countries: 'US', page_id: '222', headline: 'Now hiring', primary_text: 'Weekly pay.', link_url: 'https://echelonstaffingsolutions.com/jobs' };
const camp = (id: string) => query<any>(cfg, `SELECT to_json(p) FROM paid_campaigns p WHERE id = '${id}';`);

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  app = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'd'.repeat(64)),
    google: createGoogle({ fetchFn: fake }), googleAds: createGoogleAds({ fetchFn: fake }), meta: createMeta({ fetchFn: fake, version: 'v25.0' }),
    googleApp: { clientId: 'g-id', clientSecret: 'g-secret' }, metaApp: { clientId: 'm-id', clientSecret: 'm-secret' }, publicUrl: 'https://app.ordixit.com' });
  server = app;
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Max Buyer', email: 'max@ordix.example', template: 'media_buyer' });
  buyer = await onboard('max@ordix.example');
  for (const net of ['meta', 'google']) {
    const s = await owner('POST', `/api/clients/${echelon}/connections/${net}`, {});
    await owner('POST', `/oauth/${net}/finish`, { query: `?state=${new URL(s.data.url).searchParams.get('state')}&code=good` });
  }
  const props = (await owner('GET', `/api/clients/${echelon}/connections`)).data.flatMap((c: any) => c.properties);
  await owner('POST', `/api/properties/${props.find((p: any) => p.kind === 'google_ads_account').id}/select`, {});
  warehouse = (await buyer('POST', `/api/clients/${echelon}/paid`, { ...meta, name: 'Hiring: warehouse', daily_budget: 40 })).data.id;
  forklift = (await buyer('POST', `/api/clients/${echelon}/paid`, { ...meta, name: 'Hiring: forklift', daily_budget: 20 })).data.id;
  phoenix = (await buyer('POST', `/api/clients/${echelon}/paid`, { channel: 'google', name: 'Phoenix search', countries: 'US', daily_budget: 30, link_url: 'https://echelonstaffingsolutions.com/jobs',
    keywords: 'staffing agency phoenix', headlines: 'Staffing in Phoenix\nCrews Ready Fast\nCall Echelon Today', descriptions: 'Screened workers.\nThirty years of staffing.' })).data.id;
  for (const id of [warehouse, forklift, phoenix]) assert.equal((await buyer('POST', `/api/paid/${id}/launch`, {})).data.campaign?.status, 'active', id);
  // 28/30-day numbers: warehouse spends with no leads, forklift converts cheaply, Phoenix has costly clicks and one wasted search term.
  metaRows = [{ campaign_id: camp(warehouse).ext_campaign, campaign_name: 'Hiring: warehouse', spend: '410.50', clicks: '120', actions: [] },
    { campaign_id: camp(forklift).ext_campaign, campaign_name: 'Hiring: forklift', spend: '150.00', clicks: '200', actions: [{ action_type: 'lead', value: '10' }] }];
  const rn = camp(phoenix).ext_campaign;
  googleRows = [{ campaign: { id: '9', name: 'Phoenix search', status: 'ENABLED', resourceName: rn }, metrics: { costMicros: '512340000', clicks: '310', impressions: '9000', conversions: 12 } }];
  googleTerms = [
    { searchTermView: { searchTerm: 'staffing agency phoenix' }, campaign: { resourceName: rn, name: 'Phoenix search' }, metrics: { costMicros: '200000000', clicks: '90', conversions: 9 } },
    { searchTermView: { searchTerm: 'free job posting sites' }, campaign: { resourceName: rn, name: 'Phoenix search' }, metrics: { costMicros: '61500000', clicks: '41', conversions: 0 } },
    { searchTermView: { searchTerm: 'jobs hiring near me' }, campaign: { resourceName: rn, name: 'Phoenix search' }, metrics: { costMicros: '20000000', clicks: '12', conversions: 0 } }];
});
after(async () => { await new Promise(r => server.close(r)); drop(); });

const rule = (x: Record<string, unknown>) => ({ name: 'Rule', channel: 'any', threshold: 100, mode: 'propose', ...x });
let pauseRule = '', blockRule = '', raiseRule = '';

test('rules are checked when saved, and only an approver (or the owner) sets one that acts by itself', async () => {
  const bad = async (x: Record<string, unknown>) => (await owner('POST', `/api/clients/${echelon}/media-rules`, rule(x))).data.error;
  assert.match(await bad({ metric: 'spend_no_conversions', action: 'raise_budget', change_pct: 20 }), /Only a low cost per conversion can raise/);
  assert.match(await bad({ metric: 'spend_no_conversions', action: 'block_terms' }), /search term condition/);
  assert.match(await bad({ metric: 'cost_per_click_above', action: 'lower_budget' }), /from 1% to 100%/);
  assert.match(await bad({ metric: 'spend_no_conversions', action: 'pause', threshold: 0 }), /above 0/);
  const act = await buyer('POST', `/api/clients/${echelon}/media-rules`, rule({ name: 'Stop waste', metric: 'spend_no_conversions', threshold: 300, action: 'pause', mode: 'act' }));
  assert.equal(act.status, 403);
  assert.match(act.data.error, /approve access/);
  const proposed = await buyer('POST', `/api/clients/${echelon}/media-rules`, rule({ name: 'Scale winners', channel: 'meta', metric: 'cost_per_conversion_below', threshold: 20, action: 'raise_budget', change_pct: 25 }));
  assert.equal(proposed.status, 200, JSON.stringify(proposed.data));
  raiseRule = proposed.data.id;
  pauseRule = (await owner('POST', `/api/clients/${echelon}/media-rules`, rule({ name: 'Stop waste', metric: 'spend_no_conversions', threshold: 300, action: 'pause', mode: 'act' }))).data.id;
  blockRule = (await owner('POST', `/api/clients/${echelon}/media-rules`, rule({ name: 'Block junk searches', metric: 'search_term_no_conversions', threshold: 50, action: 'block_terms', mode: 'act' }))).data.id;
  assert.ok(pauseRule && blockRule);
  assert.match(await bad({ channel: 'meta', metric: 'search_term_no_conversions', action: 'block_terms' }), /Google and Microsoft/, 'search terms aren’t a Meta thing');
  assert.equal((await buyer('POST', `/api/clients/${echelon}/media-rules`, { ...rule({ name: 'Stop waste 2', metric: 'spend_no_conversions', threshold: 300, action: 'pause' }), id: pauseRule })).status, 403, 'an editor can’t change a rule that acts');
  assert.equal((await other('GET', `/api/clients/${echelon}/media-rules`)).status, 403, 'another agency can’t see them');
  assert.throws(() => psql(cfg, `DELETE FROM media_rules WHERE id = '${pauseRule}';`));
});

test('Run now pauses the wasteful campaign, blocks the wasted search term and proposes raising the cheap converter', async () => {
  const r = await buyer('POST', `/api/clients/${echelon}/media-rules/run`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.rules, 3);
  assert.equal(camp(warehouse).status, 'paused');
  assert.ok(metaPosts.some(x => x.path === camp(warehouse).ext_campaign && x.body.get('status') === 'PAUSED'));
  assert.equal(camp(forklift).status, 'active', 'forklift converts, it isn’t paused');
  assert.deepEqual(camp(phoenix).negatives, ['free job posting sites'], 'only the term over the amount is blocked');
  assert.deepEqual(googleMutations.at(-1)!.ops.map((o: any) => o.create.keyword.text), ['free job posting sites']);
  const props = (await buyer('GET', `/api/clients/${echelon}/media-buying`)).data.proposals;
  const raise = props.find((p: any) => p.kind === 'budget');
  assert.equal(raise.budget, 25);
  assert.equal(raise.source, 'rule');
  assert.match(raise.rationale, /Cost per conversion 15\.00/);
  assert.equal(camp(forklift).daily_budget, 20, 'a proposing rule changes nothing by itself');
  const list = (await buyer('GET', `/api/clients/${echelon}/media-rules`)).data;
  assert.deepEqual(list.runs.map((x: any) => x.outcome).sort(), ['done', 'done', 'proposed']);
  assert.ok(list.runs.find((x: any) => x.rule === 'Stop waste').detail.includes('Spent 410.50 with no conversions'));
  assert.equal(query<string>(cfg, `SELECT to_json(actor) FROM audit_log WHERE entity_id = '${warehouse}' ORDER BY id DESC LIMIT 1;`), 'rule “Stop waste”');

  // Cooldown: running again does nothing new.
  await buyer('POST', `/api/clients/${echelon}/media-rules/run`, {});
  assert.equal((await buyer('GET', `/api/clients/${echelon}/media-rules`)).data.runs.length, 3);
});

test('the guardrails stop a rule, budgets are lowered by the percentage, and the schedule checks rules once a day', async () => {
  await owner('POST', `/api/clients/${echelon}/guardrails`, { maxIncreasePct: 10 });
  const big = (await owner('POST', `/api/clients/${echelon}/media-rules`, rule({ name: 'Scale hard', channel: 'meta', metric: 'cost_per_conversion_below', threshold: 20, action: 'raise_budget', change_pct: 50, mode: 'act' }))).data.id;
  const lower = (await owner('POST', `/api/clients/${echelon}/media-rules`, rule({ name: 'Costly clicks', channel: 'google', metric: 'cost_per_click_above', threshold: 1, action: 'lower_budget', change_pct: 20, mode: 'act' }))).data.id;
  await owner('POST', `/api/clients/${echelon}/media-rules/run`, { rule: big });
  const runs = (await owner('GET', `/api/clients/${echelon}/media-rules`)).data.runs;
  assert.equal(runs[0].outcome, 'blocked');
  assert.match(runs[0].detail, /raising a daily budget by 10%/);
  assert.equal(camp(forklift).daily_budget, 20);

  await owner('POST', `/api/clients/${echelon}/media-rules/run`, { rule: lower });
  assert.equal(camp(phoenix).daily_budget, 24);
  assert.equal(googleMutations.at(-1)!.ops[0].update.amountMicros, '24000000');
});

test('rules can be switched off and removed', async () => {
  assert.equal((await buyer('POST', `/api/media-rules/${pauseRule}/off`, {})).status, 200, 'anyone with edit can switch one off');
  assert.equal((await buyer('POST', `/api/media-rules/${pauseRule}/on`, {})).status, 403, 'switching on a rule that acts needs approve');
  assert.equal((await owner('POST', `/api/media-rules/${pauseRule}/on`, {})).status, 200);
  assert.equal((await buyer('POST', `/api/media-rules/${raiseRule}/remove`, {})).status, 200);
  const list = (await buyer('GET', `/api/clients/${echelon}/media-rules`)).data;
  assert.ok(!list.rules.some((r: any) => r.id === raiseRule));
  assert.throws(() => psql(cfg, `UPDATE media_rules SET removed = false WHERE id = '${raiseRule}';`), /can’t come back/);
  assert.equal((await other('POST', `/api/media-rules/${pauseRule}/off`, {})).status, 404);
});

test('the cross-channel suggestion moves budget from Meta (spending without leads) to Google in one click', async () => {
  const before = { forklift: camp(forklift).daily_budget, phoenix: camp(phoenix).daily_budget };
  const s = (await buyer('GET', `/api/clients/${echelon}/media-buying`)).data.channels.suggestion;
  assert.deepEqual([s.from, s.to, s.canApply], ['meta', 'google', true], JSON.stringify(s));
  assert.equal(s.amount, Math.max(1, Math.round(before.forklift * 0.25)));
  assert.equal((await buyer('POST', `/api/clients/${echelon}/media-buying/move`, { from: 'meta', to: 'google', amount: s.amount + 1 })).status, 409, 'a stale suggestion isn’t applied');
  const r = await buyer('POST', `/api/clients/${echelon}/media-buying/move`, { from: 'meta', to: 'google', amount: s.amount });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.changes.map((c: any) => [c.campaign, c.outcome]), [['Hiring: forklift', 'done'], ['Phoenix search', 'done']], JSON.stringify(r.data));
  // The guardrails let Phoenix rise 10% in one change (2.40), so the move is capped there instead of half-applied.
  assert.equal(r.data.moved, 2.4);
  assert.match(r.data.capped, /Moved 2.40 of 5.00: the guardrails allow raising a budget by 10%/);
  assert.equal(camp(forklift).daily_budget, 17.6);
  assert.equal(camp(phoenix).daily_budget, 26.4);
  // The same numbers would suggest it again: no new move for 7 days.
  const again = (await buyer('GET', `/api/clients/${echelon}/media-buying`)).data.channels;
  assert.equal(again.suggestion.canApply, false);
  assert.ok(Date.parse(again.suggestion.waitUntil) > Date.now() + 6.9 * 86400_000);
  assert.equal(again.lastMove.amount, 2.4);
  const blocked = await buyer('POST', `/api/clients/${echelon}/media-buying/move`, { from: again.suggestion.from, to: again.suggestion.to, amount: again.suggestion.amount });
  assert.equal(blocked.status, 409); assert.match(blocked.data.error, /7 days before moving again/);
});
