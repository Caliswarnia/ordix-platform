// Web analytics (036, Ahrefs parity): a privacy-first page-view script the client's site loads from Ordix, and the
// numbers it gives: visitors, page views, top pages, channels, sources (with AI assistants apart), devices and a daily
// chart, the last 30 days against the 30 before. See db/036_web_analytics.sql for what is and isn't kept.
//   - /a.js is the script (about 1 KB, no cookies, no storage); it posts {k, u, r} to /a/e with sendBeacon, on load
//     and on in-page navigation (history.pushState / popstate);
//   - the collector answers 202 to everything, keeps only pages on the client's own domain, drops bots, limits each
//     address to 120 events a minute, and writes in batches (every 5 seconds) so a page view never waits on the database.
import { createHash, randomBytes } from 'node:crypto';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { isAiSource } from './connections.ts';
import { bare } from './marketdata.ts';

type Member = SignedIn & { workspace: Workspace };
export type Channel = 'direct' | 'search' | 'ai' | 'social' | 'email' | 'paid' | 'referral';
const BOT = /bot|crawl|spider|slurp|headless|lighthouse|pingdom|uptime|monitor|preview|facebookexternalhit|curl|wget|python|node-fetch|axios|go-http|java\//i;
const SEARCH = /(^|\.)(google\.[a-z.]+|bing\.com|duckduckgo\.com|search\.yahoo\.com|yahoo\.com|ecosia\.org|baidu\.com|yandex\.[a-z.]+|search\.brave\.com|startpage\.com|aol\.com)$/;
const SOCIAL = /(^|\.)(facebook\.com|fb\.com|instagram\.com|t\.co|x\.com|twitter\.com|linkedin\.com|lnkd\.in|reddit\.com|youtube\.com|youtu\.be|tiktok\.com|pinterest\.[a-z.]+|threads\.net|nextdoor\.com|bsky\.app)$/;

/** The script sites load. `origin` is where events go (Ordix's public address). */
export function script(origin: string): string {
  return `(function(){var s=document.currentScript,k=s&&s.getAttribute('data-site');if(!k||navigator.webdriver)return;` +
    `var e=${JSON.stringify(origin.replace(/\/$/, '') + '/a/e')},l='';function p(){var u=location.href;if(u===l)return;var r=l?'':document.referrer;l=u;` +
    `var b=JSON.stringify({k:k,u:u,r:r});if(navigator.sendBeacon&&navigator.sendBeacon(e,b))return;try{fetch(e,{method:'POST',body:b,keepalive:true,mode:'no-cors'})}catch(x){}}` +
    `var h=history.pushState;if(h){history.pushState=function(){h.apply(this,arguments);setTimeout(p,0)};addEventListener('popstate',function(){setTimeout(p,0)})}` +
    `if(document.visibilityState==='prerender')document.addEventListener('visibilitychange',p,{once:true});else p()})();`;
}

/** Channel from the referrer host, the page's own host and UTM tags. */
export function channelOf(refHost: string, ownHost: string, utm: { source: string; medium: string }): Channel {
  const md = utm.medium.toLowerCase(), src = (utm.source || refHost).toLowerCase();
  if (/^(cpc|ppc|paid|paidsearch|paid_search|paid-social|paid_social|display|cpm|banner)$/.test(md)) return 'paid';
  if (/^e-?mail$|newsletter/.test(md)) return 'email';
  if (src && isAiSource(src)) return 'ai';
  if (md === 'social' || (src && SOCIAL.test(src))) return 'social';
  if (md === 'organic' || (refHost && SEARCH.test(refHost))) return 'search';
  if (!refHost || refHost === ownHost || refHost.endsWith('.' + ownHost) || ownHost.endsWith('.' + refHost)) return utm.source ? 'referral' : 'direct';
  return 'referral';
}
export const deviceOf = (ua: string): 'mobile' | 'tablet' | 'desktop' => /ipad|tablet|kindle|silk|playbook|(android(?!.*mobile))/i.test(ua) ? 'tablet' : /mobi|iphone|ipod|android.*mobile|windows phone/i.test(ua) ? 'mobile' : 'desktop';
const host = (u: string) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const clip = (s: string | null | undefined, n: number) => s ? s.replace(/[\x00-\x1f]/g, '').slice(0, n) : null;

export function createWebStats(o: { db: DbConfig; now?: () => Date }) {
  const now = o.now ?? (() => new Date());
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, area: 'seo' | 'site', lvl: 'view' | 'edit') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can(:'a', :'l'));`, { c: clientId, a: area, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include this area for this client' : 'Your role doesn’t allow this');
  };

  // Active sites by key, refreshed every minute.
  let sites = new Map<string, { clientId: string; domain: string }>(), sitesAt = 0;
  const siteFor = (key: string) => {
    if (Date.now() - sitesAt > 60_000) {
      sites = new Map(q<{ key: string; clientId: string; domain: string | null }[]>(`SELECT coalesce(json_agg(json_build_object('key', w.key, 'clientId', w.client_id, 'domain', c.domain)), '[]')
        FROM web_sites w JOIN clients c ON c.id = w.client_id JOIN agencies a ON a.id = c.agency_id WHERE w.active AND c.archived_at IS NULL AND a.status = 'active';`)
        .filter(s => s.domain).map(s => [s.key, { clientId: s.clientId, domain: bare(s.domain!) }]));
      sitesAt = Date.now();
    }
    return sites.get(key);
  };
  // Today's salt (made once a day, older ones deleted).
  let salt = { day: '', value: '' };
  const saltFor = (day: string) => {
    if (salt.day !== day) {
      const v = q<string>(`INSERT INTO web_salts (day, salt) VALUES (:'d'::date, :'s') ON CONFLICT (day) DO NOTHING;
        DELETE FROM web_salts WHERE day < :'d'::date; SELECT to_json(salt) FROM web_salts WHERE day = :'d'::date;`, { d: day, s: randomBytes(32).toString('hex') });
      salt = { day, value: v };
    }
    return salt.value;
  };
  const limits = new Map<string, number>(); let limitMinute = 0;
  let queue: object[] = [];

  /** One beacon. Returns whether it was kept (the HTTP answer is 202 either way). */
  function collect(body: string, ip: string, ua: string): boolean {
    const minute = Math.floor(Date.now() / 60000);
    if (minute !== limitMinute) { limits.clear(); limitMinute = minute; }
    const n = (limits.get(ip) ?? 0) + 1; limits.set(ip, n);
    if (n > 120 || !ua || BOT.test(ua) || body.length > 3000 || queue.length >= 10000) return false;
    let d: { k?: unknown; u?: unknown; r?: unknown };
    try { d = JSON.parse(body); } catch { return false; }
    const site = typeof d.k === 'string' && /^[a-z0-9]{20}$/.test(d.k) ? siteFor(d.k) : undefined;
    if (!site || typeof d.u !== 'string') return false;
    let page: URL; try { page = new URL(d.u); } catch { return false; }
    const own = page.hostname.toLowerCase().replace(/^www\./, '');
    if (!/^https?:$/.test(page.protocol) || (own !== site.domain && !own.endsWith('.' + site.domain))) return false;
    const ref = typeof d.r === 'string' ? host(d.r) : '';
    const p = page.searchParams, utm = { source: (p.get('utm_source') ?? '').trim().toLowerCase(), medium: (p.get('utm_medium') ?? '').trim().toLowerCase(), campaign: (p.get('utm_campaign') ?? '').trim() };
    const t = now(), day = t.toISOString().slice(0, 10);
    const visitor = createHash('sha256').update(`${saltFor(day)}|${ip}|${ua}|${site.clientId}`).digest().readBigInt64BE(0).toString();
    const external = ref && ref !== own && !ref.endsWith('.' + site.domain) && ref !== site.domain;
    queue.push({ client_id: site.clientId, at: t.toISOString(), path: clip(page.pathname, 300) || '/', referrer: external ? clip(ref, 253) : null,
      source: clip(utm.source || (external ? ref : ''), 100) || null, medium: clip(utm.medium, 50) || null, campaign: clip(utm.campaign, 100) || null,
      channel: channelOf(external ? ref : '', own, utm), device: deviceOf(ua), visitor });
    return true;
  }
  /** Writes what's queued in one statement; hourly, deletes events past 400 days. */
  let lastPrune = 0;
  function flush(): number {
    const rows = queue; queue = [];
    if (rows.length) q(`INSERT INTO web_events (client_id, at, path, referrer, source, medium, campaign, channel, device, visitor)
      SELECT client_id, at, path, referrer, source, medium, campaign, channel, device, visitor FROM jsonb_to_recordset(:'r'::jsonb)
        AS x(client_id uuid, at timestamptz, path text, referrer text, source text, medium text, campaign text, channel text, device text, visitor bigint); SELECT 'null'::json;`, { r: JSON.stringify(rows) });
    if (Date.now() - lastPrune > 3600_000) { lastPrune = Date.now(); q(`DELETE FROM web_events WHERE at < now() - interval '400 days'; SELECT 'null'::json;`); }
    return rows.length;
  }

  /** Site health edit: turn the script on (making a key), off, or give it a new key. */
  function setup(m: Member, clientId: string, action: 'enable' | 'disable' | 'rotate') {
    need(m, clientId, 'site', 'edit');
    const key = randomBytes(15).toString('base64').toLowerCase().replace(/[^a-z0-9]/g, '').padEnd(20, '0').slice(0, 20);
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO web_sites (client_id, agency_id, key, active, updated_by) SELECT id, agency_id, :'k', :'act' <> 'disable', :'actor' FROM clients WHERE id = :'c'::uuid
       ON CONFLICT (client_id) DO UPDATE SET active = :'act' <> 'disable', key = CASE WHEN :'act' = 'rotate' THEN EXCLUDED.key ELSE web_sites.key END, updated_by = EXCLUDED.updated_by, updated_at = now();
       SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, k: key, act: action });
    sitesAt = 0;
    return q<{ key: string; active: boolean }>(`SELECT json_build_object('key', key, 'active', active) FROM web_sites WHERE client_id = :'c'::uuid;`, { c: clientId });
  }

  function overview(m: Member, clientId: string) {
    need(m, clientId, 'seo', 'view');
    const t = now(), from = new Date(t.getTime() - 30 * 86400000).toISOString(), prev = new Date(t.getTime() - 60 * 86400000).toISOString();
    const site = q<{ key: string; active: boolean; domain: string | null } | null>(`SELECT json_build_object('key', w.key, 'active', w.active, 'domain', c.domain) FROM clients c LEFT JOIN web_sites w ON w.client_id = c.id WHERE c.id = :'c'::uuid;`, { c: clientId });
    const stats = q<Record<string, any>>(`WITH e AS (SELECT * FROM web_events WHERE client_id = :'c'::uuid AND at >= :'p'::timestamptz),
        cur AS (SELECT * FROM e WHERE at >= :'f'::timestamptz), old AS (SELECT * FROM e WHERE at < :'f'::timestamptz),
        visits AS (SELECT DISTINCT date_trunc('day', at) AS d, visitor FROM cur)
      SELECT json_build_object(
        'pageviews', (SELECT count(*) FROM cur), 'pageviewsPrev', (SELECT count(*) FROM old),
        'visitors', (SELECT count(*) FROM visits), 'visitorsPrev', (SELECT count(*) FROM (SELECT DISTINCT date_trunc('day', at), visitor FROM old) x),
        'live', (SELECT count(DISTINCT visitor) FROM cur WHERE at > :'live'::timestamptz),
        'days', (SELECT coalesce(json_agg(json_build_object('day', d, 'visitors', v, 'pageviews', pv) ORDER BY d), '[]') FROM
                  (SELECT to_char(date_trunc('day', at), 'YYYY-MM-DD') AS d, count(DISTINCT visitor) AS v, count(*) AS pv FROM cur GROUP BY 1) x),
        'pages', (SELECT coalesce(json_agg(json_build_object('path', path, 'pageviews', pv, 'visitors', v) ORDER BY pv DESC), '[]') FROM
                  (SELECT path, count(*) AS pv, count(DISTINCT (date_trunc('day', at), visitor)) AS v FROM cur GROUP BY path ORDER BY 2 DESC LIMIT 50) x),
        'channels', (SELECT coalesce(json_agg(json_build_object('channel', ch, 'visitors', v, 'visitorsPrev', vp) ORDER BY v DESC), '[]') FROM
                  (SELECT ch, sum(v) FILTER (WHERE cur) AS v, coalesce(sum(v) FILTER (WHERE NOT cur), 0) AS vp FROM
                    (SELECT channel AS ch, at >= :'f'::timestamptz AS cur, count(DISTINCT (date_trunc('day', at), visitor)) AS v FROM e GROUP BY 1, 2) y GROUP BY ch HAVING sum(v) FILTER (WHERE cur) > 0) x),
        'sources', (SELECT coalesce(json_agg(json_build_object('source', source, 'channel', channel, 'visitors', v) ORDER BY v DESC), '[]') FROM
                  (SELECT source, channel, count(DISTINCT (date_trunc('day', at), visitor)) AS v FROM cur WHERE source IS NOT NULL GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 50) x),
        'campaigns', (SELECT coalesce(json_agg(json_build_object('campaign', campaign, 'source', source, 'visitors', v) ORDER BY v DESC), '[]') FROM
                  (SELECT campaign, source, count(DISTINCT (date_trunc('day', at), visitor)) AS v FROM cur WHERE campaign IS NOT NULL GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20) x),
        'devices', (SELECT coalesce(json_object_agg(device, v), '{}') FROM (SELECT device, count(DISTINCT (date_trunc('day', at), visitor)) AS v FROM cur GROUP BY 1) x),
        'firstAt', (SELECT min(at) FROM web_events WHERE client_id = :'c'::uuid));`,
      { c: clientId, f: from, p: prev, live: new Date(t.getTime() - 30 * 60000).toISOString() });
    return { manage: as<boolean>(m, `SELECT to_json(current_can('site', 'edit'));`), site: site?.key ? { key: site.key, active: site.active } : null, domain: site?.domain ? bare(site.domain) : null, ...stats };
  }
  return { collect, flush, setup, overview, script };
}
export type WebStats = ReturnType<typeof createWebStats>;
