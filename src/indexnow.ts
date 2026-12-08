// IndexNow (037, Ahrefs parity): tells the IndexNow search engines (Bing, Yandex, Seznam, Naver and others; not
// Google) which of a client's pages changed, so fixes are re-crawled soon after they go live. See db/037_indexnow.sql.
//   - each client has a 32-character key; the site serves it at https://<host>/<key>.txt. Ordix checks the file on
//     the bare domain and then on www., and keeps the host it was found on: only pages on that host are sent;
//   - run() (every 5 minutes) sends the pages of site fixes marked done since the last send, after reading GitHub for
//     merged pull requests; manual sends take pasted addresses or every page of the latest audit (10 a day per client);
//   - IndexNow's answers: 200/202 taken; 400 bad request; 403 key file not found or wrong (Ordix re-checks before the
//     next send); 422 pages not on the host; 429 too many.
import { randomBytes } from 'node:crypto';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { bare } from './marketdata.ts';
import { BRAND } from './brand.ts';

type Member = SignedIn & { workspace: Workspace };
type Trigger = 'fix' | 'manual' | 'audit';
interface Site { clientId: string; key: string; host: string; active: boolean; verifiedAt: string | null; checkError: string | null; domain: string | null; through: string }
export const ENDPOINT = 'https://api.indexnow.org/indexnow';
const MAX_URLS = 10_000, MANUAL_PER_DAY = 10;
const ANSWER: Record<number, string> = {
  200: 'Sent', 202: 'Sent (IndexNow is still checking the key)', 400: 'IndexNow said the request was malformed',
  403: 'IndexNow couldn’t find the key file or it doesn’t match', 422: 'IndexNow said these pages aren’t on the key’s host', 429: 'IndexNow asked to slow down',
};

/** Keeps only http(s) addresses on `host`, without fragments, once each. */
export function urlsFor(host: string, list: unknown[]): string[] {
  const out = new Set<string>();
  for (const x of list) {
    if (typeof x !== 'string') continue;
    try { const u = new URL(x.trim()); if (/^https?:$/.test(u.protocol) && u.hostname.toLowerCase() === host) { u.hash = ''; out.add(u.toString()); } } catch { /* not an address */ }
  }
  return [...out].slice(0, MAX_URLS);
}

export function createIndexNow(o: { db: DbConfig; fetchFn?: typeof fetch; prs: { sync: (clientId: string, force?: boolean) => Promise<void>; addFile: (m: Member, clientId: string, name: string, text: string, what: string) => Promise<{ url: string | null; exists: boolean; path: string }> } }) {
  const f = o.fetchFn ?? fetch;
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('site', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include this area for this client' : 'Your role doesn’t allow this');
  };
  const siteOf = (clientId: string) => q<Site | null>(`SELECT to_json(x) FROM (SELECT c.id AS "clientId", s.key, s.host, s.active, s.verified_at AS "verifiedAt",
      s.check_error AS "checkError", c.domain, s.fixes_through AS through FROM clients c LEFT JOIN indexnow_sites s ON s.client_id = c.id WHERE c.id = :'c'::uuid) x;`, { c: clientId });
  const save = (actor: string, clientId: string, set: string, vars: Record<string, string> = {}) =>
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       UPDATE indexnow_sites SET ${set}, updated_by = :'actor', updated_at = now() WHERE client_id = :'c'::uuid; SELECT 'null'::json; COMMIT;`, { actor, c: clientId, ...vars });

  /** Looks for the key file on the bare domain, then www.; records what it found. */
  async function check(site: Site, actor: string): Promise<boolean> {
    const root = bare(site.domain ?? site.host);
    let found = '', why = '';
    for (const h of [root, `www.${root}`]) {
      try {
        const r = await f(`https://${h}/${site.key}.txt`, { redirect: 'manual', headers: { 'user-agent': 'Ordix IndexNow check' }, signal: AbortSignal.timeout(10_000) });
        const body = r.status === 200 ? (await r.text()).trim() : '';
        if (r.status === 200 && body === site.key) { found = h; break; }
        why ||= r.status === 200 ? `https://${h}/${site.key}.txt doesn’t contain the key` : r.status >= 300 && r.status < 400 ? '' : `https://${h}/${site.key}.txt answered ${r.status}`;
      } catch { why ||= `${BRAND} couldn’t reach https://${h}`; }
    }
    if (found) save(actor, site.clientId, `host = :'h', verified_at = now(), check_error = NULL`, { h: found });
    else save(actor, site.clientId, `verified_at = NULL, check_error = :'e'`, { e: why || `No ${site.key}.txt at ${root} or www.${root}` });
    return !!found;
  }

  /** Sends pages and records the answer. */
  async function ping(site: Site, urls: string[], trigger: Trigger, by: string) {
    let status: number | null = null, message: string;
    try {
      const r = await f(ENDPOINT, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', 'user-agent': 'Ordix' }, signal: AbortSignal.timeout(20_000),
        body: JSON.stringify({ host: site.host, key: site.key, keyLocation: `https://${site.host}/${site.key}.txt`, urlList: urls }) });
      status = r.status; message = ANSWER[r.status] ?? `IndexNow answered ${r.status}`;
    } catch { message = BRAND + ' couldn’t reach IndexNow'; }
    const ok = status === 200 || status === 202;
    q(`INSERT INTO indexnow_pings (client_id, trigger, urls, status, ok, message, sent_by) VALUES (:'c'::uuid, :'t', ARRAY(SELECT jsonb_array_elements_text(:'u'::jsonb)), nullif(:'s', '')::int, :'ok'::boolean, :'msg', :'by');
       SELECT 'null'::json;`, { c: site.clientId, t: trigger, u: JSON.stringify(urls), s: status == null ? '' : String(status), ok: String(ok), msg: message, by });
    if (status === 403) save('system:indexnow', site.clientId, `verified_at = NULL, check_error = :'e'`, { e: message });
    return { ok, status, message, sent: urls.length };
  }

  function info(m: Member, clientId: string) {
    need(m, clientId, 'view');
    const s = siteOf(clientId)!;
    const pings = q<unknown[]>(`SELECT coalesce(json_agg(json_build_object('at', at, 'trigger', trigger, 'count', cardinality(urls), 'urls', urls[1:5], 'status', status, 'ok', ok,
        'message', message, 'by', sent_by) ORDER BY at DESC), '[]') FROM (SELECT * FROM indexnow_pings WHERE client_id = :'c'::uuid ORDER BY at DESC LIMIT 20) x;`, { c: clientId });
    const waiting = s.key ? q<number>(`SELECT to_json(count(*)) FROM site_fixes WHERE client_id = :'c'::uuid AND status = 'done' AND done_at > :'t'::timestamptz AND target_url IS NOT NULL;`, { c: clientId, t: s.through }) : 0;
    const repo = q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM client_repos WHERE client_id = :'c'::uuid));`, { c: clientId });
    return { manage: as<boolean>(m, `SELECT to_json(current_can('site', 'edit'));`), domain: s.domain ? bare(s.domain) : null, repo,
      site: s.key ? { key: s.key, host: s.host, active: s.active, verifiedAt: s.verifiedAt, checkError: s.checkError, keyUrl: `https://${s.host}/${s.key}.txt` } : null,
      waiting, pings };
  }

  /** Site edit: turn on (making a key), off, or start over with a new key. */
  function setup(m: Member, clientId: string, action: 'enable' | 'disable' | 'rotate') {
    need(m, clientId, 'edit');
    const s = siteOf(clientId)!;
    if (!s.domain) throw new AuthError(409, 'Add this client’s website address first');
    const key = randomBytes(16).toString('hex');
    if (!s.key) {
      if (action !== 'enable') throw new AuthError(409, 'IndexNow isn’t on for this client');
      q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
         INSERT INTO indexnow_sites (client_id, agency_id, key, host, updated_by) SELECT id, agency_id, :'k', :'h', :'actor' FROM clients WHERE id = :'c'::uuid;
         SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, k: key, h: bare(s.domain) });
    } else if (action === 'rotate') save(m.email, clientId, `key = :'k', verified_at = NULL, check_error = NULL, active = true`, { k: key });
    else save(m.email, clientId, `active = :'a'::boolean`, { a: String(action === 'enable') });
    return info(m, clientId);
  }

  /** Site edit: check the key file now. */
  async function verify(m: Member, clientId: string) {
    need(m, clientId, 'edit');
    const s = siteOf(clientId)!;
    if (!s.key) throw new AuthError(409, 'Turn IndexNow on first');
    await check(s, m.email);
    return info(m, clientId);
  }

  /** Site edit: a pull request adding the key file, when the website's repository is connected. */
  async function keyFilePr(m: Member, clientId: string) {
    need(m, clientId, 'edit');
    const s = siteOf(clientId)!;
    if (!s.key) throw new AuthError(409, 'Turn IndexNow on first');
    return o.prs.addFile(m, clientId, `${s.key}.txt`, `${s.key}\n`, 'the IndexNow key file');
  }

  /** Site edit: send pasted addresses, or every page of the latest audit. */
  async function submit(m: Member, clientId: string, b: { urls?: unknown; all?: unknown }) {
    need(m, clientId, 'edit');
    let s = siteOf(clientId)!;
    if (!s.key || !s.active) throw new AuthError(409, 'Turn IndexNow on first');
    if (!s.verifiedAt) {
      if (!(await check(s, m.email))) throw new AuthError(409, `${BRAND} can’t find the key file yet. Put ${s.key}.txt (containing just the key) at the site’s top folder, then check again.`);
      s = siteOf(clientId)!;
    }
    const used = q<number>(`SELECT to_json(count(*)) FROM indexnow_pings WHERE client_id = :'c'::uuid AND trigger <> 'fix' AND at > now() - interval '1 day';`, { c: clientId });
    if (used >= MANUAL_PER_DAY) throw new AuthError(429, `That’s ${MANUAL_PER_DAY} sends for this client today. Try again tomorrow.`);
    const all = b.all === true;
    const list = all ? q<string[]>(`SELECT coalesce(json_agg(p.url), '[]') FROM crawl_pages p WHERE p.crawl_id = (SELECT id FROM site_crawls WHERE client_id = :'c'::uuid AND role = 'client'
        AND purpose = 'audit' AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1) AND p.status = 200 AND NOT coalesce(p.noindex, false);`, { c: clientId })
      : Array.isArray(b.urls) ? b.urls.slice(0, MAX_URLS * 2) : [];
    const urls = urlsFor(s.host, list);
    if (!urls.length) throw new AuthError(400, all ? `The latest site audit has no pages on ${s.host}. Run an audit first.` : `Paste one or more page addresses on ${s.host}`);
    return ping(s, urls, all ? 'audit' : 'manual', m.email);
  }

  /** Every 5 minutes: send the pages of fixes marked done since the last send, for every client with a checked key. */
  async function run() {
    const sites = q<Site[]>(`SELECT coalesce(json_agg(json_build_object('clientId', s.client_id, 'key', s.key, 'host', s.host, 'active', s.active, 'verifiedAt', s.verified_at,
        'checkError', s.check_error, 'domain', c.domain, 'through', s.fixes_through)), '[]') FROM indexnow_sites s JOIN clients c ON c.id = s.client_id
        JOIN agencies a ON a.id = c.agency_id WHERE s.active AND c.archived_at IS NULL AND a.status = 'active';`);
    let sent = 0;
    for (let s of sites) {
      try {
        await o.prs.sync(s.clientId).catch(() => null);                  // pull requests merged in GitHub mark their fixes done
        const done = q<{ url: string; at: string }[]>(`SELECT coalesce(json_agg(json_build_object('url', target_url, 'at', done_at) ORDER BY done_at), '[]') FROM site_fixes
          WHERE client_id = :'c'::uuid AND status = 'done' AND done_at > :'t'::timestamptz AND target_url IS NOT NULL;`, { c: s.clientId, t: s.through });
        if (!done.length) continue;
        if (!s.verifiedAt) { if (!(await check(s, 'system:indexnow'))) continue; s = siteOf(s.clientId)!; }
        const urls = urlsFor(s.host, done.map(d => d.url));
        const r: { ok: boolean; status?: number | null } = urls.length ? await ping(s, urls, 'fix', 'system:indexnow') : { ok: true };
        // A refused request (bad pages) isn't retried; an unreachable service, a bad key or "slow down" is, next time.
        if (r.ok || (r.status && r.status !== 403 && r.status !== 429)) { save('system:indexnow', s.clientId, `fixes_through = :'t'::timestamptz`, { t: done[done.length - 1].at }); sent += urls.length; }
      } catch (e) { console.error(e); }
    }
    return sent;
  }

  return { info, setup, verify, keyFilePr, submit, run };
}
export type IndexNow = ReturnType<typeof createIndexNow>;
