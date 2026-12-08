// Keywords (023) against a simulated DataForSEO: research with volume, difficulty, CPC, intent, trend and questions;
// what the site ranks for; tracking up to 200 keywords per location and device; daily checks in Google's top 100
// kept as history; who may do what; costs recorded; paused keywords; scheduled checks skip lapsed agencies.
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
import { createKeywords, findRank, cleanLocation, cleanKeyword, serpExtras, shareOfVoice, ctrAt, aiModeCitations } from '../src/keywords.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('keywords');
let server: Server, base = '';
const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const LOGIN = 'ops@ordixit.com', PASS = 'dfs-api-password-123';
const GOOD = `Basic ${Buffer.from(`${LOGIN}:${PASS}`).toString('base64')}`;
const calls: { path: string; task: any }[] = [];
const ok = (cost: number, result: unknown) => ({ status_code: 20000, status_message: 'Ok.', cost, tasks: [{ id: 't1', status_code: 20000, status_message: 'Ok.', cost, result: [result] }] });
let position: Record<string, number | null> = { 'staffing agency phoenix': 4, 'temp jobs phoenix': 12, 'warehouse jobs': null };
const fake = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), auth = new Headers(init?.headers as HeadersInit).get('authorization');
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (auth !== GOOD) return json(401, { status_code: 40100, status_message: 'You are not authorized' });
  const p = u.pathname.replace(/^\/v3/, ''), task = init?.body ? JSON.parse(String(init.body))[0] : null;
  calls.push({ path: p, task });
  if (p === '/appendix/user_data') return json(200, ok(0, { login: LOGIN, money: { balance: 100 } }));
  if (p === '/dataforseo_labs/google/keyword_ideas/live') return json(200, ok(0.0105, { total_count: 3, items: [
    { keyword: 'Staffing Agency Phoenix', keyword_info: { search_volume: 2400, cpc: 18.456, competition: 0.61, monthly_searches: [{ search_volume: 2900 }, { search_volume: 2100 }] },
      keyword_properties: { keyword_difficulty: 41 }, search_intent_info: { main_intent: 'commercial' } },
    { keyword: 'how to find a staffing agency', keyword_info: { search_volume: 320, cpc: 3.1 }, keyword_properties: { keyword_difficulty: 12 }, search_intent_info: { main_intent: 'informational' } },
    { keyword: 'temp jobs phoenix', keyword_info: { search_volume: 1600, cpc: 2.2 }, keyword_properties: { keyword_difficulty: 70 } },
  ] }));
  if (p === '/dataforseo_labs/google/ranked_keywords/live') return json(200, ok(0.0124, { total_count: 57, metrics: { organic: { etv: 812.4 } }, items: [
    { keyword_data: { keyword: 'echelon staffing', keyword_info: { search_volume: 210, cpc: 1 } }, ranked_serp_element: { serp_item: { type: 'organic', rank_group: 1, url: 'https://echelon.example/', etv: 120.6 } } }] }));
  if (p === '/serp/google/organic/live/advanced') {
    const pos = position[task.keyword];
    const items: any[] = [{ type: 'local_pack', rank_group: 1 }, { type: 'people_also_ask', rank_group: 1 }];
    if (task.keyword === 'ai test') items.push({ type: 'ai_overview', items: [{ references: [{ domain: 'blog.echelon.example', url: 'https://blog.echelon.example/x' }] }] });
    for (let i = 1; i <= 20; i++) items.push({ type: 'organic', rank_group: i, domain: i === pos ? 'www.echelon.example' : `other${i}.example`, url: i === pos ? 'https://www.echelon.example/phoenix' : `https://other${i}.example/` });
    return json(200, ok(0.002, { keyword: task.keyword, items }));
  }
  if (p === '/serp/google/ai_mode/live/advanced') {
    if (task.keyword === 'ai mode broken') return json(200, { status_code: 20000, cost: 0, tasks: [{ status_code: 40501, status_message: 'Invalid Field', cost: 0, result: null }] });
    return json(200, ok(0.004, { keyword: task.keyword, items: [{ type: 'ai_overview', markdown: 'answer', references: [{ domain: 'other1.example', url: 'https://other1.example/a' }, { domain: 'wiki.example' }],
      items: [{ type: 'ai_overview_element', references: [{ url: 'https://www.echelon.example/phoenix' }, { domain: 'wiki.example' }] }] }] }));
  }
  if (p === '/dataforseo_labs/google/domain_intersection/live') {
    const rows: Record<string, [string, number, number][]> = { 'rival.example': [['temp agency phoenix', 1900, 3], ['day labor phoenix', 880, 7]], 'other.example': [['temp agency phoenix', 1900, 9], ['forklift jobs', 4400, 15]] };
    return json(200, ok(0.0113, { total_count: 2, items: (rows[task.target1] ?? []).map(([k, v, pos]) => ({ keyword_data: { keyword: k, keyword_info: { search_volume: v, cpc: 2 }, keyword_properties: { keyword_difficulty: 30 } },
      first_domain_serp_element: { type: 'organic', rank_group: pos, url: `https://${task.target1}/` }, second_domain_serp_element: null })) }));
  }
  return json(404, { status_code: 40400, status_message: 'Not Found' });
}) as typeof fetch;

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
let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, am: ReturnType<typeof client>, other: ReturnType<typeof client>, echelon = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets, marketFetch: fake });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon', domain: 'echelon.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@ordix.example', template: 'seo_specialist' });
  await owner('POST', '/api/team', { fullName: 'Ana Ruiz', email: 'ana@ordix.example', template: 'account_manager' });
  seo = await onboard('sam@ordix.example');
  am = await onboard('ana@ordix.example');
});
after(() => { server.close(); drop(); });

test('helpers: ranks among organic results only, subdomains count, top 100; inputs cleaned', () => {
  const items = [{ type: 'featured_snippet', domain: 'echelon.example' }, { type: 'organic', rank_group: 3, domain: 'blog.echelon.example', url: 'https://blog.echelon.example/a' },
    { type: 'organic', rank_group: 7, domain: 'echelon.example', url: 'https://echelon.example/b' }, { type: 'organic', rank_group: 1, domain: 'notechelon.example' }];
  assert.deepEqual(findRank(items, 'echelon.example'), { position: 3, url: 'https://blog.echelon.example/a', features: ['featured_snippet'] });
  assert.deepEqual(findRank([{ type: 'organic', rank_group: 1, domain: 'x.example' }], 'echelon.example'), { position: null, url: null, features: [] });
  assert.equal(cleanKeyword('  Staffing\tAgency   PHOENIX '), 'staffing agency phoenix');
  assert.equal(cleanLocation('Phoenix, Arizona, United States'), 'Phoenix,Arizona,United States');
  assert.equal(cleanLocation(''), 'United States');
  assert.throws(() => cleanLocation('Phoenix; DROP TABLE'), /location like/);
});

test('needs the agency’s DataForSEO login; SEO view to see, SEO edit to spend', async () => {
  assert.match((await seo('POST', `/api/clients/${echelon}/keywords/research`, { seed: 'staffing' })).data.error, /DataForSEO API login first/);
  assert.equal((await owner('POST', '/api/agency/dataforseo', { login: LOGIN, password: PASS })).status, 200);
  assert.equal((await am('GET', `/api/clients/${echelon}/keywords`)).status, 200);
  assert.equal((await am('POST', `/api/clients/${echelon}/keywords/research`, { seed: 'staffing' })).status, 403);
  assert.equal((await am('POST', `/api/clients/${echelon}/keywords/track`, { keywords: ['x'] })).status, 403);
  assert.equal((await other('GET', `/api/clients/${echelon}/keywords`)).status, 403, 'another agency');
});

test('research: ideas with volume, difficulty, CPC, intent and trend; questions; cost recorded', async () => {
  const r = await seo('POST', `/api/clients/${echelon}/keywords/research`, { seed: 'Staffing Agency', location: 'Phoenix, Arizona, United States' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(calls.at(-1)!.task.location_name, 'Phoenix,Arizona,United States');
  assert.deepEqual(r.data.items[0], { keyword: 'staffing agency phoenix', volume: 2400, difficulty: 41, cpc: 18.46, competition: 0.61, intent: 'commercial', trend: [2100, 2900] });
  assert.deepEqual(r.data.questions, ['how to find a staffing agency']);
  assert.equal(r.data.cost, 0.0105);
  const o = (await am('GET', `/api/clients/${echelon}/keywords`)).data;
  assert.equal(o.research.result.seed, 'staffing agency'); assert.equal(o.spentThisMonth, 0.0105); assert.equal(o.edit, false);
  assert.equal((await seo('POST', `/api/clients/${echelon}/keywords/research`, { seed: 'x' })).status, 400);
});

test('what the site ranks for: once a day', async () => {
  const r = await seo('POST', `/api/clients/${echelon}/keywords/ranking`);
  assert.equal(r.status, 200); assert.equal(r.data.total, 57); assert.equal(r.data.traffic, 812);
  assert.deepEqual(r.data.items[0], { keyword: 'echelon staffing', volume: 210, difficulty: null, cpc: 1, position: 1, url: 'https://echelon.example/', traffic: 121 });
  assert.equal(calls.at(-1)!.task.target, 'echelon.example');
  assert.equal((await seo('POST', `/api/clients/${echelon}/keywords/ranking`)).status, 429);
});

test('tracking: daily positions in the top 100, change over 7 days, history, pause and resume', async () => {
  let r = await seo('POST', `/api/clients/${echelon}/keywords/track`, { keywords: [{ keyword: 'Staffing Agency Phoenix', volume: 2400, difficulty: 41, cpc: 18.46 }, 'temp jobs phoenix', 'warehouse jobs', ''],
    location: 'Phoenix,Arizona,United States', device: 'mobile' });
  assert.equal(r.data.added, 3);
  assert.equal((await seo('POST', `/api/clients/${echelon}/keywords/track`, { keywords: ['temp jobs phoenix'], location: 'Phoenix,Arizona,United States', device: 'mobile' })).data.added, 1, 'adding again just resumes');
  r = await seo('POST', `/api/clients/${echelon}/keywords/check`);
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.checked, 3);
  const serp = calls.filter(c => c.path === '/serp/google/organic/live/advanced');
  assert.deepEqual(serp.map(c => [c.task.location_name, c.task.device, c.task.depth])[0], ['Phoenix,Arizona,United States', 'mobile', 100]);
  assert.equal((await seo('POST', `/api/clients/${echelon}/keywords/check`)).data.checked, 0, 'once a day');
  assert.deepEqual(query<string[]>(cfg, `SELECT to_json(r.top10) FROM keyword_ranks r JOIN tracked_keywords t ON t.id = r.tracked_id WHERE t.keyword = 'staffing agency phoenix';`).slice(0, 5),
    ['other1.example', 'other2.example', 'other3.example', 'echelon.example/phoenix', 'other5.example'], 'the top 10 is kept for volatility');
  // A week of history: yesterday's check of each keyword, and one 8 days ago.
  const id = (k: string) => query<string>(cfg, `SELECT to_json(id) FROM tracked_keywords WHERE keyword = '${k}';`);
  psql(cfg, `INSERT INTO keyword_ranks (tracked_id, checked_on, position) VALUES ('${id('staffing agency phoenix')}', current_date - 8, 9), ('${id('temp jobs phoenix')}', current_date - 8, 6);`);
  const o = (await am('GET', `/api/clients/${echelon}/keywords`)).data;
  const t = Object.fromEntries(o.tracked.map((x: any) => [x.keyword, x]));
  assert.equal(t['staffing agency phoenix'].position, 4); assert.equal(t['staffing agency phoenix'].weekAgo, 9); assert.equal(t['staffing agency phoenix'].best, 4);
  assert.equal(t['staffing agency phoenix'].url, 'https://www.echelon.example/phoenix'); assert.deepEqual(t['staffing agency phoenix'].features, ['local_pack', 'people_also_ask']);
  assert.equal(t['staffing agency phoenix'].volume, 2400); assert.deepEqual(t['staffing agency phoenix'].history, [9, 4]);
  assert.equal(t['temp jobs phoenix'].weekAgo, 6); assert.equal(t['warehouse jobs'].position, null);
  assert.deepEqual(o.summary, { tracked: 3, top3: 0, top10: 1, top100: 2 });
  assert.equal((await am('POST', `/api/keywords/${t['warehouse jobs'].id}/pause`)).status, 403);
  assert.equal((await seo('POST', `/api/keywords/${t['warehouse jobs'].id}/pause`)).status, 200);
  assert.equal((await am('GET', `/api/clients/${echelon}/keywords`)).data.summary.tracked, 2);
  assert.throws(() => psql(cfg, `UPDATE keyword_ranks SET position = 1;`), /append-only/);
  assert.throws(() => psql(cfg, `DELETE FROM tracked_keywords;`), /append-only/);
  assert.throws(() => psql(cfg, `UPDATE tracked_keywords SET keyword = 'x';`), /paused or resumed/);
});

test('200 keywords per client at most', async () => {
  const many = Array.from({ length: 50 }, (_, i) => `kw ${i}`);
  for (let i = 0; i < 3; i++) await seo('POST', `/api/clients/${echelon}/keywords/track`, { keywords: many.map(k => `${k} ${i}`) });
  const active = query<number>(cfg, `SELECT count(*) FROM tracked_keywords WHERE client_id = '${echelon}' AND active;`);
  assert.equal((await seo('POST', `/api/clients/${echelon}/keywords/track`, { keywords: many.slice(0, 200 - active).map(k => `${k} last`) })).status, 200);
  const r = await seo('POST', `/api/clients/${echelon}/keywords/track`, { keywords: ['one more'] });
  assert.equal(r.status, 400); assert.match(r.data.error, /up to 200/);
});

test('the daily job checks due clients and skips agencies whose billing lapsed', async () => {
  psql(cfg, `UPDATE tracked_keywords SET active = false WHERE keyword LIKE 'kw %';`);
  const kw = createKeywords({ db: cfg, secrets, fetchFn: fake });
  position = { 'staffing agency phoenix': 2, 'temp jobs phoenix': 12 };
  psql(cfg, `INSERT INTO tracked_keywords (agency_id, client_id, keyword, added_by) SELECT agency_id, id, 'staffing phoenix az', 't' FROM clients WHERE id = '${echelon}';`);
  psql(cfg, `UPDATE billing_config SET enforced = true; UPDATE agency_billing SET plan = 'subscription', status = 'canceled', trial_ends_at = now() - interval '1 day' WHERE agency_id = (SELECT agency_id FROM clients WHERE id = '${echelon}');`);
  assert.equal(await kw.runDue(), 0, 'lapsed: nothing runs');
  psql(cfg, `UPDATE billing_config SET enforced = false;`);
  assert.equal(await kw.runDue(), 1);
  assert.equal(calls.at(-1)!.task.keyword, 'staffing phoenix az');
  assert.equal(query<string>(cfg, `SELECT to_json(pulled_by) FROM market_data_pulls WHERE kind = 'rank_check' ORDER BY pulled_at DESC LIMIT 1;`), 'system:rank-tracker');
  assert.equal(await kw.runDue(), 0, 'done for today');
  assert.ok(query<number>(cfg, `SELECT count(*) FROM market_data_pulls WHERE client_id = '${echelon}' AND kind IN ('keyword_ideas', 'ranked_keywords', 'rank_check');`) >= 3);
});

test('helpers: competitors and AI Overviews from the same page, Share of Voice', () => {
  const items = [{ type: 'ai_overview', references: [{ domain: 'www.echelon.example' }] }, { type: 'organic', rank_group: 1, domain: 'rival.example' }, { type: 'organic', rank_group: 3, domain: 'echelon.example' }];
  assert.deepEqual(serpExtras(items, ['rival.example', 'gone.example'], 'echelon.example'), { rivals: { 'rival.example': 1, 'gone.example': null }, aiOverview: true, aiCited: true });
  assert.deepEqual(serpExtras(items.slice(1), [], 'echelon.example'), { rivals: {}, aiOverview: false, aiCited: false });
  assert.equal(ctrAt(1), 0.28); assert.equal(ctrAt(15), 0.01); assert.equal(ctrAt(null), 0); assert.equal(ctrAt(40), 0);
  assert.deepEqual(shareOfVoice([{ volume: 100, position: 1, rivals: { 'r.example': 2 } }, { volume: 100, position: null, rivals: { 'r.example': 1 } }], 'echelon.example'),
    [{ domain: 'r.example', client: false, share: 21.5 }, { domain: 'echelon.example', client: true, share: 14 }]);
  assert.deepEqual(shareOfVoice([], 'echelon.example'), []);
});

test('Content Gap: keywords competitors rank for and the client doesn’t, merged; 3 a day; SEO edit', async () => {
  assert.equal((await am('POST', `/api/clients/${echelon}/keywords/gap`, { domains: ['rival.example'] })).status, 403);
  assert.match((await seo('POST', `/api/clients/${echelon}/keywords/gap`, {})).data.error, /Confirm competitors/);
  psql(cfg, `INSERT INTO client_competitors (agency_id, client_id, name, domain, source, status) SELECT agency_id, id, 'Rival', 'rival.example', 'agency', 'confirmed' FROM clients WHERE id = '${echelon}';`);
  const r = await seo('POST', `/api/clients/${echelon}/keywords/gap`, { domains: ['rival.example', 'https://www.other.example/', 'echelon.example', 'blog.echelon.example'] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.domains, ['rival.example', 'other.example']);
  assert.deepEqual(calls.filter(c => c.path.endsWith('domain_intersection/live')).map(c => [c.task.target1, c.task.target2, c.task.intersections]), [['rival.example', 'echelon.example', false], ['other.example', 'echelon.example', false]]);
  assert.deepEqual(r.data.items.map((i: any) => [i.keyword, i.shared, i.best]), [['temp agency phoenix', 2, 3], ['forklift jobs', 1, 15], ['day labor phoenix', 1, 7]]);
  assert.equal(r.data.cost, 0.0226);
  const d = await seo('POST', `/api/clients/${echelon}/keywords/gap`, {});
  assert.deepEqual(d.data.domains, ['rival.example'], 'confirmed competitors by default');
  assert.equal((await seo('POST', `/api/clients/${echelon}/keywords/gap`, {})).status, 200);
  assert.equal((await seo('POST', `/api/clients/${echelon}/keywords/gap`, {})).status, 429);
  const o = (await am('GET', `/api/clients/${echelon}/keywords`)).data;
  assert.equal(o.gap.result.items[0].keyword, 'temp agency phoenix'); assert.deepEqual(o.competitors, ['rival.example']);
});

test('rank checks keep competitors’ positions and AI Overviews; Share of Voice in the overview', async () => {
  position = { 'ai test': 3 };
  assert.equal((await seo('POST', `/api/clients/${echelon}/keywords/track`, { keywords: [{ keyword: 'ai test', volume: 1000 }] })).status, 200);
  psql(cfg, `UPDATE tracked_keywords SET active = false WHERE client_id = '${echelon}' AND keyword <> 'ai test';`);
  psql(cfg, `UPDATE client_competitors SET domain = 'other1.example' WHERE domain = 'rival.example';`);
  const c = await seo('POST', `/api/clients/${echelon}/keywords/check`);
  assert.equal(c.status, 200, JSON.stringify(c.data)); assert.equal(c.data.checked, 1);
  const o = (await am('GET', `/api/clients/${echelon}/keywords`)).data;
  const t = o.tracked.find((x: any) => x.keyword === 'ai test');
  assert.deepEqual([t.rivals, t.aiOverview, t.aiCited], [{ 'other1.example': 1 }, true, true]);
  assert.deepEqual(o.ai, { checked: 1, overviews: 1, cited: 1 });
  assert.deepEqual(o.shareOfVoice, [{ domain: 'other1.example', client: false, share: 28 }, { domain: 'echelon.example', client: true, share: 11 }]);
});

test('Google AI Mode: per keyword opt-in, cited or not with competitors and sources, 50 a client, SEO edit', async () => {
  assert.deepEqual(aiModeCitations([{ type: 'ai_overview', references: [{ domain: 'blog.echelon.example' }, { url: 'https://rival.example/x' }, { domain: 'rival.example' }] }], ['rival.example', 'gone.example'], 'echelon.example'),
    { cited: true, rivals: { 'rival.example': true, 'gone.example': false }, sources: ['blog.echelon.example', 'rival.example'] });
  assert.deepEqual(aiModeCitations([], [], 'echelon.example'), { cited: false, rivals: {}, sources: [] });
  position = { 'ai mode test': 5, 'ai mode broken': 7, 'no ai mode': 9 };
  await seo('POST', `/api/clients/${echelon}/keywords/track`, { keywords: ['ai mode test', 'ai mode broken', 'no ai mode'] });
  const ids = Object.fromEntries((await am('GET', `/api/clients/${echelon}/keywords`)).data.tracked.map((x: any) => [x.keyword, x.id]));
  assert.equal((await am('POST', `/api/keywords/${ids['ai mode test']}/ai-mode`, { on: true })).status, 403);
  for (const k of ['ai mode test', 'ai mode broken']) assert.equal((await seo('POST', `/api/keywords/${ids[k]}/ai-mode`, { on: true })).status, 200);
  const before = calls.length;
  const c = await seo('POST', `/api/clients/${echelon}/keywords/check`);
  assert.equal(c.status, 200, JSON.stringify(c.data)); assert.equal(c.data.checked, 3, 'a failed AI Mode check keeps the rank');
  const aiCalls = calls.slice(before).filter(x => x.path === '/serp/google/ai_mode/live/advanced');
  assert.deepEqual(aiCalls.map(x => x.task.keyword).sort(), ['ai mode broken', 'ai mode test'], 'only opted-in keywords');
  assert.equal(c.data.cost, 0.002 * 3 + 0.004);
  const o = (await am('GET', `/api/clients/${echelon}/keywords`)).data;
  const t = Object.fromEntries(o.tracked.map((x: any) => [x.keyword, x]));
  assert.deepEqual([t['ai mode test'].aiMode, t['ai mode test'].aiModeCited, t['ai mode test'].aiModeRivals, t['ai mode test'].aiModeSources],
    [true, true, { 'other1.example': true }, ['other1.example', 'wiki.example', 'echelon.example']]);
  assert.equal(t['ai mode test'].position, 5);
  assert.deepEqual([t['ai mode broken'].aiModeCited, t['ai mode broken'].position], [null, 7]);
  assert.deepEqual([t['no ai mode'].aiMode, t['no ai mode'].aiModeCited], [false, null]);
  assert.deepEqual(o.aiMode, { checked: 1, cited: 1, rivals: [{ domain: 'other1.example', count: 1 }],
    sources: [{ domain: 'echelon.example', count: 1 }, { domain: 'other1.example', count: 1 }, { domain: 'wiki.example', count: 1 }] });
  assert.equal((await seo('POST', `/api/keywords/${ids['ai mode broken']}/ai-mode`, { on: false })).status, 200);
  psql(cfg, `UPDATE tracked_keywords SET ai_mode = true WHERE id IN (SELECT id FROM tracked_keywords WHERE client_id = '${echelon}' AND NOT ai_mode AND id <> '${ids['no ai mode']}' LIMIT 49);`);
  const r = await seo('POST', `/api/keywords/${ids['no ai mode']}/ai-mode`, { on: true });
  assert.equal(r.status, 400); assert.match(r.data.error, /up to 50/);
});
