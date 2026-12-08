// Video library: uploads checked by content and read with ffprobe, edits made by FFmpeg in the background (argument
// lists, never a shell), byte-range serving, FCPXML projects for Final Cut Pro / DaVinci Resolve, removal, and
// access limits. A simulated FFmpeg runs everywhere; the last test uses the real one when it is installed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppServer } from '../src/server.ts';
import { LocalEncryptedStore } from '../src/secrets.ts';
import { createAgency } from '../src/access.ts';
import { editArgs, fcpxml, ffRunner, type Runner } from '../src/video.ts';
import { issueTemporaryPassword, totp, fromBase32 } from '../src/auth.ts';
import { query } from '../src/db.ts';
import { freshDb, psql } from './helpers.ts';

const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64, 7)]);
const MOV = Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  '), Buffer.alloc(64, 7)]);
const runs: { cmd: string; args: string[] }[] = [];
let realRunner = false, failNext = false;
const fakeRunner: Runner = async (cmd, args, t) => {
  if (realRunner) return ffRunner(cmd, args, t);
  runs.push({ cmd, args });
  const file = args.at(-1)!;
  if (cmd === 'ffprobe') {
    const edited = /[0-9a-f]{32}\.mp4$/.test(file) && runs.some(r => r.cmd === 'ffmpeg' && r.args.includes('libx264') && r.args.at(-1)!.replace('.part', '') === file);
    return JSON.stringify(edited
      ? { format: { duration: '4.000' }, streams: [{ codec_type: 'video', codec_name: 'h264', width: 1080, height: 1920, avg_frame_rate: '30/1' }, { codec_type: 'audio' }] }
      : { format: { duration: '12.512' }, streams: [{ codec_type: 'video', codec_name: 'prores', width: 1920, height: 1080, avg_frame_rate: '30000/1001' }, { codec_type: 'audio' }] });
  }
  if (failNext && args.includes('libx264')) { failNext = false; throw new Error('ffmpeg exited with code 1'); }
  writeFileSync(file, file.endsWith('.jpg') ? Buffer.from([0xff, 0xd8, 0xff, 0xe0]) : MP4);
  return '';
};

const { cfg, drop } = freshDb('video');
let server: Server, base = '', mediaDir = '';
function client() {
  let cookie = '';
  return async (method: string, path: string, body?: unknown, raw?: { data: Buffer; headers?: Record<string, string> }) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-requested-with': 'ordix', cookie, ...(raw?.headers ?? {}) },
      body: raw ? raw.data : body ? JSON.stringify(body) : undefined });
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
const upload = (who: ReturnType<typeof client>, clientId: string, data: Buffer, name: string) =>
  who('POST', `/api/clients/${clientId}/videos/upload?name=${encodeURIComponent(name)}`, undefined, { data, headers: { 'content-type': 'video/mp4' } });
async function settle(who: ReturnType<typeof client>, clientId: string, id: string) {
  for (let i = 0; i < 300; i++) {
    const v = (await who('GET', `/api/clients/${clientId}/videos`)).data.videos.find((x: any) => x.id === id);
    if (v.status !== 'processing') return v;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('edit never finished');
}

let owner: ReturnType<typeof client>, buyer: ReturnType<typeof client>, seo: ReturnType<typeof client>, viewer: ReturnType<typeof client>, other: ReturnType<typeof client>;
let echelon = '';
before(async () => {
  createAgency(cfg, { name: 'Ordix', slug: 'ordix', ownerEmail: 'owner@ordix.example', ownerName: 'Pat Owner' }, 't');
  createAgency(cfg, { name: 'Copperline Marketing', slug: 'copperline', ownerEmail: 'kim@copperline.example', ownerName: 'Kim Lee' }, 't');
  mediaDir = mkdtempSync(join(tmpdir(), 'ordix-media-'));
  server = createAppServer({ db: cfg, secrets: new LocalEncryptedStore(join(mkdtempSync(join(tmpdir(), 'ordix-')), 's.json'), 'c'.repeat(64)),
    mediaDir, publicUrl: 'https://app.ordixit.com', videoRunner: fakeRunner });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await onboard('owner@ordix.example');
  other = await onboard('kim@copperline.example');
  echelon = (await owner('POST', '/api/clients', { name: 'Echelon Staffing Solutions', domain: 'echelonstaffingsolutions.com' })).data.id;
  await owner('POST', '/api/team', { fullName: 'Mo Buyer', email: 'mo@ordix.example', template: 'media_buyer' });            // social + ads edit
  await owner('POST', '/api/team', { fullName: 'Sam Seo', email: 'sam@ordix.example', template: 'seo_specialist' });         // no social or ads
  await owner('POST', '/api/team', { fullName: 'Vic Viewer', email: 'vic@echelon.example', template: 'client_viewer', clientId: echelon });
  buyer = await onboard('mo@ordix.example'); seo = await onboard('sam@ordix.example'); viewer = await onboard('vic@echelon.example');
});
after(() => { server.close(); drop(); });

test('edit arguments: trim, crop or pad to a shape, web H.264, no shell', () => {
  const a = editArgs('/in.mov', '/out.mp4', { start: 2, end: 6, shape: 'vertical', fit: 'crop', size: 1080, mute: false }, true);
  assert.deepEqual(a.slice(a.indexOf('-ss'), a.indexOf('-ss') + 6), ['-ss', '2.000', '-i', '/in.mov', '-t', '4.000']);
  assert.equal(a[a.indexOf('-vf') + 1], "crop='min(iw,ih*9/16)':'min(ih,iw*16/9)',scale=1080:1920,setsar=1");
  assert.ok(a.includes('aac') && a.includes('+faststart') && a.at(-1) === '/out.mp4');
  const p = editArgs('/in.mov', '/out.mp4', { start: 0, end: 5, shape: 'square', fit: 'pad', size: 720, mute: true }, true);
  assert.match(p[p.indexOf('-vf') + 1], /^scale=720:720:force_original_aspect_ratio=decrease,pad=720:720/);
  assert.ok(p.includes('-an'));
  assert.match(editArgs('/i', '/o', { start: 0, end: 5, shape: 'landscape', fit: 'crop', size: 720, mute: false }, false).join(' '), /scale=1280:720.* -an /);
});

test('FCPXML: frame-accurate times for NTSC rates, escaped names, the trimmed range on the timeline', () => {
  const x = fcpxml({ project: 'Spring <promo>', event: 'Ordix – Echelon', fileName: 'abc.mov', clipName: 'Tom & Jerry.mov', duration: 12.512, width: 1920, height: 1080,
    fps: '30000/1001', hasAudio: true, start: 2, end: 6 });
  assert.match(x, /<fcpxml version="1\.10">/);
  assert.match(x, /frameDuration="1001\/30000s"/);
  assert.match(x, /<asset id="r2" name="Tom &amp; Jerry\.mov" start="0s" duration="375375\/30000s"/);     // 375 frames
  assert.match(x, /<asset-clip ref="r2" offset="0s" name="Tom &amp; Jerry\.mov" start="60060\/30000s" duration="120120\/30000s"/);
  assert.match(x, /<project name="Spring &lt;promo&gt;">/);
  assert.match(x, /src="abc\.mov"/);
});

test('upload: MP4/MOV by content, read with ffprobe, served with byte ranges; access limits', async () => {
  assert.equal((await upload(seo, echelon, MOV, 'promo.mov')).status, 403);
  assert.equal((await upload(viewer, echelon, MOV, 'promo.mov')).status, 403);
  assert.match((await upload(owner, echelon, Buffer.from('<html>not a video</html>'), 'x.mp4')).data.error, /MP4 or MOV/);
  const r = await upload(owner, echelon, MOV, 'Spring promo (Final Cut).mov');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.name, 'Spring promo (Final Cut).mov');
  assert.equal(r.data.width, 1920); assert.equal(r.data.fps, '30000/1001'); assert.equal(r.data.duration, 12.512);
  assert.match(r.data.url, /^https:\/\/app\.ordixit\.com\/video\/[0-9a-f]{32}\.mov$/);
  assert.ok(runs.every(x => Array.isArray(x.args)), 'run with argument lists');
  const path = new URL(r.data.url).pathname;
  const whole = await fetch(base + path);
  assert.equal(whole.status, 200); assert.equal(whole.headers.get('content-type'), 'video/quicktime');
  assert.deepEqual(Buffer.from(await whole.arrayBuffer()), MOV);
  const part = await fetch(base + path, { headers: { range: 'bytes=4-11' } });
  assert.equal(part.status, 206); assert.equal(part.headers.get('content-range'), `bytes 4-11/${MOV.length}`);
  assert.equal(Buffer.from(await part.arrayBuffer()).toString('latin1'), 'ftypqt  ');
  assert.equal((await fetch(base + new URL(r.data.thumb).pathname)).headers.get('content-type'), 'image/jpeg');
  assert.equal((await fetch(base + '/video/' + 'f'.repeat(32) + '.mp4')).status, 404);

  assert.equal((await viewer('GET', `/api/clients/${echelon}/videos`)).data.videos.length, 1, 'client viewers see the library');
  assert.equal((await viewer('GET', `/api/clients/${echelon}/videos`)).data.edit, false);
  assert.equal((await other('GET', `/api/clients/${echelon}/videos`)).status, 403);
  assert.equal((await other('GET', `/api/videos/${r.data.id}/fcpxml`)).status, 404);
});

test('edits run in the background as new copies; a trimmed copy’s project points at the original', async () => {
  const src = (await owner('GET', `/api/clients/${echelon}/videos`)).data.videos[0];
  assert.equal((await viewer('POST', `/api/videos/${src.id}/edit`, { shape: 'vertical' })).status, 403);
  assert.match((await buyer('POST', `/api/videos/${src.id}/edit`, { start: 5, end: 5.2 })).data.error, /half a second/);
  let r = await buyer('POST', `/api/videos/${src.id}/edit`, { start: 2, end: 6, shape: 'vertical', fit: 'crop', size: 1080, mute: false });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.status, 'processing');
  const v = await settle(buyer, echelon, r.data.id);
  assert.equal(v.status, 'ready', v.error);
  assert.equal(v.source, 'edit'); assert.equal(v.parentId, src.id);
  assert.equal(v.width, 1080); assert.equal(v.height, 1920);
  assert.match(v.name, /^Spring promo \(Final Cut\) \(vertical, 2\.0–6\.0s, 1080p\)$/);
  const ff = runs.find(x => x.cmd === 'ffmpeg' && x.args.includes('libx264'))!;
  assert.ok(ff.args.includes(join(mediaDir, 'video', new URL(src.url).pathname.split('/').pop()!)));
  assert.equal((await fetch(base + new URL(v.url).pathname)).status, 200);

  r = await owner('POST', `/api/videos/${src.id}/edit`, { start: 1.5, end: 9 });
  const trimmed = await settle(owner, echelon, r.data.id);
  const fx = await owner('GET', `/api/videos/${trimmed.id}/fcpxml`);
  assert.equal(fx.status, 200);
  assert.match(fx.headers.get('content-disposition') ?? '', /attachment; filename=".*\.fcpxml"/);
  assert.match(fx.data, new RegExp(`src="${new URL(src.url).pathname.split('/').pop()}"`), 'points at the original file');
  assert.match(fx.data, /<asset-clip [^>]*start="45045\/30000s" duration="225225\/30000s"/);   // 1.5 s in, 7.5 s long at 29.97
  assert.match(fx.data, /<event name="One Health – Echelon Staffing Solutions">/);
  assert.ok(query<number>(cfg, `SELECT count(*) FROM audit_log WHERE entity = 'video_files';`) >= 5);
});

test('a failed edit is marked with a reason; removing deletes the files and keeps the record', async () => {
  const src = (await owner('GET', `/api/clients/${echelon}/videos`)).data.videos.find((v: any) => v.source === 'upload');
  failNext = true;
  const r = await owner('POST', `/api/videos/${src.id}/edit`, { shape: 'square' });
  const failed = await settle(owner, echelon, r.data.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /FFmpeg couldn’t make this edit/);
  assert.equal(failed.url, null);
  const file = join(mediaDir, 'video', new URL(src.url).pathname.split('/').pop()!);
  assert.ok(existsSync(file));
  assert.equal((await viewer('POST', `/api/videos/${src.id}/remove`, {})).status, 403);
  assert.equal((await owner('POST', `/api/videos/${src.id}/remove`, {})).status, 200);
  assert.ok(!existsSync(file));
  assert.equal((await fetch(base + new URL(src.url).pathname)).status, 404);
  assert.equal(query<string>(cfg, `SELECT to_json(status) FROM video_files WHERE id = '${src.id}';`), 'removed');
  assert.throws(() => psql(cfg, `DELETE FROM video_files WHERE id = '${src.id}';`));
  assert.equal((await owner('POST', `/api/videos/${src.id}/edit`, {})).status, 404);
});

test('real FFmpeg: a vertical, trimmed copy of a generated clip', { skip: !hasFfmpeg && 'FFmpeg is not installed here' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ordix-ff-')), clip = join(dir, 'clip.mp4');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30:duration=5', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clip]);
  realRunner = true;
  try {
    const up = await upload(owner, echelon, readFileSync(clip), 'clip.mp4');
    assert.equal(up.status, 200, JSON.stringify(up.data));
    assert.equal(up.data.width, 640); assert.equal(up.data.hasAudio, true);
    const r = await owner('POST', `/api/videos/${up.data.id}/edit`, { start: 1, end: 3, shape: 'vertical', fit: 'pad', size: 720 });
    const v = await settle(owner, echelon, r.data.id);
    assert.equal(v.status, 'ready', v.error);
    assert.equal(v.width, 720); assert.equal(v.height, 1280);
    assert.ok(Math.abs(v.duration - 2) < 0.2, `duration ${v.duration}`);
    assert.equal((await fetch(base + new URL(v.thumb).pathname)).status, 200);
  } finally { realRunner = false; }
});
