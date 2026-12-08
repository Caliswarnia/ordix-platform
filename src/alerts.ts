// Alerts (029): changes found in data Ordix already keeps, recorded once per change, shown in each client's Alerts
// tab and sent as an email digest to the people who asked for them (see db/029_alerts.sql for the rules).
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import type { Mailer } from './mail.ts';
import { dataForSeo, bare } from './marketdata.ts';

type Member = SignedIn & { workspace: Workspace };
export const KINDS = ['rank', 'ai', 'local', 'site', 'links', 'mention'] as const;
const AREA: Record<string, string> = { rank: 'seo', ai: 'seo', local: 'seo', site: 'site', links: 'backlinks', mention: 'backlinks' };
const LABEL: Record<string, string> = { rank: 'Keyword rankings', ai: 'AI Overview citations', local: 'Map-pack rankings', site: 'New site health issues', links: 'New and lost backlinks', mention: 'New brand mentions' };
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** Whether a position change is worth an alert, and whether it's good news. Null = not in the top 100. */
export function rankChange(prev: number | null, cur: number | null): { alert: boolean; good: boolean } {
  const p = prev ?? 101, c = cur ?? 101;
  const crossed = (n: number) => (p <= n) !== (c <= n);
  return { alert: p !== c && ((Math.abs(p - c) >= 3 && Math.min(p, c) <= 20) || crossed(10) || crossed(3)), good: c < p };
}

export function createAlerts(o: { db: DbConfig; secrets: SecretStore; mailer: Mailer; fetchFn?: typeof fetch; publicUrl: string }) {
  const f = o.fetchFn ?? fetch;
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const add = (rows: { clientId: string; kind: string; key: string; title: string; detail: object; good: boolean | null }[]) => {
    if (!rows.length) return 0;
    return q<number>(`WITH x AS (INSERT INTO alerts (agency_id, client_id, kind, area, key, title, detail, good)
        SELECT c.agency_id, c.id, r.kind, r.area, r.key, left(r.title, 300), r.detail, r.good FROM jsonb_to_recordset(:'rows'::jsonb) AS r(client_id uuid, kind text, area text, key text, title text, detail jsonb, good boolean)
        JOIN clients c ON c.id = r.client_id ON CONFLICT (key) DO NOTHING RETURNING 1) SELECT to_json(count(*)) FROM x;`,
      { rows: JSON.stringify(rows.map(r => ({ client_id: r.clientId, kind: r.kind, area: AREA[r.kind], key: r.key, title: r.title, detail: r.detail, good: r.good }))) });
  };

  /** Looks at the last 3 days of rank checks, map scans and site audits, and records what changed. */
  function detect(): number {
    const ranks = q<{ id: string; clientId: string; keyword: string; location: string; on: string; cur: number | null; prev: number | null; aiCur: boolean | null; aiPrev: boolean | null; modeCur: boolean | null; modePrev: boolean | null }[]>(`
      SELECT coalesce(json_agg(json_build_object('id', t.id, 'clientId', t.client_id, 'keyword', t.keyword, 'location', t.location, 'on', l.checked_on,
        'cur', l.position, 'prev', p.position, 'aiCur', l.ai_cited, 'aiPrev', p.ai_cited, 'modeCur', l.ai_mode_cited, 'modePrev', p.ai_mode_cited)), '[]')
      FROM tracked_keywords t
      JOIN LATERAL (SELECT * FROM keyword_ranks r WHERE r.tracked_id = t.id ORDER BY r.checked_on DESC LIMIT 1) l ON l.checked_on >= current_date - 2
      JOIN LATERAL (SELECT * FROM keyword_ranks r WHERE r.tracked_id = t.id AND r.checked_on < l.checked_on ORDER BY r.checked_on DESC LIMIT 1) p ON true
      WHERE t.active;`);
    const rows: Parameters<typeof add>[0] = [];
    const pos = (n: number | null) => n === null ? 'not in the top 100' : `#${n}`;
    for (const r of ranks) {
      const ch = rankChange(r.prev, r.cur);
      if (ch.alert) rows.push({ clientId: r.clientId, kind: 'rank', key: `rank:${r.id}:${r.on}`, good: ch.good,
        title: `“${r.keyword}” ${ch.good ? 'rose' : 'fell'} from ${pos(r.prev)} to ${pos(r.cur)}`, detail: { keyword: r.keyword, location: r.location, from: r.prev, to: r.cur } });
      if (r.aiCur !== null && r.aiPrev !== null && r.aiCur !== r.aiPrev) rows.push({ clientId: r.clientId, kind: 'ai', key: `ai:${r.id}:${r.on}`, good: r.aiCur,
        title: `Google’s AI Overview for “${r.keyword}” ${r.aiCur ? 'now cites' : 'no longer cites'} the site`, detail: { keyword: r.keyword, cited: r.aiCur } });
      if (r.modeCur !== null && r.modePrev !== null && r.modeCur !== r.modePrev) rows.push({ clientId: r.clientId, kind: 'ai', key: `aimode:${r.id}:${r.on}`, good: r.modeCur,
        title: `Google AI Mode for “${r.keyword}” ${r.modeCur ? 'now cites' : 'no longer cites'} the site`, detail: { keyword: r.keyword, cited: r.modeCur, aiMode: true } });
    }
    const scans = q<{ id: string; clientId: string; keyword: string; avg: number | null; prevAvg: number | null; top3: number; prevTop3: number; points: number }[]>(`
      SELECT coalesce(json_agg(json_build_object('id', s.id, 'clientId', k.client_id, 'keyword', k.keyword, 'avg', s.avg_rank, 'prevAvg', p.avg_rank, 'top3', s.top3, 'prevTop3', p.top3,
        'points', jsonb_array_length(s.points))), '[]')
      FROM local_keywords k
      JOIN LATERAL (SELECT * FROM local_scans x WHERE x.keyword_id = k.id ORDER BY x.scanned_at DESC LIMIT 1) s ON s.scanned_at > now() - interval '3 days'
      JOIN LATERAL (SELECT * FROM local_scans x WHERE x.keyword_id = k.id AND x.scanned_at < s.scanned_at ORDER BY x.scanned_at DESC LIMIT 1) p ON true
      WHERE k.active;`);
    for (const s of scans) {
      const a = s.avg ?? 21, b = s.prevAvg ?? 21;
      if (Math.abs(a - b) >= 2 || Math.abs(s.top3 - s.prevTop3) >= 2) {
        const good = s.top3 > s.prevTop3 || (s.top3 === s.prevTop3 && a < b);
        rows.push({ clientId: s.clientId, kind: 'local', key: `local:${s.id}`, good,
          title: `Map pack for “${s.keyword}”: top 3 at ${s.top3} of ${s.points} points (was ${s.prevTop3}), average ${s.avg ?? '20+'} (was ${s.prevAvg ?? '20+'})`,
          detail: { keyword: s.keyword, avg: s.avg, prevAvg: s.prevAvg, top3: s.top3, prevTop3: s.prevTop3 } });
      }
    }
    const fixes = q<{ id: string; clientId: string; title: string; url: string | null }[]>(`SELECT coalesce(json_agg(json_build_object('id', id, 'clientId', client_id, 'title', title, 'url', target_url)), '[]')
      FROM site_fixes WHERE severity = 'high' AND found_at > now() - interval '3 days';`);
    for (const x of fixes) rows.push({ clientId: x.clientId, kind: 'site', key: `site:${x.id}`, good: false, title: `New site issue: ${x.title}`, detail: { url: x.url } });
    // Brand mentions found by the weekly look (not by a person's own search), at most 10 per client per run.
    const ments = q<{ id: string; clientId: string; term: string; domain: string; title: string; url: string; sentiment: string | null; links: boolean | null }[]>(`
      SELECT coalesce(json_agg(json_build_object('id', id, 'clientId', client_id, 'term', term, 'domain', domain, 'title', title, 'url', url, 'sentiment', sentiment, 'links', links_to_client)), '[]')
      FROM (SELECT *, row_number() OVER (PARTITION BY client_id ORDER BY domain_rank DESC NULLS LAST) AS n FROM mentions WHERE via = 'watch' AND found_at > now() - interval '3 days') x WHERE n <= 10;`);
    for (const x of ments) rows.push({ clientId: x.clientId, kind: 'mention', key: `mention:${x.id}`, good: x.sentiment === 'positive' ? true : x.sentiment === 'negative' ? false : null,
      title: `“${x.term}” mentioned on ${x.domain}${x.title ? `: ${x.title}` : ''}${x.links === false ? ' (no link yet)' : ''}`, detail: { url: x.url, domain: x.domain, links: x.links } });
    let n = 0;
    for (let i = 0; i < rows.length; i += 200) n += add(rows.slice(i, i + 200));
    return n;
  }

  /** Weekly: new and lost backlinks for clients someone watches links for (agency has DataForSEO and may act). */
  async function watchLinks(): Promise<number> {
    const due = q<{ clientId: string; domain: string; ref: string; since: string }[]>(`SELECT coalesce(json_agg(json_build_object('clientId', c.id, 'domain', c.domain, 'ref', k.secret_ref,
        'since', to_char(coalesce((SELECT max(pulled_at) FROM market_data_pulls x WHERE x.client_id = c.id AND x.kind = 'link_watch' AND x.error IS NULL), now() - interval '7 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS "+00:00"'))), '[]')
      FROM clients c JOIN agencies a ON a.id = c.agency_id JOIN agency_api_keys k ON k.agency_id = a.id AND k.provider = 'dataforseo'
      WHERE c.archived_at IS NULL AND c.domain IS NOT NULL AND a.status = 'active' AND agency_may_act(a.id)
        AND EXISTS (SELECT 1 FROM alert_prefs p JOIN memberships m ON m.id = p.membership_id AND m.active WHERE p.client_id = c.id AND 'links' = ANY (p.kinds))
        AND NOT EXISTS (SELECT 1 FROM market_data_pulls x WHERE x.client_id = c.id AND x.kind = 'link_watch' AND x.pulled_at > now() - interval '7 days');`);
    for (const d of due.slice(0, 20)) {
      let cost = 0;
      try {
        const r = await dataForSeo(f, o.secrets.get(d.ref), 'POST', '/backlinks/backlinks/live', { target: bare(d.domain), mode: 'one_per_domain', backlinks_status_type: 'all',
          filters: [['first_seen', '>', d.since], 'or', ['lost_date', '>', d.since]], order_by: ['rank,desc'], limit: 200 });
        cost = r.cost;
        const items = (r.result?.items ?? []).map((i: any) => ({ from: bare(String(i.domain_from ?? '')), url: String(i.url_from ?? '').slice(0, 500), to: String(i.url_to ?? '').slice(0, 500),
          rank: Number(i.domain_from_rank ?? i.rank) || 0, lost: !!(i.is_lost || i.lost_date) })).filter((i: { from: string }) => i.from);
        const gained = items.filter((i: { lost: boolean }) => !i.lost), lost = items.filter((i: { lost: boolean }) => i.lost);
        q(`BEGIN; SELECT set_config('app.actor', 'system:alerts', true) \\g /dev/null
           INSERT INTO market_data_pulls (agency_id, client_id, kind, pulled_by, cost_usd, result) SELECT agency_id, id, 'link_watch', 'system:alerts', :'cost'::numeric, :'r'::jsonb FROM clients WHERE id = :'c'::uuid;
           SELECT 'null'::json; COMMIT;`, { c: d.clientId, cost: cost.toFixed(4), r: JSON.stringify({ since: d.since, gained: gained.length, lost: lost.length }) });
        if (gained.length || lost.length) add([{ clientId: d.clientId, kind: 'links', key: `links:${d.clientId}:${d.since}`, good: gained.length >= lost.length,
          title: `${gained.length} new and ${lost.length} lost linking site${gained.length + lost.length === 1 ? '' : 's'} this week`,
          detail: { gained: gained.slice(0, 20), lost: lost.slice(0, 20) } }]);
      } catch (e) {
        const msg = e instanceof AuthError ? e.message : 'DataForSEO couldn’t do that';
        q(`BEGIN; SELECT set_config('app.actor', 'system:alerts', true) \\g /dev/null
           INSERT INTO market_data_pulls (agency_id, client_id, kind, pulled_by, cost_usd, result, error) SELECT agency_id, id, 'link_watch', 'system:alerts', :'cost'::numeric, '{}', :'e' FROM clients WHERE id = :'c'::uuid;
           SELECT 'null'::json; COMMIT;`, { c: d.clientId, cost: cost.toFixed(4), e: msg });
        if (!(e instanceof AuthError)) console.error(e);
      }
    }
    return Math.min(due.length, 20);
  }

  /** One digest per person and client: alerts they chose, in areas they can still see, since their last email (7 days at most). */
  async function deliver(): Promise<number> {
    if (!o.mailer.enabled) return 0;
    const due = q<{ membershipId: string; clientId: string; email: string; client: string; agency: string; replyTo: string | null; through: string; alerts: { id: string; kind: string; title: string; good: boolean | null; detail: any; at: string }[] }[]>(`
      SELECT coalesce(json_agg(x), '[]') FROM (
        SELECT p.membership_id AS "membershipId", p.client_id AS "clientId", pe.email, c.name AS client, a.name AS agency, a.email_sender AS "replyTo", max(al.created_at) AS through,
          json_agg(json_build_object('id', al.id, 'kind', al.kind, 'title', al.title, 'good', al.good, 'detail', al.detail, 'at', al.created_at) ORDER BY al.kind, al.created_at) AS alerts
        FROM alert_prefs p JOIN memberships m ON m.id = p.membership_id AND m.active AND (m.client_id IS NULL OR m.client_id = p.client_id)
        JOIN people pe ON pe.id = m.person_id JOIN clients c ON c.id = p.client_id AND c.archived_at IS NULL JOIN agencies a ON a.id = c.agency_id AND a.status = 'active'
        JOIN alerts al ON al.client_id = p.client_id AND al.kind = ANY (p.kinds) AND has_access(m.id, al.area, 'view')
          AND al.created_at > greatest(now() - interval '7 days', p.updated_at - interval '1 day',
                coalesce((SELECT max(e.through) FROM alert_emails e WHERE e.membership_id = p.membership_id AND e.client_id = p.client_id AND e.status = 'sent'), '-infinity'))
        WHERE p.email GROUP BY p.membership_id, p.client_id, pe.email, c.name, a.name, a.email_sender) x;`);
    let sent = 0;
    for (const d of due) {
      const link = `${o.publicUrl.replace(/\/$/, '')}/?client=${d.clientId}&tab=alerts`;
      const groups = KINDS.map(k => [k, d.alerts.filter(a => a.kind === k)] as const).filter(([, l]) => l.length);
      const mark = (g: boolean | null) => g === true ? '▲' : g === false ? '▼' : '•';
      const text = `${d.client}: ${d.alerts.length} alert${d.alerts.length === 1 ? '' : 's'}\n\n` + groups.map(([k, l]) => `${LABEL[k]}\n` + l.map(a => `  ${mark(a.good)} ${a.title}`).join('\n')).join('\n\n') +
        `\n\nOpen in ${d.agency}: ${link}\nChange which alerts you get in the client's Alerts tab.`;
      const html = `<div style="font-family:system-ui,sans-serif;max-width:600px"><h2 style="margin:0 0 8px">${esc(d.client)}</h2><p style="color:#555">${d.alerts.length} alert${d.alerts.length === 1 ? '' : 's'}</p>` +
        groups.map(([k, l]) => `<h3 style="margin:16px 0 4px">${esc(LABEL[k])}</h3><ul style="padding-left:18px">` + l.map(a => `<li style="color:${a.good === true ? '#0a7d32' : a.good === false ? '#b42318' : '#333'}">${esc(a.title)}</li>`).join('') + '</ul>').join('') +
        `<p><a href="${esc(link)}">Open in ${esc(d.agency)}</a></p><p style="color:#888;font-size:12px">Change which alerts you get in the client’s Alerts tab.</p></div>`;
      let status = 'sent', error = '';
      try { await o.mailer.send({ to: d.email, subject: `${d.client}: ${d.alerts.length} new alert${d.alerts.length === 1 ? '' : 's'}`, text, html, fromName: d.agency, replyTo: d.replyTo }); sent++; }
      catch (e) { status = 'failed'; error = String((e as Error).message ?? e).slice(0, 300); }
      q(`INSERT INTO alert_emails (membership_id, client_id, alert_ids, through, status, error) VALUES (:'m'::uuid, :'c'::uuid, :'ids'::uuid[], :'t'::timestamptz, :'s', nullif(:'e', '')); SELECT 'null'::json;`,
        { m: d.membershipId, c: d.clientId, ids: `{${d.alerts.map(a => a.id).join(',')}}`, t: d.through, s: status, e: error });
    }
    return sent;
  }

  async function run() { const links = await watchLinks(); const found = detect(); return { found, links, sent: await deliver() }; }

  function reach(m: Member, clientId: string) {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid));`, { c: clientId })) throw new AuthError(404, 'Not found');
  }
  /** The client's alerts the person can see, and their own choices. */
  function overview(m: Member, clientId: string) {
    reach(m, clientId);
    return as<Record<string, unknown>>(m, `SELECT json_build_object(
      'mail', :'mail'::boolean,
      'kinds', (SELECT coalesce(json_agg(k), '[]') FROM unnest(ARRAY['rank','ai','local','site','links','mention']) k WHERE current_can(CASE WHEN k = 'site' THEN 'site' WHEN k IN ('links', 'mention') THEN 'backlinks' ELSE 'seo' END, 'view')),
      'prefs', (SELECT json_build_object('kinds', kinds, 'email', email) FROM alert_prefs WHERE membership_id = (current_membership()).id AND client_id = :'c'::uuid),
      'alerts', (SELECT coalesce(json_agg(json_build_object('id', id, 'kind', kind, 'title', title, 'good', good, 'detail', detail, 'at', created_at) ORDER BY created_at DESC), '[]')
                 FROM (SELECT * FROM alerts WHERE client_id = :'c'::uuid ORDER BY created_at DESC LIMIT 100) a));`, { c: clientId, mail: String(o.mailer.enabled) });
  }
  function savePrefs(m: Member, clientId: string, kindsIn: unknown[], email: boolean) {
    reach(m, clientId);
    const allowed = new Set(as<string[]>(m, `SELECT coalesce(json_agg(k), '[]') FROM unnest(ARRAY['rank','ai','local','site','links','mention']) k
      WHERE current_can(CASE WHEN k = 'site' THEN 'site' WHEN k IN ('links', 'mention') THEN 'backlinks' ELSE 'seo' END, 'view');`));
    const kinds = [...new Set(kindsIn.map(String))].filter(k => allowed.has(k));
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO alert_prefs (membership_id, client_id, agency_id, kinds, email) SELECT :'m'::uuid, id, agency_id, :'k'::text[], :'e'::boolean FROM clients WHERE id = :'c'::uuid
       ON CONFLICT (membership_id, client_id) DO UPDATE SET kinds = EXCLUDED.kinds, email = EXCLUDED.email, updated_at = now();
       SELECT 'null'::json; COMMIT;`, { actor: m.email, m: m.workspace.membershipId, c: clientId, k: `{${kinds.join(',')}}`, e: String(email) });
    return { kinds, email };
  }

  return { detect, watchLinks, deliver, run, overview, savePrefs };
}
export type Alerts = ReturnType<typeof createAlerts>;
