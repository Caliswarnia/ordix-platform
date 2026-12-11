// Lead ads leads (079): people who fill in a client's Facebook or Instagram lead form are read from each of the
// client's connected Pages (Meta Lead Ads, leads_retrieval) about every 15 minutes and on "Get new leads". New leads
// are emailed (name and form only, never the answers) to the team with Ads edit access for the client. The team
// marks each lead new, contacted, qualified or not a fit, adds a note (each one kept with who and when, 097), downloads them as CSV, or erases one (its
// answers, name, email and phone are cleared; the row stays so it isn't read in again).
//
//   GET  /api/clients/:id/leads              leads (newest 300), counts, Pages read          ads: view
//   POST /api/clients/:id/leads/sync         read new leads now                              ads: edit
//   GET  /api/clients/:id/leads/csv          CSV download (server.ts)                         ads: view
//   POST /api/leads/:id {status?, note?, assignedTo?, followUpOn?}   mark, note, assign a lead ('' unassigns; emails the assignee) or set a follow-up date (YYYY-MM-DD, '' clears; 096)   ads: edit
//   POST /api/clients/:id/leads/bulk {ids, status?, assignedTo?}   the same change on up to 200 leads; one email per assignee   ads: edit
//   POST /api/clients/:id/leads/import {csv, source}   leads from a CSV (up to 2,000 rows; 099); re-importing skips ones already in   ads: edit
//   GET  /api/clients/:id/leads/not-fit      Not a fit leads of the last 90 days by reason and by campaign (102)   ads: view
//   POST /api/leads/:id/merge                     a repeat form into the person's earliest lead, then the repeat is erased  ads: edit
//   POST /api/leads/:id/erase                clear its personal data                         ads: edit
//   GET  /api/clients/:id/lead-reply         the automatic reply (081)                       ads: view
//   POST /api/clients/:id/lead-reply {enabled, replyTo, subject, body, test?}   save it; test emails it to you   ads: edit
//   GET/POST /api/clients/:id/lead-rotation {enabled, members}   new leads assigned in turn to these teammates (092)   ads: view / edit
//   GET  /api/clients/:id/leads/campaigns    cost per lead and per qualified lead, by Meta campaign   ads: view
//   GET/POST /api/clients/:id/lead-web-form {enabled, thanksUrl, newAddress?}   the client's website form address (095)   ads: view / edit
//   POST /lead-form/:token                    a website form submission (public, form-encoded) → a lead
//   GET  /api/clients/:id/leads/team        per assignee, last 30 days: leads, reached, qualified, waiting, median time to contact   ads: view
//   GET  /api/clients/:id/leads/sources     by source, last 90 days: Facebook, Instagram, Website (each utm_source): leads, reached, qualified, won   ads: view
//   GET  /api/clients/:id/leads/timing?tz=   when the last 90 days' leads came in, by weekday and 4-hour block (viewer's zone)   ads: view
//   GET/POST /api/clients/:id/lead-quality {enabled, datasetId}   send lead steps back to Meta (082)               ads: view / edit
//
// Lead quality (082): when on, marking a Meta lead contacted or qualified sends that step to the client's Meta dataset
// (Conversions API for CRM), once per step per lead, with the token of the Meta login connected to the lead's Page.
//
// Automatic reply (081): when on, each new lead with an email address that arrived in the last 2 days gets the
// client's message once, from the client's name with replies to the client's address. {first_name}, {name}, {form}
// and {client} are filled in. Never sent to leads read in from further back (the first check reads 90 days).
import { createHash, randomBytes } from 'node:crypto';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { MetaError, type Meta, type MetaLead } from './meta.ts';
import type { Mailer } from './mail.ts';
import { parseCsv } from './social.ts';

type Member = SignedIn & { workspace: Workspace };
type Nudged = { id: string; name: string; formName: string; at: string; assignedTo?: string | null; followUpOn?: string };
type Fresh = { id: string; name: string; email: string; formName: string; at: string };
interface Reply { enabled: boolean; replyTo: string; subject: string; body: string; client: string; agency: string }
interface Connections { accessToken(connectionId: string): Promise<string>; adsData?(clientId: string): Promise<Record<string, any>> }
const STATUSES = ['new', 'contacted', 'qualified', 'won', 'not_fit'];
const NOT_FIT_REASONS = ['location', 'experience', 'availability', 'pay', 'unreachable', 'duplicate', 'spam', 'other'];
const QUALITY_STEPS = ['contacted', 'qualified', 'won'];   // the steps sent to Meta
/** Won (hired, signed, a customer) counts as qualified, and both count as reached. */
const isQual = (s: string) => s === 'qualified' || s === 'won', isReached = (s: string) => s === 'contacted' || isQual(s);
const FIRST_LOOK_DAYS = 90;   // Meta keeps leads for 90 days
const REPLY_WITHIN_MS = 2 * 86400_000;   // only fresh leads get the automatic reply
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** Name, email and phone from a lead form's answers (Meta's standard field names, then anything that looks like one). */
export function leadContact(answers: { name: string; value: string }[]) {
  const by = (...keys: string[]) => answers.find(a => keys.includes(a.name.toLowerCase()))?.value.trim() ?? '';
  const name = by('full_name', 'name') || [by('first_name'), by('last_name')].filter(Boolean).join(' ');
  const email = by('email', 'work_email') || answers.find(a => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a.value.trim()))?.value.trim() || '';
  const phone = by('phone_number', 'phone', 'work_phone_number');
  return { name: name.slice(0, 300), email: email.slice(0, 300), phone: phone.slice(0, 100) };
}

const CONTACT_FIELDS = new Set(['full_name', 'name', 'first_name', 'last_name', 'email', 'work_email', 'phone_number', 'phone', 'work_phone_number', 'street_address', 'post_code', 'zip_code', 'date_of_birth']);
export interface AnswerRow { value: string; leads: number; qualified: number; notFit: number; qualifiedShare: number }
/** When leads arrive, by weekday (Mon first) and 4-hour block, with qualified counts; "after hours" is weekends and
 *  weekdays before 8:00 or from 18:00. Rows are local times: dow 1-7 (ISO, Monday = 1), hour 0-23. */
export function leadTiming(rows: { dow: number; hour: number; status: string }[]) {
  const cell = () => ({ leads: 0, qualified: 0 });
  const grid = Array.from({ length: 7 }, () => Array.from({ length: 6 }, cell)), days = Array.from({ length: 7 }, cell);
  let after = 0, qualified = 0;
  for (const r of rows) {
    if (!(r.dow >= 1 && r.dow <= 7 && r.hour >= 0 && r.hour <= 23)) continue;
    const q = isQual(r.status) ? 1 : 0, g = grid[r.dow - 1][Math.floor(r.hour / 4)], d = days[r.dow - 1];
    g.leads++; g.qualified += q; d.leads++; d.qualified += q; qualified += q;
    if (r.dow >= 6 || r.hour < 8 || r.hour >= 18) after++;
  }
  const total = days.reduce((n, d) => n + d.leads, 0);
  let busiest: { day: number; block: number; leads: number } | null = null;
  grid.forEach((row, d) => row.forEach((c, b) => { if (c.leads && (!busiest || c.leads > busiest.leads)) busiest = { day: d, block: b, leads: c.leads }; }));
  return { total, qualified, afterHours: total ? Math.round(after / total * 100) : 0, grid, days, busiest };
}

/** Multiple-choice style answers per form question: how many leads gave each answer and how many of them were qualified.
 *  Contact fields are left out, and so are questions with free text (more than 8 different answers) or under 3 answers. */
export function answerSummary(leads: { form: string; status: string; answers: { name: string; value: string }[] }[]) {
  const forms = new Map<string, Map<string, Map<string, AnswerRow>>>();
  for (const l of leads) {
    const qs = forms.get(l.form) ?? new Map(); forms.set(l.form, qs);
    for (const a of l.answers ?? []) {
      const key = String(a.name ?? '').trim(), v = String(a.value ?? '').trim().replace(/\s+/g, ' ');
      if (!key || !v || CONTACT_FIELDS.has(key.toLowerCase())) continue;
      const vals = qs.get(key) ?? new Map(); qs.set(key, vals);
      const r = vals.get(v.toLowerCase()) ?? { value: v.slice(0, 120), leads: 0, qualified: 0, notFit: 0, qualifiedShare: 0 }; vals.set(v.toLowerCase(), r);
      r.leads++; if (isQual(l.status)) r.qualified++; if (l.status === 'not_fit') r.notFit++;
    }
  }
  const label = (k: string) => { const t = k.replace(/[_?]+/g, ' ').replace(/\s+/g, ' ').trim(); return (t.charAt(0).toUpperCase() + t.slice(1)) + (k.includes('?') ? '?' : ''); };
  const out: { form: string; question: string; answers: AnswerRow[] }[] = [];
  for (const [form, qs] of forms) for (const [q, vals] of qs) {
    const rows = [...vals.values()], total = rows.reduce((n, r) => n + r.leads, 0);
    if (rows.length > 8 || total < 3) continue;
    for (const r of rows) r.qualifiedShare = Math.round(r.qualified / r.leads * 100);
    out.push({ form, question: label(q), answers: rows.sort((x, y) => y.leads - x.leads) });
  }
  return out;
}

/** Leads per ad (the creative people answered), with how many were reached, qualified or not a fit. Empty when the
 *  leads came from fewer than two ads, since there is nothing to compare. */
export function adQuality(leads: { campaign: string; ad: string; status: string }[]) {
  const by = new Map<string, { ad: string; campaign: string; leads: number; reached: number; qualified: number; notFit: number; qualifiedShare: number }>();
  for (const l of leads) {
    const ad = (l.ad || '').trim(); if (!ad) continue;
    const k = `${l.campaign}\u0000${ad}`;
    const r = by.get(k) ?? { ad, campaign: l.campaign || '', leads: 0, reached: 0, qualified: 0, notFit: 0, qualifiedShare: 0 }; by.set(k, r);
    r.leads++;
    if (isReached(l.status)) r.reached++;
    if (isQual(l.status)) r.qualified++;
    if (l.status === 'not_fit') r.notFit++;
  }
  const rows = [...by.values()];
  if (rows.length < 2) return [];
  for (const r of rows) r.qualifiedShare = Math.round(r.qualified / r.leads * 100);
  return rows.sort((a, b) => b.leads - a.leads || b.qualified - a.qualified).slice(0, 20);
}

/** Spend per week from Meta (weekEnding = last day) beside the leads tracked here that week, with cost per lead and per
 *  qualified lead. Weeks are Meta's 7-day blocks; the latest 8 are kept, oldest first. */
export function weeklyCost(weeks: { weekEnding: string; spend: number }[], leads: { day: string; status: string }[]) {
  return weeks.slice(-8).map(w => {
    const end = w.weekEnding, start = new Date(Date.parse(end) - 6 * 86400_000).toISOString().slice(0, 10);
    const inWeek = leads.filter(l => l.day >= start && l.day <= end);
    const n = inWeek.length, qualified = inWeek.filter(l => isQual(l.status)).length;
    const round = (x: number) => Math.round(x * 100) / 100;
    const won = inWeek.filter(l => l.status === 'won').length;
    return { weekStart: start, weekEnding: end, spend: w.spend, leads: n, qualified, won, costPerLead: n ? round(w.spend / n) : null, costPerQualified: qualified ? round(w.spend / qualified) : null, costPerWin: won ? round(w.spend / won) : null };
  });
}

export interface CampaignRow { campaign: string; spend: number | null; metaLeads: number | null; leads: number; reached: number; qualified: number; won: number; notFit: number;
  costPerLead: number | null; costPerQualified: number | null; costPerWin: number | null; qualifiedShare: number | null }
/** Meta's spend per campaign (last 28 days) joined by campaign name with the leads tracked here over the same days.
 *  "reached" counts leads marked contacted or qualified. Campaigns without spend data still list their leads. */
export function campaignQuality(campaigns: { name: string; spend: number; leads?: number }[], leads: { campaign: string; status: string }[]): CampaignRow[] {
  const by = new Map<string, CampaignRow>();
  const row = (name: string) => { let r = by.get(name); if (!r) by.set(name, r = { campaign: name, spend: null, metaLeads: null, leads: 0, reached: 0, qualified: 0, won: 0, notFit: 0, costPerWin: null, costPerLead: null, costPerQualified: null, qualifiedShare: null }); return r; };
  for (const c of campaigns) { const r = row(c.name); r.spend = (r.spend ?? 0) + Number(c.spend || 0); r.metaLeads = (r.metaLeads ?? 0) + Number(c.leads || 0); }
  for (const l of leads) {
    const r = row(l.campaign || '(no campaign)'); r.leads++;
    if (l.status === 'won') r.won++;
    if (isReached(l.status)) r.reached++;
    if (isQual(l.status)) r.qualified++;
    if (l.status === 'not_fit') r.notFit++;
  }
  const round = (x: number) => Math.round(x * 100) / 100;
  for (const r of by.values()) {
    if (r.spend != null && r.leads) r.costPerLead = round(r.spend / r.leads);
    if (r.spend != null && r.qualified) r.costPerQualified = round(r.spend / r.qualified);
    if (r.spend != null && r.won) r.costPerWin = round(r.spend / r.won);
    if (r.leads) r.qualifiedShare = Math.round((r.qualified / r.leads) * 100);
  }
  return [...by.values()].filter(r => r.leads || (r.spend ?? 0) > 0).sort((a, b) => (b.spend ?? -1) - (a.spend ?? -1) || b.leads - a.leads);
}

/** One CSV cell: quoted, and a leading = + - @ made harmless for spreadsheets (plain numbers like +1 214 555 0101 kept). */
const cell = (v: unknown) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?[0-9][0-9 ().-]*$/.test(s)) s = `'${s}`; return `"${s.replace(/"/g, '""')}"`; };

export function createLeads(o: { db: DbConfig; connections: Connections; meta: Meta; mailer?: Mailer; publicUrl: string; brand?: string; now?: () => Date }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const now = o.now ?? (() => new Date());

  function may(m: Member, clientId: string, level: 'view' | 'edit') {
    const ok = as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('ads', :'l'));`, { c: clientId, l: level });
    if (!ok) throw new AuthError(403, level === 'view' ? 'Your role doesn’t include ads for this client' : 'Your role can’t change this client’s leads');
  }

  /** Active teammates with Ads edit for the client: who leads can be assigned to. */
  function adsTeam(clientId: string) {
    return q<{ email: string; name: string }[]>(`SELECT coalesce(json_agg(x ORDER BY x.name), '[]') FROM (SELECT DISTINCT lower(pe.email) AS email, pe.full_name AS name
      FROM clients c JOIN memberships m ON m.agency_id = c.agency_id AND m.active AND (m.client_id IS NULL OR m.client_id = c.id) JOIN people pe ON pe.id = m.person_id
      WHERE c.id = :'c'::uuid AND has_access(m.id, 'ads', 'edit')) x;`, { c: clientId });
  }

  function list(m: Member, clientId: string) {
    may(m, clientId, 'view');
    const d = as<{ leads: unknown[]; counts: Record<string, number>; pages: unknown[]; edit: boolean }>(m, `SELECT json_build_object(
      'leads', (SELECT coalesce(json_agg(json_build_object('id', id, 'name', name, 'email', email, 'phone', phone, 'answers', answers, 'formName', form_name,
          'campaign', campaign, 'ad', ad, 'platform', platform, 'submittedAt', submitted_at, 'status', status, 'notFitReason', not_fit_reason, 'note', note, 'updatedBy', updated_by, 'updatedAt', updated_at,
          'erased', erased_at IS NOT NULL, 'repliedAt', replied_at, 'replyError', reply_error, 'qualitySent', quality_sent, 'qualityError', quality_error, 'contactedAt', contacted_at, 'assignedTo', assigned_to, 'source', source, 'followUpOn', follow_up_on,
          'notes', (SELECT coalesce(json_agg(json_build_object('body', n.body, 'by', n.written_by, 'at', n.written_at) ORDER BY n.written_at DESC), '[]') FROM (SELECT * FROM ad_lead_notes n WHERE n.lead_id = l.id ORDER BY n.written_at DESC LIMIT 10) n),
          'duplicateOf', CASE WHEN erased_at IS NULL THEN (SELECT json_build_object('id', e.id, 'name', e.name, 'submittedAt', e.submitted_at) FROM ad_leads e
            WHERE e.client_id = l.client_id AND e.erased_at IS NULL AND (e.submitted_at, e.id) < (l.submitted_at, l.id)
              AND ((l.email <> '' AND lower(trim(e.email)) = lower(trim(l.email)))
                OR (length(regexp_replace(l.phone, '[^0-9]', '', 'g')) >= 7 AND right(regexp_replace(e.phone, '[^0-9]', '', 'g'), 10) = right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10)))
            ORDER BY e.submitted_at, e.id LIMIT 1) END) ORDER BY submitted_at DESC), '[]') FROM (SELECT * FROM ad_leads WHERE client_id = :'c'::uuid ORDER BY submitted_at DESC LIMIT 300) l),
      'counts', (SELECT coalesce(json_object_agg(status, n), '{}') FROM (SELECT status, count(*) AS n FROM ad_leads WHERE client_id = :'c'::uuid AND erased_at IS NULL GROUP BY status) x),
      'speed', (SELECT json_build_object('medianMinutes', round(extract(epoch FROM percentile_cont(0.5) WITHIN GROUP (ORDER BY contacted_at - submitted_at)) / 60),
          'reached', count(*) FILTER (WHERE contacted_at IS NOT NULL),
          'waiting', (SELECT count(*) FROM ad_leads w WHERE w.client_id = :'c'::uuid AND w.status = 'new' AND w.erased_at IS NULL AND w.submitted_at < now() - interval '1 day' AND w.submitted_at > now() - interval '30 days'))
        FROM ad_leads WHERE client_id = :'c'::uuid AND contacted_at IS NOT NULL AND submitted_at > now() - interval '30 days'),
      'pages', (SELECT coalesce(json_agg(json_build_object('pageId', p.external_id, 'label', p.label, 'checkedAt', s.checked_at, 'forms', s.forms, 'error', s.error) ORDER BY p.label), '[]')
        FROM (SELECT DISTINCT ON (pr.external_id) pr.external_id, pr.label FROM connection_properties pr JOIN connections c ON c.id = pr.connection_id
              WHERE pr.client_id = :'c'::uuid AND pr.kind = 'meta_page' AND c.status = 'connected') p
        LEFT JOIN ad_lead_syncs s ON s.client_id = :'c'::uuid AND s.page_id = p.external_id),
      'edit', current_can('ads', 'edit'));`, { c: clientId });
    return { ...d, me: m.email.toLowerCase(), team: d.edit ? adsTeam(clientId) : [] };
  }

  /** Reads new leads from each of the client's connected Pages. Returns the new leads. */
  async function syncClient(clientId: string): Promise<Fresh[]> {
    const pages = q<{ pageId: string; conn: string; since: string | null }[]>(`SELECT coalesce(json_agg(json_build_object('pageId', p.external_id, 'conn', p.conn, 'since', s.since)), '[]')
      FROM (SELECT DISTINCT ON (pr.external_id) pr.external_id, c.id AS conn FROM connection_properties pr JOIN connections c ON c.id = pr.connection_id
            WHERE pr.client_id = :'c'::uuid AND pr.kind = 'meta_page' AND c.status = 'connected' ORDER BY pr.external_id, c.connected_at DESC) p
      LEFT JOIN ad_lead_syncs s ON s.client_id = :'c'::uuid AND s.page_id = p.external_id;`, { c: clientId });
    const fresh: Fresh[] = [];
    for (const p of pages) {
      let forms = 0, error = '', newest = p.since;
      try {
        const since = p.since ? new Date(new Date(p.since).getTime() - 60_000) : new Date(now().getTime() - FIRST_LOOK_DAYS * 86400_000);
        const r = await o.meta.leads(await o.connections.accessToken(p.conn), p.pageId, since);
        forms = r.forms;
        const rows = r.leads.map((l: MetaLead) => ({ ...l, ...leadContact(l.answers), answers: l.answers.slice(0, 50).map(a => ({ name: a.name.slice(0, 200), value: a.value.slice(0, 2000) })) }));
        for (const l of rows) if (!Number.isNaN(Date.parse(l.at)) && (!newest || Date.parse(l.at) > Date.parse(newest))) newest = new Date(l.at).toISOString();
        if (rows.length) fresh.push(...q<Fresh[]>(`WITH ins AS (
            INSERT INTO ad_leads (agency_id, client_id, source, ext_id, page_id, form_id, form_name, campaign, ad, platform, name, email, phone, answers, submitted_at)
            SELECT c.agency_id, c.id, 'meta', left(l.id, 100), :'pg', left(l."formId", 100), left(l."formName", 300), left(l.campaign, 300), left(l.ad, 300), left(l.platform, 20),
              l.name, l.email, l.phone, l.answers, l.at
            FROM clients c, jsonb_to_recordset(:'rows'::jsonb) AS l(id text, "formId" text, "formName" text, campaign text, ad text, platform text, name text, email text, phone text, answers jsonb, at timestamptz)
            WHERE c.id = :'c'::uuid
            ON CONFLICT (source, ext_id) DO NOTHING RETURNING id, name, email, form_name, submitted_at)
          SELECT coalesce(json_agg(json_build_object('id', id, 'name', name, 'email', email, 'formName', form_name, 'at', submitted_at)), '[]') FROM ins;`, { c: clientId, pg: p.pageId, rows: JSON.stringify(rows) }));
      } catch (e) {
        error = e instanceof MetaError ? (e.status === 403 ? 'Meta didn’t allow reading leads. Reconnect Meta with a Page admin and allow lead access.' : e.message)
          : e instanceof AuthError ? e.message : 'Couldn’t read leads';
        if (!(e instanceof MetaError || e instanceof AuthError)) console.error('leads', (e as Error).message);
      }
      q(`INSERT INTO ad_lead_syncs (client_id, page_id, agency_id, checked_at, since, forms, error) SELECT id, :'pg', agency_id, now(), nullif(:'s', '')::timestamptz, :'f'::int, nullif(:'e', '')
           FROM clients WHERE id = :'c'::uuid
         ON CONFLICT (client_id, page_id) DO UPDATE SET checked_at = now(), since = coalesce(EXCLUDED.since, ad_lead_syncs.since), forms = EXCLUDED.forms, error = EXCLUDED.error;
         SELECT 'null'::json;`, { c: clientId, pg: p.pageId, s: newest ?? '', f: String(forms), e: error.slice(0, 300) });
    }
    if (fresh.length) await rotate(clientId, fresh).catch(e => console.error('lead rotation', (e as Error).message));
    if (fresh.length) await tell(clientId, fresh).catch(e => console.error('lead email', (e as Error).message));
    if (fresh.length) await autoReply(clientId, fresh).catch(e => console.error('lead reply', (e as Error).message));
    return fresh;
  }

  async function sync(m: Member, clientId: string) {
    may(m, clientId, 'edit');
    const fresh = await syncClient(clientId);
    return { added: fresh.length, ...list(m, clientId) };
  }

  /** Every 15 minutes: clients with a connected Meta Page, read when not read for about 15 minutes. */
  async function tick(): Promise<number> {
    const due = q<string[]>(`SELECT coalesce(json_agg(DISTINCT pr.client_id), '[]') FROM connection_properties pr JOIN connections c ON c.id = pr.connection_id
      JOIN clients cl ON cl.id = pr.client_id
      WHERE pr.kind = 'meta_page' AND c.status = 'connected' AND cl.archived_at IS NULL AND agency_may_act(cl.agency_id)
        AND NOT EXISTS (SELECT 1 FROM ad_lead_syncs s WHERE s.client_id = pr.client_id AND s.page_id = pr.external_id AND s.checked_at > now() - interval '14 minutes');`);
    let n = 0;
    for (const c of due.slice(0, 200)) n += (await syncClient(c)).length;
    await nudge().catch(e => console.error('lead reminders', (e as Error).message));
    return n;
  }

  /** Once a day from 14:00 UTC: emails the team with Ads edit access the client's leads still new after a day (last 30 days)
   *  and follow-ups due today or overdue (up to 60 days; not won or ruled out). The day is claimed before sending, so
   *  two servers never both send. Returns the number of clients reminded. */
  async function nudge(): Promise<number> {
    if (!o.mailer?.enabled || now().getUTCHours() < 14) return 0;
    const waitingSql = `l.client_id = cl.id AND l.status = 'new' AND l.erased_at IS NULL AND l.submitted_at < :'t'::timestamptz - interval '1 day' AND l.submitted_at > :'t'::timestamptz - interval '30 days'`;
    const followSql = `l.client_id = cl.id AND l.status NOT IN ('won', 'not_fit') AND l.erased_at IS NULL AND l.follow_up_on <= (:'t'::timestamptz AT TIME ZONE 'UTC')::date
      AND l.follow_up_on > (:'t'::timestamptz AT TIME ZONE 'UTC')::date - 60`;
    const due = q<{ client: string; leads: Nudged[] | null; follow: Nudged[] | null }[]>(`SELECT coalesce(json_agg(json_build_object('client', cl.id,
        'leads', (SELECT json_agg(json_build_object('id', l.id, 'name', l.name, 'formName', l.form_name, 'at', l.submitted_at, 'assignedTo', l.assigned_to) ORDER BY l.submitted_at) FROM ad_leads l WHERE ${waitingSql}),
        'follow', (SELECT json_agg(json_build_object('id', l.id, 'name', l.name, 'formName', l.form_name, 'at', l.submitted_at, 'assignedTo', l.assigned_to, 'followUpOn', l.follow_up_on) ORDER BY l.follow_up_on, l.submitted_at) FROM ad_leads l WHERE ${followSql}))), '[]')
      FROM clients cl WHERE cl.archived_at IS NULL AND agency_may_act(cl.agency_id)
        AND (EXISTS (SELECT 1 FROM ad_leads l WHERE ${waitingSql}) OR EXISTS (SELECT 1 FROM ad_leads l WHERE ${followSql}))
        AND NOT EXISTS (SELECT 1 FROM ad_lead_nudges x WHERE x.client_id = cl.id AND x.sent_on >= (:'t'::timestamptz AT TIME ZONE 'UTC')::date);`, { t: now().toISOString() });
    let n = 0;
    for (const d of due.slice(0, 200)) {
      const claimed = q<boolean>(`WITH c AS (INSERT INTO ad_lead_nudges (client_id, agency_id, sent_on, leads) SELECT id, agency_id, (:'t'::timestamptz AT TIME ZONE 'UTC')::date, :'n'::int FROM clients WHERE id = :'c'::uuid
          ON CONFLICT (client_id) DO UPDATE SET sent_on = EXCLUDED.sent_on, leads = EXCLUDED.leads WHERE ad_lead_nudges.sent_on < EXCLUDED.sent_on RETURNING 1)
        SELECT to_json(EXISTS (SELECT 1 FROM c));`, { c: d.client, n: String((d.leads ?? []).length + (d.follow ?? []).length), t: now().toISOString() });
      if (!claimed) continue;
      await remind(d.client, d.leads ?? [], d.follow ?? []); n++;
    }
    return n;
  }
  /** Each teammate is reminded of the waiting leads assigned to them plus the unassigned ones (or ones whose assignee
   *  can no longer work them); nobody gets an email with nothing in it. */
  async function remind(clientId: string, all: Nudged[], follow: Nudged[] = []) {
    const d = q<{ to: string[]; client: string; agency: string } | null>(`SELECT json_build_object('client', c.name, 'agency', a.name,
        'to', (SELECT coalesce(json_agg(DISTINCT pe.email), '[]') FROM memberships m JOIN people pe ON pe.id = m.person_id
               WHERE m.agency_id = c.agency_id AND m.active AND (m.client_id IS NULL OR m.client_id = c.id) AND has_access(m.id, 'ads', 'edit')))
      FROM clients c JOIN agencies a ON a.id = c.agency_id WHERE c.id = :'c'::uuid;`, { c: clientId });
    if (!d?.to.length) return;
    const days = (at: string) => Math.floor((now().getTime() - Date.parse(at)) / 86400_000);
    const line = (l: { name: string; formName: string; at: string }) => `${l.name || 'No name given'}${l.formName ? ` (${l.formName})` : ''}, waiting ${days(l.at)} day${days(l.at) === 1 ? '' : 's'}`;
    const link = `${base()}/?client=${clientId}&tab=media`;
    const team = new Set(d.to.map(e => e.toLowerCase()));
    const mine = (to: string) => (l: Nudged) => !l.assignedTo || !team.has(l.assignedTo) || l.assignedTo === to.toLowerCase();
    const dueLine = (l: Nudged) => `${l.name || 'No name given'}${l.formName ? ` (${l.formName})` : ''}, follow up ${l.followUpOn! < now().toISOString().slice(0, 10) ? `was due ${new Date(l.followUpOn + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}` : 'today'}`;
    for (const to of d.to) {
      const waiting = all.filter(mine(to)), fu = follow.filter(mine(to)).filter(l => !waiting.some(w => w.id === l.id));
      if (!waiting.length && !fu.length) continue;
      const subject = `${d.client}: ${[waiting.length ? `${waiting.length === 1 ? '1 lead' : `${waiting.length} leads`} still waiting for a reply` : '',
        fu.length ? `${fu.length === 1 ? '1 follow-up' : `${fu.length} follow-ups`} due` : ''].filter(Boolean).join(', ')}`;
      const more = waiting.length > 20 ? `\nand ${waiting.length - 20} more` : '', fuMore = fu.length > 20 ? `\nand ${fu.length - 20} more` : '';
      const items = waiting.slice(0, 20).map(l => ({ text: line(l), url: linkFor(l.id, clientId, to) }));
      const fuItems = fu.slice(0, 20).map(l => ({ text: dueLine(l), url: linkFor(l.id, clientId, to) }));
      const text = [waiting.length ? `These leads from ${d.client}'s lead forms are still marked New after a day:\n\n${items.map(x => `${x.text}\n  Update: ${x.url}`).join('\n')}${more}` : '',
        fu.length ? `Follow-ups due:\n\n${fuItems.map(x => `${x.text}\n  Update: ${x.url}`).join('\n')}${fuMore}` : ''].filter(Boolean).join('\n\n') +
        (waiting.length ? `\n\nLeads reached within a day are far more likely to turn into hires. Mark each one Contacted once you reach them: ${link}` : `\n\nChange or clear the follow-up date on the lead once it's done: ${link}`);
      const html = `<div style="font-family:system-ui,sans-serif;max-width:600px"><h2 style="margin:0 0 8px">${esc(subject)}</h2>` +
        (waiting.length ? `<p>Still marked New after a day:</p><ul>${items.map(x => `<li>${esc(x.text)} · <a href="${esc(x.url)}">Mark contacted</a></li>`).join('')}</ul>` + (more ? `<p>${esc(more.trim())}</p>` : '') : '') +
        (fu.length ? `<p>Follow-ups due:</p><ul>${fuItems.map(x => `<li>${esc(x.text)} · <a href="${esc(x.url)}">Update</a></li>`).join('')}</ul>` + (fuMore ? `<p>${esc(fuMore.trim())}</p>` : '') : '') +
        `<p>Each link works for 7 days, only for you.</p><p><a href="${esc(link)}">See all leads</a></p></div>`;
      await o.mailer!.send({ to, subject, text, html, fromName: d.agency }).catch(e => console.error('lead reminder email', (e as Error).message));
    }
  }

  const base = () => o.publicUrl.replace(/\/$/, '');
  const sha = (t: string) => createHash('sha256').update(t).digest('hex');
  /** A one-tap update link for one lead, made for one recipient (only its hash is stored). */
  function linkFor(leadId: string, clientId: string, to: string) {
    const token = randomBytes(32).toString('base64url');
    q(`INSERT INTO ad_lead_links (token_sha256, lead_id, agency_id, client_id, sent_to) SELECT :'h', :'l'::uuid, agency_id, id, :'to' FROM clients WHERE id = :'c'::uuid; SELECT 'null'::json;`,
      { h: sha(token), l: leadId, c: clientId, to });
    return `${base()}/lead-link/${token}`;
  }
  /** The lead behind a link, if the link still works and its recipient still has Ads edit access to the client. */
  function fromLink(token: string) {
    const bad = (m: string) => new AuthError(404, m);
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw bad('This link doesn’t work.');
    const d = q<Record<string, any> | null>(`SELECT json_build_object('lead', l.id, 'client', c.name, 'agency', a.name, 'to', k.sent_to, 'expired', k.expires_at < now(),
        'allowed', EXISTS (SELECT 1 FROM memberships m JOIN people pe ON pe.id = m.person_id WHERE m.agency_id = c.agency_id AND m.active AND lower(pe.email) = lower(k.sent_to)
                           AND (m.client_id IS NULL OR m.client_id = c.id) AND has_access(m.id, 'ads', 'edit')) AND agency_may_act(c.agency_id),
        'erased', l.erased_at IS NOT NULL, 'name', l.name, 'email', l.email, 'phone', l.phone, 'form', l.form_name, 'status', l.status, 'at', l.submitted_at, 'clientId', c.id)
      FROM ad_lead_links k JOIN ad_leads l ON l.id = k.lead_id JOIN clients c ON c.id = k.client_id JOIN agencies a ON a.id = c.agency_id WHERE k.token_sha256 = :'h';`, { h: sha(token) });
    if (!d) throw bad('This link doesn’t work.');
    if (d.expired) throw new AuthError(410, 'This link has expired. Open the leads in the app instead.');
    if (!d.allowed) throw new AuthError(403, 'This link no longer works for you.');
    if (d.erased) throw new AuthError(409, 'This lead was erased.');
    return d;
  }
  const PAGE_STATUS: Record<string, string> = { new: 'New', contacted: 'Contacted', qualified: 'Qualified', won: 'Won', not_fit: 'Not a fit' };
  function linkHtml(title: string, body: string, agency: string) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title><link rel="stylesheet" href="/lead-link.css"></head><body><main>${body}<p class="foot">Sent by ${esc(agency)}</p></main></body></html>`;
  }
  // ---- Website lead forms (095) ----
  const webHits = new Map<string, number[]>();
  /** The client's website form settings; the address and an example form are built in the app. */
  function getWebForm(m: Member, clientId: string) {
    may(m, clientId, 'view');
    const f = as<{ token: string; enabled: boolean; thanksUrl: string; updatedBy: string; updatedAt: string } | null>(m, `SELECT json_build_object('token', token, 'enabled', enabled,
      'thanksUrl', thanks_url, 'updatedBy', updated_by, 'updatedAt', updated_at) FROM ad_lead_web_forms WHERE client_id = :'c'::uuid;`, { c: clientId });
    const n30 = as<number>(m, `SELECT to_json(count(*)) FROM ad_leads WHERE client_id = :'c'::uuid AND source = 'web' AND submitted_at > now() - interval '30 days';`, { c: clientId });
    return { form: f ? { ...f, url: `${base()}/lead-form/${f.token}` } : null, leads30: n30, edit: as<boolean>(m, `SELECT to_json(current_can('ads', 'edit'));`) };
  }
  /** Turns the form on or off, sets the page people go to afterwards, or makes a new address (the old one stops). */
  function saveWebForm(m: Member, clientId: string, b: Record<string, unknown>) {
    may(m, clientId, 'edit');
    const thanks = String(b.thanksUrl ?? '').trim();
    if (thanks && !/^https:\/\/\S{3,500}$/.test(thanks)) throw new AuthError(400, 'The thank-you page must be an https:// address');
    const fresh = randomBytes(32).toString('base64url');
    q(`BEGIN; SELECT set_config('app.actor', :'by', true) \\g /dev/null
      INSERT INTO ad_lead_web_forms (client_id, agency_id, token, enabled, thanks_url, updated_by) SELECT id, agency_id, :'t', :'on'::boolean, :'u', :'by' FROM clients WHERE id = :'c'::uuid
      ON CONFLICT (client_id) DO UPDATE SET enabled = EXCLUDED.enabled, thanks_url = EXCLUDED.thanks_url, updated_by = EXCLUDED.updated_by, updated_at = now(),
        token = CASE WHEN :'nt'::boolean THEN EXCLUDED.token ELSE ad_lead_web_forms.token END;
      SELECT 'null'::json; COMMIT;`, { by: m.email, c: clientId, t: fresh, on: String(b.enabled !== false), u: thanks, nt: String(b.newAddress === true) });
    return getWebForm(m, clientId);
  }
  /** A submission from a website form. Fields named name / first_name + last_name, email, phone fill the contact; the
   *  rest (up to 30) are kept as answers; utm_campaign and utm_content become the campaign and ad. A filled "website"
   *  field (hidden from people) marks a bot and is quietly dropped. At most 20 a minute per address and visitor. */
  async function receiveWeb(token: string, fields: URLSearchParams, ip: string): Promise<{ status: number; html?: string; redirect?: string }> {
    const page = (status: number, title: string, body: string, agency = '') => ({ status, html: linkHtml(title, body, agency) });
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return page(404, 'Form', '<h1>This form isn’t available</h1>');
    const f = q<{ clientId: string; enabled: boolean; thanks: string; client: string; agency: string } | null>(`SELECT json_build_object('clientId', f.client_id, 'enabled', f.enabled AND c.archived_at IS NULL AND agency_may_act(c.agency_id),
        'thanks', f.thanks_url, 'client', c.name, 'agency', a.name) FROM ad_lead_web_forms f JOIN clients c ON c.id = f.client_id JOIN agencies a ON a.id = c.agency_id WHERE f.token = :'t';`, { t: token });
    if (!f?.enabled) return page(404, 'Form', '<h1>This form isn’t available</h1>');
    const done = () => f.thanks ? { status: 303, redirect: f.thanks } : page(200, f.client, `<h1>Thank you</h1><p>${esc(f.client)} got your details and will be in touch.</p>`, f.agency);
    if ((fields.get('website') ?? '').trim()) return done();
    const key = `${token}|${ip}`, t = now().getTime(), hits = (webHits.get(key) ?? []).filter(x => t - x < 60_000);
    if (hits.length >= 20) return page(429, 'Form', '<h1>Too many tries</h1><p>Wait a minute and send it again.</p>', f.agency);
    hits.push(t); webHits.set(key, hits); if (webHits.size > 5000) webHits.clear();
    const skip = new Set(['website', 'form', 'utm_campaign', 'utm_content', 'utm_source', 'utm_medium', 'utm_term']);
    const answers: { name: string; value: string }[] = [];
    for (const [k, v] of fields) { const name = k.trim().slice(0, 200), value = v.trim().slice(0, 2000); if (name && value && !skip.has(name.toLowerCase()) && answers.length < 30) answers.push({ name: name.toLowerCase().replace(/\s+/g, '_'), value }); }
    const c = leadContact(answers);
    if (!c.name && !c.email && !c.phone) return page(400, 'Form', '<h1>Almost there</h1><p>Add your name and an email or phone number, then send it again.</p>', f.agency);
    const g = (k: string) => (fields.get(k) ?? '').trim().slice(0, 300);
    const fresh = q<Fresh[]>(`WITH ins AS (INSERT INTO ad_leads (agency_id, client_id, source, ext_id, form_name, campaign, ad, platform, name, email, phone, answers, submitted_at)
        SELECT agency_id, id, 'web', :'x', :'fn', :'ca', :'ad', left(:'pl', 20), :'n', :'e', :'p', :'a'::jsonb, now() FROM clients WHERE id = :'c'::uuid
        RETURNING id, name, email, form_name, submitted_at)
      SELECT coalesce(json_agg(json_build_object('id', id, 'name', name, 'email', email, 'formName', form_name, 'at', submitted_at)), '[]') FROM ins;`,
      { x: `web-${randomBytes(12).toString('hex')}`, fn: g('form') || 'Website form', ca: g('utm_campaign'), ad: g('utm_content'), pl: g('utm_source'),
        n: c.name, e: c.email, p: c.phone, a: JSON.stringify(answers), c: f.clientId });
    await rotate(f.clientId, fresh).catch(e => console.error('lead rotation', (e as Error).message));
    await tell(f.clientId, fresh).catch(e => console.error('lead email', (e as Error).message));
    await autoReply(f.clientId, fresh).catch(e => console.error('lead reply', (e as Error).message));
    return done();
  }

  /** The page behind a link (GET), or after a change (POST {status}). Errors become a short page too. */
  async function linkPage(token: string, status?: string): Promise<{ status: number; html: string }> {
    let d: Record<string, any>;
    try { d = fromLink(token); } catch (e) {
      if (!(e instanceof AuthError)) throw e;
      return { status: e.status, html: linkHtml('Link', `<h1>Lead link</h1><p>${esc(e.message)}</p>`, '') };
    }
    let done = '';
    if (status !== undefined) {
      if (!['contacted', 'qualified', 'won', 'not_fit'].includes(status)) return { status: 400, html: linkHtml('Lead', '<p>Choose contacted, qualified, won or not a fit.</p>', d.agency) };
      q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
        UPDATE ad_leads SET status = :'s', updated_by = :'actor', updated_at = now() WHERE id = :'l'::uuid AND erased_at IS NULL;
        UPDATE ad_lead_links SET used_at = now() WHERE token_sha256 = :'h'; COMMIT;`, { actor: `${d.to} (email link)`, s: status, l: d.lead, h: sha(token) });
      if (QUALITY_STEPS.includes(status)) await sendQuality(d.clientId, d.lead, status).catch(e => console.error('lead quality', (e as Error).message));
      d.status = status; done = `<p class="ok">Marked ${esc(PAGE_STATUS[status])}.</p>`;
    }
    const btn = (s: string) => `<button name="status" value="${s}"${d.status === s ? ' class="on"' : ''}>${esc(PAGE_STATUS[s])}</button>`;
    return { status: 200, html: linkHtml(`${d.name || 'Lead'} · ${d.client}`, `<p class="muted">${esc(d.client)} · ${esc(d.form)}</p><h1>${esc(d.name || 'No name given')}</h1>` +
      (d.phone ? `<p><a class="big" href="tel:${esc(d.phone)}">${esc(d.phone)}</a></p>` : '') + (d.email ? `<p><a href="mailto:${esc(d.email)}">${esc(d.email)}</a></p>` : '') +
      `<p class="muted">Came in ${esc(new Date(d.at).toUTCString().slice(0, 22))} UTC · now ${esc(PAGE_STATUS[d.status] ?? d.status)}</p>${done}` +
      `<form method="post">${btn('contacted')}${btn('qualified')}${btn('won')}${btn('not_fit')}</form>`, d.agency) };
  }

  /** Emails the team with Ads edit access for the client about new leads (names and forms only). */
  async function tell(clientId: string, fresh: { id: string; name: string; formName: string }[]) {
    if (!o.mailer?.enabled) return;
    const d = q<{ to: string[]; client: string; agency: string } | null>(`SELECT json_build_object('client', c.name, 'agency', a.name,
        'to', (SELECT coalesce(json_agg(DISTINCT pe.email), '[]') FROM memberships m JOIN people pe ON pe.id = m.person_id
               WHERE m.agency_id = c.agency_id AND m.active AND (m.client_id IS NULL OR m.client_id = c.id) AND has_access(m.id, 'ads', 'edit')))
      FROM clients c JOIN agencies a ON a.id = c.agency_id WHERE c.id = :'c'::uuid;`, { c: clientId });
    if (!d?.to.length) return;
    const subject = `${d.client}: ${fresh.length === 1 ? '1 new lead' : `${fresh.length} new leads`}`;
    const link = `${base()}/?client=${clientId}&tab=media`;
    const more = fresh.length > 20 ? `\nand ${fresh.length - 20} more` : '';
    for (const to of d.to) {
      const items = fresh.slice(0, 20).map(l => ({ text: `${l.name || 'No name given'}${l.formName ? ` (${l.formName})` : ''}`, url: linkFor(l.id, clientId, to) }));
      const text = `New leads from ${d.client}'s lead forms:\n\n${items.map(x => `${x.text}\n  Update: ${x.url}`).join('\n')}${more}\n\nSee and follow up: ${link}`;
      const html = `<div style="font-family:system-ui,sans-serif;max-width:600px"><h2 style="margin:0 0 8px">${esc(subject)}</h2><ul>${items.map(x => `<li>${esc(x.text)} · <a href="${esc(x.url)}">Call and update</a></li>`).join('')}</ul>` +
        (more ? `<p>${esc(more.trim())}</p>` : '') + `<p><a href="${esc(link)}">See and follow up</a></p></div>`;
      await o.mailer!.send({ to, subject, text, html, fromName: d.agency }).catch(e => console.error('lead email', (e as Error).message));
    }
  }

  /** {first_name}, {name}, {form} and {client} filled in. */
  function fill(t: string, l: { name: string; formName: string }, client: string) {
    const first = l.name.trim().split(/\s+/)[0] || 'there';
    return t.replace(/\{(first_name|name|form|client)\}/g, (_, k) => k === 'first_name' ? first : k === 'name' ? (l.name.trim() || 'there') : k === 'form' ? l.formName : client);
  }
  function replyMail(r: Reply, l: { name: string; formName: string }, to: string) {
    const text = fill(r.body, l, r.client);
    return { to, subject: fill(r.subject, l, r.client).replace(/[\r\n]+/g, ' '), text, fromName: r.client, replyTo: r.replyTo,
      html: `<div style="font-family:system-ui,sans-serif;max-width:600px;white-space:pre-wrap">${esc(text)}</div>` };
  }
  function replySettings(clientId: string): Reply | null {
    return q<Reply | null>(`SELECT json_build_object('enabled', r.enabled, 'replyTo', r.reply_to, 'subject', r.subject, 'body', r.body, 'client', c.name, 'agency', a.name)
      FROM ad_lead_replies r JOIN clients c ON c.id = r.client_id JOIN agencies a ON a.id = c.agency_id WHERE r.client_id = :'c'::uuid;`, { c: clientId });
  }

  /** Sends the client's automatic reply to each new lead with an email address that arrived in the last 2 days. */
  async function autoReply(clientId: string, fresh: Fresh[]) {
    const r = replySettings(clientId);
    if (!r?.enabled || !o.mailer?.enabled) return;
    const cutoff = now().getTime() - REPLY_WITHIN_MS;
    for (const l of fresh) {
      if (!EMAIL.test(l.email) || Date.parse(l.at) < cutoff) continue;
      let error = '';
      try { await o.mailer.send(replyMail(r, l, l.email)); }
      catch (e) { error = `Couldn’t send: ${String((e as Error).message).slice(0, 200)}`; }
      q(`UPDATE ad_leads SET replied_at = CASE WHEN :'e' = '' THEN now() END, reply_error = nullif(:'e', '') WHERE id = :'l'::uuid AND replied_at IS NULL; SELECT 'null'::json;`, { l: l.id, e: error });
    }
  }

  /** Hands new leads out in turn to the client's rotation (oldest lead first), skipping anyone who lost Ads edit;
   *  each assignee is emailed their lead. Returns how many were assigned. */
  async function rotate(clientId: string, fresh: { id: string; at?: string }[]) {
    const r = q<{ members: string[]; next: number } | null>(`SELECT json_build_object('members', members, 'next', next_index) FROM ad_lead_rotation WHERE client_id = :'c'::uuid AND enabled;`, { c: clientId });
    if (!r) return 0;
    const can = new Set(adsTeam(clientId).map(t => t.email)), people = r.members.filter(e => can.has(e));
    if (!people.length) return 0;
    const order = [...fresh].sort((a, b) => Date.parse(a.at ?? '') - Date.parse(b.at ?? '') || 0);
    let i = r.next % people.length;
    const pairs = order.map(l => { const to = people[i]; i = (i + 1) % people.length; return { id: l.id, to }; });
    q(`BEGIN; SELECT set_config('app.actor', 'system:lead-rotation', true) \\g /dev/null
      UPDATE ad_leads l SET assigned_to = p.to, assigned_at = now() FROM jsonb_to_recordset(:'p'::jsonb) AS p(id uuid, "to" text) WHERE l.id = p.id AND l.assigned_to IS NULL;
      UPDATE ad_lead_rotation SET next_index = :'n'::int WHERE client_id = :'c'::uuid; SELECT 'null'::json; COMMIT;`, { p: JSON.stringify(pairs), n: String(i), c: clientId });
    for (const x of pairs) await tellAssigned(clientId, x.id, x.to, 'The lead rotation').catch(e => console.error('lead assigned email', (e as Error).message));
    return pairs.length;
  }

  function getRotation(m: Member, clientId: string) {
    may(m, clientId, 'view');
    const r = as<Record<string, unknown> | null>(m, `SELECT json_build_object('enabled', enabled, 'members', members, 'updatedBy', updated_by, 'updatedAt', updated_at) FROM ad_lead_rotation WHERE client_id = :'c'::uuid;`, { c: clientId });
    return { rotation: r, team: adsTeam(clientId), edit: as<boolean>(m, `SELECT to_json(current_can('ads', 'edit'));`) };
  }

  function saveRotation(m: Member, clientId: string, b: Record<string, unknown>) {
    may(m, clientId, 'edit');
    const team = new Set(adsTeam(clientId).map(t => t.email));
    const members = [...new Set((Array.isArray(b.members) ? b.members : []).map(x => String(x).trim().toLowerCase()))];
    if (members.length > 20) throw new AuthError(400, 'Up to 20 people in a rotation');
    if (members.some(e => !team.has(e))) throw new AuthError(400, 'Everyone in the rotation must be able to work this client’s leads');
    const enabled = b.enabled === true;
    if (enabled && !members.length) throw new AuthError(400, 'Choose at least one person');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO ad_lead_rotation (client_id, agency_id, enabled, members, updated_by) SELECT id, agency_id, :'on'::boolean, :'mem'::text[], :'actor' FROM clients WHERE id = :'c'::uuid
      ON CONFLICT (client_id) DO UPDATE SET enabled = EXCLUDED.enabled, members = EXCLUDED.members, next_index = 0, updated_by = EXCLUDED.updated_by, updated_at = now();
      SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, on: String(enabled), mem: `{${members.map(e => `"${e.replace(/["\\]/g, '')}"`).join(',')}}` });
    return getRotation(m, clientId);
  }

  function getReply(m: Member, clientId: string) {
    may(m, clientId, 'view');
    const r = as<Record<string, unknown> | null>(m, `SELECT json_build_object('enabled', enabled, 'replyTo', reply_to, 'subject', subject, 'body', body, 'updatedBy', updated_by, 'updatedAt', updated_at)
      FROM ad_lead_replies WHERE client_id = :'c'::uuid;`, { c: clientId });
    const sent = as<number>(m, `SELECT to_json(count(*)) FROM ad_leads WHERE client_id = :'c'::uuid AND replied_at > now() - interval '30 days';`, { c: clientId });
    return { reply: r, sent30: sent, mailReady: !!o.mailer?.enabled,
      defaults: { subject: 'Thanks for reaching out to {client}', body: 'Hi {first_name},\n\nThanks for your interest. We got your details and someone from our team will contact you within one business day.\n\n{client}' } };
  }

  async function saveReply(m: Member, clientId: string, b: Record<string, unknown>) {
    may(m, clientId, 'edit');
    const replyTo = String(b.replyTo ?? '').trim().toLowerCase(), subject = String(b.subject ?? '').replace(/\s+/g, ' ').trim(), body = String(b.body ?? '').replace(/\r\n/g, '\n').trim();
    if (!EMAIL.test(replyTo) || replyTo.length > 200) throw new AuthError(400, 'Enter the address replies should go to');
    if (!subject || subject.length > 150) throw new AuthError(400, 'Write a subject of up to 150 characters');
    if (!body || body.length > 3000) throw new AuthError(400, 'Write a message of up to 3,000 characters');
    const enabled = b.enabled === true;
    if ((enabled || b.test === true) && !o.mailer?.enabled) throw new AuthError(503, 'Email isn’t set up on this server yet, so replies can’t be sent');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO ad_lead_replies (client_id, agency_id, enabled, reply_to, subject, body, updated_by) SELECT id, agency_id, :'en'::boolean, :'rt', :'s', :'b', :'actor' FROM clients WHERE id = :'c'::uuid
      ON CONFLICT (client_id) DO UPDATE SET enabled = EXCLUDED.enabled, reply_to = EXCLUDED.reply_to, subject = EXCLUDED.subject, body = EXCLUDED.body, updated_by = EXCLUDED.updated_by, updated_at = now(); COMMIT;`,
      { actor: m.email, c: clientId, en: String(enabled), rt: replyTo, s: subject, b: body });
    let tested = false;
    if (b.test === true) {
      const r = replySettings(clientId)!;
      const me = q<string>(`SELECT to_json(coalesce((SELECT full_name FROM people WHERE email = :'e'), ''));`, { e: m.email });
      await o.mailer!.send({ ...replyMail(r, { name: me || 'Sample Lead', formName: 'Sample form' }, m.email), subject: `[Test] ${fill(r.subject, { name: me, formName: 'Sample form' }, r.client)}` });
      tested = true;
    }
    return { ...getReply(m, clientId), tested };
  }

  function lead(m: Member, id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AuthError(404, 'Lead not found');
    const l = as<{ clientId: string; erased: boolean } | null>(m, `SELECT json_build_object('clientId', client_id, 'erased', erased_at IS NOT NULL) FROM ad_leads WHERE id = :'l'::uuid;`, { l: id });
    if (!l) throw new AuthError(404, 'Lead not found');
    may(m, l.clientId, 'edit');
    return l;
  }

  /** Emails the teammate a lead was assigned to, with a one-tap link made for them; several leads go in one email. */
  async function tellAssigned(clientId: string, leadId: string | string[], to: string, byName: string) {
    if (!o.mailer?.enabled) return;
    if (Array.isArray(leadId)) {
      if (leadId.length === 1) return tellAssigned(clientId, leadId[0], to, byName);
      if (!leadId.length) return;
      const g = q<{ client: string; agency: string; leads: { id: string; name: string; form: string; phone: string }[] } | null>(`SELECT json_build_object('client', c.name, 'agency', a.name,
          'leads', (SELECT json_agg(json_build_object('id', l.id, 'name', l.name, 'form', l.form_name, 'phone', l.phone) ORDER BY l.submitted_at) FROM ad_leads l WHERE l.id = ANY(:'ids'::uuid[]) AND l.client_id = c.id))
        FROM clients c JOIN agencies a ON a.id = c.agency_id WHERE c.id = :'c'::uuid;`, { c: clientId, ids: `{${leadId.join(',')}}` });
      if (!g?.leads?.length) return;
      const items = g.leads.slice(0, 20).map(l => ({ text: `${l.name || 'No name given'}${l.form ? ` (${l.form})` : ''}${l.phone ? `, ${l.phone}` : ''}`, url: linkFor(l.id, clientId, to) }));
      const more = g.leads.length > 20 ? `and ${g.leads.length - 20} more` : '', all = `${base()}/?client=${clientId}&tab=media`;
      const subject = `${g.client}: ${g.leads.length} leads were assigned to you`;
      const text = `${byName} assigned you ${g.leads.length} leads from ${g.client}'s lead forms:\n\n${items.map(x => `${x.text}\n  Update: ${x.url}`).join('\n')}${more ? `\n${more}` : ''}\n\nAll leads: ${all}\n(Each link works for 7 days, only for you.)`;
      const html = `<div style="font-family:system-ui,sans-serif;max-width:600px"><h2 style="margin:0 0 8px">${esc(subject)}</h2><p>${esc(byName)} assigned you these leads from ${esc(g.client)}’s lead forms:</p><ul>` +
        items.map(x => `<li>${esc(x.text)} · <a href="${esc(x.url)}">Update</a></li>`).join('') + `</ul>${more ? `<p>${esc(more)}</p>` : ''}<p><a href="${esc(all)}">See all leads</a></p><p style="color:#666">Each link works for 7 days, only for you.</p></div>`;
      await o.mailer.send({ to, subject, text, html, fromName: g.agency });
      return;
    }
    const d = q<{ client: string; agency: string; name: string; form: string; phone: string } | null>(`SELECT json_build_object('client', c.name, 'agency', a.name, 'name', l.name, 'form', l.form_name, 'phone', l.phone)
      FROM ad_leads l JOIN clients c ON c.id = l.client_id JOIN agencies a ON a.id = c.agency_id WHERE l.id = :'l'::uuid;`, { l: leadId });
    if (!d) return;
    const url = linkFor(leadId, clientId, to), who = d.name || 'A lead', subject = `${d.client}: ${who} was assigned to you`;
    const text = `${byName} assigned you a lead from ${d.client}'s lead forms:\n\n${who}${d.form ? ` (${d.form})` : ''}${d.phone ? `\n${d.phone}` : ''}\n\nCall and update it: ${url}\n(The link works for 7 days, only for you.)`;
    const html = `<div style="font-family:system-ui,sans-serif;max-width:600px"><h2 style="margin:0 0 8px">${esc(subject)}</h2><p>${esc(byName)} assigned you a lead from ${esc(d.client)}’s lead forms.</p>` +
      `<p><b>${esc(who)}</b>${d.form ? ` (${esc(d.form)})` : ''}${d.phone ? `<br>${esc(d.phone)}` : ''}</p><p><a href="${esc(url)}">Call and update it</a></p><p style="color:#666">The link works for 7 days, only for you.</p></div>`;
    await o.mailer.send({ to, subject, text, html, fromName: d.agency });
  }

  async function update(m: Member, id: string, b: Record<string, unknown>, quiet = false) {
    const l = lead(m, id);
    if (l.erased) throw new AuthError(409, 'This lead was erased');
    const status = b.status === undefined ? null : String(b.status);
    if (status !== null && !STATUSES.includes(status)) throw new AuthError(400, 'Choose new, contacted, qualified, won or not a fit');
    const reason = b.notFitReason === undefined ? null : String(b.notFitReason ?? '');
    if (reason !== null && reason !== '' && !NOT_FIT_REASONS.includes(reason)) throw new AuthError(400, 'Choose a reason from the list');
    const note = b.note === undefined ? null : String(b.note).trim();
    if (note !== null && note.length > 2000) throw new AuthError(400, 'Keep the note to 2,000 characters');
    const assign = b.assignedTo === undefined ? null : String(b.assignedTo).trim().toLowerCase();
    if (assign && !adsTeam(l.clientId).some(t => t.email === assign)) throw new AuthError(400, 'Assign it to someone who can work this client’s leads');
    let follow: string | null = null;
    if (b.followUpOn !== undefined) {
      follow = String(b.followUpOn ?? '').trim();
      if (follow) {
        const t = Date.parse(follow + 'T00:00:00Z'), today = Date.parse(now().toISOString().slice(0, 10) + 'T00:00:00Z');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(follow) || Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== follow) throw new AuthError(400, 'Choose a follow-up date');
        if (t < today - 86400_000 || t > today + 366 * 86400_000) throw new AuthError(400, 'Choose a follow-up date from today to a year ahead');
      }
    }
    // Moving a lead to Contacted (or Qualified) with no follow-up date sets one: 2 days (7 for Qualified) from today, UTC.
    let autoFollow: string | null = null;
    if (follow === null && (status === 'contacted' || status === 'qualified')) {
      const cur = as<{ status: string; follow: string | null }>(m, `SELECT json_build_object('status', status, 'follow', follow_up_on) FROM ad_leads WHERE id = :'l'::uuid;`, { l: id });
      if (cur.status !== status && !cur.follow) {
        const t = now(); autoFollow = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + (status === 'contacted' ? 2 : 7))).toISOString().slice(0, 10);
        follow = autoFollow;
      }
    }
    const before = assign === null ? null : as<string | null>(m, `SELECT to_json(assigned_to) FROM ad_leads WHERE id = :'l'::uuid;`, { l: id });
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO ad_lead_notes (lead_id, agency_id, client_id, body, written_by) SELECT id, agency_id, client_id, :'n', :'actor' FROM ad_leads
        WHERE id = :'l'::uuid AND :'hn' = '1' AND :'n' <> '' AND note IS DISTINCT FROM :'n';
      UPDATE ad_leads SET status = coalesce(nullif(:'s', ''), status), note = CASE WHEN :'hn' = '1' THEN :'n' ELSE note END,
        assigned_to = CASE WHEN :'ha' = '1' THEN nullif(:'a', '') ELSE assigned_to END, assigned_at = CASE WHEN :'ha' = '1' THEN now() ELSE assigned_at END,
        follow_up_on = CASE WHEN :'hf' = '1' THEN nullif(:'f', '')::date ELSE follow_up_on END,
        not_fit_reason = CASE WHEN coalesce(nullif(:'s', ''), status) <> 'not_fit' THEN NULL WHEN :'hr' = '1' THEN nullif(:'r', '') ELSE not_fit_reason END,
        updated_by = :'actor', updated_at = now()
      WHERE id = :'l'::uuid; COMMIT;`, { actor: m.email, l: id, s: status ?? '', hn: note === null ? '0' : '1', n: note ?? '', ha: assign === null || assign === before ? '0' : '1', a: assign ?? '',
        hf: follow === null ? '0' : '1', f: follow ?? '', hr: reason === null ? '0' : '1', r: reason ?? '' });
    const told = !!assign && assign !== before && assign !== m.email.toLowerCase();
    if (told && !quiet) await tellAssigned(l.clientId, id, assign, m.fullName || m.email).catch(e => console.error('lead assigned email', (e as Error).message));
    const quality = status && QUALITY_STEPS.includes(status) ? await sendQuality(l.clientId, id, status) : null;
    const auto = autoFollow ? { followUpSet: autoFollow } : {};
    return quiet ? { ok: true, quality, told, ...auto } : { ok: true, quality, ...auto };
  }

  /** The same status and/or assignee on several of a client's leads (up to 200); newly assigned ones go to the
   *  assignee in one email. Leads that fail (erased, not this client's) are counted, not fatal. */
  async function bulk(m: Member, clientId: string, b: Record<string, unknown>) {
    may(m, clientId, 'edit');
    const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(String))] : [];
    if (!ids.length) throw new AuthError(400, 'Choose some leads first');
    if (ids.length > 200 || ids.some(x => !/^[0-9a-f-]{36}$/i.test(x))) throw new AuthError(400, 'Choose up to 200 leads');
    const body: Record<string, unknown> = {};
    if (b.status !== undefined && b.status !== '') body.status = b.status;
    if (b.assignedTo !== undefined) body.assignedTo = b.assignedTo;
    if (!Object.keys(body).length) throw new AuthError(400, 'Choose a status or someone to assign them to');
    let done = 0; const failed: string[] = [], told: string[] = [];
    for (const id of ids) {
      try {
        if (lead(m, id).clientId !== clientId) throw new AuthError(404, 'Lead not found');
        const r = await update(m, id, body, true) as { told?: boolean }; done++; if (r.told) told.push(id);
      } catch (e) { if (!(e instanceof AuthError)) throw e; failed.push(e.message); }
    }
    const to = typeof body.assignedTo === 'string' ? body.assignedTo.trim().toLowerCase() : '';
    if (told.length && to) await tellAssigned(clientId, told, to, m.fullName || m.email).catch(e => console.error('lead assigned email', (e as Error).message));
    return { done, failed: failed.length, error: failed[0] ?? null };
  }

  /** Sends a lead's step to the client's Meta dataset, if that's on and the step wasn't sent before. */
  async function sendQuality(clientId: string, leadId: string, step: string): Promise<'sent' | 'failed' | null> {
    const d = q<{ dataset: string; ext: string; page: string; sent: string[]; conn: string | null } | null>(`SELECT json_build_object('dataset', s.dataset_id, 'ext', l.ext_id, 'page', l.page_id, 'sent', l.quality_sent,
        'conn', (SELECT c.id FROM connection_properties pr JOIN connections c ON c.id = pr.connection_id WHERE pr.client_id = l.client_id AND pr.kind = 'meta_page'
                 AND pr.external_id = l.page_id AND c.status = 'connected' ORDER BY c.connected_at DESC LIMIT 1))
      FROM ad_leads l JOIN ad_lead_quality s ON s.client_id = l.client_id AND s.enabled WHERE l.id = :'l'::uuid AND l.source = 'meta' AND l.erased_at IS NULL;`, { l: leadId });
    if (!d || d.sent.includes(step)) return null;
    let error = '';
    try {
      if (!d.conn) throw new AuthError(409, 'The Meta account for this lead’s Page isn’t connected');
      await o.meta.leadEvent(await o.connections.accessToken(d.conn), d.dataset, d.ext, step, now(), o.brand ?? 'CRM');
    } catch (e) {
      error = e instanceof MetaError || e instanceof AuthError ? e.message : 'Couldn’t send to Meta';
      if (!(e instanceof MetaError || e instanceof AuthError)) console.error('lead quality', (e as Error).message);
    }
    q(`UPDATE ad_leads SET quality_sent = CASE WHEN :'e' = '' THEN array_append(quality_sent, :'st') ELSE quality_sent END, quality_error = nullif(:'e', '')
       WHERE id = :'l'::uuid; SELECT 'null'::json;`, { l: leadId, st: step, e: error.slice(0, 300) });
    return error ? 'failed' : 'sent';
  }

  /** Answers to the lead forms' own questions over 90 days, with the qualified share per answer. */
  function answers(m: Member, clientId: string) {
    may(m, clientId, 'view');
    const leads = as<{ form: string; status: string; answers: { name: string; value: string }[] }[]>(m, `SELECT coalesce(json_agg(json_build_object('form', form_name, 'status', status, 'answers', answers)), '[]')
      FROM ad_leads WHERE client_id = :'c'::uuid AND erased_at IS NULL AND submitted_at > now() - interval '90 days';`, { c: clientId });
    return { questions: answerSummary(leads) };
  }

  /** When the last 90 days' leads came in, in the viewer's time zone (an IANA name; UTC when unknown). */
  function timing(m: Member, clientId: string, tz: string) {
    may(m, clientId, 'view');
    const zone = /^[A-Za-z][A-Za-z0-9_+\-\/]{0,63}$/.test(tz) && q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = :'z'));`, { z: tz }) ? tz : 'UTC';
    const rows = as<{ dow: number; hour: number; status: string }[]>(m, `SELECT coalesce(json_agg(json_build_object('dow', extract(isodow FROM submitted_at AT TIME ZONE :'z')::int,
        'hour', extract(hour FROM submitted_at AT TIME ZONE :'z')::int, 'status', status)), '[]')
      FROM ad_leads WHERE client_id = :'c'::uuid AND erased_at IS NULL AND submitted_at > now() - interval '90 days';`, { c: clientId, z: zone });
    return { zone, ...leadTiming(rows) };
  }

  /** Cost per lead and per qualified lead for each Meta campaign over Meta's last 28 days. */
  async function byCampaign(m: Member, clientId: string) {
    may(m, clientId, 'view');
    const ads = o.connections.adsData ? await o.connections.adsData(clientId) : { connected: false };
    const through: string = ads.through ?? new Date(now().getTime() - 86400_000).toISOString().slice(0, 10);
    const leads = as<{ campaign: string; ad: string; status: string }[]>(m, `SELECT coalesce(json_agg(json_build_object('campaign', campaign, 'ad', ad, 'status', status)), '[]') FROM ad_leads
      WHERE client_id = :'c'::uuid AND source = 'meta' AND submitted_at::date BETWEEN :'t'::date - 27 AND :'t'::date;`, { c: clientId, t: through });
    const daily = as<{ day: string; status: string }[]>(m, `SELECT coalesce(json_agg(json_build_object('day', submitted_at::date, 'status', status)), '[]') FROM ad_leads
      WHERE client_id = :'c'::uuid AND source = 'meta' AND submitted_at::date BETWEEN :'t'::date - 90 AND :'t'::date;`, { c: clientId, t: through });
    const weekly = ads.connected && !ads.error && Array.isArray(ads.weeks) && ads.weeks.length > 1 ? weeklyCost(ads.weeks, daily) : [];
    const campaigns = ads.connected && !ads.error ? (ads.campaigns ?? []).map((c: any) => ({ name: String(c.name ?? ''), spend: Number(c.spend ?? 0), leads: Number(c.leads ?? 0) })) : [];
    return { connected: !!ads.connected, error: ads.error ?? null, currency: ads.currency ?? null, from: new Date(Date.parse(through) - 27 * 86400_000).toISOString().slice(0, 10), through,
      rows: campaignQuality(campaigns, leads), ads: adQuality(leads), weeks: weekly };
  }

  function getQuality(m: Member, clientId: string) {
    may(m, clientId, 'view');
    return { quality: as<Record<string, unknown> | null>(m, `SELECT json_build_object('enabled', enabled, 'datasetId', dataset_id, 'updatedBy', updated_by, 'updatedAt', updated_at)
        FROM ad_lead_quality WHERE client_id = :'c'::uuid;`, { c: clientId }),
      sent30: as<number>(m, `SELECT to_json(count(*)) FROM ad_leads WHERE client_id = :'c'::uuid AND cardinality(quality_sent) > 0 AND updated_at > now() - interval '30 days';`, { c: clientId }) };
  }

  /** This month's leads and qualified leads (Qualified or Won) against the client's monthly goal, with a straight-line
   *  projection to the month's end. Months are UTC calendar months, by when the lead came in. */
  function getGoal(m: Member, clientId: string) {
    may(m, clientId, 'view');
    const now = o.now ? o.now() : new Date();
    const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1), end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    const d = as<{ goal: { leads: number | null; qualified: number | null; updatedBy: string; updatedAt: string } | null; leads: number; qualified: number }>(m, `SELECT json_build_object(
      'goal', (SELECT json_build_object('leads', monthly_leads, 'qualified', monthly_qualified, 'updatedBy', updated_by, 'updatedAt', updated_at) FROM ad_lead_goals WHERE client_id = :'c'::uuid),
      'leads', (SELECT count(*) FROM ad_leads WHERE client_id = :'c'::uuid AND erased_at IS NULL AND submitted_at >= :'s'::timestamptz AND submitted_at < :'e'::timestamptz),
      'qualified', (SELECT count(*) FROM ad_leads WHERE client_id = :'c'::uuid AND erased_at IS NULL AND status IN ('qualified', 'won') AND submitted_at >= :'s'::timestamptz AND submitted_at < :'e'::timestamptz));`,
      { c: clientId, s: new Date(start).toISOString(), e: new Date(end).toISOString() });
    const share = Math.min(1, Math.max(0.01, (now.getTime() - start) / (end - start)));
    const proj = (n: number) => Math.round(n / share);
    return { ...d, month: new Date(start).toISOString().slice(0, 7), days: Math.round((end - start) / 864e5), dayOf: now.getUTCDate(), share: Math.round(share * 1000) / 1000,
      projectedLeads: proj(d.leads), projectedQualified: proj(d.qualified) };
  }

  function saveGoal(m: Member, clientId: string, b: Record<string, unknown>) {
    may(m, clientId, 'edit');
    const n = (v: unknown) => { if (v === null || v === undefined || v === '' || v === 0 || v === '0') return ''; const x = Number(v); if (!Number.isInteger(x) || x < 1 || x > 100000) throw new AuthError(400, 'Goals are whole numbers from 1 to 100,000 (leave empty for none)'); return String(x); };
    const ld = n(b.leads), qd = n(b.qualified);
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO ad_lead_goals (client_id, agency_id, monthly_leads, monthly_qualified, updated_by) SELECT id, agency_id, nullif(:'l', '')::int, nullif(:'q', '')::int, :'actor' FROM clients WHERE id = :'c'::uuid
      ON CONFLICT (client_id) DO UPDATE SET monthly_leads = EXCLUDED.monthly_leads, monthly_qualified = EXCLUDED.monthly_qualified, updated_by = EXCLUDED.updated_by, updated_at = now(); COMMIT;`,
      { actor: m.email, c: clientId, l: ld, q: qd });
    return getGoal(m, clientId);
  }

  function saveQuality(m: Member, clientId: string, b: Record<string, unknown>) {
    may(m, clientId, 'edit');
    const ds = String(b.datasetId ?? '').replace(/\s+/g, '');
    if (!/^[0-9]{5,25}$/.test(ds)) throw new AuthError(400, 'Enter the dataset (pixel) id: digits only, from Meta Events Manager');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO ad_lead_quality (client_id, agency_id, enabled, dataset_id, updated_by) SELECT id, agency_id, :'en'::boolean, :'ds', :'actor' FROM clients WHERE id = :'c'::uuid
      ON CONFLICT (client_id) DO UPDATE SET enabled = EXCLUDED.enabled, dataset_id = EXCLUDED.dataset_id, updated_by = EXCLUDED.updated_by, updated_at = now(); COMMIT;`,
      { actor: m.email, c: clientId, en: String(b.enabled === true), ds });
    return getQuality(m, clientId);
  }

  function erase(m: Member, id: string) {
    lead(m, id);
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      DELETE FROM ad_lead_notes WHERE lead_id = :'l'::uuid;
      UPDATE ad_leads SET name = '', email = '', phone = '', answers = '[]', note = '', erased_at = now(), erased_by = :'actor' WHERE id = :'l'::uuid AND erased_at IS NULL; COMMIT;`,
      { actor: m.email, l: id });
    return { ok: true };
  }

  /** A repeat form (same email, or same last 10 phone digits, as an earlier lead of the client) folded into the earliest
   *  one: its notes move over, a note records the new form and its answers, empty contact details, note, assignee and
   *  follow-up date are filled from it, and the repeat is erased. The earlier lead's status stays as it is. */
  function merge(m: Member, id: string) {
    const l = lead(m, id);
    if (l.erased) throw new AuthError(400, 'That lead was removed');
    const into = q<string | null>(`SELECT to_json(e.id) FROM ad_leads l JOIN ad_leads e ON e.client_id = l.client_id AND e.erased_at IS NULL AND (e.submitted_at, e.id) < (l.submitted_at, l.id)
        AND ((l.email <> '' AND lower(trim(e.email)) = lower(trim(l.email)))
          OR (length(regexp_replace(l.phone, '[^0-9]', '', 'g')) >= 7 AND right(regexp_replace(e.phone, '[^0-9]', '', 'g'), 10) = right(regexp_replace(l.phone, '[^0-9]', '', 'g'), 10)))
      WHERE l.id = :'l'::uuid ORDER BY e.submitted_at, e.id LIMIT 1;`, { l: id });
    if (!into) throw new AuthError(400, 'No earlier lead with the same email or phone');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      UPDATE ad_lead_notes SET lead_id = :'t'::uuid WHERE lead_id = :'l'::uuid;
      INSERT INTO ad_lead_notes (lead_id, agency_id, client_id, body, written_by)
        SELECT :'t'::uuid, d.agency_id, d.client_id, left('Applied again ' || to_char(d.submitted_at AT TIME ZONE 'UTC', 'Mon FMDD, YYYY') ||
          CASE WHEN d.form_name <> '' THEN ' (' || d.form_name || ')' ELSE '' END ||
          coalesce(': ' || (SELECT string_agg((a->>'name') || ': ' || (a->>'value'), '; ') FROM jsonb_array_elements(d.answers) a
            WHERE lower(a->>'name') NOT IN ('full_name', 'name', 'first_name', 'last_name', 'email', 'work_email', 'phone_number', 'phone', 'work_phone_number')), ''), 4000), :'actor'
        FROM ad_leads d WHERE d.id = :'l'::uuid;
      UPDATE ad_leads t SET email = CASE WHEN t.email = '' THEN d.email ELSE t.email END, phone = CASE WHEN t.phone = '' THEN d.phone ELSE t.phone END,
          note = CASE WHEN t.note = '' THEN d.note ELSE t.note END, assigned_to = coalesce(t.assigned_to, d.assigned_to), assigned_at = CASE WHEN t.assigned_to IS NULL THEN d.assigned_at ELSE t.assigned_at END,
          follow_up_on = coalesce(t.follow_up_on, d.follow_up_on), updated_by = :'actor', updated_at = now()
        FROM ad_leads d WHERE t.id = :'t'::uuid AND d.id = :'l'::uuid;
      UPDATE ad_leads SET name = '', email = '', phone = '', answers = '[]', note = '', erased_at = now(), erased_by = :'actor' WHERE id = :'l'::uuid; COMMIT;`,
      { actor: m.email, l: id, t: into });
    return { ok: true, into };
  }

  /** Per assignee, leads assigned in the last 30 days: how many, how many reached (contacted or later), qualified,
   *  still new, and the median time from the lead arriving to being marked contacted. Unassigned leads are one row too. */
  function teamStats(m: Member, clientId: string) {
    may(m, clientId, 'view');
    const rows = as<{ email: string | null; leads: number; reached: number; qualified: number; won: number; waiting: number; medianMinutes: number | null }[]>(m, `SELECT coalesce(json_agg(x ORDER BY x.email IS NULL, x.leads DESC), '[]') FROM (
        SELECT assigned_to AS email, count(*) AS leads, count(*) FILTER (WHERE status IN ('contacted', 'qualified', 'won') OR contacted_at IS NOT NULL) AS reached,
          count(*) FILTER (WHERE status IN ('qualified', 'won')) AS qualified, count(*) FILTER (WHERE status = 'won') AS won, count(*) FILTER (WHERE status = 'new') AS waiting,
          round(extract(epoch FROM percentile_cont(0.5) WITHIN GROUP (ORDER BY contacted_at - submitted_at)) / 60) AS "medianMinutes"
        FROM ad_leads WHERE client_id = :'c'::uuid AND erased_at IS NULL AND submitted_at > now() - interval '30 days' GROUP BY assigned_to) x;`, { c: clientId });
    const names = new Map(adsTeam(clientId).map(t => [t.email, t.name]));
    return { rows: rows.map(r => ({ ...r, name: r.email ? names.get(r.email) ?? r.email : null })), assigned: rows.some(r => r.email) };
  }

  /** Leads from a CSV exported elsewhere (a job board, an event sheet, another CRM). Columns are matched by name (name or
   *  first/last name, email, phone, a date); the rest become answers. The same person and date imported again is skipped.
   *  Nobody is emailed and no automatic reply goes out (they're usually older), but ones left New join the daily reminder. */
  function importCsv(m: Member, clientId: string, b: Record<string, unknown>) {
    may(m, clientId, 'edit');
    const csv = typeof b.csv === 'string' ? b.csv : '', source = String(b.source ?? '').trim().slice(0, 20);
    if (!source) throw new AuthError(400, 'Say where these leads came from (for example Indeed)');
    if (!csv.trim() || csv.length > 2_000_000) throw new AuthError(400, 'Choose a CSV file under 2 MB');
    const rows = parseCsv(csv.replace(/^\uFEFF/, ''));
    if (rows.length < 2) throw new AuthError(400, 'The file needs a header row and at least one lead');
    if (rows.length > 2001) throw new AuthError(400, 'Up to 2,000 leads at a time');
    const head = rows[0].map(h => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60));
    const pick = (r: string[], ...keys: string[]) => { for (const k of keys) { const i = head.indexOf(k); if (i >= 0 && r[i]?.trim()) return r[i].trim(); } return ''; };
    const dateKeys = ['date', 'submitted', 'submitted_at', 'applied', 'applied_on', 'applied_date', 'date_applied', 'created', 'created_at', 'created_time', 'signed_up'];
    const used = new Set(['name', 'full_name', 'first_name', 'last_name', 'email', 'email_address', 'phone', 'phone_number', 'mobile', 'cell', ...dateKeys]);
    const out: Record<string, unknown>[] = []; let skipped = 0;
    for (const r of rows.slice(1)) {
      const name = (pick(r, 'name', 'full_name') || [pick(r, 'first_name'), pick(r, 'last_name')].filter(Boolean).join(' ')).slice(0, 300);
      const email = pick(r, 'email', 'email_address').slice(0, 300), phone = pick(r, 'phone', 'phone_number', 'mobile', 'cell').slice(0, 100);
      if (!name && !email && !phone) { skipped++; continue; }
      const raw = pick(r, ...dateKeys); let t = raw ? Date.parse(raw) : NaN;
      if (Number.isFinite(t) && !raw.includes(':')) { const x = new Date(t), iso = /^\d{4}-\d{2}-\d{2}$/.test(raw);   // a date alone: noon UTC, so it shows on that day
        t = Date.UTC(iso ? x.getUTCFullYear() : x.getFullYear(), iso ? x.getUTCMonth() : x.getMonth(), iso ? x.getUTCDate() : x.getDate(), 12); }
      const at = Number.isFinite(t) && t <= now().getTime() && t > now().getTime() - 5 * 365 * 86400_000 ? new Date(t).toISOString() : now().toISOString();
      const answers = head.map((h, i) => ({ name: h, value: (r[i] ?? '').trim().slice(0, 2000) })).filter(a => a.name && a.value && !used.has(a.name)).slice(0, 30);
      const ext = 'imp-' + createHash('sha256').update([clientId, name.toLowerCase(), email.toLowerCase(), phone.replace(/\D/g, ''), raw].join('|')).digest('hex').slice(0, 40);
      out.push({ ext, name, email, phone, at, answers });
    }
    const added = out.length ? q<number>(`WITH ins AS (INSERT INTO ad_leads (agency_id, client_id, source, ext_id, form_name, platform, name, email, phone, answers, submitted_at)
        SELECT c.agency_id, c.id, 'import', l.ext, left(:'src' || ' (imported)', 300), :'src', l.name, l.email, l.phone, l.answers, l.at
        FROM clients c, jsonb_to_recordset(:'rows'::jsonb) AS l(ext text, name text, email text, phone text, answers jsonb, at timestamptz) WHERE c.id = :'c'::uuid
        ON CONFLICT (source, ext_id) DO NOTHING RETURNING 1) SELECT to_json(count(*)) FROM ins;`, { c: clientId, src: source, rows: JSON.stringify(out) }) : 0;
    return { added, already: out.length - added, skipped };
  }

  /** Leads of the last 90 days by where they came from: Meta lead forms split into Facebook and Instagram, website
   *  form leads split by utm_source ('' when none). How many, reached (contacted or later), qualified (incl. won), won. */
  /** Leads marked Not a fit in the last 90 days (by when they came in): how many per reason, and per campaign with its
   *  most common reason. Leads without a reason count as "not given". */
  function notFitStats(m: Member, clientId: string) {
    may(m, clientId, 'view');
    return as<{ total: number; reasons: { reason: string | null; n: number }[]; campaigns: { campaign: string; leads: number; notFit: number; top: string | null }[] }>(m, `
      WITH l AS (SELECT * FROM ad_leads WHERE client_id = :'c'::uuid AND erased_at IS NULL AND submitted_at > now() - interval '90 days')
      SELECT json_build_object('total', (SELECT count(*) FROM l WHERE status = 'not_fit'),
        'reasons', (SELECT coalesce(json_agg(x ORDER BY x.n DESC, x.reason NULLS LAST), '[]') FROM (SELECT not_fit_reason AS reason, count(*) AS n FROM l WHERE status = 'not_fit' GROUP BY 1) x),
        'campaigns', (SELECT coalesce(json_agg(x ORDER BY x."notFit" DESC, x.campaign), '[]') FROM (
          SELECT campaign, count(*) AS leads, count(*) FILTER (WHERE status = 'not_fit') AS "notFit",
            (SELECT r.not_fit_reason FROM l r WHERE r.campaign = l.campaign AND r.status = 'not_fit' AND r.not_fit_reason IS NOT NULL GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1) AS top
          FROM l WHERE campaign <> '' GROUP BY campaign HAVING count(*) FILTER (WHERE status = 'not_fit') > 0 LIMIT 15) x));`, { c: clientId });
  }

  function sourceStats(m: Member, clientId: string) {
    may(m, clientId, 'view');
    const rows = as<{ source: string; platform: string; leads: number; reached: number; qualified: number; won: number }[]>(m, `SELECT coalesce(json_agg(x ORDER BY x.leads DESC, x.source, x.platform), '[]') FROM (
        SELECT source, CASE WHEN source IN ('web', 'import') THEN lower(platform) WHEN platform = 'ig' THEN 'instagram' ELSE 'facebook' END AS platform, count(*) AS leads,
          count(*) FILTER (WHERE status IN ('contacted', 'qualified', 'won') OR contacted_at IS NOT NULL) AS reached,
          count(*) FILTER (WHERE status IN ('qualified', 'won')) AS qualified, count(*) FILTER (WHERE status = 'won') AS won
        FROM ad_leads WHERE client_id = :'c'::uuid AND erased_at IS NULL AND submitted_at > now() - interval '90 days' GROUP BY 1, 2) x;`, { c: clientId });
    return { rows };
  }

  function csv(m: Member, clientId: string) {
    may(m, clientId, 'view');
    const d = as<{ client: string; rows: Record<string, any>[] }>(m, `SELECT json_build_object('client', (SELECT name FROM clients WHERE id = :'c'::uuid),
      'rows', (SELECT coalesce(json_agg(l ORDER BY l.submitted_at DESC), '[]') FROM (SELECT submitted_at, name, email, phone, status, not_fit_reason, note, assigned_to, form_name, campaign, ad, platform, answers
        FROM ad_leads WHERE client_id = :'c'::uuid AND erased_at IS NULL) l));`, { c: clientId });
    const keys: string[] = [];
    for (const r of d.rows) for (const a of r.answers as { name: string }[]) if (!keys.includes(a.name)) keys.push(a.name);
    const head = ['Submitted', 'Name', 'Email', 'Phone', 'Status', 'Note', 'Assigned to', 'Form', 'Campaign', 'Ad', 'Platform', 'Not a fit reason', ...keys];
    const lines = d.rows.map(r => [r.submitted_at, r.name, r.email, r.phone, r.status.replace('_', ' '), r.note, r.assigned_to ?? '', r.form_name, r.campaign, r.ad, r.platform, r.not_fit_reason ?? '',
      ...keys.map(k => (r.answers as { name: string; value: string }[]).find(a => a.name === k)?.value ?? '')].map(cell).join(','));
    return { name: `${d.client} leads`, csv: [head.map(cell).join(','), ...lines].join('\r\n') + '\r\n' };
  }

  return { list, sync, syncClient, tick, update, erase, csv, getReply, saveReply, getRotation, saveRotation, rotate, getQuality, saveQuality, getGoal, saveGoal, byCampaign, answers, timing, teamStats, sourceStats, notFitStats, bulk, importCsv, merge, nudge, linkPage, getWebForm, saveWebForm, receiveWeb };
}
export type Leads = ReturnType<typeof createLeads>;
