// Video library for a client: upload (from a phone, or an export from Final Cut, Premiere, DaVinci Resolve, CapCut
// or any editor), edited copies made with FFmpeg on the server, and downloads with an FCPXML project that opens the
// clip in Final Cut Pro or DaVinci Resolve (free). Edits always make a new file; the original stays.
//
// FFmpeg and ffprobe run with argument lists (never a shell), one edit at a time, with a time limit. Files live in
// <mediaDir>/video under random 128-bit names and are served at /video/<name> (with byte ranges, for players).
// Access: social or paid media (view to see and download; edit to upload, edit and remove).
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createWriteStream, mkdirSync, openSync, readSync, closeSync, renameSync, unlinkSync, statSync, existsSync, createReadStream } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { BRAND } from './brand.ts';

type Member = SignedIn & { workspace: Workspace };
export type Runner = (cmd: 'ffmpeg' | 'ffprobe', args: string[], timeoutMs: number) => Promise<string>;
export const MAX_UPLOAD = 2 * 1024 ** 3;               // 2 GB per file (editor exports can be large)
export const AGENCY_QUOTA = 50 * 1024 ** 3;            // 50 GB of video per agency
export const MAX_SECONDS = 30 * 60;                     // 30 minutes per video
const EDIT_TIMEOUT = 30 * 60_000;
export const VIDEO_NAME = /^[0-9a-f]{32}\.(mp4|mov|jpg)$/;

/** Runs FFmpeg/ffprobe from the PATH without a shell. */
export const ffRunner: Runner = (cmd, args, timeoutMs) => new Promise((resolve, reject) =>
  execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) =>
    err ? reject(Object.assign(err, { stderr: String(stderr ?? '') })) : resolve(String(stdout))));

export interface Edit { start: number; end: number; shape: 'original' | 'square' | 'vertical' | 'landscape'; fit: 'crop' | 'pad'; size: 1080 | 720; mute: boolean }
const SHAPES: Record<Exclude<Edit['shape'], 'original'>, [number, number]> = { square: [1, 1], vertical: [9, 16], landscape: [16, 9] };

/** The FFmpeg arguments for an edit: trim, reshape (crop to fill or pad to fit), size, and H.264/AAC for the web. */
export function editArgs(input: string, output: string, e: Edit, hasAudio: boolean): string[] {
  let vf: string;
  if (e.shape === 'original') vf = `scale=-2:'min(${e.size},ih)'`;
  else {
    const [aw, ah] = SHAPES[e.shape];
    const long = e.size === 1080 ? (e.shape === 'square' ? 1080 : 1920) : (e.shape === 'square' ? 720 : 1280);
    const w = aw >= ah ? long : Math.round(long * aw / ah / 2) * 2, h = ah >= aw ? long : Math.round(long * ah / aw / 2) * 2;
    vf = e.fit === 'crop'
      ? `crop='min(iw,ih*${aw}/${ah})':'min(ih,iw*${ah}/${aw})',scale=${w}:${h}`
      : `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`;
  }
  return ['-hide_banner', '-nostdin', '-y', '-ss', e.start.toFixed(3), '-i', input, '-t', (e.end - e.start).toFixed(3),
    '-vf', `${vf},setsar=1`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    ...(e.mute || !hasAudio ? ['-an'] : ['-c:a', 'aac', '-b:a', '128k']),
    '-movflags', '+faststart', '-threads', '2', '-f', 'mp4', output];
}

export interface Probe { duration: number; width: number; height: number; fps: string; hasAudio: boolean; codec: string }
export function parseProbe(json: string): Probe {
  let d: any; try { d = JSON.parse(json); } catch { throw new AuthError(400, 'That file couldn’t be read as a video'); }
  const v = (d.streams ?? []).find((s: any) => s.codec_type === 'video');
  if (!v) throw new AuthError(400, 'That file has no video in it');
  const fps = /^\d{1,6}\/\d{1,6}$/.test(v.avg_frame_rate) && !v.avg_frame_rate.startsWith('0') ? v.avg_frame_rate
    : /^\d{1,6}\/\d{1,6}$/.test(v.r_frame_rate) ? v.r_frame_rate : '30/1';
  return { duration: Number(d.format?.duration ?? v.duration ?? 0) || 0, width: Number(v.width) || 0, height: Number(v.height) || 0, fps,
           hasAudio: (d.streams ?? []).some((s: any) => s.codec_type === 'audio'), codec: String(v.codec_name ?? '').slice(0, 40) };
}

const xml = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]!));
/** An FCPXML 1.10 project: one clip (or the trimmed part of it) on a timeline, for Final Cut Pro and DaVinci Resolve.
 *  The clip is referenced by file name, so keep the downloaded video next to the .fcpxml file. */
export function fcpxml(p: { project: string; event: string; fileName: string; clipName: string; duration: number; width: number; height: number; fps: string;
  hasAudio: boolean; start?: number; end?: number }): string {
  const [num, den] = p.fps.split('/').map(Number);
  const frames = (t: number) => Math.max(0, Math.round(t * num / den));
  const time = (t: number) => `${frames(t) * den}/${num}s`;
  const start = p.start ?? 0, end = p.end ?? p.duration;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.10">
  <resources>
    <format id="r1" frameDuration="${den}/${num}s" width="${p.width}" height="${p.height}"/>
    <asset id="r2" name="${xml(p.clipName)}" start="0s" duration="${time(p.duration)}" hasVideo="1" format="r1"${p.hasAudio ? ' hasAudio="1" audioSources="1" audioChannels="2" audioRate="48000"' : ''}>
      <media-rep kind="original-media" src="${xml(encodeURIComponent(p.fileName))}"/>
    </asset>
  </resources>
  <library>
    <event name="${xml(p.event)}">
      <project name="${xml(p.project)}">
        <sequence format="r1" duration="${time(end - start)}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">
          <spine>
            <asset-clip ref="r2" offset="0s" name="${xml(p.clipName)}" start="${time(start)}" duration="${time(end - start)}" format="r1" tcFormat="NDF"/>
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;
}

export function createVideo(o: { db: DbConfig; mediaDir: string; publicUrl: string; runner?: Runner }) {
  const run = o.runner ?? ffRunner;
  const dir = join(o.mediaDir, 'video');
  const base = o.publicUrl.replace(/\/$/, '');
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const sys = (actor: string, id: string, set: string, vars: Record<string, string> = {}) =>
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       UPDATE video_files SET ${set} WHERE id = :'id'::uuid; SELECT 'null'::json; COMMIT;`, { ...vars, actor, id });
  const canEdit = (m: Member, clientId: string) => as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND (current_can('social', 'edit') OR current_can('ads', 'edit')));`, { c: clientId });
  let queue: Promise<unknown> = Promise.resolve();
  const pending = new Map<string, number>();    // client -> edits waiting or running

  // Edits that were running when Ordix stopped can't finish; mark them so they can be run again.
  try {
    q(`BEGIN; SELECT set_config('app.actor', 'system:video', true) \\g /dev/null
       UPDATE video_files SET status = 'failed', error = BRAND + ' restarted during this edit. Run it again.', finished_at = now() WHERE status = 'processing';
       SELECT 'null'::json; COMMIT;`);
  } catch { /* the table may not exist yet during migrations */ }

  const probe = async (path: string) => parseProbe(await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path], 60_000));
  const thumb = (path: string, out: string, duration: number) =>
    run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-ss', Math.min(1, duration / 2).toFixed(3), '-i', path, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', out], 60_000).catch(() => '');

  function row(v: any) {
    const stem = String(v.file_name).replace(/\.\w+$/, '');
    return { id: v.id, name: v.original_name, status: v.status, error: v.error, bytes: Number(v.bytes), duration: Number(v.duration), width: v.width, height: v.height,
      fps: v.fps, hasAudio: v.has_audio, source: v.source, parentId: v.parent_id, edit: v.edit, createdBy: v.created_by, createdAt: v.created_at,
      url: v.status === 'ready' ? `${base}/video/${v.file_name}` : null, thumb: v.status === 'ready' ? `${base}/video/${stem}.jpg` : null };
  }

  function list(m: Member, clientId: string) {
    const d = as<{ ok: boolean; edit: boolean; videos: any[]; used: number }>(m, `SELECT json_build_object(
        'ok', can_reach_client(:'c'::uuid) AND (current_can('social', 'view') OR current_can('ads', 'view')),
        'edit', can_reach_client(:'c'::uuid) AND (current_can('social', 'edit') OR current_can('ads', 'edit')),
        'videos', (SELECT coalesce(json_agg(to_json(v) ORDER BY v.created_at DESC), '[]') FROM video_files v WHERE v.client_id = :'c'::uuid AND v.status <> 'removed'));`, { c: clientId });
    if (!d.ok) throw new AuthError(403, 'Your role doesn’t include video for this client');
    return { edit: d.edit, videos: d.videos.map(row), maxUploadBytes: MAX_UPLOAD };
  }

  /** Streams an upload to disk (MP4 or QuickTime, checked by content), reads it with ffprobe and records it. */
  async function upload(m: Member, clientId: string, req: IncomingMessage, originalName: string) {
    if (!canEdit(m, clientId)) throw new AuthError(403, 'Your role doesn’t allow uploading video for this client');
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > MAX_UPLOAD) throw new AuthError(413, 'Videos can be up to 2 GB');
    const used = q<number>(`SELECT to_json(coalesce(sum(v.bytes), 0)) FROM video_files v JOIN clients c ON c.agency_id = v.agency_id WHERE c.id = :'c'::uuid AND v.status <> 'removed';`, { c: clientId });
    if (Number(used) + declared > AGENCY_QUOTA) throw new AuthError(413, 'Your agency’s video storage (50 GB) is full. Remove videos you no longer need.');
    mkdirSync(dir, { recursive: true });
    const stem = randomBytes(16).toString('hex'), part = join(dir, `${stem}.part`);
    let bytes = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        const out = createWriteStream(part, { flags: 'wx' });
        req.on('data', (c: Buffer) => {
          bytes += c.length;
          if (bytes > MAX_UPLOAD) { req.destroy(); out.destroy(); reject(new AuthError(413, 'Videos can be up to 2 GB')); }
        });
        req.on('error', reject); out.on('error', reject); out.on('finish', resolve);
        req.pipe(out);
      });
      if (bytes < 12) throw new AuthError(400, 'Upload an MP4 or MOV video');
      const head = Buffer.alloc(12), fd = openSync(part, 'r'); readSync(fd, head, 0, 12, 0); closeSync(fd);
      if (head.toString('latin1', 4, 8) !== 'ftyp') throw new AuthError(400, 'Upload an MP4 or MOV video (exports from Final Cut, Premiere, Resolve and phones work)');
      const mov = head.toString('latin1', 8, 12) === 'qt  ';
      const info = await probe(part).catch(e => { if (e instanceof AuthError) throw e; throw new AuthError(400, 'That file couldn’t be read as a video'); });
      if (info.duration > MAX_SECONDS) throw new AuthError(400, 'Videos can be up to 30 minutes');
      const name = `${stem}.${mov ? 'mov' : 'mp4'}`, path = join(dir, name);
      renameSync(part, path);
      try {
        const v = as<any>(m, `INSERT INTO video_files (client_id, file_name, original_name, content_type, bytes, duration, width, height, fps, has_audio, video_codec, source)
          VALUES (:'c'::uuid, :'n', :'o', :'t', :'b'::bigint, :'d'::numeric, :'w'::int, :'h'::int, :'fps', :'a'::boolean, :'codec', 'upload') RETURNING to_json(video_files.*);`,
          { c: clientId, n: name, o: originalName.slice(0, 200), t: mov ? 'video/quicktime' : 'video/mp4', b: String(bytes), d: info.duration.toFixed(3),
            w: String(info.width), h: String(info.height), fps: info.fps, a: String(info.hasAudio), codec: info.codec });
        await thumb(path, join(dir, `${stem}.jpg`), info.duration);
        return row(v);
      } catch (e) { try { unlinkSync(path); } catch { /* gone */ } throw e instanceof AuthError ? e : new AuthError(403, 'Your role doesn’t allow uploading video for this client'); }
    } finally { if (existsSync(part)) unlinkSync(part); }
  }

  function getVideo(m: Member, id: string) {
    const v = as<any>(m, `SELECT to_json(v) FROM video_files v WHERE id = :'id'::uuid;`, { id });
    if (!v || v.status === 'removed') throw new AuthError(404, 'Video not found');
    return v;
  }

  /** Makes an edited copy in the background (one edit at a time on the server). */
  function edit(m: Member, id: string, b: Record<string, unknown>) {
    const src = getVideo(m, id);
    if (!canEdit(m, src.client_id)) throw new AuthError(403, 'Your role doesn’t allow editing video for this client');
    if (src.status !== 'ready') throw new AuthError(409, 'That video isn’t ready yet');
    const dur = Number(src.duration);
    const n = (k: string, d: number) => (typeof b[k] === 'number' && Number.isFinite(b[k]) ? b[k] as number : d);
    const e: Edit = { start: Math.max(0, n('start', 0)), end: Math.min(dur, n('end', dur)),
      shape: (['original', 'square', 'vertical', 'landscape'].includes(String(b.shape)) ? b.shape : 'original') as Edit['shape'],
      fit: b.fit === 'pad' ? 'pad' : 'crop', size: b.size === 720 ? 720 : 1080, mute: b.mute === true };
    if (e.end - e.start < 0.5) throw new AuthError(400, 'Keep at least half a second (check the start and end)');
    if ((pending.get(src.client_id) ?? 0) >= 3) throw new AuthError(429, 'Three edits are already waiting for this client. Try again when they finish.');
    const stem = randomBytes(16).toString('hex'), name = `${stem}.mp4`;
    const label = [e.shape === 'original' ? '' : e.shape, e.start > 0 || e.end < dur ? `${e.start.toFixed(1)}–${e.end.toFixed(1)}s` : '', e.mute ? 'muted' : '', `${e.size}p`].filter(Boolean).join(', ');
    const v = as<any>(m, `INSERT INTO video_files (client_id, file_name, original_name, content_type, source, parent_id, edit, status, fps)
      VALUES (:'c'::uuid, :'n', :'o', 'video/mp4', 'edit', :'p'::uuid, :'e'::jsonb, 'processing', :'fps') RETURNING to_json(video_files.*);`,
      { c: src.client_id, n: name, o: `${String(src.original_name).replace(/\.\w+$/, '') || 'video'} (${label})`.slice(0, 200), p: id, e: JSON.stringify(e), fps: src.fps });
    pending.set(src.client_id, (pending.get(src.client_id) ?? 0) + 1);
    const job = async () => {
      const out = join(dir, name), tmp = join(dir, `${stem}.part.mp4`);
      try {
        await run('ffmpeg', editArgs(join(dir, src.file_name), tmp, e, src.has_audio), EDIT_TIMEOUT);
        renameSync(tmp, out);
        const info = await probe(out);
        await thumb(out, join(dir, `${stem}.jpg`), info.duration);
        sys(m.email, v.id, `status = 'ready', bytes = :'b'::bigint, duration = :'d'::numeric, width = :'w'::int, height = :'h'::int, fps = :'fps', has_audio = :'a'::boolean,
          video_codec = :'codec', finished_at = now()`, { b: String(statSync(out).size), d: info.duration.toFixed(3), w: String(info.width), h: String(info.height),
          fps: info.fps, a: String(info.hasAudio), codec: info.codec });
      } catch (err) {
        console.error(err);
        for (const f of [tmp, out]) { try { unlinkSync(f); } catch { /* not there */ } }
        sys(m.email, v.id, `status = 'failed', error = :'err', finished_at = now()`, { err: 'FFmpeg couldn’t make this edit. Try a different shape or trim, or upload an MP4.' });
      } finally { pending.set(src.client_id, (pending.get(src.client_id) ?? 1) - 1); }
    };
    queue = queue.then(job, job);
    return { id: v.id, status: 'processing', done: queue };
  }

  /** Removes the files (the record stays, marked removed). */
  function remove(m: Member, id: string) {
    const v = getVideo(m, id);
    if (!canEdit(m, v.client_id)) throw new AuthError(403, 'Your role doesn’t allow this');
    if (v.status === 'processing') throw new AuthError(409, 'Wait for the edit to finish');
    sys(m.email, id, `status = 'removed', removed_by = :'actor', removed_at = now()`);
    for (const f of [v.file_name, v.file_name.replace(/\.\w+$/, '.jpg')]) { try { unlinkSync(join(dir, f)); } catch { /* not there */ } }
  }

  /** An FCPXML project for the video. A trimmed edit of the original shape points at the original file with the
   *  same in and out points, so the cut can be changed in the editor without losing anything. */
  function project(m: Member, id: string) {
    const v = getVideo(m, id);
    if (v.status !== 'ready') throw new AuthError(409, 'That video isn’t ready yet');
    const client = as<string>(m, `SELECT to_json(name) FROM clients WHERE id = :'c'::uuid;`, { c: v.client_id });
    let clip = v, start: number | undefined, end: number | undefined;
    if (v.source === 'edit' && v.edit?.shape === 'original' && v.parent_id) {
      const p = as<any>(m, `SELECT to_json(v) FROM video_files v WHERE id = :'id'::uuid AND status = 'ready';`, { id: v.parent_id });
      if (p) { clip = p; start = Number(v.edit.start); end = Number(v.edit.end); }
    }
    const title = String(v.original_name || BRAND + ' video').replace(/\.\w+$/, '');
    return {
      fileName: `${title.replace(/[^A-Za-z0-9 _()-]/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'ordix-video'}.fcpxml`,
      clipFile: clip.file_name, clipUrl: `${base}/video/${clip.file_name}`,
      xml: fcpxml({ project: title, event: `${BRAND} – ${client}`, fileName: clip.file_name, clipName: String(clip.original_name || clip.file_name),
        duration: Number(clip.duration), width: clip.width, height: clip.height, fps: clip.fps || '30/1', hasAudio: clip.has_audio, start, end }),
    };
  }

  /** Serves /video/<name> (videos with byte ranges, and poster images). Public by unguessable name, like images. */
  function serve(name: string, req: IncomingMessage, res: ServerResponse): boolean {
    if (!VIDEO_NAME.test(name)) return false;
    const videoName = name.endsWith('.jpg') ? null : name, stem = name.replace(/\.\w+$/, '');
    const known = q<{ type: string } | null>(`SELECT to_json(x) FROM (SELECT content_type AS type FROM video_files
      WHERE file_name IN (:'a', :'b') AND status = 'ready') x;`, videoName ? { a: videoName, b: videoName } : { a: `${stem}.mp4`, b: `${stem}.mov` });
    if (!known) return false;
    const path = join(dir, name);
    let size: number; try { size = statSync(path).size; } catch { return false; }
    const type = videoName ? known.type : 'image/jpeg';
    const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=31536000, immutable', 'content-security-policy': "default-src 'none'" };
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : size - Number(range[2]), end = range[1] && range[2] ? Number(range[2]) : size - 1;
      if (start < 0) start = 0;
      if (start >= size || end < start) { res.writeHead(416, { 'content-range': `bytes */${size}` }); res.end(); return true; }
      end = Math.min(end, size - 1);
      res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) });
      createReadStream(path, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { ...headers, 'content-length': String(size) });
      createReadStream(path).pipe(res);
    }
    return true;
  }

  return { list, upload, edit, remove, project, serve };
}
export type Video = ReturnType<typeof createVideo>;
