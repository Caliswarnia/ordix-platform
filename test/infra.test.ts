// Infrastructure for agency owners: owner-only (app and database), the client's allowed list, credentials in the
// secret store, GoDaddy DNS and name servers, Cloudflare through the shared Ops code, AWS key-account checks and the
// forbidden (BAA) account, diffs, approval with an authenticator code, second confirmation, 24-hour expiry.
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

const { cfg, drop } = freshDb('infra');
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
  return Object.assign(call, { secret: r.data.secret as string });
}
const code = (who: { secret: string }, email: string) => { psql(cfg, `UPDATE person_sign_in SET last_totp_step = NULL WHERE person_id = '${personId(email)}';`); return totp(fromBase32(who.secret), Math.floor(Date.now() / 30000)); };

// Fake GoDaddy, Cloudflare and AWS.
const GD = { key: 'gd-key-1234567890', secret: 'gd-secret-1234567890' };
let gdRecords: any[] = [
  { type: 'A', name: '@', data: '1.2.3.4', ttl: 3600 },
  { type: 'TXT', name: '@', data: 'google-site-verification=abc', ttl: 3600 },
  { type: 'MX', name: '@', data: 'mail.example.net', ttl: 3600, priority: 10 },
];
let nameServers = ['ns1.domaincontrol.com', 'ns2.domaincontrol.com'];
const cfDns: any[] = [{ id: 'r1', type: 'CNAME', name: 'www.echelon.example', content: 'echelon.pages.dev', ttl: 1, proxied: false }];
let awsAccount = '111122223333';
const calls: { m: string; url: string; body?: any; auth?: string }[] = [];
const opsFetch = async (url: string, init: any = {}) => {
  const m = init.method ?? 'GET', u = new URL(url);
  calls.push({ m, url, body: init.body ? JSON.parse(init.body.startsWith('Action') ? '{}' : init.body) : undefined, auth: init.headers?.authorization });
  const ok = (d: unknown) => ({ ok: true, status: 200, text: async () => typeof d === 'string' ? d : JSON.stringify(d) });
  if (u.hostname === 'api.godaddy.com') {
    if (init.headers.authorization !== `sso-key ${GD.key}:${GD.secret}`) return { ok: false, status: 401, text: async () => '{"code":"UNABLE_TO_AUTHENTICATE","message":"Unauthorized"}' };
    if (u.pathname === '/v1/domains/echelon.example/records' && m === 'GET') return ok(gdRecords);
    if (u.pathname === '/v1/domains/echelon.example' && m === 'GET') return ok({ domain: 'echelon.example', status: 'ACTIVE', expires: '2027-05-01T00:00:00Z', nameServers });
    if (u.pathname === '/v1/domains/echelon.example' && m === 'PATCH') { nameServers = JSON.parse(init.body).nameServers; return ok(''); }
    const rec = u.pathname.match(/^\/v1\/domains\/echelon\.example\/records\/(\w+)\/(.+)$/);
    if (rec && m === 'PUT') { const [, t, n] = rec; gdRecords = gdRecords.filter(r => !(r.type === t && r.name === decodeURIComponent(n))).concat(JSON.parse(init.body).map((r: any) => ({ type: t, name: decodeURIComponent(n), ...r }))); return ok(''); }
    if (rec && m === 'DELETE') { const [, t, n] = rec; gdRecords = gdRecords.filter(r => !(r.type === t && r.name === decodeURIComponent(n))); return ok(''); }
  }
  if (u.hostname === 'api.cloudflare.com') {
    if (u.pathname.endsWith('/zones')) return ok({ result: u.searchParams.get('name') === 'echelon.example' ? [{ id: 'z1' }] : [] });
    if (u.pathname === '/client/v4/zones/z1/dns_records' && m === 'GET') return ok({ result: cfDns });
    if (u.pathname === '/client/v4/zones/z1/dns_records' && m === 'POST') { const r = { id: 'r' + (cfDns.length + 1), ...JSON.parse(init.body) }; cfDns.push(r); return ok({ result: r }); }
  }
  if (u.hostname === 'sts.amazonaws.com') return ok(`<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:iam::${awsAccount}:user/ordix</Arn><Account>${awsAccount}</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`);
  if (u.hostname.startsWith('lightsail.')) return ok({ instances: [{ name: 'echelon-app', state: { name: 'running' }, publicIpAddress: '3.3.3.3' }] });
  return { ok: false, status: 404, text: async () => '{"message":"Not Found"}' };
};

let owner: Awaited<ReturnType<typeof onboard>>, sam: Awaited<ReturnType<typeof onboard>>, other: Awaited<ReturnType<typeof onboard>>, echelon = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'e'.repeat(64)), opsFetch: opsFetch as any });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelon.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@ordix.example', template: 'account_manager' });
  sam = await onboard('sam@ordix.example');
  psql(cfg, `INSERT INTO ops_forbidden_accounts VALUES ('999988887777', 'Health platform (BAA)');`);
});
after(() => { server.close(); drop(); });

test('only the agency owner reaches it, in the app and in the database', async () => {
  assert.equal((await owner('GET', `/api/clients/${echelon}/infra`)).status, 200);
  assert.equal((await sam('GET', `/api/clients/${echelon}/infra`)).status, 404);
  assert.equal((await other('GET', `/api/clients/${echelon}/infra`)).status, 404, 'another agency’s owner');
  assert.equal((await sam('POST', `/api/clients/${echelon}/infra/scope`, { godaddyDomains: 'echelon.example' })).status, 404);
});

test('the allowed list: domains and repos checked, the forbidden AWS account refused', async () => {
  assert.match((await owner('POST', `/api/clients/${echelon}/infra/scope`, { githubRepos: 'not a repo' })).data.error, /owner\/name/);
  assert.match((await owner('POST', `/api/clients/${echelon}/infra/scope`, { awsAccount: '999988887777', awsServices: 'lightsail' })).data.error, /off limits/);
  const r = await owner('POST', `/api/clients/${echelon}/infra/scope`, { cloudflareZones: 'echelon.example', godaddyDomains: 'https://Echelon.example/', githubRepos: 'acme/echelon-site',
    awsAccount: '111122223333', awsRegion: 'us-east-2', awsServices: 'lightsail' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const s = (await owner('GET', `/api/clients/${echelon}/infra`)).data.scope;
  assert.deepEqual(s.godaddyDomains, ['echelon.example']);
  const mid = (email: string) => query<string>(cfg, `SELECT to_json(m.id) FROM memberships m JOIN people p ON p.id = m.person_id WHERE p.email = '${email}';`);
  const rows = (email: string) => psql(cfg, `BEGIN; SELECT set_config('app.membership_id', '${mid(email)}', true) \\g /dev/null
    SET LOCAL ROLE ordix_member; SELECT count(*) FROM infra_scopes; COMMIT;`).trim();
  assert.match(rows('owner@ordix.example'), /^\s*1$/m);
  assert.match(rows('sam@ordix.example'), /^\s*0$/m, 'row-level security hides it from non-owners');
});

test('credentials: format checked, secret store only, replacing revokes the old one', async () => {
  assert.match((await owner('POST', `/api/clients/${echelon}/infra/credentials`, { provider: 'godaddy', secret: 'just-a-string' })).data.error, /"key"/);
  assert.match((await owner('POST', `/api/clients/${echelon}/infra/credentials`, { provider: 'aws', secret: '{"id":"nope"}' })).data.error, /AKIA/);
  { const r = await owner('POST', `/api/clients/${echelon}/infra/credentials`, { provider: 'godaddy', secret: JSON.stringify({ key: 'old-key-1234567890', secret: 'old-secret-123456' }) }); assert.equal(r.status, 200, JSON.stringify(r.data)); }
  { const r = await owner('POST', `/api/clients/${echelon}/infra/credentials`, { provider: 'godaddy', secret: JSON.stringify(GD), note: 'DNS for echelon.example' }); assert.equal(r.status, 200, JSON.stringify(r.data)); }
  { const r = await owner('POST', `/api/clients/${echelon}/infra/credentials`, { provider: 'cloudflare', secret: 'cf-token-for-echelon-zone-only' }); assert.equal(r.status, 200, JSON.stringify(r.data)); }
  { const r = await owner('POST', `/api/clients/${echelon}/infra/credentials`, { provider: 'aws', secret: JSON.stringify({ id: 'AKIAEXAMPLEEXAMPLE12', secret: 's'.repeat(40) }) }); assert.equal(r.status, 200, JSON.stringify(r.data)); }
  const creds = (await owner('GET', `/api/clients/${echelon}/infra`)).data.credentials;
  assert.deepEqual(creds.map((c: any) => c.provider), ['aws', 'cloudflare', 'godaddy']);
  assert.equal(query<number>(cfg, `SELECT count(*) FROM infra_credentials WHERE provider = 'godaddy' AND revoked_at IS NOT NULL;`), 1);
  const log = query<string>(cfg, `SELECT to_json(string_agg(coalesce(before::text, '') || after::text, '')) FROM audit_log;`);
  assert.ok(!log.includes(GD.secret) && !log.includes('secret_ref') && !log.includes('cf-token'));
});

test('GoDaddy: look-ups, a TXT record added after approval with a code, the full record set sent', async () => {
  const dnsList = await owner('POST', `/api/clients/${echelon}/infra/read`, { provider: 'godaddy', what: 'godaddy.dns_list', target: 'echelon.example' });
  assert.equal(dnsList.status, 200, JSON.stringify(dnsList.data)); assert.equal(dnsList.data.length, 3);
  assert.equal((await owner('POST', `/api/clients/${echelon}/infra/read`, { provider: 'godaddy', what: 'godaddy.dns_list', target: 'someone-else.example' })).status, 403);
  const p = await owner('POST', `/api/clients/${echelon}/infra/actions`, { provider: 'godaddy', action: 'godaddy.dns_upsert', target: 'echelon.example', params: { type: 'TXT', name: '@', content: 'ordix-verify=123' } });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  assert.equal(p.data.destructive, false);
  assert.equal(p.data.diff, '+ TXT @ → ordix-verify=123 · ttl 3600');
  assert.equal((await sam('POST', `/api/infra/actions/${p.data.id}/approve`, { code: '000000' })).status, 404);
  assert.equal((await owner('POST', `/api/infra/actions/${p.data.id}/approve`, { code: '000000' })).status, 401);
  assert.ok(!gdRecords.some(r => r.data === 'ordix-verify=123'), 'nothing happens before approval');
  const r = await owner('POST', `/api/infra/actions/${p.data.id}/approve`, { code: code(owner, 'owner@ordix.example') });
  assert.equal(r.data.status, 'done', JSON.stringify(r.data));
  const put = calls.filter(c => c.m === 'PUT' && c.url.includes('/records/TXT/')).at(-1)!;
  assert.deepEqual(put.body.map((x: any) => x.data).sort(), ['google-site-verification=abc', 'ordix-verify=123'], 'the existing TXT record is kept');
  assert.equal((await owner('POST', `/api/infra/actions/${p.data.id}/approve`, { code: code(owner, 'owner@ordix.example') })).status, 409);
});

test('company-email records and name servers need a second confirmation (typing the domain)', async () => {
  const p = await owner('POST', `/api/clients/${echelon}/infra/actions`, { provider: 'godaddy', action: 'godaddy.dns_delete', target: 'echelon.example', params: { type: 'MX', name: '@' } });
  assert.equal(p.data.destructive, true, JSON.stringify(p.data)); assert.match(p.data.summary, /company email/);
  let r = await owner('POST', `/api/infra/actions/${p.data.id}/approve`, { code: code(owner, 'owner@ordix.example') });
  assert.equal(r.data.status, 'approved');
  assert.ok(gdRecords.some(x => x.type === 'MX'), 'not run yet');
  assert.equal((await owner('POST', `/api/infra/actions/${p.data.id}/confirm`, { target: 'echelon' })).status, 400);
  r = await owner('POST', `/api/infra/actions/${p.data.id}/confirm`, { target: 'echelon.example' });
  assert.equal(r.data.status, 'done');
  assert.ok(!gdRecords.some(x => x.type === 'MX'));
  assert.equal(calls.filter(c => c.m === 'DELETE').at(-1)!.url, 'https://api.godaddy.com/v1/domains/echelon.example/records/MX/%40');

  const ns = await owner('POST', `/api/clients/${echelon}/infra/actions`, { provider: 'godaddy', action: 'godaddy.nameservers', target: 'echelon.example', params: { nameServers: 'ada.ns.cloudflare.com, bob.ns.cloudflare.com' } });
  assert.equal(ns.data.diff, '- ns1.domaincontrol.com\n- ns2.domaincontrol.com\n+ ada.ns.cloudflare.com\n+ bob.ns.cloudflare.com');
  await owner('POST', `/api/infra/actions/${ns.data.id}/approve`, { code: code(owner, 'owner@ordix.example') });
  assert.equal((await owner('POST', `/api/infra/actions/${ns.data.id}/confirm`, { target: 'echelon.example' })).data.status, 'done');
  assert.deepEqual(nameServers, ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com']);
});

test('Cloudflare uses the shared Ops code; AWS checks the key’s account every time', async () => {
  const p = await owner('POST', `/api/clients/${echelon}/infra/actions`, { provider: 'cloudflare', action: 'dns.upsert', target: 'echelon.example', params: { type: 'A', name: 'promo', content: '5.6.7.8' } });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  assert.match(p.data.diff, /\+ A promo\.echelon\.example → 5\.6\.7\.8 .* DNS only/);
  assert.equal((await owner('POST', `/api/infra/actions/${p.data.id}/approve`, { code: code(owner, 'owner@ordix.example') })).data.status, 'done');
  assert.ok(cfDns.some(r => r.name === 'promo.echelon.example'));

  let r = await owner('POST', `/api/clients/${echelon}/infra/read`, { provider: 'aws', what: 'lightsail.instances' });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data[0].name, 'echelon-app');
  assert.equal((await owner('POST', `/api/clients/${echelon}/infra/read`, { provider: 'aws', what: 's3.buckets' })).status, 403, 's3 isn’t on the list');
  awsAccount = '999988887777';
  r = await owner('POST', `/api/clients/${echelon}/infra/read`, { provider: 'aws', what: 'lightsail.instances' });
  assert.equal(r.status, 403); assert.match(r.data.error, /not the client’s; nothing was done/);
  awsAccount = '111122223333';
});

test('the database: owner-only approval, no edits, approvals expire after 24 hours', async () => {
  const p = await owner('POST', `/api/clients/${echelon}/infra/actions`, { provider: 'godaddy', action: 'godaddy.dns_upsert', target: 'echelon.example', params: { type: 'A', name: 'promo', content: '9.9.9.9' } });
  assert.throws(() => psql(cfg, `UPDATE infra_actions SET status = 'approved', approved_by = 'sam@ordix.example', approved_at = now() WHERE id = '${p.data.id}';`), /Only the agency owner/);
  assert.throws(() => psql(cfg, `UPDATE infra_actions SET diff = 'x' WHERE id = '${p.data.id}';`), /can't be edited/);
  assert.throws(() => psql(cfg, `DELETE FROM infra_actions WHERE id = '${p.data.id}';`));
  psql(cfg, `UPDATE infra_actions SET status = 'approved', approved_by = 'owner@ordix.example', approved_at = now() - interval '25 hours' WHERE id = '${p.data.id}';`);
  assert.throws(() => psql(cfg, `UPDATE infra_actions SET status = 'running' WHERE id = '${p.data.id}';`), /expired/);
  assert.throws(() => psql(cfg, `INSERT INTO infra_actions (agency_id, client_id, provider, action, target, summary, destructive, proposed_by)
    SELECT agency_id, id, 'godaddy', 'godaddy.dns_upsert', 'other.example', 'x', false, 'x' FROM clients WHERE id = '${echelon}';`), /allowed list/);
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'infra_actions';`) >= 8);
});
