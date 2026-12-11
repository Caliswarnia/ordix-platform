// X posting (017) against a simulated X API: connecting with OAuth 2.0 + PKCE (S256, verifier kept with the
// single-use state), the handle as the account, posting text and an uploaded image, the 280-character limit,
// rotating refresh tokens stored after every refresh (so a restarted server keeps working), a revoked grant
// marking the connection for reconnecting, and disconnecting revoking the token.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppServer } from '../src/server.ts';
import { LocalEncryptedStore } from '../src/secrets.ts';
import { createAgency } from '../src/access.ts';
import { issueTemporaryPassword, totp, fromBase32 } from '../src/auth.ts';
import { createX, xLength } from '../src/x.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('xposting');
const APP = { clientId: 'ordix-x-client', clientSecret: 'ordix-x-secret' };
const BASIC = `Basic ${Buffer.from(`${APP.clientId}:${APP.clientSecret}`).toString('base64')}`;
let challenge = '';
let refreshValid = new Set<string>(['refresh-1']);
let n = 1;
const access = new Set<string>(['access-1']);
const calls: { method: string; path: string; body: any; auth: string }[] = [];
const fakeX = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), method = init?.method ?? 'GET', auth = new Headers(init?.headers as HeadersInit).get('authorization') ?? '';
  const ct = new Headers(init?.headers as HeadersInit).get('content-type') ?? '';
  const body = !init?.body ? undefined : init.body instanceof FormData ? { segment_index: init.body.get('segment_index'), size: (init.body.get('media') as Blob).size } : ct.includes('json') ? JSON.parse(String(init.body)) : Object.fromEntries(new URLSearchParams(String(init.body)));
  calls.push({ method, path: u.pathname, body, auth });
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  if (u.pathname === '/2/oauth2/token') {
    if (auth !== BASIC) return json(401, { error: 'unauthorized_client' });
    if (body.grant_type === 'authorization_code') {
      const ok = body.code === 'good' && createHash('sha256').update(body.code_verifier ?? '').digest('base64url') === challenge && body.redirect_uri === 'https://app.ordixit.com/oauth/x/callback';
      return ok ? json(200, { token_type: 'bearer', access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 7200, scope: 'tweet.read tweet.write users.read media.write offline.access' })
        : json(400, { error: 'invalid_request', error_description: 'Value passed for the authorization code was invalid.' });
    }
    if (body.grant_type === 'refresh_token') {
      if (!refreshValid.has(body.refresh_token)) return json(400, { error: 'invalid_request', error_description: 'Value passed for the token was invalid.' });
      refreshValid.delete(body.refresh_token); n++;
      refreshValid.add(`refresh-${n}`); access.add(`access-${n}`);
      return json(200, { access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 7200, scope: 'tweet.read tweet.write users.read media.write offline.access' });
    }
  }
  if (u.pathname === '/2/oauth2/revoke') return auth === BASIC ? json(200, { revoked: true }) : json(401, {});
  const bearer = auth.replace(/^Bearer /, '');
  if (!access.has(bearer)) return json(401, { title: 'Unauthorized', detail: 'Unauthorized', status: 401 });
  if (u.pathname === '/2/media/metadata') return json(200, { data: { id: body?.id, associated_metadata: true } });
  if (u.pathname === '/2/users/me') return json(200, { data: { id: '1500', username: 'EchelonJobs', name: 'Echelon Staffing' } });
  if (u.pathname === '/2/media/upload/initialize') return body?.media_category === 'tweet_video' && body?.media_type === 'video/mp4' && body?.total_bytes > 0 ? json(200, { data: { id: '9200', media_key: '7_9200' } }) : json(400, { detail: 'bad init' });
  if (u.pathname === '/2/media/upload/9200/append') return json(200, {});
  if (u.pathname === '/2/media/upload/9200/finalize') return json(200, { data: { id: '9200', processing_info: { state: 'pending', check_after_secs: 1 } } });
  if (u.pathname === '/2/media/upload' && method === 'GET') return json(200, { data: { id: '9200', processing_info: { state: 'succeeded' } } });
  if (u.pathname === '/2/media/upload' && method === 'POST') return body?.media_category === 'tweet_image' && body?.media ? json(200, { data: { id: '9100', media_key: '3_9100' } }) : json(400, { detail: 'bad media' });
  if (u.pathname === '/2/tweets' && method === 'GET') return u.searchParams.get('tweet.fields') === 'public_metrics'
    ? json(200, { data: u.searchParams.get('ids')!.split(',').map(id => ({ id, text: 't', public_metrics: { like_count: 7, reply_count: 2, retweet_count: 3, quote_count: 1, impression_count: 950 } })) }) : json(400, {});
  if (u.pathname === '/2/tweets' && method === 'POST') return json(201, { data: { id: String(7000 + calls.length), text: body.text ?? '' } });
  return json(404, {});
}) as typeof fetch;

function client(base: () => string) {
  let cookie = '';
  return async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base() + path, { method, headers: { 'content-type': 'application/json', 'x-requested-with': 'ordix', cookie }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    return { status: r.status, data: (r.headers.get('content-type') ?? '').includes('json') ? await r.json() as any : await r.text() };
  };
}
const personId = (email: string) => query<string>(cfg, `SELECT to_json(id) FROM people WHERE email = '${email}';`);
let base = '';
async function onboard(email: string) {
  const temp = issueTemporaryPassword(cfg, personId(email), { resetMfa: false }, 't').temporaryPassword;
  const call = client(() => base);
  const r = await call('POST', '/auth/sign-in', { email, password: temp });
  psql(cfg, `UPDATE person_sign_in SET last_totp_step = NULL WHERE person_id = '${personId(email)}';`);
  await call('POST', '/auth/verify', { challenge: r.data.challenge, code: totp(fromBase32(r.data.secret), Math.floor(Date.now() / 30000)) });
  await call('POST', '/auth/password', { current: temp, next: `${email}-passphrase` });
  return call;
}

const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const mediaDir = mkdtempSync(join(tmpdir(), 'ordix-media-'));
const servers: Server[] = [];
/** A server process; a new one starts with no tokens in memory, like a restart. */
async function startServer() {
  const s = createAppServer({ db: cfg, secrets, mediaDir, x: createX(fakeX), xApp: APP, publicUrl: 'https://app.ordixit.com' });
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  servers.push(s);
  base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
const PNG = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
let owner: ReturnType<typeof client>, other: ReturnType<typeof client>;
let echelon = '';
const connection = () => query<{ id: string; status: string; account: string; ref: string | null }>(cfg,
  `SELECT json_build_object('id', id, 'status', status, 'account', account_email, 'ref', token_ref) FROM connections WHERE provider = 'x' AND status <> 'disconnected' ORDER BY connected_at DESC LIMIT 1;`);

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  await startServer();
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
});
after(() => { for (const s of servers) s.close(); drop(); });

test('X counts a link as 23 characters', () => {
  assert.equal(xLength('Hi https://example.com/a/very/long/path/that/goes/on'), 3 + 23);
  assert.equal(xLength('é👍'), 2);
});

test('connecting X uses PKCE (S256), keeps the verifier with the single-use state and records the handle', async () => {
  assert.equal((await other('POST', `/api/clients/${echelon}/connections/x`, {})).status, 403, 'another agency can’t connect for this client');
  const start = await owner('POST', `/api/clients/${echelon}/connections/x`, {});
  assert.equal(start.status, 200, JSON.stringify(start.data));
  const u = new URL(start.data.url);
  assert.equal(u.origin + u.pathname, 'https://x.com/i/oauth2/authorize');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://app.ordixit.com/oauth/x/callback');
  assert.deepEqual(u.searchParams.get('scope')!.split(' ').sort(), ['media.write', 'offline.access', 'tweet.read', 'tweet.write', 'users.read']);
  challenge = u.searchParams.get('code_challenge')!;
  const state = u.searchParams.get('state')!;
  assert.equal((await owner('POST', '/oauth/meta/finish', { query: `?state=${state}&code=good` })).status, 400, 'a state for X can’t finish as Meta');
  const start2 = await owner('POST', `/api/clients/${echelon}/connections/x`, {});
  challenge = new URL(start2.data.url).searchParams.get('code_challenge')!;
  const fin = await owner('POST', '/oauth/x/finish', { query: `?state=${new URL(start2.data.url).searchParams.get('state')}&code=good` });
  assert.equal(fin.status, 200, JSON.stringify(fin.data));
  assert.equal(fin.data.clientId, echelon);
  assert.equal((await owner('POST', '/oauth/x/finish', { query: `?state=${new URL(start2.data.url).searchParams.get('state')}&code=good` })).status, 400, 'single use');
  const list = (await owner('GET', `/api/clients/${echelon}/connections`)).data;
  const xc = list.find((c: { provider: string }) => c.provider === 'x');
  assert.equal(xc.account, '@EchelonJobs');
  assert.deepEqual(xc.properties.map((p: { kind: string; label: string; selected: boolean }) => [p.kind, p.label, p.selected]), [['x_account', '@EchelonJobs', true]]);
  assert.equal(query<number>(cfg, `SELECT count(*) FROM oauth_states WHERE pkce_verifier IS NOT NULL AND used_at IS NOT NULL;`), 0, 'used verifiers are cleared');
  const audit = query<string>(cfg, `SELECT to_json(coalesce(string_agg(coalesce(after::text, '') || coalesce(before::text, ''), ''), '')) FROM audit_log;`);
  assert.ok(!audit.includes('refresh-1') && !audit.includes('access-1'), 'tokens never reach the audit log');
  assert.equal((await owner('GET', `/api/clients/${echelon}/posts`)).data.xAccount, '@EchelonJobs');
});

test('posting to X: text with a link, and an image uploaded in Ordix; the 280-character limit is checked first', async () => {
  const up = await owner('POST', `/api/clients/${echelon}/media`, { data: PNG, name: 'jobs.png' });
  const long = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['x'], message: 'x'.repeat(260), link_url: 'https://echelonstaffingsolutions.com/jobs/' });
  assert.equal(long.status, 200, JSON.stringify(long.data));
  const r0 = await owner('POST', `/api/posts/${long.data.id}/submit`, {});
  assert.match(r0.data.error, /up to 280 characters.*285/);
  const ext = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['x'], message: 'Hiring', image_url: 'https://cdn.example/x.png' });
  assert.match((await owner('POST', `/api/posts/${ext.data.id}/submit`, {})).data.error, /upload the image in Ordix/);

  calls.length = 0;
  const d = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['x'], message: 'We’re hiring forklift operators in Columbus.', link_url: 'https://echelonstaffingsolutions.com/jobs/', image_url: up.data.url });
  const r = await owner('POST', `/api/posts/${d.data.id}/submit`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  assert.match(r.data.post.results.x.url, /^https:\/\/x\.com\/EchelonJobs\/status\/\d+$/);
  const upload = calls.find(c => c.path === '/2/media/upload')!;
  assert.equal(upload.body.media, readFileSync(join(mediaDir, up.data.url.split('/').pop())).toString('base64'));
  const tw = calls.find(c => c.path === '/2/tweets')!;
  assert.deepEqual(tw.body, { text: 'We’re hiring forklift operators in Columbus.\n\nhttps://echelonstaffingsolutions.com/jobs/', media: { media_ids: ['9100'] } });
  assert.equal(tw.auth, 'Bearer access-1');
  assert.ok(!calls.some(c => c.path === '/2/oauth2/token'), 'the fresh access token is reused');
});

test('X takes up to 4 images a post, each uploaded, all attached', async () => {
  const ups = [];
  for (let i = 0; i < 5; i++) ups.push((await owner('POST', `/api/clients/${echelon}/media`, { data: PNG, name: `p${i}.png` })).data.url);
  const five = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['x'], message: 'Five', image_url: ups[0], more_images: ups.slice(1) });
  assert.deepEqual(five.data.more_images, ups.slice(1));
  assert.match((await owner('POST', `/api/posts/${five.data.id}/submit`, {})).data.error, /X takes up to 4 images/);
  calls.length = 0;
  await owner('POST', `/api/clients/${echelon}/posts`, { ...five.data, more_images: ups.slice(1, 3) });
  const r = await owner('POST', `/api/posts/${five.data.id}/submit`, {});
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  assert.equal(calls.filter(c => c.path === '/2/media/upload').length, 3);
  assert.equal(calls.find(c => c.path === '/2/tweets')!.body.media.media_ids.length, 3);
});

test('an image description goes to X as the uploaded image’s alt text', async () => {
  const up = (await owner('POST', `/api/clients/${echelon}/media`, { data: PNG, name: 'alt.png' })).data.url;
  calls.length = 0;
  const d = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['x'], message: 'With alt', image_url: up, image_alts: ['Our team at the job fair'] });
  assert.equal((await owner('POST', `/api/posts/${d.data.id}/submit`, {})).data.post.status, 'published');
  assert.deepEqual(calls.find(c => c.path === '/2/media/metadata')!.body, { id: '9100', metadata: { alt_text: { text: 'Our team at the job fair' } } });
});

test('video posts to X: the library video is uploaded in 4 MB pieces, processed, then attached', async () => {
  const name = 'b'.repeat(32) + '.mp4';
  mkdirSync(join(mediaDir, 'video'), { recursive: true });
  writeFileSync(join(mediaDir, 'video', name), Buffer.alloc(9 * 1024 * 1024 + 5, 7));
  const vid = query<string>(cfg, `INSERT INTO video_files (agency_id, client_id, file_name, content_type, bytes, duration, width, height, source, created_by)
    SELECT agency_id, id, '${name}', 'video/mp4', ${9 * 1024 * 1024 + 5}, 30, 1280, 720, 'upload', 'owner@ordix.example' FROM clients WHERE id = '${echelon}' RETURNING to_json(id);`);
  calls.length = 0;
  const d = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['x'], message: 'A day on the floor', video_id: vid });
  const r = await owner('POST', `/api/posts/${d.data.id}/submit`, {});
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  assert.deepEqual(calls.filter(c => c.path === '/2/media/upload/9200/append').map(c => [c.body.segment_index, c.body.size]),
    [['0', 4194304], ['1', 4194304], ['2', 1048581]]);
  assert.ok(calls.some(c => c.path === '/2/media/upload' && c.method === 'GET'), 'waited for processing');
  assert.deepEqual(calls.find(c => c.path === '/2/tweets')!.body, { text: 'A day on the floor', media: { media_ids: ['9200'] } });
  query(cfg, `UPDATE video_files SET duration = 200 WHERE id = '${vid}'; SELECT 'null'::json;`);
  const long = await owner('POST', `/api/posts/${(await owner('POST', `/api/posts/${d.data.id}/duplicate`, {})).data.post.id}/submit`, {});
  assert.match(long.data.error, /2 minutes 20 seconds/);
});

test('refresh tokens rotate: each refresh stores the new one, so a restarted server keeps posting', async () => {
  const before1 = connection();
  await startServer();                                   // no tokens in memory: must refresh with refresh-1
  const a = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['x'], message: 'Second post' });
  const r = await owner('POST', `/api/posts/${a.data.id}/submit`, {});
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  const after1 = connection();
  assert.notEqual(after1.ref, before1.ref, 'the rotated refresh token replaced the old one');
  assert.throws(() => secrets.get(before1.ref!), 'the old one is deleted');
  assert.equal(JSON.parse(secrets.get(after1.ref!)).refreshToken, 'refresh-2');
  await startServer();                                   // again: refresh-1 is dead, refresh-2 must be used
  const b = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['x'], message: 'Third post' });
  assert.equal((await owner('POST', `/api/posts/${b.data.id}/submit`, {})).data.post.status, 'published');
  assert.equal(JSON.parse(secrets.get(connection().ref!)).refreshToken, 'refresh-3');
});

test('X likes, replies, reposts and views are read back for published posts', async () => {
  const { createSocial } = await import('../src/social.ts');
  const { createConnections } = await import('../src/connections.ts');
  const x = createX(fakeX);
  const conns = createConnections({ db: cfg, secrets, google: {} as any, meta: {} as any, x, xApp: APP, publicUrl: 'https://app.ordixit.com' });
  const social = createSocial({ db: cfg, connections: conns, meta: {} as any, x, mediaDir, publicUrl: 'https://app.ordixit.com' });
  calls.length = 0;
  assert.equal(await social.refreshStats(), 6);
  assert.equal(calls.filter(c => c.method === 'GET' && c.path === '/2/tweets').length, 1, 'one read for all of the client’s posts');
  const p = (await owner('GET', `/api/clients/${echelon}/posts`)).data.posts.find((x: any) => x.results?.x?.id);
  assert.deepEqual(p.metrics.x, { likes: 7, comments: 2, shares: 4, views: 950, at: p.metrics.x.at });
});

test('a revoked X grant marks the connection for reconnecting; disconnecting revokes the token', async () => {
  refreshValid = new Set();                              // the account owner revoked Ordix in X
  await startServer();
  const a = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['x'], message: 'Fourth post' });
  const r = await owner('POST', `/api/posts/${a.data.id}/submit`, {});
  assert.equal(r.data.post.status, 'failed');
  assert.match(r.data.post.results.x.error, /Reconnect the X account/);
  assert.equal(connection().status, 'needs_reconnect');
  calls.length = 0;
  const id = connection().id;
  assert.equal((await owner('POST', `/api/connections/${id}/disconnect`, {})).status, 200);
  const rv = calls.find(c => c.path === '/2/oauth2/revoke');
  assert.equal(rv?.auth, BASIC);
  assert.equal(rv?.body.token, 'refresh-4', 'the newest refresh token (the stats read rotated it once more)');
  assert.equal(query<string>(cfg, `SELECT to_json(status) FROM connections WHERE id = '${id}';`), 'disconnected');
});
