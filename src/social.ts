// Social posting: drafts for a client's Facebook Page, linked Instagram account, X account, LinkedIn company page and
// Google Business Profile (the location chosen in Connected accounts; recorded in gbp_posts like the Local tab's posts), published now or
// on a schedule (Ordix publishes due posts itself), with the agency's live-actions setting deciding whether a post
// needs approval first. Images can be uploaded; they're served at /media/<random name> so Meta can fetch them
// (X and LinkedIn get the image uploaded to them directly). X posts are limited to 280 characters (a link counts as 23).
//
// Drafts are written as the member (row-level security: social edit). Scheduling, approval and publishing run
// after the access checks with the member (or the scheduler) as the recorded actor.
import { randomBytes, createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { join } from 'node:path';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { MetaError, type Meta } from './meta.ts';
import { XError, createX, xLength, type X } from './x.ts';
import { LinkedInError, createLinkedIn, littleText, type LinkedIn } from './linkedin.ts';
import { GoogleError, type Google } from './google.ts';
import { gbpError } from './gbp.ts';
import { BlueskyError, createBluesky, blueskyLength, BLUESKY_LIMIT, BLUESKY_IMAGE_BYTES, type Bluesky } from './bluesky.ts';
import { PinterestError, createPinterest, pinterestTitle, PINTEREST_LIMIT, type Pinterest } from './pinterest.ts';
import { ThreadsError, createThreads, threadsLength, threadsLinks, THREADS_LIMIT, THREADS_MAX_LINKS, THREADS_MAX_SECONDS, type Threads } from './threads.ts';
import { YouTubeError, createYouTube, youtubeTitle, YOUTUBE_DESCRIPTION_LIMIT, type YouTube } from './youtube.ts';
import { TikTokError, createTikTok, TIKTOK_PRIVACY, TIKTOK_TITLE_LIMIT, type TikTok } from './tiktok.ts';
import type { Connections } from './connections.ts';
import { BRAND } from './brand.ts';
import type { Mailer } from './mail.ts';

type Member = SignedIn & { workspace: Workspace };
type Network = 'facebook' | 'instagram' | 'x' | 'linkedin' | 'google' | 'tiktok' | 'youtube' | 'threads' | 'bluesky' | 'pinterest';
const NETWORKS: Network[] = ['facebook', 'instagram', 'x', 'linkedin', 'google', 'tiktok', 'youtube', 'threads', 'bluesky', 'pinterest'];
export const GBP_LIMIT = 1500;
const GBP_PER_DAY = 10;
const TIKTOK_LABEL: Record<string, string> = { PUBLIC_TO_EVERYONE: 'Everyone', MUTUAL_FOLLOW_FRIENDS: 'Friends', FOLLOWER_OF_CREATOR: 'Followers', SELF_ONLY: 'Only me' };
export const X_LIMIT = 280;
/** Images in one post: up to 10 (Instagram's carousel limit), and up to 4 on X and Bluesky. */
export const MAX_IMAGES = 10;
const FOUR_IMAGES = 4;
/** A post's images in order: the first (image_url) and the rest. */
export const postImages = (p: { image_url?: string; more_images?: string[] | null }) => [p.image_url ?? '', ...(p.more_images ?? [])].filter(Boolean);
/** Each image's description (alt text) in the same order; '' where there's none. */
export const postAlts = (p: { image_url?: string; more_images?: string[] | null; image_alts?: string[] | null }) => postImages(p).map((_, i) => (p.image_alts ?? [])[i]?.trim() ?? '');
export const ALT_LIMIT = 500;
export interface Post {
  id: string; client_id: string; page_id: string; networks: Network[]; message: string; link_url: string; image_url: string; more_images?: string[]; image_alts?: string[]; repeat_weeks?: number | null; repeat_left?: number; repeat_of?: string | null;
  first_comment: string; labels?: string[]; video_id?: string | null; network_texts?: Partial<Record<Network, string>>;
  tiktok_privacy?: string; tiktok_comments?: boolean; tiktok_duet?: boolean; tiktok_stitch?: boolean; tiktok_promo?: 'none' | 'own_brand' | 'paid_partnership';
  youtube_title?: string; youtube_privacy?: '' | 'public' | 'unlisted' | 'private'; youtube_kids?: boolean | null; youtube_synthetic?: boolean; story?: boolean;
  scheduled_at: string | null; status: string; results: Partial<Record<Network, { id?: string; url?: string; error?: string; firstCommentId?: string; firstCommentError?: string; publishId?: string; pending?: boolean }>>;
  created_by: string; created_at: string; published_at: string | null;
}
/** Up to 5 labels (a list, or text split on commas), each up to 30 letters, numbers, spaces, &, ', ., - or _; repeats
 * (any case) are dropped. */
/** The words or phrases from the list that the text uses (whole words, any case), in list order. */
export function avoidedIn(text: string, words: string[]): string[] {
  const norm = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}@#$]+/gu, ' ');
  const t = ` ${norm(text)} `;
  return words.filter(w => { const k = norm(w).trim(); return k && t.includes(` ${k} `); });
}

/** Content mix targets from [{label, pct}] or text like "Hiring 40, Team 30%": up to 10 labels (cleaned like post
 *  labels, repeats in any case refused), whole percents 1-100 adding up to at most 100. */
export function parseMix(v: unknown): { label: string; pct: number }[] {
  const items = Array.isArray(v) ? v.map(x => ({ label: String((x as any)?.label ?? ''), pct: Number((x as any)?.pct) }))
    : String(v ?? '').split(/[,;\n]/).map(s => s.trim()).filter(Boolean).map(s => { const m = /^(.*?)[\s:=]+(\d{1,3})\s*%?$/.exec(s); return m ? { label: m[1], pct: Number(m[2]) } : { label: s, pct: NaN }; });
  const out: { label: string; pct: number }[] = [];
  for (const it of items) {
    const [label] = cleanLabels([it.label]);
    if (!label) throw new AuthError(400, 'Give each target a label');
    if (!Number.isInteger(it.pct) || it.pct < 1 || it.pct > 100) throw new AuthError(400, `Give “${label}” a whole percent from 1 to 100, like ${label} 30`);
    if (out.some(o => o.label.toLowerCase() === label.toLowerCase())) throw new AuthError(400, `“${label}” is listed twice`);
    out.push({ label, pct: it.pct });
  }
  if (out.length > 10) throw new AuthError(400, 'Up to 10 labels');
  const sum = out.reduce((a, o) => a + o.pct, 0);
  if (sum > 100) throw new AuthError(400, `The targets add up to ${sum}%; keep them to 100% or less`);
  return out;
}

export function cleanLabels(v: unknown): string[] {
  const list = (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;]/) : []).map(x => String(x).trim().replace(/\s+/g, ' ')).filter(Boolean);
  const out = new Map<string, string>();
  for (const l of list) {
    if (!/^[\p{L}\p{N} &'._-]{1,30}$/u.test(l)) throw new AuthError(400, 'Each label can be up to 30 letters, numbers or spaces (and & \' . - _)');
    if (!out.has(l.toLowerCase())) out.set(l.toLowerCase(), l);
  }
  if (out.size > 5) throw new AuthError(400, 'Up to 5 labels a post');
  return [...out.values()];
}
const dbMessage = (e: unknown, fallback: string) => {
  const m = String((e as { stderr?: string }).stderr ?? '').match(/ERROR:\s+(.*)/);
  if (!m) return fallback;
  const msg = m[1].trim();
  if (/instagram_needs_image/.test(msg)) return 'Instagram posts need an image';
  if (/something_to_post/.test(msg)) return 'Write something or add an image';
  if (/link_url_check|image_url_check/.test(msg)) return 'Links and images must start with https://';
  if (/networks_check/.test(msg)) return 'Choose where to post';
  if (/message_check/.test(msg)) return 'Posts can be up to 2,200 characters';
  if (/row-level security|permission denied/.test(msg)) return 'Your role doesn’t allow this';
  if (/violates (check|not-null|foreign key|unique)/.test(msg)) return fallback;
  return msg;
};
const MEDIA_TYPES: Record<string, { ext: string; magic: number[] }> = {
  'image/jpeg': { ext: 'jpg', magic: [0xff, 0xd8, 0xff] },
  'image/png': { ext: 'png', magic: [0x89, 0x50, 0x4e, 0x47] },
};
export const MEDIA_NAME = /^[0-9a-f]{32}\.(jpg|png)$/;


/** Rows of a CSV (quoted fields, doubled quotes, line breaks inside quotes). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; continue; }
    if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
    else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim()));
}
/** A wall-clock time in an IANA time zone, as a UTC Date (null if it isn't a real time). */
export function zonedTime(date: string, time: string, tz: string): Date | null {
  const d = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(date.trim()) ?? /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(date.trim());
  const t = /^(\d{1,2}):(\d{2})\s*([AaPp][Mm])?$/.exec(time.trim());
  if (!d || !t) return null;
  const [y, mo, da] = d[1].length === 4 ? [+d[1], +d[2], +d[3]] : [+d[3], +d[1], +d[2]];
  let h = +t[1]; const mi = +t[2], ap = t[3]?.toLowerCase();
  if (ap) { if (h < 1 || h > 12) return null; h = (h % 12) + (ap === 'pm' ? 12 : 0); }
  if (mo < 1 || mo > 12 || da < 1 || da > 31 || h > 23 || mi > 59) return null;
  let fmt: Intl.DateTimeFormat;
  try { fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }); } catch { return null; }
  const want = Date.UTC(y, mo - 1, da, h, mi);
  const offset = (ms: number) => { const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map(x => [x.type, x.value])); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - ms; };
  let utc = want - offset(want); utc = want - offset(utc);
  const back = new Date(utc + offset(utc));
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== da || back.getUTCHours() !== h || back.getUTCMinutes() !== mi) return null;
  return new Date(utc);
}
const NET_ALIAS: Record<string, Network> = { facebook: 'facebook', fb: 'facebook', instagram: 'instagram', ig: 'instagram', x: 'x', twitter: 'x',
  linkedin: 'linkedin', google: 'google', gbp: 'google', 'google business profile': 'google', 'business profile': 'google', tiktok: 'tiktok', youtube: 'youtube', yt: 'youtube', threads: 'threads', bluesky: 'bluesky', bsky: 'bluesky', pinterest: 'pinterest', pin: 'pinterest' };
export const BULK_MAX = 100;

const UTM: Record<Network, [string, string]> = { facebook: ['facebook', 'social'], instagram: ['instagram', 'social'], x: ['x', 'social'], linkedin: ['linkedin', 'social'], google: ['google', 'organic'], tiktok: ['tiktok', 'social'], youtube: ['youtube', 'social'], threads: ['threads', 'social'], bluesky: ['bluesky', 'social'], pinterest: ['pinterest', 'social'] };
/** The link with UTM tags for a network (source, medium, campaign). Links that already carry any utm_ tag, and anything
 * that isn't an http(s) address, come back unchanged. */
export function tagLink(url: string, network: Network, campaign: string): string {
  let u: URL;
  try { u = new URL(url); } catch { return url; }
  if (!/^https?:$/.test(u.protocol) || [...u.searchParams.keys()].some(k => /^utm_/i.test(k))) return url;
  const [source, medium] = UTM[network];
  u.searchParams.append('utm_source', source); u.searchParams.append('utm_medium', medium); u.searchParams.append('utm_campaign', campaign);
  return u.toString();
}

export function createSocial(o: { db: DbConfig; connections: Connections; meta: Meta; x?: X; linkedIn?: LinkedIn; google?: Google; tiktok?: TikTok; youtube?: YouTube; threads?: Threads; bluesky?: Bluesky; pinterest?: Pinterest; mediaDir: string; publicUrl: string; now?: () => Date; mailer?: Mailer }) {
  const now = o.now ?? (() => new Date());
  const x = o.x ?? createX();
  const li = o.linkedIn ?? createLinkedIn();
  const tt = o.tiktok ?? createTikTok();
  const yt = o.youtube ?? createYouTube();
  const th = o.threads ?? createThreads();
  const bs = o.bluesky ?? createBluesky();
  const pi = o.pinterest ?? createPinterest();
  /** The client's chosen Pinterest board (the only board, or the one picked in Connected accounts). */
  const pinterestBoard = (clientId: string) => q<{ conn: string; board: string; label: string } | null>(`
    SELECT json_build_object('conn', c.id, 'board', p.external_id, 'label', p.label) FROM connection_properties p JOIN connections c ON c.id = p.connection_id
    WHERE p.client_id = :'c'::uuid AND p.kind = 'pinterest_board' AND c.status = 'connected'
      AND (p.selected OR (SELECT count(*) FROM connection_properties y WHERE y.connection_id = c.id AND y.kind = 'pinterest_board') = 1)
    ORDER BY p.selected DESC, c.connected_at DESC LIMIT 1;`, { c: clientId });
  /** The client's connected Bluesky account (the newest open connection). */
  const blueskyAccount = (clientId: string) => q<{ conn: string; label: string } | null>(`
    SELECT json_build_object('conn', c.id, 'label', p.label) FROM connection_properties p JOIN connections c ON c.id = p.connection_id
    WHERE p.client_id = :'c'::uuid AND p.kind = 'bluesky_account' AND c.status = 'connected' ORDER BY c.connected_at DESC LIMIT 1;`, { c: clientId });
  /** The client's connected Threads profile (the newest open connection). */
  const threadsAccount = (clientId: string) => q<{ conn: string; user: string; label: string } | null>(`
    SELECT json_build_object('conn', c.id, 'user', p.external_id, 'label', p.label) FROM connection_properties p JOIN connections c ON c.id = p.connection_id
    WHERE p.client_id = :'c'::uuid AND p.kind = 'threads_account' AND c.status = 'connected' ORDER BY c.connected_at DESC LIMIT 1;`, { c: clientId });
  /** The client's chosen YouTube channel on an open Google connection. */
  const youtubeChannel = (clientId: string) => o.connections.selected(clientId, ['youtube_channel']).find(l => l.status === 'connected') ?? null;
  /** The client's connected TikTok account for posting (the newest open connection). */
  const tiktokAccount = (clientId: string) => q<{ conn: string; name: string } | null>(`
    SELECT json_build_object('conn', c.id, 'name', p.label) FROM connection_properties p JOIN connections c ON c.id = p.connection_id
    WHERE p.client_id = :'c'::uuid AND p.kind = 'tiktok_account' AND c.status = 'connected' ORDER BY c.connected_at DESC LIMIT 1;`, { c: clientId });
  /** The client's chosen Business Profile location on an open Google connection. */
  const gbpLocation = (clientId: string) => o.connections.selected(clientId, ['gbp_location']).find(l => l.status === 'connected') ?? null;
  /** The client's chosen LinkedIn company page (the selected one, else the only one) on an open connection. */
  const linkedInPage = (clientId: string) => q<{ conn: string; org: string; label: string } | null>(`
    SELECT json_build_object('conn', c.id, 'org', p.external_id, 'label', p.label) FROM connection_properties p JOIN connections c ON c.id = p.connection_id
    WHERE p.client_id = :'c'::uuid AND p.kind = 'linkedin_page' AND c.status = 'connected'
      AND (p.selected OR (SELECT count(*) FROM connection_properties y WHERE y.connection_id = c.id AND y.kind = 'linkedin_page') = 1)
    ORDER BY p.selected DESC, c.connected_at DESC LIMIT 1;`, { c: clientId });
  /** The client's connected X account (the newest open connection). */
  const xAccount = (clientId: string) => q<{ conn: string; username: string } | null>(`
    SELECT json_build_object('conn', c.id, 'username', ltrim(p.label, '@')) FROM connection_properties p JOIN connections c ON c.id = p.connection_id
    WHERE p.client_id = :'c'::uuid AND p.kind = 'x_account' AND c.status = 'connected' ORDER BY c.connected_at DESC LIMIT 1;`, { c: clientId });
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const sys = (actor: string, id: string, set: string, vars: Record<string, string> = {}) =>
    q<Post>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      UPDATE social_posts SET ${set} WHERE id = :'id'::uuid RETURNING to_json(social_posts.*); COMMIT;`, { ...vars, actor, id });

  function context(m: Member, id: string) {
    const c = as<{ edit: boolean; approve: boolean; mode: string; post: Post | null }>(m, `
      SELECT json_build_object('edit', current_can('social', 'edit'), 'approve', current_can('social', 'approve'),
        'mode', (SELECT live_actions FROM agencies WHERE id = current_agency_id()),
        'post', (SELECT to_json(p) FROM social_posts p WHERE p.id = :'id'::uuid));`, { id });
    if (!c.post) throw new AuthError(404, 'Post not found');
    return c as { edit: boolean; approve: boolean; mode: string; post: Post };
  }

  function overview(m: Member, clientId: string) {
    const d = as<{ ok: boolean; edit: boolean; approve: boolean; mode: string; posts: Post[] }>(m, `
      SELECT json_build_object('ok', can_reach_client(:'c'::uuid) AND current_can('social', 'view'),
        'edit', current_can('social', 'edit'), 'approve', current_can('social', 'approve'),
        'mode', (SELECT live_actions FROM agencies WHERE id = current_agency_id()),
        'posts', (SELECT coalesce(json_agg(to_jsonb(p) || jsonb_build_object('metrics', (SELECT coalesce(jsonb_object_agg(x.network, jsonb_build_object('likes', x.likes, 'comments', x.comments, 'shares', x.shares, 'views', x.views, 'at', x.checked_at)), '{}')
                    FROM social_metrics x WHERE x.post_id = p.id AND x.error IS NULL), 'notes', (SELECT count(*) FROM social_post_notes n WHERE n.post_id = p.id AND n.removed_at IS NULL)) ORDER BY coalesce(p.scheduled_at, p.published_at, p.created_at) DESC), '[]')
                  FROM social_posts p WHERE p.client_id = :'c'::uuid));`, { c: clientId });
    if (!d.ok) throw new AuthError(403, 'Your role doesn’t include social for this client');
    const pages = q<{ id: string; label: string }[]>(`
      SELECT coalesce(json_agg(DISTINCT jsonb_build_object('id', p.external_id, 'label', p.label)), '[]')
      FROM connection_properties p JOIN connections c ON c.id = p.connection_id
      WHERE p.client_id = :'c'::uuid AND p.kind = 'meta_page' AND c.status <> 'disconnected';`, { c: clientId });
    const xa = xAccount(clientId);
    const lp = linkedInPage(clientId), gl = gbpLocation(clientId);
    return { ...d, pages, xAccount: xa ? `@${xa.username}` : null, xLimit: X_LIMIT, linkedInPage: lp ? lp.label : null, gbpLocation: gl ? gl.label : null, gbpLimit: GBP_LIMIT, tiktokAccount: tiktokAccount(clientId)?.name ?? null, tiktokLimit: TIKTOK_TITLE_LIMIT, youtubeChannel: youtubeChannel(clientId)?.label ?? null, threadsAccount: threadsAccount(clientId)?.label ?? null, threadsLimit: THREADS_LIMIT, blueskyAccount: blueskyAccount(clientId)?.label ?? null, blueskyLimit: BLUESKY_LIMIT, pinterestBoard: pinterestBoard(clientId)?.label ?? null, pinterestLimit: PINTEREST_LIMIT, pinterestConnected: !!q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM connection_properties p JOIN connections c ON c.id = p.connection_id WHERE p.client_id = :'c'::uuid AND p.kind = 'pinterest_board' AND c.status = 'connected'));`, { c: clientId }), linkTracking: linkTracking(clientId), avoid: avoidWords(clientId), mix: mixTargets(clientId) };
  }

  function saveDraft(m: Member, clientId: string, id: string | null, b: Record<string, unknown>): Post {
    const s = (k: string, max = 2200) => (typeof b[k] === 'string' ? (b[k] as string).trim().slice(0, max) : '');
    const nets = (Array.isArray(b.networks) ? b.networks : ['facebook']).map(String).filter(n => (NETWORKS as string[]).includes(n));
    if (!nets.length) throw new AuthError(400, 'Choose where to post');
    const at = s('scheduled_at', 40);
    if (at && Number.isNaN(Date.parse(at))) throw new AuthError(400, 'Choose a valid date and time');
    const v = { page: s('page_id', 40), nets: `{${[...new Set(nets)].join(',')}}`, msg: s('message'), fc: s('first_comment'), link: s('link_url', 500), img: s('image_url', 500),
                at: at ? new Date(at).toISOString() : '', labels: JSON.stringify(cleanLabels(b.labels)), vid: s('video_id', 40),
                ttp: (TIKTOK_PRIVACY as readonly string[]).includes(s('tiktok_privacy', 40)) ? s('tiktok_privacy', 40) : '',
                ttc: String(b.tiktok_comments === true), ttd: String(b.tiktok_duet === true), tts: String(b.tiktok_stitch === true),
                ttm: ['own_brand', 'paid_partnership'].includes(s('tiktok_promo', 20)) ? s('tiktok_promo', 20) : 'none',
                ytt: s('youtube_title', 100).replace(/[<>]/g, ''), ytp: ['public', 'unlisted', 'private'].includes(s('youtube_privacy', 20)) ? s('youtube_privacy', 20) : '',
                ytk: b.youtube_kids === true ? 'true' : b.youtube_kids === false ? 'false' : '', yts: String(b.youtube_synthetic === true), st: String(b.story === true) };
    if (b.story === true && nets.some(n => n !== 'facebook' && n !== 'instagram')) throw new AuthError(400, 'Stories go to Facebook and Instagram only; untick the other networks or turn off Story');
    const ntIn = b.network_texts && typeof b.network_texts === 'object' && !Array.isArray(b.network_texts) ? b.network_texts as Record<string, unknown> : {};
    const nt: Record<string, string> = {};
    for (const n of nets) { const t = typeof ntIn[n] === 'string' ? (ntIn[n] as string).trim() : ''; if (t.length > 2200) throw new AuthError(400, 'Each network’s text can be up to 2,200 characters'); if (t && t !== v.msg) nt[n] = t; }
    const more = [...new Set((Array.isArray(b.more_images) ? b.more_images : []).map(x => String(x).trim()).filter(Boolean))].filter(u => u !== v.img);
    if (more.length && !v.img) v.img = more.shift()!;
    if (more.length > MAX_IMAGES - 1) throw new AuthError(400, `A post can have up to ${MAX_IMAGES} images`);
    if (more.some(u => u.length > 500 || !/^https:\/\/\S+$/.test(u))) throw new AuthError(400, 'Links and images must start with https://');
    const vm = JSON.stringify(more);
    const alts = (Array.isArray(b.image_alts) ? b.image_alts : []).map(x => String(x ?? '').trim().replace(/\s+/g, ' ')).slice(0, v.img ? 1 + more.length : 0);
    if (alts.some(a => a.length > ALT_LIMIT)) throw new AuthError(400, `Image descriptions can be up to ${ALT_LIMIT} characters`);
    while (alts.length && !alts[alts.length - 1]) alts.pop();
    const va = JSON.stringify(alts);
    const rw = Number(b.repeat_weeks) || 0, rt = Number(b.repeat_times) || 0;
    if (rw && (!Number.isInteger(rw) || rw < 1 || rw > 12)) throw new AuthError(400, 'Repeat every 1 to 12 weeks');
    if (rw && (!Number.isInteger(rt) || rt < 1 || rt > 52)) throw new AuthError(400, 'Repeat 1 to 52 more times');
    const vr = { rw: rw ? String(rw) : '', rt: rw ? String(rt) : '0' };
    if (v.vid) {
      if (v.img) throw new AuthError(400, 'A post can have images or a video, not both');
      if (!/^[0-9a-f-]{36}$/i.test(v.vid) || !as<boolean>(m, `SELECT to_json(EXISTS (SELECT 1 FROM video_files WHERE id = :'v'::uuid AND client_id = :'c'::uuid AND status = 'ready'));`, { v: v.vid, c: clientId }))
        throw new AuthError(400, 'Choose a ready video from this client’s video library');
    }
    const cols = `page_id = :'page', networks = :'nets'::text[], message = :'msg', first_comment = :'fc', link_url = :'link', image_url = :'img', scheduled_at = nullif(:'at', '')::timestamptz, video_id = nullif(:'vid', '')::uuid,
      labels = ARRAY(SELECT jsonb_array_elements_text(:'labels'::jsonb)), more_images = ARRAY(SELECT jsonb_array_elements_text(:'more'::jsonb)), image_alts = ARRAY(SELECT jsonb_array_elements_text(:'alts'::jsonb)),
      tiktok_privacy = :'ttp', tiktok_comments = :'ttc'::boolean, tiktok_duet = :'ttd'::boolean, tiktok_stitch = :'tts'::boolean, tiktok_promo = :'ttm',
      network_texts = :'nt'::jsonb, youtube_title = :'ytt', youtube_privacy = :'ytp', youtube_kids = nullif(:'ytk', '')::boolean, youtube_synthetic = :'yts'::boolean, story = :'st'::boolean, repeat_weeks = nullif(:'rw', '')::int, repeat_left = :'rt'::int`;
    try {
      if (id) {
        const r = as<Post | null>(m, `UPDATE social_posts SET ${cols} WHERE id = :'id'::uuid AND client_id = :'c'::uuid RETURNING to_json(social_posts.*);`, { ...v, ...vr, nt: JSON.stringify(nt), more: vm, alts: va, id, c: clientId });
        if (!r) throw new AuthError(403, 'Only drafts can be edited, by someone with Social edit access');
        return r;
      }
      return as<Post>(m, `
        INSERT INTO social_posts (client_id) VALUES (:'c'::uuid) RETURNING id \\gset
        UPDATE social_posts SET ${cols} WHERE id = :'id'::uuid RETURNING to_json(social_posts.*);`, { ...v, ...vr, nt: JSON.stringify(nt), more: vm, alts: va, c: clientId });
    } catch (e) {
      if (e instanceof AuthError) throw e;
      throw new AuthError(400, dbMessage(e, 'Check the post'));
    }
  }

  const xText = (p: Post) => (p.link_url && !p.message.includes(p.link_url) ? `${p.message}\n\n${p.link_url}` : p.message).trim();
  /** The post with its text for one network: that network's own text when it has one. */
  const asNet = (p: Post, n: Network): Post => (p.network_texts?.[n] ? { ...p, message: p.network_texts[n]! } : p);
  function ready(p: Post) {
    const pn = (n: Network) => asNet(p, n);
    const avoid = avoidWords(p.client_id);
    if (avoid.length) {
      const hit = avoidedIn([p.message, p.first_comment ?? '', ...p.networks.map(n => p.network_texts?.[n] ?? '')].join('\n'), avoid);
      if (hit.length) throw new AuthError(400, `This post uses ${hit.map(w => `“${w}”`).join(', ')}, on this client’s words to avoid. Change the text, or the list (Social tab, Words to avoid in posts).`);
    }
    const meta = p.networks.some(n => n === 'facebook' || n === 'instagram');
    if (meta && !p.page_id) throw new AuthError(400, 'Choose the Facebook Page to post as');
    if (!p.message && !Object.values(p.network_texts ?? {}).some(Boolean) && !p.image_url && !p.video_id) throw new AuthError(400, 'Write something or add an image or video');
    if (p.story) {
      if (!p.image_url && !p.video_id) throw new AuthError(400, 'A Story needs an image or a video');
      if (postImages(p).length > 1) throw new AuthError(400, 'A Story takes one image or one video; keep one image');
      if (p.first_comment?.trim()) throw new AuthError(400, 'Stories can’t have a first comment; clear it');
      if (p.video_id && (videoFile(p.video_id)?.duration ?? 0) > 60) throw new AuthError(400, 'Story videos can be up to 60 seconds; trim it in the Video tab');
    }
    if (p.video_id) {
      const vf = videoFile(p.video_id);
      if (!vf) throw new AuthError(400, 'That video is no longer in the video library');
      const mb = vf.bytes / 1024 / 1024;
      if (p.networks.includes('google')) throw new AuthError(400, 'Google Business Profile doesn’t take video posts here; untick it');
      if (p.networks.includes('instagram') && !p.story && (vf.duration < 3 || vf.duration > 900)) throw new AuthError(400, 'Instagram Reels must be 3 seconds to 15 minutes long');
      if (p.networks.includes('x') && (vf.duration > 140 || mb > 512)) throw new AuthError(400, 'X takes videos up to 2 minutes 20 seconds and 512 MB; trim it in the Video tab');
      if (p.networks.includes('linkedin') && (vf.duration < 3 || vf.duration > 1800 || mb > 500)) throw new AuthError(400, 'LinkedIn takes videos from 3 seconds to 30 minutes, up to 500 MB');
    }
    if (p.networks.includes('instagram') && !p.image_url && !p.video_id) throw new AuthError(400, 'Instagram posts need an image or a video');
    const imgs = postImages(p), many = imgs.length > 1;
    if (many) {
      if (p.video_id) throw new AuthError(400, 'A post can have images or a video, not both');
      if (imgs.length > MAX_IMAGES) throw new AuthError(400, `A post can have up to ${MAX_IMAGES} images`);
      if (p.networks.includes('google')) throw new AuthError(400, 'Google Business Profile posts take one image; untick it or keep one image');
      if (p.networks.includes('pinterest')) throw new AuthError(400, 'Pins here take one image; untick Pinterest or keep one image');
      for (const n of ['x', 'bluesky'] as const) if (p.networks.includes(n) && imgs.length > FOUR_IMAGES) throw new AuthError(400, `${n === 'x' ? 'X' : 'Bluesky'} takes up to ${FOUR_IMAGES} images a post`);
    }
    if (p.networks.includes('x')) {
      if (!xAccount(p.client_id)) throw new AuthError(400, 'Connect the client’s X account first (Connected accounts)');
      const n = xLength(xText(pn('x')));
      if (n > X_LIMIT) throw new AuthError(400, `X posts can be up to ${X_LIMIT} characters (a link counts as 23); this one is ${n}`);
      if (imgs.some(u => !localMedia(u))) throw new AuthError(400, `For X, upload the image${many ? 's' : ''} in ` + BRAND);
    }
    if (p.networks.includes('google')) {
      if (!gbpLocation(p.client_id)) throw new AuthError(400, 'Choose the client’s Business Profile location first (Connected accounts, Google)');
      const gm = pn('google').message;
      if (!gm) throw new AuthError(400, 'Google Business Profile posts need text');
      if (gm.length > GBP_LIMIT) throw new AuthError(400, `Google Business Profile posts can be up to ${GBP_LIMIT.toLocaleString('en-US')} characters; this one is ${gm.length}`);
    }
    if (p.networks.includes('pinterest')) {
      if (!pinterestBoard(p.client_id)) throw new AuthError(400, 'Connect the client’s Pinterest account and choose the board first (Connected accounts)');
      if (p.video_id) throw new AuthError(400, 'Video Pins aren’t supported here yet; untick Pinterest for video posts');
      if (!p.image_url) throw new AuthError(400, 'Pinterest posts need an image');
      const n = Array.from(pn('pinterest').message.trim()).length;
      if (n > PINTEREST_LIMIT) throw new AuthError(400, `Pinterest descriptions can be up to ${PINTEREST_LIMIT} characters; this one is ${n}`);
      if (p.link_url && p.link_url.length > 2048) throw new AuthError(400, 'Pinterest links can be up to 2,048 characters');
    }
    if (p.networks.includes('bluesky')) {
      if (!blueskyAccount(p.client_id)) throw new AuthError(400, 'Connect the client’s Bluesky account first (Connected accounts)');
      if (p.video_id) throw new AuthError(400, 'Bluesky video isn’t supported here yet; untick Bluesky for video posts');
      const n = blueskyLength(xText(pn('bluesky')));
      if (n > BLUESKY_LIMIT) throw new AuthError(400, `Bluesky posts can be up to ${BLUESKY_LIMIT} characters; this one is ${n}`);
      for (const u of imgs) { const img = localFile(u); if (!img) throw new AuthError(400, `For Bluesky, upload the image${many ? 's' : ''} in ` + BRAND); if (img.body.length > BLUESKY_IMAGE_BYTES) throw new AuthError(400, 'Bluesky takes images up to 1 MB'); }
      if (p.first_comment?.trim() && blueskyLength(p.first_comment.trim()) > BLUESKY_LIMIT) throw new AuthError(400, `The first comment is a Bluesky reply too: up to ${BLUESKY_LIMIT} characters`);
    }
    if (p.networks.includes('threads')) {
      if (!threadsAccount(p.client_id)) throw new AuthError(400, 'Connect the client’s Threads profile first (Connected accounts)');
      const t = xText(pn('threads')), n = threadsLength(t);
      if (!t && !p.image_url && !p.video_id) throw new AuthError(400, 'Threads posts need text, an image or a video');
      if (n > THREADS_LIMIT) throw new AuthError(400, `Threads posts can be up to ${THREADS_LIMIT} characters (an emoji counts as several); this one is ${n}`);
      if (threadsLinks(t) > THREADS_MAX_LINKS) throw new AuthError(400, `Threads posts can have up to ${THREADS_MAX_LINKS} links`);
      if (p.video_id) { const vf = videoFile(p.video_id); if (vf && (vf.duration > THREADS_MAX_SECONDS || vf.bytes > 1024 ** 3)) throw new AuthError(400, 'Threads takes videos up to 5 minutes and 1 GB; trim it in the Video tab'); }
      if (p.first_comment?.trim() && threadsLength(p.first_comment.trim()) > THREADS_LIMIT) throw new AuthError(400, `The first comment is a Threads reply too: up to ${THREADS_LIMIT} characters`);
    }
    if (p.networks.includes('youtube')) {
      if (!youtubeChannel(p.client_id)) throw new AuthError(400, 'Choose the client’s YouTube channel first (Connected accounts, Google; reconnect Google if it isn’t listed)');
      if (!p.video_id) throw new AuthError(400, 'YouTube posts need a video from the video library');
      if (!youtubeTitle(p.youtube_title ?? '', pn('youtube').message)) throw new AuthError(400, 'Give the YouTube video a title (or start the text with one)');
      if (!p.youtube_privacy) throw new AuthError(400, 'Choose who can see the YouTube video');
      if (p.youtube_kids == null) throw new AuthError(400, 'Say whether the YouTube video is made for kids');
      if (xText(pn('youtube')).replace(/[<>]/g, '').length > YOUTUBE_DESCRIPTION_LIMIT) throw new AuthError(400, `YouTube descriptions can be up to ${YOUTUBE_DESCRIPTION_LIMIT.toLocaleString('en-US')} characters`);
    }
    if (p.networks.includes('tiktok')) {
      if (!tiktokAccount(p.client_id)) throw new AuthError(400, 'Connect the client’s TikTok account first (Connected accounts)');
      if (!p.video_id) throw new AuthError(400, 'TikTok posts need a video from the video library');
      if (!p.tiktok_privacy) throw new AuthError(400, 'Choose who can see the TikTok video');
      if (p.tiktok_promo === 'paid_partnership' && p.tiktok_privacy === 'SELF_ONLY') throw new AuthError(400, 'Branded content on TikTok can’t be “Only me”');
      if (xText(pn('tiktok')).length > TIKTOK_TITLE_LIMIT) throw new AuthError(400, `TikTok captions can be up to ${TIKTOK_TITLE_LIMIT.toLocaleString('en-US')} characters`);
    }
    if (p.networks.includes('linkedin')) {
      if (!linkedInPage(p.client_id)) throw new AuthError(400, 'Connect the client’s LinkedIn page first (Connected accounts)');
      if (imgs.some(u => !localMedia(u))) throw new AuthError(400, `For LinkedIn, upload the image${many ? 's' : ''} in ` + BRAND);
    }
  }
  /** A ready library video's public address (Meta fetches it from there) and length. */
  const videoFile = (id: string) => q<{ url: string; file: string; bytes: number; type: string; duration: number } | null>(`SELECT json_build_object('url', :'b' || '/video/' || file_name,
    'file', file_name, 'bytes', bytes, 'type', content_type, 'duration', duration) FROM video_files WHERE id = :'id'::uuid AND status = 'ready';`, { id, b: o.publicUrl.replace(/\/$/, '') });
  /** Reads a library video from disk a piece at a time (for X and LinkedIn, which take the bytes rather than an address). */
  const videoReader = (file: string) => async (offset: number, length: number) => {
    const fh = await openFile(join(o.mediaDir, 'video', file), 'r');
    try { const buf = Buffer.alloc(length); const { bytesRead } = await fh.read(buf, 0, length, offset); return buf.subarray(0, bytesRead); }
    finally { await fh.close(); }
  };
  /** An image uploaded to Ordix (needed for X, which takes the image's bytes rather than an address). */
  function localMedia(url: string): Buffer | null {
    return localFile(url)?.body ?? null;
  }
  /** An uploaded image's bytes and type. */
  function localFile(url: string): { body: Buffer; type: string } | null {
    const prefix = `${o.publicUrl.replace(/\/$/, '')}/media/`;
    return url.startsWith(prefix) ? media(url.slice(prefix.length)) : null;
  }
  const future = (p: Post) => !!p.scheduled_at && Date.parse(p.scheduled_at) > now().getTime() + 30_000;

  /** Publishes to each chosen network; one failing doesn't stop the other. */
  async function publish(actor: string, p: Post): Promise<Post> {
    sys(actor, p.id, `status = 'publishing'`);
    const results: Post['results'] = {};
    const lt = linkTracking(p.client_id);
    /** The post as sent to one network: with link tracking on, its link (also where it appears in the text) gets UTM tags. */
    const forNet = (n: Network): Post => {
      const pn = asNet(p, n);
      if (!lt.enabled || !pn.link_url) return pn;
      const link = tagLink(pn.link_url, n, lt.campaign);
      return link === pn.link_url ? pn : { ...pn, link_url: link, message: pn.message.split(pn.link_url).join(link) };
    };
    const known = (e: unknown) => e instanceof MetaError || e instanceof AuthError || e instanceof XError || e instanceof LinkedInError || e instanceof GoogleError || e instanceof TikTokError || e instanceof YouTubeError || e instanceof ThreadsError || e instanceof BlueskyError || e instanceof PinterestError;
    const metaNets = p.networks.filter(n => n === 'facebook' || n === 'instagram');
    if (metaNets.length) {
      const conn = q<string | null>(`
        SELECT to_json(c.id) FROM connection_properties pr JOIN connections c ON c.id = pr.connection_id
        WHERE pr.client_id = :'c'::uuid AND pr.kind = 'meta_page' AND pr.external_id = :'pg' AND c.status = 'connected'
        ORDER BY c.connected_at DESC LIMIT 1;`, { c: p.client_id, pg: p.page_id });
      try {
        if (!conn) throw new AuthError(409, 'The Meta account for this Page isn’t connected. Reconnect it in Connected accounts.');
        const token = await o.connections.accessToken(conn);
        const video = p.video_id ? videoFile(p.video_id)?.url : undefined;
        if (p.video_id && !video) throw new AuthError(409, 'That video is no longer in the video library');
        for (const n of metaNets) {
          try {
            const pn = forNet(n);
            results[n] = n === 'facebook'
              ? await o.meta.publishToPage(token, p.page_id, { message: pn.message, link: pn.link_url || undefined, image: p.image_url || undefined, images: postImages(p), alts: postAlts(p), video, story: !!p.story })
              : await o.meta.publishToInstagram(token, p.page_id, { caption: xText(pn), image: p.image_url || undefined, images: postImages(p), alts: postAlts(p), video, story: !!p.story });
            if (p.first_comment?.trim() && !p.story && results[n]?.id) {
              try { results[n]!.firstCommentId = (await o.meta.commentOnPost(token, p.page_id, n as 'facebook' | 'instagram', results[n]!.id!, p.first_comment.trim())).id; }
              catch (e) { if (!known(e)) throw e; results[n]!.firstCommentError = (e as Error).message; }
            }
          } catch (e) {
            if (!known(e)) throw e;
            results[n] = { error: (e as Error).message };
          }
        }
      } catch (e) {
        const msg = known(e) ? (e as Error).message : 'Publishing failed. Try again.';
        for (const n of metaNets) results[n] ??= { error: msg };
      }
    }
    if (p.networks.includes('x')) {
      try {
        const acct = xAccount(p.client_id);
        if (!acct) throw new AuthError(409, 'The client’s X account isn’t connected. Reconnect it in Connected accounts.');
        const token = await o.connections.accessToken(acct.conn);
        const imgs = postImages(p).map(localMedia);
        if (imgs.some(b => !b)) throw new AuthError(400, 'For X, upload the images in ' + BRAND);
        const vf = p.video_id ? videoFile(p.video_id) : null;
        if (p.video_id && !vf) throw new AuthError(409, 'That video is no longer in the video library');
        const mediaIds: string[] = [];
        if (vf) mediaIds.push(await x.uploadVideo(token, { bytes: Number(vf.bytes), type: vf.type, chunk: videoReader(vf.file) }));
        else for (const [i, b] of imgs.entries()) {
          const id = await x.uploadImage(token, b!);
          const alt = postAlts(p)[i];
          if (alt) await x.altText(token, id, alt);
          mediaIds.push(id);
        }
        results.x = await x.post(token, acct.username, { text: xText(forNet('x')), mediaIds });
      } catch (e) {
        results.x = { error: known(e) ? (e as Error).message : 'Publishing to X failed. Try again.' };
      }
    }
    if (p.networks.includes('linkedin')) {
      try {
        const page = linkedInPage(p.client_id);
        if (!page) throw new AuthError(409, 'The client’s LinkedIn page isn’t connected. Reconnect LinkedIn in Connected accounts.');
        const token = await o.connections.accessToken(page.conn);
        const imgs = postImages(p).map(localMedia);
        if (imgs.some(b => !b)) throw new AuthError(400, 'For LinkedIn, upload the images in ' + BRAND);
        const vf = p.video_id ? videoFile(p.video_id) : null;
        if (p.video_id && !vf) throw new AuthError(409, 'That video is no longer in the video library');
        const ids: string[] = [];
        if (vf) ids.push(await li.uploadVideo(token, page.org, { bytes: Number(vf.bytes), chunk: videoReader(vf.file) }));
        else for (const b of imgs) ids.push(await li.uploadImage(token, page.org, b!));
        results.linkedin = await li.post(token, page.org, { text: xText(forNet('linkedin')), image: ids[0], images: ids.length > 1 ? ids : undefined, altText: vf ? undefined : postAlts(p)[0] || undefined, alts: postAlts(p) });
        if (p.first_comment?.trim() && results.linkedin.id) {
          try { results.linkedin.firstCommentId = (await li.comment(token, page.org, results.linkedin.id, p.first_comment.trim())).id; }
          catch (e) { if (!known(e)) throw e; results.linkedin.firstCommentError = (e as Error).message; }
        }
      } catch (e) {
        results.linkedin = { error: known(e) ? (e as Error).message : 'Publishing to LinkedIn failed. Try again.' };
      }
    }
    if (p.networks.includes('tiktok')) {
      try {
        const acct = tiktokAccount(p.client_id);
        if (!acct) throw new AuthError(409, 'The client’s TikTok account isn’t connected. Reconnect it in Connected accounts.');
        const vf = p.video_id ? videoFile(p.video_id) : null;
        if (!vf) throw new AuthError(409, 'That video is no longer in the video library');
        const token = await o.connections.accessToken(acct.conn);
        // TikTok asks for the creator's current options before each post: the audience must be one of them.
        const cr = await tt.creator(token);
        if (!cr.privacy.includes(p.tiktok_privacy!)) throw new AuthError(409, `That audience isn’t available for this TikTok account now (it allows ${cr.privacy.map(v => TIKTOK_LABEL[v] ?? v).join(', ')}). Change it and post again.`);
        if (vf.duration > cr.maxSeconds) throw new AuthError(409, `This TikTok account takes videos up to ${Math.floor(cr.maxSeconds / 60)} minutes ${cr.maxSeconds % 60 ? `${cr.maxSeconds % 60} seconds` : ''}`.trim());
        const publishId = await tt.postVideo(token, { title: xText(forNet('tiktok')), privacy: p.tiktok_privacy!, comments: !!p.tiktok_comments && !cr.commentOff,
          duet: !!p.tiktok_duet && !cr.duetOff, stitch: !!p.tiktok_stitch && !cr.stitchOff, promo: p.tiktok_promo ?? 'none', bytes: Number(vf.bytes), type: vf.type, chunk: videoReader(vf.file) });
        results.tiktok = { id: publishId, publishId, pending: true };   // TikTok finishes in the background; checkTikTok follows it up
      } catch (e) {
        results.tiktok = { error: known(e) ? (e as Error).message : 'Publishing to TikTok failed. Try again.' };
      }
    }
    if (p.networks.includes('pinterest')) {
      try {
        const b = pinterestBoard(p.client_id);
        if (!b) throw new AuthError(409, 'The client’s Pinterest board isn’t connected. Reconnect Pinterest in Connected accounts.');
        if (!p.image_url) throw new AuthError(400, 'Pinterest posts need an image');
        const pp = forNet('pinterest');
        // No first comment: Pinterest's API doesn't post comments.
        results.pinterest = await pi.pin(await o.connections.accessToken(b.conn), { board: b.board, title: pinterestTitle(null, pp.message), description: pp.message.trim(), link: pp.link_url || undefined, image: p.image_url, alt: postAlts(p)[0] || undefined });
      } catch (e) {
        results.pinterest = { error: known(e) ? (e as Error).message : 'Publishing to Pinterest failed. Try again.' };
      }
    }
    if (p.networks.includes('bluesky')) {
      try {
        const acct = blueskyAccount(p.client_id);
        if (!acct) throw new AuthError(409, 'The client’s Bluesky account isn’t connected. Reconnect it in Connected accounts.');
        const imgs = postImages(p).map(localFile);
        if (imgs.some(f => !f)) throw new AuthError(400, 'For Bluesky, upload the images in ' + BRAND);
        const sess = await o.connections.blueskySession(acct.conn);
        const r = await bs.post(sess, { text: xText(forNet('bluesky')), images: (imgs as { body: Buffer; type: string }[]).map((f, i) => ({ ...f, alt: postAlts(p)[i] })) });
        results.bluesky = { id: r.id, url: r.url };
        if (p.first_comment?.trim()) {
          try { results.bluesky.firstCommentId = (await bs.post(sess, { text: p.first_comment.trim(), replyTo: { uri: r.id, cid: r.cid } })).id; }
          catch (e) { if (!known(e)) throw e; results.bluesky.firstCommentError = (e as Error).message; }
        }
      } catch (e) {
        results.bluesky = { error: known(e) ? (e as Error).message : 'Publishing to Bluesky failed. Try again.' };
      }
    }
    if (p.networks.includes('threads')) {
      try {
        const acct = threadsAccount(p.client_id);
        if (!acct) throw new AuthError(409, 'The client’s Threads profile isn’t connected. Reconnect it in Connected accounts.');
        const vf = p.video_id ? videoFile(p.video_id) : null;
        if (p.video_id && !vf) throw new AuthError(409, 'That video is no longer in the video library');
        const token = await o.connections.accessToken(acct.conn);
        const tp = forNet('threads');
        // The text carries the link (Threads shows the first link as a card), so no separate link attachment.
        results.threads = await th.post(token, acct.user, { text: xText(tp), image: vf ? undefined : p.image_url || undefined, images: vf ? undefined : postImages(p), alts: vf ? undefined : postAlts(p), video: vf?.url });
        if (p.first_comment?.trim() && results.threads.id) {
          try { results.threads.firstCommentId = (await th.post(token, acct.user, { text: p.first_comment.trim(), replyTo: results.threads.id })).id; }
          catch (e) { if (!known(e)) throw e; results.threads.firstCommentError = (e as Error).message; }
        }
      } catch (e) {
        results.threads = { error: known(e) ? (e as Error).message : 'Publishing to Threads failed. Try again.' };
      }
    }
    if (p.networks.includes('youtube')) {
      try {
        const ch = youtubeChannel(p.client_id);
        if (!ch) throw new AuthError(409, 'The client’s YouTube channel isn’t connected. Reconnect Google in Connected accounts.');
        const vf = p.video_id ? videoFile(p.video_id) : null;
        if (!vf) throw new AuthError(409, 'That video is no longer in the video library');
        const yp = forNet('youtube');
        const id = await yt.upload(await o.connections.accessToken(ch.conn), { title: youtubeTitle(p.youtube_title ?? '', yp.message), description: xText(yp).replace(/[<>]/g, ''),
          privacy: p.youtube_privacy as 'public' | 'unlisted' | 'private', forKids: !!p.youtube_kids, synthetic: !!p.youtube_synthetic, bytes: Number(vf.bytes), type: vf.type, chunk: videoReader(vf.file) });
        results.youtube = { id, url: `https://www.youtube.com/watch?v=${id}` };
      } catch (e) {
        results.youtube = { error: known(e) ? (e as Error).message : 'Publishing to YouTube failed. Try again.' };
      }
    }
    if (p.networks.includes('google')) {
      try {
        if (!o.google) throw new AuthError(503, 'Google Business Profile posting isn’t set up');
        const loc = gbpLocation(p.client_id);
        if (!loc) throw new AuthError(409, 'The client’s Google connection or Business Profile location isn’t ready. Reconnect Google in Connected accounts.');
        const today = q<number>(`SELECT to_json(count(*)) FROM gbp_posts WHERE client_id = :'c'::uuid AND posted_at > now() - interval '1 day';`, { c: p.client_id });
        if (today >= GBP_PER_DAY) throw new AuthError(429, `That’s ${GBP_PER_DAY} Business Profile posts for this client today`);
        const gp = forNet('google');
        const cta = /^https:\/\//.test(gp.link_url) ? { callToAction: { actionType: 'LEARN_MORE', url: gp.link_url } } : {};
        const media = p.image_url ? { media: [{ mediaFormat: 'PHOTO' as const, sourceUrl: p.image_url }] } : {};
        let made: { name: string; searchUrl?: string };
        try { made = await o.google.gbpCreatePost(await o.connections.accessToken(loc.conn), loc.ext, { summary: gp.message, ...cta, ...media }); }
        catch (e) { throw gbpError(e); }
        q(`BEGIN; SELECT set_config('app.actor', :'by', true) \\g /dev/null
          INSERT INTO gbp_posts (agency_id, client_id, location, google_name, summary, cta_type, cta_url, search_url, posted_by)
            SELECT agency_id, id, :'l', :'n', :'s', nullif(:'ct', ''), nullif(:'cu', ''), nullif(:'su', ''), :'by' FROM clients WHERE id = :'c'::uuid; SELECT 'null'::json; COMMIT;`,
          { by: actor, c: p.client_id, l: loc.ext, n: String(made.name ?? ''), s: gp.message, ct: 'callToAction' in cta ? 'LEARN_MORE' : '', cu: 'callToAction' in cta ? gp.link_url : '', su: made.searchUrl ?? '' });
        results.google = { id: String(made.name ?? ''), ...(made.searchUrl ? { url: made.searchUrl } : {}) };
      } catch (e) {
        results.google = { error: known(e) ? (e as Error).message : 'Publishing to Google Business Profile failed. Try again.' };
      }
    }
    const ok = p.networks.filter(n => results[n]?.id).length;
    const status = ok === p.networks.length ? 'published' : ok ? 'partly_published' : 'failed';
    const done = sys(actor, p.id, `status = :'s', results = :'r'::jsonb, published_at = CASE WHEN :'s' = 'failed' THEN published_at ELSE now() END`,
      { s: status, r: JSON.stringify(results) });
    if (status !== 'failed' && done.repeat_weeks) repeatNext(done);
    return done;
  }

  /** Schedules the next copy of a repeating post (same content, settings and labels) and moves the remaining repeats
   *  to it. The next date is the post's planned time plus the interval, at least ten minutes from now. */
  function repeatNext(p: Post) {
    q(`BEGIN; SELECT set_config('app.actor', 'system:repeat', true) \\g /dev/null
      INSERT INTO social_posts (agency_id, client_id, page_id, networks, message, link_url, image_url, more_images, image_alts, first_comment, labels, video_id,
          tiktok_privacy, tiktok_comments, tiktok_duet, tiktok_stitch, tiktok_promo, youtube_title, youtube_privacy, youtube_kids, youtube_synthetic, story,
          scheduled_at, status, repeat_weeks, repeat_left, repeat_of, created_by)
        SELECT agency_id, client_id, page_id, networks, message, link_url, image_url, more_images, image_alts, first_comment, labels, video_id,
          tiktok_privacy, tiktok_comments, tiktok_duet, tiktok_stitch, tiktok_promo, youtube_title, youtube_privacy, youtube_kids, youtube_synthetic, story,
          greatest(coalesce(scheduled_at, published_at, now()) + make_interval(weeks => repeat_weeks), now() + interval '10 minutes'), 'scheduled',
          CASE WHEN repeat_left > 1 THEN repeat_weeks END, repeat_left - 1, coalesce(repeat_of, id), 'system:repeat'
        FROM social_posts WHERE id = :'id'::uuid AND repeat_weeks IS NOT NULL;
      UPDATE social_posts SET repeat_weeks = NULL, repeat_left = 0 WHERE id = :'id'::uuid; SELECT 'null'::json; COMMIT;`, { id: p.id });
  }

  /** Stops a series: the post (whatever its state) keeps no more repeats. */
  function stopRepeat(m: Member, id: string): Post {
    const { edit, post } = context(m, id);
    if (!edit) throw new AuthError(403, 'Your role doesn’t allow posting');
    if (!post.repeat_weeks) throw new AuthError(409, 'This post doesn’t repeat');
    return sys(m.email, id, `repeat_weeks = NULL, repeat_left = 0`);
  }

  /** Publish now or schedule; with approve-first, someone without approve access sends it for approval instead. */
  async function submit(m: Member, id: string): Promise<{ post: Post; waiting: boolean }> {
    const { edit, approve, mode, post } = context(m, id);
    if (!edit) throw new AuthError(403, 'Your role doesn’t allow posting');
    if (!['draft', 'failed', 'rejected'].includes(post.status)) throw new AuthError(409, `This post is ${post.status.replace('_', ' ')}`);
    ready(post);
    if (post.scheduled_at && !future(post) && Date.parse(post.scheduled_at) < now().getTime() - 60_000)
      throw new AuthError(400, 'That time has passed. Pick a new time, or clear it to post now.');
    if (mode === 'approve_first' && !approve) return { post: sys(m.email, id, `status = 'waiting_approval', results = '{}'`), waiting: true };
    if (future(post)) return { post: sys(m.email, id, `status = 'scheduled', results = '{}'`), waiting: false };
    return { post: await publish(m.email, post), waiting: false };
  }

  async function decide(m: Member, id: string, ok: boolean): Promise<Post> {
    const { approve, post } = context(m, id);
    if (!approve) throw new AuthError(403, 'Only someone with Social approve access can decide this');
    if (post.status !== 'waiting_approval') throw new AuthError(409, 'This post isn’t waiting for approval');
    if (!ok) return sys(m.email, id, `status = 'rejected'`);
    if (future(post)) return sys(m.email, id, `status = 'scheduled'`);
    return publish(m.email, post);
  }

  /** A decision made through a client approval link (review.ts has already checked the link): approve works like
   *  Approve in the app; asking for changes sends the post back to drafts with the client's comment on it. */
  async function decideFromLink(actor: string, id: string, ok: boolean, note: string): Promise<Post> {
    const post = q<Post | null>(`SELECT to_json(p) FROM social_posts p WHERE id = :'id'::uuid;`, { id });
    if (!post) throw new AuthError(404, 'Post not found');
    if (post.status !== 'waiting_approval') throw new AuthError(409, 'This post was already decided or changed. Reload the page.');
    if (!ok) return sys(actor, id, `status = 'draft', review_note = nullif(:'note', '')`, { note: note.slice(0, 2200) });
    if (future(post)) return sys(actor, id, `status = 'scheduled'`);
    return publish(actor, post);
  }

  /** Takes a scheduled or waiting post back to a draft. */
  function unschedule(m: Member, id: string): Post {
    const { edit, post } = context(m, id);
    if (!edit) throw new AuthError(403, 'Your role doesn’t allow posting');
    if (post.status !== 'scheduled' && post.status !== 'waiting_approval') throw new AuthError(409, 'Only scheduled or waiting posts can go back to drafts');
    return sys(m.email, id, `status = 'draft'`);
  }

  /** Publishes scheduled posts that are due. Each is claimed first, so two runs never publish the same post. */
  async function runDue(): Promise<number> {
    const due = q<Post[]>(`BEGIN; SELECT set_config('app.actor', 'system:scheduler', true) \\g /dev/null
      WITH p AS (UPDATE social_posts SET status = 'publishing' WHERE id IN (
          SELECT id FROM social_posts WHERE status = 'scheduled' AND scheduled_at <= now() AND agency_may_act(agency_id) ORDER BY scheduled_at LIMIT 20 FOR UPDATE SKIP LOCKED)
        RETURNING *)
      SELECT coalesce(json_agg(to_json(p)), '[]') FROM p; COMMIT;`);
    for (const p of due ?? []) await publish('system:scheduler', p);
    await checkTikTok().catch(() => 0);
    return due?.length ?? 0;
  }

  /** Follows up TikTok posts still being processed (up to 20 a run, TikTok allows 30 status checks a minute): posted
   *  ones keep TikTok's post id; failed ones get the reason and the post becomes partly published or failed, which
   *  sends the usual failure email. After a day without an answer the post is counted as failed. */
  async function checkTikTok(): Promise<number> {
    const list = q<Post[]>(`SELECT coalesce(json_agg(to_json(p)), '[]') FROM (SELECT * FROM social_posts WHERE status IN ('published', 'partly_published')
      AND (results->'tiktok'->>'pending')::boolean AND agency_may_act(agency_id) ORDER BY published_at LIMIT 20) p;`) ?? [];
    for (const p of list) {
      const r = p.results.tiktok!;
      let next: NonNullable<Post['results']['tiktok']>;
      try {
        const acct = tiktokAccount(p.client_id);
        if (!acct) throw new AuthError(409, 'The client’s TikTok account was disconnected before TikTok finished the post');
        const st = await tt.status(await o.connections.accessToken(acct.conn), r.publishId!);
        if (st.state === 'working') {
          if (Date.parse(p.published_at ?? p.created_at) > now().getTime() - 86400_000) continue;
          next = { error: 'TikTok didn’t finish the post within a day. Check the TikTok app.' };
        } else next = st.state === 'done' ? { id: st.postId ?? r.publishId!, publishId: r.publishId } : { error: st.error! };
      } catch (e) {
        if (e instanceof TikTokError && (e.status === 429 || e.status === 502)) continue;   // try again next run
        if (!(e instanceof TikTokError || e instanceof AuthError)) throw e;
        next = { error: e.message };
      }
      const results = { ...p.results, tiktok: next };
      const ok = p.networks.filter(n => results[n]?.id).length;
      sys('system:scheduler', p.id, `status = :'s', results = :'r'::jsonb`, { s: ok === p.networks.length ? 'published' : ok ? 'partly_published' : 'failed', r: JSON.stringify(results) });
    }
    return list.length;
  }


  /** Emails about posts: to people with Social approve when posts wait for them, and to whoever made a post when the
   *  scheduler couldn't publish it (or, for posts made by Ordix itself, to the client's Social editors). Posts are
   *  marked first, so a notice is never sent twice; with email off they're only marked. One email per person, client and kind. */
  /** Once a day from 14:00 UTC: comments still unanswered after a day (no reply, not handled, not hidden, last 14
   *  days), one email per client to everyone with Social edit on it, at most once a day per client. */
  async function commentNudge(): Promise<number> {
    if (!o.mailer?.enabled || now().getUTCHours() < 14) return 0;
    const t = now().toISOString();
    const open = `k.client_id = c.id AND k.done_at IS NULL AND k.hidden_at IS NULL AND coalesce(k.commented_at, k.seen_at) < :'t'::timestamptz - interval '1 day'
      AND coalesce(k.commented_at, k.seen_at) > :'t'::timestamptz - interval '14 days' AND NOT EXISTS (SELECT 1 FROM social_replies r WHERE r.comment_id = k.id)`;
    const due = q<{ id: string; client: string; agency: string; replyTo: string | null; to: string[]; comments: { network: string; author: string | null; body: string; at: string }[] }[]>(`
      SELECT coalesce(json_agg(json_build_object('id', c.id, 'client', c.name, 'agency', a.name, 'replyTo', a.email_sender,
          'to', (SELECT coalesce(json_agg(DISTINCT pe.email), '[]') FROM memberships m JOIN people pe ON pe.id = m.person_id
                 WHERE m.agency_id = c.agency_id AND m.active AND (m.client_id IS NULL OR m.client_id = c.id) AND has_access(m.id, 'social', 'edit')),
          'comments', (SELECT json_agg(json_build_object('network', k.network, 'author', k.author, 'body', k.body, 'at', coalesce(k.commented_at, k.seen_at)) ORDER BY coalesce(k.commented_at, k.seen_at))
                       FROM social_comments k WHERE ${open}))), '[]')
      FROM clients c JOIN agencies a ON a.id = c.agency_id AND a.status = 'active'
      WHERE c.archived_at IS NULL AND agency_may_act(c.agency_id) AND EXISTS (SELECT 1 FROM social_comments k WHERE ${open})
        AND NOT EXISTS (SELECT 1 FROM social_comment_nudges x WHERE x.client_id = c.id AND x.sent_on >= (:'t'::timestamptz AT TIME ZONE 'UTC')::date);`, { t }) ?? [];
    const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
    const net: Record<string, string> = { facebook: 'Facebook', instagram: 'Instagram', linkedin: 'LinkedIn' };
    let sent = 0;
    for (const d of due.slice(0, 200)) {
      const claimed = q<boolean>(`WITH c AS (INSERT INTO social_comment_nudges (client_id, agency_id, sent_on, comments) SELECT id, agency_id, (:'t'::timestamptz AT TIME ZONE 'UTC')::date, :'n'::int FROM clients WHERE id = :'c'::uuid
          ON CONFLICT (client_id) DO UPDATE SET sent_on = EXCLUDED.sent_on, comments = EXCLUDED.comments WHERE social_comment_nudges.sent_on < EXCLUDED.sent_on RETURNING 1)
        SELECT to_json(EXISTS (SELECT 1 FROM c));`, { c: d.id, n: String(d.comments.length), t });
      if (!claimed || !d.to.length) continue;
      const n = d.comments.length, link = `${o.publicUrl.replace(/\/$/, '')}/?client=${d.id}&tab=social`;
      const days = (at: string) => Math.max(1, Math.floor((now().getTime() - Date.parse(at)) / 86400_000));
      const line = (k: typeof d.comments[number]) => `${k.author || 'Someone'} on ${net[k.network] ?? k.network}, ${days(k.at)} day${days(k.at) === 1 ? '' : 's'} ago: "${k.body.replace(/\s+/g, ' ').slice(0, 160)}${k.body.length > 160 ? '…' : ''}"`;
      const shown = d.comments.slice(-20).reverse(), more = n > 20 ? `\nand ${n - 20} older` : '';
      const subject = `${d.client}: ${n === 1 ? '1 comment' : `${n} comments`} waiting for an answer`;
      const text = `These comments on ${d.client}'s posts have had no answer for over a day:\n\n${shown.map(line).join('\n')}${more}\n\nReply, or mark them handled, in the Social tab: ${link}`;
      const html = `<div style="font-family:system-ui,sans-serif;max-width:600px"><h2 style="margin:0 0 8px">${esc(subject)}</h2><p>These comments on ${esc(d.client)}’s posts have had no answer for over a day:</p><ul>` +
        shown.map(k => `<li>${esc(line(k))}</li>`).join('') + `</ul>${n > 20 ? `<p>and ${n - 20} older</p>` : ''}<p><a href="${esc(link)}">Reply or mark them handled</a></p></div>`;
      for (const to of d.to) {
        try { await o.mailer.send({ to, subject, text, html, fromName: d.agency, replyTo: d.replyTo }); sent++; }
        catch (e) { console.error('comment reminder', (e as Error).message); }
      }
    }
    return sent;
  }

  async function notify(): Promise<number> {
    const claimed = q<unknown[]>(`BEGIN; SELECT set_config('app.actor', 'system:notices', true) \\g /dev/null
      WITH a AS (UPDATE social_posts SET approval_notified_at = now() WHERE approval_notified_at IS NULL AND status = 'waiting_approval'
                 RETURNING id, client_id, 'approval' AS kind, message, scheduled_at, created_by, results, created_at),
           r AS (UPDATE social_posts SET approval_reminded_for = approval_notified_at WHERE status = 'waiting_approval' AND approval_notified_at < now() - interval '4 hours'
                   AND approval_reminded_for IS DISTINCT FROM approval_notified_at
                   AND (scheduled_at < now() + interval '24 hours' OR approval_notified_at < now() - interval '48 hours') AND id NOT IN (SELECT id FROM a)
                 RETURNING id, client_id, 'reminder' AS kind, message, scheduled_at, created_by, results, created_at),
           f AS (UPDATE social_posts SET failure_notified_at = now() WHERE failure_notified_at IS NULL AND status IN ('failed', 'partly_published')
                 RETURNING id, client_id, 'failure' AS kind, message, scheduled_at, created_by, results, created_at)
      SELECT coalesce(json_agg(x), '[]') FROM (SELECT * FROM a UNION ALL SELECT * FROM r UNION ALL SELECT * FROM f) x; COMMIT;`) ?? [];
    if (!claimed.length || !o.mailer?.enabled) return 0;
    type Notice = { email: string; clientId: string; client: string; agency: string; replyTo: string | null; kind: 'approval' | 'reminder' | 'failure'; posts: { message: string; at: string | null; results: Post['results'] }[] };
    const due = q<Notice[]>(`
      SELECT coalesce(json_agg(x), '[]') FROM (
        SELECT pe.email, c.id AS "clientId", c.name AS client, a.name AS agency, a.email_sender AS "replyTo", n.kind,
          json_agg(json_build_object('message', n.message, 'at', n.scheduled_at, 'results', n.results) ORDER BY coalesce(n.scheduled_at, n.created_at), n.created_at) AS posts
        FROM json_to_recordset(:'n'::json) AS n(id uuid, client_id uuid, kind text, message text, scheduled_at timestamptz, created_by text, results jsonb, created_at timestamptz)
        JOIN clients c ON c.id = n.client_id AND c.archived_at IS NULL JOIN agencies a ON a.id = c.agency_id AND a.status = 'active'
        JOIN memberships m ON m.agency_id = c.agency_id AND m.active AND (m.client_id IS NULL OR m.client_id = c.id)
        JOIN people pe ON pe.id = m.person_id
        WHERE (n.kind IN ('approval', 'reminder') AND has_access(m.id, 'social', 'approve'))
           OR (n.kind = 'failure' AND has_access(m.id, 'social', 'view') AND (pe.email = lower(n.created_by)
               OR (has_access(m.id, 'social', 'edit') AND NOT EXISTS (SELECT 1 FROM people p2 JOIN memberships m2 ON m2.person_id = p2.id AND m2.active AND m2.agency_id = c.agency_id
                     AND (m2.client_id IS NULL OR m2.client_id = c.id) WHERE p2.email = lower(n.created_by)))))
        GROUP BY pe.email, c.id, c.name, a.name, a.email_sender, n.kind) x;`, { n: JSON.stringify(claimed) }) ?? [];
    const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
    const short = (t: string) => (t || '(image only)').replace(/\s+/g, ' ').slice(0, 140) + ((t || '').length > 140 ? '…' : '');
    let sent = 0;
    for (const d of due) {
      const link = `${o.publicUrl.replace(/\/$/, '')}/?client=${d.clientId}&tab=social`, n = d.posts.length, many = n === 1 ? '' : 's';
      const subject = d.kind === 'approval' ? `${d.client}: ${n} post${many} waiting for your approval` : d.kind === 'reminder' ? `Reminder: ${d.client}: ${n} post${many} still waiting for your approval`
        : `${d.client}: ${n} scheduled post${many} didn’t fully publish`;
      const due = (at: string | null) => {
        if (!at) return d.kind === 'reminder' ? ' (goes out once approved)' : '';
        const h = Math.round((Date.parse(at) - Date.now()) / 3600_000);
        return d.kind !== 'reminder' ? '' : h > 1 ? ` (goes out in ${h} hours)` : h >= 0 ? ' (goes out within the hour)' : ` (was due ${-h < 2 ? 'an hour' : `${-h} hours`} ago; it goes out once approved)`;
      };
      const errs = (p: Notice['posts'][number]) => Object.entries(p.results ?? {}).filter(([, r]) => r?.error).map(([k, r]) => `${k}: ${r!.error}`);
      const lines = d.posts.map(p => `• ${short(p.message)}${due(p.at)}` + (d.kind === 'failure' ? errs(p).map(e => `\n    ${e}`).join('') : ''));
      const text = `${subject}\n\n${lines.join('\n')}\n\n${d.kind !== 'failure' ? 'Approve or reject them' : 'Fix and send them again'} in ${d.agency}: ${link}`;
      const html = `<div style="font-family:system-ui,sans-serif;max-width:600px"><h2 style="margin:0 0 8px">${esc(d.client)}</h2><p style="color:#555">${esc(subject.slice(d.client.length + 2))}</p><ul style="padding-left:18px">` +
        d.posts.map(p => `<li>${esc(short(p.message) + due(p.at))}` + (d.kind === 'failure' ? errs(p).map(e => `<br><span style="color:#b42318">${esc(e)}</span>`).join('') : '') + '</li>').join('') +
        `</ul><p><a href="${esc(link)}">${d.kind !== 'failure' ? 'Approve or reject them' : 'Fix and send them again'} in ${esc(d.agency)}</a></p></div>`;
      try { await o.mailer.send({ to: d.email, subject, text, html, fromName: d.agency, replyTo: d.replyTo }); sent++; }
      catch (e) { console.error('social notice', d.kind, (e as Error).message); }
    }
    return sent;
  }

  /** Many posts at once from a CSV (columns: date, time, networks, text, link, image, page). Every row is checked
   *  first; nothing is created unless all rows are fine and `go` is set. Each row then becomes a post scheduled
   *  like one made by hand (or sent for approval). */
  async function bulk(m: Member, clientId: string, csv: string, tz: string, go: boolean) {
    const ov = overview(m, clientId);
    if (!ov.edit) throw new AuthError(403, 'Your role doesn’t allow posting');
    const table = parseCsv(String(csv ?? '').slice(0, 1_000_000));
    if (table.length < 2) throw new AuthError(400, 'Paste a CSV with a header row and at least one post');
    const head = table[0].map(h => h.trim().toLowerCase());
    const col = (...names: string[]) => head.findIndex(h => names.includes(h));
    const c = { date: col('date', 'day'), time: col('time'), nets: col('networks', 'network', 'where'), text: col('text', 'message', 'post', 'caption'),
      link: col('link', 'url', 'link_url'), image: col('image', 'image_url', 'photo'), page: col('page', 'facebook page'), fc: col('first comment', 'first_comment', 'comment'), labels: col('labels', 'label', 'tags') };
    if (c.date < 0 || c.time < 0 || c.text < 0) throw new AuthError(400, 'The header row needs date, time and text columns (networks, link, image and page are optional)');
    const body = table.slice(1);
    if (body.length > BULK_MAX) throw new AuthError(400, `Up to ${BULK_MAX} posts at a time; this has ${body.length}`);
    const cell = (r: string[], i: number) => (i >= 0 ? (r[i] ?? '') : '').trim();
    const rows = body.map((r, i) => {
      const line = i + 2, text = cell(r, c.text).replace(/\r\n?/g, '\n');
      const at = zonedTime(cell(r, c.date), cell(r, c.time), tz);
      const rawNets = cell(r, c.nets) ? cell(r, c.nets).toLowerCase().split(/\s*[;|/+]\s*|\s*,\s*/).filter(Boolean) : ['facebook'];
      const nets = [...new Set(rawNets.map(n => NET_ALIAS[n.trim()]))];
      const pageIn = cell(r, c.page), page = pageIn ? ov.pages.find(p => p.id === pageIn || p.label.toLowerCase() === pageIn.toLowerCase()) : ov.pages.length === 1 ? ov.pages[0] : undefined;
      const post = { client_id: clientId, networks: nets.filter(Boolean) as Network[], message: text.slice(0, 2200), first_comment: cell(r, c.fc).slice(0, 2200), link_url: cell(r, c.link), image_url: cell(r, c.image), page_id: page?.id ?? '' } as Post;
      let error = '';
      try {
        post.labels = cleanLabels(cell(r, c.labels));
        if (!at) throw new AuthError(400, 'Use a date like 2026-12-15 and a time like 09:30 or 9:30 AM');
        if (at.getTime() < now().getTime() + 5 * 60_000) throw new AuthError(400, 'That time has passed (or is less than 5 minutes away)');
        if (nets.includes(undefined as unknown as Network)) throw new AuthError(400, 'Networks can be facebook, instagram, x, linkedin or google');
        if (text.length > 2200) throw new AuthError(400, 'Posts can be up to 2,200 characters');
        if (pageIn && !page) throw new AuthError(400, `No connected Facebook Page called “${pageIn}”`);
        for (const u of [post.link_url, post.image_url]) if (u && !/^https:\/\/\S+$/.test(u)) throw new AuthError(400, 'Links and images must start with https://');
        ready(post);
      } catch (e) { if (!(e instanceof AuthError)) throw e; error = e.message; }
      return { line, at: at ? at.toISOString() : null, networks: post.networks, text: text.slice(0, 120), error, post };
    });
    const bad = rows.filter(r => r.error).length;
    const view = rows.map(({ post: _p, ...r }) => r);
    if (bad || !go) return { rows: view, ok: rows.length - bad, bad, created: 0, scheduled: 0, waiting: 0 };
    let scheduled = 0, waiting = 0;
    for (const r of rows) {
      const d = saveDraft(m, clientId, null, { networks: r.post.networks, message: r.post.message, first_comment: r.post.first_comment, link_url: r.post.link_url, image_url: r.post.image_url, page_id: r.post.page_id, scheduled_at: r.at, labels: r.post.labels ?? [] });
      const s = await submit(m, d.id);
      if (s.waiting) waiting++; else scheduled++;
    }
    return { rows: view, ok: rows.length, bad: 0, created: rows.length, scheduled, waiting };
  }


  /** Reads back likes, comments, shares and views of posts published in the last 30 days: every 3 hours for the
   *  first 2 days, then daily; up to 100 posts a run. A network failing is kept as that row's error. */
  async function refreshStats(): Promise<number> {
    const due = q<{ id: string; clientId: string; pageId: string; network: Network; ext: string }[]>(`
      SELECT coalesce(json_agg(json_build_object('id', p.id, 'clientId', p.client_id, 'pageId', p.page_id, 'network', n.key, 'ext', n.value->>'id')), '[]') FROM (
        SELECT p.* FROM social_posts p WHERE p.status IN ('published', 'partly_published') AND p.published_at > now() - interval '30 days' AND agency_may_act(p.agency_id) AND NOT p.story
          AND EXISTS (SELECT 1 FROM jsonb_each(p.results) n WHERE n.key IN ('facebook','instagram','x','linkedin','tiktok','youtube','threads','bluesky','pinterest') AND n.value ? 'id'
            AND (n.key <> 'tiktok' OR (NOT n.value ? 'pending' AND n.value->>'id' IS DISTINCT FROM n.value->>'publishId'))
            AND NOT EXISTS (SELECT 1 FROM social_metrics m WHERE m.post_id = p.id AND m.network = n.key
              AND m.checked_at > now() - CASE WHEN p.published_at > now() - interval '2 days' THEN interval '3 hours' ELSE interval '23 hours' END))
          ORDER BY p.published_at DESC LIMIT 100) p, jsonb_each(p.results) n
      WHERE n.key IN ('facebook','instagram','x','linkedin','tiktok','youtube','threads','bluesky','pinterest') AND n.value ? 'id'
            AND (n.key <> 'tiktok' OR (NOT n.value ? 'pending' AND n.value->>'id' IS DISTINCT FROM n.value->>'publishId'));`);
    const save = (d: { id: string; network: string }, v: { likes?: number | null; comments?: number | null; shares?: number | null; views?: number | null; error?: string }) =>
      q(`INSERT INTO social_metrics (post_id, network, agency_id, client_id, likes, comments, shares, views, error)
           SELECT p.id, :'n', p.agency_id, p.client_id, nullif(:'l', '')::int, nullif(:'c', '')::int, nullif(:'s', '')::int, nullif(:'v', '')::int, nullif(:'e', '') FROM social_posts p WHERE p.id = :'p'::uuid
         ON CONFLICT (post_id, network) DO UPDATE SET likes = coalesce(EXCLUDED.likes, CASE WHEN EXCLUDED.error IS NULL THEN NULL ELSE social_metrics.likes END),
           comments = coalesce(EXCLUDED.comments, CASE WHEN EXCLUDED.error IS NULL THEN NULL ELSE social_metrics.comments END),
           shares = coalesce(EXCLUDED.shares, CASE WHEN EXCLUDED.error IS NULL THEN NULL ELSE social_metrics.shares END),
           views = coalesce(EXCLUDED.views, CASE WHEN EXCLUDED.error IS NULL THEN NULL ELSE social_metrics.views END),
           error = EXCLUDED.error, checked_at = now(); SELECT 'null'::json;`,
        { p: d.id, n: d.network, l: v.likes == null ? '' : String(Math.round(v.likes)), c: v.comments == null ? '' : String(Math.round(v.comments)),
          s: v.shares == null ? '' : String(Math.round(v.shares)), v: v.views == null ? '' : String(Math.round(v.views)), e: (v.error ?? '').slice(0, 300) });
    const keep = (d: { id: string; network: string }, list: { id: string; author: string; text: string; at: string | null }[]) => {
      if (!list.length) return;
      q(`INSERT INTO social_comments (post_id, network, agency_id, client_id, ext_id, author, body, commented_at)
           SELECT p.id, :'n', p.agency_id, p.client_id, c.id, nullif(c.author, ''), left(c.text, 8000), c.at FROM social_posts p,
             jsonb_to_recordset(:'rows'::jsonb) AS c(id text, author text, text text, at timestamptz) WHERE p.id = :'p'::uuid
             AND c.id IS DISTINCT FROM (p.results -> :'n' ->> 'firstCommentId')
         ON CONFLICT (network, ext_id) DO UPDATE SET body = EXCLUDED.body, author = EXCLUDED.author; SELECT 'null'::json;`,
        { p: d.id, n: d.network, rows: JSON.stringify(list.slice(0, 50).map(c => ({ ...c, id: c.id.slice(0, 300), author: c.author.slice(0, 200) }))) });
    };
    const fail = (list: typeof due, e: unknown) => { const msg = e instanceof Error && (e instanceof AuthError || e instanceof MetaError || e instanceof XError || e instanceof LinkedInError || e instanceof TikTokError || e instanceof YouTubeError || e instanceof ThreadsError || e instanceof BlueskyError || e instanceof PinterestError) ? e.message : 'Couldn’t read the numbers'; for (const d of list) save(d, { error: msg }); };
    const group = <K extends string>(list: typeof due, key: (d: (typeof due)[number]) => K) => { const g = new Map<K, typeof due>(); for (const d of list) { const k = key(d); g.set(k, [...(g.get(k) ?? []), d]); } return g; };
    // Facebook and Instagram: one Page token per Page.
    for (const [k, list] of group(due.filter(d => d.network === 'facebook' || d.network === 'instagram'), d => `${d.clientId}|${d.pageId}`)) {
      try {
        const [clientId, pageId] = k.split('|');
        const conn = q<string | null>(`SELECT to_json(c.id) FROM connection_properties pr JOIN connections c ON c.id = pr.connection_id
          WHERE pr.client_id = :'c'::uuid AND pr.kind = 'meta_page' AND pr.external_id = :'pg' AND c.status = 'connected' ORDER BY c.connected_at DESC LIMIT 1;`, { c: clientId, pg: pageId });
        if (!conn) throw new AuthError(409, 'The Meta account for this Page isn’t connected');
        const got = await o.meta.engagement(await o.connections.accessToken(conn), pageId, list.map(d => ({ network: d.network as 'facebook' | 'instagram', id: d.ext })));
        for (const d of list) save(d, got[d.ext] ?? { error: 'No numbers came back' });
        try {
          const cm = await o.meta.comments(await o.connections.accessToken(conn), pageId, list.map(d => ({ network: d.network as 'facebook' | 'instagram', id: d.ext })));
          for (const d of list) keep(d, cm[d.ext] ?? []);
        } catch (e) { if (!(e instanceof MetaError || e instanceof AuthError)) throw e; }
        await screenComments(clientId, false).catch(e => console.error('comment filter', (e as Error).message));
      } catch (e) { fail(list, e); }
    }
    for (const [clientId, list] of group(due.filter(d => d.network === 'x'), d => d.clientId)) {
      try {
        const acct = xAccount(clientId);
        if (!acct) throw new AuthError(409, 'The client’s X account isn’t connected');
        const got = await x.metrics(await o.connections.accessToken(acct.conn), list.map(d => d.ext));
        for (const d of list) save(d, got[d.ext] ?? { error: 'X didn’t return this post (it may have been deleted)' });
      } catch (e) { fail(list, e); }
    }
    for (const [clientId, list] of group(due.filter(d => d.network === 'pinterest'), d => d.clientId)) {
      try {
        const b = pinterestBoard(clientId);
        if (!b) throw new AuthError(409, 'The client’s Pinterest account isn’t connected');
        const token = await o.connections.accessToken(b.conn);
        for (const d of list) {
          try { save(d, (await pi.metrics(token, [d.ext], now()))[d.ext]); } catch (e) { if (!(e instanceof PinterestError) || e.reconnect) throw e; fail([d], e); }
        }
      } catch (e) { fail(list, e); }
    }
    {
      const list = due.filter(d => d.network === 'bluesky');
      if (list.length) try {
        const got = await bs.metrics(list.map(d => d.ext));
        for (const d of list) save(d, got[d.ext] ?? { error: 'Bluesky didn’t return this post (it may have been deleted)' });
      } catch (e) { fail(list, e); }
    }
    for (const [clientId, list] of group(due.filter(d => d.network === 'threads'), d => d.clientId)) {
      try {
        const acct = threadsAccount(clientId);
        if (!acct) throw new AuthError(409, 'The client’s Threads profile isn’t connected');
        const token = await o.connections.accessToken(acct.conn);
        for (const d of list) {
          try { save(d, (await th.metrics(token, [d.ext]))[d.ext]); } catch (e) { if (!(e instanceof ThreadsError) || e.reconnect) throw e; fail([d], e); }
        }
      } catch (e) { fail(list, e); }
    }
    for (const [clientId, list] of group(due.filter(d => d.network === 'youtube'), d => d.clientId)) {
      try {
        const ch = youtubeChannel(clientId);
        if (!ch) throw new AuthError(409, 'The client’s YouTube channel isn’t connected');
        const got = await yt.metrics(await o.connections.accessToken(ch.conn), list.map(d => d.ext));
        for (const d of list) save(d, got[d.ext] ?? { error: 'YouTube didn’t return this video (it may have been deleted or made private)' });
      } catch (e) { fail(list, e); }
    }
    for (const [clientId, list] of group(due.filter(d => d.network === 'tiktok'), d => d.clientId)) {
      try {
        const acct = tiktokAccount(clientId);
        if (!acct) throw new AuthError(409, 'The client’s TikTok account isn’t connected');
        const got = await tt.metrics(await o.connections.accessToken(acct.conn), list.map(d => d.ext));
        for (const d of list) save(d, got[d.ext] ?? { error: 'TikTok didn’t return this video (it may have been deleted or made private)' });
      } catch (e) { fail(list, e); }
    }
    for (const [clientId, list] of group(due.filter(d => d.network === 'linkedin'), d => d.clientId)) {
      try {
        const page = linkedInPage(clientId);
        if (!page) throw new AuthError(409, 'The client’s LinkedIn page isn’t connected');
        const token = await o.connections.accessToken(page.conn);
        for (const d of list) {
          try { keep(d, (await li.comments(token, d.ext)).filter((c: { ownActor: string }) => c.ownActor !== `urn:li:organization:${page.org}`)); } catch (e) { if (!(e instanceof LinkedInError)) throw e; }
          try { save(d, await li.stats(token, d.ext)); } catch (e) { if (e instanceof LinkedInError && e.status === 403) e.message = 'LinkedIn refused reading the numbers. Reconnect LinkedIn so it can allow it.'; fail([d], e); }
        }
      } catch (e) { fail(list, e); }
    }
    return due.length;
  }


  /** Comments on the client's posts, newest first (up to 200), with any replies sent from Ordix. */
  function comments(m: Member, clientId: string) {
    const d = as<{ ok: boolean; edit: boolean; reply: boolean; items: any[] }>(m, `
      SELECT json_build_object('ok', can_reach_client(:'c'::uuid) AND current_can('social', 'view'), 'edit', current_can('social', 'edit'),
        'reply', current_can('social', 'approve') OR (current_can('social', 'edit') AND (SELECT live_actions FROM agencies WHERE id = current_agency_id()) = 'immediate'),
        'items', (SELECT coalesce(json_agg(x ORDER BY x."open" DESC, x.at DESC NULLS LAST), '[]') FROM (
          SELECT c.id, c.network, c.author, c.body, c.commented_at AS at, c.done_at AS "doneAt", c.done_by AS "doneBy", p.id AS "postId", left(p.message, 80) AS post,
            p.results->c.network->>'url' AS "postUrl", c.hidden_at AS "hiddenAt", c.hidden_by AS "hiddenBy",
            (SELECT coalesce(json_agg(json_build_object('body', r.body, 'by', r.sent_by, 'at', r.sent_at) ORDER BY r.sent_at), '[]') FROM social_replies r WHERE r.comment_id = c.id) AS replies,
            (c.done_at IS NULL AND NOT EXISTS (SELECT 1 FROM social_replies r WHERE r.comment_id = c.id)) AS "open"
          FROM social_comments c JOIN social_posts p ON p.id = c.post_id WHERE c.client_id = :'c'::uuid ORDER BY c.commented_at DESC NULLS LAST LIMIT 200) x));`, { c: clientId });
    if (!d.ok) throw new AuthError(403, 'Your role doesn’t include social for this client');
    const filter = as<{ enabled: boolean; words: string[] } | null>(m, `SELECT json_build_object('enabled', enabled, 'words', words) FROM social_comment_filters WHERE client_id = :'c'::uuid;`, { c: clientId });
    return { edit: d.edit, reply: d.reply, open: d.items.filter(i => i.open).length, items: d.items, filter: filter ?? { enabled: false, words: [] }, stats: commentStats(m, clientId) };
  }
  /** Last 30 days of comments (hidden ones left out): how many came in, how many were answered (a reply, or marked
   *  handled), the median time from the comment to the first reply, and replies per teammate. */
  function commentStats(m: Member, clientId: string) {
    return as<{ comments: number; answered: number; replied: number; medianMinutes: number | null; byPerson: { by: string; replies: number }[] }>(m, `
      WITH c AS (SELECT c.id, c.done_at, coalesce(c.commented_at, c.seen_at) AS at, (SELECT min(r.sent_at) FROM social_replies r WHERE r.comment_id = c.id) AS first_reply
                 FROM social_comments c WHERE c.client_id = :'c'::uuid AND c.hidden_at IS NULL AND coalesce(c.commented_at, c.seen_at) > now() - interval '30 days')
      SELECT json_build_object('comments', (SELECT count(*) FROM c), 'answered', (SELECT count(*) FROM c WHERE first_reply IS NOT NULL OR done_at IS NOT NULL),
        'replied', (SELECT count(*) FROM c WHERE first_reply IS NOT NULL),
        'medianMinutes', (SELECT round(extract(epoch FROM percentile_cont(0.5) WITHIN GROUP (ORDER BY greatest(first_reply - at, interval '0'))) / 60) FROM c WHERE first_reply IS NOT NULL),
        'byPerson', (SELECT coalesce(json_agg(json_build_object('by', x.by, 'replies', x.n) ORDER BY x.n DESC, x.by), '[]') FROM (
          SELECT r.sent_by AS by, count(*) AS n FROM social_replies r JOIN c ON c.id = r.comment_id GROUP BY r.sent_by) x));`, { c: clientId });
  }
  function commentFor(m: Member, id: string) {
    const c = as<{ id: string; clientId: string; network: 'facebook' | 'instagram' | 'linkedin'; ext: string; postId: string; pageId: string; postExt: string } | null>(m, `
      SELECT json_build_object('id', c.id, 'clientId', c.client_id, 'network', c.network, 'ext', c.ext_id, 'postId', p.id, 'pageId', p.page_id, 'postExt', p.results->c.network->>'id')
      FROM social_comments c JOIN social_posts p ON p.id = c.post_id WHERE c.id = :'i'::uuid;`, { i: id });
    if (!c) throw new AuthError(404, 'Comment not found');
    return c;
  }
  /** Replies publicly as the Page or company page. Public, so: social approve, or social edit when live actions are immediate. */
  async function replyComment(m: Member, id: string, textIn: unknown) {
    const c = commentFor(m, id);
    const text = typeof textIn === 'string' ? textIn.replace(/\r\n?/g, '\n').trim() : '';
    if (!text) throw new AuthError(400, 'Write the reply first');
    if (text.length > 1250) throw new AuthError(400, 'Replies can be up to 1,250 characters');
    const ok = comments(m, c.clientId).reply;
    if (!ok) throw new AuthError(403, 'Replies are public. Your agency asks for someone with Social approve access to send them.');
    let ext = '';
    try {
      if (c.network === 'linkedin') {
        const page = linkedInPage(c.clientId);
        if (!page) throw new AuthError(409, 'The client’s LinkedIn page isn’t connected');
        ext = (await li.reply(await o.connections.accessToken(page.conn), page.org, c.postExt, c.ext, littleText(text))).id;
      } else {
        const conn = q<string | null>(`SELECT to_json(c.id) FROM connection_properties pr JOIN connections c ON c.id = pr.connection_id
          WHERE pr.client_id = :'c'::uuid AND pr.kind = 'meta_page' AND pr.external_id = :'pg' AND c.status = 'connected' ORDER BY c.connected_at DESC LIMIT 1;`, { c: c.clientId, pg: c.pageId });
        if (!conn) throw new AuthError(409, 'The Meta account for this Page isn’t connected. Reconnect it in Connected accounts.');
        ext = (await o.meta.replyToComment(await o.connections.accessToken(conn), c.pageId, c.network, c.ext, text)).id;
      }
    } catch (e) {
      if (e instanceof MetaError || e instanceof LinkedInError) throw new AuthError(e.status === 401 ? 409 : 502, e.message);
      throw e;
    }
    q(`BEGIN; SELECT set_config('app.actor', :'by', true) \\g /dev/null
       INSERT INTO social_replies (comment_id, agency_id, client_id, body, ext_id, sent_by) SELECT id, agency_id, client_id, :'b', nullif(:'x', ''), :'by' FROM social_comments WHERE id = :'i'::uuid;
       SELECT 'null'::json; COMMIT;`, { by: m.email, i: id, b: text, x: ext });
    return { ok: true };
  }
  function metaConn(clientId: string, pageId: string) {
    return q<string | null>(`SELECT to_json(c.id) FROM connection_properties pr JOIN connections c ON c.id = pr.connection_id
      WHERE pr.client_id = :'c'::uuid AND pr.kind = 'meta_page' AND pr.external_id = :'pg' AND c.status = 'connected' ORDER BY c.connected_at DESC LIMIT 1;`, { c: clientId, pg: pageId });
  }
  /** Hides a Facebook or Instagram comment from the public, or shows it again. Public, so the same access as replying.
   *  Hiding also marks it handled. */
  async function hideComment(m: Member, id: string, hide: boolean) {
    const c = commentFor(m, id);
    if (c.network === 'linkedin') throw new AuthError(400, 'LinkedIn doesn’t let pages hide comments');
    if (!comments(m, c.clientId).reply) throw new AuthError(403, 'Hiding is public. Your agency asks for someone with Social approve access to do it.');
    const conn = metaConn(c.clientId, c.pageId);
    if (!conn) throw new AuthError(409, 'The Meta account for this Page isn’t connected. Reconnect it in Connected accounts.');
    try { await o.meta.hideComment(await o.connections.accessToken(conn), c.pageId, c.network, c.ext, hide); }
    catch (e) { if (e instanceof MetaError) throw new AuthError(e.status === 401 ? 409 : 502, e.message); throw e; }
    setHidden(id, hide, m.email);
    return { ok: true };
  }
  function setHidden(id: string, hide: boolean, by: string) {
    q(`BEGIN; SELECT set_config('app.actor', :'by', true) \\g /dev/null
       UPDATE social_comments SET hidden_at = CASE WHEN :'h'::boolean THEN now() END, hidden_by = CASE WHEN :'h'::boolean THEN :'by' END,
         done_at = CASE WHEN :'h'::boolean THEN coalesce(done_at, now()) ELSE done_at END, done_by = CASE WHEN :'h'::boolean THEN coalesce(done_by, :'by') ELSE done_by END
       WHERE id = :'i'::uuid; SELECT 'null'::json; COMMIT;`, { by, h: String(hide), i: id });
  }
  /** Does a comment contain one of the blocked words or phrases (whole words, any case)? */
  const blocked = (text: string, words: string[]) => avoidedIn(text, words).length > 0;
  /** The client's words to avoid in posts ([] when none). */
  const avoidWords = (clientId: string) => q<string[]>(`SELECT coalesce((SELECT to_json(words) FROM social_post_words WHERE client_id = :'c'::uuid), '[]');`, { c: clientId });
  /** The client's content mix targets ([] when none). */
  const mixTargets = (clientId: string) => q<{ label: string; pct: number }[]>(`SELECT coalesce((SELECT targets FROM social_label_targets WHERE client_id = :'c'::uuid), '[]');`, { c: clientId });
  /** Saves the client's content mix targets (social edit); an empty list clears them. */
  function saveMix(m: Member, clientId: string, b: Record<string, unknown>) {
    const ok = as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', 'edit'));`, { c: clientId });
    if (!ok) throw new AuthError(403, 'Your role can’t change this client’s post settings');
    const targets = parseMix(b.targets);
    q(`BEGIN; SELECT set_config('app.actor', :'by', true) \\g /dev/null
      INSERT INTO social_label_targets (client_id, agency_id, targets, updated_by) SELECT id, agency_id, :'t'::jsonb, :'by' FROM clients WHERE id = :'c'::uuid
      ON CONFLICT (client_id) DO UPDATE SET targets = EXCLUDED.targets, updated_by = EXCLUDED.updated_by, updated_at = now();
      SELECT 'null'::json; COMMIT;`, { by: m.email, c: clientId, t: JSON.stringify(targets) });
    return { ok: true, targets };
  }
  /** Saves the client's words to avoid in posts (social edit); an empty list turns the check off. */
  function savePostWords(m: Member, clientId: string, b: Record<string, unknown>) {
    const ok = as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', 'edit'));`, { c: clientId });
    if (!ok) throw new AuthError(403, 'Your role can’t change this client’s post settings');
    const words = [...new Set((Array.isArray(b.words) ? b.words : String(b.words ?? '').split(/[,\n]/)).map(w => String(w).trim().toLowerCase()).filter(Boolean))];
    if (words.length > 100) throw new AuthError(400, 'Up to 100 words to avoid');
    if (words.some(w => w.length > 60)) throw new AuthError(400, 'Keep each word or phrase to 60 characters');
    q(`BEGIN; SELECT set_config('app.actor', :'by', true) \\g /dev/null
      INSERT INTO social_post_words (client_id, agency_id, words, updated_by) SELECT id, agency_id, ARRAY(SELECT jsonb_array_elements_text(:'w'::jsonb)), :'by' FROM clients WHERE id = :'c'::uuid
      ON CONFLICT (client_id) DO UPDATE SET words = EXCLUDED.words, updated_by = EXCLUDED.updated_by, updated_at = now();
      SELECT 'null'::json; COMMIT;`, { by: m.email, c: clientId, w: JSON.stringify(words) });
    return { ok: true, words };
  }
  /** Hides the client's new Facebook and Instagram comments that contain a blocked word (and, when asked, open ones too).
   *  Each comment is looked at once. Returns how many were hidden. */
  async function screenComments(clientId: string, includeOpen: boolean) {
    const f = q<{ words: string[] } | null>(`SELECT json_build_object('words', words) FROM social_comment_filters WHERE client_id = :'c'::uuid AND enabled AND cardinality(words) > 0;`, { c: clientId });
    const list = q<{ id: string; network: 'facebook' | 'instagram'; ext: string; body: string; pageId: string }[]>(`WITH s AS (
        UPDATE social_comments c SET screened = true FROM social_posts p WHERE p.id = c.post_id AND c.client_id = :'c'::uuid AND c.network IN ('facebook','instagram') AND c.hidden_at IS NULL
          AND (NOT c.screened OR (:'o'::boolean AND c.done_at IS NULL AND NOT EXISTS (SELECT 1 FROM social_replies r WHERE r.comment_id = c.id)))
        RETURNING c.id, c.network, c.ext_id, c.body, p.page_id)
      SELECT coalesce(json_agg(json_build_object('id', id, 'network', network, 'ext', ext_id, 'body', body, 'pageId', page_id)), '[]') FROM s;`, { c: clientId, o: String(includeOpen) });
    if (!f) return 0;
    let n = 0;
    for (const c of list.filter(x => blocked(x.body, f.words))) {
      const conn = metaConn(clientId, c.pageId); if (!conn) continue;
      try { await o.meta.hideComment(await o.connections.accessToken(conn), c.pageId, c.network, c.ext, true); setHidden(c.id, true, 'system:comment-filter'); n++; }
      catch (e) { if (!(e instanceof MetaError || e instanceof AuthError)) throw e; }
    }
    return n;
  }
  /** Saves the client's blocked words (social edit). Turning it on also checks the comments still waiting for an answer. */
  async function saveCommentFilter(m: Member, clientId: string, b: Record<string, unknown>) {
    const ok = as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', 'edit'));`, { c: clientId });
    if (!ok) throw new AuthError(403, 'Your role can’t change this client’s comment settings');
    const words = [...new Set((Array.isArray(b.words) ? b.words : String(b.words ?? '').split(/[,\n]/)).map(w => String(w).trim().toLowerCase()).filter(Boolean))];
    if (words.length > 200) throw new AuthError(400, 'Up to 200 blocked words');
    if (words.some(w => w.length > 60)) throw new AuthError(400, 'Keep each blocked word or phrase to 60 characters');
    const enabled = b.enabled === true;
    if (enabled && !words.length) throw new AuthError(400, 'Add at least one word to hide');
    q(`BEGIN; SELECT set_config('app.actor', :'by', true) \\g /dev/null
      INSERT INTO social_comment_filters (client_id, agency_id, enabled, words, updated_by) SELECT id, agency_id, :'on'::boolean, ARRAY(SELECT jsonb_array_elements_text(:'w'::jsonb)), :'by' FROM clients WHERE id = :'c'::uuid
      ON CONFLICT (client_id) DO UPDATE SET enabled = EXCLUDED.enabled, words = EXCLUDED.words, updated_by = EXCLUDED.updated_by, updated_at = now();
      SELECT 'null'::json; COMMIT;`, { by: m.email, c: clientId, on: String(enabled), w: JSON.stringify(words) });
    const hidden = enabled ? await screenComments(clientId, true) : 0;
    return { ok: true, hidden, filter: { enabled, words } };
  }
  /** Marks a comment handled without replying (social edit), or opens it again. */
  function markDone(m: Member, id: string, done: boolean) {
    const c = commentFor(m, id);
    if (!comments(m, c.clientId).edit) throw new AuthError(403, 'Your role doesn’t allow this');
    q(`UPDATE social_comments SET done_at = CASE WHEN :'d'::boolean THEN now() END, done_by = CASE WHEN :'d'::boolean THEN :'by' END WHERE id = :'i'::uuid; SELECT 'null'::json;`, { d: String(done), by: m.email, i: id });
    return { ok: true };
  }

  /** Saves an uploaded JPEG or PNG (a data: URL from the browser) and returns its public address. */
  function upload(m: Member, clientId: string, dataUrl: string, originalName: string): { url: string } {
    const mt = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!mt) throw new AuthError(400, 'Upload a JPEG or PNG image');
    const t = MEDIA_TYPES[mt[1]], bytes = Buffer.from(mt[2], 'base64');
    if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw new AuthError(400, 'Images can be up to 8 MB');
    if (!t.magic.every((x, i) => bytes[i] === x)) throw new AuthError(400, 'That file isn’t a JPEG or PNG image');
    const name = `${randomBytes(16).toString('hex')}.${t.ext}`;
    mkdirSync(o.mediaDir, { recursive: true });
    const path = join(o.mediaDir, name);
    writeFileSync(path, bytes, { flag: 'wx' });
    try {
      as(m, `INSERT INTO media_files (client_id, file_name, content_type, bytes, original_name) VALUES (:'c'::uuid, :'n', :'t', :'b'::int, :'o'); SELECT 'null'::json;`,
        { c: clientId, n: name, t: mt[1], b: String(bytes.length), o: originalName.slice(0, 200) });
    } catch (e) {
      unlinkSync(path);
      throw new AuthError(403, dbMessage(e, 'Your role doesn’t allow uploading for this client'));
    }
    return { url: `${o.publicUrl.replace(/\/$/, '')}/media/${name}` };
  }

  /** The client's uploaded and AI-made images, newest first (up to 120), with how many posts use each. */
  function library(m: Member, clientId: string) {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND (current_can('social', 'view') OR current_can('ads', 'view')));`, { c: clientId }))
      throw new AuthError(403, 'Your role doesn’t include social for this client');
    const base = `${o.publicUrl.replace(/\/$/, '')}/media/`;
    const rows = as<{ file: string; name: string; bytes: number; at: string; by: string }[]>(m, `
      SELECT coalesce(json_agg(json_build_object('file', file_name, 'name', original_name, 'bytes', bytes, 'at', uploaded_at, 'by', uploaded_by) ORDER BY uploaded_at DESC), '[]')
      FROM (SELECT * FROM media_files WHERE client_id = :'c'::uuid ORDER BY uploaded_at DESC LIMIT 120) f;`, { c: clientId });
    const used = q<Record<string, number>>(`SELECT coalesce(json_object_agg(image_url, n), '{}') FROM (SELECT image_url, count(*) AS n FROM social_posts
      WHERE client_id = :'c'::uuid AND image_url LIKE :'b' || '%' GROUP BY image_url) x;`, { c: clientId, b: base }) ?? {};
    return { images: rows.map(r => ({ url: base + r.file, name: r.name, bytes: r.bytes, at: r.at, by: r.by, used: Number(used[base + r.file] ?? 0) })) };
  }

  /** The file behind /media/<name>, if Ordix has it on record. */
  function media(name: string): { body: Buffer; type: string } | null {
    if (!MEDIA_NAME.test(name)) return null;
    const type = q<string | null>(`SELECT to_json(content_type) FROM media_files WHERE file_name = :'n';`, { n: name });
    if (!type) return null;
    try { return { body: readFileSync(join(o.mediaDir, name)), type }; } catch { return null; }
  }

  // ---------- posting queue ----------
  type Slot = { day: number; time: string };
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const validTz = (tz: string) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } };
  /** The local date (y, m, d) of an instant in a time zone. */
  function localDate(ms: number, tz: string) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return { y: +p.year, m: +p.month, d: +p.day };
  }
  const readQueue = (clientId: string) => q<{ tz: string; slots: Slot[] } | null>(`SELECT json_build_object('tz', tz, 'slots', slots) FROM social_queues WHERE client_id = :'c'::uuid;`, { c: clientId });
  /** The next `count` slot times after now (+5 minutes) that no scheduled or waiting post of the client uses, up to 8 weeks out. */
  function freeSlots(clientId: string, count: number, skip: string[] = []): string[] {
    const qd = readQueue(clientId);
    if (!qd?.slots.length || !validTz(qd.tz)) return [];
    const taken = new Set((q<string[]>(`SELECT coalesce(json_agg(to_char(scheduled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI')), '[]') FROM social_posts
      WHERE client_id = :'c'::uuid AND status IN ('scheduled', 'waiting_approval') AND scheduled_at > now();`, { c: clientId }) ?? []).concat(skip.map(s => s.slice(0, 16))));
    const start = localDate(now().getTime(), qd.tz), out: string[] = [];
    for (let i = 0; i < 57 && out.length < count; i++) {
      const day = new Date(Date.UTC(start.y, start.m - 1, start.d + i));
      const date = `${day.getUTCFullYear()}-${day.getUTCMonth() + 1}-${day.getUTCDate()}`;
      for (const s of qd.slots.filter(s => s.day === day.getUTCDay()).sort((a, b) => a.time.localeCompare(b.time))) {
        const at = zonedTime(date, s.time, qd.tz);
        if (!at || at.getTime() < now().getTime() + 5 * 60_000) continue;
        const iso = at.toISOString();
        if (taken.has(iso.slice(0, 16))) continue;
        out.push(iso); taken.add(iso.slice(0, 16));
        if (out.length >= count) break;
      }
    }
    return out;
  }

  /** The client's slots, the next free times, and the best times to post so far (from post numbers, last 90 days). */
  function queue(m: Member, clientId: string) {
    const ok = as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', 'view'));`, { c: clientId });
    if (!ok) throw new AuthError(403, 'Your role doesn’t include social for this client');
    const qd = readQueue(clientId);
    const tz = qd?.tz ?? 'UTC';
    const rows = q<{ at: string; n: number }[]>(`
      SELECT coalesce(json_agg(json_build_object('at', p.published_at, 'n', t.n)), '[]') FROM social_posts p
      JOIN (SELECT post_id, sum(coalesce(likes, 0) + coalesce(comments, 0) * 2 + coalesce(shares, 0) * 3) AS n FROM social_metrics WHERE error IS NULL GROUP BY post_id) t ON t.post_id = p.id
      WHERE p.client_id = :'c'::uuid AND p.published_at > now() - interval '90 days';`, { c: clientId }) ?? [];
    let best: { day: number; hour: number; posts: number; avg: number }[] = [];
    if (rows.length >= 5 && validTz(tz)) {
      const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric', hourCycle: 'h23' });
      const g = new Map<string, { day: number; hour: number; posts: number; sum: number }>();
      for (const r of rows) {
        const p = Object.fromEntries(fmt.formatToParts(new Date(r.at)).map(x => [x.type, x.value]));
        const day = DAYS.indexOf(p.weekday), hour = +p.hour, k = `${day}:${hour}`;
        const e = g.get(k) ?? { day, hour, posts: 0, sum: 0 }; e.posts++; e.sum += Number(r.n) || 0; g.set(k, e);
      }
      best = [...g.values()].filter(e => e.posts >= 2).map(e => ({ day: e.day, hour: e.hour, posts: e.posts, avg: Math.round(e.sum / e.posts * 10) / 10 }))
        .sort((a, b) => b.avg - a.avg).slice(0, 3);
    }
    return { tz, slots: qd?.slots ?? [], next: freeSlots(clientId, 5), best, measured: rows.length };
  }

  /** Replaces the client's weekly slots (up to 50) and time zone. */
  function setQueue(m: Member, clientId: string, tzIn: unknown, slotsIn: unknown) {
    const ok = as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', 'edit'));`, { c: clientId });
    if (!ok) throw new AuthError(403, 'Your role doesn’t allow posting');
    const tz = String(tzIn ?? '').trim();
    if (!tz || tz.length > 64 || !validTz(tz)) throw new AuthError(400, 'Choose a valid time zone');
    if (!Array.isArray(slotsIn)) throw new AuthError(400, 'Send the posting times as a list');
    const seen = new Map<string, Slot>();
    for (const s of slotsIn as Record<string, unknown>[]) {
      const day = Number(s?.day), t = /^(\d{1,2}):(\d{2})$/.exec(String(s?.time ?? '').trim());
      if (!Number.isInteger(day) || day < 0 || day > 6 || !t || +t[1] > 23 || +t[2] > 59) throw new AuthError(400, 'Each posting time needs a day and a time like 09:30');
      const time = `${t[1].padStart(2, '0')}:${t[2]}`;
      seen.set(`${day}:${time}`, { day, time });
    }
    const slots = [...seen.values()].sort((a, b) => a.day - b.day || a.time.localeCompare(b.time));
    if (slots.length > 50) throw new AuthError(400, 'Up to 50 posting times a week');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO social_queues (client_id, agency_id, tz, slots, updated_by) SELECT id, agency_id, :'tz', :'slots'::jsonb, :'actor' FROM clients WHERE id = :'c'::uuid
      ON CONFLICT (client_id) DO UPDATE SET tz = EXCLUDED.tz, slots = EXCLUDED.slots, updated_by = EXCLUDED.updated_by, updated_at = now(); COMMIT;`,
      { actor: m.email, c: clientId, tz, slots: JSON.stringify(slots) });
    return queue(m, clientId);
  }

  /** Schedules a draft at the client's next free slot, then submits it like Schedule does (approval rules apply). */
  async function addToQueue(m: Member, id: string) {
    const { edit, post } = context(m, id);
    if (!edit) throw new AuthError(403, 'Your role doesn’t allow posting');
    if (!['draft', 'failed', 'rejected'].includes(post.status)) throw new AuthError(409, `This post is ${post.status.replace('_', ' ')}`);
    const [at] = freeSlots(post.client_id, 1);
    if (!at) throw new AuthError(409, 'Set posting times for this client first (Posting queue), or every time in the next 8 weeks is taken');
    ready(post);
    const r = as<Post | null>(m, `UPDATE social_posts SET scheduled_at = :'at'::timestamptz WHERE id = :'id'::uuid RETURNING to_json(social_posts.*);`, { at, id });
    if (!r) throw new AuthError(403, 'Only drafts can be queued, by someone with Social edit access');
    const s = await submit(m, id);
    return { ...s, at };
  }

  // ---------- link tracking (UTM tags on post links) ----------
  function linkTracking(clientId: string): { enabled: boolean; campaign: string } {
    return q<{ enabled: boolean; campaign: string } | null>(`SELECT json_build_object('enabled', enabled, 'campaign', campaign) FROM social_link_tracking WHERE client_id = :'c'::uuid;`, { c: clientId })
      ?? { enabled: false, campaign: 'social' };
  }
  /** Turns link tracking on or off for a client and sets its campaign name (letters, digits, dot, dash, underscore). */
  function setLinkTracking(m: Member, clientId: string, enabledIn: unknown, campaignIn: unknown) {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', 'edit'));`, { c: clientId })) throw new AuthError(403, 'Your role doesn’t allow posting');
    const campaign = String(campaignIn ?? '').trim().replace(/\s+/g, '_') || 'social';
    if (!/^[A-Za-z0-9._-]{1,60}$/.test(campaign)) throw new AuthError(400, 'The campaign name can use letters, numbers, dots, dashes and underscores (up to 60)');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO social_link_tracking (client_id, agency_id, enabled, campaign, updated_by) SELECT id, agency_id, :'on'::boolean, :'camp', :'actor' FROM clients WHERE id = :'c'::uuid
      ON CONFLICT (client_id) DO UPDATE SET enabled = EXCLUDED.enabled, campaign = EXCLUDED.campaign, updated_by = EXCLUDED.updated_by, updated_at = now(); COMMIT;`,
      { actor: m.email, c: clientId, on: enabledIn === true ? 'true' : 'false', camp: campaign });
    return linkTracking(clientId);
  }

  // ---------- saved snippets and duplicating ----------
  const canSocial = (m: Member, clientId: string, level: 'view' | 'edit') =>
    as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', :'l'));`, { c: clientId, l: level });
  /** The client's saved snippets (hashtag sets, sign-offs, disclaimers), by name. */
  function snippets(m: Member, clientId: string) {
    if (!canSocial(m, clientId, 'view')) throw new AuthError(403, 'Your role doesn’t include social for this client');
    return { snippets: as<{ id: string; name: string; body: string }[]>(m, `SELECT coalesce(json_agg(json_build_object('id', id, 'name', name, 'body', body) ORDER BY lower(name)), '[]')
      FROM social_snippets WHERE client_id = :'c'::uuid AND archived_at IS NULL;`, { c: clientId }) };
  }
  function saveSnippet(m: Member, clientId: string, nameIn: unknown, bodyIn: unknown) {
    if (!canSocial(m, clientId, 'edit')) throw new AuthError(403, 'Your role doesn’t allow posting');
    const name = String(nameIn ?? '').trim(), body = String(bodyIn ?? '').trim();
    if (!name || name.length > 60) throw new AuthError(400, 'Give the snippet a name (up to 60 characters)');
    if (!body || body.length > 2200) throw new AuthError(400, 'Write the snippet text (up to 2,200 characters)');
    if (q<number>(`SELECT count(*) FROM social_snippets WHERE client_id = :'c'::uuid AND archived_at IS NULL;`, { c: clientId }) >= 100) throw new AuthError(409, 'Up to 100 snippets a client; remove one first');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO social_snippets (agency_id, client_id, name, body, created_by) SELECT agency_id, id, :'name', :'body', :'actor' FROM clients WHERE id = :'c'::uuid; COMMIT;`,
      { actor: m.email, c: clientId, name, body });
    return snippets(m, clientId);
  }
  function removeSnippet(m: Member, id: string) {
    const s = as<{ client_id: string } | null>(m, `SELECT to_json(x) FROM (SELECT client_id FROM social_snippets WHERE id = :'id'::uuid AND archived_at IS NULL) x;`, { id });
    if (!s) throw new AuthError(404, 'Snippet not found');
    if (!canSocial(m, s.client_id, 'edit')) throw new AuthError(403, 'Your role doesn’t allow posting');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      UPDATE social_snippets SET archived_at = now() WHERE id = :'id'::uuid; COMMIT;`, { actor: m.email, id });
    return snippets(m, s.client_id);
  }
  /** A new draft with the same text, link, image, networks and Page as any post (no time: set one, or Add to queue). */
  function duplicate(m: Member, id: string): Post {
    const { edit, post } = context(m, id);
    if (!edit) throw new AuthError(403, 'Your role doesn’t allow posting');
    return saveDraft(m, post.client_id, null, { networks: post.networks, message: post.message, link_url: post.link_url ?? '', image_url: post.image_url ?? '', more_images: post.more_images ?? [], image_alts: post.image_alts ?? [], page_id: post.page_id ?? '', first_comment: post.first_comment ?? '', labels: post.labels ?? [], video_id: post.video_id ?? '', network_texts: post.network_texts ?? {}, story: !!post.story });
  }
  /** Copies a post to other clients as drafts (up to 20): same text, link, images, first comment, networks and labels.
   *  Not copied: the Facebook Page (each client has its own) and a video (videos belong to one client's library).
   *  Clients the person can't post for are skipped and listed. */
  function copyTo(m: Member, id: string, idsIn: unknown) {
    const { post } = context(m, id);
    const ids = [...new Set((Array.isArray(idsIn) ? idsIn : []).map(String))].filter(x => /^[0-9a-f-]{36}$/i.test(x) && x !== post.client_id);
    if (!ids.length) throw new AuthError(400, 'Choose the clients to copy it to');
    if (ids.length > 20) throw new AuthError(400, 'Copy to up to 20 clients at a time');
    const copied: { clientId: string; postId: string }[] = [], skipped: string[] = [];
    for (const c of ids) {
      const ok = as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', 'edit') AND EXISTS (SELECT 1 FROM clients WHERE id = :'c'::uuid AND archived_at IS NULL));`, { c });
      if (!ok) { skipped.push(c); continue; }
      const p = saveDraft(m, c, null, { networks: post.networks, message: post.message, link_url: post.link_url ?? '', image_url: post.video_id ? '' : post.image_url ?? '', more_images: post.video_id ? [] : post.more_images ?? [],
        image_alts: post.video_id ? [] : post.image_alts ?? [], page_id: '', first_comment: post.first_comment ?? '', labels: post.labels ?? [], video_id: '', network_texts: post.network_texts ?? {}, story: !!post.story });
      copied.push({ clientId: c, postId: p.id });
    }
    return { copied, skipped, videoLeftOut: !!post.video_id };
  }
  /** Sets a post's labels; works on any post (published ones too), since labels never go to a network. */
  function setLabels(m: Member, id: string, labelsIn: unknown): Post {
    const { edit, post } = context(m, id);
    if (!edit) throw new AuthError(403, 'Your role doesn’t allow posting');
    const labels = cleanLabels(labelsIn);
    return q<Post>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      UPDATE social_posts SET labels = ARRAY(SELECT jsonb_array_elements_text(:'l'::jsonb)) WHERE id = :'id'::uuid RETURNING to_json(social_posts.*); COMMIT;`,
      { actor: m.email, id: post.id, l: JSON.stringify(labels) });
  }

  /** The TikTok account's current posting options, for the post editor (TikTok asks apps to show them before posting). */
  async function tiktokCreator(m: Member, clientId: string) {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('social', 'view'));`, { c: clientId })) throw new AuthError(403, 'Your role doesn’t include Social for this client');
    const acct = tiktokAccount(clientId);
    if (!acct) throw new AuthError(409, 'Connect the client’s TikTok account first (Connected accounts)');
    try { return await tt.creator(await o.connections.accessToken(acct.conn)); }
    catch (e) { if (e instanceof TikTokError) throw new AuthError(e.status === 401 ? 409 : e.status, e.message); throw e; }
  }

  /** The person's calendar feed (one live link per membership); the link itself is shown only when it's made. */
  const feedUrl = (token: string) => `${o.publicUrl.replace(/\/$/, '')}/calendar/${token}.ics`;
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  function calendarFeed(m: Member) {
    return { feed: q<{ createdAt: string; lastUsedAt: string | null } | null>(`SELECT json_build_object('createdAt', created_at, 'lastUsedAt', last_used_at) FROM calendar_feeds
      WHERE membership_id = :'mid'::uuid AND revoked_at IS NULL;`, { mid: m.workspace.membershipId }) };
  }
  /** Makes a new feed link, stopping the person's old one. */
  function makeCalendarFeed(m: Member) {
    const token = randomBytes(32).toString('base64url');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      UPDATE calendar_feeds SET revoked_at = now() WHERE membership_id = :'mid'::uuid AND revoked_at IS NULL;
      INSERT INTO calendar_feeds (agency_id, membership_id, token_sha256, created_by) SELECT agency_id, id, :'h', :'actor' FROM memberships WHERE id = :'mid'::uuid AND active; COMMIT;`,
      { actor: m.email, mid: m.workspace.membershipId, h: sha(token) });
    return { url: feedUrl(token), ...calendarFeed(m) };
  }
  function stopCalendarFeed(m: Member) {
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      UPDATE calendar_feeds SET revoked_at = now() WHERE membership_id = :'mid'::uuid AND revoked_at IS NULL; COMMIT;`, { actor: m.email, mid: m.workspace.membershipId });
    return calendarFeed(m);
  }
  /** The .ics for a feed token, or null when the link doesn't work (unknown, stopped, membership or agency not active).
   *  Posts are read as the person, so it holds only what they can see in the app. Each post is a 15-minute event. */
  function calendarIcs(token: string): string | null {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const f = q<{ id: string; mid: string; email: string; agency: string } | null>(`SELECT json_build_object('id', f.id, 'mid', f.membership_id, 'email', p.email, 'agency', a.name)
      FROM calendar_feeds f JOIN memberships m ON m.id = f.membership_id JOIN people p ON p.id = m.person_id JOIN agencies a ON a.id = f.agency_id
      WHERE f.token_sha256 = :'h' AND f.revoked_at IS NULL AND m.active AND a.status = 'active';`, { h: sha(token) });
    if (!f) return null;
    q(`UPDATE calendar_feeds SET last_used_at = now() WHERE id = :'id'::uuid AND (last_used_at IS NULL OR last_used_at < now() - interval '10 minutes');`, { id: f.id });
    const posts = asMember<{ id: string; client: string; message: string; networks: string[]; status: string; at: string }[]>(o.db, f.mid, `calendar:${f.email}`, `
      SELECT coalesce(json_agg(json_build_object('id', p.id, 'client', c.name, 'message', p.message, 'networks', p.networks, 'status', p.status, 'at', coalesce(p.published_at, p.scheduled_at)) ORDER BY coalesce(p.published_at, p.scheduled_at)), '[]')
      FROM social_posts p JOIN clients c ON c.id = p.client_id
      WHERE c.archived_at IS NULL AND can_reach_client(c.id) AND current_can('social', 'view') AND (
        (p.status IN ('scheduled', 'waiting_approval') AND p.scheduled_at > now() - interval '1 day' AND p.scheduled_at < now() + interval '60 days')
        OR (p.status IN ('published', 'partly_published') AND p.published_at > now() - interval '14 days'));`) ?? [];
    // Lead follow-ups (Ads view): due from 7 days ago to 60 days ahead, for leads still open that are assigned to this
    // person or to nobody. First name and client only; no contact details leave the app this way.
    const follow = asMember<{ id: string; client: string; name: string; status: string; form: string; on: string }[]>(o.db, f.mid, `calendar:${f.email}`, `
      SELECT coalesce(json_agg(json_build_object('id', l.id, 'client', c.name, 'name', split_part(btrim(l.name), ' ', 1), 'status', l.status, 'form', l.form_name, 'on', l.follow_up_on) ORDER BY l.follow_up_on), '[]')
      FROM ad_leads l JOIN clients c ON c.id = l.client_id
      WHERE c.archived_at IS NULL AND can_reach_client(c.id) AND current_can('ads', 'view') AND l.erased_at IS NULL AND l.status NOT IN ('won', 'not_fit')
        AND (l.assigned_to IS NULL OR l.assigned_to = :'me') AND l.follow_up_on BETWEEN (now() AT TIME ZONE 'UTC')::date - 7 AND (now() AT TIME ZONE 'UTC')::date + 60;`, { me: f.email }) ?? [];
    const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
    const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const fold = (line: string) => { const out: string[] = []; let rest = line; while (rest.length > 73) { out.push(rest.slice(0, 73)); rest = ' ' + rest.slice(73); } out.push(rest); return out.join('\r\n'); };
    const word: Record<string, string> = { scheduled: 'Scheduled', waiting_approval: 'Waiting for approval', published: 'Published', partly_published: 'Partly published' };
    const now = stamp(new Date());
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:-//${esc(f.agency)}//Social posts//EN`, 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', `X-WR-CALNAME:${esc(f.agency)} social posts`, 'REFRESH-INTERVAL;VALUE=DURATION:PT1H'];
    for (const p of posts) {
      const at = new Date(p.at), text = p.message.replace(/\s+/g, ' ').trim();
      lines.push('BEGIN:VEVENT', `UID:${p.id}@social-posts`, `DTSTAMP:${now}`, `DTSTART:${stamp(at)}`, `DTEND:${stamp(new Date(at.getTime() + 15 * 60e3))}`,
        `SUMMARY:${esc(`${p.status === 'waiting_approval' ? '[Needs approval] ' : ''}${p.client}: ${text.slice(0, 60) || '(image or video)'}${text.length > 60 ? '…' : ''}`)}`,
        `DESCRIPTION:${esc(`${word[p.status] ?? p.status} on ${p.networks.join(', ')}\n\n${p.message.slice(0, 1000)}`)}`, `URL:${o.publicUrl.replace(/\/$/, '')}/`, 'END:VEVENT');
    }
    const step: Record<string, string> = { new: 'New', contacted: 'Contacted', qualified: 'Qualified' };
    for (const l of follow) {
      const day = l.on.replace(/-/g, ''), next = new Date(Date.parse(l.on + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10).replace(/-/g, '');
      lines.push('BEGIN:VEVENT', `UID:${l.id}-${day}@lead-follow-ups`, `DTSTAMP:${now}`, `DTSTART;VALUE=DATE:${day}`, `DTEND;VALUE=DATE:${next}`, 'TRANSP:TRANSPARENT',
        `SUMMARY:${esc(`Follow up: ${l.name || 'a lead'} (${l.client})`)}`, `DESCRIPTION:${esc(`${step[l.status] ?? l.status} lead${l.form ? ` from ${l.form}` : ''}. Open Media buying to see the lead.`)}`,
        `URL:${o.publicUrl.replace(/\/$/, '')}/`, 'END:VEVENT');
    }
    lines.push('END:VCALENDAR');
    return lines.map(fold).join('\r\n') + '\r\n';
  }

  /** The dashboard's week across clients: for each client this member can reach, the next scheduled post, how many posts
   *  are scheduled in the next 7 days, waiting for approval, or failed in the last 7 days, comments from the last 14 days
   *  not replied to or marked done (social view), and new leads
   *  waiting over a day (ads view). Clients with nothing in the next 7 days sort first. */
  function week(m: Member) {
    return as<unknown[]>(m, `SELECT coalesce(json_agg(x ORDER BY (x->>'next7')::int > 0, x->>'name'), '[]') FROM (
      SELECT json_build_object('id', c.id, 'name', c.name, 'social', s.ok, 'ads', a.ok,
        'next', CASE WHEN s.ok THEN (SELECT min(scheduled_at) FROM social_posts p WHERE p.client_id = c.id AND p.status IN ('scheduled','waiting_approval') AND p.scheduled_at > now()) END,
        'next7', CASE WHEN s.ok THEN (SELECT count(*) FROM social_posts p WHERE p.client_id = c.id AND p.status IN ('scheduled','waiting_approval') AND p.scheduled_at > now() AND p.scheduled_at <= now() + interval '7 days') ELSE 0 END,
        'waiting', CASE WHEN s.ok THEN (SELECT count(*) FROM social_posts p WHERE p.client_id = c.id AND p.status = 'waiting_approval') ELSE 0 END,
        'failed', CASE WHEN s.ok THEN (SELECT count(*) FROM social_posts p WHERE p.client_id = c.id AND p.status IN ('failed','partly_published') AND p.updated_at > now() - interval '7 days') ELSE 0 END,
        'comments', CASE WHEN s.ok THEN (SELECT count(*) FROM social_comments k WHERE k.client_id = c.id AND k.done_at IS NULL AND coalesce(k.commented_at, k.seen_at) > now() - interval '14 days'
          AND NOT EXISTS (SELECT 1 FROM social_replies r WHERE r.comment_id = k.id)) ELSE 0 END,
        'jobsToPost', CASE WHEN s.ok THEN (SELECT count(*) FROM job_openings j WHERE j.client_id = c.id AND j.status = 'open' AND j.apply_url <> ''
          AND NOT EXISTS (SELECT 1 FROM social_posts p WHERE p.client_id = c.id AND (p.link_url = j.apply_url OR strpos(p.message, j.apply_url) > 0 OR strpos(p.link_url || ' ' || p.message, '/jobs/' || j.id::text) > 0)
            AND ((p.status IN ('published', 'partly_published') AND p.published_at > now() - interval '14 days') OR (p.status IN ('scheduled', 'waiting_approval') AND p.scheduled_at > now())))) ELSE 0 END,
        'jobAdsDone', CASE WHEN a.ok THEN (SELECT count(*) FROM paid_campaigns pc WHERE pc.client_id = c.id AND pc.status = 'active'
          AND EXISTS (SELECT 1 FROM job_openings j WHERE j.client_id = c.id AND j.status <> 'open' AND starts_with(lower(pc.name), lower('job: ' || j.title)))
          AND NOT EXISTS (SELECT 1 FROM job_openings j WHERE j.client_id = c.id AND j.status = 'open' AND starts_with(lower(pc.name), lower('job: ' || j.title)))) ELSE 0 END,
        'leadsWaiting', CASE WHEN a.ok THEN (SELECT count(*) FROM ad_leads l WHERE l.client_id = c.id AND l.status = 'new' AND l.erased_at IS NULL
          AND l.submitted_at < now() - interval '1 day' AND l.submitted_at > now() - interval '30 days') ELSE 0 END,
        'followUps', CASE WHEN a.ok THEN (SELECT count(*) FROM ad_leads l WHERE l.client_id = c.id AND l.status NOT IN ('won', 'not_fit') AND l.erased_at IS NULL
          AND l.follow_up_on <= (now() AT TIME ZONE 'UTC')::date AND l.follow_up_on > (now() AT TIME ZONE 'UTC')::date - 60) ELSE 0 END,
        'goal', CASE WHEN a.ok THEN (SELECT json_build_object('leads', g.monthly_leads, 'qualified', g.monthly_qualified,
          'gotLeads', count(l.id), 'gotQualified', count(l.id) FILTER (WHERE l.status IN ('qualified', 'won'))) FROM ad_lead_goals g
          LEFT JOIN ad_leads l ON l.client_id = g.client_id AND l.erased_at IS NULL AND l.submitted_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
          WHERE g.client_id = c.id AND (g.monthly_leads IS NOT NULL OR g.monthly_qualified IS NOT NULL) GROUP BY g.client_id, g.monthly_leads, g.monthly_qualified) END)::jsonb AS x
      FROM clients c, LATERAL (SELECT current_can('social', 'view') AS ok) s, LATERAL (SELECT current_can('ads', 'view') AS ok) a
      WHERE c.archived_at IS NULL AND can_reach_client(c.id) AND (s.ok OR a.ok)) y;`);
  }

  return { calendarFeed, makeCalendarFeed, stopCalendarFeed, calendarIcs, copyTo, commentNudge, hideComment, screenComments, saveCommentFilter, savePostWords, saveMix, overview, week, saveDraft, stopRepeat, tiktokCreator, checkTikTok, submit, decide, decideFromLink, videoUrl: (id: string) => videoFile(id)?.url ?? null, unschedule, runDue, upload, media, library, notify, bulk, refreshStats, comments, replyComment, markDone, queue, setQueue, addToQueue, snippets, saveSnippet, removeSnippet, duplicate, setLinkTracking, setLabels };
}
export type Social = ReturnType<typeof createSocial>;
