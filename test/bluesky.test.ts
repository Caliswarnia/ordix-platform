// Bluesky posting (070) against a simulated Bluesky: connecting with a handle and app password (no redirect), the
// account as a property, the 300-grapheme limit, posts with link and hashtag facets and an uploaded image, the first
// comment as a reply, the rotating session refreshed (or signed in again with the app password), and the numbers.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppServer } from '../src/server.ts';
import { LocalEncryptedStore } from '../src/secrets.ts';
import { createAgency } from '../src/access.ts';
import { issueTemporaryPassword, totp, fromBase32 } from '../src/auth.ts';
import { createBluesky, blueskyLength, blueskyFacets } from '../src/bluesky.ts';
import { createConnections } from '../src/connections.ts';
import { createSocial } from '../src/social.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('bluesky');
const PDS = 'https://morel.us-east.host.bsky.network', DID = 'did:plc:echelon123';
const calls: { url: string; auth: string | null; body: any }[] = [];
let n = 0, refreshDead = false, created = 0;
const fakeBsky = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input), h = new Headers(init?.headers as HeadersInit);
  const raw = init?.body, body = typeof raw === 'string' ? JSON.parse(raw) : raw ? { bytes: (raw as Uint8Array).length } : undefined;
  calls.push({ url, auth: h.get('authorization'), body });
  const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  const sess = () => ({ did: DID, handle: 'echelonstaffing.bsky.social', accessJwt: `acc-${++n}`, refreshJwt: `ref-${n}`, didDoc: { service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: PDS }] } });
  if (url === 'https://bsky.social/xrpc/com.atproto.server.createSession')
    return body.password === 'abcd-efgh-ijkl-mnop' ? json(200, sess()) : json(401, { error: 'AuthenticationRequired', message: 'Invalid identifier or password' });
  if (url === `${PDS}/xrpc/com.atproto.server.refreshSession`)
    return refreshDead ? json(400, { error: 'ExpiredToken', message: 'Token has expired' }) : json(200, sess());
  if (url.startsWith('https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts?'))
    return json(200, { posts: new URL(url).searchParams.getAll('uris').map(u => ({ uri: u, likeCount: 12, replyCount: 3, repostCount: 4, quoteCount: 1 })) });
  if (!/^Bearer acc-/.test(h.get('authorization') ?? '')) return json(401, { error: 'InvalidToken', message: 'Bad token' });
  if (url === `${PDS}/xrpc/com.atproto.repo.uploadBlob`) return json(200, { blob: { $type: 'blob', ref: { $link: 'bafyimg' }, mimeType: h.get('content-type'), size: body.bytes } });
  if (url === `${PDS}/xrpc/com.atproto.repo.createRecord`) { created++; return json(200, { uri: `at://${DID}/app.bsky.feed.post/3k${created}`, cid: `bafy${created}` }); }
  return json(404, { error: 'NotFound', message: url });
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
const bluesky = createBluesky(fakeBsky);
const PUB = 'https://app.ordixit.com';
let server: Server, owner: ReturnType<typeof client>, echelon = '';
const IMG = 'f'.repeat(32) + '.jpg', BIG = 'a'.repeat(32) + '.jpg';

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets, mediaDir, bluesky, publicUrl: PUB });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
  writeFileSync(join(mediaDir, IMG), Buffer.alloc(5000, 1));
  writeFileSync(join(mediaDir, BIG), Buffer.alloc(1_200_000, 1));
  for (const [f, b] of [[IMG, 5000], [BIG, 1_200_000]]) psql(cfg, `INSERT INTO media_files (client_id, agency_id, file_name, content_type, bytes, original_name, uploaded_by) SELECT id, agency_id, '${f}', 'image/jpeg', ${b}, 'x.jpg', 'owner@ordix.example' FROM clients WHERE id = '${echelon}';`);
});
after(() => { server.close(); drop(); });

test('length in graphemes; links and hashtags become facets at UTF-8 byte offsets', () => {
  assert.equal(blueskyLength('Hiring 👩‍🔧!'), 9);
  assert.deepEqual(blueskyFacets('Jobs 🚀 https://e.com/jobs. #Hiring now'), [
    { index: { byteStart: 10, byteEnd: 28 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://e.com/jobs' }] },
    { index: { byteStart: 30, byteEnd: 37 }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'Hiring' }] }]);
});

test('connecting Bluesky with a handle and app password', async () => {
  const bad = await owner('POST', `/api/clients/${echelon}/connections/bluesky`, { handle: '@echelonstaffing.bsky.social', app_password: 'wrong' });
  assert.equal(bad.status, 400); assert.match(bad.data.error, /didn’t accept that handle and app password/);
  const ok = await owner('POST', `/api/clients/${echelon}/connections/bluesky`, { handle: '@echelonstaffing.bsky.social', app_password: 'abcd-efgh-ijkl-mnop' });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(calls.filter(c => c.url.endsWith('createSession')).at(-1)!.body.identifier, 'echelonstaffing.bsky.social');
  const c = (await owner('GET', `/api/clients/${echelon}/connections`)).data.find((x: any) => x.provider === 'bluesky');
  assert.equal(c.account, 'Bluesky: @echelonstaffing.bsky.social');
  assert.deepEqual(c.properties.map((p: any) => [p.kind, p.label]), [['bluesky_account', '@echelonstaffing.bsky.social']]);
  assert.equal(query<number>(cfg, `SELECT to_json(count(*)) FROM oauth_states WHERE provider = 'bluesky' AND used_at IS NOT NULL;`), 2);
  const posts = (await owner('GET', `/api/clients/${echelon}/posts`)).data;
  assert.deepEqual([posts.blueskyAccount, posts.blueskyLimit], ['@echelonstaffing.bsky.social', 300]);
});

test('Bluesky posts: limits, facets, an uploaded image, the first comment as a reply, and numbers', async () => {
  const draft = async (b: any) => (await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['bluesky'], ...b })).data.id;
  const submit = async (id: string) => (await owner('POST', `/api/posts/${id}/submit`, {})).data;
  assert.match((await submit(await draft({ message: 'x'.repeat(301) }))).error, /up to 300 characters; this one is 301/);
  assert.match((await submit(await draft({ message: 'Hi', image_url: 'https://elsewhere.example/a.jpg' }))).error, /upload the image/);
  assert.match((await submit(await draft({ message: 'Hi', image_url: `${PUB}/media/${BIG}` }))).error, /up to 1 MB/);

  calls.length = 0;
  const p = (await submit(await draft({ message: 'Warehouse shifts open #Phoenix', link_url: 'https://echelonstaffingsolutions.com/jobs', image_url: `${PUB}/media/${IMG}`, first_comment: 'Apply today' }))).post;
  assert.equal(p.status, 'published', JSON.stringify(p.results));
  assert.deepEqual([p.results.bluesky.id, p.results.bluesky.url], [`at://${DID}/app.bsky.feed.post/3k1`, 'https://bsky.app/profile/echelonstaffing.bsky.social/post/3k1']);
  const recs = calls.filter(c => c.url.endsWith('createRecord'));
  const rec = recs[0].body.record;
  assert.equal(recs[0].body.repo, DID);
  assert.equal(rec.text, 'Warehouse shifts open #Phoenix\n\nhttps://echelonstaffingsolutions.com/jobs');
  assert.deepEqual(rec.facets.map((f: any) => f.features[0].$type.split('#')[1]), ['tag', 'link']);
  assert.deepEqual(rec.embed.images[0].image.ref, { $link: 'bafyimg' });
  assert.equal(calls.find(c => c.url.endsWith('uploadBlob'))!.body.bytes, 5000);
  assert.deepEqual(recs[1].body.record.reply, { root: { uri: p.results.bluesky.id, cid: 'bafy1' }, parent: { uri: p.results.bluesky.id, cid: 'bafy1' } });
  assert.equal(p.results.bluesky.firstCommentId, `at://${DID}/app.bsky.feed.post/3k2`);

  const conns = createConnections({ db: cfg, secrets, bluesky, meta: {} as any, google: {} as any, publicUrl: PUB });
  const social = createSocial({ db: cfg, connections: conns, meta: {} as any, bluesky, mediaDir, publicUrl: PUB });
  await social.refreshStats();
  const m = query<any>(cfg, `SELECT to_json(m) FROM social_metrics m WHERE network = 'bluesky' AND post_id = '${p.id}';`);
  assert.deepEqual([m.likes, m.comments, m.shares, m.views, m.error], [12, 3, 5, null, null]);
});

test('the session is refreshed with the rotating token, or signed in again with the app password', async () => {
  const id = query<string>(cfg, `SELECT to_json(id) FROM connections WHERE provider = 'bluesky' AND status = 'connected';`);
  const refOf = () => query<string>(cfg, `SELECT to_json(token_ref) FROM connections WHERE id = '${id}';`);
  const before = JSON.parse(secrets.get(refOf()));
  const c1 = createConnections({ db: cfg, secrets, bluesky, meta: {} as any, google: {} as any, publicUrl: PUB });
  const s1 = await c1.blueskySession(id);
  assert.equal(s1.server, PDS);
  const after1 = JSON.parse(secrets.get(refOf()));
  assert.notEqual(after1.refreshJwt, before.refreshJwt);
  assert.equal(calls.at(-1)!.auth, `Bearer ${before.refreshJwt}`);

  refreshDead = true;
  const c2 = createConnections({ db: cfg, secrets, bluesky, meta: {} as any, google: {} as any, publicUrl: PUB });
  assert.match((await c2.blueskySession(id)).accessJwt, /^acc-/);
  assert.ok(calls.at(-1)!.url.endsWith('createSession'));

  const cur = JSON.parse(secrets.get(refOf()));
  const ref = secrets.put(JSON.stringify({ ...cur, appPassword: 'revoked' }));
  psql(cfg, `BEGIN; SELECT set_config('app.actor', 'test', true); UPDATE connections SET token_ref = '${ref}' WHERE id = '${id}'; COMMIT;`);
  const c3 = createConnections({ db: cfg, secrets, bluesky, meta: {} as any, google: {} as any, publicUrl: PUB });
  await assert.rejects(c3.blueskySession(id), /no longer accepts this app password/);
  assert.equal(query<string>(cfg, `SELECT to_json(status) FROM connections WHERE id = '${id}';`), 'needs_reconnect');
});
