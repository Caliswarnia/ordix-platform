// YouTube posting (068) against a simulated Google sign-in and YouTube Data API: the Google sign-in asks for YouTube,
// the login's channel becomes a property, YouTube posts need a video, a title, an audience and a made-for-kids answer,
// the video goes up in 8 MB resumable pieces, YouTube's errors come back in plain words, and views, likes and comments
// are read back.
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
import { createGoogle, GOOGLE_SCOPES, type FetchFn } from '../src/google.ts';
import { createYouTube, youtubeTitle } from '../src/youtube.ts';
import { createConnections } from '../src/connections.ts';
import { createSocial } from '../src/social.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('youtube');
const APP = { clientId: 'g-id', clientSecret: 'g-secret' };
const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`;
const fakeGoogle: FetchFn = async (url, init) => {
  const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
  if (url === 'https://oauth2.googleapis.com/token') {
    const form = new URLSearchParams(init?.body ?? '');
    if (form.get('grant_type') === 'authorization_code') return json(200, { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, scope: GOOGLE_SCOPES.join(' '), id_token: idToken('lena@echelon.example') });
    return json(200, { access_token: 'access-1', expires_in: 3600 });
  }
  return json(200, {});
};
const calls: { method: string; url: string; headers: Headers; body: any }[] = [];
let quotaGone = false;
const fakeYt = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input), method = init?.method ?? 'GET', headers = new Headers(init?.headers as HeadersInit);
  const raw = init?.body;
  const body = typeof raw === 'string' ? JSON.parse(raw) : raw ? { bytes: (raw as Uint8Array).length } : undefined;
  calls.push({ method, url, headers, body });
  const json = (status: number, b: unknown, h: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', ...h } });
  if (headers.get('authorization') !== 'Bearer access-1') return json(401, { error: { code: 401, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } });
  if (url.startsWith('https://www.googleapis.com/youtube/v3/channels?')) return json(200, { items: [{ id: 'UC123', snippet: { title: 'Echelon Staffing', customUrl: '@echelonstaffing' } }] });
  if (url.startsWith('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable')) {
    if (quotaGone) return json(403, { error: { code: 403, message: 'quota', errors: [{ reason: 'quotaExceeded' }] } });
    return new Response(null, { status: 200, headers: { location: 'https://upload.youtube.example/session/1' } });
  }
  if (url === 'https://upload.youtube.example/session/1') {
    const [, last, total] = headers.get('content-range')!.match(/^bytes \d+-(\d+)\/(\d+)$/)!;
    return Number(last) + 1 < Number(total) ? new Response(null, { status: 308, headers: { range: `bytes=0-${last}` } }) : json(201, { id: 'vid-abc', status: { uploadStatus: 'uploaded' } });
  }
  if (url.startsWith('https://www.googleapis.com/youtube/v3/videos?part=statistics')) return json(200, { items: [{ id: 'vid-abc', statistics: { viewCount: '1200', likeCount: '64', commentCount: '7', favoriteCount: '0' } }] });
  return json(404, { error: { code: 404, message: url } });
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
const BYTES = 20 * 1024 * 1024 + 11;
const post = (id: string) => query<any>(cfg, `SELECT to_json(p) FROM social_posts p WHERE id = '${id}';`);

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets, mediaDir, google: createGoogle({ fetchFn: fakeGoogle }), googleApp: APP, youtube: createYouTube(fakeYt), publicUrl: 'https://app.ordixit.com' });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
  const name = 'd'.repeat(32) + '.mp4';
  mkdirSync(join(mediaDir, 'video'), { recursive: true });
  writeFileSync(join(mediaDir, 'video', name), Buffer.alloc(BYTES, 7));
  vid = query<string>(cfg, `INSERT INTO video_files (agency_id, client_id, file_name, content_type, bytes, duration, width, height, source, created_by)
    SELECT agency_id, id, '${name}', 'video/mp4', ${BYTES}, 50, 1080, 1920, 'upload', 'owner@ordix.example' FROM clients WHERE id = '${echelon}' RETURNING to_json(id);`);
});
after(() => { server.close(); drop(); });

test('titles: the first line, without < and >, cut at 100 characters', () => {
  assert.equal(youtubeTitle('', 'A day on the <floor>\nmore'), 'A day on the floor');
  assert.equal(youtubeTitle('Own title', 'x'), 'Own title');
  assert.equal([...youtubeTitle('', 'é'.repeat(120))].length, 100);
});

test('the Google sign-in asks for YouTube and the login’s channel becomes a property', async () => {
  const r = await owner('POST', `/api/clients/${echelon}/connections/google`, {});
  const scope = new URL(r.data.url).searchParams.get('scope')!;
  assert.match(scope, /auth\/youtube\.upload/); assert.match(scope, /auth\/youtube\.readonly/);
  assert.equal((await owner('POST', '/oauth/google/finish', { query: `?state=${new URL(r.data.url).searchParams.get('state')}&code=good` })).status, 200);
  const g = (await owner('GET', `/api/clients/${echelon}/connections`)).data.find((c: any) => c.provider === 'google');
  assert.deepEqual(g.properties.filter((p: any) => p.kind === 'youtube_channel').map((p: any) => [p.label, p.selected]), [['Echelon Staffing (@echelonstaffing)', true]]);
  assert.equal((await owner('GET', `/api/clients/${echelon}/posts`)).data.youtubeChannel, 'Echelon Staffing (@echelonstaffing)');
});

test('YouTube posts need a video, a title, an audience and a made-for-kids answer; the video goes up in 8 MB pieces', async () => {
  const bad = async (b: any) => (await owner('POST', `/api/posts/${(await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['youtube'], ...b })).data.id}/submit`, {})).data.error;
  assert.match(await bad({ message: 'Hi', youtube_privacy: 'public', youtube_kids: false }), /need a video/);
  assert.match(await bad({ message: '', video_id: vid, youtube_privacy: 'public', youtube_kids: false }), /title/);
  assert.match(await bad({ message: 'Hi', video_id: vid, youtube_kids: false }), /who can see/);
  assert.match(await bad({ message: 'Hi', video_id: vid, youtube_privacy: 'public' }), /made for kids/);

  calls.length = 0;
  const d = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['youtube'], message: 'A day on the floor\nWarehouse shifts in Phoenix.', link_url: 'https://echelonstaffingsolutions.com/jobs',
    video_id: vid, youtube_title: '', youtube_privacy: 'unlisted', youtube_kids: false, youtube_synthetic: true });
  const r = (await owner('POST', `/api/posts/${d.data.id}/submit`, {})).data.post;
  assert.equal(r.status, 'published', JSON.stringify(r.results));
  assert.deepEqual(r.results.youtube, { id: 'vid-abc', url: 'https://www.youtube.com/watch?v=vid-abc' });
  const start = calls[0];
  assert.equal(start.headers.get('x-upload-content-length'), String(BYTES));
  assert.deepEqual(start.body, { snippet: { title: 'A day on the floor', description: 'A day on the floor\nWarehouse shifts in Phoenix.\n\nhttps://echelonstaffingsolutions.com/jobs', categoryId: '22' },
    status: { privacyStatus: 'unlisted', selfDeclaredMadeForKids: false, containsSyntheticMedia: true } });
  const MB8 = 8 * 1024 * 1024;
  assert.deepEqual(calls.filter(c => c.method === 'PUT').map(c => c.headers.get('content-range')),
    [`bytes 0-${MB8 - 1}/${BYTES}`, `bytes ${MB8}-${2 * MB8 - 1}/${BYTES}`, `bytes ${2 * MB8}-${BYTES - 1}/${BYTES}`]);

  quotaGone = true;
  const e = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['youtube'], message: 'Second', video_id: vid, youtube_privacy: 'public', youtube_kids: false });
  const er = (await owner('POST', `/api/posts/${e.data.id}/submit`, {})).data.post;
  assert.deepEqual([er.status, er.results.youtube.error], ['failed', 'The Google Cloud project’s YouTube limit for today is used up. Try again tomorrow.']);
  quotaGone = false;

  const conns = createConnections({ db: cfg, secrets, google: createGoogle({ fetchFn: fakeGoogle }), googleApp: APP, meta: {} as any, youtube: createYouTube(fakeYt), publicUrl: 'https://app.ordixit.com' });
  const social = createSocial({ db: cfg, connections: conns, meta: {} as any, youtube: createYouTube(fakeYt), mediaDir, publicUrl: 'https://app.ordixit.com' });
  await social.refreshStats();
  const m = query<any>(cfg, `SELECT to_json(m) FROM social_metrics m WHERE network = 'youtube' AND post_id = '${d.data.id}';`);
  assert.deepEqual([m.views, m.likes, m.comments, m.error], [1200, 64, 7, null]);
  assert.ok(calls.some(c => c.url === 'https://www.googleapis.com/youtube/v3/videos?part=statistics&id=vid-abc'));
});
