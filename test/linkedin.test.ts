// LinkedIn company pages (047) against a simulated LinkedIn API: connecting (authorization code), the pages the
// person administers as choices, posting text (escaped as "little text") with a link and an uploaded image as the
// chosen page, the version headers, a lapsed 60-day token asking for a reconnect when there's no refresh token,
// refreshing when there is one, a login with no pages refused, and disconnecting revoking the token.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppServer } from '../src/server.ts';
import { LocalEncryptedStore } from '../src/secrets.ts';
import { createAgency } from '../src/access.ts';
import { issueTemporaryPassword, totp, fromBase32 } from '../src/auth.ts';
import { createLinkedIn, littleText } from '../src/linkedin.ts';
import { parseCsv, zonedTime } from '../src/social.ts';
import { parseFeed, draftText } from '../src/feeds.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('linkedin');
const APP = { clientId: 'ordix-li-client', clientSecret: 'ordix-li-secret' };
const access = new Set<string>();
let n = 0;
const calls: { method: string; url: string; path: string; body: any; headers: Headers }[] = [];
const fakeLi = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url)), method = init?.method ?? 'GET', headers = new Headers(init?.headers as HeadersInit);
  const ct = headers.get('content-type') ?? '';
  const body = !init?.body ? undefined : ct.includes('json') ? JSON.parse(String(init.body)) : ct.includes('octet') ? init.body : Object.fromEntries(new URLSearchParams(String(init.body)));
  calls.push({ method, url: String(url), path: u.pathname, body, headers });
  const json = (status: number, data: unknown, h: Record<string, string> = {}) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...h } });
  if (u.pathname === '/oauth/v2/accessToken') {
    if (body.client_id !== APP.clientId || body.client_secret !== APP.clientSecret) return json(401, { error: 'invalid_client' });
    if (body.grant_type === 'authorization_code') {
      if (body.redirect_uri !== 'https://app.ordixit.com/oauth/linkedin/callback') return json(400, { error: 'invalid_request' });
      const tok = `access-${++n}`; access.add(tok);
      if (body.code === 'good') return json(200, { access_token: tok, expires_in: 5184000, scope: 'rw_organization_admin,w_organization_social' });
      if (body.code === 'short') return json(200, { access_token: tok, expires_in: 300, scope: 'rw_organization_admin,w_organization_social' });
      if (body.code === 'refreshable') return json(200, { access_token: tok, expires_in: 300, refresh_token: 'li-refresh-1', refresh_token_expires_in: 31536000, scope: 'rw_organization_admin,w_organization_social' });
      if (body.code === 'nopages') { access.delete(tok); access.add('access-nopages'); return json(200, { access_token: 'access-nopages', expires_in: 5184000, scope: 'rw_organization_admin,w_organization_social' }); }
      return json(400, { error: 'invalid_grant' });
    }
    if (body.grant_type === 'refresh_token') {
      if (body.refresh_token !== 'li-refresh-1') return json(400, { error: 'invalid_grant' });
      const tok = `access-${++n}`; access.add(tok);
      return json(200, { access_token: tok, expires_in: 5184000, refresh_token: 'li-refresh-1', refresh_token_expires_in: 31000000 });
    }
  }
  if (u.pathname === '/oauth/v2/revoke') return new Response('', { status: 200 });
  const bearer = (headers.get('authorization') ?? '').replace(/^Bearer /, '');
  if (!access.has(bearer)) return json(401, { status: 401, message: 'Invalid access token' });
  if (u.hostname === 'api.linkedin.com' && (headers.get('linkedin-version') !== '202611' || headers.get('x-restli-protocol-version') !== '2.0.0')) return json(426, { message: 'version header missing' });
  if (u.pathname === '/rest/organizationAcls') {
    if (bearer === 'access-nopages') return json(200, { elements: [], paging: { count: 100, start: 0 } });
    return u.searchParams.get('q') === 'roleAssignee' && u.searchParams.get('role') === 'ADMINISTRATOR' && u.searchParams.get('state') === 'APPROVED'
      ? json(200, { elements: [{ role: 'ADMINISTRATOR', roleAssignee: 'urn:li:person:abc', state: 'APPROVED', organization: 'urn:li:organization:111' },
          { role: 'ADMINISTRATOR', roleAssignee: 'urn:li:person:abc', state: 'APPROVED', organizationTarget: 'urn:li:organization:222' }] }) : json(400, {});
  }
  if (u.pathname === '/rest/organizations/111') return json(200, { id: 111, localizedName: 'Echelon Staffing Solutions' });
  if (u.pathname === '/rest/organizations/222') return json(200, { id: 222, localizedName: 'Echelon Careers' });
  if (u.pathname === '/rest/images' && u.searchParams.get('action') === 'initializeUpload')
    return json(200, { value: { uploadUrlExpiresAt: Date.now() + 3600e3, uploadUrl: 'https://www.linkedin.com/dms-uploads/abc123/uploadedImage/0', image: 'urn:li:image:C4E10AQF' } });
  if (u.pathname === '/dms-uploads/abc123/uploadedImage/0' && method === 'PUT') return new Response('', { status: 201 });
  if (u.pathname.startsWith('/rest/socialActions/') && u.pathname.endsWith('/comments') && method === 'POST') return new Response('', { status: 201, headers: { 'x-restli-id': 'urn:li:comment:(urn:li:share:1,11)' } });
  if (u.pathname.startsWith('/rest/socialActions/') && u.pathname.endsWith('/comments') && method === 'GET') return json(200, { elements: [
    { commentUrn: 'urn:li:comment:(urn:li:share:1,9)', actor: 'urn:li:person:zz', message: { text: 'Is this remote?' }, created: { time: 1765188000000 } },
    { commentUrn: 'urn:li:comment:(urn:li:share:1,10)', actor: 'urn:li:organization:111', message: { text: 'Our own reply' }, created: { time: 1765188100000 } }] });
  if (u.pathname.startsWith('/rest/socialActions/')) return decodeURIComponent(u.pathname.slice(20)).startsWith('urn:li:share:')
    ? json(200, { likesSummary: { totalLikes: 9, likedByCurrentUser: false }, commentsSummary: { aggregatedTotalComments: 4, totalFirstLevelComments: 3 } }) : json(404, {});
  if (u.pathname === '/rest/videos' && u.searchParams.get('action') === 'initializeUpload') {
    const size = body.initializeUploadRequest.fileSizeBytes, half = Math.ceil(size / 2);
    return json(200, { value: { video: 'urn:li:video:D5', uploadToken: 'tok-1', uploadInstructions: [
      { uploadUrl: 'https://www.linkedin.com/dms-uploads/vid/part0', firstByte: 0, lastByte: half - 1 }, { uploadUrl: 'https://www.linkedin.com/dms-uploads/vid/part1', firstByte: half, lastByte: size - 1 }] } });
  }
  if (u.pathname.startsWith('/dms-uploads/vid/') && method === 'PUT') return new Response('', { status: 200, headers: { etag: `etag-${u.pathname.slice(-1)}` } });
  if (u.pathname === '/rest/videos' && u.searchParams.get('action') === 'finalizeUpload') return new Response('', { status: 200 });
  if (u.pathname === '/rest/videos/urn%3Ali%3Avideo%3AD5' || u.pathname === '/rest/videos/urn:li:video:D5') return json(200, { id: 'urn:li:video:D5', status: 'AVAILABLE' });
  if (u.pathname === '/rest/posts' && method === 'POST') return new Response('', { status: 201, headers: { 'x-restli-id': `urn:li:share:${7000 + calls.length}` } });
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
const feedBodies: Record<string, string> = {};
const fakeFeed = async (url: string) => url in feedBodies ? new Response(feedBodies[url], { status: 200, headers: { 'content-type': 'application/rss+xml' } }) : new Response('nope', { status: 404 });
async function startServer() {
  const s = createAppServer({ db: cfg, secrets, mediaDir, linkedIn: createLinkedIn(fakeLi), linkedInApp: APP, publicUrl: 'https://app.ordixit.com', crawl: { fetchFn: fakeFeed as never, checkHost: async h => h !== 'intranet.example' } });
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  servers.push(s);
  base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
const PNG = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
let owner: ReturnType<typeof client>, other: ReturnType<typeof client>;
let echelon = '';
const connection = () => query<{ id: string; status: string; account: string; ref: string | null; expires: string | null }>(cfg,
  `SELECT json_build_object('id', id, 'status', status, 'account', account_email, 'ref', token_ref, 'expires', token_expires_at) FROM connections WHERE provider = 'linkedin' AND status <> 'disconnected' ORDER BY connected_at DESC LIMIT 1;`);
async function connect(code: string) {
  const start = await owner('POST', `/api/clients/${echelon}/connections/linkedin`, {});
  assert.equal(start.status, 200, JSON.stringify(start.data));
  return owner('POST', '/oauth/linkedin/finish', { query: `?state=${new URL(start.data.url).searchParams.get('state')}&code=${code}` });
}
async function post(message: string, extra: Record<string, unknown> = {}) {
  const d = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['linkedin'], message, ...extra });
  assert.equal(d.status, 200, JSON.stringify(d.data));
  return owner('POST', `/api/posts/${d.data.id}/submit`, {});
}

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  await startServer();
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
});
after(() => { for (const s of servers) s.close(); drop(); });

test('little text: LinkedIn’s reserved characters are escaped', () => {
  assert.equal(littleText('Hiring (Columbus) #jobs @Echelon_x [now] *new* ~ <a> | {b} \\'), 'Hiring \\(Columbus\\) \\#jobs \\@Echelon\\_x \\[now\\] \\*new\\* \\~ \\<a\\> \\| \\{b\\} \\\\');
});

test('connecting LinkedIn: authorization code, the pages the person administers become choices', async () => {
  assert.equal((await other('POST', `/api/clients/${echelon}/connections/linkedin`, {})).status, 403);
  const start = await owner('POST', `/api/clients/${echelon}/connections/linkedin`, {});
  const u = new URL(start.data.url);
  assert.equal(u.origin + u.pathname, 'https://www.linkedin.com/oauth/v2/authorization');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://app.ordixit.com/oauth/linkedin/callback');
  assert.deepEqual(u.searchParams.get('scope')!.split(' ').sort(), ['r_organization_social', 'rw_organization_admin', 'w_organization_social']);
  const nop = await connect('nopages');
  assert.equal(nop.status, 400); assert.match(nop.data.error, /isn’t an admin of any company page/);
  const fin = await connect('good');
  assert.equal(fin.status, 200, JSON.stringify(fin.data));
  const lc = (await owner('GET', `/api/clients/${echelon}/connections`)).data.find((c: any) => c.provider === 'linkedin');
  assert.equal(lc.account, 'LinkedIn: Echelon Careers, Echelon Staffing Solutions');
  assert.deepEqual(lc.properties.map((p: any) => [p.kind, p.label, p.selected]), [['linkedin_page', 'Echelon Careers', false], ['linkedin_page', 'Echelon Staffing Solutions', false]]);
  assert.ok(lc.expiresAt, 'the 60-day expiry is shown');
  assert.equal((await owner('GET', `/api/clients/${echelon}/posts`)).data.linkedInPage, null, 'two pages: one must be chosen');
  const r = await post('Hi');
  assert.match(r.data.error, /Connect the client’s LinkedIn page first/);
  const pick = lc.properties.find((p: any) => p.label === 'Echelon Staffing Solutions');
  assert.equal((await owner('POST', `/api/properties/${pick.id}/select`, {})).status, 200);
  assert.equal((await owner('GET', `/api/clients/${echelon}/posts`)).data.linkedInPage, 'Echelon Staffing Solutions');
  const audit = query<string>(cfg, `SELECT to_json(coalesce(string_agg(coalesce(after::text, '') || coalesce(before::text, ''), ''), '')) FROM audit_log;`);
  assert.ok(!/access-\d/.test(audit), 'tokens never reach the audit log');
});

test('posting to LinkedIn as the chosen page: escaped text with the link, an uploaded image, version headers', async () => {
  const up = await owner('POST', `/api/clients/${echelon}/media`, { data: PNG, name: 'jobs.png' });
  const ext = await post('Hiring', { image_url: 'https://cdn.example/x.png' });
  assert.match(ext.data.error, /For LinkedIn, upload the image in Ordix/);
  calls.length = 0;
  const r = await post('Hiring forklift operators (Columbus) #jobs', { link_url: 'https://echelonstaffingsolutions.com/jobs/', image_url: up.data.url });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  assert.match(r.data.post.results.linkedin.url, /^https:\/\/www\.linkedin\.com\/feed\/update\/urn:li:share:\d+\/$/);
  const init = calls.find(c => c.path === '/rest/images')!;
  assert.deepEqual(init.body, { initializeUploadRequest: { owner: 'urn:li:organization:111' } });
  const put = calls.find(c => c.method === 'PUT')!;
  assert.deepEqual(Buffer.from(put.body), readFileSync(join(mediaDir, up.data.url.split('/').pop())));
  assert.match(put.headers.get('authorization')!, /^Bearer access-/);
  const p = calls.find(c => c.path === '/rest/posts')!;
  assert.equal(p.headers.get('linkedin-version'), '202611'); assert.equal(p.headers.get('x-restli-protocol-version'), '2.0.0');
  assert.deepEqual(p.body, { author: 'urn:li:organization:111', commentary: 'Hiring forklift operators \\(Columbus\\) \\#jobs\n\nhttps://echelonstaffingsolutions.com/jobs/', visibility: 'PUBLIC',
    distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] }, content: { media: { id: 'urn:li:image:C4E10AQF' } },
    lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false });
  // Several networks at once: LinkedIn goes out even when another network isn't ready.
  const multi = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['linkedin', 'x'], message: 'Both' });
  assert.match((await owner('POST', `/api/posts/${multi.data.id}/submit`, {})).data.error, /Connect the client’s X account first/);
});

test('different text per network: a network’s own text replaces the post text there; unticked, empty or same-as-text ones are dropped', async () => {
  const long = 'x'.repeat(2201);
  assert.equal((await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['linkedin'], message: 'Hi', network_texts: { linkedin: long } })).status, 400);
  const same = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['linkedin'], message: 'Hi', network_texts: { linkedin: 'Hi', x: 'Short' } });
  assert.deepEqual(same.data.network_texts, {}, 'same as the text, or not ticked');
  calls.length = 0;
  const r = await post('Short version', { network_texts: { linkedin: '  Longer LinkedIn version with more detail  ', facebook: 'not ticked' } });
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  assert.deepEqual(r.data.post.network_texts, { linkedin: 'Longer LinkedIn version with more detail' });
  assert.equal(calls.find(c => c.path === '/rest/posts')!.body.commentary, 'Longer LinkedIn version with more detail');
  const copy = await owner('POST', `/api/posts/${r.data.post.id}/duplicate`, {});
  assert.deepEqual(copy.data.post.network_texts, { linkedin: 'Longer LinkedIn version with more detail' }, 'duplicates keep it');
});

test('several images go to LinkedIn as one multi-image post, uploaded in order', async () => {
  const a = await owner('POST', `/api/clients/${echelon}/media`, { data: PNG, name: 'a.png' }), b = await owner('POST', `/api/clients/${echelon}/media`, { data: PNG, name: 'b.png' });
  calls.length = 0;
  const r = await post('Meet the team', { image_url: a.data.url, more_images: [b.data.url] });
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  assert.equal(calls.filter(c => c.method === 'PUT').length, 2, 'each image uploaded');
  assert.deepEqual(calls.find(c => c.path === '/rest/posts')!.body.content, { multiImage: { images: [{ id: 'urn:li:image:C4E10AQF' }, { id: 'urn:li:image:C4E10AQF' }] } });
});

test('image descriptions go to LinkedIn as altText, on one image or several', async () => {
  const a = await owner('POST', `/api/clients/${echelon}/media`, { data: PNG, name: 'a.png' }), b = await owner('POST', `/api/clients/${echelon}/media`, { data: PNG, name: 'b.png' });
  calls.length = 0;
  await post('One', { image_url: a.data.url, image_alts: ['A hard hat on a desk'] });
  assert.deepEqual(calls.find(c => c.path === '/rest/posts')!.body.content, { media: { id: 'urn:li:image:C4E10AQF', altText: 'A hard hat on a desk' } });
  calls.length = 0;
  await post('Two', { image_url: a.data.url, more_images: [b.data.url], image_alts: ['First', 'Second'] });
  assert.deepEqual(calls.find(c => c.path === '/rest/posts')!.body.content, { multiImage: { images: [{ id: 'urn:li:image:C4E10AQF', altText: 'First' }, { id: 'urn:li:image:C4E10AQF', altText: 'Second' }] } });
});

test('LinkedIn video: uploaded in the parts LinkedIn asks for, finalized with their ETags, then posted', async () => {
  const name = 'c'.repeat(32) + '.mp4', bytes = Buffer.from(Array.from({ length: 1001 }, (_, i) => i % 251));
  mkdirSync(join(mediaDir, 'video'), { recursive: true });
  writeFileSync(join(mediaDir, 'video', name), bytes);
  const vid = query<string>(cfg, `INSERT INTO video_files (agency_id, client_id, file_name, content_type, bytes, duration, width, height, source, created_by)
    SELECT agency_id, id, '${name}', 'video/mp4', 1001, 20, 1280, 720, 'upload', 'owner@ordix.example' FROM clients WHERE id = '${echelon}' RETURNING to_json(id);`);
  calls.length = 0;
  const r = await post('Meet the team', { video_id: vid });
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  const puts = calls.filter(c => c.method === 'PUT');
  assert.deepEqual(Buffer.concat(puts.map(c => Buffer.from(c.body))), bytes, 'the parts make up the whole file');
  assert.deepEqual(calls.find(c => c.url.includes('finalizeUpload'))!.body, { finalizeUploadRequest: { video: 'urn:li:video:D5', uploadToken: 'tok-1', uploadedPartIds: ['etag-0', 'etag-1'] } });
  assert.deepEqual(calls.find(c => c.path === '/rest/posts')!.body.content, { media: { id: 'urn:li:video:D5' } });
});

test('LinkedIn first comment goes on the new post as the page', async () => {
  calls.length = 0;
  const r = await post('Open roles this week', { first_comment: 'Apply: https://echelonstaffingsolutions.com/jobs' });
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  assert.equal(r.data.post.results.linkedin.firstCommentId, 'urn:li:comment:(urn:li:share:1,11)');
  const c = calls.find(x => x.method === 'POST' && x.path.endsWith('/comments'))!;
  assert.equal(decodeURIComponent(c.path), `/rest/socialActions/${r.data.post.results.linkedin.id}/comments`);
  assert.deepEqual(c.body, { actor: 'urn:li:organization:111', object: r.data.post.results.linkedin.id, message: { text: 'Apply: https://echelonstaffingsolutions.com/jobs' } });
});

test('LinkedIn likes and comments are read back for published posts', async () => {
  const { createSocial } = await import('../src/social.ts');
  const { createConnections } = await import('../src/connections.ts');
  const li = createLinkedIn(fakeLi);
  const conns = createConnections({ db: cfg, secrets, google: {} as any, meta: {} as any, linkedIn: li, linkedInApp: APP, publicUrl: 'https://app.ordixit.com' });
  const social = createSocial({ db: cfg, connections: conns, meta: {} as any, linkedIn: li, mediaDir, publicUrl: 'https://app.ordixit.com' });
  calls.length = 0;
  assert.ok(await social.refreshStats() >= 1);
  const sa = calls.find(c => c.path.startsWith('/rest/socialActions/') && !c.path.endsWith('/comments'))!;
  assert.match(decodeURIComponent(sa.path), /^\/rest\/socialActions\/urn:li:share:\d+$/);
  const p = (await owner('GET', `/api/clients/${echelon}/posts`)).data.posts.find((x: any) => x.results?.linkedin?.id);
  assert.deepEqual([p.metrics.linkedin.likes, p.metrics.linkedin.comments, p.metrics.linkedin.shares], [9, 4, null]);
  const inbox = (await owner('GET', `/api/clients/${echelon}/social-comments`)).data.items.filter((c: any) => c.network === 'linkedin');
  assert.ok(inbox.length >= 1); assert.ok(inbox.every((c: any) => c.body === 'Is this remote?' && c.author === 'A LinkedIn member'), 'the page’s own comments are left out');
  calls.length = 0;
  assert.equal((await owner('POST', `/api/social-comments/${inbox[0].id}/reply`, { text: 'Yes (fully remote)' })).status, 200);
  const rp = calls.find(c => c.method === 'POST' && c.path.endsWith('/comments'))!;
  assert.deepEqual(rp.body, { actor: 'urn:li:organization:111', object: p.results.linkedin.id, parentComment: 'urn:li:comment:(urn:li:share:1,9)', message: { text: 'Yes \\(fully remote\\)' } });
});

test('scheduled LinkedIn posts go out when due', async () => {
  const d = await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['linkedin'], message: 'Scheduled', scheduled_at: new Date(Date.now() + 3600e3).toISOString() });
  assert.equal((await owner('POST', `/api/posts/${d.data.id}/submit`, {})).data.post.status, 'scheduled');
  psql(cfg, `ALTER TABLE social_posts DISABLE TRIGGER USER; UPDATE social_posts SET scheduled_at = now() - interval '1 minute' WHERE id = '${d.data.id}'; ALTER TABLE social_posts ENABLE TRIGGER USER;`);
  const { createSocial } = await import('../src/social.ts');
  const { createConnections } = await import('../src/connections.ts');
  const li = createLinkedIn(fakeLi);
  const conns = createConnections({ db: cfg, secrets, google: {} as any, meta: {} as any, linkedIn: li, linkedInApp: APP, publicUrl: 'https://app.ordixit.com' });
  const social = createSocial({ db: cfg, connections: conns, meta: {} as any, linkedIn: li, mediaDir, publicUrl: 'https://app.ordixit.com' });
  assert.equal(await social.runDue(), 1);
  assert.equal(query<string>(cfg, `SELECT to_json(status) FROM social_posts WHERE id = '${d.data.id}';`), 'published');
});

test('bulk schedule from a CSV: every row checked first, then each scheduled in the person’s time zone', async () => {
  assert.deepEqual(parseCsv('a,b\r\n"x, ""y""\nz",2\n\n'), [['a', 'b'], ['x, "y"\nz', '2']]);
  assert.equal(zonedTime('2027-01-15', '9:30 AM', 'America/Phoenix')!.toISOString(), '2027-01-15T16:30:00.000Z');
  assert.equal(zonedTime('07/04/2027', '17:05', 'America/New_York')!.toISOString(), '2027-07-04T21:05:00.000Z', 'summer time');
  assert.equal(zonedTime('2027-03-14', '02:30', 'America/New_York'), null, 'a time skipped by the clock change');
  assert.equal(zonedTime('2027-02-30', '10:00', 'UTC'), null); assert.equal(zonedTime('2027-01-15', '13:00 PM', 'UTC'), null);
  assert.equal(zonedTime('2027-01-15', '10:00', 'Not/AZone'), null);
  const url = `/api/clients/${echelon}/posts/bulk`;
  assert.match((await owner('POST', url, { csv: 'when,text\n2027-01-15 09:00,Hi', tz: 'UTC' })).data.error, /date, time and text/);
  assert.equal((await other('POST', url, { csv: 'date,time,text\n2027-01-15,09:00,Hi', tz: 'UTC' })).status, 403);
  const before1 = query<number>(cfg, `SELECT count(*) FROM social_posts;`);
  const csv = 'Date,Time,Networks,Text,Link\n' +
    '2027-01-15,9:30 AM,linkedin,"Hiring forklift operators, Columbus",https://echelonstaffingsolutions.com/jobs\n' +
    '2020-01-01,10:00,linkedin,Old,\n' +
    '2027-01-16,10:00,myspace,Nope,\n' +
    '2027-01-17,10:00,facebook,No page,\n' +
    '2027-01-18,25:00,linkedin,Bad time,\n' +
    '2027-01-19,10:00,LinkedIn,Fine too,http://insecure.example\n';
  const chk = await owner('POST', url, { csv, tz: 'America/Phoenix', go: true });
  assert.equal(chk.status, 200, JSON.stringify(chk.data));
  assert.deepEqual([chk.data.ok, chk.data.bad, chk.data.created], [1, 5, 0], 'nothing is created while any row is wrong');
  assert.deepEqual(chk.data.rows.map((r: any) => [r.line, !!r.error]), [[2, false], [3, true], [4, true], [5, true], [6, true], [7, true]]);
  assert.match(chk.data.rows[1].error, /has passed/); assert.match(chk.data.rows[2].error, /facebook, instagram, x, linkedin or google/);
  assert.match(chk.data.rows[3].error, /Facebook Page/); assert.match(chk.data.rows[4].error, /time like/); assert.match(chk.data.rows[5].error, /https/);
  assert.equal(chk.data.rows[0].at, '2027-01-15T16:30:00.000Z');
  assert.equal(query<number>(cfg, `SELECT count(*) FROM social_posts;`), before1);
  const good = 'date,time,networks,text,link\n2027-01-15,9:30 AM,linkedin,"Hiring forklift operators, Columbus",https://echelonstaffingsolutions.com/jobs\n2027-01-16,14:00,linkedin,Second,\n';
  const dry = await owner('POST', url, { csv: good, tz: 'America/Phoenix' });
  assert.deepEqual([dry.data.ok, dry.data.created], [2, 0], 'checking alone creates nothing');
  const go = await owner('POST', url, { csv: good, tz: 'America/Phoenix', go: true });
  assert.deepEqual([go.data.created, go.data.scheduled, go.data.waiting], [2, 2, 0]);
  assert.deepEqual(query(cfg, `SELECT json_agg(json_build_object('s', status, 'at', to_char(scheduled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI'), 'm', message, 'n', networks) ORDER BY scheduled_at) FROM social_posts WHERE scheduled_at > '2027-01-01';`),
    [{ s: 'scheduled', at: '2027-01-15T16:30', m: 'Hiring forklift operators, Columbus', n: ['linkedin'] }, { s: 'scheduled', at: '2027-01-16T21:00', m: 'Second', n: ['linkedin'] }]);
  const many = 'date,time,text\n' + Array.from({ length: 101 }, () => '2027-02-01,10:00,x').join('\n');
  assert.match((await owner('POST', url, { csv: many, tz: 'UTC' })).data.error, /Up to 100 posts/);
});

test('posting queue: weekly times per client; Add to queue takes the next free one, and approval rules still apply', async () => {
  const url = `/api/clients/${echelon}/posting-queue`;
  assert.equal((await other('POST', url, { tz: 'UTC', slots: [] })).status, 403);
  assert.match((await owner('POST', url, { tz: 'Not/AZone', slots: [] })).data.error, /time zone/);
  assert.match((await owner('POST', url, { tz: 'UTC', slots: [{ day: 7, time: '09:00' }] })).data.error, /day and a time/);
  const draft = async (msg: string) => (await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['linkedin'], message: msg })).data.id as string;
  const d0 = await draft('No times yet');
  assert.match((await owner('POST', `/api/posts/${d0}/queue`, {})).data.error, /posting times/);
  const set = await owner('POST', url, { tz: 'America/Phoenix', slots: [0, 1, 2, 3, 4, 5, 6].flatMap(day => [{ day, time: '9:00' }, { day, time: '17:00' }]).concat([{ day: 1, time: '09:00' }]) });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.equal(set.data.slots.length, 14, 'duplicates dropped, times padded');
  assert.equal(set.data.slots[0].time, '09:00');
  assert.equal(set.data.next.length, 5);
  for (const t of set.data.next) { assert.ok(Date.parse(t) > Date.now()); assert.ok(['16:00', '00:00'].includes(t.slice(11, 16)), t); }
  assert.deepEqual([...set.data.next].sort(), set.data.next, 'soonest first');
  const q1 = await owner('POST', `/api/posts/${d0}/queue`, {});
  assert.equal(q1.status, 200, JSON.stringify(q1.data));
  assert.deepEqual([q1.data.post.status, q1.data.at, Date.parse(q1.data.post.scheduled_at)], ['scheduled', set.data.next[0], Date.parse(set.data.next[0])]);
  const q2 = await owner('POST', `/api/posts/${await draft('Second in line')}/queue`, {});
  assert.equal(q2.data.at, set.data.next[1], 'a taken time is skipped');
  const got = await owner('GET', url);
  assert.equal(got.data.next[0], set.data.next[2]);
  assert.equal((await owner('POST', `/api/posts/${q1.data.post.id}/queue`, {})).status, 409, 'only drafts');
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'social_queues' AND entity_id = '${echelon}';`) >= 1, 'changes are audited');
  assert.equal(typeof got.data.measured, 'number'); assert.ok(Array.isArray(got.data.best));
});

test('saved snippets per client, and duplicating any post into a new draft', async () => {
  const url = `/api/clients/${echelon}/snippets`;
  assert.equal((await other('POST', url, { name: 'Tags', body: '#hiring' })).status, 403);
  assert.match((await owner('POST', url, { name: '', body: '#hiring' })).data.error, /name/);
  assert.match((await owner('POST', url, { name: 'Tags', body: ' ' })).data.error, /snippet text/);
  const s1 = await owner('POST', url, { name: 'Tags', body: '#hiring #columbus' });
  assert.equal(s1.status, 200, JSON.stringify(s1.data));
  await owner('POST', url, { name: 'Apply', body: 'Apply today at the link.' });
  const list = (await owner('GET', url)).data.snippets;
  assert.deepEqual(list.map((s: any) => s.name), ['Apply', 'Tags'], 'sorted by name');
  assert.equal((await other('GET', url)).status, 403);
  const rm = await owner('POST', `/api/snippets/${list[0].id}/remove`, {});
  assert.deepEqual(rm.data.snippets.map((s: any) => s.name), ['Tags']);
  assert.equal((await owner('POST', `/api/snippets/${list[0].id}/remove`, {})).status, 404, 'already removed');
  assert.equal(query<number>(cfg, `SELECT count(*) FROM social_snippets WHERE client_id = '${echelon}';`), 2, 'removed means archived, not deleted');
  const src = (await owner('POST', `/api/clients/${echelon}/posts`, { networks: ['linkedin'], message: 'Copy me', link_url: 'https://echelonstaffingsolutions.com/jobs', scheduled_at: '2027-03-01T15:00:00Z' })).data;
  const dup = await owner('POST', `/api/posts/${src.id}/duplicate`, {});
  assert.equal(dup.status, 200, JSON.stringify(dup.data));
  assert.notEqual(dup.data.post.id, src.id);
  assert.deepEqual([dup.data.post.status, dup.data.post.message, dup.data.post.link_url, dup.data.post.networks, dup.data.post.scheduled_at], ['draft', 'Copy me', 'https://echelonstaffingsolutions.com/jobs', ['linkedin'], null]);
  assert.equal((await other('POST', `/api/posts/${src.id}/duplicate`, {})).status, 404, 'other agencies can’t see it');
});

const rss = (items: [string, string][]) => `<?xml version="1.0"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>Echelon News</title><link>https://echelonstaffingsolutions.com</link>` +
  items.map(([id, title]) => `<item><title><![CDATA[${title}]]></title><link>https://echelonstaffingsolutions.com/news/${id}</link><guid>${id}</guid><description>&lt;p&gt;${title} &amp;amp; more details here.&lt;/p&gt;</description><media:content url="https://echelonstaffingsolutions.com/img/${id}.jpg" medium="image"/></item>`).join('') + '</channel></rss>';

test('blog feeds: parsing RSS and Atom; existing items are skipped, new ones become drafts (oldest first, 5 a check)', async () => {
  const p = parseFeed(rss([['b', 'Second'], ['a', 'First & best']]));
  assert.equal(p.title, 'Echelon News');
  assert.deepEqual(p.items.map(i => [i.id, i.title, i.link, i.image]), [['b', 'Second', 'https://echelonstaffingsolutions.com/news/b', 'https://echelonstaffingsolutions.com/img/b.jpg'], ['a', 'First & best', 'https://echelonstaffingsolutions.com/news/a', 'https://echelonstaffingsolutions.com/img/a.jpg']]);
  assert.equal(draftText(p.items[1]), 'First & best\n\n& more details here.');
  const atom = parseFeed('<feed xmlns="http://www.w3.org/2005/Atom"><title>Blog</title><entry><id>tag:1</id><title type="html">Hello</title><link rel="alternate" href="https://blog.example/hello"/><summary>Hi there</summary></entry></feed>');
  assert.deepEqual([atom.title, atom.items[0].id, atom.items[0].link, atom.items[0].summary], ['Blog', 'tag:1', 'https://blog.example/hello', 'Hi there']);
  const url = `/api/clients/${echelon}/feeds`, feed = 'https://echelonstaffingsolutions.com/feed';
  feedBodies[feed] = rss([['b', 'Second'], ['a', 'First']]);
  feedBodies['https://echelonstaffingsolutions.com/'] = '<html><body>Home</body></html>';
  assert.equal((await other('POST', url, { url: feed, networks: ['linkedin'] })).status, 403);
  assert.match((await owner('POST', url, { url: 'https://intranet.example/feed', networks: ['linkedin'] })).data.error, /public internet/);
  assert.match((await owner('POST', url, { url: 'https://echelonstaffingsolutions.com/', networks: ['linkedin'] })).data.error, /web page, not a feed/);
  assert.match((await owner('POST', url, { url: feed, networks: [] })).data.error, /Choose where/);
  const before1 = query<number>(cfg, `SELECT count(*) FROM social_posts WHERE client_id = '${echelon}';`);
  const add = await owner('POST', url, { url: feed, networks: ['linkedin'] });
  assert.equal(add.status, 200, JSON.stringify(add.data));
  assert.deepEqual([add.data.found, add.data.feeds.length, add.data.feeds[0].title], [2, 1, 'Echelon News']);
  assert.equal((await owner('POST', url, { url: feed, networks: ['linkedin'] })).status, 409, 'no duplicates');
  const id = add.data.feeds[0].id;
  assert.equal((await owner('POST', `/api/feeds/${id}/check`, {})).data.made, 0, 'existing articles are skipped');
  feedBodies[feed] = rss([['i', 'I'], ['h', 'H'], ['g', 'G'], ['f', 'F'], ['e', 'E'], ['d', 'D'], ['c', 'C'], ['b', 'Second'], ['a', 'First']]);
  assert.equal((await owner('POST', `/api/feeds/${id}/check`, {})).data.made, 5);
  const made = query<{ message: string; status: string; by: string; link: string; img: string }[]>(cfg, `SELECT json_agg(json_build_object('message', message, 'status', status, 'by', created_by, 'link', link_url, 'img', image_url) ORDER BY created_at, message)
    FROM social_posts WHERE client_id = '${echelon}' AND created_by = 'system:feeds';`);
  assert.deepEqual(made.map(x => x.message.split('\n')[0]), ['C', 'D', 'E', 'F', 'G'], 'the oldest new ones first');
  assert.deepEqual([made[0].status, made[0].by, made[0].link, made[0].img], ['draft', 'system:feeds', 'https://echelonstaffingsolutions.com/news/c', 'https://echelonstaffingsolutions.com/img/c.jpg']);
  const again = await owner('POST', `/api/feeds/${id}/check`, {});
  assert.equal(again.data.made, 2, 'the rest next time');
  assert.equal(again.data.feeds[0].drafts, 7);
  assert.equal((await owner('POST', `/api/feeds/${id}/check`, {})).data.made, 0);
  assert.equal(query<number>(cfg, `SELECT count(*) FROM social_posts WHERE client_id = '${echelon}';`), before1 + 7);
  delete feedBodies[feed];
  const broken = await owner('POST', `/api/feeds/${id}/check`, {});
  assert.match(broken.data.feeds[0].last_error, /answered 404/);
  assert.equal((await other('POST', `/api/feeds/${id}/remove`, {})).status, 404);
  assert.deepEqual((await owner('POST', `/api/feeds/${id}/remove`, {})).data.feeds, []);
  assert.equal(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'social_feeds' AND entity_id = '${id}';`), 2, 'added and removed are audited; hourly checks are not');
});

test('a lapsed 60-day token without a refresh token asks for a reconnect; with one, it refreshes', async () => {
  assert.equal((await connect('short')).status, 200);
  await startServer();                                     // no tokens in memory
  const r = await post('After expiry');
  assert.equal(r.data.post.status, 'failed');
  assert.match(r.data.post.results.linkedin.error, /Reconnect LinkedIn/);
  assert.equal(connection().status, 'needs_reconnect');
  assert.equal((await connect('refreshable')).status, 200);
  await startServer();
  const before1 = connection();
  const r2 = await post('Refreshed');
  assert.equal(r2.data.post.status, 'published', JSON.stringify(r2.data.post.results));
  const after1 = connection();
  assert.ok(calls.some(c => c.path === '/oauth/v2/accessToken' && c.body.grant_type === 'refresh_token'));
  assert.notEqual(after1.ref, before1.ref); assert.ok(Date.parse(after1.expires!) > Date.now() + 50 * 864e5, 'the new expiry is recorded');
  assert.equal(JSON.parse(secrets.get(after1.ref!)).refreshToken, 'li-refresh-1');
});

test('disconnecting revokes the LinkedIn token', async () => {
  calls.length = 0;
  const c = connection();
  const tok = JSON.parse(secrets.get(c.ref!)).accessToken;
  assert.equal((await owner('POST', `/api/connections/${c.id}/disconnect`, {})).status, 200);
  const rv = calls.find(x => x.path === '/oauth/v2/revoke');
  assert.deepEqual(rv?.body, { token: tok, client_id: APP.clientId, client_secret: APP.clientSecret });
  assert.equal(connection(), null);
});
