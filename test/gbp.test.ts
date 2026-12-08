// Google Business Profile (038), against a simulated Google: locations listed when Google is connected, reviews and
// posts in the Local tab, replies and posts published (and removed) with the agency's live-actions rule, limits and
// checks, Google refusing in plain words, and the logs kept.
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
import { createGoogle, GOOGLE_SCOPES, type FetchFn } from '../src/google.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('gbp');
let server: Server, base = '';
const LOC = 'accounts/111/locations/222';
const calls: { method: string; url: string; body: any }[] = [];
let refuse = false;
const reviews = [
  { reviewId: 'r1', reviewer: { displayName: 'Maria G.' }, starRating: 'FIVE', comment: 'Great service', updateTime: '2026-12-01T10:00:00Z', reviewReply: { comment: 'Thank you!', updateTime: '2026-12-02T10:00:00Z' } },
  { reviewId: 'r2', reviewer: { displayName: 'Tom', isAnonymous: false }, starRating: 'TWO', comment: 'Slow', updateTime: '2026-12-03T10:00:00Z' },
  { reviewId: 'r3', reviewer: { isAnonymous: true }, starRating: 'FOUR', updateTime: '2026-12-04T10:00:00Z' },
];
const posts: any[] = [{ name: `${LOC}/localPosts/p1`, summary: 'Open on Saturdays', state: 'LIVE', createTime: '2026-11-20T10:00:00Z', searchUrl: 'https://local.google.com/p1' }];
const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`;
const fakeFetch: FetchFn = async (url, init) => {
  const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
  const method = init?.method ?? 'GET', body = init?.body && !url.startsWith('https://oauth2') ? JSON.parse(init.body) : undefined;
  if (url === 'https://oauth2.googleapis.com/token') {
    const form = new URLSearchParams(init?.body ?? '');
    if (form.get('grant_type') === 'authorization_code') return json(200, { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, scope: GOOGLE_SCOPES.join(' '), id_token: idToken('owner@smiles.example') });
    return json(200, { access_token: 'access-2', expires_in: 3600 });
  }
  if (url.startsWith('https://www.googleapis.com/webmasters') || url.startsWith('https://analyticsadmin')) return json(200, {});
  if (url.startsWith('https://mybusinessaccountmanagement.googleapis.com/v1/accounts')) return json(200, { accounts: [{ name: 'accounts/111', accountName: 'Smiles' }] });
  if (url.startsWith('https://mybusinessbusinessinformation.googleapis.com/v1/accounts/111/locations'))
    return json(200, { locations: [{ name: 'locations/222', title: 'Desert Smiles', storefrontAddress: { addressLines: ['1 Main St'], locality: 'Phoenix' } }, { name: 'locations/333', title: 'Desert Smiles Mesa' }] });
  if (url.startsWith('https://mybusiness.googleapis.com/v4/')) {
    calls.push({ method, url, body });
    if (refuse) return json(403, { error: { message: 'The caller does not have permission' } });
    const path = url.slice('https://mybusiness.googleapis.com/v4/'.length).split('?')[0];
    if (path === `${LOC}/reviews`) return json(200, { reviews, averageRating: 3.7, totalReviewCount: 3 });
    if (path === `${LOC}/localPosts` && method === 'GET') return json(200, { localPosts: posts });
    if (path === `${LOC}/localPosts` && method === 'POST') { const p = { name: `${LOC}/localPosts/p${posts.length + 1}`, ...body, state: 'LIVE', createTime: '2026-12-08T10:00:00Z', searchUrl: 'https://local.google.com/new' }; posts.unshift(p); return json(200, p); }
    const rr = path.match(/^accounts\/111\/locations\/222\/reviews\/([^/]+)\/reply$/);
    if (rr && method === 'PUT') { const v: any = reviews.find(x => x.reviewId === rr[1]); v.reviewReply = { comment: body.comment, updateTime: '2026-12-08T10:00:00Z' }; return json(200, v.reviewReply); }
    if (rr && method === 'DELETE') { const v: any = reviews.find(x => x.reviewId === rr[1]); delete v.reviewReply; return json(200, {}); }
    if (method === 'DELETE' && path.startsWith(`${LOC}/localPosts/`)) { const i = posts.findIndex(p => p.name === path); if (i >= 0) posts.splice(i, 1); return json(200, {}); }
  }
  return json(404, {});
};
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
let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, analyst: ReturnType<typeof client>, buyer: ReturnType<typeof client>, smiles = '';
const g = (path = '') => `/api/clients/${smiles}/gbp${path}`;
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'a'.repeat(64)), google: createGoogle({ fetchFn: fakeFetch }),
    googleApp: { clientId: 'ordix-client-id', clientSecret: 'ordix-secret' }, publicUrl: 'https://app.ordixit.com' });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  smiles = (await owner('POST', '/api/clients', { name: 'Desert Smiles', domain: 'smiles.example' })).data.id;
  for (const [n, e, t] of [['Sam Patel', 'sam', 'seo_specialist'], ['Ana Lyst', 'ana', 'analyst'], ['Max Buyer', 'max', 'media_buyer']])
    await owner('POST', '/api/team', { fullName: n, email: `${e}@ordix.example`, template: t });
  seo = await onboard('sam@ordix.example'); analyst = await onboard('ana@ordix.example'); buyer = await onboard('max@ordix.example');
});
after(async () => { await new Promise(r => server.close(r)); drop(); });

test('Google connect asks to manage Business Profiles and lists the locations', async () => {
  assert.ok(GOOGLE_SCOPES.includes('https://www.googleapis.com/auth/business.manage'));
  const none = (await seo('GET', g())).data;
  assert.equal(none.connected, false); assert.equal(none.google, false);
  const r = await owner('POST', `/api/clients/${smiles}/connections/google`, {});
  const state = new URL(r.data.url).searchParams.get('state');
  assert.match(new URL(r.data.url).searchParams.get('scope')!, /business\.manage/);
  assert.equal((await owner('POST', '/oauth/google/finish', { query: `?state=${state}&code=good-code` })).status, 200);
  const props = (await owner('GET', `/api/clients/${smiles}/connections`)).data[0].properties.filter((p: any) => p.kind === 'gbp_location');
  assert.deepEqual(props.map((p: any) => p.label).sort(), ['Desert Smiles (1 Main St, Phoenix)', 'Desert Smiles Mesa']);
  assert.equal((await seo('GET', g())).data.google, true, 'two locations: none chosen yet');
  const pick = props.find((p: any) => p.label.startsWith('Desert Smiles (')).id;
  assert.equal((await owner('POST', `/api/properties/${pick}/select`, {})).status, 200);
});

test('reviews and posts, and who sees them', async () => {
  assert.equal((await buyer('GET', g())).status, 403);
  const d = (await analyst('GET', g())).data;
  assert.equal(d.connected, true); assert.equal(d.location, 'Desert Smiles (1 Main St, Phoenix)');
  assert.equal(d.edit, false); assert.equal(d.publish, false);
  assert.equal(d.rating, 3.7); assert.equal(d.total, 3); assert.equal(d.unanswered, 2);
  assert.deepEqual(d.reviews.map((v: any) => [v.id, v.reviewer, v.rating, v.reply?.comment ?? null]),
    [['r1', 'Maria G.', 5, 'Thank you!'], ['r2', 'Tom', 2, null], ['r3', 'A Google user', 4, null]]);
  assert.deepEqual(d.posts.map((p: any) => [p.name, p.summary, p.by]), [[`${LOC}/localPosts/p1`, 'Open on Saturdays', null]]);
  assert.equal((await analyst('POST', g('/reviews/r2/reply'), { text: 'Sorry' })).status, 403);
  assert.equal((await seo('GET', g())).data.publish, true, 'live actions are immediate by default');
});

test('replying to a review, and removing the reply', async () => {
  assert.match((await seo('POST', g('/reviews/r2/reply'), { text: '   ' })).data.error, /Write the reply/);
  assert.equal((await seo('POST', g('/reviews/r2/reply'), { text: 'x'.repeat(4097) })).status, 400);
  assert.equal((await seo('POST', g('/reviews/nope/reply'), { text: 'Hi' })).status, 404);
  assert.equal((await seo('POST', g('/reviews/r2/reply/delete'), {})).status, 404, 'no reply to remove');
  const r = await seo('POST', g('/reviews/r2/reply'), { text: 'Sorry about the wait, Tom. Please call us.' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const put = calls.find(c => c.method === 'PUT')!;
  assert.equal(put.url, `https://mybusiness.googleapis.com/v4/${LOC}/reviews/r2/reply`);
  assert.deepEqual(put.body, { comment: 'Sorry about the wait, Tom. Please call us.' });
  const after1 = (await analyst('GET', g())).data;
  assert.equal(after1.unanswered, 1, 'cache cleared after replying');
  assert.equal((await seo('POST', g('/reviews/r1/reply/delete'), {})).status, 200);
  assert.ok(calls.some(c => c.method === 'DELETE' && c.url.endsWith('/reviews/r1/reply')));
  const log = (await analyst('GET', g())).data.replies;
  assert.deepEqual(log.map((x: any) => [x.reviewId, x.action, x.rating, x.by]), [['r1', 'delete', 5, 'sam@ordix.example'], ['r2', 'reply', 2, 'sam@ordix.example']]);
  assert.throws(() => psql(cfg, `DELETE FROM gbp_replies;`));
});

test('posts: checks, publishing, deleting, 10 a day', async () => {
  assert.match((await seo('POST', g('/posts'), { summary: '' })).data.error, /Write the post/);
  assert.match((await seo('POST', g('/posts'), { summary: 'x'.repeat(1501) })).data.error, /1,500/);
  assert.match((await seo('POST', g('/posts'), { summary: 'Hi', ctaType: 'DANCE' })).data.error, /button from the list/);
  assert.match((await seo('POST', g('/posts'), { summary: 'Hi', ctaType: 'BOOK', ctaUrl: 'http://smiles.example/book' })).data.error, /https/);
  const r = await seo('POST', g('/posts'), { summary: 'Free whitening in December', ctaType: 'BOOK', ctaUrl: 'https://smiles.example/book' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.url, 'https://local.google.com/new');
  const sent = calls.filter(c => c.method === 'POST').pop()!;
  assert.deepEqual(sent.body, { languageCode: 'en-US', topicType: 'STANDARD', summary: 'Free whitening in December', callToAction: { actionType: 'BOOK', url: 'https://smiles.example/book' } });
  const call = await seo('POST', g('/posts'), { summary: 'Call us today', ctaType: 'CALL', ctaUrl: 'https://ignored.example' });
  assert.equal(call.status, 200);
  assert.deepEqual(calls.filter(c => c.method === 'POST').pop()!.body.callToAction, { actionType: 'CALL' }, 'Call needs no address');
  const d = (await analyst('GET', g())).data;
  assert.equal(d.posts[0].by, 'sam@ordix.example');
  assert.equal((await seo('POST', g('/posts/delete'), { name: 'accounts/999/locations/1/localPosts/p1' })).status, 404, 'only this location’s posts');
  assert.equal((await seo('POST', g('/posts/delete'), { name: `${LOC}/localPosts/../../x` })).status, 404);
  assert.equal((await seo('POST', g('/posts/delete'), { name: r.data.name })).status, 200);
  assert.ok(query<string>(cfg, `SELECT to_json(deleted_by) FROM gbp_posts WHERE google_name = '${r.data.name}';`));
  assert.throws(() => psql(cfg, `UPDATE gbp_posts SET summary = 'changed';`), /only marking a post deleted/);
  assert.throws(() => psql(cfg, `DELETE FROM gbp_posts;`));
  psql(cfg, `INSERT INTO gbp_posts (agency_id, client_id, location, google_name, summary, posted_by) SELECT agency_id, id, '${LOC}', 'x' || g, 'filler', 't' FROM clients, generate_series(1, 8) g WHERE id = '${smiles}';`);
  assert.equal((await seo('POST', g('/posts'), { summary: 'One more' })).status, 429);
});

test('approve-first agencies need SEO approve to publish; Google refusing is explained', async () => {
  psql(cfg, `UPDATE agencies SET live_actions = 'approve_first';`);
  const d = (await seo('GET', g())).data;
  assert.equal(d.edit, true); assert.equal(d.publish, false);
  assert.match((await seo('POST', g('/reviews/r3/reply'), { text: 'Thanks!' })).data.error, /SEO approve/);
  assert.equal((await owner('POST', g('/reviews/r3/reply'), { text: 'Thanks!' })).status, 200, 'the owner can approve');
  psql(cfg, `UPDATE agencies SET live_actions = 'immediate';`);
  refuse = true;
  posts.push({ name: `${LOC}/localPosts/force-refetch`, summary: 'x' });
  const r = await owner('POST', g('/reviews/r3/reply/delete'), {});
  assert.equal(r.status, 502); assert.match(r.data.error, /approved One Health for the Business Profile APIs/);
  refuse = false;
});

test('Social tab: posts go to the Business Profile too, now or scheduled, recorded like Local tab posts', async () => {
  refuse = false;
  const ov = (await owner('GET', `/api/clients/${smiles}/posts`)).data;
  assert.equal(ov.gbpLocation, 'Desert Smiles (1 Main St, Phoenix)'); assert.equal(ov.gbpLimit, 1500);
  const long = await owner('POST', `/api/clients/${smiles}/posts`, { networks: ['google'], message: 'x'.repeat(1600) });
  assert.match((await owner('POST', `/api/posts/${long.data.id}/submit`, {})).data.error, /up to 1,500 characters; this one is 1600/);
  const img = await owner('POST', `/api/clients/${smiles}/posts`, { networks: ['google'], message: '', image_url: 'https://cdn.example/a.png' });
  assert.match((await owner('POST', `/api/posts/${img.data.id}/submit`, {})).data.error, /need text/);
  psql(cfg, `ALTER TABLE gbp_posts DISABLE TRIGGER USER; DELETE FROM gbp_posts; ALTER TABLE gbp_posts ENABLE TRIGGER USER;`);
  calls.length = 0;
  const d = await owner('POST', `/api/clients/${smiles}/posts`, { networks: ['google'], message: 'Free whitening consults this week', link_url: 'https://smiles.example/book', image_url: 'https://cdn.example/smile.jpg' });
  const r = await owner('POST', `/api/posts/${d.data.id}/submit`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  assert.equal(r.data.post.results.google.url, 'https://local.google.com/new');
  const sent = calls.find(c => c.method === 'POST' && c.url.endsWith(`${LOC}/localPosts`))!;
  assert.deepEqual(sent.body, { languageCode: 'en-US', topicType: 'STANDARD', summary: 'Free whitening consults this week',
    callToAction: { actionType: 'LEARN_MORE', url: 'https://smiles.example/book' }, media: [{ mediaFormat: 'PHOTO', sourceUrl: 'https://cdn.example/smile.jpg' }] });
  assert.deepEqual(query(cfg, `SELECT json_build_object('by', posted_by, 'cta', cta_type, 'url', cta_url) FROM gbp_posts ORDER BY posted_at DESC LIMIT 1;`),
    { by: 'owner@ordix.example', cta: 'LEARN_MORE', url: 'https://smiles.example/book' });
  // Google refusing shows on the post; the 10 a day limit is shared with the Local tab.
  refuse = true;
  const f = await owner('POST', `/api/clients/${smiles}/posts`, { networks: ['google'], message: 'Refused' });
  const rf = await owner('POST', `/api/posts/${f.data.id}/submit`, {});
  assert.equal(rf.data.post.status, 'failed'); assert.match(rf.data.post.results.google.error, /owner or manager of this Business Profile/);
  refuse = false;
  psql(cfg, `INSERT INTO gbp_posts (agency_id, client_id, location, google_name, summary, posted_by) SELECT agency_id, id, '${LOC}', 'n', 's', 't' FROM clients, generate_series(1, 9) WHERE id = '${smiles}';`);
  const lim = await owner('POST', `/api/clients/${smiles}/posts`, { networks: ['google'], message: 'Eleventh' });
  assert.match((await owner('POST', `/api/posts/${lim.data.id}/submit`, {})).data.post.results.google.error, /10 Business Profile posts/);
});
