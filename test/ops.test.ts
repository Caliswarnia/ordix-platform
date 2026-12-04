// Ops agent: staff-only access, allowlists, diffs, approval with an authenticator code, second confirmation, agent tokens.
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
import { lineDiff, signAws } from '../src/ops.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('ops');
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

// A fake Cloudflare, GitHub and AWS.
const dns: any[] = [
  { id: 'r1', type: 'CNAME', name: 'www.echelon.example', content: 'echelon.pages.dev', ttl: 1, proxied: false },
  { id: 'r2', type: 'MX', name: 'echelon.example', content: 'echelon-example.mail.protection.outlook.com', ttl: 3600, proxied: false, priority: 0 },
];
const calls: string[] = [];
let awsAccount = '111122223333';
const files: Record<string, string> = { 'build.py': 'TITLE = "Old"\nprint(TITLE)\n' };
const opsFetch = async (url: string, init: any = {}) => {
  const m = init.method ?? 'GET'; calls.push(`${m} ${url}`);
  const ok = (d: unknown) => ({ ok: true, status: 200, text: async () => typeof d === 'string' ? d : JSON.stringify(d) });
  const u = new URL(url);
  if (u.hostname === 'api.cloudflare.com') {
    assert.equal(init.headers.authorization, 'Bearer cf-token-for-echelon-zone-only');
    if (u.pathname.endsWith('/zones')) return ok({ result: u.searchParams.get('name') === 'echelon.example' ? [{ id: 'z1' }] : [] });
    if (u.pathname === '/client/v4/zones/z1/dns_records' && m === 'GET') return ok({ result: dns });
    if (u.pathname === '/client/v4/zones/z1/dns_records' && m === 'POST') { const r = { id: 'r' + (dns.length + 1), ...JSON.parse(init.body) }; dns.push(r); return ok({ result: r }); }
    const one = u.pathname.match(/dns_records\/(\w+)$/);
    if (one && m === 'PUT') { const i = dns.findIndex(r => r.id === one[1]); dns[i] = { id: one[1], ...JSON.parse(init.body) }; return ok({ result: dns[i] }); }
    if (one && m === 'DELETE') { dns.splice(dns.findIndex(r => r.id === one[1]), 1); return ok({ result: { id: one[1] } }); }
  }
  if (u.hostname === 'api.github.com') {
    if (u.pathname === '/repos/acme/echelon-site') return ok({ default_branch: 'main' });
    const f = u.pathname.match(/^\/repos\/acme\/echelon-site\/contents\/(.+)$/);
    if (f && m === 'GET') return files[f[1]] === undefined ? { ok: false, status: 404, text: async () => '{"message":"Not Found"}' } : ok({ sha: 'abc', content: Buffer.from(files[f[1]]).toString('base64') });
    if (f && m === 'PUT') { const b = JSON.parse(init.body); assert.equal(b.sha, 'abc'); files[f[1]] = Buffer.from(b.content, 'base64').toString(); return ok({ commit: { sha: 'def4567890' } }); }
  }
  if (u.hostname === 'sts.amazonaws.com') { assert.match(init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLEEXAMPLE12\//); return ok(`<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:iam::${awsAccount}:user/ops</Arn><Account>${awsAccount}</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`); }
  if (u.hostname.startsWith('lightsail.')) {
    if (init.headers['x-amz-target'].endsWith('GetInstances')) return ok({ instances: [{ name: 'echelon-app', state: { name: 'running' }, publicIpAddress: '3.3.3.3' }] });
    if (init.headers['x-amz-target'].endsWith('CreateInstanceSnapshot')) return ok({ operations: [{ id: 'op1' }] });
  }
  return { ok: false, status: 404, text: async () => '{"message":"Not Found"}' };
};

let owner: Awaited<ReturnType<typeof onboard>>, sam: Awaited<ReturnType<typeof onboard>>, echelon = '', health = '';
const code = (who: { secret: string }, email: string) => { psql(cfg, `UPDATE person_sign_in SET last_totp_step = NULL WHERE person_id = '${personId(email)}';`); return totp(fromBase32(who.secret), Math.floor(Date.now() / 30000)); };
const agent = (token: string) => async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json() as any };
};
before(async () => {
  createAgency(cfg, { name: 'Brightline Digital', slug: 'brightline', ownerEmail: 'dana@brightline.example', ownerName: 'Dana Ortiz' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'e'.repeat(64)), opsFetch: opsFetch as any });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('dana@brightline.example');
  await owner('POST', '/api/team', { fullName: 'Sam Patel', email: 'sam@brightline.example', template: 'seo_specialist' });
  sam = await onboard('sam@brightline.example');
});
after(() => { server.close(); drop(); });

test('line diffs show changes with a little context', () => {
  assert.equal(lineDiff('a\nb\nc', 'a\nB\nc'), '  a\n- b\n+ B\n  c');
  assert.match(lineDiff('1\n2\n3\n4\n5\n6\n7\n8', '1\n2\n3\n4\n5\n6\n7\nX'), /… 5 unchanged lines/);
});

test('AWS signing matches the published Signature Version 4 example', () => {
  const h = signAws({ method: 'GET', url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08', region: 'us-east-1', service: 'iam', body: '',
    headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' }, key: { id: 'AKIDEXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }, now: new Date('2015-08-30T12:36:00Z') });
  assert.match(h.authorization, /Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7$/);
});

test('only Ordix staff reach ops; agency members get nothing, in the app or the database', async () => {
  assert.equal((await owner('GET', '/api/ops')).status, 404);
  assert.equal((await owner('GET', '/api/session')).data.staff, false);
  psql(cfg, `INSERT INTO ordix_staff (person_id, added_by) VALUES ('${personId('dana@brightline.example')}', 'test');`);
  assert.equal((await owner('GET', '/api/session')).data.staff, true);
  assert.equal((await owner('GET', '/api/ops')).status, 200);
  assert.equal((await sam('GET', '/api/ops')).status, 404, 'other agency members never see it');
  assert.throws(() => psql(cfg, `SET ROLE ordix_member; SELECT * FROM ops_actions;`), /permission denied/);
  assert.throws(() => psql(cfg, `SET ROLE ordix_member; SELECT * FROM ordix_staff;`), /permission denied/);
});

test('clients: marketing-and-DNS-only clients never get AWS; forbidden AWS accounts are refused', async () => {
  psql(cfg, `INSERT INTO ops_forbidden_accounts VALUES ('999988887777', 'Health platform (BAA)');`);
  const save = (b: object) => owner('POST', '/api/ops/clients', b);
  const r1 = await save({ name: 'Echelon', agreement: 'Website and hosting services agreement, Dec 2026', scope: 'full', cloudflareZones: 'echelon.example', pagesProjects: 'echelon-site',
    githubRepos: 'acme/echelon-site', awsAccount: '111122223333', awsRegion: 'us-east-2', awsServices: ['lightsail'] });
  assert.equal(r1.status, 200); echelon = r1.data.id;
  assert.equal((await save({ name: 'Health offer', agreement: 'Marketing site and DNS agreement', scope: 'marketing_dns', cloudflareZones: 'offer.example', awsAccount: '111122223333', awsServices: ['s3'] })).status, 400);
  const r2 = await save({ name: 'Health offer', agreement: 'Marketing site and DNS agreement', scope: 'marketing_dns', cloudflareZones: 'offer.example', githubRepos: 'acme/offer-site' });
  assert.equal(r2.status, 200); health = r2.data.id;
  assert.match((await save({ id: echelon, name: 'Echelon', agreement: 'Website and hosting services agreement', scope: 'full', awsAccount: '999988887777', awsServices: ['lightsail'] })).data.error, /off limits/);
  assert.equal((await owner('POST', `/api/ops/clients/${health}/credentials`, { provider: 'aws', secret: '{"id":"AKIAEXAMPLEEXAMPLE12","secret":"x"}' })).status, 400);
  for (const [p, s] of [['cloudflare', 'cf-token-for-echelon-zone-only'], ['github', 'gh-token-for-echelon-site-only'], ['aws', '{"id":"AKIAEXAMPLEEXAMPLE12","secret":"s3cr3t"}']])
    assert.equal((await owner('POST', `/api/ops/clients/${echelon}/credentials`, { provider: p, secret: s, note: 'least privilege' })).status, 200);
  const ov = (await owner('GET', '/api/ops')).data;
  assert.equal(ov.clients.find((c: any) => c.id === echelon).credentials.length, 3);
  assert.ok(!JSON.stringify(ov).includes('cf-token') && !JSON.stringify(query(cfg, `SELECT json_agg(e) FROM ops_events e;`)).includes('ref'), 'secrets and references never shown or logged');
});

test('the agent proposes with a diff; staff approve with a code; destructive steps need a typed confirmation', async () => {
  const token = (await owner('POST', '/api/ops/tokens', { name: 'Claude' })).data.token as string;
  const bot = agent(token);
  assert.equal((await agent('ordix_ops_' + 'x'.repeat(32))('GET', '/ops-agent/clients')).status, 401);
  assert.equal((await bot('GET', '/ops-agent/clients')).data.length, 2);
  assert.equal((await bot('POST', '/ops-agent/read', { clientId: echelon, provider: 'cloudflare', what: 'dns.list', target: 'echelon.example' })).data.length, 2);
  assert.equal((await bot('POST', '/ops-agent/read', { clientId: echelon, provider: 'cloudflare', what: 'dns.list', target: 'offer.example' })).status, 403, 'another client’s zone');

  // A normal change: proposed by the agent, approved by staff with a code, run at once.
  const p = await bot('POST', '/ops-agent/actions', { clientId: echelon, provider: 'cloudflare', action: 'dns.upsert', target: 'echelon.example', params: { type: 'CNAME', name: 'www', content: 'echelon-new.pages.dev' } });
  assert.equal(p.status, 200);
  let a = (await bot('GET', `/ops-agent/actions/${p.data.id}`)).data;
  assert.equal(a.destructive, false); assert.match(a.diff, /- CNAME www\.echelon\.example → echelon\.pages\.dev[\s\S]*\+ CNAME www\.echelon\.example → echelon-new\.pages\.dev · ttl auto · DNS only/);
  assert.equal((await bot('POST', `/ops-agent/actions/${p.data.id}/approve`, { code: '000000' })).status, 404, 'the agent can’t approve');
  assert.equal((await sam('POST', `/api/ops/actions/${p.data.id}/approve`, { code: '000000' })).status, 404);
  assert.equal((await owner('POST', `/api/ops/actions/${p.data.id}/approve`, { code: '000000' })).status, 401);
  const ok = await owner('POST', `/api/ops/actions/${p.data.id}/approve`, { code: code(owner, 'dana@brightline.example') });
  assert.equal(ok.data.status, 'done', JSON.stringify(ok.data));
  assert.equal(dns.find(r => r.name === 'www.echelon.example').content, 'echelon-new.pages.dev');
  assert.equal(dns.find(r => r.name === 'www.echelon.example').proxied, false, 'stays DNS only');

  // A brand-new record (nothing to replace) is an ordinary change.
  const txt = await bot('POST', '/ops-agent/actions', { clientId: echelon, provider: 'cloudflare', action: 'dns.upsert', target: 'echelon.example', params: { type: 'TXT', name: '@', content: 'google-site-verification=abc' } });
  assert.equal(txt.status, 200, JSON.stringify(txt.data));
  assert.equal((await bot('GET', `/ops-agent/actions/${txt.data.id}`)).data.destructive, false);
  await owner('POST', `/api/ops/actions/${txt.data.id}/reject`, {});

  // Company email records and deletes need a second confirmation.
  const mx = await owner('POST', '/api/ops/actions', { clientId: echelon, provider: 'cloudflare', action: 'dns.upsert', target: 'echelon.example', params: { type: 'MX', name: '@', content: 'mx.other.example', replaceContent: 'echelon-example.mail.protection.outlook.com' } });
  assert.equal((await bot('GET', `/ops-agent/actions/${mx.data.id}`)).data.destructive, true);
  const del = await bot('POST', '/ops-agent/actions', { clientId: echelon, provider: 'cloudflare', action: 'dns.delete', target: 'echelon.example', params: { type: 'CNAME', name: 'www' } });
  assert.equal((await owner('POST', `/api/ops/actions/${del.data.id}/approve`, { code: code(owner, 'dana@brightline.example') })).data.next, 'confirm');
  assert.ok(dns.some(r => r.name === 'www.echelon.example'), 'nothing deleted before confirmation');
  assert.equal((await owner('POST', `/api/ops/actions/${del.data.id}/confirm`, { target: 'echelon' })).status, 400);
  assert.equal((await owner('POST', `/api/ops/actions/${del.data.id}/confirm`, { target: 'echelon.example' })).data.status, 'done');
  assert.ok(!dns.some(r => r.name === 'www.echelon.example'));
  assert.equal((await owner('POST', `/api/ops/actions/${mx.data.id}/reject`, {})).status, 200);

  // A code change shows a line diff and refuses if the file changed since (version sent).
  const gp = await bot('POST', '/ops-agent/actions', { clientId: echelon, provider: 'github', action: 'github.put_file', target: 'acme/echelon-site', params: { path: 'build.py', content: 'TITLE = "New"\nprint(TITLE)\n', message: 'Retitle' } });
  assert.match((await bot('GET', `/ops-agent/actions/${gp.data.id}`)).data.diff, /- TITLE = "Old"\n\+ TITLE = "New"/);
  assert.equal((await owner('POST', `/api/ops/actions/${gp.data.id}/approve`, { code: code(owner, 'dana@brightline.example') })).data.status, 'done');
  assert.equal(files['build.py'], 'TITLE = "New"\nprint(TITLE)\n');
  assert.equal((await bot('POST', '/ops-agent/actions', { clientId: echelon, provider: 'github', action: 'github.put_file', target: 'acme/other', params: { path: 'x', content: 'y', message: 'm' } })).status, 403);

  // AWS: the key must belong to the client's own account, checked on every use.
  const snap = await bot('POST', '/ops-agent/actions', { clientId: echelon, provider: 'aws', action: 'lightsail.snapshot', target: 'echelon-app', params: { snapshotName: 'before-change' } });
  assert.equal(snap.status, 200, JSON.stringify(snap.data));
  awsAccount = '999988887777';
  const bad = await owner('POST', `/api/ops/actions/${snap.data.id}/approve`, { code: code(owner, 'dana@brightline.example') });
  assert.equal(bad.data.status, 'failed'); assert.match(bad.data.error, /not the client’s/);
  assert.ok(!calls.some(c => c.includes('CreateInstanceSnapshot')));
  awsAccount = '111122223333';
  assert.equal((await bot('POST', '/ops-agent/actions', { clientId: health, provider: 'aws', action: 'lightsail.snapshot', target: 'x', params: {} })).status, 403, 'marketing-only client');

  // The database holds the line too.
  assert.throws(() => psql(cfg, `INSERT INTO ops_actions (client_id, provider, action, target, summary, destructive, proposed_by) VALUES ('${health}', 'cloudflare', 'dns.upsert', 'echelon.example', 'x', false, 'x');`), /allowed list/);
  assert.throws(() => psql(cfg, `UPDATE ops_actions SET status = 'running' WHERE id = '${mx.data.id}';`), /rejected to running/);
  assert.throws(() => psql(cfg, `UPDATE ops_actions SET diff = '' WHERE id = '${gp.data.id}';`), /can't be edited/);
  assert.throws(() => psql(cfg, `DELETE FROM ops_actions;`), /append-only/);
  assert.throws(() => psql(cfg, `DELETE FROM ops_events;`), /append-only/);
  assert.ok(query<number>(cfg, `SELECT count(*) FROM ops_events WHERE actor = 'agent:Claude';`) >= 4);
  assert.ok(query<number>(cfg, `SELECT count(*) FROM ops_events WHERE actor = 'dana@brightline.example' AND after ->> 'status' = 'approved';`) >= 3);

  // Revoked tokens stop working.
  const tid = (await owner('GET', '/api/ops')).data.tokens[0].id;
  await owner('POST', `/api/ops/tokens/${tid}/revoke`, {});
  assert.equal((await bot('GET', '/ops-agent/clients')).status, 401);
});
