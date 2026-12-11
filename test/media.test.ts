// Media buying against a simulated Meta Marketing API and Claude API: spend guardrails (who sets them, the caps
// and the most one change may raise a budget, checked again when an approval runs), pacing, paid keyword analysis,
// the AI media buyer (proposals only, checked against the guardrails, nothing sent to Meta), applying and
// dismissing proposals, Ask Ordix queueing a proposal, and isolation between agencies.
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

const { cfg, drop } = freshDb('media');
let server: Server, base = '';
const posts: { path: string; body: URLSearchParams }[] = [];
let n = 0;
const KEY = 'sk-ant-api03-' + 'm'.repeat(40);

const fakeMeta: FetchFn = async (url, init) => {
  const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
  const u = new URL(url), p = u.pathname.replace(/^\/v\d+\.\d+\//, ''), q = u.searchParams;
  if (init?.method === 'POST') {
    const body = new URLSearchParams(init.body ?? '');
    posts.push({ path: p, body });
    if (/^act_111\/(campaigns|adsets|adcreatives|ads)$/.test(p)) return json(200, { id: `${p.split('/')[1]}-${++n}` });
    return json(200, { success: true });
  }
  if (p === 'oauth/access_token' && q.get('code')) return json(200, { access_token: 'short-token' });
  if (p === 'oauth/access_token') return json(200, { access_token: 'long-token', expires_in: 60 * 86400 });
  if (p === 'me') return json(200, { id: '1', name: 'Lena Ruiz', email: 'lena@echelon.example' });
  if (p === 'me/permissions') return json(200, { data: [{ permission: 'ads_management', status: 'granted' }] });
  if (p === 'me/adaccounts') return json(200, { data: [{ id: 'act_111', name: 'Echelon', currency: 'USD', account_status: 1 }] });
  if (p === 'me/accounts') return json(200, { data: [{ id: '222', name: 'Echelon Staffing Solutions' }] });
  if (p === 'act_111/insights' && q.get('level') === 'ad') {
    const recent = q.get('sort') === 'spend_descending';
    return json(200, { data: recent
      ? [{ ad_id: '1', ad_name: 'Forklift photo', campaign_name: 'Hiring: forklift', impressions: '9000', frequency: '3.4', ctr: '0.6', spend: '120' },
         { ad_id: '2', ad_name: 'Night shift video', campaign_name: 'Hiring: warehouse', impressions: '12000', frequency: '5.6', ctr: '1.4', spend: '200' },
         { ad_id: '3', ad_name: 'Fresh carousel', campaign_name: 'Hiring: warehouse', impressions: '8000', frequency: '1.8', ctr: '1.1', spend: '90' },
         { ad_id: '4', ad_name: 'Tiny test', campaign_name: 'Hiring: warehouse', impressions: '400', frequency: '9', ctr: '0.1', spend: '5' }]
      : [{ ad_id: '1', impressions: '7000', frequency: '2.1', ctr: '1.0', spend: '100' }, { ad_id: '2', impressions: '9000', frequency: '4', ctr: '1.5', spend: '150' }] });
  }
  if (p === 'act_111/insights') return json(200, { data: q.get('level') === 'campaign' ? [{ campaign_name: 'Hiring: warehouse', spend: '410.50', clicks: '120', actions: [] }]
    : [{ spend: '410.50', impressions: '30000', clicks: '120', account_currency: 'USD', date_start: '2026-11-01', date_stop: '2026-11-07' }] });
  return json(404, { error: { message: 'unknown' } });
};

let plan: (body: any) => any = () => ({ summary: 'Nothing to do.', proposals: [] });
const claudeBodies: any[] = [];
const fakeClaude = (async (_url: string | URL | Request, init?: RequestInit) => {
  const headers = new Headers(init?.headers as HeadersInit), body = JSON.parse(String(init?.body ?? '{}'));
  claudeBodies.push(body);
  if (headers.get('x-api-key') !== KEY && headers.get('authorization') !== `Bearer ${KEY}`) return new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'bad key' } }), { status: 401, headers: { 'content-type': 'application/json' } });
  const content = body.tool_choice?.name === 'submit_plan'
    ? [{ type: 'tool_use', id: 'toolu_1', name: 'submit_plan', input: plan(body) }]
    : assistantTurn(body);
  return new Response(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content,
    stop_reason: content[0].type === 'tool_use' ? 'tool_use' : 'end_turn', stop_sequence: null,
    usage: { input_tokens: 900, output_tokens: 120 } }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
let assistantTurn: (body: any) => any[] = () => [{ type: 'text', text: 'ok' }];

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
let echelon = '', warehouse = '', forklift = '';
const draft = { name: 'Hiring: warehouse', objective: 'traffic', special_category: 'employment', countries: 'US', daily_budget: 40,
  page_id: '222', headline: 'Now hiring in Phoenix', primary_text: 'Weekly pay.', link_url: 'https://echelonstaffingsolutions.com/jobs',
  image_url: 'https://echelonstaffingsolutions.com/hero.jpg', call_to_action: 'APPLY_NOW' };

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64)),
    google: createGoogle({ fetchFn: fakeMeta }), meta: createMeta({ fetchFn: fakeMeta, version: 'v25.0' }), assistantFetch: fakeClaude,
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
  warehouse = (await buyer('POST', `/api/clients/${echelon}/paid`, draft)).data.id;
  assert.equal((await buyer('POST', `/api/paid/${warehouse}/launch`, {})).data.campaign.status, 'active');
  forklift = (await buyer('POST', `/api/clients/${echelon}/paid`, { ...draft, name: 'Hiring: forklift', daily_budget: 20 })).data.id;
  // Tracked keywords with numbers and organic ranks, as the Keywords tab would have stored them.
  psql(cfg, `INSERT INTO tracked_keywords (agency_id, client_id, keyword, volume, cpc, added_by)
    SELECT agency_id, id, k, v, c, 'seed' FROM clients, (VALUES ('staffing agency phoenix', 2400, 18.46), ('temp jobs phoenix', 1300, 2.10), ('warehouse jobs', 9900, 1.25), ('echelon staffing', 90, 0.80)) x(k, v, c)
    WHERE clients.id = '${echelon}';
    INSERT INTO keyword_ranks (tracked_id, checked_on, position) SELECT id, current_date, CASE keyword WHEN 'echelon staffing' THEN 1 WHEN 'temp jobs phoenix' THEN 7 END FROM tracked_keywords;`);
});
after(() => { server.close(); drop(); });

test('the Media buying screen: no caps yet, running budgets, 28-day spend, keyword analysis; other agencies are kept out', async () => {
  const r = await buyer('GET', `/api/clients/${echelon}/media-buying`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.guardrails, null);
  assert.equal(r.data.setGuardrails, false, 'a media buyer can’t set guardrails');
  assert.equal(r.data.pacing.dailyBudgets, 40, 'only the running campaign counts');
  assert.equal(r.data.pacing.monthlyRunRate, 1216);
  assert.equal(r.data.pacing.spend28, 410.5);
  assert.equal(r.data.aiReady, false);
  const kw = Object.fromEntries(r.data.keywords.keywords.map((k: any) => [k.keyword, k]));
  assert.equal(kw['echelon staffing'].verdict, 'ranks organically');
  assert.equal(kw['temp jobs phoenix'].verdict, 'support organic');
  assert.equal(kw['warehouse jobs'].verdict, 'paid opportunity');
  assert.equal(kw['warehouse jobs'].clicks, 396, '4% of searches');
  assert.equal(kw['warehouse jobs'].cost, 495);
  assert.equal((await other('GET', `/api/clients/${echelon}/media-buying`)).status, 403);
});

test('guardrails: only approvers set them; caps and the most one change can raise a budget stop launches and changes', async () => {
  assert.equal((await buyer('POST', `/api/clients/${echelon}/guardrails`, { dailyCap: 50 })).status, 403);
  assert.match((await owner('POST', `/api/clients/${echelon}/guardrails`, { dailyCap: 0 })).data.error, /daily cap/);
  const g = await owner('POST', `/api/clients/${echelon}/guardrails`, { dailyCap: 55, monthlyCap: 3000, maxIncreasePct: 25, alertPct: 70 });
  assert.equal(g.status, 200, JSON.stringify(g.data));
  assert.deepEqual([g.data.guardrails.dailyCap, g.data.guardrails.monthlyCap, g.data.guardrails.maxIncreasePct], [55, 3000, 25]);

  const sent = posts.length;
  const launch = await buyer('POST', `/api/paid/${forklift}/launch`, {});
  assert.equal(launch.status, 409);
  assert.match(launch.data.error, /60\.00, over the daily cap of 55\.00/);
  const big = await buyer('POST', `/api/paid/${warehouse}/budget`, { dailyBudget: 60 });
  assert.match(big.data.error, /25% in one change \(up to 50\.00/);
  assert.match((await owner('POST', `/api/paid/${warehouse}/budget`, { dailyBudget: 60 })).data.error, /25%/, 'approvers are held to it too');
  await owner('POST', `/api/clients/${echelon}/guardrails`, { dailyCap: 55, monthlyCap: 1200, maxIncreasePct: 25, alertPct: 70 });
  assert.match((await buyer('POST', `/api/paid/${warehouse}/budget`, { dailyBudget: 45 })).data.error, /monthly run rate at 1368\.00, over the monthly cap of 1200\.00/);
  await owner('POST', `/api/clients/${echelon}/guardrails`, { dailyCap: 55, monthlyCap: 3000, maxIncreasePct: 25, alertPct: 70 });
  assert.equal(posts.length, sent, 'nothing reached Meta');
  const lower = await buyer('POST', `/api/paid/${warehouse}/budget`, { dailyBudget: 35 });
  assert.equal(lower.status, 200, 'lowering is always allowed');
  assert.equal(posts.at(-1)!.body.get('daily_budget'), '3500');

  const view = (await owner('GET', `/api/clients/${echelon}/media-buying`)).data;
  assert.equal(view.pacing.dailyCapUse, 63.6);
  assert.equal(view.alert, false, '35 of 55 a day is 63.6%, under the 70% alert');
  await owner('POST', `/api/clients/${echelon}/guardrails`, { dailyCap: 55, monthlyCap: 3000, maxIncreasePct: 25, alertPct: 60 });
  assert.equal((await owner('GET', `/api/clients/${echelon}/media-buying`)).data.alert, true, 'over a 60% alert');
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'spend_guardrails' AND actor = 'owner@ordix.example';`) >= 1);
  assert.throws(() => psql(cfg, `DELETE FROM spend_guardrails;`));
});

test('an approval runs the guardrails again: a change that fit when asked is refused if the caps tightened meanwhile', async () => {
  await owner('POST', '/api/agency/live-actions', { mode: 'approve_first' });
  const w = await buyer('POST', `/api/paid/${warehouse}/budget`, { dailyBudget: 42 });
  assert.equal(w.data.waiting, true);
  await owner('POST', `/api/clients/${echelon}/guardrails`, { dailyCap: 40, monthlyCap: 3000, maxIncreasePct: 25 });   // 35 running today
  const ok = await owner('POST', `/api/paid/${warehouse}/approve`, {});
  assert.equal(ok.status, 409);
  assert.match(ok.data.error, /over the daily cap of 40\.00/);
  await owner('POST', `/api/paid/${warehouse}/reject`, {});
  await owner('POST', '/api/agency/live-actions', { mode: 'immediate' });
  await owner('POST', `/api/clients/${echelon}/guardrails`, { dailyCap: 55, monthlyCap: 3000, maxIncreasePct: 25, alertPct: 80 });
});

test('the AI media buyer: needs the agency key, sends the account data, keeps only proposals that fit, changes nothing on Meta', async () => {
  assert.match((await buyer('POST', `/api/clients/${echelon}/media-agent`, {})).data.error, /Anthropic key/);
  assert.equal((await owner('POST', '/api/assistant/key', { key: KEY })).status, 200);
  plan = () => ({ summary: 'Warehouse spends well; forklift is idle.', proposals: [
    { kind: 'budget', campaign_id: warehouse, budget: 43, keywords: [], title: 'Raise Hiring: warehouse to 43', rationale: '120 clicks for 410.50', impact: '+20% clicks' },
    { kind: 'budget', campaign_id: warehouse, budget: 80, keywords: [], title: 'Double warehouse', rationale: 'r', impact: 'i' },
    { kind: 'pause', campaign_id: forklift, budget: 0, keywords: [], title: 'Pause forklift', rationale: 'r', impact: 'i' },
    { kind: 'keywords', campaign_id: '', budget: 0, keywords: ['Warehouse Jobs Phoenix', 'night shift warehouse'], title: 'Buy warehouse searches', rationale: '9,900 searches at 1.25', impact: '~400 clicks a month' },
    { kind: 'pause', campaign_id: '00000000-0000-0000-0000-000000000001', budget: 0, keywords: [], title: 'Pause a made-up campaign', rationale: 'r', impact: 'i' },
    { kind: 'note', campaign_id: '', budget: 0, keywords: [], title: 'Add the Meta pixel', rationale: 'No conversions are tracked', impact: 'Lets Meta optimise for applications' },
  ] });
  const sent = posts.length;
  const r = await buyer('POST', `/api/clients/${echelon}/media-agent`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.proposals, 3);
  assert.deepEqual(r.data.dropped.map((d: any) => d.title), ['Double warehouse', 'Pause forklift', 'Pause a made-up campaign']);
  assert.match(r.data.dropped[0].reason, /25% in one change/);
  assert.equal(posts.length, sent, 'the agent never touches Meta');

  const body = claudeBodies.at(-1);
  assert.equal(body.tool_choice.name, 'submit_plan');
  const brief = JSON.parse(body.messages[0].content.split('\n\n').slice(1).join('\n\n'));
  assert.equal(brief.guardrails.daily_cap, 55);
  assert.equal(brief.meta_results_last_28_days.totals.spend, 410.5);
  assert.equal(brief.campaigns.length, 2);

  const view = (await buyer('GET', `/api/clients/${echelon}/media-buying`)).data;
  assert.equal(view.runs[0].summary, 'Warehouse spends well; forklift is idle.');
  const byTitle = Object.fromEntries(view.proposals.map((p: any) => [p.title, p]));
  assert.equal(byTitle['Raise Hiring: warehouse to 43'].status, 'proposed');
  assert.deepEqual(byTitle['Buy warehouse searches'].keywords, ['warehouse jobs phoenix', 'night shift warehouse']);
});

test('applying proposals runs them through the builder; notes are only dismissed; expired ones can’t be applied', async () => {
  const view = (await buyer('GET', `/api/clients/${echelon}/media-buying`)).data;
  const by = (t: string) => view.proposals.find((p: any) => p.title === t);
  assert.equal((await other('POST', `/api/proposals/${by('Raise Hiring: warehouse to 43').id}/apply`, {})).status, 404);

  const a = await buyer('POST', `/api/proposals/${by('Raise Hiring: warehouse to 43').id}/apply`, {});
  assert.equal(a.status, 200, JSON.stringify(a.data));
  assert.equal(a.data.status, 'applied');
  assert.equal(posts.at(-1)!.body.get('daily_budget'), '4300');
  assert.equal((await buyer('POST', `/api/proposals/${by('Raise Hiring: warehouse to 43').id}/apply`, {})).status, 409, 'not twice');

  const k = await buyer('POST', `/api/proposals/${by('Buy warehouse searches').id}/apply`, {});
  assert.equal(k.data.status, 'applied');
  assert.equal(query<number>(cfg, `SELECT count(*) FROM tracked_keywords WHERE keyword IN ('warehouse jobs phoenix', 'night shift warehouse');`), 2);

  assert.equal((await buyer('POST', `/api/proposals/${by('Add the Meta pixel').id}/apply`, {})).status, 409);
  assert.equal((await buyer('POST', `/api/proposals/${by('Add the Meta pixel').id}/dismiss`, {})).data.status, 'dismissed');

  const old = query<{ id: string }>(cfg, `INSERT INTO media_proposals (agency_id, client_id, kind, title, source, created_by, created_at, expires_at)
    SELECT agency_id, id, 'note', 'Old idea', 'agent', 'seed', now() - interval '4 days', now() - interval '1 day' FROM clients WHERE id = '${echelon}' RETURNING json_build_object('id', id);`);
  const ex = await buyer('POST', `/api/proposals/${old.id}/dismiss`, {});
  assert.equal(ex.status, 409);
  assert.match(ex.data.error, /expired/);
  assert.throws(() => psql(cfg, `UPDATE media_proposals SET title = 'changed';`), /only be applied/);
  assert.throws(() => psql(cfg, `DELETE FROM media_proposals;`));
});

test('Ask Ordix can queue a proposal (checked like the agent’s) but not apply it', async () => {
  const toolNames = (b: any) => (b.tools ?? []).map((t: any) => t.name);
  let step = 0;
  assistantTurn = (b) => {
    step++;
    if (step === 1) return [{ type: 'tool_use', id: 'toolu_a', name: 'propose_media_change', input: { client_id: echelon, kind: 'pause', campaign_id: warehouse, budget: 0, keywords: [], title: 'Pause warehouse for the holiday', rationale: 'Asked by the user', impact: 'Saves about 43 a day' } }];
    return [{ type: 'text', text: 'Queued it for you to apply in Media buying.' }];
  };
  const sent = posts.length;
  const r = await buyer('POST', '/api/assistant/chat', { messages: [{ role: 'user', text: 'Pause the warehouse campaign over the holiday' }], clientId: echelon });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(toolNames(claudeBodies.at(-1)).includes('propose_media_change'));
  const tr = claudeBodies.at(-1).messages.at(-1).content[0];
  assert.match(tr.content, /"queued":true/);
  assert.equal(posts.length, sent, 'nothing reached Meta');
  const p = (await buyer('GET', `/api/clients/${echelon}/media-buying`)).data.proposals.find((x: any) => x.title === 'Pause warehouse for the holiday');
  assert.equal(p.source, 'assistant');
  assert.equal(p.status, 'proposed');
  assistantTurn = () => [{ type: 'text', text: 'ok' }];
});

test('tired Meta ads: high views per person with a falling click rate, or 5+ views; small ads left out', async () => {
  assert.equal((await other('GET', `/api/clients/${echelon}/ads/fatigue`)).status, 403);
  const r = await buyer('GET', `/api/clients/${echelon}/ads/fatigue`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.ads.map((a: any) => [a.name, a.reason]), [['Night shift video', 'Seen 5.6 times each'], ['Forklift photo', 'Seen 3.4 times each; clicks down 40%']]);
  assert.equal(r.data.ads[1].ctrPrev, 1);
  const q = posts.length; await buyer('GET', `/api/clients/${echelon}/ads/fatigue`); assert.equal(posts.length, q, 'read only');
});
