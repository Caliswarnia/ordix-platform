// TikTok posting (065) against a simulated TikTok Login Kit and Content Posting API: connecting (the creator as the
// account), the post editor's options from creator_info, drafts that need a video and a chosen audience, the video
// uploaded in one piece (FILE_UPLOAD), an audience the account no longer allows refused before anything is sent,
// the background publish followed up by the scheduler (posted, or failed with TikTok's reason), and rotating
// refresh tokens.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppServer } from '../src/server.ts';
import { LocalEncryptedStore } from '../src/secrets.ts';
import { createAgency } from '../src/access.ts';
import { issueTemporaryPassword, totp, fromBase32 } from '../src/auth.ts';
import { createTikTok, tiktokChunks } from '../src/tiktok.ts';
import { createConnections } from '../src/connections.ts';
import { createSocial } from '../src/social.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('tiktokposts');
const APP = { clientId: 'tt-key', clientSecret: 'tt-secret' };
const calls: { method: string; path: string; body: any; auth: string; headers: Headers }[] = [];
let access = new Set(['at-1']), refresh = new Set(['rt-1']), n = 1;
let privacy = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY'];
let statusFor: Record<string, any> = {};
const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const ok = (data: unknown) => json(200, { data, error: { code: 'ok', message: '', log_id: 'l' } });
const fake = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), method = init?.method ?? 'GET', headers = new Headers(init?.headers as HeadersInit), auth = headers.get('authorization') ?? '';
  const raw = init?.body;
  const body = typeof raw === 'string' ? (headers.get('content-type')?.includes('json') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))) : raw ? { bytes: (raw as Uint8Array).length } : {};
  calls.push({ method, path: u.pathname, body, auth, headers });
  if (u.pathname === '/v2/oauth/token/') {
    if (body.client_key !== APP.clientId || body.client_secret !== APP.clientSecret) return json(400, { error: 'invalid_client', error_description: 'bad client' });
    if (body.grant_type === 'authorization_code') {
      if (body.code !== 'good' || body.redirect_uri !== 'https://app.ordixit.com/oauth/tiktok_social/callback') return json(400, { error: 'invalid_grant', error_description: 'bad code' });
      return json(200, { access_token: 'at-1', expires_in: 7200, refresh_token: 'rt-1', refresh_expires_in: 15552000, open_id: 'open-1', scope: 'user.info.basic,video.publish', token_type: 'Bearer' });
    }
    if (!refresh.has(body.refresh_token)) return json(400, { error: 'invalid_grant', error_description: 'refresh token expired' });
    refresh.delete(body.refresh_token); n++;
    access.add(`at-${n}`); refresh.add(`rt-${n}`);
    return json(200, { access_token: `at-${n}`, expires_in: 7200, refresh_token: `rt-${n}`, open_id: 'open-1', scope: 'user.info.basic,video.publish' });
  }
  if (u.hostname === 'upload.tiktokapis.example') return new Response(null, { status: 201 });
  if (!access.has(auth.replace('Bearer ', ''))) return json(401, { data: {}, error: { code: 'access_token_invalid', message: 'expired', log_id: 'l' } });
  switch (u.pathname) {
    case '/v2/user/info/': return ok({ user: { open_id: 'open-1', display_name: 'Echelon Staffing' } });
    case '/v2/post/publish/creator_info/query/': return ok({ creator_nickname: 'Echelon Staffing', creator_username: 'echelonjobs', privacy_level_options: privacy,
      comment_disabled: false, duet_disabled: true, stitch_disabled: false, max_video_post_duration_sec: 600 });
    case '/v2/post/publish/video/init/': return ok({ publish_id: `pub-${calls.length}`, upload_url: 'https://upload.tiktokapis.example/up' });
    case '/v2/video/query/': return u.searchParams.get('fields') === 'id,like_count,comment_count,share_count,view_count'
      ? ok({ videos: body.filters.video_ids.filter((id: string) => id === '7311111111').map((id: string) => ({ id, like_count: 42, comment_count: 5, share_count: 3, view_count: 1900 })) })
      : json(400, { data: {}, error: { code: 'invalid_params', message: 'fields', log_id: 'l' } });
    case '/v2/post/publish/status/fetch/': return ok(statusFor[body.publish_id] ?? { status: 'PROCESSING_DOWNLOAD' });
  }
  return json(404, { data: {}, error: { code: 'not_found', message: u.pathname, log_id: 'l' } });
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
let base = '';
async function onboard(email: string) {
  const temp = issueTemporaryPassword(cfg, personId(email), { resetMfa: false }, 't').temporaryPassword;
  const call = client();
  const r = await call('POST', '/auth/sign-in', { email, password: temp });
  psql(cfg, `UPDATE person_sign_in SET last_totp_step = NULL WHERE person_id = '${personId(email)}';`);
  await call('POST', '/auth/verify', { challenge: r.data.challenge, code: totp(fromBase32(r.data.secret), Math.floor(Date.now() / 30000)) });
  await call('POST', '/auth/password', { current: temp, next: `${email}-passphrase` });
  return call;
}

const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const mediaDir = mkdtempSync(join(tmpdir(), 'ordix-media-'));
let server: Server, owner: ReturnType<typeof client>, echelon = '', vid = '';
const BYTES = 6 * 1024 * 1024 + 3;
const post = (id: string) => query<any>(cfg, `SELECT to_json(p) FROM social_posts p WHERE id = '${id}';`);

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets, mediaDir, tiktok: createTikTok(fake), tiktokSocialApp: APP, publicUrl: 'https://app.ordixit.com' });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
  const name = 'c'.repeat(32) + '.mp4';
  mkdirSync(join(mediaDir, 'video'), { recursive: true });
  writeFileSync(join(mediaDir, 'video', name), Buffer.alloc(BYTES, 7));
  vid = query<string>(cfg, `INSERT INTO video_files (agency_id, client_id, file_name, content_type, bytes, duration, width, height, source, created_by)
    SELECT agency_id, id, '${name}', 'video/mp4', ${BYTES}, 45, 1080, 1920, 'upload', 'owner@ordix.example' FROM clients WHERE id = '${echelon}' RETURNING to_json(id);`);
});
after(() => { server.close(); drop(); });

test('chunks: one piece up to 64 MB, then 32 MB pieces with the last taking the rest', () => {
  assert.deepEqual(tiktokChunks(10), { chunkSize: 10, count: 1 });
  assert.deepEqual(tiktokChunks(64 * 1024 * 1024), { chunkSize: 64 * 1024 * 1024, count: 1 });
  assert.deepEqual(tiktokChunks(100 * 1024 * 1024), { chunkSize: 32 * 1024 * 1024, count: 3 });
});

test('connecting TikTok for posting signs in with Login Kit and records the creator', async () => {
  const start = await owner('POST', `/api/clients/${echelon}/connections/tiktok_social`, {});
  assert.equal(start.status, 200, JSON.stringify(start.data));
  const u = new URL(start.data.url);
  assert.equal(u.origin + u.pathname, 'https://www.tiktok.com/v2/auth/authorize/');
  assert.equal(u.searchParams.get('client_key'), 'tt-key');
  assert.equal(u.searchParams.get('scope'), 'user.info.basic,video.publish,video.list');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://app.ordixit.com/oauth/tiktok_social/callback');
  const fin = await owner('POST', '/oauth/tiktok_social/finish', { query: `?state=${u.searchParams.get('state')}&code=good` });
  assert.equal(fin.status, 200, JSON.stringify(fin.data));
  const c = (await owner('GET', `/api/clients/${echelon}/connections`)).data.find((x: any) => x.provider === 'tiktok_social');
  assert.equal(c.account, 'TikTok: Echelon Staffing');
  assert.deepEqual(c.properties.map((p: any) => [p.kind, p.label, p.selected]), [['tiktok_account', 'Echelon Staffing', true]]);
  assert.equal((await owner('GET', `/api/clients/${echelon}/posts`)).data.tiktokAccount, 'Echelon Staffing');
  const cr = await owner('GET', `/api/clients/${echelon}/tiktok-creator`);
  assert.deepEqual([cr.data.nickname, cr.data.privacy.length, cr.data.duetOff, cr.data.maxSeconds], ['Echelon Staffing', 3, true, 600]);
});

test('TikTok posts need a video and a chosen audience; the video is uploaded, then the scheduler follows the publish up', async () => {
  const noVid = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['tiktok'], message: 'Hiring this week', tiktok_privacy: 'PUBLIC_TO_EVERYONE' });
  assert.match((await owner('POST', `/api/posts/${noVid.data.id}/submit`, {})).data.error, /need a video/);
  const noPriv = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['tiktok'], message: 'Hiring this week', video_id: vid });
  assert.match((await owner('POST', `/api/posts/${noPriv.data.id}/submit`, {})).data.error, /who can see/);
  const branded = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['tiktok'], message: 'x', video_id: vid, tiktok_privacy: 'SELF_ONLY', tiktok_promo: 'paid_partnership' });
  assert.match((await owner('POST', `/api/posts/${branded.data.id}/submit`, {})).data.error, /can’t be “Only me”/);

  calls.length = 0;
  const d = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['tiktok'], message: 'A day on the floor #warehouse', link_url: 'https://echelonstaffingsolutions.com/jobs',
    video_id: vid, tiktok_privacy: 'PUBLIC_TO_EVERYONE', tiktok_comments: true, tiktok_duet: true, tiktok_stitch: false, tiktok_promo: 'own_brand' });
  assert.equal(d.status, 200, JSON.stringify(d.data));
  const r = await owner('POST', `/api/posts/${d.data.id}/submit`, {});
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  assert.equal(r.data.post.results.tiktok.pending, true);
  const init = calls.find(c => c.path === '/v2/post/publish/video/init/')!;
  assert.deepEqual(init.body, { post_info: { title: 'A day on the floor #warehouse\n\nhttps://echelonstaffingsolutions.com/jobs', privacy_level: 'PUBLIC_TO_EVERYONE',
    disable_comment: false, disable_duet: true, disable_stitch: true, brand_content_toggle: false, brand_organic_toggle: true },
    source_info: { source: 'FILE_UPLOAD', video_size: BYTES, chunk_size: BYTES, total_chunk_count: 1 } }, 'Duet off because the account turned it off');
  const put = calls.find(c => c.method === 'PUT')!;
  assert.equal(put.body.bytes, BYTES);
  assert.equal(put.headers.get('content-range'), `bytes 0-${BYTES - 1}/${BYTES}`);
  assert.equal(put.headers.get('content-type'), 'video/mp4');

  // A second post TikTok will refuse while processing.
  const e = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['tiktok'], message: 'Second', video_id: vid, tiktok_privacy: 'SELF_ONLY' });
  const er = (await owner('POST', `/api/posts/${e.data.id}/submit`, {})).data.post;

  // The scheduler (a separate process: no tokens in memory, so it refreshes) checks both.
  const conns = createConnections({ db: cfg, secrets, google: {} as any, meta: {} as any, tiktok: createTikTok(fake), tiktokSocialApp: APP, publicUrl: 'https://app.ordixit.com' });
  const social = createSocial({ db: cfg, connections: conns, meta: {} as any, tiktok: createTikTok(fake), mediaDir, publicUrl: 'https://app.ordixit.com' });
  assert.equal(await social.checkTikTok(), 2);
  assert.equal(post(d.data.id).results.tiktok.pending, true, 'still processing: left alone');
  statusFor[r.data.post.results.tiktok.publishId] = { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [7311111111] };
  statusFor[er.results.tiktok.publishId] = { status: 'FAILED', fail_reason: 'spam_risk_too_many_posts' };
  await social.checkTikTok();
  const done = post(d.data.id), failed = post(e.data.id);
  assert.deepEqual([done.status, done.results.tiktok.id, done.results.tiktok.pending], ['published', '7311111111', undefined]);
  assert.deepEqual([failed.status, failed.results.tiktok.error], ['failed', 'TikTok’s daily post limit for this account is reached. Try tomorrow.']);
  assert.ok(failed.failure_notified_at === null, 'the usual failure email goes out');
  assert.equal(await social.checkTikTok(), 0, 'nothing left to follow up');
  assert.ok(refresh.has('rt-2') && !refresh.has('rt-1'), 'the scheduler refreshed and the rotated token was used');
  const stored = query<string>(cfg, `SELECT to_json(token_ref) FROM connections WHERE provider = 'tiktok_social' AND status = 'connected';`);
  assert.equal(JSON.parse(secrets.get(stored)).refreshToken, 'rt-2', 'the new refresh token was stored');
});

test('an audience the account no longer allows is refused before anything is uploaded', async () => {
  privacy = ['FOLLOWER_OF_CREATOR', 'SELF_ONLY'];
  calls.length = 0;
  const d = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['tiktok'], message: 'Third', video_id: vid, tiktok_privacy: 'PUBLIC_TO_EVERYONE' });
  const r = (await owner('POST', `/api/posts/${d.data.id}/submit`, {})).data.post;
  assert.equal(r.status, 'failed');
  assert.match(r.results.tiktok.error, /isn’t available .*Followers, Only me/);
  assert.ok(!calls.some(c => c.path === '/v2/post/publish/video/init/'));
});

test('numbers: public TikTok posts get likes, comments, shares and views; processing and private ones are skipped', async () => {
  const conns = createConnections({ db: cfg, secrets, google: {} as any, meta: {} as any, tiktok: createTikTok(fake), tiktokSocialApp: APP, publicUrl: 'https://app.ordixit.com' });
  const social = createSocial({ db: cfg, connections: conns, meta: {} as any, tiktok: createTikTok(fake), mediaDir, publicUrl: 'https://app.ordixit.com' });
  // One more post that TikTok finished but didn't make public (no post id): nothing to read.
  privacy = ['PUBLIC_TO_EVERYONE', 'SELF_ONLY'];
  const d = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['tiktok'], message: 'Private', video_id: vid, tiktok_privacy: 'SELF_ONLY' });
  const pub = (await owner('POST', `/api/posts/${d.data.id}/submit`, {})).data.post.results.tiktok.publishId;
  statusFor[pub] = { status: 'PUBLISH_COMPLETE' };
  await social.checkTikTok();
  calls.length = 0;
  await social.refreshStats();
  const q = calls.filter(c => c.path === '/v2/video/query/');
  assert.equal(q.length, 1);
  assert.deepEqual(q[0].body.filters.video_ids, ['7311111111']);
  const m = query<any>(cfg, `SELECT to_json(m) FROM social_metrics m WHERE network = 'tiktok';`);
  assert.deepEqual([m.likes, m.comments, m.shares, m.views, m.error], [42, 5, 3, 1900, null]);
});
