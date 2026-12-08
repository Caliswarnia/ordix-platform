// Public API and MCP server (041): keys shown once and stored as a hash, 5 active each, expiry choices, the owner sees
// and revokes every key, members only their own; a key acts as its member (same access, read-only, allowlisted
// routes), stops working when revoked, expired or the member is deactivated; the MCP JSON-RPC handshake and tools.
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
async function withKey(key: string, method: string, path: string, body?: unknown) {
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, data: text ? JSON.parse(text) : null };
}
const rpc = (key: string, method: string, params?: unknown, id: unknown = 1) => withKey(key, 'POST', '/mcp', { jsonrpc: '2.0', id, method, params });

let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, buyer: ReturnType<typeof client>, echelon = '', other = '', seoKey = '', ownerKey = '', buyerKey = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64)), prSyncMs: 0 });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon', domain: 'e.example' })).data.id;
  other = (await owner('POST', '/api/clients', { name: 'Other', domain: 'o.example' })).data.id;
  for (const [n, e, t] of [['Sam Patel', 'sam', 'seo_specialist'], ['Max Buyer', 'max', 'media_buyer']])
    await owner('POST', '/api/team', { fullName: n, email: `${e}@ordix.example`, template: t });
  seo = await onboard('sam@ordix.example'); buyer = await onboard('max@ordix.example');
});
after(async () => { await new Promise(r => server.close(r)); drop(); });

test('creating keys: shown once, stored as a hash, limits and expiry', async () => {
  assert.equal((await seo('POST', '/api/api-keys', { name: '  ' })).status, 400);
  assert.equal((await seo('POST', '/api/api-keys', { name: 'x', days: 7 })).status, 400);
  const r = await seo('POST', '/api/api-keys', { name: 'Claude on my laptop' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  seoKey = r.data.key;
  assert.match(seoKey, /^ordix_[A-Za-z0-9_-]{43}$/); assert.equal(r.data.prefix, seoKey.slice(0, 12));
  const row = query<any>(cfg, `SELECT json_build_object('h', key_sha256, 'days', round(extract(epoch FROM expires_at - created_at) / 86400)) FROM api_keys WHERE id = '${r.data.id}';`);
  assert.equal(row.h, createHash('sha256').update(seoKey).digest('hex')); assert.equal(row.days, 90, 'default 90 days');
  assert.equal(query<number>(cfg, `SELECT to_json(count(*)) FROM api_keys WHERE key_sha256 = '${seoKey}' OR prefix = '${seoKey}';`), 0, 'the key itself is never stored');
  for (let i = 0; i < 4; i++) assert.equal((await seo('POST', '/api/api-keys', { name: `k${i}`, days: i ? 30 : 0 })).status, 200);
  assert.equal((await seo('POST', '/api/api-keys', { name: 'sixth' })).status, 409, '5 active at most');
  const list = (await seo('GET', '/api/api-keys')).data;
  assert.equal(list.keys.length, 5); assert.equal(list.owner, false); assert.equal(list.max, 5);
  assert.ok(list.keys.every((k: any) => !('key' in k) && k.prefix.length === 12));
  assert.equal(list.keys.find((k: any) => k.name === 'k0').expiresAt, null, '0 means never');
  ownerKey = (await owner('POST', '/api/api-keys', { name: 'Owner', days: 365 })).data.key;
  buyerKey = (await buyer('POST', '/api/api-keys', { name: 'Buyer' })).data.key;
  assert.equal((await owner('GET', '/api/api-keys')).data.keys.length, 7, 'the owner sees every key in the agency');
  assert.equal((await buyer('GET', '/api/api-keys')).data.keys.length, 1);
  assert.throws(() => psql(cfg, `UPDATE api_keys SET name = 'renamed';`), /./, 'only last use and revoking can change');
  assert.throws(() => psql(cfg, `DELETE FROM api_keys;`), /./);
});

test('the REST API reads as the key’s member, and only reads', async () => {
  assert.equal((await withKey('nope', 'GET', '/v1/clients')).status, 401);
  assert.equal((await withKey('ordix_' + 'a'.repeat(43), 'GET', '/v1/clients')).status, 401);
  const me = await withKey(seoKey, 'GET', '/v1/session');
  assert.equal(me.status, 200, JSON.stringify(me.data));
  const clients = await withKey(seoKey, 'GET', '/v1/clients');
  assert.equal(clients.status, 200, JSON.stringify(clients.data));
  assert.deepEqual(clients.data.map((c: any) => c.name).sort(), ['Echelon', 'Other']);
  assert.equal((await withKey(seoKey, 'GET', `/v1/clients/${echelon}/keywords`)).status, 200);
  assert.equal((await withKey(buyerKey, 'GET', `/v1/clients/${echelon}/keywords`)).status, 403, 'a media buyer’s key can’t see keywords');
  assert.equal((await withKey(seoKey, 'POST', '/v1/clients', { name: 'Evil' })).status, 405);
  assert.equal((await withKey(seoKey, 'GET', '/v1/team')).status, 404, 'not in the allowlist');
  assert.equal((await withKey(seoKey, 'GET', '/v1/api-keys')).status, 404);
  assert.equal((await withKey(seoKey, 'GET', `/v1/clients/${echelon}/../../team`)).status, 404);
  assert.equal((await fetch(base + '/api/clients', { headers: { authorization: `Bearer ${seoKey}` } })).status, 401, 'keys don’t open the app API');
  assert.equal(query<boolean>(cfg, `SELECT to_json(last_used_at IS NOT NULL) FROM api_keys WHERE key_sha256 = '${createHash('sha256').update(seoKey).digest('hex')}';`), true);
});

test('the MCP server: handshake, tools and read-only calls', async () => {
  assert.equal((await fetch(base + '/mcp')).status, 405);
  assert.equal((await rpc('nope', 'initialize')).status, 401);
  const init = await rpc(seoKey, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.status, 200);
  assert.equal(init.data.result.protocolVersion, '2025-03-26'); assert.equal(init.data.result.serverInfo.name, 'ordix'); assert.ok(init.data.result.capabilities.tools);
  assert.equal((await rpc(seoKey, 'initialize', { protocolVersion: '1999-01-01' })).data.result.protocolVersion, '2025-06-18');
  const note = await withKey(seoKey, 'POST', '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.status, 202);
  assert.deepEqual((await rpc(seoKey, 'ping', undefined, 'p')).data, { jsonrpc: '2.0', id: 'p', result: {} });
  const tools = (await rpc(seoKey, 'tools/list')).data.result.tools;
  assert.ok(tools.length > 15); assert.ok(tools.every((t: any) => t.annotations.readOnlyHint && t.inputSchema.type === 'object'));
  const lc = (await rpc(seoKey, 'tools/call', { name: 'list_clients', arguments: {} })).data.result;
  assert.ok(!lc.isError); assert.equal(JSON.parse(lc.content[0].text).length, 2);
  const kw = (await rpc(seoKey, 'tools/call', { name: 'get_keywords', arguments: { client_id: echelon } })).data.result;
  assert.ok(!kw.isError, kw.content[0].text);
  const bad = (await rpc(seoKey, 'tools/call', { name: 'get_keywords', arguments: { client_id: "x' OR 1=1" } })).data.result;
  assert.equal(bad.isError, true); assert.match(bad.content[0].text, /list_clients/);
  const denied = (await rpc(buyerKey, 'tools/call', { name: 'get_keywords', arguments: { client_id: echelon } })).data.result;
  assert.equal(denied.isError, true);
  assert.equal((await rpc(seoKey, 'tools/call', { name: 'delete_everything', arguments: {} })).data.error.code, -32602);
  assert.equal((await rpc(seoKey, 'resources/list')).data.error.code, -32601);
  assert.equal((await withKey(seoKey, 'POST', '/mcp', '{not json')).data.error.code, -32700);
  const batch = await withKey(seoKey, 'POST', '/mcp', [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/x' }, { jsonrpc: '2.0', id: 2, method: 'ping' }]);
  assert.deepEqual(batch.data.map((x: any) => x.id), [1, 2]);
  assert.equal(other.length, 36);
});

test('revoking: members their own, the owner any; deactivated members’ keys stop', async () => {
  const mine = (await seo('GET', '/api/api-keys')).data.keys.find((k: any) => k.prefix === seoKey.slice(0, 12));
  const buyers = (await buyer('GET', '/api/api-keys')).data.keys[0];
  assert.equal((await seo('POST', `/api/api-keys/${buyers.id}/revoke`)).status, 404, 'not someone else’s');
  assert.equal((await seo('POST', `/api/api-keys/${mine.id}/revoke`)).status, 200);
  assert.equal((await seo('POST', `/api/api-keys/${mine.id}/revoke`)).status, 404, 'already revoked');
  assert.equal((await withKey(seoKey, 'GET', '/v1/clients')).status, 401);
  assert.equal((await owner('POST', `/api/api-keys/${buyers.id}/revoke`)).status, 200, 'the owner can revoke any key');
  assert.equal((await withKey(buyerKey, 'GET', '/v1/clients')).status, 401);
  const again = await seo('POST', '/api/api-keys', { name: 'again' });
  assert.equal(again.status, 200, 'a revoked key frees a slot');
  const samKey = again.data.key;
  // Expired keys stop working (the guard lets only last use and revoking change, so test with a fresh one dated in the past).
  assert.equal((await withKey(ownerKey, 'GET', '/v1/clients')).status, 200);
  psql(cfg, `ALTER TABLE api_keys DISABLE TRIGGER USER; UPDATE api_keys SET expires_at = now() - interval '1 minute' WHERE key_sha256 = '${createHash('sha256').update(ownerKey).digest('hex')}'; ALTER TABLE api_keys ENABLE TRIGGER USER;`);
  assert.equal((await withKey(ownerKey, 'GET', '/v1/clients')).status, 401);
  assert.equal((await withKey(samKey, 'GET', '/v1/clients')).status, 200);
  const sam = (await owner('GET', '/api/team')).data.find((m: any) => m.name === 'Sam Patel');
  assert.equal((await owner('POST', `/api/team/${sam.id}/active`, { active: false })).status, 200);
  assert.equal((await withKey(samKey, 'GET', '/v1/clients')).status, 401, 'a deactivated member’s keys stop');
  assert.ok(query<number>(cfg, `SELECT to_json(count(*)) FROM audit_log WHERE entity = 'api_keys';`) >= 9);
});

test('Looker Studio datasets read through the key', async () => {
  const key = (await owner('POST', '/api/api-keys', { name: 'Looker' })).data.key;
  const ds = await withKey(key, 'GET', '/v1/looker/datasets');
  assert.equal(ds.status, 200); assert.ok(ds.data.datasets.some((d: any) => d.id === 'tracked_keywords'));
  const rows = await withKey(key, 'GET', `/v1/looker/data/tracked_keywords/${echelon}`);
  assert.equal(rows.status, 200, JSON.stringify(rows.data)); assert.deepEqual(rows.data.rows, []);
  assert.equal((await withKey(key, 'GET', `/v1/looker/data/nope/${echelon}`)).status, 404);
});
