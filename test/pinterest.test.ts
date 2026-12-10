// Pinterest posting (073) against a simulated Pinterest API v5: connecting an account (code → tokens with Basic auth
// → account → boards), boards as properties with one chosen, image Pins with title, description and link, the limits,
// plain-word errors, the access token renewed with the refresh token, and numbers.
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
import { createPinterest, pinterestTitle } from '../src/pinterest.ts';
import { createConnections } from '../src/connections.ts';
import { createSocial } from '../src/social.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('pinterest');
const APP = { clientId: 'pin-app', clientSecret: 'pin-secret' };
const API = 'https://api.pinterest.com/v5';
const calls: { method: string; url: string; body: string; auth: string | null }[] = [];
let refreshed = 0, failPin = 0;
const fakePinterest = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input), method = init?.method ?? 'GET', h = new Headers(init?.headers as HeadersInit), body = typeof init?.body === 'string' ? init.body : '';
  calls.push({ method, url, body, auth: h.get('authorization') });
  const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  if (url === `${API}/oauth/token`) {
    if (h.get('authorization') !== `Basic ${Buffer.from('pin-app:pin-secret').toString('base64')}`) return json(401, { code: 2, message: 'Authentication failed.' });
    const f = new URLSearchParams(body);
    if (f.get('grant_type') === 'refresh_token') { refreshed++; return json(200, { access_token: 'pina-2', expires_in: 2592000, token_type: 'bearer' }); }
    return f.get('code') === 'good' ? json(200, { access_token: 'pina-1', refresh_token: 'pinr-1', expires_in: 2592000, refresh_token_expires_in: 31536000, scope: 'boards:read,pins:read,pins:write,user_accounts:read' })
      : json(400, { code: 1, message: 'Invalid authorization code' });
  }
  if (!/^Bearer pina-/.test(h.get('authorization') ?? '')) return json(401, { code: 2, message: 'Authentication failed.' });
  if (url === `${API}/user_account`) return json(200, { username: 'echelonstaffing', account_type: 'BUSINESS' });
  if (url.startsWith(`${API}/boards?`)) return new URL(url).searchParams.get('bookmark')
    ? json(200, { items: [{ id: 'b3', name: 'Office life', privacy: 'SECRET' }], bookmark: null })
    : json(200, { items: [{ id: 'b1', name: 'Jobs in Phoenix', privacy: 'PUBLIC' }, { id: 'b2', name: 'Hiring tips', privacy: 'PUBLIC' }], bookmark: 'next' });
  if (url === `${API}/pins` && method === 'POST') {
    if (failPin) { failPin--; return json(400, { code: 3, message: 'Sorry! We could not fetch the image.' }); }
    return json(201, { id: `pin-${calls.length}`, board_id: JSON.parse(body).board_id });
  }
  if (/\/pins\/pin-\d+\/analytics\?/.test(url)) return json(200, { all: { summary_metrics: { IMPRESSION: 1200, SAVE: 35, PIN_CLICK: 80, OUTBOUND_CLICK: 22 } } });
  return json(404, { code: 404, message: 'not found' });
}) as typeof fetch;

let base = '';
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

const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const mediaDir = mkdtempSync(join(tmpdir(), 'ordix-media-'));
const pinterest = createPinterest(fakePinterest);
let server: Server, owner: ReturnType<typeof client>, echelon = '';
const PUB = 'https://app.ordixit.com';
const IMG = `${PUB}/media/${'a'.repeat(32)}.jpg`;

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets, mediaDir, pinterest, pinterestApp: APP, publicUrl: PUB });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
});
after(() => { server.close(); drop(); });

test('Pin titles: the first non-empty line, cut to 100 characters', () => {
  assert.equal(pinterestTitle(null, '\n  Now hiring forklift drivers  \nWeekly pay'), 'Now hiring forklift drivers');
  assert.equal(Array.from(pinterestTitle('', 'x'.repeat(150))).length, 100);
  assert.ok(pinterestTitle(null, 'x'.repeat(150)).endsWith('…'));
});

test('connecting Pinterest: its boards become choices; posting waits until one is chosen when there are several', async () => {
  const r = await owner('POST', `/api/clients/${echelon}/connections/pinterest`, {});
  const u = new URL(r.data.url);
  assert.equal(u.origin + u.pathname, 'https://www.pinterest.com/oauth/');
  assert.deepEqual([u.searchParams.get('client_id'), u.searchParams.get('scope'), u.searchParams.get('redirect_uri')],
    ['pin-app', 'boards:read,pins:read,pins:write,user_accounts:read', `${PUB}/oauth/pinterest/callback`]);
  const bad = await owner('POST', '/oauth/pinterest/finish', { query: `?state=${u.searchParams.get('state')}&code=bad` });
  assert.equal(bad.status, 400); assert.match(bad.data.error, /Invalid authorization code/);
  const r2 = await owner('POST', `/api/clients/${echelon}/connections/pinterest`, {});
  assert.equal((await owner('POST', '/oauth/pinterest/finish', { query: `?state=${new URL(r2.data.url).searchParams.get('state')}&code=good` })).status, 200);
  const c = (await owner('GET', `/api/clients/${echelon}/connections`)).data.find((x: any) => x.provider === 'pinterest');
  assert.equal(c.account, 'Pinterest: echelonstaffing');
  assert.deepEqual(c.properties.map((p: any) => [p.kind, p.label]).sort(), [['pinterest_board', 'Hiring tips'], ['pinterest_board', 'Jobs in Phoenix'], ['pinterest_board', 'Office life (secret)']]);
  let posts = (await owner('GET', `/api/clients/${echelon}/posts`)).data;
  assert.deepEqual([posts.pinterestBoard, posts.pinterestConnected], [null, true]);
  const id = (await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['pinterest'], message: 'Hi', image_url: IMG })).data.id;
  assert.match((await owner('POST', `/api/posts/${id}/submit`, {})).data.error, /choose the board/);

  const jobs = c.properties.find((p: any) => p.label === 'Jobs in Phoenix');
  assert.equal((await owner('POST', `/api/properties/${jobs.id}/select`, {})).status, 200);
  posts = (await owner('GET', `/api/clients/${echelon}/posts`)).data;
  assert.deepEqual([posts.pinterestBoard, posts.pinterestLimit], ['Jobs in Phoenix', 500]);
});

test('Pins: an image on the chosen board, the first line as title, the post link; limits and failures in plain words', async () => {
  const draft = async (b: any) => (await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['pinterest'], ...b })).data.id;
  const submit = async (id: string) => (await owner('POST', `/api/posts/${id}/submit`, {})).data;
  assert.match((await submit(await draft({ message: 'No picture' }))).error, /need an image/);
  assert.match((await submit(await draft({ message: 'y'.repeat(501), image_url: IMG }))).error, /up to 500 characters; this one is 501/);

  calls.length = 0;
  const p = (await submit(await draft({ message: 'Forklift drivers wanted\nSame-week starts in Phoenix.', link_url: 'https://echelonstaffingsolutions.com/jobs', image_url: IMG }))).post;
  assert.equal(p.status, 'published', JSON.stringify(p.results));
  assert.match(p.results.pinterest.url, /^https:\/\/www\.pinterest\.com\/pin\/pin-\d+\/$/);
  const sent = JSON.parse(calls.find(c => c.url === `${API}/pins`)!.body);
  assert.deepEqual(sent, { board_id: 'b1', title: 'Forklift drivers wanted', description: 'Forklift drivers wanted\nSame-week starts in Phoenix.',
    media_source: { source_type: 'image_url', url: IMG }, link: 'https://echelonstaffingsolutions.com/jobs' });

  failPin = 1;
  const f = (await submit(await draft({ message: 'Broken image', image_url: IMG }))).post;
  assert.deepEqual([f.status, f.results.pinterest.error], ['failed', 'Pinterest couldn’t do that: Sorry! We could not fetch the image.']);

  const conns = createConnections({ db: cfg, secrets, pinterest, pinterestApp: APP, meta: {} as any, google: {} as any, publicUrl: PUB });
  const social = createSocial({ db: cfg, connections: conns, meta: {} as any, pinterest, mediaDir, publicUrl: PUB });
  await social.refreshStats();
  const m = query<any>(cfg, `SELECT to_json(m) FROM social_metrics m WHERE network = 'pinterest' AND post_id = '${p.id}';`);
  assert.deepEqual([m.views, m.likes, m.comments, m.shares, m.error], [1200, null, null, 35, null]);
});

test('an expired Pinterest access token is renewed with the refresh token; without one, it asks to reconnect', async () => {
  const c = query<{ id: string }>(cfg, `SELECT json_build_object('id', id) FROM connections WHERE provider = 'pinterest' AND status = 'connected';`);
  const set = (v: unknown) => {
    const ref = secrets.put(JSON.stringify(v));
    psql(cfg, `BEGIN; SELECT set_config('app.actor', 'test', true); UPDATE connections SET token_ref = '${ref}' WHERE id = '${c.id}'; COMMIT;`);
  };
  set({ accessToken: 'pina-1', expiresAt: new Date(Date.now() - 1000).toISOString(), refreshToken: 'pinr-1', refreshExpiresAt: new Date(Date.now() + 300 * 86400_000).toISOString() });
  const conns = createConnections({ db: cfg, secrets, pinterest, pinterestApp: APP, meta: {} as any, google: {} as any, publicUrl: PUB });
  assert.equal(await conns.accessToken(c.id), 'pina-2');
  assert.equal(refreshed, 1);
  const kept = JSON.parse(secrets.get(query<string>(cfg, `SELECT to_json(token_ref) FROM connections WHERE id = '${c.id}';`)));
  assert.equal(kept.refreshToken, 'pinr-1', 'the refresh token is kept when Pinterest doesn’t send a new one');

  set({ accessToken: 'pina-2', expiresAt: new Date(Date.now() - 1000).toISOString(), refreshToken: null });
  const fresh = createConnections({ db: cfg, secrets, pinterest, pinterestApp: APP, meta: {} as any, google: {} as any, publicUrl: PUB });
  await assert.rejects(fresh.accessToken(c.id), /Reconnect Pinterest/);
  assert.equal(query<string>(cfg, `SELECT to_json(status) FROM connections WHERE id = '${c.id}';`), 'needs_reconnect');
});
