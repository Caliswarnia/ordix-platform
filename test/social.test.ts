// Social posting against a simulated Meta: publish now to Facebook and Instagram (Page token per request,
// Instagram container then publish with a retry), schedule and the due-post run, approve-first, one network
// failing, back to draft, image uploads served at /media, isolation and audit.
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
import { createMeta } from '../src/meta.ts';
import { createGoogle, type FetchFn } from '../src/google.ts';
import { createSocial, tagLink, cleanLabels } from '../src/social.ts';
import { createJobs } from '../src/jobs.ts';
import { visitSource } from '../src/bio.ts';
import { createConnections } from '../src/connections.ts';
import { query } from '../src/db.ts';
import type { Mail } from '../src/mail.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('social');
let server: Server, base = '';
const posts: { path: string; body: URLSearchParams }[] = [];
let igNotReadyOnce = true, reelChecks = 0;
const storyUploads: Record<string, string>[] = [];
const leadFilters: (string | null)[] = [];
let leadList: unknown[] = [];

const fakeMeta: FetchFn = async (url, init) => {
  const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
  const u = new URL(url), p = u.pathname.replace(/^\/v\d+\.\d+\//, ''), q = u.searchParams;
  if (init?.method === 'POST') {
    const body = new URLSearchParams(init.body ?? ''); posts.push({ path: p, body });
    const tok = body.get('access_token');
    if (p === '222/feed' || p === '222/photos' || p === '333/feed' || p === '333/photos')
      return tok === `page-token-${p.slice(0, 3)}` ? json(200, p.endsWith('photos') ? { id: 'photo-1', post_id: `${p.slice(0, 3)}_9001` } : { id: `${p.slice(0, 3)}_9002` }) : json(400, { error: { code: 190 } });
    if (p === '555000111/events') return tok === 'long-token' ? json(200, { events_received: 1 }) : json(400, { error: { code: 190 } });
    if (p === 'ig-777/media') return json(200, { id: body.get('media_type') === 'REELS' ? 'reel-container' : body.get('media_type') === 'STORIES' && body.get('video_url') ? 'story-container' : 'container-1' });
    if (p === '222/photo_stories') return tok === 'page-token-222' ? json(200, { success: true, post_id: 'story-1' }) : json(400, { error: { code: 190 } });
    if (p === '222/video_stories') return tok !== 'page-token-222' ? json(400, { error: { code: 190 } })
      : body.get('upload_phase') === 'start' ? json(200, { video_id: 'vs-1', upload_url: 'https://rupload.facebook.com/video-upload/v25.0/vs-1' }) : json(200, { success: true, post_id: 'vstory-1' });
    if (u.hostname === 'rupload.facebook.com') { storyUploads.push(init.headers ?? {}); return json(200, { success: true }); }
    if (p === '222/videos') return tok === 'page-token-222' ? json(200, { id: 'vid-1' }) : json(400, { error: { code: 190 } });
    if (/^c-fb-\d\/comments$/.test(p) || p === 'c-ig-1/replies') return tok?.startsWith('page-token-') ? json(200, { id: `reply-${posts.length}` }) : json(400, { error: { code: 190 } });
    if (/^\d+_\d+\/comments$/.test(p)) return tok?.startsWith('page-token-') ? json(200, { id: `fc-${p.split('/')[0]}` }) : json(400, { error: { code: 190 } });
    if (/^c-(fb|ig|bad)-\d+$/.test(p)) return tok?.startsWith('page-token-') ? json(200, { success: true }) : json(400, { error: { code: 190 } });
    if (p === 'ig-media-1/comments') return json(400, { error: { code: 100, message: 'Comments are turned off for this post' } });
    if (p === 'ig-777/media_publish') {
      if (igNotReadyOnce) { igNotReadyOnce = false; return json(400, { error: { code: 9007, message: 'Media ID is not available' } }); }
      return json(200, { id: 'ig-media-1' });
    }
    return json(404, { error: { message: 'unknown' } });
  }
  if (p === 'oauth/access_token' && q.get('code')) return json(200, { access_token: 'short-token' });
  if (p === 'oauth/access_token') return json(200, { access_token: 'long-token', expires_in: 60 * 86400 });
  if (p === 'me') return json(200, { id: '1', name: 'Lena Ruiz', email: 'lena@echelon.example' });
  if (p === 'me/permissions') return json(200, { data: [] });
  if (p === 'me/adaccounts') return json(200, { data: [] });
  if (p === 'me/accounts') return json(200, { data: [{ id: '222', name: 'Echelon Staffing Solutions', access_token: 'page-token-222' }, { id: '333', name: 'Echelon Careers', access_token: 'page-token-333' }] });
  if (p === '222/leadgen_forms') return q.get('access_token') === 'page-token-222' ? json(200, { data: [{ id: 'form-1', name: 'Forklift applicants', status: 'ACTIVE' }] }) : json(400, { error: { code: 190 } });
  if (p === '333/leadgen_forms') return json(403, { error: { code: 200, message: 'Requires leads_retrieval' } });
  if (p === 'form-1/leads') { leadFilters.push(q.get('filtering')); return json(200, { data: leadList }); }
  if (p === '222') return json(200, { instagram_business_account: { id: 'ig-777' } });
  if (p === 'story-container') return json(200, { status_code: 'FINISHED' });
  if (p === 'reel-container') return json(200, { status_code: reelChecks++ < 1 ? 'IN_PROGRESS' : 'FINISHED' });
  if (p === '333') return json(200, {});
  if (/^\d+_\d+\/comments$/.test(p)) return json(200, { data: p.startsWith('222_9001') ? [
    { id: 'c-fb-1', message: 'Is this still open?', from: { id: '501', name: 'Jo Diaz' }, created_time: '2026-12-08T10:00:00+0000' },
    { id: 'c-fb-2', message: 'Yes it is!', from: { id: '222', name: 'Echelon Staffing Solutions' }, created_time: '2026-12-08T10:05:00+0000' }] : [] });
  if (p === 'ig-media-1/comments') return json(200, { data: [{ id: 'c-ig-1', text: 'Love this', username: 'sam.k', timestamp: '2026-12-08T11:00:00+0000' }] });
  if (/^\d+_\d+$/.test(p) && /reactions/.test(q.get('fields') ?? '')) return q.get('access_token')?.startsWith('page-token-') ? json(200, { reactions: { summary: { total_count: 12 } }, comments: { summary: { total_count: 3 } }, shares: { count: 2 } }) : json(400, { error: { code: 190 } });
  if (p === 'ig-media-1' && /like_count/.test(q.get('fields') ?? '')) return json(200, { like_count: 40, comments_count: 5 });
  if (p === 'ig-media-1') return json(200, { permalink: 'https://www.instagram.com/p/abc/' });
  return json(404, { error: { message: 'unknown' } });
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

const secrets = new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64));
const mediaDir = mkdtempSync(join(tmpdir(), 'ordix-media-'));
const meta = createMeta({ fetchFn: fakeMeta, version: 'v25.0', sleep: async () => {} });
let owner: ReturnType<typeof client>, buyer: ReturnType<typeof client>, other: ReturnType<typeof client>;
let echelon = '';
const sent: Mail[] = []; let mailOn = false;   // the server's mailer: off except where a test turns it on
const later = () => new Date(Date.now() + 3 * 86400000).toISOString();
const PNG = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');

before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets, google: createGoogle({ fetchFn: fakeMeta }), meta, mediaDir,
    metaApp: { clientId: 'ordix-meta-app', clientSecret: 'ordix-meta-secret' }, publicUrl: 'https://app.ordixit.com',
    mailer: { get enabled() { return mailOn; }, async send(m: Mail) { if (m.to.startsWith('bounce@')) throw new Error('rejected'); sent.push(m); } } });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Max Buyer', email: 'max@ordix.example', template: 'media_buyer' });   // social: edit, not approve
  buyer = await onboard('max@ordix.example');
  const start = await owner('POST', `/api/clients/${echelon}/connections/meta`, {});
  const fin = await owner('POST', '/oauth/meta/finish', { query: `?state=${new URL(start.data.url).searchParams.get('state')}&code=good` });
  assert.equal(fin.status, 200, JSON.stringify(fin.data) + JSON.stringify(start.data));
});
after(() => { server.close(); drop(); });

test('the posting screen lists the client’s Pages; another agency can’t open it', async () => {
  const r = await owner('GET', `/api/clients/${echelon}/posts`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.mode, 'immediate');
  assert.deepEqual(r.data.pages.map((p: { id: string }) => p.id).sort(), ['222', '333']);
  assert.equal((await other('GET', `/api/clients/${echelon}/posts`)).status, 403);
});

test('images upload as JPEG or PNG only and are served publicly at a random address', async () => {
  const up = await buyer('POST', `/api/clients/${echelon}/media`, { data: PNG, name: 'hiring.png' });
  assert.equal(up.status, 200, JSON.stringify(up.data));
  assert.match(up.data.url, /^https:\/\/app\.ordixit\.com\/media\/[0-9a-f]{32}\.png$/);
  const r = await fetch(base + new URL(up.data.url).pathname);            // no session: Meta fetches it
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await r.arrayBuffer()).length, 11);
  assert.equal((await fetch(`${base}/media/${'0'.repeat(32)}.png`)).status, 404);
  assert.equal((await fetch(`${base}/media/..%2Fs.json`)).status, 404);
  assert.match((await buyer('POST', `/api/clients/${echelon}/media`, { data: 'data:image/png;base64,' + Buffer.from('<svg/>').toString('base64') })).data.error, /isn.t a JPEG or PNG/);
  assert.equal((await other('POST', `/api/clients/${echelon}/media`, { data: PNG })).status, 403, 'not for another agency’s client');
  await buyer('POST', `/api/clients/${echelon}/posts`, { networks: ['facebook'], page_id: '222', message: 'Uses it', image_url: up.data.url });
  const lib = await buyer('GET', `/api/clients/${echelon}/media`);
  assert.equal(lib.status, 200, JSON.stringify(lib.data));
  assert.deepEqual(lib.data.images.map((i: { url: string; name: string; used: number }) => [i.url, i.name, i.used]), [[up.data.url, 'hiring.png', 1]], 'the library lists it, with the posts using it');
  assert.equal((await other('GET', `/api/clients/${echelon}/media`)).status, 403, 'another agency can’t list it');
});

test('publishing now goes to Facebook and Instagram as the Page; Instagram is retried while the image is processed', async () => {
  const bad = await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['instagram'], message: 'Hi', link_url: 'http://x.example' });
  assert.match(bad.data.error, /https/);
  const d = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook', 'instagram'], message: 'We’re hiring forklift drivers in Phoenix.',
    link_url: 'https://echelonstaffingsolutions.com/jobs' })).data;
  assert.equal(d.status, 'draft');
  assert.match((await buyer('POST', `/api/posts/${d.id}/submit`, {})).data.error, /Instagram posts need an image/);
  await buyer('POST', `/api/clients/${echelon}/posts`, { ...d, image_url: 'https://app.ordixit.com/media/a.jpg' });
  const r = await buyer('POST', `/api/posts/${d.id}/submit`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  assert.deepEqual(r.data.post.results.facebook, { id: '222_9001', url: 'https://www.facebook.com/222_9001' });
  assert.deepEqual(r.data.post.results.instagram, { id: 'ig-media-1', url: 'https://www.instagram.com/p/abc/' });
  const photo = posts.find(x => x.path === '222/photos')!.body;
  assert.equal(photo.get('access_token'), 'page-token-222', 'posted with the Page’s own token');
  assert.match(photo.get('caption')!, /hiring forklift drivers[\s\S]*\/jobs/);
  assert.equal(posts.filter(x => x.path === 'ig-777/media_publish').length, 2, 'retried once while not ready');
  assert.match((await buyer('POST', `/api/clients/${echelon}/posts`, { ...d, id: d.id, message: 'edit' })).data.error, /Only drafts/);
});

test('first comment: posted as the Page right after publishing; a comment that fails doesn’t fail the post', async () => {
  const d = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook', 'instagram'], message: 'Open house Friday',
    image_url: 'https://app.ordixit.com/media/a.jpg', first_comment: '  #jobs #phoenix  ' })).data;
  assert.equal(d.first_comment, '#jobs #phoenix');
  const r = await buyer('POST', `/api/posts/${d.id}/submit`, {});
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  assert.equal(r.data.post.results.facebook.firstCommentId, 'fc-222_9001');
  assert.match(r.data.post.results.instagram.firstCommentError, /turned off/);
  assert.equal(r.data.post.results.instagram.id, 'ig-media-1');
  const c = posts.filter(x => x.path === '222_9001/comments').pop()!.body;
  assert.deepEqual([c.get('message'), c.get('access_token')], ['#jobs #phoenix', 'page-token-222']);
  const copy = await buyer('POST', `/api/posts/${d.id}/duplicate`, {});
  assert.equal(copy.data.post.first_comment, '#jobs #phoenix', 'duplicates keep it');
});

test('calendar feed: a private .ics link of upcoming and recent posts, read as the person; a new link stops the old; stop works', async () => {
  const c = (await owner('POST', '/api/clients', { name: 'Calendar Staffing' })).data.id;
  query(cfg, `INSERT INTO social_posts (agency_id, client_id, networks, message, status, scheduled_at, published_at, created_by)
      SELECT agency_id, id, ARRAY['facebook', 'linkedin'], x.m, x.s::text, now() + (x.h || ' hours')::interval, CASE WHEN x.s = 'published' THEN now() + (x.h || ' hours')::interval END, 'seed' FROM clients,
        (VALUES ('Hiring forklift drivers; nights, weekends', 'scheduled', 30), ('Check me', 'waiting_approval', 50), ('Old news', 'published', -48), ('Way later', 'scheduled', 24 * 90), ('Draft', 'draft', 10)) x(m, s, h)
      WHERE id = '${c}'; SELECT 'null'::json;`);
  assert.deepEqual((await owner('GET', '/api/calendar-feed')).data, { feed: null });
  const made = (await owner('POST', '/api/calendar-feed', {})).data;
  const path = new URL(made.url).pathname;
  assert.match(path, /^\/calendar\/[A-Za-z0-9_-]{43}\.ics$/);
  const res = await fetch(base + path);
  assert.equal(res.status, 200); assert.match(res.headers.get('content-type')!, /text\/calendar/);
  const ics = await res.text();
  assert.match(ics, /^BEGIN:VCALENDAR\r\n/); assert.match(ics, /END:VCALENDAR\r\n$/);
  assert.match(ics, /SUMMARY:Calendar Staffing: Hiring forklift drivers\\; nights\\, weekends/);
  assert.match(ics, /SUMMARY:\[Needs approval\] Calendar Staffing: Check me/);
  assert.match(ics, /SUMMARY:Calendar Staffing: Old news/);
  assert.doesNotMatch(ics, /Way later|SUMMARY:Calendar Staffing: Draft/);
  assert.ok(ics.split('\r\n').every(l => l.length <= 75), 'lines folded');
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, email, status, assigned_to, follow_up_on, submitted_at) SELECT agency_id, id, x.e, 'Forklift', x.n, 'lead@example.com', x.s, x.a,
      (now() AT TIME ZONE 'UTC')::date + x.d, now() FROM clients, (VALUES ('cf1', 'Maria Lopez', 'contacted', NULL, 2), ('cf2', 'Sam Lee', 'qualified', 'owner@ordix.example', 0),
        ('cf3', 'Theirs Person', 'contacted', 'kim@copperline.example', 1), ('cf4', 'Won Person', 'won', NULL, 1), ('cf5', 'Far Person', 'new', NULL, 90)) x(e, n, s, a, d) WHERE id = '${c}'; SELECT 'null'::json;`);
  const ics2 = await (await fetch(base + path)).text();
  assert.match(ics2, /SUMMARY:Follow up: Maria \(Calendar Staffing\)/); assert.match(ics2, /SUMMARY:Follow up: Sam \(Calendar Staffing\)/);
  assert.match(ics2, /DTSTART;VALUE=DATE:\d{8}\r\nDTEND;VALUE=DATE:\d{8}/); assert.match(ics2, /Contacted lead from Forklift/);
  assert.doesNotMatch(ics2, /Theirs|Won Person|Far Person|Lopez|lead@example\.com/, 'others’ leads, closed or far ones, last names and contact details stay out');
  assert.ok((await owner('GET', '/api/calendar-feed')).data.feed.lastUsedAt, 'last read is noted');
  const theirs = (await other('POST', '/api/calendar-feed', {})).data;
  assert.doesNotMatch(await (await fetch(base + new URL(theirs.url).pathname)).text(), /Calendar Staffing/, 'another agency sees none of it');
  const again = (await owner('POST', '/api/calendar-feed', {})).data;
  assert.equal((await fetch(base + path)).status, 404, 'the old link stops');
  assert.equal((await fetch(base + new URL(again.url).pathname)).status, 200);
  assert.deepEqual((await owner('POST', '/api/calendar-feed/stop', {})).data, { feed: null });
  assert.equal((await fetch(base + new URL(again.url).pathname)).status, 404);
  assert.equal((await fetch(base + '/calendar/nope.ics')).status, 404);
});

test('copy a post to other clients: drafts with the same content, no Page or video; other agencies\' clients skipped', async () => {
  const c2 = (await owner('POST', '/api/clients', { name: 'Copy Target Staffing' })).data.id;
  const theirs = (await other('POST', '/api/clients', { name: 'Not Yours' })).data.id;
  const src = (await owner('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook', 'linkedin'], message: 'Now hiring forklift drivers', link_url: 'https://example.com/jobs',
    image_url: 'https://example.com/a.png', first_comment: '#jobs', labels: ['Hiring'] })).data;
  assert.equal((await owner('POST', `/api/posts/${src.id}/copy-to`, { clientIds: [] })).status, 400);
  assert.equal((await other('POST', `/api/posts/${src.id}/copy-to`, { clientIds: [theirs] })).status, 404);
  const r = await owner('POST', `/api/posts/${src.id}/copy-to`, { clientIds: [c2, theirs, echelon] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual([r.data.copied.map((x: any) => x.clientId), r.data.skipped, r.data.videoLeftOut], [[c2], [theirs], false]);
  const p = (await owner('GET', `/api/clients/${c2}/posts`)).data.posts.find((x: any) => x.id === r.data.copied[0].postId);
  assert.deepEqual([p.status, p.message, p.link_url, p.image_url, p.first_comment, p.labels, p.networks, p.page_id],
    ['draft', 'Now hiring forklift drivers', 'https://example.com/jobs', 'https://example.com/a.png', '#jobs', ['Hiring'], ['facebook', 'linkedin'], '']);
  assert.equal((await other('GET', `/api/clients/${theirs}/posts`)).data.posts.length, 0, 'nothing reached the other agency');
});

test('words to avoid in posts: saved per client, listed with the posts, and a post that uses one can’t be scheduled', async () => {
  const { avoidedIn } = await import('../src/social.ts');
  assert.deepEqual(avoidedIn('Best PAY in town, guaranteed!', ['guaranteed', 'best pay', 'pay rate', 'town hall']), ['guaranteed', 'best pay']);
  assert.deepEqual(avoidedIn('Unguaranteed results', ['guaranteed']), [], 'whole words only');
  const c = (await owner('POST', '/api/clients', { name: 'Word Staffing' })).data.id;
  assert.equal((await other('POST', `/api/clients/${c}/post-words`, { words: 'x' })).status, 403);
  assert.equal((await owner('POST', `/api/clients/${c}/post-words`, { words: 'a'.repeat(61) })).status, 400);
  const r = await owner('POST', `/api/clients/${c}/post-words`, { words: 'Guaranteed, Acme Staffing, guaranteed,' });
  assert.deepEqual([r.status, r.data.words], [200, ['guaranteed', 'acme staffing']]);
  assert.deepEqual((await owner('GET', `/api/clients/${c}/posts`)).data.avoid, ['guaranteed', 'acme staffing']);
  const at = new Date(Date.now() + 3 * 86400_000).toISOString();
  const d = (await owner('POST', `/api/clients/${c}/posts`, { page_id: '999', networks: ['facebook'], message: 'Better than Acme Staffing!', scheduled_at: at })).data;
  const bad = await owner('POST', `/api/posts/${d.id}/submit`, {});
  assert.equal(bad.status, 400); assert.match(bad.data.error, /“acme staffing”, on this client’s words to avoid/);
  const d2 = (await owner('POST', `/api/clients/${c}/posts`, { page_id: '999', networks: ['facebook'], message: 'Now hiring', first_comment: 'Pay guaranteed', scheduled_at: at })).data;
  assert.match((await owner('POST', `/api/posts/${d2.id}/submit`, {})).data.error, /“guaranteed”/, 'the first comment is checked too');
  assert.deepEqual((await owner('POST', `/api/clients/${c}/post-words`, { words: '' })).data.words, []);
  assert.equal((await owner('POST', `/api/posts/${d.id}/submit`, {})).status, 200, 'an empty list checks nothing');
  assert.equal(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'social_post_words';`), 2, 'both saves audited');
});

test('content mix targets: parsed from text, checked, saved per client and returned with the posts', async () => {
  const { parseMix } = await import('../src/social.ts');
  assert.deepEqual(parseMix('Hiring 40, Team: 30%, Tips=20'), [{ label: 'Hiring', pct: 40 }, { label: 'Team', pct: 30 }, { label: 'Tips', pct: 20 }]);
  assert.deepEqual(parseMix(''), []);
  assert.throws(() => parseMix('Hiring 60, Team 50'), /add up to 110%/);
  assert.throws(() => parseMix('Hiring 40, hiring 10'), /listed twice/);
  assert.throws(() => parseMix('Hiring'), /whole percent/);
  const c = (await owner('POST', '/api/clients', { name: 'Mix Staffing' })).data.id;
  assert.equal((await other('POST', `/api/clients/${c}/content-mix`, { targets: 'Hiring 40' })).status, 403);
  assert.equal((await owner('POST', `/api/clients/${c}/content-mix`, { targets: 'Hiring 0' })).status, 400);
  const r = await owner('POST', `/api/clients/${c}/content-mix`, { targets: [{ label: 'Hiring', pct: 50 }, { label: 'Open house', pct: 25 }] });
  assert.deepEqual([r.status, r.data.targets.length], [200, 2]);
  assert.deepEqual((await owner('GET', `/api/clients/${c}/posts`)).data.mix, [{ label: 'Hiring', pct: 50 }, { label: 'Open house', pct: 25 }]);
  assert.deepEqual((await owner('POST', `/api/clients/${c}/content-mix`, { targets: '' })).data.targets, []);
  assert.deepEqual((await owner('GET', `/api/clients/${c}/posts`)).data.mix, []);
  assert.equal(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'social_label_targets';`), 2, 'both saves audited');
});

test('link tracking: post links get UTM tags per network when the client turns it on; tagged links are left alone', async () => {
  assert.equal(tagLink('https://a.example/jobs?x=1#top', 'facebook', 'spring'), 'https://a.example/jobs?x=1&utm_source=facebook&utm_medium=social&utm_campaign=spring#top');
  assert.equal(tagLink('https://a.example/?utm_source=mail', 'x', 'social'), 'https://a.example/?utm_source=mail');
  assert.equal(tagLink('https://a.example/', 'google', 'social'), 'https://a.example/?utm_source=google&utm_medium=organic&utm_campaign=social');
  assert.equal(tagLink('not a link', 'x', 'social'), 'not a link');
  assert.deepEqual((await buyer('GET', `/api/clients/${echelon}/posts`)).data.linkTracking, { enabled: false, campaign: 'social' });
  assert.match((await buyer('POST', `/api/clients/${echelon}/link-tracking`, { enabled: true, campaign: 'spring<b>' })).data.error, /letters, numbers/);
  assert.deepEqual((await buyer('POST', `/api/clients/${echelon}/link-tracking`, { enabled: true, campaign: 'spring hiring' })).data, { enabled: true, campaign: 'spring_hiring' });
  const d = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook', 'instagram'], message: 'Apply: https://echelonstaffingsolutions.com/jobs',
    link_url: 'https://echelonstaffingsolutions.com/jobs', image_url: 'https://app.ordixit.com/media/a.jpg' })).data;
  const before1 = posts.length;
  const r = await buyer('POST', `/api/posts/${d.id}/submit`, {});
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  assert.equal(r.data.post.link_url, 'https://echelonstaffingsolutions.com/jobs', 'the stored link stays as written');
  const sent = posts.slice(before1);
  assert.equal(sent.find(x => x.path === '222/photos')!.body.get('caption'), 'Apply: https://echelonstaffingsolutions.com/jobs?utm_source=facebook&utm_medium=social&utm_campaign=spring_hiring');
  assert.match(sent.find(x => x.path === 'ig-777/media')!.body.get('caption')!, /jobs\?utm_source=instagram&utm_medium=social&utm_campaign=spring_hiring/);
  assert.equal(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'social_link_tracking';`), 1);
  await buyer('POST', `/api/clients/${echelon}/link-tracking`, { enabled: false, campaign: 'social' });
});

test('labels: up to 5 per post, kept on drafts and duplicates, and changeable after publishing', async () => {
  assert.deepEqual(cleanLabels('Hiring, spring push,hiring ,  '), ['Hiring', 'spring push']);
  assert.throws(() => cleanLabels(['a', 'b', 'c', 'd', 'e', 'f']), /Up to 5/);
  assert.throws(() => cleanLabels(['<b>']), /30 letters/);
  const d = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Labelled', labels: ['Hiring', 'hiring', 'Phoenix'] })).data;
  assert.deepEqual(d.labels, ['Hiring', 'Phoenix']);
  const r = await buyer('POST', `/api/posts/${d.id}/submit`, {});
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  const l = await buyer('POST', `/api/posts/${d.id}/labels`, { labels: 'Open house' });
  assert.equal(l.status, 200, JSON.stringify(l.data));
  assert.deepEqual(l.data.post.labels, ['Open house']);
  assert.equal(l.data.post.status, 'published');
  assert.equal((await other('POST', `/api/posts/${d.id}/labels`, { labels: 'x' })).status, 404, 'not another agency’s post');
  assert.deepEqual((await buyer('POST', `/api/posts/${d.id}/duplicate`, {})).data.post.labels, ['Open house']);
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'social_posts' AND entity_id = '${d.id}' AND actor = 'max@ordix.example' AND after->>'labels' LIKE '%Open house%';`) >= 1);
});

test('video posts: a library video goes to Facebook as a Page video and to Instagram as a Reel; Business Profile refuses it', async () => {
  const vid = query<string>(cfg, `INSERT INTO video_files (agency_id, client_id, file_name, content_type, bytes, duration, width, height, source, created_by)
    SELECT agency_id, id, '${'a'.repeat(32)}.mp4', 'video/mp4', 1000, 12, 1080, 1920, 'upload', 'max@ordix.example' FROM clients WHERE id = '${echelon}' RETURNING to_json(id);`);
  assert.match((await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Both', video_id: vid, image_url: 'https://app.ordixit.com/media/a.jpg' })).data.error, /not both/);
  assert.match((await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Bad', video_id: '00000000-0000-0000-0000-000000000000' })).data.error, /video library/);
  const d = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook', 'instagram', 'google'], message: 'Tour our warehouse', video_id: vid })).data;
  assert.equal(d.video_id, vid);
  assert.match((await buyer('POST', `/api/posts/${d.id}/submit`, {})).data.error, /Business Profile doesn’t take video/);
  await buyer('POST', `/api/clients/${echelon}/posts`, { ...d, networks: ['facebook', 'instagram'] });
  const before1 = posts.length;
  const r = await buyer('POST', `/api/posts/${d.id}/submit`, {});
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  assert.deepEqual(r.data.post.results.facebook, { id: 'vid-1', url: 'https://www.facebook.com/222/videos/vid-1' });
  assert.equal(r.data.post.results.instagram.id, 'ig-media-1');
  const sent = posts.slice(before1);
  const fb = sent.find(x => x.path === '222/videos')!.body, ig = sent.find(x => x.path === 'ig-777/media')!.body;
  assert.deepEqual([fb.get('file_url'), fb.get('description')], [`https://app.ordixit.com/video/${'a'.repeat(32)}.mp4`, 'Tour our warehouse']);
  assert.deepEqual([ig.get('media_type'), ig.get('video_url'), ig.get('share_to_feed')], ['REELS', `https://app.ordixit.com/video/${'a'.repeat(32)}.mp4`, 'true']);
  assert.equal(reelChecks, 2, 'waited for Instagram to finish processing');
  assert.equal((await buyer('POST', `/api/posts/${d.id}/duplicate`, {})).data.post.video_id, vid);
});

test('Stories: one image or a short video goes to the Page’s Story and the Instagram Story, without text, first comment or other networks', async () => {
  const img = 'https://app.ordixit.com/media/story.jpg';
  assert.match((await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook', 'x'], story: true, image_url: img })).data.error, /Facebook and Instagram only/);
  const bare = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook', 'instagram'], story: true, message: 'No picture' })).data;
  assert.equal(bare.story, true);
  assert.match((await buyer('POST', `/api/posts/${bare.id}/submit`, {})).data.error, /needs an image or a video/);
  const two = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['instagram'], story: true, image_url: img, more_images: ['https://app.ordixit.com/media/b.jpg'] })).data;
  assert.match((await buyer('POST', `/api/posts/${two.id}/submit`, {})).data.error, /one image or one video/);
  const fc = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['instagram'], story: true, image_url: img, first_comment: 'Apply now' })).data;
  assert.match((await buyer('POST', `/api/posts/${fc.id}/submit`, {})).data.error, /first comment/);

  const d = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook', 'instagram'], story: true, image_url: img, message: 'Open house Friday' })).data;
  const at = posts.length;
  const r = await buyer('POST', `/api/posts/${d.id}/submit`, {});
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  assert.deepEqual(r.data.post.results.facebook, { id: 'story-1', url: 'https://www.facebook.com/stories/222' });
  assert.equal(r.data.post.results.instagram.id, 'ig-media-1');
  const out = posts.slice(at);
  const photo = out.find(x => x.path === '222/photos')!.body, ig = out.find(x => x.path === 'ig-777/media')!.body;
  assert.deepEqual([photo.get('url'), photo.get('published'), photo.get('caption')], [img, 'false', null], 'uploaded unpublished, no caption');
  assert.equal(out.find(x => x.path === '222/photo_stories')!.body.get('photo_id'), 'photo-1');
  assert.deepEqual([ig.get('media_type'), ig.get('image_url'), ig.get('caption')], ['STORIES', img, null]);
  assert.ok(!out.some(x => x.path === '222/feed'), 'no feed post');
  assert.equal((await buyer('POST', `/api/posts/${d.id}/duplicate`, {})).data.post.story, true, 'a duplicate is a Story too');

  const mk = (sec: number, ch: string) => query<string>(cfg, `INSERT INTO video_files (agency_id, client_id, file_name, content_type, bytes, duration, width, height, source, created_by)
    SELECT agency_id, id, '${ch.repeat(32)}.mp4', 'video/mp4', 1000, ${sec}, 1080, 1920, 'upload', 'max@ordix.example' FROM clients WHERE id = '${echelon}' RETURNING to_json(id);`);
  const long = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['instagram'], story: true, video_id: mk(75, 'c') })).data;
  assert.match((await buyer('POST', `/api/posts/${long.id}/submit`, {})).data.error, /up to 60 seconds/);
  const v = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook', 'instagram'], story: true, video_id: mk(15, 'd') })).data;
  const at2 = posts.length;
  const rv = await buyer('POST', `/api/posts/${v.id}/submit`, {});
  assert.equal(rv.data.post?.status, 'published', JSON.stringify(rv.data));
  assert.equal(rv.data.post.results.facebook.id, 'vstory-1');
  const vurl = `https://app.ordixit.com/video/${'d'.repeat(32)}.mp4`;
  assert.equal(storyUploads.at(-1)!.file_url, vurl, 'Facebook fetches the video from the library address');
  assert.equal(storyUploads.at(-1)!.authorization, 'OAuth page-token-222');
  const vs = posts.slice(at2).filter(x => x.path === '222/video_stories').map(x => [x.body.get('upload_phase'), x.body.get('video_id')]);
  assert.deepEqual(vs, [['start', null], ['finish', 'vs-1']]);
  const igv = posts.slice(at2).find(x => x.path === 'ig-777/media')!.body;
  assert.deepEqual([igv.get('media_type'), igv.get('video_url')], ['STORIES', vurl]);
});

test('several images: a multi-photo Facebook post and an Instagram carousel; up to 10; one image for Business Profile; fixed once out', async () => {
  const imgs = Array.from({ length: 11 }, (_, i) => `https://app.ordixit.com/media/${i}.jpg`);
  assert.match((await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Too many', image_url: imgs[0], more_images: imgs.slice(1) })).data.error, /up to 10 images/);
  assert.match((await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Bad', image_url: imgs[0], more_images: ['http://x.example/a.jpg'] })).data.error, /https/);
  const only = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Moved up', more_images: [imgs[1], imgs[1]] })).data;
  assert.deepEqual([only.image_url, only.more_images], [imgs[1], []], 'with no first image the next one takes its place; repeats are dropped');
  const d = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook', 'instagram', 'google'], message: 'A day at the warehouse',
    link_url: 'https://echelonstaffingsolutions.com/jobs', image_url: imgs[0], more_images: imgs.slice(1, 3) })).data;
  assert.deepEqual(d.more_images, imgs.slice(1, 3));
  assert.match((await buyer('POST', `/api/posts/${d.id}/submit`, {})).data.error, /Business Profile posts take one image/);
  await buyer('POST', `/api/clients/${echelon}/posts`, { ...d, networks: ['facebook', 'instagram'] });
  const before1 = posts.length;
  const r = await buyer('POST', `/api/posts/${d.id}/submit`, {});
  assert.equal(r.data.post.status, 'published', JSON.stringify(r.data.post.results));
  assert.deepEqual(r.data.post.results.facebook, { id: '222_9002', url: 'https://www.facebook.com/222_9002' });
  const sent = posts.slice(before1);
  const photos = sent.filter(x => x.path === '222/photos').map(x => x.body);
  assert.deepEqual(photos.map(b => [b.get('url'), b.get('published')]), imgs.slice(0, 3).map(u => [u, 'false']), 'each photo uploaded unpublished, in order');
  const feed = sent.find(x => x.path === '222/feed')!.body;
  assert.match(feed.get('message')!, /A day at the warehouse\n\nhttps:\/\/echelonstaffingsolutions\.com\/jobs/);
  assert.deepEqual([0, 1, 2].map(i => JSON.parse(feed.get(`attached_media[${i}]`)!)), [{ media_fbid: 'photo-1' }, { media_fbid: 'photo-1' }, { media_fbid: 'photo-1' }]);
  const ig = sent.filter(x => x.path === 'ig-777/media').map(x => x.body);
  assert.deepEqual(ig.slice(0, 3).map(b => [b.get('image_url'), b.get('is_carousel_item')]), imgs.slice(0, 3).map(u => [u, 'true']));
  assert.deepEqual([ig[3].get('media_type'), ig[3].get('children'), ig[3].get('caption')], ['CAROUSEL', 'container-1,container-1,container-1', 'A day at the warehouse\n\nhttps://echelonstaffingsolutions.com/jobs']);
  assert.throws(() => psql(cfg, `UPDATE social_posts SET more_images = '{}' WHERE id = '${d.id}';`), /published post can.t be edited/);
  assert.deepEqual((await buyer('POST', `/api/posts/${d.id}/duplicate`, {})).data.post.more_images, imgs.slice(1, 3), 'a duplicate keeps the images');
});

test('image descriptions (alt text) go with each image to Facebook and Instagram; too long is refused; kept on duplicates', async () => {
  const imgs = ['https://app.ordixit.com/media/alt0.jpg', 'https://app.ordixit.com/media/alt1.jpg'];
  assert.match((await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Long', image_url: imgs[0], image_alts: ['x'.repeat(501)] })).data.error, /up to 500 characters/);
  const one = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook', 'instagram'], message: 'One photo', image_url: imgs[0], image_alts: ['  A forklift   driver ', 'extra'] })).data;
  assert.deepEqual(one.image_alts, ['A forklift driver'], 'one per image, spaces tidied');
  let before1 = posts.length;
  assert.equal((await buyer('POST', `/api/posts/${one.id}/submit`, {})).data.post.status, 'published');
  let sent = posts.slice(before1);
  assert.equal(sent.find(x => x.path === '222/photos')!.body.get('alt_text_custom'), 'A forklift driver');
  assert.equal(sent.find(x => x.path === 'ig-777/media')!.body.get('alt_text'), 'A forklift driver');
  const two = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook', 'instagram'], message: 'Two photos', image_url: imgs[0], more_images: [imgs[1]], image_alts: ['', 'The loading dock'] })).data;
  assert.deepEqual(two.image_alts, ['', 'The loading dock']);
  before1 = posts.length;
  assert.equal((await buyer('POST', `/api/posts/${two.id}/submit`, {})).data.post.status, 'published');
  sent = posts.slice(before1);
  assert.deepEqual(sent.filter(x => x.path === '222/photos').map(x => x.body.get('alt_text_custom')), [null, 'The loading dock'], 'no description, nothing sent');
  assert.deepEqual(sent.filter(x => x.path === 'ig-777/media').slice(0, 2).map(x => x.body.get('alt_text')), [null, 'The loading dock']);
  assert.deepEqual((await buyer('POST', `/api/posts/${two.id}/duplicate`, {})).data.post.image_alts, ['', 'The loading dock']);
  assert.throws(() => psql(cfg, `UPDATE social_posts SET image_alts = '{}' WHERE id = '${two.id}';`), /published post can.t be edited/);
});

test('a network that fails doesn’t stop the other; the post shows as partly published', async () => {
  const d = (await owner('POST', `/api/clients/${echelon}/posts`, { page_id: '333', networks: ['facebook', 'instagram'], message: 'Careers fair Saturday',
    image_url: 'https://app.ordixit.com/media/b.jpg' })).data;
  const r = await owner('POST', `/api/posts/${d.id}/submit`, {});
  assert.equal(r.data.post.status, 'partly_published');
  assert.ok(r.data.post.results.facebook.id);
  assert.match(r.data.post.results.instagram.error, /no linked Instagram/);
});

test('scheduled posts wait, then the due run publishes them as the scheduler; they can go back to drafts', async () => {
  const d = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Open interviews Monday', scheduled_at: later() })).data;
  const s = await buyer('POST', `/api/posts/${d.id}/submit`, {});
  assert.equal(s.data.post.status, 'scheduled');
  const social = createSocial({ db: cfg, connections: createConnections({ db: cfg, secrets, google: createGoogle({ fetchFn: fakeMeta }), meta,
    metaApp: { clientId: 'ordix-meta-app', clientSecret: 'ordix-meta-secret' }, publicUrl: 'https://app.ordixit.com' }), meta, mediaDir, publicUrl: 'https://app.ordixit.com' });
  assert.equal(await social.runDue(), 0, 'not due yet');
  psql(cfg, `UPDATE social_posts SET scheduled_at = now() - interval '1 minute' WHERE id = '${d.id}';`);
  assert.equal(await social.runDue(), 1);
  assert.equal(await social.runDue(), 0, 'never published twice');
  const row = (await owner('GET', `/api/clients/${echelon}/posts`)).data.posts.find((p: { id: string }) => p.id === d.id);
  assert.equal(row.status, 'published');
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'social_posts' AND actor = 'system:scheduler';`) >= 1);

  const e = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Later', scheduled_at: later() })).data;
  await buyer('POST', `/api/posts/${e.id}/submit`, {});
  assert.equal((await buyer('POST', `/api/posts/${e.id}/unschedule`, {})).data.post.status, 'draft');
});

test('repeating posts: each time one goes out, the next copy is scheduled; the last copy repeats no more; a series can stop', async () => {
  const url = `/api/clients/${echelon}/posts`, base = { page_id: '222', networks: ['facebook'], message: 'We’re hiring forklift drivers', labels: ['Hiring'] };
  assert.match((await buyer('POST', url, { ...base, repeat_weeks: 13, repeat_times: 2 })).data.error, /1 to 12 weeks/);
  assert.match((await buyer('POST', url, { ...base, repeat_weeks: 2, repeat_times: 0 })).data.error, /1 to 52 more times/);
  const at = later();
  const d = (await buyer('POST', url, { ...base, scheduled_at: at, repeat_weeks: 2, repeat_times: 2 })).data;
  assert.deepEqual([d.repeat_weeks, d.repeat_left], [2, 2]);
  assert.equal((await buyer('POST', `/api/posts/${d.id}/submit`, {})).data.post.status, 'scheduled');
  const social = createSocial({ db: cfg, connections: createConnections({ db: cfg, secrets, google: createGoogle({ fetchFn: fakeMeta }), meta,
    metaApp: { clientId: 'ordix-meta-app', clientSecret: 'ordix-meta-secret' }, publicUrl: 'https://app.ordixit.com' }), meta, mediaDir, publicUrl: 'https://app.ordixit.com' });
  const series = () => query<any[]>(cfg, `SELECT json_agg(json_build_object('id', id, 'status', status, 'weeks', repeat_weeks, 'left', repeat_left, 'of', repeat_of, 'at', scheduled_at, 'labels', labels, 'by', created_by) ORDER BY created_at)
    FROM social_posts WHERE id = '${d.id}' OR repeat_of = '${d.id}';`);
  const due = async (id: string) => { psql(cfg, `UPDATE social_posts SET scheduled_at = now() - interval '1 minute' WHERE id = '${id}';`); return social.runDue(); };
  assert.equal(await due(d.id), 1);
  let s1 = series();
  assert.equal(s1.length, 2);
  assert.deepEqual([s1[0].status, s1[0].weeks, s1[0].left], ['published', null, 0], 'the published post keeps no repeats');
  assert.deepEqual([s1[1].status, s1[1].weeks, s1[1].left, s1[1].of, s1[1].labels, s1[1].by], ['scheduled', 2, 1, d.id, ['Hiring'], 'system:repeat']);
  const gap = Date.parse(s1[1].at) - Date.now();
  assert.ok(gap > 13.9 * 86400000 && gap < 14.1 * 86400000, 'two weeks after the time it was planned for');
  assert.equal(await due(s1[1].id), 1);
  s1 = series();
  assert.equal(s1.length, 3);
  assert.deepEqual([s1[2].status, s1[2].weeks, s1[2].left, s1[2].of], ['scheduled', null, 0, d.id], 'the last copy repeats no more');
  assert.equal(await due(s1[2].id), 1);
  assert.equal(series().length, 3, 'the series ends');

  const e = (await buyer('POST', url, { ...base, scheduled_at: later(), repeat_weeks: 1, repeat_times: 5 })).data;
  await buyer('POST', `/api/posts/${e.id}/submit`, {});
  assert.equal((await other('POST', `/api/posts/${e.id}/stop-repeat`, {})).status, 404, 'other agencies can’t reach it');
  assert.deepEqual(((p) => [p.status, p.repeat_weeks, p.repeat_left])((await buyer('POST', `/api/posts/${e.id}/stop-repeat`, {})).data.post), ['scheduled', null, 0]);
  assert.match((await buyer('POST', `/api/posts/${e.id}/stop-repeat`, {})).data.error, /doesn’t repeat/);
  assert.equal(await due(e.id), 1);
  assert.equal(query<number>(cfg, `SELECT count(*) FROM social_posts WHERE repeat_of = '${e.id}';`), 0, 'stopped means no copy');
  const dup = (await buyer('POST', `/api/posts/${d.id}/duplicate`, {})).data.post;
  assert.equal(dup.repeat_weeks, null, 'a duplicate doesn’t repeat unless asked');
});

test('approve first: posts from someone without approve access wait; an approver publishes or rejects', async () => {
  await owner('POST', '/api/agency/live-actions', { mode: 'approve_first' });
  const d = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Shift bonus this week' })).data;
  const before = posts.length;
  const w = await buyer('POST', `/api/posts/${d.id}/submit`, {});
  assert.equal(w.data.waiting, true);
  assert.equal(posts.length, before, 'nothing reaches Meta before approval');
  assert.equal((await buyer('POST', `/api/posts/${d.id}/approve`, {})).status, 403);
  assert.equal((await owner('POST', `/api/posts/${d.id}/approve`, {})).data.post.status, 'published');

  const x = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Off-brand' })).data;
  await buyer('POST', `/api/posts/${x.id}/submit`, {});
  assert.equal((await owner('POST', `/api/posts/${x.id}/reject`, {})).data.post.status, 'rejected');
  await owner('POST', '/api/agency/live-actions', { mode: 'immediate' });
  assert.throws(() => psql(cfg, `DELETE FROM social_posts WHERE id = '${x.id}';`), 'posts are never deleted');
  assert.equal((await other('POST', `/api/posts/${x.id}/submit`, {})).status, 404);
});

test('emails: approvers hear about waiting posts, the maker hears when the scheduler couldn’t publish; never twice', async () => {
  const mail: Mail[] = [];
  const mk = (enabled: boolean) => createSocial({ db: cfg, connections: createConnections({ db: cfg, secrets, google: createGoogle({ fetchFn: fakeMeta }), meta,
    metaApp: { clientId: 'ordix-meta-app', clientSecret: 'ordix-meta-secret' }, publicUrl: 'https://app.ordixit.com' }), meta, mediaDir, publicUrl: 'https://app.ordixit.com',
    mailer: { enabled, async send(m) { mail.push(m); } } });
  await mk(false).notify();                                                  // earlier posts: marked, not emailed
  const social = mk(true);
  assert.equal(await social.notify(), 0);
  const bad = (await owner('POST', `/api/clients/${echelon}/posts`, { page_id: '333', networks: ['instagram'], message: 'Manual', image_url: 'https://app.ordixit.com/media/c.jpg' })).data;
  assert.equal((await owner('POST', `/api/posts/${bad.id}/submit`, {})).data.post.status, 'failed');
  assert.equal(await social.notify(), 0, 'no email when the person saw the failure themselves');

  await owner('POST', '/api/agency/live-actions', { mode: 'approve_first' });
  for (const t of ['Weekend shifts', 'Referral bonus']) {
    const d = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: t })).data;
    assert.equal((await buyer('POST', `/api/posts/${d.id}/submit`, {})).data.waiting, true);
  }
  await owner('POST', '/api/agency/live-actions', { mode: 'immediate' });
  assert.equal(await social.notify(), 1);
  assert.deepEqual(mail.map(m => [m.to, m.subject]), [['owner@ordix.example', 'Echelon Staffing Solutions: 2 posts waiting for your approval']]);
  assert.match(mail[0].text, /Weekend shifts[\s\S]*Referral bonus[\s\S]*tab=social/);
  assert.equal(await social.notify(), 0, 'never twice');

  const f = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '333', networks: ['instagram'], message: 'Night shift <b>', image_url: 'https://app.ordixit.com/media/c.jpg', scheduled_at: later() })).data;
  assert.equal((await buyer('POST', `/api/posts/${f.id}/submit`, {})).data.post.status, 'scheduled');
  psql(cfg, `UPDATE social_posts SET scheduled_at = now() - interval '1 minute' WHERE id = '${f.id}';`);
  assert.equal(await social.runDue(), 1);
  assert.equal(await social.notify(), 1);
  const last = mail.at(-1)!;
  assert.deepEqual([last.to, last.subject], ['max@ordix.example', 'Echelon Staffing Solutions: 1 scheduled post didn’t fully publish']);
  assert.match(last.text, /instagram: .*Instagram/);
  assert.match(last.html, /Night shift &lt;b&gt;/);
  assert.equal(await social.notify(), 0);
});

test('likes, comments and shares of published posts are read back, then not again until due', async () => {
  const social = createSocial({ db: cfg, connections: createConnections({ db: cfg, secrets, google: createGoogle({ fetchFn: fakeMeta }), meta,
    metaApp: { clientId: 'ordix-meta-app', clientSecret: 'ordix-meta-secret' }, publicUrl: 'https://app.ordixit.com' }), meta, mediaDir, publicUrl: 'https://app.ordixit.com' });
  const n = await social.refreshStats();
  assert.ok(n >= 2, `checked ${n}`);
  assert.equal(await social.refreshStats(), 0, 'not due again yet');
  const list = (await owner('GET', `/api/clients/${echelon}/posts`)).data.posts;
  const both = list.find((p: any) => p.results?.instagram?.id === 'ig-media-1' && /_/.test(p.results?.facebook?.id ?? ''));
  assert.deepEqual([both.metrics.facebook.likes, both.metrics.facebook.comments, both.metrics.facebook.shares], [12, 3, 2]);
  assert.deepEqual([both.metrics.instagram.likes, both.metrics.instagram.comments, both.metrics.instagram.shares], [40, 5, null]);
  assert.equal((await other('GET', `/api/clients/${echelon}/posts`)).status, 403);
  assert.equal(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'social_metrics';`), 0, 'numbers aren’t audited');
});

test('comments inbox: comments on published posts (not the Page’s own), replies as the Page, approval rules, marking handled', async () => {
  const d = (await owner('GET', `/api/clients/${echelon}/social-comments`)).data;
  const fb = d.items.find((c: any) => c.network === 'facebook'), ig = d.items.find((c: any) => c.network === 'instagram');
  assert.deepEqual([fb.author, fb.body, fb.open], ['Jo Diaz', 'Is this still open?', true]);
  assert.deepEqual([ig.author, ig.body], ['sam.k', 'Love this']);
  assert.ok(!d.items.some((c: any) => c.body === 'Yes it is!'), 'the Page’s own comments are left out');
  assert.equal(d.open, d.items.length);
  assert.equal((await other('GET', `/api/clients/${echelon}/social-comments`)).status, 403);
  // approve_first: the media buyer can't reply, the owner can.
  await owner('POST', '/api/agency/live-actions', { mode: 'approve_first' });
  assert.equal((await buyer('POST', `/api/social-comments/${fb.id}/reply`, { text: 'Yes!' })).status, 403);
  assert.equal((await owner('POST', `/api/social-comments/${fb.id}/reply`, { text: '' })).status, 400);
  const before1 = posts.length;
  assert.equal((await owner('POST', `/api/social-comments/${fb.id}/reply`, { text: 'Yes, apply on our site!' })).status, 200);
  assert.equal((await owner('POST', `/api/social-comments/${ig.id}/reply`, { text: 'Thank you!' })).status, 200);
  const sent = posts.slice(before1);
  assert.deepEqual(sent.map(x => [x.path, x.body.get('message'), x.body.get('access_token')]), [['c-fb-1/comments', 'Yes, apply on our site!', 'page-token-222'], ['c-ig-1/replies', 'Thank you!', 'page-token-222']]);
  const after1 = (await owner('GET', `/api/clients/${echelon}/social-comments`)).data;
  assert.equal(after1.open, d.open - 2);
  assert.equal(after1.items.find((c: any) => c.id === fb.id).replies[0].by, 'owner@ordix.example');
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'social_replies';`) >= 2);
  assert.throws(() => psql(cfg, `DELETE FROM social_replies;`), /append-only/);
  await owner('POST', '/api/agency/live-actions', { mode: 'immediate' });
  const rest = after1.items.find((c: any) => c.open);
  if (rest) {
    assert.equal((await buyer('POST', `/api/social-comments/${rest.id}/done`, {})).status, 200, 'social edit can mark handled');
    assert.equal((await owner('GET', `/api/clients/${echelon}/social-comments`)).data.items.find((c: any) => c.id === rest.id).open, false);
  }
});

test('client approval links: approvers share a private link; the client approves or asks for changes without signing in', async () => {
  assert.equal((await buyer('POST', `/api/clients/${echelon}/review-links`, { label: 'Dana' })).status, 403, 'needs Social approve');
  assert.equal((await other('GET', `/api/clients/${echelon}/review-links`)).status, 403);
  const made = (await owner('POST', `/api/clients/${echelon}/review-links`, { label: 'Dana at Echelon' })).data;
  const token = String(made.url).match(/^https:\/\/app\.ordixit\.com\/review\/([A-Za-z0-9_-]{43})$/)![1];
  assert.ok(!JSON.stringify(query<unknown>(cfg, `SELECT to_json(l) FROM social_review_links l WHERE id = '${made.id}';`)).includes(token), 'only the hash is stored');
  const listed = (await owner('GET', `/api/clients/${echelon}/review-links`)).data;
  assert.deepEqual([listed.links[0].label, listed.links[0].active, listed.canMake], ['Dana at Echelon', true, true]);

  await owner('POST', '/api/agency/live-actions', { mode: 'approve_first' });
  const a = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Open house Friday', scheduled_at: later() })).data;
  const b = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Old logo post' })).data;
  for (const p of [a, b]) assert.equal((await buyer('POST', `/api/posts/${p.id}/submit`, {})).data.waiting, true);

  const anon = client();
  const page = await anon('GET', `/review/${token}`);
  assert.equal(page.status, 200); assert.match(page.data, /review\.js/);
  assert.equal((await fetch(`${base}/api/review/${token}`)).status, 403, 'needs the request header');
  const v = (await anon('GET', `/api/review/${token}`)).data;
  assert.deepEqual([v.agency, v.client], ['Ordix', 'Echelon Staffing Solutions']);
  assert.deepEqual(v.posts.filter((p: any) => p.id === a.id || p.id === b.id).map((p: any) => [p.message, p.networks]), [['Open house Friday', ['Facebook']], ['Old logo post', ['Facebook']]]);

  assert.match((await anon('POST', `/api/review/${token}/posts/${a.id}`, { decision: 'approved', name: ' ' })).data.error, /Enter your name/);
  assert.match((await anon('POST', `/api/review/${token}/posts/${b.id}`, { decision: 'changes', name: 'Dana' })).data.error, /what should change/);
  assert.deepEqual((await anon('POST', `/api/review/${token}/posts/${a.id}`, { decision: 'approved', name: 'Dana' })).data, { status: 'scheduled' });
  assert.deepEqual((await anon('POST', `/api/review/${token}/posts/${b.id}`, { decision: 'changes', name: 'Dana', comment: 'Use the new logo' })).data, { status: 'draft' });
  assert.equal((await anon('POST', `/api/review/${token}/posts/${a.id}`, { decision: 'approved', name: 'Dana' })).status, 409, 'decided once');

  const ov = (await owner('GET', `/api/clients/${echelon}/posts`)).data.posts;
  assert.equal(ov.find((p: any) => p.id === b.id).review_note, 'Dana: Use the new logo');
  assert.equal(query<string>(cfg, `SELECT to_json(actor) FROM audit_log WHERE entity = 'social_posts' AND entity_id = '${a.id}' ORDER BY id DESC LIMIT 1;`), 'review link: Dana');
  assert.deepEqual(query<string[][]>(cfg, `SELECT json_agg(json_build_array(decision, reviewer, comment) ORDER BY decided_at) FROM social_review_decisions;`),
    [['approved', 'Dana', ''], ['changes', 'Dana', 'Use the new logo']]);
  const st = (await owner('GET', `/api/clients/${echelon}/review-links`)).data.stats;
  assert.deepEqual([st.answers, st.approved, st.changes, st.posts, st.firstTime, st.byReviewer], [2, 1, 1, 2, 1, [{ reviewer: 'Dana', approved: 1, changes: 1 }]]);
  const recent = (await anon('GET', `/api/review/${token}`)).data;
  assert.deepEqual([recent.posts.some((p: any) => p.id === a.id || p.id === b.id), recent.recent.length], [false, 2]);

  await buyer('POST', `/api/posts/${b.id}/submit`, {});
  assert.equal(query<string | null>(cfg, `SELECT to_json(review_note) FROM social_posts WHERE id = '${b.id}';`), null, 'cleared when sent for approval again');

  assert.equal((await other('POST', `/api/review-links/${made.id}/remove`, {})).status, 404);
  assert.equal((await owner('POST', `/api/review-links/${made.id}/remove`, {})).status, 200);
  assert.match((await anon('GET', `/api/review/${token}`)).data.error, /expired or was removed/);
  assert.equal((await anon('POST', `/api/review/${token}/posts/${b.id}`, { decision: 'approved', name: 'Dana' })).status, 404);
  assert.equal((await anon('GET', `/api/review/${'x'.repeat(43)}`)).status, 404);
  assert.throws(() => psql(cfg, `DELETE FROM social_review_decisions;`), 'answers are kept');
  await owner('POST', '/api/agency/live-actions', { mode: 'immediate' });
});

test('client approval links by email: sent to the client from the agency, replies to the maker; answers are emailed to the team', async () => {
  assert.equal((await owner('POST', `/api/clients/${echelon}/review-links`, { label: 'Dana', emails: 'dana@echelon.example' })).status, 503, 'no email set up');
  mailOn = true;
  try {
    assert.match((await owner('POST', `/api/clients/${echelon}/review-links`, { emails: 'dana@echelon, x@y.z' })).data.error, /isn’t an email address/);
    assert.match((await owner('POST', `/api/clients/${echelon}/review-links`, { emails: 'a@b.co,c@b.co,d@b.co,e@b.co,f@b.co,g@b.co' })).data.error, /up to 5/);
    await owner('POST', '/api/agency/live-actions', { mode: 'approve_first' });
    const p = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Spring hiring event', scheduled_at: later() })).data;
    await buyer('POST', `/api/posts/${p.id}/submit`, {});
    sent.length = 0;
    const made = (await owner('POST', `/api/clients/${echelon}/review-links`, { label: 'Dana', emails: 'Dana@Echelon.example; bounce@echelon.example', note: 'Next week’s posts' })).data;
    assert.deepEqual([made.emailed, made.failed], [['dana@echelon.example'], ['bounce@echelon.example']]);
    const m = sent[0];
    assert.deepEqual([sent.length, m.to, m.fromName, m.replyTo, m.subject], [1, 'dana@echelon.example', 'Ordix', 'owner@ordix.example', 'Echelon Staffing Solutions: posts to approve']);
    assert.ok(m.text.includes(made.url) && m.text.includes('Next week’s posts') && m.html.includes('Next week’s posts'));
    const links = (await owner('GET', `/api/clients/${echelon}/review-links`)).data.links;
    assert.deepEqual(links.find((l: any) => l.id === made.id).sentTo, ['dana@echelon.example', 'bounce@echelon.example']);

    sent.length = 0;
    const token = made.url.split('/').pop();
    const anon = client();
    assert.equal((await anon('POST', `/api/review/${token}/posts/${p.id}`, { decision: 'changes', name: 'Dana', comment: 'New <b>photo</b>' })).data.status, 'draft');
    assert.deepEqual(sent.map(x => x.to).sort(), ['max@ordix.example', 'owner@ordix.example'], 'the link’s maker and the post’s author');
    assert.equal(sent[0].subject, 'Echelon Staffing Solutions: Dana asked for changes');
    assert.match(sent[0].text, /Spring hiring event[\s\S]*New <b>photo<\/b>[\s\S]*tab=social/);
    assert.ok(sent[0].html.includes('New &lt;b&gt;photo&lt;/b&gt;'), 'escaped in HTML');
    await owner('POST', `/api/review-links/${made.id}/remove`, {});
  } finally { mailOn = false; await owner('POST', '/api/agency/live-actions', { mode: 'immediate' }); }
});

test('link-in-bio page: social editors set it up; the public page shows links and image posts and counts clicks', async () => {
  assert.equal((await other('GET', `/api/clients/${echelon}/bio`)).status, 403);
  const empty = (await owner('GET', `/api/clients/${echelon}/bio`)).data;
  assert.deepEqual([empty.page, empty.suggestedSlug, empty.edit], [null, 'echelon-staffing-solutions', true]);
  const save = (b: Record<string, unknown>) => buyer('POST', `/api/clients/${echelon}/bio`, { slug: 'echelon', title: 'Echelon Staffing', intro: 'Jobs in <Dallas>', showPosts: true, ...b });
  assert.match((await save({ slug: 'Ec' })).data.error, /3 to 60/);
  assert.match((await save({ links: [{ label: 'Bad', url: 'javascript:alert(1)' }] })).data.error, /https:\/\//);
  assert.match((await save({ links: [{ label: '', url: 'https://x.example' }] })).data.error, /button label/);
  const r = await save({ links: [{ label: 'Open jobs', url: 'https://echelonstaffingsolutions.com/jobs' }, { label: '', url: '' }, { label: 'Call us', url: 'tel:+1 214 555 0100' }] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.url, 'https://app.ordixit.com/bio/echelon');
  assert.equal(r.data.page.links.length, 2, 'empty rows dropped');
  assert.equal((await fetch(`${base}/bio/echelon`)).status, 404, 'not shown until published');

  const img = (await buyer('POST', `/api/clients/${echelon}/media`, { data: PNG })).data.url;
  const post = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Forklift drivers wanted', image_url: img, link_url: 'https://echelonstaffingsolutions.com/forklift' })).data;
  query(cfg, `UPDATE social_posts SET status = 'published', published_at = now() WHERE id = '${post.id}'; SELECT 'null'::json;`);
  await save({ published: true, links: [{ label: 'Open jobs', url: 'https://echelonstaffingsolutions.com/jobs' }, { label: 'Call us', url: 'tel:+1 214 555 0100' }] });
  const page = await fetch(`${base}/bio/echelon`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy')!, /default-src 'none'/);
  const html = await page.text();
  assert.match(html, /<h1>Echelon Staffing<\/h1>/); assert.match(html, /Jobs in &lt;Dallas&gt;/);
  assert.match(html, /href="\/bio\/echelon\/go\/l0"[^>]*>Open jobs/); assert.match(html, new RegExp(`/bio/echelon/go/${post.id}`));
  assert.match(html, /Page by Ordix/); assert.doesNotMatch(html, /<script/);

  const go = (t: string) => fetch(`${base}/bio/echelon/go/${t}`, { redirect: 'manual' });
  for (const t of ['l0', 'l0', post.id]) assert.equal((await go(t)).status, 302);
  assert.equal((await go('l0')).headers.get('location'), 'https://echelonstaffingsolutions.com/jobs');
  assert.equal((await go('l7')).status, 404, 'only saved buttons');
  assert.equal((await go('00000000-0000-0000-0000-000000000000')).status, 404, 'only the page’s own posts');
  const stats = (await owner('GET', `/api/clients/${echelon}/bio`)).data;
  assert.equal(stats.totalClicks, 4);
  assert.deepEqual(stats.clicks.map((c: any) => [c.label, c.n]), [['Open jobs', 3], ['Forklift drivers wanted', 1]]);

  const copper = (await other('POST', '/api/clients', { name: 'Copper Client' })).data.id;
  assert.equal((await other('POST', `/api/clients/${copper}/bio`, { slug: 'echelon' })).status, 409, 'addresses are unique');
  await save({ published: false });
  assert.equal((await fetch(`${base}/bio/echelon`)).status, 404, 'unpublished again');
  assert.equal((await go('l0')).status, 404);
});

test('lead ads: leads are read from each connected Page, emailed, marked, downloaded as CSV and erased', async () => {
  leadList = [
    { id: 'lead-1', created_time: '2026-12-10T15:00:00+0000', campaign_name: 'Forklift hiring', ad_name: 'Video A', platform: 'fb',
      field_data: [{ name: 'full_name', values: ['Ana Reyes'] }, { name: 'email', values: ['ana@example.com'] }, { name: 'phone_number', values: ['+12145550101'] }, { name: 'years_experience', values: ['=2+3'] }] },
    { id: 'lead-2', created_time: '2026-12-11T09:00:00+0000', platform: 'ig', field_data: [{ name: 'first_name', values: ['Ben'] }, { name: 'last_name', values: ['Cho'] }, { name: 'work_email', values: ['ben@example.com'] }] }];
  assert.equal((await other('GET', `/api/clients/${echelon}/leads`)).status, 403);
  mailOn = true; const before = sent.length;
  const r = await buyer('POST', `/api/clients/${echelon}/leads/sync`, {});
  mailOn = false;
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.added, 2);
  assert.deepEqual(r.data.leads.map((l: any) => [l.name, l.email, l.phone, l.formName, l.status]),
    [['Ben Cho', 'ben@example.com', '', 'Forklift applicants', 'new'], ['Ana Reyes', 'ana@example.com', '+12145550101', 'Forklift applicants', 'new']]);
  const pages = Object.fromEntries(r.data.pages.map((p: any) => [p.pageId, p]));
  assert.deepEqual([pages['222'].forms, pages['222'].error], [1, null]);
  assert.match(pages['333'].error, /allow lead access/);
  const mails = sent.slice(before);
  assert.ok(mails.length >= 1 && mails.every(m => m.subject === 'Echelon Staffing Solutions: 2 new leads'), JSON.stringify(mails.map(m => m.subject)));
  assert.match(mails[0].text, /Ana Reyes \(Forklift applicants\)/); assert.doesNotMatch(mails[0].text, /ana@example\.com|2145550101/, 'no contact details in email');

  const again = (await owner('POST', `/api/clients/${echelon}/leads/sync`, {})).data;
  assert.equal(again.added, 0, 'read once');
  assert.match(JSON.parse(leadFilters.at(-1)!)[0].operator, /GREATER_THAN/);
  assert.equal(JSON.parse(leadFilters.at(-1)!)[0].value, Date.parse('2026-12-11T09:00:00Z') / 1000 - 60, 'reads from the newest lead seen');

  const ana = again.leads.find((l: any) => l.name === 'Ana Reyes'), ben = again.leads.find((l: any) => l.name === 'Ben Cho');
  assert.match((await buyer('POST', `/api/leads/${ana.id}`, { status: 'hired' })).data.error, /Choose new/);
  assert.equal((await buyer('POST', `/api/leads/${ana.id}`, { status: 'contacted', note: 'Called, interview Monday' })).status, 200);
  assert.equal((await other('POST', `/api/leads/${ana.id}`, { status: 'qualified' })).status, 404);
  const csv = await owner('GET', `/api/clients/${echelon}/leads/csv`);
  assert.equal(csv.status, 200);
  assert.match(csv.data, /^"Submitted","Name","Email","Phone","Status","Note","Assigned to","Form","Campaign","Ad","Platform","Not a fit reason",.*"years_experience"\r\n/);
  assert.match(csv.data, /"Ana Reyes","ana@example.com","\+12145550101","contacted","Called, interview Monday",""/);
  assert.match(csv.data, /"'=2\+3"/, 'formulas made harmless');
  assert.equal((await other('GET', `/api/clients/${echelon}/leads/csv`)).status, 403);
  assert.equal((await buyer('POST', `/api/leads/${ben.id}/erase`, {})).status, 200);
  const after = (await owner('GET', `/api/clients/${echelon}/leads`)).data;
  const b2 = after.leads.find((l: any) => l.id === ben.id);
  assert.deepEqual([b2.name, b2.email, b2.answers, b2.erased], ['', '', [], true]);
  assert.deepEqual(after.counts, { contacted: 1 });
  assert.equal((await buyer('POST', `/api/leads/${ben.id}`, { status: 'qualified' })).status, 409);
  assert.equal((await owner('POST', `/api/clients/${echelon}/leads/sync`, {})).data.added, 0, 'an erased lead isn’t read in again');
});

test('team notes on posts: a thread per post, @mentions and the post’s author are emailed, only the writer removes a note', async () => {
  const p = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Night shift openings in Garland' })).data;
  assert.equal((await other('GET', `/api/posts/${p.id}/notes`)).status, 404);
  const first = (await owner('GET', `/api/posts/${p.id}/notes`)).data;
  assert.deepEqual(first.notes, []);
  assert.ok(first.team.some((x: any) => x.handle === 'max' && x.name === 'Max Buyer'));
  assert.match((await owner('POST', `/api/posts/${p.id}/notes`, { body: '  ' })).data.error, /Write a note/);

  mailOn = true; let before = sent.length;
  const r = await owner('POST', `/api/posts/${p.id}/notes`, { body: '@max can we swap the photo? cc @nobody' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.notes.map((n: any) => [n.authorName, n.mentions, n.mine]), [['Pat Owner', ['max@ordix.example'], true]]);
  let mails = sent.slice(before);
  assert.deepEqual(mails.map(m => [m.to, m.subject]), [['max@ordix.example', 'Echelon Staffing Solutions: Pat Owner mentioned you on a post']], 'mentioned once, not also as author');
  assert.match(mails[0].text, /can we swap the photo/); assert.equal(mails[0].replyTo, 'owner@ordix.example');

  before = sent.length;
  await owner('POST', `/api/posts/${p.id}/notes`, { body: 'Also check the hours.' });
  assert.deepEqual(sent.slice(before).map(m => m.subject), ['Echelon Staffing Solutions: Pat Owner added a note to your post']);
  before = sent.length;
  const mine = (await buyer('POST', `/api/posts/${p.id}/notes`, { body: 'Done, @Pat' })).data;
  mailOn = false;
  assert.deepEqual(sent.slice(before).map(m => m.to), ['owner@ordix.example'], 'first name works; the writer isn’t emailed');

  const maxNote = mine.notes.find((n: any) => n.mine);
  assert.equal((await owner('POST', `/api/post-notes/${maxNote.id}/remove`, {})).status, 403);
  const after = (await buyer('POST', `/api/post-notes/${maxNote.id}/remove`, {})).data;
  assert.deepEqual(after.notes.map((n: any) => [n.body === '', n.removed]), [[false, false], [false, false], [true, true]]);
  const listed = (await owner('GET', `/api/clients/${echelon}/posts`)).data.posts.find((x: any) => x.id === p.id);
  assert.equal(listed.notes, 2);
});

test('automatic reply to new leads: sent once to fresh leads with an email, from the client, never to old ones', async () => {
  const g = (await owner('GET', `/api/clients/${echelon}/lead-reply`)).data;
  assert.equal(g.reply, null); assert.match(g.defaults.body, /\{first_name\}/);
  assert.equal((await other('POST', `/api/clients/${echelon}/lead-reply`, {})).status, 403);
  const save = (b: Record<string, unknown>) => buyer('POST', `/api/clients/${echelon}/lead-reply`, { replyTo: 'jobs@echelon.example', subject: 'Thanks, {first_name}', body: 'Hi {first_name}, thanks for applying via {form}. — {client}', ...b });
  assert.match((await save({ replyTo: 'nope' })).data.error, /address replies/);
  assert.equal((await save({ enabled: true })).status, 503, 'needs email set up');
  mailOn = true;
  let before = sent.length;
  const t = await save({ enabled: true, test: true });
  assert.equal(t.status, 200, JSON.stringify(t.data)); assert.equal(t.data.tested, true);
  assert.deepEqual(sent.slice(before).map(m => [m.to, m.subject, m.fromName, m.replyTo]), [['max@ordix.example', '[Test] Thanks, Max', 'Echelon Staffing Solutions', 'jobs@echelon.example']]);

  const hour = new Date(Date.now() - 3600_000).toISOString(), old = new Date(Date.now() - 10 * 86400_000).toISOString();
  leadList = [
    { id: 'lead-3', created_time: hour, field_data: [{ name: 'full_name', values: ['Cara Diaz'] }, { name: 'email', values: ['cara@example.com'] }] },
    { id: 'lead-4', created_time: old, field_data: [{ name: 'full_name', values: ['Dev Old'] }, { name: 'email', values: ['dev@example.com'] }] },
    { id: 'lead-5', created_time: hour, field_data: [{ name: 'full_name', values: ['Eli NoEmail'] }, { name: 'phone_number', values: ['+12145550199'] }] }];
  before = sent.length;
  const r = (await owner('POST', `/api/clients/${echelon}/leads/sync`, {})).data;
  const replies = sent.slice(before).filter(m => m.replyTo === 'jobs@echelon.example');
  assert.deepEqual(replies.map(m => [m.to, m.subject, m.text]), [['cara@example.com', 'Thanks, Cara', 'Hi Cara, thanks for applying via Forklift applicants. — Echelon Staffing Solutions']]);
  assert.ok(r.leads.find((l: any) => l.name === 'Cara Diaz').repliedAt);
  assert.equal(r.leads.find((l: any) => l.name === 'Dev Old').repliedAt, null, 'not the backlog');
  before = sent.length;
  await owner('POST', `/api/clients/${echelon}/leads/sync`, {});
  mailOn = false;
  assert.equal(sent.slice(before).filter(m => m.replyTo === 'jobs@echelon.example').length, 0, 'once per lead');
  assert.equal((await owner('GET', `/api/clients/${echelon}/lead-reply`)).data.sent30, 1);
});

test('lead quality: contacted and qualified steps go to the client’s Meta dataset once each, by Meta lead id', async () => {
  assert.equal((await other('POST', `/api/clients/${echelon}/lead-quality`, { datasetId: '555000111' })).status, 403);
  assert.match((await buyer('POST', `/api/clients/${echelon}/lead-quality`, { datasetId: 'px-1' })).data.error, /digits only/);
  const saved = (await buyer('POST', `/api/clients/${echelon}/lead-quality`, { datasetId: ' 555000111 ', enabled: true })).data;
  assert.deepEqual([saved.quality.enabled, saved.quality.datasetId], [true, '555000111']);

  leadList = [{ id: '1234567890123456789', created_time: new Date(Date.now() - 5 * 86400_000).toISOString(), field_data: [{ name: 'full_name', values: ['Fay Gomez'] }] }];
  const list = (await owner('POST', `/api/clients/${echelon}/leads/sync`, {})).data.leads;
  const fay = list.find((l: any) => l.name === 'Fay Gomez'), textId = list.find((l: any) => l.name === 'Cara Diaz');
  const sentTo = () => posts.filter(x => x.path === '555000111/events');
  assert.deepEqual({ ...(await buyer('POST', `/api/leads/${fay.id}`, { status: 'contacted' })).data, followUpSet: undefined }, { ok: true, quality: 'sent', followUpSet: undefined });
  const ev = sentTo().at(-1)!.body.get('data')!;
  assert.match(ev, /"event_name":"contacted"/); assert.match(ev, /"lead_id":1234567890123456789\}/, 'the id is not rounded');
  assert.match(ev, /"action_source":"system_generated"/); assert.match(ev, /"event_source":"crm","lead_event_source":"Ordix"/);
  assert.doesNotMatch(ev, /Fay|Gomez/, 'no personal data');
  const n = sentTo().length;
  assert.equal((await buyer('POST', `/api/leads/${fay.id}`, { status: 'contacted', note: 'again' })).data.quality, null, 'once per step');
  assert.equal((await buyer('POST', `/api/leads/${fay.id}`, { status: 'not_fit' })).data.quality, null, 'not a step that is sent');
  assert.equal((await buyer('POST', `/api/leads/${fay.id}`, { status: 'qualified' })).data.quality, 'sent');
  assert.equal(sentTo().length, n + 1);
  assert.equal((await buyer('POST', `/api/leads/${textId.id}`, { status: 'qualified' })).data.quality, 'failed');
  const after = (await owner('GET', `/api/clients/${echelon}/leads`)).data.leads;
  assert.deepEqual(after.find((l: any) => l.id === fay.id).qualitySent, ['contacted', 'qualified']);
  assert.match(after.find((l: any) => l.id === textId.id).qualityError, /didn’t come from a Meta lead form/);
  await owner('POST', `/api/clients/${echelon}/lead-quality`, { datasetId: '555000111', enabled: false });
});

test('lead quality by campaign: leads from the last 28 days grouped by campaign, even without a Meta ad account', async () => {
  assert.equal((await other('GET', `/api/clients/${echelon}/leads/campaigns`)).status, 403);
  query(cfg, `UPDATE ad_leads SET submitted_at = now() - interval '3 days' WHERE client_id = '${echelon}' AND campaign = 'Forklift hiring'; SELECT 'null'::json;`);
  const r = await owner('GET', `/api/clients/${echelon}/leads/campaigns`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.connected, false);
  const row = r.data.rows.find((x: any) => x.campaign === 'Forklift hiring');
  assert.ok(row && row.leads >= 1 && row.spend === null && row.costPerLead === null, JSON.stringify(r.data.rows));
});

test('speed to lead: first contact time is kept once; median over 30 days and new leads waiting over a day', async () => {
  const c2 = (await owner('POST', '/api/clients', { name: 'Speedy Staffing' })).data.id;
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, name, submitted_at) SELECT agency_id, id, 'sp-' || g, 'Lead ' || g, now() - (g || ' hours')::interval FROM clients, unnest(ARRAY[2, 4, 50]) g WHERE id = '${c2}';
    SELECT 'null'::json;`);
  const leads = (await owner('GET', `/api/clients/${c2}/leads`)).data.leads;
  const byName = (n: string) => leads.find((l: any) => l.name === n);
  assert.equal((await owner('POST', `/api/leads/${byName('Lead 2').id}`, { status: 'contacted' })).status, 200);
  assert.equal((await owner('POST', `/api/leads/${byName('Lead 4').id}`, { status: 'qualified' })).status, 200);
  const first = (await owner('GET', `/api/clients/${c2}/leads`)).data;
  const at = first.leads.find((l: any) => l.name === 'Lead 2').contactedAt;
  assert.ok(at);
  assert.equal(first.speed.reached, 2);
  assert.ok(Math.abs(first.speed.medianMinutes - 180) <= 2, `median of 2 h and 4 h: ${first.speed.medianMinutes}`);
  assert.equal(first.speed.waiting, 1, 'Lead 50 has waited over a day');
  await owner('POST', `/api/leads/${byName('Lead 2').id}`, { status: 'new' });
  await owner('POST', `/api/leads/${byName('Lead 2').id}`, { status: 'contacted' });
  assert.equal((await owner('GET', `/api/clients/${c2}/leads`)).data.leads.find((l: any) => l.name === 'Lead 2').contactedAt, at, 'the first contact time stays');
  const { duration } = await import('../src/reports.ts');
  assert.deepEqual([duration(12), duration(95), duration(120), duration(3000)], ['12 min', '1 h 35 min', '2 h', '2 days 2 h']);
});

test('repeat leads: same email (any case) or same phone digits as an earlier lead of the client are marked', async () => {
  const c3 = (await owner('POST', '/api/clients', { name: 'Repeat Staffing' })).data.id;
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, name, email, phone, submitted_at) SELECT agency_id, id, x.e, x.n, x.m, x.p, now() - (x.h || ' hours')::interval
    FROM clients, (VALUES ('r1', 'Ana Ruiz', 'ana@example.com', '', 50), ('r2', 'Ana R', ' ANA@example.com', '', 10), ('r3', 'Bo Lee', '', '(602) 555-0100', 40),
      ('r4', 'Bo', 'bo@example.com', '+1 602-555-0100', 5), ('r5', 'Cy', 'cy@example.com', '12', 3), ('r6', 'Di', 'di@example.com', '12', 2)) x(e, n, m, p, h) WHERE id = '${c3}';
    SELECT 'null'::json;`);
  const leads = (await owner('GET', `/api/clients/${c3}/leads`)).data.leads;
  const dup = (n: string) => leads.find((l: any) => l.name === n).duplicateOf?.name ?? null;
  assert.deepEqual(['Ana Ruiz', 'Ana R', 'Bo Lee', 'Bo', 'Cy', 'Di'].map(dup), [null, 'Ana Ruiz', null, 'Bo Lee', null, null], 'short phone numbers are not matched');
});

test('the week across clients: next post, next 7 days, waiting, failed, leads waiting; nothing scheduled sorts first; other agencies see none', async () => {
  const c4 = (await owner('POST', '/api/clients', { name: 'Aardvark Staffing' })).data.id;
  query(cfg, `INSERT INTO social_posts (agency_id, client_id, networks, message, status, scheduled_at, created_by)
      SELECT agency_id, id, ARRAY['facebook'], m, s::text, now() + (h || ' hours')::interval, 'seed' FROM clients,
        (VALUES ('Soon', 'scheduled', 20), ('Later', 'scheduled', 300), ('Check me', 'waiting_approval', 40)) x(m, s, h) WHERE id = '${c4}';
    INSERT INTO ad_leads (agency_id, client_id, ext_id, name, submitted_at) SELECT agency_id, id, 'wk-1', 'Old lead', now() - interval '2 days' FROM clients WHERE id = '${c4}';
    INSERT INTO ad_leads (agency_id, client_id, ext_id, name, status, submitted_at, follow_up_on) SELECT agency_id, id, x.e, 'Call back', x.s, now(), (now() AT TIME ZONE 'UTC')::date - x.d
      FROM clients, (VALUES ('wk-2', 'contacted', 0), ('wk-3', 'qualified', 3), ('wk-4', 'won', 0), ('wk-5', 'contacted', -2)) x(e, s, d) WHERE id = '${c4}';
    SELECT 'null'::json;`);
  const r = await owner('GET', '/api/week');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const a = r.data.find((x: any) => x.id === c4);
  assert.deepEqual([a.social, a.ads, a.next7, a.waiting, a.failed, a.comments, a.leadsWaiting, a.followUps], [true, true, 2, 1, 0, 0, 1, 2]);
  assert.equal(a.goal, null, 'no lead goal set');
  assert.equal((await owner('POST', `/api/clients/${c4}/lead-goal`, { leads: 10, qualified: 3 })).status, 200);
  const month = query<number[]>(cfg, `SELECT json_build_array(count(*), count(*) FILTER (WHERE status IN ('qualified', 'won'))) FROM ad_leads WHERE client_id = '${c4}'
    AND submitted_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';`);
  assert.deepEqual((await owner('GET', '/api/week')).data.find((x: any) => x.id === c4).goal, { leads: 10, qualified: 3, gotLeads: month[0], gotQualified: month[1] });
  query(cfg, `INSERT INTO social_comments (post_id, network, agency_id, client_id, ext_id, author, body, commented_at, done_at)
      SELECT p.id, 'facebook', p.agency_id, p.client_id, 'wk-c' || g, 'Fan', 'Hiring?', now() - (g || ' days')::interval, CASE WHEN g = 2 THEN now() END
      FROM social_posts p, generate_series(1, 3) g WHERE p.client_id = '${c4}' AND p.message = 'Soon';
    INSERT INTO social_comments (post_id, network, agency_id, client_id, ext_id, author, body, commented_at)
      SELECT p.id, 'facebook', p.agency_id, p.client_id, 'wk-old', 'Fan', 'Old', now() - interval '20 days' FROM social_posts p WHERE p.client_id = '${c4}' AND p.message = 'Soon';
    SELECT 'null'::json;`);
  assert.equal((await owner('GET', '/api/week')).data.find((x: any) => x.id === c4).comments, 2, 'open ones from the last 14 days');
  assert.ok(Date.parse(a.next) - Date.now() > 19 * 3600e3 && Date.parse(a.next) - Date.now() < 21 * 3600e3);
  const firstBusy = r.data.findIndex((x: any) => x.next7 > 0), lastEmpty = r.data.map((x: any) => x.next7 === 0).lastIndexOf(true);
  assert.ok(lastEmpty < firstBusy, 'clients with nothing scheduled come first');
  const o = await other('GET', '/api/week');
  assert.equal(o.status, 200);
  assert.ok(!o.data.some((x: any) => x.id === c4 || x.id === echelon));
});

test('lead form answers: summary per question over 90 days; ads view needed', async () => {
  assert.equal((await other('GET', `/api/clients/${echelon}/leads/answers`)).status, 403);
  const c5 = (await owner('POST', '/api/clients', { name: 'Answers Staffing' })).data.id;
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, submitted_at, status, answers) SELECT agency_id, id, 'an-' || g, 'Apply', 'L' || g, now(),
      CASE WHEN g <= 2 THEN 'qualified' ELSE 'new' END, jsonb_build_array(jsonb_build_object('name', 'forklift_certified', 'value', CASE WHEN g <= 3 THEN 'Yes' ELSE 'No' END))
    FROM clients, generate_series(1, 5) g WHERE id = '${c5}'; SELECT 'null'::json;`);
  const r = await owner('GET', `/api/clients/${c5}/leads/answers`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.questions.map((q: any) => [q.form, q.question, q.answers.map((a: any) => [a.value, a.leads, a.qualifiedShare])]),
    [['Apply', 'Forklift certified', [['Yes', 3, 67], ['No', 2, 0]]]]);
});

test('daily reminder about waiting leads: from 14:00 UTC, once a day per client, to the Ads editors; contacted and fresh leads left out', async () => {
  const { createLeads } = await import('../src/leads.ts');
  const c6 = (await owner('POST', '/api/clients', { name: 'Nudge Staffing' })).data.id;
  // Old Ana's age is set from 15:00 UTC today (the clock below), so the "2 days" holds whatever time the suite runs.
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, status, submitted_at) SELECT agency_id, id, x.e, 'Apply', x.n, x.s,
      CASE WHEN x.e = 'n1' THEN (date_trunc('day', now() AT TIME ZONE 'UTC') + interval '15 hours') AT TIME ZONE 'UTC' - interval '50 hours' ELSE now() - (x.h || ' hours')::interval END
    FROM clients, (VALUES ('n1', 'Old Ana', 'new', 50), ('n2', 'Old Bo', 'contacted', 60), ('n3', 'Fresh Cy', 'new', 3)) x(e, n, s, h) WHERE id = '${c6}'; SELECT 'null'::json;`);
  const mails: any[] = []; let clock = new Date(); clock.setUTCHours(10, 0, 0, 0);
  const leads = createLeads({ db: cfg, connections: { accessToken: async () => 't' }, meta: {} as any, publicUrl: 'https://app.example',
    mailer: { enabled: true, async send(m: any) { mails.push(m); } } as any, now: () => clock });
  assert.equal(await leads.nudge(), 0, 'before 14:00 UTC nothing goes');
  clock = new Date(clock); clock.setUTCHours(15);
  await leads.nudge();
  const mine = mails.filter(m => m.subject.startsWith('Nudge Staffing'));
  assert.ok(mine.length >= 1 && mine.every(m => m.subject === 'Nudge Staffing: 1 lead still waiting for a reply'), JSON.stringify(mails.map(m => m.subject)));
  assert.match(mine[0].text, /Old Ana \(Apply\), waiting 2 days/);
  assert.doesNotMatch(mine[0].text, /Old Bo|Fresh Cy/);
  assert.ok(mine.some(m => m.to === 'owner@ordix.example'));
  const before = mails.length;
  await leads.nudge();
  assert.equal(mails.length, before, 'once a day');
  clock = new Date(clock.getTime() + 86400_000);
  await leads.nudge();
  assert.ok(mails.slice(before).some(m => m.subject.startsWith('Nudge Staffing')), 'the next day again');
});

test('lead follow-ups: a date on a lead, listed in the daily reminder when due or overdue; won and future ones left out', async () => {
  const { createLeads } = await import('../src/leads.ts');
  const c = (await owner('POST', '/api/clients', { name: 'Follow Staffing' })).data.id;
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, status, submitted_at, contacted_at) SELECT agency_id, id, x.e, 'Apply', x.n, x.s, now() - interval '2 hours', now() - interval '1 hour'
    FROM clients, (VALUES ('fu1', 'Today Tia', 'contacted'), ('fu2', 'Late Lou', 'qualified'), ('fu3', 'Won Wes', 'won'), ('fu4', 'Later Lee', 'contacted')) x(e, n, s) WHERE id = '${c}'; SELECT 'null'::json;`);
  const ids = (await owner('GET', `/api/clients/${c}/leads`)).data.leads.reduce((a: any, l: any) => ({ ...a, [l.name]: l.id }), {});
  const today = new Date().toISOString().slice(0, 10), day = (n: number) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10);
  assert.equal((await owner('POST', `/api/leads/${ids['Today Tia']}`, { followUpOn: '2026-02-31' })).status, 400);
  assert.equal((await owner('POST', `/api/leads/${ids['Today Tia']}`, { followUpOn: day(-10) })).status, 400, 'not in the past');
  assert.equal((await other('POST', `/api/leads/${ids['Today Tia']}`, { followUpOn: today })).status, 404);
  for (const [n, d] of [['Today Tia', today], ['Won Wes', today], ['Later Lee', day(3)]]) assert.equal((await owner('POST', `/api/leads/${ids[n]}`, { followUpOn: d })).status, 200);
  query(cfg, `UPDATE ad_leads SET follow_up_on = (now() AT TIME ZONE 'UTC')::date - 5 WHERE id = '${ids['Late Lou']}'; SELECT 'null'::json;`);
  const l = (await owner('GET', `/api/clients/${c}/leads`)).data.leads.find((x: any) => x.name === 'Today Tia');
  assert.equal(l.followUpOn, today);
  const mails: any[] = []; const clock = new Date(today + 'T15:00:00Z');
  const leads = createLeads({ db: cfg, connections: { accessToken: async () => 't' }, meta: {} as any, publicUrl: 'https://app.example',
    mailer: { enabled: true, async send(m: any) { mails.push(m); } } as any, now: () => clock });
  await leads.nudge();
  const mine = mails.filter(m => m.subject.startsWith('Follow Staffing') && m.to === 'owner@ordix.example');
  assert.equal(mine.length, 1, JSON.stringify(mails.map(m => m.subject)));
  assert.equal(mine[0].subject, 'Follow Staffing: 2 follow-ups due');
  assert.match(mine[0].text, /Late Lou \(Apply\), follow up was due/);
  assert.match(mine[0].text, /Today Tia \(Apply\), follow up today/);
  assert.doesNotMatch(mine[0].text, /Won Wes|Later Lee|still marked New/);
  assert.equal((await owner('POST', `/api/leads/${ids['Today Tia']}`, { followUpOn: '' })).status, 200);
  assert.equal((await owner('GET', `/api/clients/${c}/leads`)).data.leads.find((x: any) => x.name === 'Today Tia').followUpOn, null, 'cleared');
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, submitted_at) SELECT agency_id, id, x.e, 'Apply', x.n, now() FROM clients, (VALUES ('fu5', 'New Nia'), ('fu6', 'New Ned')) x(e, n) WHERE id = '${c}'; SELECT 'null'::json;`);
  const ids2 = (await owner('GET', `/api/clients/${c}/leads`)).data.leads.reduce((a: any, l: any) => ({ ...a, [l.name]: l.id }), {});
  const utc = (n: number) => { const t = new Date(); return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + n)).toISOString().slice(0, 10); };
  assert.deepEqual((await owner('POST', `/api/leads/${ids2['New Nia']}`, { status: 'contacted' })).data, { ok: true, quality: null, followUpSet: utc(2) }, 'contacted: a follow-up in 2 days');
  assert.equal((await owner('POST', `/api/leads/${ids2['New Nia']}`, { status: 'qualified' })).data.followUpSet, undefined, 'a date already set is kept');
  assert.equal((await owner('POST', `/api/leads/${ids2['New Ned']}`, { status: 'qualified', followUpOn: '' })).data.followUpSet, undefined, 'an explicit date (or none) wins');
  assert.equal((await owner('POST', `/api/leads/${ids2['Today Tia']}`, { status: 'qualified' })).data.followUpSet, utc(7), 'qualified: 7 days');
  assert.equal((await owner('GET', `/api/clients/${c}/leads`)).data.leads.find((x: any) => x.name === 'New Nia').followUpOn, utc(2));
});

test('bulk lead updates: one status and assignee for several leads, one email to the assignee, other clients\' leads refused', async () => {
  const c = (await owner('POST', '/api/clients', { name: 'Bulk Staffing' })).data.id;
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, submitted_at) SELECT agency_id, id, x.e, 'Apply', x.n, now() FROM clients, (VALUES ('bk1', 'Ana'), ('bk2', 'Bo'), ('bk3', 'Cy')) x(e, n) WHERE id = '${c}'; SELECT 'null'::json;`);
  const leads = (await owner('GET', `/api/clients/${c}/leads`)).data.leads, ids = leads.filter((l: any) => l.name !== 'Cy').map((l: any) => l.id);
  const c2 = (await owner('POST', '/api/clients', { name: 'Bulk Other Staffing' })).data.id;
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, submitted_at) SELECT agency_id, id, 'bk9', 'Apply', 'Dee', now() FROM clients WHERE id = '${c2}'; SELECT 'null'::json;`);
  const elsewhere = (await owner('GET', `/api/clients/${c2}/leads`)).data.leads[0].id;
  assert.equal((await other('POST', `/api/clients/${c}/leads/bulk`, { ids, status: 'contacted' })).status, 403);
  assert.equal((await owner('POST', `/api/clients/${c}/leads/bulk`, { ids })).status, 400);
  mailOn = true; const n = sent.length;
  try {
    const r = await owner('POST', `/api/clients/${c}/leads/bulk`, { ids: [...ids, elsewhere], status: 'contacted', assignedTo: 'max@ordix.example' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual([r.data.done, r.data.failed], [2, 1]);
    const mine = sent.slice(n).filter(x => x.to === 'max@ordix.example');
    assert.equal(mine.length, 1);
    assert.equal(mine[0].subject, 'Bulk Staffing: 2 leads were assigned to you');
    assert.match(mine[0].text, /Ana \(Apply\)/); assert.match(mine[0].text, /Bo \(Apply\)/); assert.doesNotMatch(mine[0].text, /^(Cy|Dee) \(/m);
  } finally { mailOn = false; }
  const after = (await owner('GET', `/api/clients/${c}/leads`)).data.leads;
  assert.deepEqual(after.map((l: any) => [l.name, l.status, l.assignedTo]).sort(), [['Ana', 'contacted', 'max@ordix.example'], ['Bo', 'contacted', 'max@ordix.example'], ['Cy', 'new', null]]);
});

test('lead message templates: Ads edit adds and removes, Ads view lists, others refused', async () => {
  const c = (await owner('POST', '/api/clients', { name: 'Template Staffing' })).data.id;
  assert.equal((await other('GET', `/api/clients/${c}/lead-templates`)).status, 403);
  assert.equal((await owner('POST', `/api/clients/${c}/lead-templates`, { label: 'Thanks', body: '' })).status, 400);
  const r = await buyer('POST', `/api/clients/${c}/lead-templates`, { label: 'Thanks for applying', body: 'Hi {first_name}, thanks for applying to {client}.' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.items.length, 1); assert.equal(r.data.edit, true);
  assert.equal((await owner('GET', `/api/clients/${c}/saved-replies`)).data.items.length, 0, 'kept apart from saved comment replies');
  const id = r.data.items[0].id;
  assert.equal((await other('POST', `/api/lead-templates/${id}/remove`, {})).status, 404);
  assert.equal((await buyer('POST', `/api/lead-templates/${id}/remove`, {})).data.items.length, 0);
});

test('merge a repeat lead: notes and answers move to the earliest lead, gaps filled, repeat erased; no match is refused', async () => {
  const c = (await owner('POST', '/api/clients', { name: 'Merge Staffing' })).data.id;
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, name, email, phone, status, form_name, answers, note, follow_up_on, submitted_at)
      SELECT agency_id, id, x.e, x.n, x.m, x.p, x.s, x.f, x.a::jsonb, x.note, x.fu::date, x.at::timestamptz FROM clients,
      (VALUES ('mg1', 'Ana Ruiz', 'ana@example.com', '', 'qualified', 'Drivers', '[]', '', NULL, '2026-11-01T15:00:00Z'),
              ('mg2', 'Ana R', 'ANA@example.com ', '602-555-0101', 'new', 'Pickers', '[{"name":"email","value":"ana@example.com"},{"name":"shift","value":"Nights"}]', 'Wants nights', '2026-12-20', '2026-12-05T15:00:00Z'),
              ('mg3', 'Solo', 'solo@example.com', '', 'new', '', '[]', '', NULL, '2026-12-06T15:00:00Z')) x(e, n, m, p, s, f, a, note, fu, at) WHERE id = '${c}';
    SELECT 'null'::json;`);
  const list = async () => (await owner('GET', `/api/clients/${c}/leads`)).data.leads;
  const byName = (ls: any[], n: string) => ls.find((l: any) => l.name === n);
  let ls = await list();
  const first = byName(ls, 'Ana Ruiz'), rep = byName(ls, 'Ana R'), solo = byName(ls, 'Solo');
  await owner('POST', `/api/leads/${rep.id}`, { note: 'Called, voicemail' });
  assert.equal((await other('POST', `/api/leads/${rep.id}/merge`, {})).status, 404);
  assert.equal((await owner('POST', `/api/leads/${solo.id}/merge`, {})).status, 400);
  const r = await buyer('POST', `/api/leads/${rep.id}/merge`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.into, first.id);
  ls = await list();
  const a = byName(ls, 'Ana Ruiz');
  assert.deepEqual([a.status, a.email, a.phone, a.note, a.followUpOn], ['qualified', 'ana@example.com', '602-555-0101', 'Called, voicemail', '2026-12-20']);
  assert.deepEqual(a.notes.map((n: any) => n.body).sort(), ['Applied again Dec 5, 2026 (Pickers): shift: Nights', 'Called, voicemail']);
  assert.ok(!byName(ls, 'Ana R'), 'the repeat is erased');
  assert.equal(ls.find((l: any) => l.id === rep.id).erased, true);
  assert.equal((await owner('POST', `/api/leads/${rep.id}/merge`, {})).status, 400, 'already removed');
});

test('not a fit reasons: saved with Not a fit, cleared when the status moves on, counted by reason and campaign, in the CSV', async () => {
  const c = (await owner('POST', '/api/clients', { name: 'Fit Staffing' })).data.id;
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, campaign, name, submitted_at) SELECT agency_id, id, x.e, 'Apply', x.c, x.e, now() - interval '2 days'
    FROM clients, (VALUES ('nf1', 'Warehouse'), ('nf2', 'Warehouse'), ('nf3', 'Warehouse'), ('nf4', 'Drivers'), ('nf5', 'Drivers')) x(e, c) WHERE id = '${c}'; SELECT 'null'::json;`);
  const ids = (await owner('GET', `/api/clients/${c}/leads`)).data.leads.reduce((a: any, l: any) => ({ ...a, [l.name]: l.id }), {});
  assert.equal((await owner('POST', `/api/leads/${ids.nf1}`, { status: 'not_fit', notFitReason: 'astrology' })).status, 400);
  for (const [n, r] of [['nf1', 'location'], ['nf2', 'location'], ['nf4', 'experience']]) assert.equal((await owner('POST', `/api/leads/${ids[n]}`, { status: 'not_fit', notFitReason: r })).status, 200);
  await owner('POST', `/api/leads/${ids.nf5}`, { status: 'not_fit' });
  await owner('POST', `/api/leads/${ids.nf3}`, { status: 'contacted', notFitReason: 'pay' });
  let ls = (await owner('GET', `/api/clients/${c}/leads`)).data.leads;
  const reason = (n: string) => ls.find((l: any) => l.name === n).notFitReason;
  assert.deepEqual(['nf1', 'nf3', 'nf4', 'nf5'].map(reason), ['location', null, 'experience', null], 'a reason only sticks to Not a fit');
  const s = (await buyer('GET', `/api/clients/${c}/leads/not-fit`)).data;
  assert.equal(s.total, 4);
  assert.deepEqual(s.reasons, [{ reason: 'location', n: 2 }, { reason: 'experience', n: 1 }, { reason: null, n: 1 }]);
  assert.deepEqual(s.campaigns, [{ campaign: 'Drivers', leads: 2, notFit: 2, top: 'experience' }, { campaign: 'Warehouse', leads: 3, notFit: 2, top: 'location' }]);
  assert.equal((await other('GET', `/api/clients/${c}/leads/not-fit`)).status, 403);
  await owner('POST', `/api/leads/${ids.nf1}`, { status: 'qualified' });
  ls = (await owner('GET', `/api/clients/${c}/leads`)).data.leads;
  assert.equal(reason('nf1'), null, 'cleared when it moves on');
  const csv = await owner('GET', `/api/clients/${c}/leads/csv`);
  assert.match(csv.data, /"Platform","Not a fit reason"/); assert.match(csv.data, /"nf2","","","not fit",.*,"location"\r\n/);
});

test('monthly lead goal: this month’s leads and qualified against the goal, with a projection; Ads edit to set, empty clears', async () => {
  const c = (await owner('POST', '/api/clients', { name: 'Goal Staffing' })).data.id;
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, name, status, submitted_at) SELECT agency_id, id, x.e, x.e, x.s, x.t FROM clients,
    (VALUES ('g1', 'qualified', date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), ('g2', 'won', now()), ('g3', 'new', now()),
      ('g4', 'qualified', (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '1 minute')) x(e, s, t) WHERE id = '${c}'; SELECT 'null'::json;`);
  const path = `/api/clients/${c}/lead-goal`;
  let g = (await buyer('GET', path)).data;
  assert.deepEqual([g.goal, g.leads, g.qualified], [null, 3, 2], 'last month’s lead isn’t counted');
  assert.equal(g.month, new Date().toISOString().slice(0, 7));
  assert.ok(g.projectedLeads >= 3);
  assert.equal((await owner('POST', path, { leads: 2.5 })).status, 400);
  assert.equal((await other('POST', path, { leads: 40 })).status, 403);
  g = (await owner('POST', path, { leads: '40', qualified: 10 })).data;
  assert.deepEqual([g.goal.leads, g.goal.qualified, g.goal.updatedBy], [40, 10, 'owner@ordix.example']);
  g = (await owner('POST', path, { leads: 40, qualified: '' })).data;
  assert.equal(g.goal.qualified, null, 'empty clears that goal');
  assert.equal(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'ad_lead_goals' AND actor = 'owner@ordix.example';`) >= 2, true, 'audited');
});

test('lead CSV import: columns by name, others as answers, re-import skipped, rows without contact skipped, no emails', async () => {
  const c = (await owner('POST', '/api/clients', { name: 'Import Staffing' })).data.id;
  const csv = '\uFEFFFirst Name,Last Name,Email Address,Phone,Date Applied,Job Title\r\nAna,Ruiz,ana@example.com,602-555-0101,2026-12-01,Forklift\r\n,,,,2026-12-02,Picker\r\n"Lee, Bo",,,(602) 555-0102,,"Night, weekend"\r\n';
  assert.equal((await other('POST', `/api/clients/${c}/leads/import`, { csv, source: 'Indeed' })).status, 403);
  assert.equal((await owner('POST', `/api/clients/${c}/leads/import`, { csv, source: '' })).status, 400);
  mailOn = true; const n = sent.length;
  try {
    const r = await buyer('POST', `/api/clients/${c}/leads/import`, { csv, source: 'Indeed' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data, { added: 2, already: 0, skipped: 1 });
    assert.equal(sent.length, n, 'nobody emailed');
  } finally { mailOn = false; }
  assert.deepEqual((await buyer('POST', `/api/clients/${c}/leads/import`, { csv, source: 'Indeed' })).data, { added: 0, already: 2, skipped: 1 });
  const leads = (await owner('GET', `/api/clients/${c}/leads`)).data.leads;
  const ana = leads.find((l: any) => l.name === 'Ana Ruiz'), bo = leads.find((l: any) => l.name === 'Lee, Bo');
  assert.deepEqual([ana.email, ana.phone, ana.source, ana.platform, new Date(ana.submittedAt).toISOString().slice(0, 13)], ['ana@example.com', '602-555-0101', 'import', 'Indeed', '2026-12-01T12']);
  assert.deepEqual(ana.answers, [{ name: 'job_title', value: 'Forklift' }]);
  assert.equal(ana.formName, 'Indeed (imported)');
  assert.deepEqual(bo.answers, [{ name: 'job_title', value: 'Night, weekend' }]);
  const src = (await owner('GET', `/api/clients/${c}/leads/sources`)).data.rows;
  assert.deepEqual(src.map((x: any) => [x.source, x.platform, x.leads]), [['import', 'indeed', 2]]);
});

test('lead note history: each new note kept with who and when, repeats not doubled, erased with the lead', async () => {
  const c = (await owner('POST', '/api/clients', { name: 'Notes Staffing' })).data.id;
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, submitted_at) SELECT agency_id, id, 'nh1', 'Apply', 'Nora', now() FROM clients WHERE id = '${c}'; SELECT 'null'::json;`);
  const id = (await owner('GET', `/api/clients/${c}/leads`)).data.leads[0].id;
  assert.equal((await owner('POST', `/api/leads/${id}`, { note: 'Left a voicemail' })).status, 200);
  assert.equal((await buyer('POST', `/api/leads/${id}`, { note: 'Interview booked Tuesday' })).status, 200);
  assert.equal((await buyer('POST', `/api/leads/${id}`, { note: 'Interview booked Tuesday', status: 'qualified' })).status, 200);
  const l = (await buyer('GET', `/api/clients/${c}/leads`)).data.leads[0];
  assert.equal(l.note, 'Interview booked Tuesday');
  assert.deepEqual(l.notes.map((n: any) => [n.body, n.by]), [['Interview booked Tuesday', 'max@ordix.example'], ['Left a voicemail', 'owner@ordix.example']]);
  assert.equal((await owner('POST', `/api/leads/${id}/erase`, {})).status, 200);
  assert.deepEqual((await owner('GET', `/api/clients/${c}/leads`)).data.leads[0].notes, []);
  assert.equal(query(cfg, `SELECT to_json(count(*)) FROM ad_lead_notes WHERE lead_id = '${id}';`), 0);
});

test('one-tap lead links in emails: per recipient, update the lead without signing in, 7 days, only while the recipient has Ads edit', async () => {
  const { createLeads } = await import('../src/leads.ts');
  const c7 = (await owner('POST', '/api/clients', { name: 'Link Staffing' })).data.id;
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, phone, status, submitted_at) SELECT agency_id, id, 'lk-1', 'Apply', 'Dee <b>Lopez</b>', '602-555-0101', 'new', now() - interval '30 hours'
    FROM clients WHERE id = '${c7}'; SELECT 'null'::json;`);
  const mails: any[] = []; const clock = new Date(); if (clock.getUTCHours() < 14) clock.setUTCHours(14, 30, 0, 0);   // the lead stays over a day old at any time of day
  const leads = createLeads({ db: cfg, connections: { accessToken: async () => 't' }, meta: {} as any, publicUrl: 'https://app.example/',
    mailer: { enabled: true, async send(m: any) { mails.push(m); } } as any, now: () => clock });
  await leads.nudge();
  const mine = mails.filter(m => m.subject.startsWith('Link Staffing') && m.to === 'owner@ordix.example');
  assert.equal(mine.length, 1);
  const url = mine[0].text.match(/https:\/\/app\.example\/lead-link\/([A-Za-z0-9_-]{43})/);
  assert.ok(url, mine[0].text);
  assert.match(mine[0].html, /Mark contacted<\/a>/);
  const token = url[1];
  const page = await leads.linkPage(token);
  assert.equal(page.status, 200);
  assert.match(page.html, /Dee &lt;b&gt;Lopez&lt;\/b&gt;/, 'escaped');
  assert.match(page.html, /href="tel:602-555-0101"/);
  assert.equal((await leads.linkPage(token, 'erase')).status, 400);
  const done = await leads.linkPage(token, 'contacted');
  assert.match(done.html, /Marked Contacted/);
  const row = query(cfg, `SELECT json_build_object('s', status, 'by', updated_by, 'c', contacted_at IS NOT NULL) FROM ad_leads WHERE ext_id = 'lk-1';`);
  assert.deepEqual(row, { s: 'contacted', by: 'owner@ordix.example (email link)', c: true });
  assert.equal((await leads.linkPage('x'.repeat(43))).status, 404);
  query(cfg, `UPDATE ad_lead_links SET expires_at = now() - interval '1 minute' WHERE lead_id = (SELECT id FROM ad_leads WHERE ext_id = 'lk-1'); SELECT 'null'::json;`);
  assert.equal((await leads.linkPage(token)).status, 410);
  query(cfg, `UPDATE ad_lead_links SET expires_at = now() + interval '1 day', sent_to = 'nobody@elsewhere.example' WHERE lead_id = (SELECT id FROM ad_leads WHERE ext_id = 'lk-1'); SELECT 'null'::json;`);
  assert.equal((await leads.linkPage(token)).status, 403, 'someone without access to the client');
  const r = await fetch(`${base}/lead-link/${'y'.repeat(43)}`);
  assert.equal(r.status, 404);
  assert.match(r.headers.get('content-security-policy') ?? '', /form-action 'self'/);
});

test('when leads come in: weekday and 4-hour blocks in the viewer\'s time zone, after-hours share, qualified counts', async () => {
  const { leadTiming } = await import('../src/leads.ts');
  const t = leadTiming([{ dow: 2, hour: 19, status: 'qualified' }, { dow: 2, hour: 18, status: 'new' }, { dow: 3, hour: 10, status: 'new' }, { dow: 6, hour: 10, status: 'not_fit' }, { dow: 9, hour: 1, status: 'new' }]);
  assert.equal(t.total, 4);
  assert.equal(t.afterHours, 75);
  assert.deepEqual(t.grid[1][4], { leads: 2, qualified: 1 });
  assert.deepEqual(t.busiest, { day: 1, block: 4, leads: 2 });
  assert.deepEqual(t.days[1], { leads: 2, qualified: 1 });
  const c8 = (await owner('POST', '/api/clients', { name: 'Timing Staffing' })).data.id;
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, status, submitted_at) SELECT agency_id, id, 'tm-1', 'Apply', 'A', 'qualified', '2026-12-08 02:30+00'::timestamptz
    FROM clients WHERE id = '${c8}'; SELECT 'null'::json;`);
  const ny = (await owner('GET', `/api/clients/${c8}/leads/timing?tz=America/New_York`)).data;
  assert.equal(ny.zone, 'America/New_York');
  assert.deepEqual(ny.grid[0][5], { leads: 1, qualified: 1 }, 'Monday 21:30 in New York');
  const bad = (await owner('GET', `/api/clients/${c8}/leads/timing?tz=Nowhere/Land'`)).data;
  assert.equal(bad.zone, 'UTC');
  assert.deepEqual(bad.grid[1][0], { leads: 1, qualified: 1 }, 'Tuesday 02:30 UTC');
});

test('saved replies: per client, Social edit adds and removes, another agency can’t see them', async () => {
  const path = `/api/clients/${echelon}/saved-replies`;
  assert.equal((await owner('POST', path, { label: '', body: 'x' })).status, 400);
  assert.equal((await owner('POST', path, { label: 'Apply', body: 'x'.repeat(1251) })).status, 400);
  let r = await buyer('POST', path, { label: 'How to apply', body: 'Hi {name}, apply at echelonstaffingsolutions.com/jobs or call us.' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await owner('POST', path, { label: 'Pay and hours', body: 'Hi {name}, pay starts at $18/hr.' });
  assert.deepEqual(r.data.items.map((x: any) => x.label), ['How to apply', 'Pay and hours']);
  assert.equal(r.data.edit, true);
  assert.equal((await other('GET', path)).status, 403);
  const id = r.data.items[0].id;
  assert.equal((await other('POST', `/api/saved-replies/${id}/remove`, {})).status, 404);
  r = await buyer('POST', `/api/saved-replies/${id}/remove`, {});
  assert.deepEqual(r.data.items.map((x: any) => x.label), ['Pay and hours']);
  assert.equal(query<number>(cfg, `SELECT to_json(count(*)) FROM social_saved_replies WHERE removed_by = 'max@ordix.example';`), 1);
  assert.throws(() => psql(cfg, `DELETE FROM social_saved_replies;`));
});

test('job openings: per client, Social edit adds, edits and marks filled; checks fields; another agency can’t see them', async () => {
  const path = `/api/clients/${echelon}/jobs`;
  assert.match((await owner('POST', path, { title: ' ' })).data.error, /title/);
  assert.match((await owner('POST', path, { title: 'Forklift driver', apply_url: 'http://x.example/apply' })).data.error, /https/);
  assert.match((await owner('POST', path, { title: 'Forklift driver', pay: 'x'.repeat(61) })).data.error, /Pay/);
  let r = await buyer('POST', path, { title: '  Forklift   driver ', location: 'Phoenix, AZ', pay: '$19–$21/hr', schedule: 'Full time, nights', apply_url: 'https://echelon.example/jobs/41', details: 'Certification helps.' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await owner('POST', path, { title: 'Warehouse associate', location: 'Tempe, AZ' });
  assert.deepEqual(r.data.open.map((x: any) => x.title), ['Warehouse associate', 'Forklift driver']);
  assert.deepEqual([r.data.open[1].pay, r.data.open[1].applyUrl, r.data.edit], ['$19–$21/hr', 'https://echelon.example/jobs/41', true]);
  assert.equal((await other('GET', path)).status, 403);
  const id = r.data.open[1].id;
  assert.equal((await other('POST', `/api/jobs/${id}`, { status: 'filled' })).status, 404);
  assert.match((await buyer('POST', `/api/jobs/${id}`, { status: 'gone' })).data.error, /open, filled or closed/);
  r = await buyer('POST', `/api/jobs/${id}`, { pay: '$20–$22/hr' });
  assert.deepEqual([r.data.open.find((x: any) => x.id === id).pay, r.data.open.find((x: any) => x.id === id).location], ['$20–$22/hr', 'Phoenix, AZ'], 'other fields kept');
  r = await buyer('POST', `/api/jobs/${id}`, { status: 'filled' });
  assert.deepEqual([r.data.open.length, r.data.done[0].title, r.data.done[0].status], [1, 'Forklift driver', 'filled']);
  r = await buyer('POST', `/api/jobs/${id}`, { status: 'open' });
  assert.equal(r.data.open.length, 2, 'opened again');
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'job_openings' AND actor = 'max@ordix.example';`) >= 3);
  assert.throws(() => psql(cfg, `DELETE FROM job_openings;`));
});

test('open jobs on the link-in-bio page: each with an Apply button, clicks counted per job, can be turned off', async () => {
  const jobs = (await buyer('GET', `/api/clients/${echelon}/jobs`)).data;
  const fork = jobs.open.find((x: any) => x.title === 'Forklift driver'), ware = jobs.open.find((x: any) => x.title === 'Warehouse associate');
  await buyer('POST', `/api/jobs/${ware.id}`, { title: 'Warehouse <associate>' });
  const save = (b: Record<string, unknown>) => buyer('POST', `/api/clients/${echelon}/bio`, { slug: 'echelon', title: 'Echelon Staffing', published: true, links: [{ label: 'Call us', url: 'tel:+1 214 555 0100' }], ...b });
  assert.equal((await save({})).data.page.showJobs, true, 'on by default');
  const html = await (await fetch(`${base}/bio/echelon`)).text();
  assert.match(html, /<h2>Open jobs<\/h2>/);
  assert.match(html, /<b>Forklift driver<\/b><\/a><span>Phoenix, AZ · \$20–\$22\/hr · Full time, nights<\/span><a class="a" href="\/bio\/echelon\/go\/[0-9a-f-]{36}"/);
  assert.match(html, /Warehouse &lt;associate&gt;<\/b><\/a><span>Tempe, AZ<\/span><\/li>/, 'no apply link, no button');
  const go = (t: string) => fetch(`${base}/bio/echelon/go/${t}`, { redirect: 'manual' });
  const r = await go(fork.id);
  assert.deepEqual([r.status, r.headers.get('location')], [302, 'https://echelon.example/jobs/41']);
  await go(fork.id);
  assert.equal((await go(ware.id)).status, 404, 'a job without an apply link');
  const after = (await buyer('GET', `/api/clients/${echelon}/jobs`)).data.open;
  assert.equal(after.find((x: any) => x.id === fork.id).applyClicks, 2);
  assert.ok((await owner('GET', `/api/clients/${echelon}/bio`)).data.clicks.some((c: any) => c.label === 'Apply: Forklift driver' && c.n === 2));
  const jp = await fetch(`${base}/bio/echelon/jobs/${fork.id}`);
  assert.equal(jp.status, 200);
  assert.match(jp.headers.get('content-security-policy')!, /default-src 'none'/);
  const jh = await jp.text();
  assert.match(html, new RegExp(`href="/bio/echelon/jobs/${fork.id}"`), 'the list links to the job page');
  assert.match(jh, /<h1>Forklift driver<\/h1>/); assert.match(jh, new RegExp(`href="/bio/echelon/go/${fork.id}\\?s=direct"[^>]*>Apply`));
  const ld = JSON.parse(jh.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1]);
  assert.deepEqual([ld['@type'], ld.title, ld.hiringOrganization.name, ld.jobLocation.address.addressLocality, ld.jobLocation.address.addressRegion, ld.employmentType, ld.baseSalary.value.minValue, ld.baseSalary.value.maxValue, ld.baseSalary.value.unitText],
    ['JobPosting', 'Forklift driver', 'Echelon Staffing Solutions', 'Phoenix', 'AZ', 'FULL_TIME', 20, 22, 'HOUR']);
  assert.equal(ld.url, `https://app.ordixit.com/bio/echelon/jobs/${fork.id}`);
  // Link previews: title, text and address; the picture comes from the newest post about the job.
  assert.match(jh, /<meta property="og:title" content="Forklift driver – Phoenix, AZ">/);
  assert.match(jh, new RegExp(`<meta property="og:url" content="https://app\\.ordixit\\.com/bio/echelon/jobs/${fork.id}">`));
  assert.match(jh, /<meta property="og:site_name" content="Echelon Staffing Solutions">/);
  // Share links carry utm_source=shared, so visits from them count as shared by visitors.
  const shared = encodeURIComponent(`https://app.ordixit.com/bio/echelon/jobs/${fork.id}?utm_source=shared`);
  assert.ok(jh.includes(`href="https://www.facebook.com/sharer/sharer.php?u=${shared}"`), 'Facebook share');
  assert.ok(jh.includes(`href="https://www.linkedin.com/sharing/share-offsite/?url=${shared}"`), 'LinkedIn share');
  assert.match(jh, /href="https:\/\/wa\.me\/\?text=Forklift%20driver%20at%20Echelon%20Staffing%20Solutions%3A%20/);
  assert.match(jh, /href="mailto:\?subject=Forklift%20driver%20at%20Echelon%20Staffing%20Solutions&amp;body=/);
  assert.match(html, /<meta property="og:url" content="https:\/\/app\.ordixit\.com\/bio\/echelon">/);
  const pic = query(cfg, `INSERT INTO social_posts (agency_id, client_id, networks, message, link_url, image_url, status, published_at, created_by)
    SELECT agency_id, id, '{facebook}', 'Now hiring', 'https://app.ordixit.com/bio/echelon/jobs/${fork.id}', 'https://cdn.example/forklift.jpg', 'published', now() + interval '1 minute', 'owner@ordix.example'
    FROM clients WHERE id = '${echelon}' RETURNING to_json(id);`);
  const jh2 = await (await fetch(`${base}/bio/echelon/jobs/${fork.id}`, { headers: { 'user-agent': 'facebookexternalhit/1.1' } })).text();
  assert.match(jh2, /<meta property="og:image" content="https:\/\/cdn\.example\/forklift\.jpg"><meta name="twitter:card" content="summary_large_image">/);
  assert.match((await (await fetch(`${base}/bio/echelon/jobs/${ware.id}`)).text()), /<meta name="twitter:card" content="summary">/, 'no post picture, a small card');
  query(cfg, `SET session_replication_role = replica; DELETE FROM social_posts WHERE id = '${pic}'; SELECT 'null'::json;`);
  const wj = await (await fetch(`${base}/bio/echelon/jobs/${ware.id}`)).text();
  assert.doesNotMatch(wj, /Warehouse <associate>/, 'escaped'); assert.doesNotMatch(wj, /<script type="application\/ld\+json">[^<]*<associate/);
  assert.equal((await fetch(`${base}/bio/echelon/jobs/00000000-0000-0000-0000-000000000000`)).status, 404);
  assert.equal((await buyer('GET', `/api/clients/${echelon}/jobs`)).data.pageBase, 'https://app.ordixit.com/bio/echelon/jobs/', 'posts can link the job pages');
  const sm = await fetch(`${base}/bio/echelon/sitemap.xml`);
  assert.match(sm.headers.get('content-type')!, /application\/xml/);
  const smx = await sm.text();
  assert.match(smx, /<loc>https:\/\/app\.ordixit\.com\/bio\/echelon<\/loc>/);
  // Job board feed: open jobs in Indeed's XML format, each linking its job page tagged as from the feed.
  const jfr = await fetch(`${base}/bio/echelon/jobs.xml`);
  assert.match(jfr.headers.get('content-type')!, /application\/xml/);
  const jf = await jfr.text();
  assert.match(jf, /^<\?xml version="1\.0" encoding="utf-8"\?>\n<source><publisher><!\[CDATA\[/);
  assert.ok(jf.includes(`<job><title><![CDATA[Forklift driver]]></title>`), 'the job');
  assert.ok(jf.includes(`<url><![CDATA[https://app.ordixit.com/bio/echelon/jobs/${fork.id}?utm_source=jobfeed]]></url>`), 'links the job page');
  assert.ok(jf.includes('<city><![CDATA[Phoenix]]></city><state><![CDATA[AZ]]></state><country><![CDATA[US]]></country>'));
  assert.ok(jf.includes('<salary><![CDATA[$20–$22/hr]]></salary><jobtype><![CDATA[fulltime]]></jobtype>'));
  assert.ok(jf.includes('<title><![CDATA[Warehouse <associate>]]></title>'), 'text kept as is inside CDATA');
  assert.equal((await fetch(`${base}/bio/nope-nope/jobs.xml`)).status, 404);
  assert.match(smx, new RegExp(`<loc>https://app\\.ordixit\\.com/bio/echelon/jobs/${fork.id}</loc><lastmod>\\d{4}-\\d{2}-\\d{2}</lastmod>`));
  assert.equal((await fetch(`${base}/bio/nobody-here/sitemap.xml`)).status, 404);
  await fetch(`${base}/bio/echelon/jobs/${fork.id}`, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' } });
  await fetch(`${base}/bio/echelon/jobs/${fork.id}`, { headers: { 'user-agent': 'facebookexternalhit/1.1' } });
  await fetch(`${base}/bio/echelon/jobs/${fork.id}`, { headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' } });
  assert.equal((await buyer('GET', `/api/clients/${echelon}/jobs`)).data.open.find((x: any) => x.id === fork.id).pageViews, 2, 'people counted, crawlers and link previews not');
  await fetch(`${base}/bio/echelon/jobs/${fork.id}?utm_source=facebook&utm_medium=social`);
  await fetch(`${base}/bio/echelon/jobs/${fork.id}?utm_source=Facebook`);
  await fetch(`${base}/bio/echelon/jobs/${fork.id}`, { headers: { referer: 'https://www.google.com/' } });
  await fetch(`${base}/bio/echelon/jobs/${fork.id}`, { headers: { referer: 'https://app.ordixit.com/bio/echelon' } });
  const vs = (await buyer('GET', `/api/clients/${echelon}/jobs`)).data.open.find((x: any) => x.id === fork.id);
  assert.equal(vs.pageViews, 6);
  assert.deepEqual(vs.viewSources.map((x: any) => [x.source, x.n]), [['direct', 2], ['facebook', 2], ['bio', 1], ['google', 1]], 'by utm_source, then referrer');
  const fbPage = await (await fetch(`${base}/bio/echelon/jobs/${fork.id}?utm_source=facebook`)).text();
  assert.match(fbPage, new RegExp(`href="/bio/echelon/go/${fork.id}\\?s=facebook"`), 'Apply carries the source');
  assert.equal((await fetch(`${base}/bio/echelon/go/${fork.id}?s=facebook`, { redirect: 'manual' })).status, 302);
  assert.equal((await fetch(`${base}/bio/echelon/go/${fork.id}?s=<x>`, { redirect: 'manual' })).status, 302, 'a bad source still sends them on, uncounted by source');
  const fb = (await buyer('GET', `/api/clients/${echelon}/jobs`)).data.open.find((x: any) => x.id === fork.id).viewSources.find((x: any) => x.source === 'facebook');
  assert.deepEqual([fb.n, fb.applies], [3, 1]);
  assert.equal(vs.viewSources.reduce((t: number, x: any) => t + x.n, 0), 6);
  assert.equal((await other('GET', `/api/clients/${echelon}/jobs`)).status, 403);
  await buyer('POST', `/api/jobs/${fork.id}`, { status: 'filled' });
  assert.equal((await go(fork.id)).status, 404, 'a filled job is gone from the page');
  const gone = await fetch(`${base}/bio/echelon/jobs/${fork.id}`);
  assert.equal(gone.status, 410, 'filled: gone, so Google drops it');
  assert.match(await gone.text(), /no longer open[\s\S]*noindex|noindex[\s\S]*no longer open/);
  await save({ showJobs: false });
  assert.doesNotMatch(await (await fetch(`${base}/bio/echelon`)).text(), /Open jobs/);
  assert.equal((await fetch(`${base}/bio/echelon/jobs/${ware.id}`)).status, 404, 'no job pages when the page doesn’t show jobs');
  await buyer('POST', `/api/jobs/${fork.id}`, { status: 'open' });
});

test('job openings know when a post with their apply link last went out and is next scheduled', async () => {
  const job = (await buyer('GET', `/api/clients/${echelon}/jobs`)).data.open.find((x: any) => x.title === 'Forklift driver');
  assert.equal(job.lastPosted, null);
  const a = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Apply: https://echelon.example/jobs/41' })).data;
  const b = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Drivers wanted', link_url: 'https://echelon.example/jobs/41' })).data;
  const c = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Other job', link_url: 'https://echelon.example/jobs/99' })).data;
  query(cfg, `ALTER TABLE social_posts DISABLE TRIGGER USER;
    UPDATE social_posts SET status = 'published', published_at = '2026-11-20T15:00:00Z' WHERE id = '${a.id}';
    UPDATE social_posts SET status = 'scheduled', scheduled_at = now() + interval '2 days' WHERE id = '${b.id}';
    UPDATE social_posts SET status = 'published', published_at = now() WHERE id = '${c.id}';
    ALTER TABLE social_posts ENABLE TRIGGER USER; SELECT 'null'::json;`);
  const after = (await buyer('GET', `/api/clients/${echelon}/jobs`)).data.open.find((x: any) => x.id === job.id);
  assert.equal(new Date(after.lastPosted).toISOString(), '2026-11-20T15:00:00.000Z', 'found in the text; another job’s post not counted');
  assert.ok(Date.parse(after.nextPost) > Date.now(), 'the scheduled post, by its link');
  const row = () => (async () => (await buyer('GET', '/api/week')).data.find((x: any) => x.id === echelon))();
  const open = (await buyer('GET', `/api/clients/${echelon}/jobs`)).data.open.filter((x: any) => x.applyUrl);
  assert.equal((await row()).jobsToPost, open.length - 1, 'on the Dashboard: open jobs with an apply link, nothing coming and not posted in 14 days');
  query(cfg, `ALTER TABLE social_posts DISABLE TRIGGER USER; UPDATE social_posts SET status = 'draft', scheduled_at = NULL WHERE id = '${b.id}'; ALTER TABLE social_posts ENABLE TRIGGER USER; SELECT 'null'::json;`);
  assert.equal((await row()).jobsToPost, open.length, 'the last post was 2026-11-20 and nothing is scheduled now');
  assert.equal((await buyer('GET', `/api/clients/${echelon}/jobs`)).data.pageBase, null, 'the page doesn’t show jobs now');
  const d = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Drivers wanted', link_url: `https://app.ordixit.com/bio/echelon/jobs/${job.id}` })).data;
  query(cfg, `ALTER TABLE social_posts DISABLE TRIGGER USER; UPDATE social_posts SET status = 'published', published_at = now() - interval '1 hour' WHERE id = '${d.id}'; ALTER TABLE social_posts ENABLE TRIGGER USER; SELECT 'null'::json;`);
  assert.ok(Date.now() - Date.parse((await buyer('GET', `/api/clients/${echelon}/jobs`)).data.open.find((x: any) => x.id === job.id).lastPosted) < 2 * 3600_000, 'a post linking the job page counts');
  assert.equal((await row()).jobsToPost, open.length - 1);
  assert.equal((await other('GET', '/api/week')).data.some((x: any) => x.id === echelon), false);
});

test('applicants per job: lead form leads from campaigns named after the job, with qualified and hired', async () => {
  const job = (await buyer('GET', `/api/clients/${echelon}/jobs`)).data.open.find((x: any) => x.title === 'Forklift driver');
  psql(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, campaign, name, status, submitted_at)
    SELECT agency_id, id, 'job-' || g, 'Apply', (ARRAY['Job: Forklift driver, Phoenix, AZ', 'JOB: forklift driver', 'Job: Forklift driver', 'Job: Warehouse associate', 'Hiring: forklift'])[g],
      'Applicant ' || g, (ARRAY['new', 'qualified', 'won', 'qualified', 'won'])[g], now() FROM clients, generate_series(1, 5) g WHERE id = '${echelon}';`);
  const r = (await buyer('GET', `/api/clients/${echelon}/jobs`)).data;
  assert.equal(r.ads, true);
  assert.deepEqual(r.open.find((x: any) => x.id === job.id).applicants, { n: 3, qualified: 2, won: 1 }, 'any case; other jobs and other campaigns not counted');
  psql(cfg, `INSERT INTO paid_campaigns (agency_id, client_id, channel, name, status, daily_budget, created_by)
    SELECT agency_id, id, 'meta', n, st, 15, 'max@ordix.example' FROM clients, (VALUES ('Job: Forklift driver, Phoenix, AZ', 'active'), ('job: forklift driver retarget', 'active'),
      ('Job: Forklift driver (old)', 'paused'), ('Hiring: forklift', 'active')) v(n, st) WHERE id = '${echelon}';`);
  const ads = (await buyer('GET', `/api/clients/${echelon}/jobs`)).data.open.find((x: any) => x.id === job.id).runningAds;
  assert.deepEqual(ads.map((a: any) => [a.name, Number(a.dailyBudget)]), [['Job: Forklift driver, Phoenix, AZ', 15], ['job: forklift driver retarget', 15]], 'running ones named after the job');
  const week = async () => (await buyer('GET', '/api/week')).data.find((x: any) => x.id === echelon).jobAdsDone;
  assert.equal(await week(), 0, 'the job is open');
  await buyer('POST', `/api/jobs/${job.id}`, { status: 'filled' });
  assert.equal(await week(), 2, 'on the Dashboard: running job ads on a filled job');
  await buyer('POST', `/api/jobs/${job.id}`, { status: 'open' });
});

test('where a job page visit came from: utm_source, else the referring site, else direct', () => {
  const own = 'app.ordixit.com';
  assert.equal(visitSource('Facebook', 'https://www.google.com/', own), 'facebook', 'the tag wins');
  assert.equal(visitSource('', 'https://www.google.com/search?q=jobs', own), 'google');
  assert.equal(visitSource('', 'https://l.facebook.com/', own), 'facebook');
  assert.equal(visitSource('', 'https://lm.facebook.com/l.php', own), 'facebook');
  assert.equal(visitSource('', 'https://t.co/abc', own), 'x');
  assert.equal(visitSource('', 'https://www.linkedin.com/feed/', own), 'linkedin');
  assert.equal(visitSource('', 'https://app.ordixit.com/bio/echelon', own), 'bio');
  assert.equal(visitSource('', 'https://news.example.com/', own), 'other');
  assert.equal(visitSource('', 'https://notgoogle.example/', own), 'other');
  assert.equal(visitSource('', '', own), 'direct');
  assert.equal(visitSource('<script>', '', own), 'script');
});

test('job closing dates: checked, kept, and the hourly run closes jobs once the day has ended across the US', async () => {
  const path = `/api/clients/${echelon}/jobs`;
  assert.match((await buyer('POST', path, { title: 'Temp loader', closes_on: '2026-02-30' })).data.error, /valid closing date/);
  let r = await buyer('POST', path, { title: 'Temp loader', closes_on: '2020-01-31' });
  const old = r.data.open.find((x: any) => x.title === 'Temp loader');
  assert.equal(old.closesOn, '2020-01-31');
  r = await buyer('POST', path, { title: 'Seasonal packer', closes_on: '2099-12-31' });
  const later = r.data.open.find((x: any) => x.title === 'Seasonal packer');
  r = await buyer('POST', `/api/jobs/${later.id}`, { pay: '$17/hr' });
  assert.equal(r.data.open.find((x: any) => x.id === later.id).closesOn, '2099-12-31', 'kept when other fields change');
  const jobs = createJobs({ db: cfg });
  assert.ok(jobs.expire() >= 1);
  r = (await buyer('GET', path)).data;
  assert.equal(r.done.find((x: any) => x.id === old.id).status, 'closed');
  assert.ok(r.open.some((x: any) => x.id === later.id));
  assert.equal(query<string>(cfg, `SELECT to_json(updated_by) FROM job_openings WHERE id = '${old.id}';`), 'system:jobs');
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'job_openings' AND actor = 'system:jobs';`) >= 1, 'audited');
  r = await buyer('POST', `/api/jobs/${later.id}`, { closes_on: '' });
  assert.equal(r.data.open.find((x: any) => x.id === later.id).closesOn, null, 'cleared');
  await buyer('POST', `/api/jobs/${later.id}`, { status: 'closed' });
});

test('approval reminders: one follow-up per waiting round when the post goes out within a day, or after 2 days', async () => {
  const mail: Mail[] = [];
  const social = createSocial({ db: cfg, connections: createConnections({ db: cfg, secrets, google: createGoogle({ fetchFn: fakeMeta }), meta,
    metaApp: { clientId: 'ordix-meta-app', clientSecret: 'ordix-meta-secret' }, publicUrl: 'https://app.ordixit.com' }), meta, mediaDir, publicUrl: 'https://app.ordixit.com',
    mailer: { enabled: true, async send(m) { mail.push(m); } } });
  await social.notify(); mail.length = 0;
  await owner('POST', '/api/agency/live-actions', { mode: 'approve_first' });
  const d = (await buyer('POST', `/api/clients/${echelon}/posts`, { page_id: '222', networks: ['facebook'], message: 'Open interviews Friday', scheduled_at: later() })).data;
  assert.equal((await buyer('POST', `/api/posts/${d.id}/submit`, {})).data.waiting, true);
  await owner('POST', '/api/agency/live-actions', { mode: 'immediate' });
  await social.notify();
  assert.equal(mail.length, 1); assert.match(mail[0].subject, /waiting for your approval/);
  assert.equal(await social.notify(), 0, 'too soon, and not due within a day');
  psql(cfg, `UPDATE social_posts SET approval_notified_at = now() - interval '5 hours', scheduled_at = now() + interval '3 hours 10 minutes' WHERE id = '${d.id}';`);
  assert.equal(await social.notify(), 1);
  assert.equal(mail[1].subject, 'Reminder: Echelon Staffing Solutions: 1 post still waiting for your approval');
  assert.match(mail[1].text, /Open interviews Friday \(goes out in 3 hours\)/);
  assert.equal(await social.notify(), 0, 'one reminder per round');
  psql(cfg, `UPDATE social_posts SET status = 'draft' WHERE id = '${d.id}'; UPDATE social_posts SET status = 'waiting_approval' WHERE id = '${d.id}';
    UPDATE social_posts SET approval_notified_at = now() - interval '49 hours', scheduled_at = now() - interval '3 hours' WHERE id = '${d.id}';`);
  assert.equal(await social.notify(), 1, 'sent back for approval: a new round');
  assert.match(mail.at(-1)!.text, /was due 3 hours ago; it goes out once approved/);
});

test('lead assignment: to a teammate with Ads edit, who gets an email with their own link; cleared with an empty value', async () => {
  const lid = query<string>(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, phone, submitted_at) SELECT agency_id, id, 'as-1', 'Apply', 'Jo Rivera', '602-555-0199', now()
    FROM clients WHERE id = '${echelon}' RETURNING to_json(id);`);
  const list = (await owner('GET', `/api/clients/${echelon}/leads`)).data;
  assert.ok(list.team.some((t: any) => t.email === 'max@ordix.example'));
  assert.equal(list.me, 'owner@ordix.example');
  assert.equal((await owner('POST', `/api/leads/${lid}`, { assignedTo: 'kim@copperline.example' })).status, 400, 'not on this client');
  mailOn = true; const n = sent.length;
  try {
    assert.equal((await owner('POST', `/api/leads/${lid}`, { assignedTo: 'MAX@ordix.example' })).status, 200);
    const mine = sent.slice(n).filter(x => x.to === 'max@ordix.example');
    assert.equal(mine.length, 1);
    assert.equal(mine[0].subject, 'Echelon Staffing Solutions: Jo Rivera was assigned to you');
    assert.match(mine[0].text, /https:\/\/app\.ordixit\.com\/lead-link\/[A-Za-z0-9_-]{43}/);
    await owner('POST', `/api/leads/${lid}`, { assignedTo: 'max@ordix.example', note: 'Prefers mornings' });
    assert.equal(sent.slice(n).length, 1, 'no second email when unchanged');
  } finally { mailOn = false; }
  let row = (await buyer('GET', `/api/clients/${echelon}/leads`)).data.leads.find((x: any) => x.id === lid);
  assert.equal(row.assignedTo, 'max@ordix.example');
  await buyer('POST', `/api/leads/${lid}`, { assignedTo: '' });
  row = (await buyer('GET', `/api/clients/${echelon}/leads`)).data.leads.find((x: any) => x.id === lid);
  assert.equal(row.assignedTo, null);
  assert.equal((await other('POST', `/api/leads/${lid}`, { assignedTo: '' })).status, 404);
});

test('lead rotation: new leads are assigned in turn to the chosen teammates, each emailed; people without access are skipped', async () => {
  const { createLeads } = await import('../src/leads.ts');
  const path = `/api/clients/${echelon}/lead-rotation`;
  assert.equal((await owner('POST', path, { enabled: true, members: [] })).status, 400);
  assert.equal((await owner('POST', path, { enabled: true, members: ['kim@copperline.example'] })).status, 400);
  const r = await owner('POST', path, { enabled: true, members: ['owner@ordix.example', 'MAX@ordix.example'] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.rotation.members, ['owner@ordix.example', 'max@ordix.example']);
  const mails: any[] = [];
  const leads = createLeads({ db: cfg, connections: { accessToken: async () => 't' }, meta: {} as any, publicUrl: 'https://app.example',
    mailer: { enabled: true, async send(m: any) { mails.push(m); } } as any });
  const mk = (n: number) => query<{ id: string; at: string }[]>(cfg, `WITH i AS (INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, submitted_at)
    SELECT agency_id, id, 'rot-' || g || '-' || :'n', 'Apply', 'R ' || g, now() - (g || ' minutes')::interval FROM clients, generate_series(1, :'n'::int) g WHERE id = '${echelon}' RETURNING id, submitted_at)
    SELECT json_agg(json_build_object('id', id, 'at', submitted_at)) FROM i;`.replace(/:'n'::int/g, String(n)).replace(/:'n'/g, `'${n}'`));
  assert.equal(await leads.rotate(echelon, mk(3)), 3);
  const who = () => query<string[]>(cfg, `SELECT json_agg(assigned_to ORDER BY submitted_at) FROM ad_leads WHERE ext_id LIKE 'rot-%';`);
  assert.deepEqual(who(), ['owner@ordix.example', 'max@ordix.example', 'owner@ordix.example'], 'oldest first, in turn');
  assert.equal(mails.length, 3); assert.match(mails[1].text, /The lead rotation assigned you a lead/);
  assert.equal(await leads.rotate(echelon, mk(1)), 1);
  assert.equal(query<string>(cfg, `SELECT to_json(assigned_to) FROM ad_leads WHERE ext_id = 'rot-1-1';`), 'max@ordix.example', 'continues where it left off');
  await owner('POST', path, { enabled: false, members: ['owner@ordix.example'] });
  assert.equal(await leads.rotate(echelon, mk(2)), 0, 'off');
  assert.equal((await buyer('GET', path)).data.rotation.enabled, false);
});

test('daily reminder with assigned leads: each person gets their own plus the unassigned ones; nothing to remind, no email', async () => {
  const { createLeads } = await import('../src/leads.ts');
  const c8 = (await owner('POST', '/api/clients', { name: 'Assigned Nudge Staffing' })).data.id;
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, status, submitted_at, assigned_to) SELECT agency_id, id, x.e, 'Apply', x.n, 'new', now() - interval '50 hours', x.a
    FROM clients, (VALUES ('an1', 'Max Lead', 'max@ordix.example'), ('an2', 'Owner Lead', 'owner@ordix.example'), ('an3', 'Open Lead', NULL), ('an4', 'Gone Lead', 'left@nowhere.example')) x(e, n, a)
    WHERE id = '${c8}'; SELECT 'null'::json;`);
  const mails: any[] = []; const clock = new Date(); clock.setUTCHours(15, 0, 0, 0);
  const leads = createLeads({ db: cfg, connections: { accessToken: async () => 't' }, meta: {} as any, publicUrl: 'https://app.example',
    mailer: { enabled: true, async send(m: any) { mails.push(m); } } as any, now: () => clock });
  await leads.nudge();
  const to = (e: string) => mails.find(m => m.to === e && m.subject.startsWith('Assigned Nudge Staffing'));
  const max = to('max@ordix.example'), own = to('owner@ordix.example');
  assert.equal(max.subject, 'Assigned Nudge Staffing: 3 leads still waiting for a reply');
  assert.match(max.text, /Max Lead/); assert.match(max.text, /Open Lead/); assert.match(max.text, /Gone Lead/); assert.doesNotMatch(max.text, /Owner Lead/);
  assert.match(own.text, /Owner Lead/); assert.doesNotMatch(own.text, /Max Lead/);
  query(cfg, `UPDATE ad_leads SET assigned_to = 'max@ordix.example' WHERE ext_id IN ('an3', 'an4'); UPDATE ad_leads SET status = 'contacted' WHERE ext_id = 'an2';
    DELETE FROM ad_lead_nudges WHERE client_id = '${c8}'; SELECT 'null'::json;`);
  mails.length = 0;
  await leads.nudge();
  assert.ok(to('max@ordix.example'));
  assert.equal(to('owner@ordix.example'), undefined, 'nothing of theirs waiting');
});

test('lead team stats: per assignee over 30 days, unassigned last; CSV has an Assigned to column', async () => {
  const c9 = (await owner('POST', '/api/clients', { name: 'Team Stats Staffing' })).data.id;
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, status, submitted_at, contacted_at, assigned_to) SELECT agency_id, id, x.e, 'Apply', x.e, x.s, now() - interval '3 hours',
      CASE WHEN x.m IS NULL THEN NULL ELSE now() - interval '3 hours' + (x.m || ' minutes')::interval END, x.a
    FROM clients, (VALUES ('ts1', 'qualified', 20, 'max@ordix.example'), ('ts2', 'contacted', 40, 'max@ordix.example'), ('ts3', 'new', NULL, 'max@ordix.example'),
      ('ts4', 'new', NULL, NULL), ('ts5', 'contacted', 10, 'owner@ordix.example')) x(e, s, m, a) WHERE id = '${c9}'; SELECT 'null'::json;`);
  assert.equal((await other('GET', `/api/clients/${c9}/leads/team`)).status, 403);
  const r = await buyer('GET', `/api/clients/${c9}/leads/team`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.rows.map((x: any) => [x.email, x.leads, x.reached, x.qualified, x.waiting, x.medianMinutes]),
    [['max@ordix.example', 3, 2, 1, 1, 30], ['owner@ordix.example', 1, 1, 0, 0, 10], [null, 1, 0, 0, 1, null]]);
  assert.equal(r.data.rows[0].name, 'Max Buyer');
  const csv = await owner('GET', `/api/clients/${c9}/leads/csv`);
  assert.match(csv.data, /"Note","Assigned to","Form"/);
});

test('lead sources: Facebook, Instagram and website sources over 90 days, with reached, qualified and won', async () => {
  const c = (await owner('POST', '/api/clients', { name: 'Lead Sources Staffing' })).data.id;
  query(cfg, `INSERT INTO ad_leads (agency_id, client_id, source, ext_id, form_name, platform, status, submitted_at) SELECT agency_id, id, x.src, x.e, 'Apply', x.p, x.s, now() - (x.d || ' days')::interval
    FROM clients, (VALUES ('meta', 'ls1', 'fb', 'qualified', 1), ('meta', 'ls2', 'fb', 'new', 2), ('meta', 'ls3', 'ig', 'won', 3), ('web', 'ls4', 'Google', 'contacted', 4),
      ('web', 'ls5', 'google', 'qualified', 5), ('web', 'ls6', '', 'new', 6), ('meta', 'ls7', 'fb', 'won', 120)) x(src, e, p, s, d) WHERE id = '${c}'; SELECT 'null'::json;`);
  assert.equal((await other('GET', `/api/clients/${c}/leads/sources`)).status, 403);
  const r = await buyer('GET', `/api/clients/${c}/leads/sources`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.rows.map((x: any) => [x.source, x.platform, x.leads, x.reached, x.qualified, x.won]),
    [['meta', 'facebook', 2, 1, 1, 0], ['web', 'google', 2, 2, 1, 0], ['meta', 'instagram', 1, 1, 1, 1], ['web', '', 1, 0, 0, 0]]);
});

test('comment response stats: last 30 days, answered share, median time to first reply, replies per person; hidden left out', async () => {
  const c = (await owner('POST', '/api/clients', { name: 'Reply Stats Staffing' })).data.id;
  query(cfg, `WITH p AS (INSERT INTO social_posts (agency_id, client_id, networks, message, status, published_at, created_by) SELECT agency_id, id, '{facebook}', 'Hiring', 'published', now() - interval '50 days', 'owner@ordix.example' FROM clients WHERE id = '${c}' RETURNING id, agency_id, client_id),
    k AS (INSERT INTO social_comments (post_id, network, agency_id, client_id, ext_id, author, body, commented_at, done_at, done_by, hidden_at)
      SELECT p.id, 'facebook', p.agency_id, p.client_id, x.e, 'Pat', 'Hi', now() - (x.h || ' hours')::interval, CASE WHEN x.done THEN now() END, CASE WHEN x.done THEN 'max@ordix.example' END, CASE WHEN x.hid THEN now() END
      FROM p, (VALUES ('rs1', 3, false, false), ('rs2', 2, false, false), ('rs3', 5, true, false), ('rs4', 1, false, false), ('rs5', 4, false, true), ('rs6', 960, false, false)) x(e, h, done, hid) RETURNING id, ext_id, commented_at, agency_id, client_id)
    INSERT INTO social_replies (comment_id, agency_id, client_id, body, sent_by, sent_at)
      SELECT k.id, k.agency_id, k.client_id, 'Thanks', x.by, k.commented_at + (x.m || ' minutes')::interval FROM k JOIN (VALUES ('rs1', 'owner@ordix.example', 60), ('rs1', 'max@ordix.example', 90), ('rs2', 'max@ordix.example', 20), ('rs5', 'max@ordix.example', 5), ('rs6', 'max@ordix.example', 5)) x(e, by, m) ON x.e = k.ext_id;
    SELECT 'null'::json;`);
  const r = await owner('GET', `/api/clients/${c}/social-comments`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.stats, { comments: 4, answered: 3, replied: 2, medianMinutes: 40, byPerson: [{ by: 'max@ordix.example', replies: 2 }, { by: 'owner@ordix.example', replies: 1 }] });
});

test('comment reminders: once a day, comments unanswered over a day, to people with social edit; answered, handled, hidden and fresh ones left out', async () => {
  const { createSocial } = await import('../src/social.ts');
  const c = (await owner('POST', '/api/clients', { name: 'Comment Nudge Staffing' })).data.id;
  query(cfg, `WITH p AS (INSERT INTO social_posts (agency_id, client_id, networks, message, status, published_at, created_by) SELECT agency_id, id, '{facebook}', 'Hiring', 'published', now() - interval '5 days', 'owner@ordix.example' FROM clients WHERE id = '${c}' RETURNING id, agency_id, client_id),
    k AS (INSERT INTO social_comments (post_id, network, agency_id, client_id, ext_id, author, body, commented_at, done_at, hidden_at)
      SELECT p.id, x.n, p.agency_id, p.client_id, x.e, x.a, x.b, now() - (x.h || ' hours')::interval, CASE WHEN x.done THEN now() END, CASE WHEN x.hid THEN now() END
      FROM p, (VALUES ('cn1', 'facebook', 'Ann', 'Are you hiring drivers?', 30, false, false), ('cn2', 'instagram', 'Ben', 'Pay rate?', 50, false, false), ('cn3', 'facebook', 'Cy', 'Answered', 40, false, false),
                      ('cn4', 'facebook', 'Di', 'Handled', 40, true, false), ('cn5', 'facebook', 'Ed', 'Spam', 40, false, true), ('cn6', 'facebook', 'Fay', 'Too fresh', 3, false, false), ('cn7', 'facebook', 'Gil', 'Too old', 400, false, false)) x(e, n, a, b, h, done, hid) RETURNING id, ext_id, agency_id, client_id)
    INSERT INTO social_replies (comment_id, agency_id, client_id, body, sent_by) SELECT id, agency_id, client_id, 'Yes', 'owner@ordix.example' FROM k WHERE ext_id = 'cn3';
    SELECT 'null'::json;`);
  const mails: any[] = []; const clock = new Date(); if (clock.getUTCHours() < 14) clock.setUTCHours(14, 30, 0, 0);   // at most 14.5 h ahead of the inserts
  const make = (at: Date) => createSocial({ db: cfg, connections: {} as any, meta: {} as any, mediaDir: '/tmp', publicUrl: 'https://app.example', now: () => at,
    mailer: { enabled: true, async send(m: any) { mails.push(m); } } as any });
  const early = new Date(clock); early.setUTCHours(9);
  assert.equal(await make(early).commentNudge(), 0, 'not before 14:00 UTC');
  await make(clock).commentNudge();
  const mine = mails.filter(m => m.subject.startsWith('Comment Nudge Staffing'));
  assert.ok(mine.some(m => m.to === 'owner@ordix.example'), JSON.stringify(mine.map(m => m.to)));
  assert.equal(mine[0].subject, 'Comment Nudge Staffing: 2 comments waiting for an answer');
  assert.match(mine[0].text, /Ann on Facebook, 1 day ago: "Are you hiring drivers\?"/);
  assert.match(mine[0].text, /Ben on Instagram, 2 days ago: "Pay rate\?"/);
  assert.doesNotMatch(mine[0].text, /Answered|Handled|Spam|Too fresh|Too old/);
  assert.match(mine[0].text, new RegExp(`client=${c}&tab=social`));
  const n = mails.length;
  await make(clock).commentNudge();
  assert.equal(mails.length, n, 'once a day per client');
});

test('hiding comments: from the inbox (Facebook is_hidden, Instagram hide), and automatically for blocked words', async () => {
  const d = (await owner('GET', `/api/clients/${echelon}/social-comments`)).data;
  const fb = d.items.find((c: any) => c.network === 'facebook'), ig = d.items.find((c: any) => c.network === 'instagram');
  const n0 = posts.length;
  assert.equal((await other('POST', `/api/social-comments/${fb.id}/hide`, {})).status, 404);
  assert.equal((await owner('POST', `/api/social-comments/${fb.id}/hide`, {})).status, 200);
  assert.equal((await owner('POST', `/api/social-comments/${ig.id}/hide`, {})).status, 200);
  assert.deepEqual(posts.slice(n0).map(x => [x.path, x.body.get('is_hidden'), x.body.get('hide')]), [['c-fb-1', 'true', null], ['c-ig-1', null, 'true']]);
  let row = (await owner('GET', `/api/clients/${echelon}/social-comments`)).data.items.find((c: any) => c.id === fb.id);
  assert.equal(row.hiddenBy, 'owner@ordix.example'); assert.ok(row.doneAt);
  assert.equal((await owner('POST', `/api/social-comments/${fb.id}/unhide`, {})).status, 200);
  assert.equal(posts.at(-1)!.body.get('is_hidden'), 'false');
  row = (await owner('GET', `/api/clients/${echelon}/social-comments`)).data.items.find((c: any) => c.id === fb.id);
  assert.equal(row.hiddenAt, null);
  // Blocked words: a new spam comment is hidden; a word inside another word isn't a match.
  query(cfg, `INSERT INTO social_comments (post_id, network, agency_id, client_id, ext_id, author, body, commented_at, screened)
    SELECT c.post_id, 'facebook', c.agency_id, c.client_id, x.e, 'Spammer', x.b, now(), false FROM social_comments c,
      (VALUES ('c-bad-1', 'Get FREE crypto now!!'), ('c-bad-2', 'My cryptography class loved this')) x(e, b) WHERE c.id = '${fb.id}'; SELECT 'null'::json;`);
  assert.equal((await buyer('POST', `/api/clients/${echelon}/comment-filter`, { enabled: true, words: [] })).status, 400);
  assert.equal((await other('POST', `/api/clients/${echelon}/comment-filter`, { enabled: true, words: ['crypto'] })).status, 403);
  const n1 = posts.length;
  const r = await buyer('POST', `/api/clients/${echelon}/comment-filter`, { enabled: true, words: 'Crypto, onlyfans' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.hidden, 1);
  assert.deepEqual(posts.slice(n1).map(x => x.path), ['c-bad-1']);
  const items = (await owner('GET', `/api/clients/${echelon}/social-comments`)).data;
  assert.equal(items.items.find((c: any) => c.body.startsWith('Get FREE')).hiddenBy, 'system:comment-filter');
  assert.equal(items.items.find((c: any) => c.body.startsWith('My crypto')).hiddenAt, null);
  assert.deepEqual(items.filter, { enabled: true, words: ['crypto', 'onlyfans'] });
});

test('won leads: a status that counts as reached and qualified, with wins and cost per win', async () => {
  const { campaignQuality, weeklyCost } = await import('../src/leads.ts');
  const rows = campaignQuality([{ name: 'Forklift', spend: 300 }], [{ campaign: 'Forklift', status: 'won' }, { campaign: 'Forklift', status: 'qualified' }, { campaign: 'Forklift', status: 'new' }]);
  assert.deepEqual([rows[0].reached, rows[0].qualified, rows[0].won, rows[0].costPerQualified, rows[0].costPerWin], [2, 2, 1, 150, 300]);
  const wk = weeklyCost([{ weekEnding: '2026-12-07', spend: 200 }], [{ day: '2026-12-05', status: 'won' }, { day: '2026-12-06', status: 'won' }]);
  assert.deepEqual([wk[0].qualified, wk[0].won, wk[0].costPerWin], [2, 2, 100]);
  const c10 = (await owner('POST', '/api/clients', { name: 'Won Staffing' })).data.id;
  const lid = query<string>(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, form_name, name, submitted_at) SELECT agency_id, id, 'won-1', 'Apply', 'Win Lee', now() - interval '1 hour'
    FROM clients WHERE id = '${c10}' RETURNING to_json(id);`);
  assert.equal((await buyer('POST', `/api/leads/${lid}`, { status: 'won' })).status, 200);
  assert.ok(query<string>(cfg, `SELECT to_json(contacted_at) FROM ad_leads WHERE id = '${lid}';`), 'won counts as reached');
  const list = (await owner('GET', `/api/clients/${c10}/leads`)).data;
  assert.equal(list.counts.won, 1);
  query(cfg, `UPDATE ad_leads SET assigned_to = 'max@ordix.example' WHERE id = '${lid}'; SELECT 'null'::json;`);
  const t = (await owner('GET', `/api/clients/${c10}/leads/team`)).data.rows[0];
  assert.deepEqual([t.reached, t.qualified, t.won], [1, 1, 1]);
  assert.equal((await buyer('POST', `/api/leads/${lid}`, { status: 'hired' })).status, 400);
});

test('website lead forms: a form post becomes a lead with the usual emails; bots, empty forms and old addresses refused', async () => {
  const c11 = (await owner('POST', '/api/clients', { name: 'Web Form Staffing' })).data.id;
  assert.equal((await other('POST', `/api/clients/${c11}/lead-web-form`, {})).status, 403);
  assert.equal((await buyer('POST', `/api/clients/${c11}/lead-web-form`, { thanksUrl: 'http://x.example' })).status, 400);
  const w = (await buyer('POST', `/api/clients/${c11}/lead-web-form`, { enabled: true })).data;
  assert.match(w.form.url, /\/lead-form\/[A-Za-z0-9_-]{43}$/);
  const path = new URL(w.form.url).pathname;
  const send = (f: Record<string, string>) => fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(f).toString() });
  mailOn = true; const n = sent.length;
  try {
    const r = await send({ name: 'Pat Web', email: 'pat@example.com', phone: '602-555-0111', 'Which shift?': 'Nights', utm_campaign: 'Spring hiring', form: 'Apply page' });
    assert.equal(r.status, 200); assert.match(await r.text(), /Thank you/);
    assert.ok(sent.slice(n).some(x => /Web Form Staffing/.test(x.subject)), 'the team is emailed');
  } finally { mailOn = false; }
  const lead = (await owner('GET', `/api/clients/${c11}/leads`)).data.leads[0];
  assert.deepEqual([lead.name, lead.email, lead.phone, lead.formName, lead.campaign], ['Pat Web', 'pat@example.com', '602-555-0111', 'Apply page', 'Spring hiring']);
  assert.deepEqual(lead.answers.find((a: any) => a.name === 'which_shift?'), { name: 'which_shift?', value: 'Nights' });
  assert.equal((await send({ name: 'Bot', website: 'http://spam.example' })).status, 200);
  assert.equal((await send({ message: 'hello' })).status, 400);
  assert.equal((await owner('GET', `/api/clients/${c11}/leads`)).data.leads.length, 1, 'bot and empty form dropped');
  await buyer('POST', `/api/clients/${c11}/lead-web-form`, { enabled: true, thanksUrl: 'https://webform.example/thanks' });
  const r2 = await send({ name: 'Lee Web', email: 'lee@example.com' });
  assert.deepEqual([r2.status, r2.headers.get('location')], [303, 'https://webform.example/thanks']);
  const w2 = (await buyer('POST', `/api/clients/${c11}/lead-web-form`, { enabled: true, newAddress: true })).data;
  assert.notEqual(w2.form.url, w.form.url);
  assert.equal((await send({ name: 'Old Address', email: 'o@example.com' })).status, 404);
  assert.equal((await owner('GET', `/api/clients/${c11}/lead-web-form`)).data.leads30, 2);
});
