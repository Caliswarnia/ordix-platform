// AI studio against simulated Claude, ChatGPT and Gemini APIs: the agency's Claude key as the fallback, a client's
// own key (checked, secret store only), pages cleaned of scripts and forms, publishing at /p/<name> under the
// live-actions setting (sandboxed, edits not live until republished, taken down with site edit), social posts to
// the Social tab, AI images, and access limits (roles, other agencies).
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
import { createStudioAi, cleanHtml } from '../src/studio.ts';
import { issueTemporaryPassword, totp, fromBase32 } from '../src/auth.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const { cfg, drop } = freshDb('studio');
let server: Server, base = '';
const CLAUDE_KEY = 'sk-ant-api03-' + 'c'.repeat(40), OPENAI_KEY = 'sk-proj-' + 'o'.repeat(40), GEMINI_KEY = 'AIza' + 'g'.repeat(35);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString('base64');
const PAGE = `Here you go:\n\`\`\`html\n<!DOCTYPE html><html><head><title>Staffing in Dallas, Fast</title><script>steal()</script></head>
<body onload="x()"><h1>Hire this week</h1><a href="javascript:alert(1)">Bad</a><form action="https://evil.example"><input name="q"></form>
<a class="btn" href="https://echelonstaffingsolutions.com/contact">Call [phone number]</a><iframe src="https://evil.example"></iframe></body></html>\n\`\`\`\nEnjoy!`;
const calls: { url: string; headers: Headers; body: any }[] = [];
const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'content-type': 'application/json' } });

const fakeAi = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input), headers = new Headers(init?.headers as HeadersInit), body = init?.body ? JSON.parse(String(init.body)) : null;
  calls.push({ url, headers, body });
  if (url.startsWith('https://api.anthropic.com/')) {
    if (headers.get('x-api-key') !== CLAUDE_KEY && headers.get('authorization') !== `Bearer ${CLAUDE_KEY}`) return json({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 401);
    if (url.includes('/v1/models/')) return json({ id: url.split('/').pop(), type: 'model', display_name: 'Claude', created_at: '2026-01-01T00:00:00Z' });
    return json({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn', stop_sequence: null,
      content: [{ type: 'text', text: PAGE }], usage: { input_tokens: 900, output_tokens: 2500 } });
  }
  if (url.startsWith('https://api.openai.com/')) {
    if (headers.get('authorization') !== `Bearer ${OPENAI_KEY}`) return json({ error: { message: 'Incorrect API key provided' } }, 401);
    if (url.includes('/v1/models/')) return url.endsWith('/nope') ? json({ error: { message: 'model not found' } }, 404) : json({ id: url.split('/').pop(), object: 'model' });
    if (url.endsWith('/v1/images/generations')) return json({ data: [{ b64_json: PNG }] });
    if (String(body?.instructions ?? '').includes('"alts"')) return json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ alts: ['Two  forklift drivers loading pallets in a bright warehouse.', 'A hiring banner reading "Start Monday".'] }) }] }], usage: { input_tokens: 2000, output_tokens: 40 } });
    if (String(body?.instructions ?? '').includes('{"texts":')) return json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ texts: { x: 'Forklift drivers wanted in Dallas. Apply today!', linkedin: 'We are hiring forklift drivers in Dallas. Day and night shifts, weekly pay. Apply today.', bluesky: 'y'.repeat(400) } }) }] }], usage: { input_tokens: 80, output_tokens: 60 } });
    if (String(body?.instructions ?? '').includes('"options"')) return json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ options: ['Staff by Monday.', 'Need help fast? We fill shifts.', 'Temp staff, this week.'] }) }] }], usage: { input_tokens: 50, output_tokens: 30 } });
    const posts = { posts: [{ text: 'Need warehouse staff by Monday? We fill shifts fast.' }, { text: 'Dallas employers: reliable temp staff, ready this week.' }, { text: 'x'.repeat(270) }] };
    return json({ output: [{ type: 'message', content: [{ type: 'output_text', text: '```json\n' + JSON.stringify(posts) + '\n```' }] }], usage: { input_tokens: 300, output_tokens: 120 } });
  }
  if (url.startsWith('https://generativelanguage.googleapis.com/')) {
    if (headers.get('x-goog-api-key') !== GEMINI_KEY) return json({ error: { message: 'API key not valid. Please pass a valid API key.' } }, 400);
    if (!url.includes(':generateContent')) return json({ name: 'models/x' });
    return json({ candidates: [{ content: { parts: [{ text: '<!DOCTYPE html><html><head><title>About us</title></head><body><h1>About</h1></body></html>' }] } }],
      usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 400 } });
  }
  return json({ error: 'unexpected' }, 500);
}) as typeof fetch;

function client() {
  let cookie = '';
  return async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-requested-with': 'ordix', cookie }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    return { status: r.status, headers: r.headers, data: (r.headers.get('content-type') ?? '').includes('json') ? await r.json() as any : await r.text() as any };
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

let owner: ReturnType<typeof client>, seo: ReturnType<typeof client>, viewer: ReturnType<typeof client>, other: ReturnType<typeof client>;
let echelon = '', health = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64)),
    mediaDir: mkdtempSync(join(tmpdir(), 'ordix-media-')), publicUrl: 'https://app.ordixit.com', studioAi: createStudioAi(fakeAi) });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
  health = (await owner('POST', '/api/clients', { name: 'Health Offer', domain: 'healthoffer.example' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Sam Seo', email: 'sam@ordix.example', template: 'seo_specialist' });          // site edit, no social
  await owner('POST', '/api/team', { fullName: 'Vic Viewer', email: 'vic@echelon.example', template: 'client_viewer', clientId: echelon });
  seo = await onboard('sam@ordix.example');
  viewer = await onboard('vic@echelon.example');
});
after(() => { server.close(); drop(); });

test('cleaning removes scripts, handlers, forms, frames and javascript: links', () => {
  const h = cleanHtml(PAGE);
  assert.match(h, /^<!DOCTYPE html>/);
  assert.match(h, /<\/html>$/);
  for (const bad of [/<script/i, /onload/i, /javascript:/i, /<form/i, /<input/i, /<iframe/i, /Enjoy/]) assert.doesNotMatch(h, bad);
  assert.match(h, /href="https:\/\/echelonstaffingsolutions.com\/contact"/);
  assert.doesNotMatch(cleanHtml('<html><body><scr<script>ipt>x()</script></body></html>'), /<script/i);
});

test('with no key anywhere it says what to do; the agency’s Claude key (Ask Ordix) is the fallback', async () => {
  let r = await owner('POST', `/api/clients/${echelon}/studio/generate`, { kind: 'landing_page', brief: 'Warehouse temp staff for Dallas employers this week' });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /Ask Ordix/);
  assert.equal((await owner('POST', '/api/assistant/key', { key: CLAUDE_KEY })).status, 200);
  const o = (await owner('GET', `/api/clients/${echelon}/studio`)).data;
  assert.equal(o.ai, null); assert.equal(o.fallback, true);

  r = await owner('POST', `/api/clients/${echelon}/studio/generate`, { kind: 'landing_page', brief: 'Warehouse temp staff for Dallas employers this week', linkUrl: 'https://echelonstaffingsolutions.com/contact' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.provider, 'anthropic'); assert.equal(r.data.own, false);
  const sent = calls.find(c => c.url === 'https://api.anthropic.com/v1/messages')!;
  assert.ok(sent.headers.get('x-api-key') === CLAUDE_KEY || sent.headers.get('authorization') === `Bearer ${CLAUDE_KEY}`);
  assert.match(sent.body.messages[0].content, /Echelon Staffing Solutions/);
  assert.match(sent.body.messages[0].content, /echelonstaffingsolutions.com\/contact/);
  assert.match(sent.body.system, /Never invent facts/);
  const page = (await owner('GET', `/api/clients/${echelon}/studio`)).data.drafts[0];
  assert.equal(page.title, 'Staffing in Dallas, Fast');
  assert.equal(page.status, 'draft');
  const pv = await owner('GET', `/studio/preview/${page.id}`);
  assert.equal(pv.status, 200);
  assert.doesNotMatch(pv.data, /<script|onload|<form|<iframe/i);
  assert.match(pv.headers.get('content-security-policy') ?? '', /^sandbox /);
  assert.match((await owner('GET', `/studio/preview/${page.id}?download=1`)).headers.get('content-disposition') ?? '', /Staffing-in-Dallas-Fast\.html/);
  assert.equal((await client()('GET', `/studio/preview/${page.id}`)).status, 401, 'preview needs a signed-in person');
});

test('a client’s own key: checked with the provider, kept out of the database and audit log', async () => {
  let r = await viewer('POST', `/api/clients/${echelon}/studio/ai`, { provider: 'openai', key: OPENAI_KEY });
  assert.equal(r.status, 403, 'client viewers can’t connect');
  r = await owner('POST', `/api/clients/${echelon}/studio/ai`, { provider: 'openai', key: 'sk-proj-' + 'z'.repeat(40) });
  assert.match(r.data.error, /ChatGPT rejected the API key/);
  r = await owner('POST', `/api/clients/${echelon}/studio/ai`, { provider: 'openai', model: 'nope', key: OPENAI_KEY });
  assert.match(r.data.error, /model/);
  r = await owner('POST', `/api/clients/${echelon}/studio/ai`, { provider: 'openai', key: OPENAI_KEY });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data, { provider: 'openai', model: 'gpt-5', imageModel: 'gpt-image-1' });
  const dump = query<string>(cfg, `SELECT to_json(coalesce((SELECT string_agg(after::text, '') FROM audit_log), '') || (SELECT string_agg(to_jsonb(c)::text, '') FROM client_ai c));`);
  assert.ok(!dump.includes(OPENAI_KEY));
  r = await owner('POST', `/api/clients/${health}/studio/ai`, { provider: 'gemini', key: GEMINI_KEY });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.imageModel, 'gemini-2.5-flash-image');
});

test('social posts: three options from the client’s AI, an AI image, then a Social draft', async () => {
  let r = await seo('POST', `/api/clients/${echelon}/studio/generate`, { kind: 'social_post', brief: 'Promote our same-week warehouse staffing', networks: ['facebook'] });
  assert.equal(r.status, 403, 'social edit is needed for posts');
  r = await owner('POST', `/api/clients/${echelon}/studio/generate`, { kind: 'social_post', brief: 'Promote our same-week warehouse staffing', networks: ['facebook', 'x'], linkUrl: 'https://echelonstaffingsolutions.com' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.ids.length, 3); assert.equal(r.data.provider, 'openai'); assert.equal(r.data.own, true);
  assert.match(calls.at(-1)!.body.instructions, /240 characters/);

  const img = await owner('POST', `/api/studio/${r.data.ids[0]}/image`, {});
  assert.equal(img.status, 200, JSON.stringify(img.data));
  assert.match(img.data.imageUrl, /\/media\/[0-9a-f]{32}\.png$/);
  assert.equal(calls.at(-1)!.body.model, 'gpt-image-1');
  assert.equal((await fetch(img.data.imageUrl.replace(/^https?:\/\/[^/]+/, base))).status, 200);

  const sent = await owner('POST', `/api/studio/${r.data.ids[0]}/to-social`, {});
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.equal(sent.data.xTooLong, false);
  const post = (await owner('GET', `/api/clients/${echelon}/posts`)).data.posts.find((p: any) => p.id === sent.data.postId);
  assert.equal(post.status, 'draft');
  assert.deepEqual(post.networks, ['facebook', 'x']);
  assert.equal(post.message, 'Need warehouse staff by Monday? We fill shifts fast.');
  assert.equal(post.image_url, img.data.imageUrl);
  assert.equal((await owner('POST', `/api/studio/${r.data.ids[2]}/to-social`, {})).data.xTooLong, true, 'a post too long for X is flagged');

  const v = (await viewer('GET', `/api/clients/${echelon}/studio`)).data;
  assert.equal(v.pages, false, 'client viewers see posts, not pages');
  assert.ok(v.drafts.every((d: any) => d.kind === 'social_post'));
  assert.equal((await viewer('POST', `/api/studio/${r.data.ids[1]}`, { content: 'changed' })).status, 403);
});

test('AI help in the post editor: options from a brief or a rewrite, nothing stored', async () => {
  const url = `/api/clients/${echelon}/studio/assist`;
  assert.equal((await seo('POST', url, { mode: 'shorter', text: 'Hello there', networks: ['facebook'] })).status, 403, 'social edit is needed');
  assert.match((await owner('POST', url, { mode: 'poem', text: 'x' })).data.error, /what the AI should do/);
  assert.match((await owner('POST', url, { mode: 'write', brief: 'short' })).data.error, /sentence or two/);
  assert.match((await owner('POST', url, { mode: 'friendlier', text: '  ' })).data.error, /Write some text first/);
  const before1 = query<number>(cfg, `SELECT count(*) FROM studio_drafts;`);
  const r = await owner('POST', url, { mode: 'shorter', text: 'We have warehouse staff ready to start Monday in Dallas.', networks: ['x', 'linkedin'] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.options, ['Staff by Monday.', 'Need help fast? We fill shifts.', 'Temp staff, this week.']);
  const sent = calls.at(-1)!.body;
  assert.match(sent.instructions, /clearly shorter/); assert.match(sent.instructions, /240 characters/); assert.match(sent.instructions, /X, Linkedin/);
  assert.match(sent.input, /Post:\nWe have warehouse staff ready/); assert.match(sent.input, /Business: Echelon/);
  const w = await owner('POST', url, { mode: 'write', brief: 'Open house for forklift drivers on Friday', networks: ['facebook'] });
  assert.equal(w.status, 200); assert.match(calls.at(-1)!.body.input, /Brief:\nOpen house/); assert.doesNotMatch(calls.at(-1)!.body.instructions, /240/);
  assert.equal(query<number>(cfg, `SELECT count(*) FROM studio_drafts;`), before1, 'nothing is stored');
});

test('image descriptions from the client’s AI: it sees the client’s own images, and only those', async () => {
  const url = `/api/clients/${echelon}/alt-text`;
  const up = async () => (await owner('POST', `/api/clients/${echelon}/media`, { data: `data:image/png;base64,${PNG}`, name: 'a.png' })).data.url as string;
  const a = await up(), b = await up();
  assert.equal((await seo('POST', url, { images: [a] })).status, 403, 'social edit is needed');
  assert.match((await owner('POST', url, { images: [] })).data.error, /Add an image first/);
  assert.match((await owner('POST', url, { images: ['https://cdn.example.com/x.png'] })).data.error, /only images uploaded/);
  const r = await owner('POST', url, { images: [a, b], text: 'We’re hiring forklift drivers in Dallas.' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.alts, ['Two forklift drivers loading pallets in a bright warehouse.', 'A hiring banner reading "Start Monday".']);
  const sent = calls.at(-1)!.body;
  assert.deepEqual(sent.input[0].content.map((c: any) => c.type), ['input_image', 'input_image', 'input_text']);
  assert.equal(sent.input[0].content[0].image_url, `data:image/png;base64,${PNG}`);
  assert.match(sent.input[0].content[2].text, /The post:\nWe’re hiring forklift drivers/);
  assert.match(sent.instructions, /exactly 2 entries/);
  assert.match((await owner('POST', url, { images: [a] })).data.error, /expected form/, 'a count that doesn’t match is refused');
  assert.equal((await other('POST', url, { images: [a] })).status, 403, 'other agencies can’t use it');
});

test('images reach Claude and Gemini in their own formats', async () => {
  const ai = createStudioAi(fakeAi), img = [{ type: 'image/jpeg', base64: PNG }];
  await ai.write('anthropic', CLAUDE_KEY, 'claude-opus-5-5', 'sys', 'Describe', img);
  assert.deepEqual(calls.at(-1)!.body.messages[0].content, [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: PNG } }, { type: 'text', text: 'Describe' }]);
  await ai.write('gemini', GEMINI_KEY, 'gemini-2.5-pro', 'sys', 'Describe', img);
  assert.deepEqual(calls.at(-1)!.body.contents[0].parts, [{ inlineData: { mimeType: 'image/jpeg', data: PNG } }, { text: 'Describe' }]);
  await ai.write('anthropic', CLAUDE_KEY, 'claude-opus-5-5', 'sys', 'Plain');
  assert.equal(calls.at(-1)!.body.messages[0].content, 'Plain', 'text-only requests are unchanged');
});

test('publishing: live at /p/<name>, sandboxed; edits wait for republishing; approve-first; taking down', async () => {
  const page = (await owner('GET', `/api/clients/${echelon}/studio`)).data.drafts.find((d: any) => d.kind === 'landing_page');
  let r = await owner('POST', `/api/studio/${page.id}/publish`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const slug = r.data.slug, path = `/p/${slug}`;
  assert.equal(r.data.url, `https://app.ordixit.com/p/${slug}`);
  let live = await client()('GET', path);
  assert.equal(live.status, 200);
  assert.match(live.data, /Hire this week/);
  assert.match(live.headers.get('content-security-policy') ?? '', /^sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'.*form-action 'none'/);
  assert.equal(live.headers.get('x-robots-tag'), 'noindex');

  assert.equal((await owner('POST', `/api/studio/${page.id}`, { content: '<!DOCTYPE html><html><body><h1>New offer</h1><script>x()</script></body></html>' })).status, 200);
  assert.match((await client()('GET', path)).data, /Hire this week/, 'the live page doesn’t change until published again');
  assert.equal((await owner('GET', `/api/clients/${echelon}/studio`)).data.drafts.find((d: any) => d.id === page.id).changedSincePublish, true);

  await owner('POST', '/api/agency/live-actions', { mode: 'approve_first' });
  try {
    r = await seo('POST', `/api/studio/${page.id}/publish`, {});
    assert.equal(r.status, 403); assert.match(r.data.error, /approve/);
    r = await owner('POST', `/api/studio/${page.id}/publish`, {});
    assert.equal(r.status, 200); assert.equal(r.data.slug, slug, 'republishing keeps the address');
    live = await client()('GET', path);
    assert.match(live.data, /New offer/); assert.doesNotMatch(live.data, /<script/);
    assert.equal((await seo('POST', `/api/studio/${page.id}/unpublish`, {})).status, 200, 'taking a page down needs only site edit');
    assert.equal((await client()('GET', path)).status, 404);
  } finally { await owner('POST', '/api/agency/live-actions', { mode: 'immediate' }); }
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'studio_drafts' AND after ->> 'status' = 'unpublished';`) >= 1);
  assert.equal(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'studio_drafts' AND (after ? 'content' OR after ? 'published_content');`), 0);
});

test('Gemini writes pages; other agencies see nothing; drafts can’t be deleted or published by hand', async () => {
  const r = await owner('POST', `/api/clients/${health}/studio/generate`, { kind: 'site_page', brief: 'An about-us page for the health offer' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.provider, 'gemini');
  assert.equal(calls.at(-1)!.headers.get('x-goog-api-key'), GEMINI_KEY);
  assert.equal((await other('GET', `/api/clients/${health}/studio`)).status, 403);
  assert.equal((await other('POST', `/api/studio/${r.data.ids[0]}/publish`, {})).status, 404);
  assert.equal((await other('GET', `/studio/preview/${r.data.ids[0]}`)).status, 404);
  const mid = query<string>(cfg, `SELECT to_json(m.id) FROM memberships m JOIN people p ON p.id = m.person_id WHERE p.email = 'owner@ordix.example';`);
  assert.throws(() => psql(cfg, `BEGIN; SELECT set_config('app.membership_id', '${mid}', true); SET LOCAL ROLE ordix_member;
    UPDATE studio_drafts SET status = 'published', slug = repeat('a', 32), published_content = 'x' WHERE id = '${r.data.ids[0]}'; COMMIT;`), /permission denied/);
  assert.throws(() => psql(cfg, `DELETE FROM studio_drafts WHERE id = '${r.data.ids[0]}';`));
});

test('several AIs per client: Claude writes, ChatGPT makes images; removing the image AI stops images', async () => {
  const c = health, url = `/api/clients/${c}/studio/ai`;
  assert.equal((await owner('POST', url, { provider: 'anthropic', key: CLAUDE_KEY })).status, 200);
  const id = query<string>(cfg, `INSERT INTO studio_drafts (agency_id, client_id, kind, content, networks, provider, model, created_by)
    SELECT agency_id, id, 'social_post', 'Open house Friday for nurses', '{facebook}', 'anthropic', 'claude-opus-5-5', 'seed' FROM clients WHERE id = '${c}' RETURNING to_json(id);`);
  let img = await owner('POST', `/api/studio/${id}/image`, {});
  assert.equal(img.status, 400); assert.match(img.data.error, /Add an image AI/);
  assert.match((await owner('POST', url, { purpose: 'image', provider: 'anthropic', key: CLAUDE_KEY })).data.error, /doesn’t make images/);
  assert.equal((await viewer('POST', url, { purpose: 'image', provider: 'openai', key: OPENAI_KEY })).status, 403);
  const r = await owner('POST', url, { purpose: 'image', provider: 'openai', key: OPENAI_KEY });
  assert.deepEqual(r.data, { provider: 'openai', imageModel: 'gpt-image-1', purpose: 'image' });
  const o = (await owner('GET', `/api/clients/${c}/studio`)).data;
  assert.deepEqual([o.ai.provider, o.imageAi.provider, o.imageAi.imageModel], ['anthropic', 'openai', 'gpt-image-1']);
  img = await owner('POST', `/api/studio/${id}/image`, {});
  assert.equal(img.status, 200, JSON.stringify(img.data));
  assert.ok(calls.at(-1)!.url.startsWith('https://api.openai.com/') && calls.at(-1)!.body.model === 'gpt-image-1');
  assert.equal((await owner('POST', `${url}/disconnect`, { purpose: 'image' })).status, 200);
  const after = (await owner('GET', `/api/clients/${c}/studio`)).data;
  assert.equal(after.imageAi, null); assert.equal(after.ai.provider, 'anthropic', 'the writing AI stays');
  assert.equal((await owner('POST', `/api/studio/${id}/image`, {})).status, 400);
  assert.equal((await owner('POST', url, { provider: 'gemini', key: GEMINI_KEY })).status, 200);
});

test('reply ideas for a comment: three options from the client’s AI, with the post and comment; nothing sent', async () => {
  const id = query<string>(cfg, `WITH p AS (INSERT INTO social_posts (agency_id, client_id, networks, message, status, published_at, created_by)
      SELECT agency_id, id, '{facebook}', 'We are hiring forklift drivers in Dallas', 'published', now(), 'seed' FROM clients WHERE id = '${echelon}' RETURNING id, agency_id, client_id)
    INSERT INTO social_comments (post_id, network, agency_id, client_id, ext_id, author, body, commented_at) SELECT id, 'facebook', agency_id, client_id, 'ri-1', 'Sam', 'What does it pay?', now() FROM p RETURNING to_json(id);`);
  assert.equal((await viewer('POST', `/api/social-comments/${id}/reply-ideas`, {})).status, 403, 'social edit is needed');
  assert.equal((await other('POST', `/api/social-comments/${id}/reply-ideas`, {})).status, 404);
  const replies = query<number>(cfg, `SELECT count(*) FROM social_replies;`);
  const r = await owner('POST', `/api/social-comments/${id}/reply-ideas`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.options.length, 3); assert.equal(r.data.provider, 'openai');
  const sent = calls.at(-1)!.body;
  assert.match(sent.instructions, /Facebook posts/); assert.match(sent.instructions, /Never invent facts/);
  assert.match(sent.input, /Post:\nWe are hiring forklift drivers/); assert.match(sent.input, /Comment by Sam:\nWhat does it pay\?/);
  assert.equal(query<number>(cfg, `SELECT count(*) FROM social_replies;`), replies, 'nothing is sent');
});

test('adapt a post for each network: one version per ticked network from the client’s AI; too long ones left out; nothing stored', async () => {
  const path = `/api/clients/${echelon}/studio/adapt`;
  assert.equal((await viewer('POST', path, { text: 'Hi', networks: ['x', 'linkedin'] })).status, 403, 'social edit is needed');
  assert.equal((await owner('POST', path, { text: '', networks: ['x', 'linkedin'] })).status, 400);
  assert.equal((await owner('POST', path, { text: 'Hi', networks: ['x'] })).status, 400, 'two networks or more');
  const r = await owner('POST', path, { text: 'We are hiring forklift drivers in Dallas', link: 'https://example.com/jobs', networks: ['x', 'linkedin', 'bluesky', 'nope'] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(Object.keys(r.data.texts).sort(), ['linkedin', 'x']); assert.deepEqual(r.data.tooLong, ['bluesky']);
  const sent = calls.at(-1)!.body;
  assert.match(sent.instructions, /- x: X, up to 250 characters/); assert.match(sent.instructions, /- linkedin: LinkedIn, up to 3000/); assert.doesNotMatch(sent.instructions, /nope/);
  assert.match(sent.instructions, /don't write it in the text/); assert.match(sent.input, /Post:\nWe are hiring forklift drivers in Dallas/);
});

test('message ideas for a lead: three options from the client’s AI, from the form and answers; contact details stay out', async () => {
  const id = query<string>(cfg, `INSERT INTO ad_leads (agency_id, client_id, ext_id, name, email, phone, form_name, answers, submitted_at)
    SELECT agency_id, id, 'mi-1', 'Maria Lopez', 'maria@example.com', '602-555-0101', 'Forklift Driver', '[{"name":"email","value":"maria@example.com"},{"name":"phone_number","value":"602-555-0101"},{"name":"shift","value":"Nights"},{"name":"years_experience","value":"3"}]'::jsonb, now()
    FROM clients WHERE id = '${echelon}' RETURNING to_json(id);`);
  assert.equal((await viewer('POST', `/api/leads/${id}/message-ideas`, {})).status, 403, 'ads edit is needed');
  assert.equal((await other('POST', `/api/leads/${id}/message-ideas`, {})).status, 404);
  const r = await owner('POST', `/api/leads/${id}/message-ideas`, { channel: 'text' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.options.length, 3);
  const sent = calls.at(-1)!.body;
  assert.match(sent.instructions, /text message, each under 300 characters/);
  assert.match(sent.input, /Form: Forklift Driver/); assert.match(sent.input, /first name: Maria/); assert.match(sent.input, /shift: Nights/); assert.match(sent.input, /years experience: 3/);
  assert.doesNotMatch(sent.input, /maria@example\.com|555-0101|Lopez/, 'no contact details or last name');
  assert.match(calls.at(-1)!.body.instructions, /\[your name\]/);
  assert.match((await owner('POST', `/api/leads/${id}/message-ideas`, { channel: 'email' })).status === 200 ? calls.at(-1)!.body.instructions : '', /short email body/);
});
