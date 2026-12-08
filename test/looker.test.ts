// Looker Studio connector: the datasets list, rows flattened from what the app answers (as the key's person, with
// access checks), unknown datasets, and the Apps Script connector itself run against a fake Apps Script runtime
// that replays real answers from this server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createAppServer } from '../src/server.ts';
import { LocalEncryptedStore } from '../src/secrets.ts';
import { createAgency } from '../src/access.ts';
import { issueTemporaryPassword, totp, fromBase32 } from '../src/auth.ts';
import { data, DATASETS } from '../src/looker.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('looker');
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
const v1 = async (path: string, key: string) => {
  const r = await fetch(base + path, { headers: { authorization: `Bearer ${key}` } });
  return { status: r.status, text: await r.text() };
};
let owner: ReturnType<typeof client>, acme = '', ownerKey = '', buyerKey = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'a'.repeat(64)) });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  acme = (await owner('POST', '/api/clients', { name: 'Acme Plumbing', domain: 'acme.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Max Buyer', email: 'max@ordix.example', template: 'media_buyer' });
  const buyer = await onboard('max@ordix.example');
  ownerKey = (await owner('POST', '/api/api-keys', { name: 'Looker' })).data.key;
  buyerKey = (await buyer('POST', '/api/api-keys', { name: 'Looker' })).data.key;
  psql(cfg, `INSERT INTO tracked_keywords (id, agency_id, client_id, keyword, volume, difficulty, added_by) SELECT '00000000-0000-0000-0000-00000000000a', agency_id, id, 'emergency plumber', 1900, 41, 't' FROM clients WHERE id = '${acme}';
    INSERT INTO tracked_keywords (agency_id, client_id, keyword, active, added_by) SELECT agency_id, id, 'paused one', false, 't' FROM clients WHERE id = '${acme}';
    INSERT INTO keyword_ranks (tracked_id, checked_on, position, url) VALUES ('00000000-0000-0000-0000-00000000000a', current_date - 8, 9, 'https://acme.example/'),
      ('00000000-0000-0000-0000-00000000000a', current_date, 4, 'https://acme.example/emergency/');`);
});
after(async () => { await new Promise(r => server.close(r)); drop(); });

test('rows are flattened from the app’s answer, with types', async () => {
  const d = await data('tracked_keywords', 'c', async () => ({ tracked: [
    { keyword: 'a', location: 'United States', device: 'desktop', url: 'https://x.example/', checkedOn: '2026-12-08', position: 4, weekAgo: null, best: '3', volume: 10, difficulty: 5, active: true },
    { keyword: 'b', active: false }] }));
  assert.deepEqual(d, { dataset: 'tracked_keywords', fields: DATASETS.tracked_keywords.fields.map(f => f.name),
    rows: [['a', 'United States', 'desktop', 'https://x.example/', '20261208', 4, null, 3, 10, 5]] });
  assert.equal(await data('nope', 'c', async () => ({})), null);
  assert.deepEqual(await data('search_weekly', 'c', async () => ({ connected: false })), { dataset: 'search_weekly', fields: ['week_ending', 'clicks', 'impressions'], rows: [], note: 'Not connected for this client' });
  const r = await data('gbp_reviews', 'c', async () => ({ reviews: [{ at: '2026-12-01T10:00:00Z', reviewer: 'Tom', comment: '', reply: { comment: 'x' }, rating: 2 }] }));
  assert.deepEqual(r!.rows, [['20261201', 'Tom', null, true, 2]]);
});

test('over HTTP, with the key’s access', async () => {
  const ds = JSON.parse((await v1('/v1/looker/datasets', ownerKey)).text).datasets;
  assert.deepEqual(ds.map((d: any) => d.id), Object.keys(DATASETS));
  assert.deepEqual(ds.find((d: any) => d.id === 'web_daily').fields[0], { name: 'date', label: 'Date', dataType: 'STRING', concept: 'DIMENSION', semanticType: 'YEAR_MONTH_DAY' });
  const kw = JSON.parse((await v1(`/v1/looker/data/tracked_keywords/${acme}`, ownerKey)).text);
  assert.equal(kw.rows.length, 1, 'paused keywords left out');
  const row = Object.fromEntries(kw.fields.map((f: string, i: number) => [f, kw.rows[0][i]]));
  assert.equal(row.keyword, 'emergency plumber'); assert.equal(row.position, 4); assert.equal(row.week_ago, 9); assert.equal(row.best, 4); assert.equal(row.url, 'https://acme.example/emergency/');
  assert.deepEqual(JSON.parse((await v1(`/v1/looker/data/site_health/${acme}`, ownerKey)).text).rows, []);
  assert.equal((await v1(`/v1/looker/data/tracked_keywords/${acme}`, buyerKey)).status, 403, 'a media buyer can’t read SEO');
  assert.equal((await v1(`/v1/looker/data/nope/${acme}`, ownerKey)).status, 404);
  assert.equal((await v1(`/v1/looker/data/tracked_keywords/${acme}`, 'ordix_' + 'z'.repeat(43))).status, 401);
});

test('the Apps Script connector, on a fake Apps Script runtime', async () => {
  // Real answers from this server, replayed synchronously (UrlFetchApp is synchronous).
  const answers = new Map<string, { code: number; text: string }>();
  for (const p of ['/v1/clients', '/v1/looker/datasets', `/v1/looker/data/tracked_keywords/${acme}`]) { const r = await v1(p, ownerKey); answers.set(p, { code: r.status, text: r.text }); }
  const props = new Map<string, string>();
  const built = (o: any) => ({ ...o, build: () => o });
  const field = () => { const f: any = {}; f.setId = (v: string) => (f.id = v, f); f.setName = (v: string) => (f.name = v, f); f.setType = (v: string) => (f.type = v, f); return f; };
  const fieldsObj = () => { const list: any[] = []; const o: any = { list,
    newDimension: () => { const f = field(); f.concept = 'DIMENSION'; list.push(f); return f; }, newMetric: () => { const f = field(); f.concept = 'METRIC'; list.push(f); return f; },
    forIds: (ids: string[]) => { const x = fieldsObj(); ids.forEach(id => x.list.push(list.find(f => f.id === id))); return x; }, build: () => list.map(f => ({ name: f.id, label: f.name, dataType: f.type, concept: f.concept })) }; return o; };
  const configObj = () => { const items: any[] = []; const opt = () => { const x: any = {}; x.setLabel = (v: string) => (x.label = v, x); x.setValue = (v: string) => (x.value = v, x); return x; };
    return { items, newInfo: () => { const i: any = { setId: () => i, setText: () => i }; return i; },
      newSelectSingle: () => { const s: any = { options: [] }; s.setId = (v: string) => (s.id = v, s); s.setName = () => s; s.addOption = (o: any) => (s.options.push(o), s); items.push(s); return s; },
      newOptionBuilder: opt, build: () => items }; };
  const sandbox: any = {
    DataStudioApp: { createCommunityConnector: () => ({ AuthType: { KEY: 'KEY' }, FieldType: { TEXT: 'TEXT', NUMBER: 'NUMBER', BOOLEAN: 'BOOLEAN', YEAR_MONTH_DAY: 'YEAR_MONTH_DAY', URL: 'URL' },
      newAuthTypeResponse: () => { const r: any = {}; r.setAuthType = (v: string) => (r.type = v, r); r.setHelpUrl = () => r; r.build = () => ({ type: r.type }); return r; },
      getConfig: configObj, getFields: fieldsObj,
      newUserError: () => { const e: any = {}; e.setText = (t: string) => (e.text = t, e); e.setDebugText = () => e; e.throwException = () => { throw new Error(e.text); }; return e; } }) },
    UrlFetchApp: { fetch: (url: string, o: any) => {
      const a = o.headers.Authorization === `Bearer ${ownerKey}` ? answers.get(url.replace('https://app.ordixit.com', '')) : { code: 401, text: '{"error":"bad key"}' };
      return { getResponseCode: () => a?.code ?? 404, getContentText: () => a?.text ?? '{"error":"Not found"}' }; } },
    PropertiesService: { getUserProperties: () => ({ getProperty: (k: string) => props.get(k) ?? null, setProperty: (k: string, v: string) => props.set(k, v), deleteProperty: (k: string) => props.delete(k) }) },
  };
  runInNewContext(readFileSync(new URL('../connectors/looker-studio/Code.gs', import.meta.url), 'utf8'), sandbox);
  assert.equal(sandbox.getAuthType().type, 'KEY');
  assert.equal(sandbox.setCredentials({ key: 'ordix_' + 'q'.repeat(43) }).errorCode, 'INVALID_CREDENTIALS');
  assert.equal(sandbox.isAuthValid(), false);
  assert.equal(sandbox.setCredentials({ key: ownerKey }).errorCode, 'NONE');
  assert.equal(sandbox.isAuthValid(), true);
  const cfgItems = sandbox.getConfig();
  assert.deepEqual(cfgItems[0].options.map((o: any) => [o.label, o.value]), [['Acme Plumbing (acme.example)', acme]]);
  assert.equal(cfgItems[1].options.length, Object.keys(DATASETS).length);
  const schema = sandbox.getSchema({ configParams: { client: acme, dataset: 'tracked_keywords' } }).schema;
  assert.deepEqual(schema.filter((f: any) => ['keyword', 'url', 'checked_on', 'position'].includes(f.name)).map((f: any) => [f.name, f.dataType, f.concept]),
    [['keyword', 'TEXT', 'DIMENSION'], ['url', 'URL', 'DIMENSION'], ['checked_on', 'YEAR_MONTH_DAY', 'DIMENSION'], ['position', 'NUMBER', 'METRIC']]);
  const out = sandbox.getData({ configParams: { client: acme, dataset: 'tracked_keywords' }, fields: [{ name: 'position' }, { name: 'keyword' }] });
  assert.deepEqual(out.schema.map((f: any) => f.name), ['position', 'keyword']);
  assert.deepEqual(JSON.parse(JSON.stringify(out.rows)), [{ values: [4, 'emergency plumber'] }]);
  sandbox.resetAuth(); assert.equal(sandbox.isAuthValid(), false);
});
