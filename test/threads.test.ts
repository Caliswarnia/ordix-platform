// Threads posting (069) against a simulated Threads API: connecting a profile (code → 1-hour token → 60-day token →
// profile), the profile as a property, Threads' length and link limits, text / image / video posts that wait for the
// container to finish, the first comment as a reply, plain-word errors, the token renewed in its last days, and numbers.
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
import { createThreads, threadsLength, threadsLinks } from '../src/threads.ts';
import { createConnections } from '../src/connections.ts';
import { createSocial } from '../src/social.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('threads');
const APP = { clientId: 'th-app', clientSecret: 'th-secret' };
const calls: { method: string; url: string; body: URLSearchParams; auth: string | null }[] = [];
let statusSeq: string[] = [], refreshed = 0, failPublish = false;
const G = 'https://graph.threads.com';
const fakeThreads = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input), method = init?.method ?? 'GET', h = new Headers(init?.headers as HeadersInit);
  const body = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
  calls.push({ method, url, body, auth: h.get('authorization') });
  const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  if (url === `${G}/oauth/access_token`) return body.get('code') === 'good' && body.get('client_id') === APP.clientId ? json(200, { access_token: 'short-1', token_type: 'bearer', user_id: 17841400000000001 }) : json(400, { error_type: 'OAuthException', code: 400, error_message: 'Invalid code' });
  if (url.startsWith(`${G}/access_token?`)) return json(200, { access_token: 'long-1', token_type: 'bearer', expires_in: 5184000 });
  if (url.startsWith(`${G}/refresh_access_token?`)) { refreshed++; return json(200, { access_token: 'long-2', token_type: 'bearer', expires_in: 5184000 }); }
  const tok = (h.get('authorization') ?? '').replace('Bearer ', '');
  if (!/^long-/.test(tok)) return json(401, { error: { message: 'Error validating access token: Session has expired', type: 'OAuthException', code: 190 } });
  const path = url.slice(`${G}/v1.0/`.length);
  if (path.startsWith('me?')) return json(200, { id: '17841400000000001', username: 'echelonstaffing', name: 'Echelon Staffing' });
  if (path === '17841400000000001/threads') return body.get('text')?.includes('http://a6') ? json(400, { error: { message: 'THREADS_API__LINK_LIMIT_EXCEEDED', code: 100 } }) : json(200, { id: `c-${calls.length}` });
  if (/^c-\d+\?fields=status/.test(path)) return json(200, { status: statusSeq.shift() ?? 'FINISHED', id: path.split('?')[0] });
  if (path === '17841400000000001/threads_publish') return failPublish ? json(400, { error: { message: 'Application request limit reached', code: 4 } }) : json(200, { id: `m-${body.get('creation_id')}` });
  if (/^m-c-\d+\?fields=permalink/.test(path)) return json(200, { permalink: `https://www.threads.com/@echelonstaffing/post/${path.split('?')[0]}` });
  if (/^m-c-\d+\/insights/.test(path)) return json(200, { data: [{ name: 'views', period: 'lifetime', values: [{ value: 900 }] }, { name: 'likes', values: [{ value: 40 }] }, { name: 'replies', values: [{ value: 6 }] },
    { name: 'reposts', values: [{ value: 3 }] }, { name: 'quotes', values: [{ value: 1 }] }, { name: 'shares', values: [{ value: 2 }] }] });
  return json(404, { error: { message: path, code: 100 } });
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
const threads = createThreads(fakeThreads, { wait: async () => {} });
let server: Server, owner: ReturnType<typeof client>, echelon = '', vid = '';
const PUB = 'https://app.ordixit.com';

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets, mediaDir, threads, threadsApp: APP, publicUrl: PUB });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
  const name = 'e'.repeat(32) + '.mp4';
  mkdirSync(join(mediaDir, 'video'), { recursive: true });
  writeFileSync(join(mediaDir, 'video', name), Buffer.alloc(1000, 7));
  vid = query<string>(cfg, `INSERT INTO video_files (agency_id, client_id, file_name, content_type, bytes, duration, width, height, source, created_by)
    SELECT agency_id, id, '${name}', 'video/mp4', 1000, 40, 1080, 1920, 'upload', 'owner@ordix.example' FROM clients WHERE id = '${echelon}' RETURNING to_json(id);`);
});
after(() => { server.close(); drop(); });

test('length and links: emoji count as their bytes; a link counts once', () => {
  assert.equal(threadsLength('Hiring 🚀'), 11);
  assert.equal(threadsLinks('See https://a.com/x and https://a.com/x, https://b.com', 'https://a.com/x'), 2);
});

test('connecting a Threads profile: 60-day token, the profile as a property', async () => {
  const r = await owner('POST', `/api/clients/${echelon}/connections/threads`, {});
  const u = new URL(r.data.url);
  assert.equal(u.origin + u.pathname, 'https://threads.com/oauth/authorize');
  assert.equal(u.searchParams.get('client_id'), 'th-app');
  assert.equal(u.searchParams.get('scope'), 'threads_basic,threads_content_publish,threads_manage_insights');
  assert.equal(u.searchParams.get('redirect_uri'), `${PUB}/oauth/threads/callback`);
  const bad = await owner('POST', '/oauth/threads/finish', { query: `?state=${u.searchParams.get('state')}&code=bad` });
  assert.equal(bad.status, 400); assert.match(bad.data.error, /Invalid code/);
  const r2 = await owner('POST', `/api/clients/${echelon}/connections/threads`, {});
  assert.equal((await owner('POST', '/oauth/threads/finish', { query: `?state=${new URL(r2.data.url).searchParams.get('state')}&code=good` })).status, 200);
  const c = (await owner('GET', `/api/clients/${echelon}/connections`)).data.find((x: any) => x.provider === 'threads');
  assert.equal(c.account, 'Threads: @echelonstaffing');
  assert.deepEqual(c.properties.map((p: any) => [p.kind, p.label]), [['threads_account', '@echelonstaffing']]);
  assert.ok(Date.parse(query<string>(cfg, `SELECT to_json(token_expires_at) FROM connections WHERE provider = 'threads';`)) > Date.now() + 59 * 86400_000);
  const posts = (await owner('GET', `/api/clients/${echelon}/posts`)).data;
  assert.deepEqual([posts.threadsAccount, posts.threadsLimit], ['@echelonstaffing', 500]);
});

test('Threads posts: limits, text with the link as a card, a reply as the first comment, video waits until processed', async () => {
  const draft = async (b: any) => (await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['threads'], ...b })).data.id;
  const submit = async (id: string) => (await owner('POST', `/api/posts/${id}/submit`, {})).data;
  assert.match((await submit(await draft({ message: 'x'.repeat(499) + '🚀' }))).error, /up to 500 characters.*503/);
  assert.match((await submit(await draft({ message: [1, 2, 3, 4, 5, 6].map(i => `http://a${i}.com`).join(' ') }))).error, /up to 5 links/);

  calls.length = 0;
  const t = (await submit(await draft({ message: 'Warehouse shifts open in Phoenix', link_url: 'https://echelonstaffingsolutions.com/jobs', first_comment: 'Apply today' }))).post;
  assert.equal(t.status, 'published', JSON.stringify(t.results));
  assert.match(t.results.threads.url, /^https:\/\/www\.threads\.com\/@echelonstaffing\/post\/m-c-/);
  const made = calls.filter(c => c.url.endsWith('/threads') && c.method === 'POST');
  assert.deepEqual(Object.fromEntries(made[0].body), { media_type: 'TEXT', text: 'Warehouse shifts open in Phoenix\n\nhttps://echelonstaffingsolutions.com/jobs' });
  assert.deepEqual(Object.fromEntries(made[1].body), { media_type: 'TEXT', text: 'Apply today', reply_to_id: t.results.threads.id });
  assert.ok(t.results.threads.firstCommentId);
  assert.ok(calls.every(c => !c.url.includes('/v1.0/') || c.auth === 'Bearer long-1'));

  calls.length = 0; statusSeq = ['IN_PROGRESS', 'IN_PROGRESS', 'FINISHED'];
  const v = (await submit(await draft({ message: 'A day on the floor', video_id: vid }))).post;
  assert.equal(v.status, 'published', JSON.stringify(v.results));
  const vc = calls.find(c => c.url.endsWith('/threads'))!;
  assert.deepEqual([vc.body.get('media_type'), vc.body.get('video_url')], ['VIDEO', `${PUB}/video/${'e'.repeat(32)}.mp4`]);
  assert.equal(calls.filter(c => /\?fields=status/.test(c.url)).length, 3);

  statusSeq = ['ERROR'];
  const e1 = (await submit(await draft({ message: 'Bad video', video_id: vid }))).post;
  assert.deepEqual([e1.status, e1.results.threads.error], ['failed', 'Threads couldn’t use the video']);
  failPublish = true;
  const e2 = (await submit(await draft({ message: 'Too many today' }))).post;
  assert.match(e2.results.threads.error, /250 posts a day/);
  failPublish = false;

  const conns = createConnections({ db: cfg, secrets, threads, threadsApp: APP, meta: {} as any, google: {} as any, publicUrl: PUB });
  const social = createSocial({ db: cfg, connections: conns, meta: {} as any, threads, mediaDir, publicUrl: PUB });
  await social.refreshStats();
  const m = query<any>(cfg, `SELECT to_json(m) FROM social_metrics m WHERE network = 'threads' AND post_id = '${t.id}';`);
  assert.deepEqual([m.views, m.likes, m.comments, m.shares, m.error], [900, 40, 6, 6, null]);
});

test('several images go to Threads as a carousel: one item per image, then the carousel with them', async () => {
  calls.length = 0; statusSeq = [];
  const r = await threads.post('long-1', '17841400000000001', { text: 'Our week', image: 'https://app.ordixit.com/media/a.png', images: ['https://app.ordixit.com/media/a.png', 'https://app.ordixit.com/media/b.png'] });
  const made = calls.filter(c => c.method === 'POST' && c.url.endsWith('/17841400000000001/threads'));
  assert.deepEqual(made.map(c => [c.body.get('media_type'), c.body.get('image_url'), c.body.get('is_carousel_item')]),
    [['IMAGE', 'https://app.ordixit.com/media/a.png', 'true'], ['IMAGE', 'https://app.ordixit.com/media/b.png', 'true'], ['CAROUSEL', null, null]]);
  const items = made.slice(0, 2).map(c => `c-${calls.indexOf(c) + 1}`);
  assert.equal(made[2].body.get('children'), items.join(','));
  assert.equal(made[2].body.get('text'), 'Our week');
  assert.match(r.id, /^m-c-\d+$/);
});

test('image descriptions go to Threads as alt_text, on one image and on carousel items', async () => {
  calls.length = 0;
  await threads.post('long-1', '17841400000000001', { text: 'One', image: 'https://app.ordixit.com/media/a.png', alts: ['A sunny warehouse'] });
  assert.equal(calls.find(c => c.method === 'POST' && c.url.endsWith('/threads'))!.body.get('alt_text'), 'A sunny warehouse');
  calls.length = 0;
  await threads.post('long-1', '17841400000000001', { text: 'Two', image: 'https://app.ordixit.com/media/a.png', images: ['https://app.ordixit.com/media/a.png', 'https://app.ordixit.com/media/b.png'], alts: ['', 'The break room'] });
  assert.deepEqual(calls.filter(c => c.method === 'POST' && c.url.endsWith('/threads')).map(c => c.body.get('alt_text')), [null, 'The break room', null]);
});

test('a Threads sign-in in its last days is renewed for another 60 days; an expired one asks to reconnect', async () => {
  const c = query<{ id: string; ref: string }>(cfg, `SELECT json_build_object('id', id, 'ref', token_ref) FROM connections WHERE provider = 'threads' AND status = 'connected';`);
  const soon = new Date(Date.now() + 5 * 86400_000).toISOString(), old = new Date(Date.now() - 55 * 86400_000).toISOString();
  const ref = secrets.put(JSON.stringify({ accessToken: 'long-1', expiresAt: soon, issuedAt: old }));
  psql(cfg, `BEGIN; SELECT set_config('app.actor', 'test', true); UPDATE connections SET token_ref = '${ref}' WHERE id = '${c.id}'; COMMIT;`);
  const conns = createConnections({ db: cfg, secrets, threads, threadsApp: APP, meta: {} as any, google: {} as any, publicUrl: PUB });
  assert.equal(await conns.accessToken(c.id), 'long-2');
  assert.equal(refreshed, 1);
  assert.ok(Date.parse(query<string>(cfg, `SELECT to_json(token_expires_at) FROM connections WHERE id = '${c.id}';`)) > Date.now() + 59 * 86400_000);

  const gone = secrets.put(JSON.stringify({ accessToken: 'long-2', expiresAt: new Date(Date.now() - 1000).toISOString(), issuedAt: old }));
  const cur = query<string>(cfg, `SELECT to_json(token_ref) FROM connections WHERE id = '${c.id}';`);
  psql(cfg, `BEGIN; SELECT set_config('app.actor', 'test', true); UPDATE connections SET token_ref = '${gone}' WHERE id = '${c.id}' AND token_ref = '${cur}'; COMMIT;`);
  const fresh = createConnections({ db: cfg, secrets, threads, threadsApp: APP, meta: {} as any, google: {} as any, publicUrl: PUB });
  await assert.rejects(fresh.accessToken(c.id), /Reconnect Threads/);
  assert.equal(query<string>(cfg, `SELECT to_json(status) FROM connections WHERE id = '${c.id}';`), 'needs_reconnect');
});
