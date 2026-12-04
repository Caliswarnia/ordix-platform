// AI search visibility: profile, starter questions, monthly checks against (fake) answer engines,
// gaps where competitors are named and the client isn't, suggested competitors, keys and access rules.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppServer } from '../src/server.ts';
import { LocalEncryptedStore } from '../src/secrets.ts';
import { createAgency } from '../src/access.ts';
import { issueTemporaryPassword, totp, fromBase32 } from '../src/auth.ts';
import { analyze, seedQuestions, type Engines, type Engine } from '../src/aisearch.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('ai');
let server: Server, base = '';
const secretsFile = join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json');
const asked: string[] = [];
const fakeEngines: Engines = {
  async ask(engine: Engine, key: string, _model: string, question: string) {
    asked.push(`${engine}:${key}:${question}`);
    if (/cost/i.test(question)) throw new Error('rate limited');
    if (/best/i.test(question)) return { text: 'Top picks: Strom Engineering and Kodiak Staffing. Desert Smiles is not listed.', sources: ['https://www.stromengineering.com/a', 'https://staffingreview.example/list', 'https://staffingreview.example/b'] };
    return { text: 'Echelon Staffing Solutions deploys teams in 3 days.', sources: ['https://echelonstaffingsolutions.com/contingency-staffing/', 'https://staffingreview.example/c'] };
  },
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

let owner: ReturnType<typeof client>, other: ReturnType<typeof client>, viewer: ReturnType<typeof client>;
let echelon = '';
before(async () => {
  createAgency(cfg, { name: 'Brightline Digital', slug: 'brightline', ownerEmail: 'dana@brightline.example', ownerName: 'Dana Ortiz' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(secretsFile, 'd'.repeat(64)), aiEngines: fakeEngines });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('dana@brightline.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com', cms: 'other' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Vic Viewer', email: 'vic@echelon.example', template: 'client_viewer', clientId: echelon });
  viewer = await onboard('vic@echelon.example');
});
after(() => { server.close(); drop(); });

test('analysis: named, linked and competitors', () => {
  const r = analyze({ text: 'Try Kodiak Staffing or Echelon Staffing Solutions.', sources: ['https://www.echelonstaffingsolutions.com/x'] },
    { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' }, [{ name: 'Kodiak Staffing', domain: 'kodiakstaffing.com' }]);
  assert.deepEqual([r.mentioned, r.linked, r.competitors], [true, true, ['kodiakstaffing.com']]);
  assert.equal(seedQuestions({ industry: 'Staffing', services: ['a', 'b', 'c', 'd', 'e'], locations: ['x', 'y', 'z', 'w'] }).length, 20);
});

test('profile, starter questions and keys; keys never reach the database or audit log', async () => {
  assert.equal((await owner('POST', `/api/clients/${echelon}/ai/seed`, {})).status, 400, 'services come first');
  assert.equal((await owner('POST', `/api/clients/${echelon}/ai/profile`, { industry: 'Staffing', services: ['strike contingency staffing', 'travel nurse staffing'], locations: ['Arizona'] })).status, 200);
  const s = await owner('POST', `/api/clients/${echelon}/ai/seed`, {});
  assert.equal(s.status, 200); assert.ok(s.data.added >= 8);
  assert.equal((await owner('POST', `/api/clients/${echelon}/ai/seed`, {})).data.added, 0, 'seeding twice adds no duplicates');
  assert.equal((await owner('POST', `/api/clients/${echelon}/ai/run`, {})).status, 400, 'no key yet');
  assert.equal((await owner('POST', '/api/agency/ai-keys', { provider: 'perplexity', key: 'pplx-secret-key-1234567890' })).status, 200);
  assert.ok(!query<string>(cfg, `SELECT to_json(coalesce(string_agg(after::text, ''), '')) FROM audit_log;`).includes('pplx-secret'));
  assert.ok(!readFileSync(secretsFile, 'utf8').includes('pplx-secret'), 'stored encrypted');
});

test('a check records named/linked per answer, finds gaps and suggests competitors', async () => {
  await owner('POST', `/api/clients/${echelon}/competitors`, { name: 'Strom Engineering', domain: 'stromengineering.com' });
  const r = await owner('POST', `/api/clients/${echelon}/ai/run`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(asked.every(a => a.startsWith('perplexity:pplx-secret-key-1234567890:')), 'uses the agency key with its engine');
  const d = (await owner('GET', `/api/clients/${echelon}/ai`)).data;
  const t = d.trend[0];
  assert.equal(t.engine, 'perplexity');
  assert.ok(t.mentioned > 0 && t.mentioned < t.asked, 'named in some answers, not all');
  assert.ok(d.gaps.length > 0 && d.gaps.every((g: { competitors: string[] }) => g.competitors.includes('stromengineering.com')));
  assert.ok(d.gaps[0].sources.includes('staffingreview.example'), 'the fix points at sources that cite competitors');
  assert.equal((await owner('POST', `/api/clients/${echelon}/ai/run`, {})).status, 429, 'once a day');
  const comps = (await owner('GET', `/api/clients/${echelon}/competitors`)).data;
  assert.ok(comps.some((c: { domain: string; status: string }) => c.domain === 'staffingreview.example' && c.status === 'suggested'));
  assert.ok(query<number>(cfg, `SELECT count(*) FROM ai_checks WHERE error IS NOT NULL;`) > 0, 'engine errors are recorded, not fatal');
});

test('checks are kept as recorded, and the monthly job skips clients already checked', async () => {
  assert.throws(() => psql(cfg, `UPDATE ai_checks SET mentioned = true;`), /append-only/);
  assert.throws(() => psql(cfg, `DELETE FROM ai_checks;`), /append-only/);
  const n = asked.length;
  const { createAiSearch } = await import('../src/aisearch.ts');
  const ai = createAiSearch({ db: cfg, secrets: new LocalEncryptedStore(secretsFile, 'd'.repeat(64)), engines: fakeEngines });
  assert.equal(await ai.runDue(), 0);
  assert.equal(asked.length, n);
});

test('access: client viewers read but can’t change; other agencies see nothing; only owners set keys', async () => {
  assert.equal((await viewer('GET', `/api/clients/${echelon}/ai`)).status, 200);
  assert.equal((await viewer('POST', `/api/clients/${echelon}/ai/questions`, { questions: ['Who staffs strikes fastest?'] })).status, 403);
  assert.equal((await viewer('GET', `/api/clients/${echelon}/competitors`)).status, 403, 'client viewers don’t get the competitor list');
  assert.equal((await other('GET', `/api/clients/${echelon}/ai`)).status, 403);
  assert.equal((await other('POST', `/api/clients/${echelon}/competitors`, { name: 'X', domain: 'x.com' })).status, 403);
  assert.equal((await viewer('POST', '/api/agency/ai-keys', { provider: 'openai', key: 'sk-'.padEnd(30, 'x') })).status, 403);
  const sug = (await owner('GET', `/api/clients/${echelon}/competitors`)).data.find((c: { status: string }) => c.status === 'suggested');
  assert.equal((await owner('POST', `/api/competitors/${sug.id}`, { status: 'rejected' })).status, 200);
});
