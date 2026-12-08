// SERP volatility (044): the top 10 read from a results page, the 0-10 change between two days, daily averages per
// client and across the agency, the keywords that moved most, and who sees what.
import { topPages, serpChange, daily, band } from '../src/volatility.ts';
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
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('volatility');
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
let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, other: ReturnType<typeof client>;
let echelon = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64)) });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon', domain: 'echelon.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@ordix.example', template: 'seo_specialist' });
  seo = await onboard('sam@ordix.example');
});
after(() => { server.close(); drop(); });

const top = (n: number, from = 1) => Array.from({ length: 10 }, (_, i) => `site${i + from}.example/p${n}`);

test('top 10 pages and the change between two days', () => {
  assert.deepEqual(topPages([{ type: 'paid', url: 'https://ad.example/' }, { type: 'organic', rank_group: 2, url: 'https://www.b.example/x/?q=1' },
    { type: 'organic', rank_group: 1, url: 'https://a.example/' }, { type: 'organic', rank_group: 3, url: 'https://a.example' }, { type: 'organic', rank_group: 4, url: 'not a url' }]), ['a.example', 'b.example/x']);
  const a = top(0);
  assert.equal(serpChange(a, a), 0);
  assert.equal(serpChange(a, top(0, 11)), 10, 'a completely different top 10');
  assert.equal(serpChange(a, [a[1], a[0], ...a.slice(2)]), 0.2, 'two pages swapped');
  assert.equal(serpChange(a, [...a.slice(0, 9), 'new.example']), 0.2, 'one page replaced at 10th');
  assert.equal(serpChange([], a), 0);
  assert.deepEqual([band(1.9), band(2), band(7.9), band(8), band(null)], ['low', 'normal', 'high', 'very high', null]);
  const d = daily([{ id: 'k', keyword: 'k', day: '2026-12-01', position: 3, top10: a }, { id: 'k', keyword: 'k', day: '2026-12-02', position: 5, top10: top(0, 11) },
    { id: 'k', keyword: 'k', day: '2026-12-06', position: 5, top10: a }, { id: 'j', keyword: 'j', day: '2026-12-02', position: null, top10: a }, { id: 'j', keyword: 'j', day: '2026-12-01', position: null, top10: a }]);
  assert.deepEqual(d.series, [{ day: '2026-12-02', score: 5, band: 'high', keywords: 2 }], 'a check more than 2 days after the last isn’t compared');
  assert.deepEqual(d.changes.find(c => c.id === 'k')!.entered.length, 10);
});

test('per client and across the agency, with the keywords that moved most', async () => {
  const other = (await owner('POST', '/api/clients', { name: 'Other Co', domain: 'other.example' })).data.id;
  const kw = (c: string, k: string) => query<string>(cfg, `INSERT INTO tracked_keywords (agency_id, client_id, keyword, added_by) SELECT agency_id, id, '${k}', 't' FROM clients WHERE id = '${c}' RETURNING to_json(id);`);
  const a = kw(echelon, 'plumber'), b = kw(echelon, 'drain cleaning'), c = kw(other, 'roofer');
  const row = (id: string, ago: number, pos: number | null, pages: string[]) => `('${id}', current_date - ${ago}, ${pos ?? 'NULL'}, ARRAY[${pages.map(p => `'${p}'`).join(',')}])`;
  psql(cfg, `INSERT INTO keyword_ranks (tracked_id, checked_on, position, top10) VALUES ${[
    row(a, 2, 4, top(1)), row(a, 1, 4, top(1)), row(a, 0, 9, top(1, 6)),
    row(b, 2, null, top(2)), row(b, 1, null, top(2)), row(b, 0, null, top(2)),
    row(c, 1, 1, top(3)), row(c, 0, 1, top(3, 11))].join(',')};
    INSERT INTO keyword_ranks (tracked_id, checked_on, position) VALUES ('${a}', current_date - 3, 4);`);
  const r = await seo('GET', `/api/clients/${echelon}/volatility`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.series.map((s: any) => [s.score, s.keywords]), [[0, 2], [3.7, 2]]);
  assert.equal(r.data.latest.band, 'normal');
  assert.deepEqual(r.data.moved.map((m: any) => [m.keyword, m.score, m.was, m.position, m.entered.length, m.left.length]), [['plumber', 7.3, 4, 9, 5, 5]]);
  assert.deepEqual(r.data.agency.series.map((s: any) => [s.score, s.keywords]), [[0, 2], [5.8, 3]], 'the agency’s keywords together');
  await owner('POST', '/api/team', { fullName: 'Vic Viewer', email: 'vic@echelon.example', template: 'client_viewer', clientId: echelon });
  const viewer = await onboard('vic@echelon.example');
  const v = await viewer('GET', `/api/clients/${echelon}/volatility`);
  if (v.status === 200) assert.equal(v.data.agency, null, 'someone limited to one client doesn’t see the agency’s numbers');
  else assert.equal(v.status, 403);
  assert.equal((await viewer('GET', `/api/clients/${other}/volatility`)).status, 403);
});
