// Public API and MCP server (041): keys made, shown once and kept only as a hash; REST GETs answering what the app
// answers, as the key's person; read-only; MCP initialize, tools and calls; revoking, expiry, ended access and
// the owner's view; the per-key rate limit.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createAppServer } from '../src/server.ts';
import { LocalEncryptedStore } from '../src/secrets.ts';
import { createAgency } from '../src/access.ts';
import { issueTemporaryPassword, totp, fromBase32 } from '../src/auth.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('publicapi');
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
const v1 = async (path: string, key?: string, method = 'GET') => {
  const r = await fetch(base + path, { method, headers: key ? { authorization: `Bearer ${key}` } : {} });
  return { status: r.status, data: (r.headers.get('content-type') ?? '').includes('json') ? await r.json() as any : await r.text() };
};
const rpc = async (key: string, msg: unknown) => {
  const r = await fetch(base + '/mcp', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(msg) });
  return { status: r.status, data: r.status === 202 ? null : await r.json() as any };
};
let owner: ReturnType<typeof client>, analyst: ReturnType<typeof client>, acme = '', ownerKey = '', anaKey = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'a'.repeat(64)) });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  acme = (await owner('POST', '/api/clients', { name: 'Acme Plumbing', domain: 'acme.example' })).data.id;
  await owner('POST', `/api/clients/${acme}/competitors`, { domain: 'rival.example' });
  await owner('POST', '/api/team', { fullName: 'Ana Lyst', email: 'ana@ordix.example', template: 'analyst' });
  analyst = await onboard('ana@ordix.example');
});
after(async () => { await new Promise(r => server.close(r)); drop(); });

test('making keys: shown once, kept only as a hash', async () => {
  assert.match((await owner('POST', '/api/api-keys', { name: ' ' })).data.error, /Name the key/);
  assert.match((await owner('POST', '/api/api-keys', { name: 'x', days: 0 })).data.error, /1 to 730/);
  const r = await owner('POST', '/api/api-keys', { name: 'Claude desktop', days: 90 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  ownerKey = r.data.key;
  assert.match(ownerKey, /^ordx_[A-Za-z0-9]{40}$/); assert.equal(r.data.prefix, ownerKey.slice(0, 11));
  const hash = createHash('sha256').update(ownerKey).digest('hex');
  assert.equal(query<string>(cfg, `SELECT to_json(key_sha256) FROM api_keys;`), hash);
  assert.ok(!query<string>(cfg, `SELECT to_json(coalesce(string_agg(after::text, ''), '')) FROM audit_log;`).includes(ownerKey), 'the key never reaches the audit log');
  const ak = await analyst('POST', '/api/api-keys', { name: 'Looker script', days: '' }); assert.equal(ak.status, 200, JSON.stringify(ak.data)); anaKey = ak.data.key;
  const mine = (await analyst('GET', '/api/api-keys')).data;
  assert.equal(mine.owner, false); assert.deepEqual(mine.keys.map((k: any) => [k.name, k.expiresAt]), [['Looker script', null]]);
  const all = (await owner('GET', '/api/api-keys')).data;
  assert.deepEqual(all.keys.map((k: any) => k.name).sort(), ['Claude desktop', 'Looker script'], 'the owner sees every key');
  for (let i = 0; i < 4; i++) assert.equal((await analyst('POST', '/api/api-keys', { name: `k${i}` })).status, 200);
  assert.match((await analyst('POST', '/api/api-keys', { name: 'sixth' })).data.error, /5 working keys/);
});

test('REST: what the app answers, as the key’s person, read-only', async () => {
  assert.equal((await v1('/v1/clients')).status, 401);
  assert.equal((await v1('/v1/clients', 'ordx_' + 'x'.repeat(40))).status, 401);
  const cs = await v1('/v1/clients', ownerKey);
  assert.equal(cs.status, 200); assert.deepEqual(cs.data.map((c: any) => c.name), ['Acme Plumbing']);
  assert.equal((await v1(`/v1/clients/${acme}/competitors`, anaKey)).status, 200);
  assert.equal((await v1('/v1/team', anaKey)).status, 403, 'an analyst’s key can’t read the team');
  assert.equal((await v1('/v1/team', ownerKey)).status, 200);
  assert.equal((await v1('/v1/clients', ownerKey, 'POST')).status, 405);
  assert.equal((await v1('/v1/ops', ownerKey)).status, 404);
  assert.ok(query<string>(cfg, `SELECT to_json(last_used_at) FROM api_keys WHERE name = 'Claude desktop';`));
  assert.equal((await fetch(base + '/api/clients', { headers: { authorization: `Bearer ${ownerKey}` } })).status, 401, 'keys don’t open the app’s own /api');
});

test('MCP: initialize, tools, calls', async () => {
  const init = await rpc(ownerKey, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  assert.equal(init.status, 200);
  assert.equal(init.data.result.protocolVersion, '2025-06-18'); assert.equal(init.data.result.serverInfo.name, 'ordix'); assert.ok(init.data.result.capabilities.tools);
  assert.equal((await rpc(ownerKey, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const tools = (await rpc(ownerKey, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).data.result.tools;
  assert.deepEqual(tools.map((t: any) => t.name), ['list_clients', 'get_client_data', 'get_item']);
  assert.ok(tools.every((t: any) => t.annotations.readOnlyHint && t.inputSchema.type === 'object'));
  const list = (await rpc(ownerKey, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_clients', arguments: {} } })).data.result;
  assert.equal(list.isError, false); assert.deepEqual(JSON.parse(list.content[0].text), [{ id: acme, name: 'Acme Plumbing', domain: 'acme.example' }]);
  const comp = (await rpc(anaKey, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_client_data', arguments: { client_id: acme, area: 'competitors' } } })).data.result;
  assert.equal(comp.isError, false); assert.ok(comp.content[0].text.includes('rival.example'));
  const bad = (await rpc(ownerKey, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_client_data', arguments: { client_id: acme, area: 'passwords' } } })).data.result;
  assert.equal(bad.isError, true); assert.match(bad.content[0].text, /area must be one of/);
  const hidden = (await rpc(anaKey, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_client_data', arguments: { client_id: acme, area: 'ads' } } })).data.result;
  assert.equal(hidden.isError, false, 'analysts can view ads');
  assert.equal((await rpc(ownerKey, { jsonrpc: '2.0', id: 7, method: 'resources/list' })).data.error.code, -32601);
  const batch = (await rpc(ownerKey, [{ jsonrpc: '2.0', id: 8, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/x' }])).data;
  assert.deepEqual(batch, [{ jsonrpc: '2.0', id: 8, result: {} }]);
  const parse = await fetch(base + '/mcp', { method: 'POST', headers: { authorization: `Bearer ${ownerKey}` }, body: '{nope' });
  assert.equal((await parse.json() as any).error.code, -32700);
  assert.equal((await fetch(base + '/mcp', { headers: { authorization: `Bearer ${ownerKey}` } })).status, 405);
  assert.equal((await fetch(base + '/mcp', { method: 'POST', body: '{}' })).status, 401);
});

test('revoking, expiry and ended access stop a key; the guard keeps keys honest', async () => {
  const keys = (await owner('GET', '/api/api-keys')).data.keys;
  const ana = keys.find((k: any) => k.name === 'Looker script'), own = keys.find((k: any) => k.name === 'Claude desktop');
  assert.equal((await analyst('POST', `/api/api-keys/${own.id}/revoke`, {})).status, 404, 'not someone else’s key');
  assert.equal((await owner('POST', `/api/api-keys/${ana.id}/revoke`, {})).status, 200, 'the owner can revoke any key');
  assert.equal((await v1('/v1/clients', anaKey)).status, 401);
  assert.equal((await owner('POST', `/api/api-keys/${ana.id}/revoke`, {})).status, 404, 'already revoked');
  assert.throws(() => psql(cfg, `UPDATE api_keys SET revoked_at = NULL WHERE id = '${ana.id}';`), /only last use and revoking/);
  assert.throws(() => psql(cfg, `UPDATE api_keys SET expires_at = NULL;`), /only last use and revoking/);
  assert.throws(() => psql(cfg, `DELETE FROM api_keys;`));
  // An expired key.
  const old = 'ordx_' + 'E'.repeat(40);
  psql(cfg, `INSERT INTO api_keys (agency_id, membership_id, person_id, name, prefix, key_sha256, created_by, created_at, expires_at)
    SELECT agency_id, id, person_id, 'old', '${old.slice(0, 11)}', '${createHash('sha256').update(old).digest('hex')}', 't', now() - interval '2 days', now() - interval '1 day' FROM memberships WHERE is_owner;`);
  assert.equal((await v1('/v1/clients', old)).status, 401);
  // The analyst's other keys stop when their membership ends.
  const other = (await analyst('POST', '/api/api-keys', { name: 'again' })).data.key;
  assert.equal((await v1('/v1/clients', other)).status, 200);
  psql(cfg, `UPDATE memberships SET active = false WHERE person_id = '${personId('ana@ordix.example')}';`);
  assert.equal((await v1('/v1/clients', other)).status, 401);
});

test('120 requests a minute per key', async () => {
  let limited = false;
  for (let i = 0; i < 130 && !limited; i++) limited = (await v1('/v1/clients', ownerKey)).status === 429;
  assert.ok(limited);
});
