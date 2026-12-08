// Server log analysis (045, Semrush Log File Analyzer and Ahrefs Bot Analytics parity). The client's access log is
// pasted or uploaded (the browser unzips .gz), read once here, and only totals are kept (log_analyses): which bots
// came (search engines, AI crawlers, SEO tools; others as "other bots"), their hits, pages, answers (2xx-5xx) and last
// visit; Googlebot's daily crawl, top pages and errors; audited pages Googlebot didn't visit in the log; and how many
// hits claiming to be Google or Bing came from addresses that aren't theirs (reverse DNS, then forward, for up to 40
// addresses). Formats: combined or common log format (Apache, nginx) and JSON lines (Cloudflare Logpush and similar).
// The raw log, IP addresses and visitors' details are never stored. Site health edit to analyse (10 a day per client,
// up to 30 MB); Site health view to see.
import { promises as dns } from 'node:dns';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { BRAND } from './brand.ts';

type Member = SignedIn & { workspace: Workspace };
export type Hit = { ip: string; at: Date | null; path: string; status: number; ua: string };
export type Verify = (ip: string, domains: string[]) => Promise<boolean>;
export const MAX_BYTES = 30e6, PER_DAY = 10, VERIFY_MAX = 40;

/** Known bots: name, what kind, and the domains their addresses reverse-resolve to (when they publish it). */
export const BOTS: { name: string; kind: 'search' | 'ai' | 'seo'; re: RegExp; dns?: string[] }[] = [
  { name: 'Googlebot', kind: 'search', re: /Googlebot|Google-InspectionTool|GoogleOther|Storebot-Google|AdsBot-Google/i, dns: ['googlebot.com', 'google.com', 'googleusercontent.com'] },
  { name: 'Bingbot', kind: 'search', re: /bingbot|BingPreview|msnbot/i, dns: ['search.msn.com'] },
  { name: 'Applebot', kind: 'search', re: /Applebot/i, dns: ['applebot.apple.com'] },
  { name: 'DuckDuckBot', kind: 'search', re: /DuckDuckBot/i },
  { name: 'YandexBot', kind: 'search', re: /YandexBot|YandexImages/i, dns: ['yandex.ru', 'yandex.net', 'yandex.com'] },
  { name: 'Baiduspider', kind: 'search', re: /Baiduspider/i, dns: ['baidu.com', 'baidu.jp'] },
  { name: 'GPTBot (OpenAI)', kind: 'ai', re: /GPTBot/i },
  { name: 'ChatGPT search (OpenAI)', kind: 'ai', re: /OAI-SearchBot|ChatGPT-User/i },
  { name: 'ClaudeBot (Anthropic)', kind: 'ai', re: /ClaudeBot|Claude-User|Claude-SearchBot|anthropic-ai/i },
  { name: 'PerplexityBot', kind: 'ai', re: /PerplexityBot|Perplexity-User/i },
  { name: 'Meta AI', kind: 'ai', re: /meta-externalagent|meta-externalfetcher|FacebookBot/i },
  { name: 'Amazonbot', kind: 'ai', re: /Amazonbot/i },
  { name: 'Common Crawl', kind: 'ai', re: /CCBot/i },
  { name: 'Bytespider (ByteDance)', kind: 'ai', re: /Bytespider/i },
  { name: 'Mistral', kind: 'ai', re: /MistralAI-User/i },
  { name: 'DuckAssistBot', kind: 'ai', re: /DuckAssistBot/i },
  { name: 'cohere', kind: 'ai', re: /cohere-ai|cohere-training/i },
  { name: 'AhrefsBot', kind: 'seo', re: /AhrefsBot|AhrefsSiteAudit/i },
  { name: 'SemrushBot', kind: 'seo', re: /SemrushBot|SiteAuditBot/i },
  { name: 'MJ12bot (Majestic)', kind: 'seo', re: /MJ12bot/i },
  { name: 'DotBot (Moz)', kind: 'seo', re: /DotBot|rogerbot/i },
  { name: 'Screaming Frog', kind: 'seo', re: /Screaming Frog/i },
];
const OTHER_BOT = /bot\b|crawler|spider|slurp|fetch|scrapy|python-requests|curl\/|wget|go-http-client|headless/i;
export function botOf(ua: string): { name: string; kind: 'search' | 'ai' | 'seo' | 'other'; dns?: string[] } | null {
  const b = BOTS.find(x => x.re.test(ua));
  return b ? b : OTHER_BOT.test(ua) ? { name: 'Other bots', kind: 'other' } : null;
}

const MONTHS: Record<string, string> = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
const COMBINED = /^(\S+) \S+ \S+ \[([^\]]+)\] "(?:[A-Z]+ )?(\S+)[^"]*" (\d{3}) \S+(?: "[^"]*" "([^"]*)")?/;
/** A request path without its query, or null when it isn't one. */
export function cleanPath(p: string): string | null {
  let s = String(p ?? '');
  if (/^https?:\/\//i.test(s)) { try { s = new URL(s).pathname; } catch { return null; } }
  s = s.split(/[?#]/)[0];
  return s.startsWith('/') ? s.slice(0, 500) : null;
}
function apacheDate(s: string): Date | null {
  const m = s.match(/^(\d{2})\/(\w{3})\/(\d{4}):(\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})$/);
  if (!m || !MONTHS[m[2]]) return null;
  const d = new Date(`${m[3]}-${MONTHS[m[2]]}-${m[1]}T${m[4]}${m[5]}:${m[6]}`);
  return Number.isNaN(d.getTime()) ? null : d;
}
function anyDate(v: unknown): Date | null {
  if (typeof v === 'number') { const ms = v > 1e17 ? v / 1e6 : v > 1e14 ? v / 1e3 : v > 1e11 ? v : v * 1000; const d = new Date(ms); return Number.isNaN(d.getTime()) ? null : d; }
  if (typeof v === 'string' && v) { const d = new Date(v); return Number.isNaN(d.getTime()) ? apacheDate(v) : d; }
  return null;
}
/** One log line (combined/common format or a JSON object), or null when it can't be read. */
export function parseLine(line: string): Hit | null {
  const t = line.trim();
  if (!t) return null;
  if (t.startsWith('{')) {
    let o: any; try { o = JSON.parse(t); } catch { return null; }
    const path = cleanPath(o.ClientRequestURI ?? o.ClientRequestPath ?? o.request_uri ?? o.uri ?? o.path ?? o.url ?? '');
    const status = Number(o.EdgeResponseStatus ?? o.OriginResponseStatus ?? o.status ?? o.status_code);
    if (!path || !(status >= 100 && status < 600)) return null;
    return { ip: String(o.ClientIP ?? o.ip ?? o.remote_addr ?? o.client_ip ?? ''), at: anyDate(o.EdgeStartTimestamp ?? o.timestamp ?? o.time ?? o['@timestamp']), path, status,
      ua: String(o.ClientRequestUserAgent ?? o.user_agent ?? o.http_user_agent ?? o.userAgent ?? '') };
  }
  const m = t.match(COMBINED);
  if (!m) return null;
  const path = cleanPath(m[3]);
  return path ? { ip: m[1], at: apacheDate(m[2]), path, status: Number(m[4]), ua: m[5] ?? '' } : null;
}

/** Reverse DNS, then forward: the address really belongs to one of the domains. */
export const verifyDns: Verify = async (ip, domains) => {
  const t = <T>(p: Promise<T>) => Promise.race([p, new Promise<T>((_, no) => setTimeout(() => no(new Error('timeout')), 3000))]);
  try {
    for (const host of await t(dns.reverse(ip))) {
      const h = host.toLowerCase().replace(/\.$/, '');
      if (!domains.some(d => h === d || h.endsWith('.' + d))) continue;
      if ((await t(dns.lookup(h, { all: true }))).some(a => a.address === ip)) return true;
    }
  } catch { /* unknown */ }
  return false;
};

const bucket = (s: number) => s >= 500 ? '5xx' : s >= 400 ? '4xx' : s >= 300 ? '3xx' : '2xx';
const top = <T>(m: Map<string, T>, by: (v: T) => number, n: number) => [...m.entries()].sort((a, b) => by(b[1]) - by(a[1]) || a[0].localeCompare(b[0])).slice(0, n);

/** Reads a whole log into totals (no IPs kept). `audited` are the paths of the latest site audit's indexable pages. */
export async function analyze(text: string, o: { audited: string[]; verify: Verify }) {
  const bots = new Map<string, { kind: string; hits: number; pages: Set<string>; statuses: Record<string, number>; last: number; dns?: string[]; ips: Map<string, number> }>();
  const days = new Map<string, { google: number; bing: number; ai: number; seo: number; other: number; people: number }>();
  const gPages = new Map<string, { hits: number; status: number }>(), gErrors = new Map<string, { hits: number; status: number }>();
  let lines = 0, parsed = 0, people = 0, from = Infinity, to = -Infinity;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    lines++;
    const h = parseLine(line);
    if (!h) continue;
    parsed++;
    const ms = h.at?.getTime();
    if (ms !== undefined) { from = Math.min(from, ms); to = Math.max(to, ms); }
    const day = h.at ? h.at.toISOString().slice(0, 10) : null;
    const d = day ? (days.get(day) ?? days.set(day, { google: 0, bing: 0, ai: 0, seo: 0, other: 0, people: 0 }).get(day)!) : null;
    const b = botOf(h.ua);
    if (!b) { people++; if (d) d.people++; continue; }
    const e = bots.get(b.name) ?? bots.set(b.name, { kind: b.kind, hits: 0, pages: new Set(), statuses: { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 }, last: 0, dns: b.dns, ips: new Map() }).get(b.name)!;
    e.hits++; e.pages.add(h.path); e.statuses[bucket(h.status)]++; if (ms && ms > e.last) e.last = ms;
    if (b.dns && h.ip) e.ips.set(h.ip, (e.ips.get(h.ip) ?? 0) + 1);
    if (d) { if (b.name === 'Googlebot') d.google++; else if (b.name === 'Bingbot') d.bing++; else if (b.kind === 'ai') d.ai++; else if (b.kind === 'seo') d.seo++; else d.other++; }
    if (b.name === 'Googlebot') {
      const p = gPages.get(h.path) ?? { hits: 0, status: h.status }; p.hits++; p.status = h.status; gPages.set(h.path, p);
      if (h.status >= 400) { const x = gErrors.get(`${h.path} ${h.status}`) ?? { hits: 0, status: h.status }; x.hits++; gErrors.set(`${h.path} ${h.status}`, x); }
    }
  }
  if (!parsed) throw new AuthError(400, lines ? 'Those lines aren’t a web server access log ' + BRAND + ' can read (combined or common log format, or JSON lines)' : 'Paste or upload an access log');
  // Verify the busiest addresses of bots that publish their DNS (fake Googlebots are common).
  let budget = VERIFY_MAX;
  const verified: Record<string, { checked: number; real: number; fakeHits: number }> = {};
  for (const [name, e] of bots) {
    if (!e.dns || !e.ips.size) continue;
    const v = { checked: 0, real: 0, fakeHits: 0 };
    for (const [ip, hits] of top(e.ips, x => x, Math.max(0, budget))) {
      budget--; v.checked++;
      if (await o.verify(ip, e.dns)) v.real++; else v.fakeHits += hits;
    }
    verified[name] = v;
  }
  const gCrawled = new Set(gPages.keys()), norm = (p: string) => p.replace(/\/+$/, '') || '/';
  const crawledNorm = new Set([...gCrawled].map(norm));
  const notCrawled = [...new Set(o.audited.map(norm))].filter(p => !crawledNorm.has(p));
  return {
    lines, parsed, skipped: lines - parsed, people,
    from: Number.isFinite(from) ? new Date(from).toISOString() : null, to: Number.isFinite(to) ? new Date(to).toISOString() : null,
    bots: [...bots.entries()].sort((a, b) => b[1].hits - a[1].hits).map(([name, e]) => ({ name, kind: e.kind, hits: e.hits, pages: e.pages.size, statuses: e.statuses,
      lastSeen: e.last ? new Date(e.last).toISOString() : null, ...(verified[name] ? { verified: verified[name] } : {}) })),
    days: [...days.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, v]) => ({ day, ...v })),
    googlebot: {
      topPages: top(gPages, v => v.hits, 50).map(([path, v]) => ({ path, hits: v.hits, status: v.status })),
      errors: top(gErrors, v => v.hits, 50).map(([k, v]) => ({ path: k.slice(0, k.lastIndexOf(' ')), status: v.status, hits: v.hits })),
      notCrawled: notCrawled.slice(0, 100), notCrawledCount: notCrawled.length, auditedPages: o.audited.length,
    },
  };
}

export function createLogs(o: { db: DbConfig; verify?: Verify }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('site', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include site health for this client' : 'Your role doesn’t allow this');
  };

  function overview(m: Member, clientId: string) {
    need(m, clientId, 'view');
    const list = q<{ id: string }[]>(`SELECT coalesce(json_agg(json_build_object('id', id, 'name', name, 'at', created_at, 'by', created_by, 'lines', lines, 'from', from_at, 'to', to_at) ORDER BY created_at DESC), '[]')
      FROM (SELECT * FROM log_analyses WHERE client_id = :'c'::uuid ORDER BY created_at DESC LIMIT 20) x;`, { c: clientId });
    return { edit: as<boolean>(m, `SELECT to_json(current_can('site', 'edit'));`), analyses: list, latest: list[0] ? get(m, list[0].id) : null, perDay: PER_DAY, maxMb: MAX_BYTES / 1e6 };
  }
  function get(m: Member, id: string) {
    const r = as<{ clientId: string; name: string; at: string; by: string; summary: object } | null>(m, `SELECT json_build_object('clientId', client_id, 'name', name, 'at', created_at, 'by', created_by, 'summary', summary)
      FROM log_analyses WHERE id::text = :'i';`, { i: id });
    if (!r) throw new AuthError(404, 'Not found');
    need(m, r.clientId, 'view');
    return { id, name: r.name, at: r.at, by: r.by, ...r.summary };
  }
  async function run(m: Member, clientId: string, i: { name?: unknown; text?: unknown }) {
    need(m, clientId, 'edit');
    const text = typeof i.text === 'string' ? i.text : '';
    if (text.length > MAX_BYTES) throw new AuthError(413, `Up to ${MAX_BYTES / 1e6} MB of log at a time`);
    if (q<number>(`SELECT to_json(count(*)) FROM log_analyses WHERE client_id = :'c'::uuid AND created_at > now() - interval '1 day';`, { c: clientId }) >= PER_DAY)
      throw new AuthError(429, `That’s ${PER_DAY} log analyses for this client today. Try again tomorrow.`);
    const audited = q<string[]>(`SELECT coalesce(json_agg(DISTINCT regexp_replace(p.url, '^https?://[^/]+', '')), '[]') FROM crawl_pages p WHERE p.crawl_id = (SELECT id FROM site_crawls
      WHERE client_id = :'c'::uuid AND role = 'client' AND purpose = 'audit' AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1) AND p.status = 200 AND NOT coalesce(p.noindex, false);`, { c: clientId })
      .map(p => p || '/');
    const s = await analyze(text, { audited, verify: o.verify ?? verifyDns });
    const name = (typeof i.name === 'string' && i.name.trim() ? i.name.trim() : `Log ${(s.from ?? new Date().toISOString()).slice(0, 10)}${s.to && s.to.slice(0, 10) !== (s.from ?? '').slice(0, 10) ? ` to ${s.to.slice(0, 10)}` : ''}`).slice(0, 120);
    const id = q<string>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO log_analyses (agency_id, client_id, name, summary, lines, from_at, to_at, created_by)
        SELECT agency_id, id, :'n', :'s'::jsonb, :'l'::int, nullif(:'f', '')::timestamptz, nullif(:'t', '')::timestamptz, :'actor' FROM clients WHERE id = :'c'::uuid RETURNING to_json(id);
      COMMIT;`, { actor: m.email, c: clientId, n: name, s: JSON.stringify(s), l: String(s.lines), f: s.from ?? '', t: s.to ?? '' });
    return get(m, id);
  }
  return { overview, get, run };
}
export type Logs = ReturnType<typeof createLogs>;
