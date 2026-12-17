// White-label PDF reports (031): one branded PDF per client from the data Ordix already keeps, made on demand or on a
// weekly or monthly schedule and emailed to up to 10 people. Each section is best-effort: a section whose source
// isn't connected says so instead of failing the report. The PDF carries the agency's name and color only.
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { Mailer } from './mail.ts';
import type { Connections } from './connections.ts';
import { shareOfVoice } from './keywords.ts';
import { crossChannel, type ChannelInput } from './mediabuying.ts';
import { Pdf, PAGE, wrap, textWidth } from './pdf.ts';

type Member = SignedIn & { workspace: Workspace };
export const SECTIONS = ['search', 'keywords', 'ai', 'local', 'site', 'backlinks', 'ads', 'leads', 'social', 'alerts'] as const;
export const SECTION_NAMES: Record<string, string> = { search: 'Search traffic', keywords: 'Keyword rankings', ai: 'AI search visibility', local: 'Local map rankings',
  site: 'Site health', backlinks: 'Backlinks', ads: 'Paid ads', leads: 'Leads from lead forms', social: 'Social posts', alerts: 'Notable changes' };
const fmt = (x: unknown, d = 0) => { const v = Number(x); return x === null || x === undefined || !Number.isFinite(v) ? '—' : v.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d }); };
const change = (cur: number | null | undefined, prev: number | null | undefined, lowerBetter = false) => {
  if (cur == null || prev == null || !Number.isFinite(Number(cur)) || !Number.isFinite(Number(prev))) return '';
  const d = Math.round((Number(cur) - Number(prev)) * 10) / 10; if (!d) return 'no change';
  return `${(lowerBetter ? d < 0 : d > 0) ? '▲' : '▼'} ${d > 0 ? '+' : ''}${fmt(d, Number.isInteger(d) ? 0 : 1)}`;
};
const PAID_CHANNELS = [{ key: 'google', name: 'Google Ads' }, { key: 'microsoft', name: 'Microsoft Advertising' }, { key: 'tiktok', name: 'TikTok' }, { key: 'linkedin', name: 'LinkedIn' }, { key: 'pinterest', name: 'Pinterest' }] as const;
const day = (d: Date) => d.toISOString().slice(0, 10);
/** 95 → "1 h 35 min", 3000 → "2 days 2 h". */
export const duration = (m: number) => { const min = Math.round(m); return min < 60 ? `${Math.max(0, Math.round(min))} min` : min < 1440 ? `${Math.floor(min / 60)} h${min % 60 ? ` ${Math.round(min % 60)} min` : ''}`
  : `${Math.floor(min / 1440)} day${Math.floor(min / 1440) === 1 ? '' : 's'}${Math.floor((min % 1440) / 60) ? ` ${Math.floor((min % 1440) / 60)} h` : ''}`; };
const longDate = (s: string) => new Date(`${s}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** The period a report covers: the previous calendar month, or the 7 or 30 days ending yesterday. */
export function periodFor(kind: 'last_month' | 'last_7' | 'last_30', now: Date): { start: string; end: string; label: string } {
  if (kind === 'last_month') {
    const s = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)), e = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
    return { start: day(s), end: day(e), label: s.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }) };
  }
  const e = new Date(now.getTime() - 86400000), s = new Date(e.getTime() - ((kind === 'last_7' ? 7 : 30) - 1) * 86400000);
  return { start: day(s), end: day(e), label: `${longDate(day(s))} – ${longDate(day(e))}` };
}
/** When a schedule runs next: Mondays (weekly) or the 1st (monthly), 13:00 UTC (6 a.m. in Arizona). */
export function nextRun(frequency: 'weekly' | 'monthly', after: Date): Date {
  const d = new Date(Date.UTC(after.getUTCFullYear(), after.getUTCMonth(), after.getUTCDate(), 13));
  if (frequency === 'monthly') { const m = new Date(Date.UTC(after.getUTCFullYear(), after.getUTCMonth(), 1, 13)); return m > after ? m : new Date(Date.UTC(after.getUTCFullYear(), after.getUTCMonth() + 1, 1, 13)); }
  while (d.getUTCDay() !== 1 || d <= after) d.setUTCDate(d.getUTCDate() + 1);
  return d;
}

// ---- layout ----
const M = 48, CW = PAGE.w - 2 * M;
class Doc {
  pdf: Pdf; y = M;
  brand: { agency: string; color: string; client: string; period: string };
  constructor(brand: { agency: string; color: string; client: string; period: string }) { this.brand = brand; this.pdf = new Pdf(`${brand.client} report: ${brand.period}`); this.cover(); }
  private cover() {
    const p = this.pdf;
    p.rect(0, 0, PAGE.w, 150, this.brand.color);
    p.text(M, 56, this.brand.agency, { size: 12, bold: true, color: '#ffffff' });
    p.text(M, 98, this.brand.client, { size: 24, bold: true, color: '#ffffff' });
    p.text(M, 124, `Performance report · ${this.brand.period}`, { size: 12, color: '#ffffff' });
    this.y = 180;
  }
  ensure(h: number) {
    if (this.y + h <= PAGE.h - 60) return;
    this.pdf.addPage(); this.y = M;
    this.pdf.rect(0, 0, PAGE.w, 6, this.brand.color);
    this.pdf.text(M, 30, `${this.brand.client} · ${this.brand.period}`, { size: 8, color: '#777777' });
    this.y = 50;
  }
  h2(t: string) { this.ensure(60); this.y += 14; this.pdf.text(M, this.y + 14, t, { size: 15, bold: true, color: this.brand.color }); this.y += 22; this.pdf.line(M, this.y, M + CW, this.y, '#dddddd'); this.y += 10; }
  para(t: string, o: { size?: number; color?: string; bold?: boolean } = {}) {
    const size = o.size ?? 10;
    for (const l of wrap(t, size, CW, o.bold)) { this.ensure(size + 5); this.pdf.text(M, this.y + size, l, { size, color: o.color ?? '#333333', bold: o.bold }); this.y += size + 4; }
    this.y += 4;
  }
  kpis(items: { label: string; value: string; sub?: string }[]) {
    if (!items.length) return;
    const n = Math.min(4, items.length), w = (CW - (n - 1) * 10) / n;
    for (let i = 0; i < items.length; i += n) {
      this.ensure(66);
      items.slice(i, i + n).forEach((k, j) => {
        const x = M + j * (w + 10);
        this.pdf.rect(x, this.y, w, 58, '#f4f5f7');
        this.pdf.text(x + 10, this.y + 16, k.label.slice(0, 40), { size: 8, color: '#666666' });
        this.pdf.text(x + 10, this.y + 36, k.value.slice(0, 24), { size: 16, bold: true, color: '#111111' });
        if (k.sub) this.pdf.text(x + 10, this.y + 50, k.sub.slice(0, 44), { size: 8, color: k.sub.startsWith('▲') ? '#0a7d32' : k.sub.startsWith('▼') ? '#b42318' : '#666666' });
      });
      this.y += 68;
    }
  }
  table(cols: string[], rows: string[][], widths?: number[]) {
    if (!rows.length) return;
    const ws = widths ?? cols.map((_, i) => (i === 0 ? CW * 0.46 : CW * 0.54 / (cols.length - 1)));
    const fit = (s: string, w: number, bold = false) => { let t = s; while (t.length > 1 && textWidth(t, 9, bold) > w - 8) t = t.slice(0, -2) + '…'; return t; };
    const head = () => { this.ensure(40); this.pdf.rect(M, this.y, CW, 18, '#eef0f3'); let x = M;
      cols.forEach((c, i) => { this.pdf.text(i ? x + ws[i] - 4 : x + 4, this.y + 12, fit(c, ws[i], true), { size: 8, bold: true, color: '#444444', align: i ? 'right' : 'left' }); x += ws[i]; }); this.y += 18; };
    head();
    for (const r of rows) {
      if (this.y + 16 > PAGE.h - 60) { this.ensure(1000); head(); }
      let x = M;
      r.forEach((c, i) => { this.pdf.text(i ? x + ws[i] - 4 : x + 4, this.y + 11, fit(c, ws[i]), { size: 9, align: i ? 'right' : 'left', color: c.startsWith('▲') ? '#0a7d32' : c.startsWith('▼') ? '#b42318' : '#222222' }); x += ws[i]; });
      this.y += 15; this.pdf.line(M, this.y, M + CW, this.y, '#eeeeee');
    }
    this.y += 10;
  }
  bars(items: { label: string; value: number; text?: string; own?: boolean }[]) {
    const max = Math.max(1, ...items.map(i => i.value));
    for (const it of items) {
      this.ensure(18);
      this.pdf.text(M, this.y + 10, it.label.slice(0, 40), { size: 9, bold: !!it.own });
      this.pdf.rect(M + 190, this.y + 2, Math.max(1, (CW - 260) * it.value / max), 10, it.own ? this.brand.color : '#b8bec8');
      this.pdf.text(M + CW, this.y + 10, it.text ?? fmt(it.value), { size: 9, align: 'right' });
      this.y += 16;
    }
    this.y += 8;
  }
}

export function createReports(o: { db: DbConfig; mailer: Mailer; connections: Connections; siteScores: (clientId: string) => { at: string; score: number; counts: Record<string, number> }[]; now?: () => Date }) {
  const now = o.now ?? (() => new Date());
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('reports', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include reports for this client' : 'Your role doesn’t allow this');
  };

  /** Everything a report needs, for one client and period. */
  async function gather(clientId: string, sections: string[], p: { start: string; end: string }) {
    const v = { c: clientId, s: p.start, e: p.end };
    const out: Record<string, any> = {};
    const has = (s: string) => sections.includes(s);
    if (has('search')) { try { out.search = await o.connections.seoData(clientId); } catch (e) { out.search = { error: (e as Error).message }; } }
    if (has('ads')) {
      try { out.ads = await o.connections.adsData(clientId); } catch (e) { out.ads = { error: (e as Error).message }; }
      // The other ad channels (30 days each), side by side with Meta in the report.
      const c = o.connections as any;
      out.paid = {};
      for (const [ch, fn] of [['google', 'googleAdsData'], ['microsoft', 'microsoftAdsData'], ['tiktok', 'tiktokAdsData'], ['linkedin', 'linkedInAdsData'], ['pinterest', 'pinterestAdsData']] as const)
        if (typeof c[fn] === 'function') { try { out.paid[ch] = await c[fn](clientId); } catch (e) { out.paid[ch] = { connected: true, error: (e as Error).message }; } }
    }
    if (has('keywords')) out.keywords = q(`SELECT coalesce(json_agg(x), '[]') FROM (
        SELECT t.keyword, t.location, t.volume, e.position AS now, s.position AS before, e.rivals, e.ai_overview AS "aiOverview", e.ai_cited AS "aiCited", e.ai_mode_cited AS "aiModeCited", e.checked_on IS NOT NULL AS checked
        FROM tracked_keywords t
        LEFT JOIN LATERAL (SELECT * FROM keyword_ranks r WHERE r.tracked_id = t.id AND r.checked_on <= :'e'::date ORDER BY r.checked_on DESC LIMIT 1) e ON true
        LEFT JOIN LATERAL (SELECT * FROM keyword_ranks r WHERE r.tracked_id = t.id AND r.checked_on < :'s'::date ORDER BY r.checked_on DESC LIMIT 1) s ON true
        WHERE t.client_id = :'c'::uuid AND t.active) x;`, v);
    if (has('ai')) out.ai = q(`SELECT json_build_object(
        'answers', count(*) FILTER (WHERE error IS NULL), 'named', count(*) FILTER (WHERE mentioned), 'linked', count(*) FILTER (WHERE linked),
        'positive', count(*) FILTER (WHERE sentiment = 'positive'), 'neutral', count(*) FILTER (WHERE sentiment = 'neutral'), 'negative', count(*) FILTER (WHERE sentiment = 'negative'),
        'engines', (SELECT coalesce(json_agg(json_build_object('engine', engine, 'answers', a, 'named', n)), '[]') FROM (SELECT engine, count(*) FILTER (WHERE error IS NULL) a, count(*) FILTER (WHERE mentioned) n
           FROM ai_checks WHERE client_id = :'c'::uuid AND run_day BETWEEN :'s'::date AND :'e'::date GROUP BY engine) g),
        'voice', (SELECT coalesce(json_agg(json_build_object('brand', b, 'answers', n) ORDER BY n DESC), '[]') FROM (SELECT b, count(*) n FROM ai_checks x, unnest(x.brands) b
           WHERE x.client_id = :'c'::uuid AND x.run_day BETWEEN :'s'::date AND :'e'::date GROUP BY b) vv))
      FROM ai_checks WHERE client_id = :'c'::uuid AND run_day BETWEEN :'s'::date AND :'e'::date;`, v);
    if (has('local')) out.local = q(`SELECT coalesce(json_agg(x), '[]') FROM (
        SELECT k.keyword, e.avg_rank AS avg, e.top3, e.found, jsonb_array_length(e.points) AS points, s.avg_rank AS "avgBefore", s.top3 AS "top3Before"
        FROM local_keywords k JOIN LATERAL (SELECT * FROM local_scans x WHERE x.keyword_id = k.id AND x.scanned_at < :'e'::date + 1 ORDER BY x.scanned_at DESC LIMIT 1) e ON true
        LEFT JOIN LATERAL (SELECT * FROM local_scans x WHERE x.keyword_id = k.id AND x.scanned_at < :'s'::date ORDER BY x.scanned_at DESC LIMIT 1) s ON true
        WHERE k.client_id = :'c'::uuid AND k.active) x;`, v);
    if (has('site')) {
      const hist = o.siteScores(clientId);
      const upto = (d: string) => hist.filter(h => h.at.slice(0, 10) <= d)[0];
      out.site = { now: upto(p.end), before: hist.filter(h => h.at.slice(0, 10) < p.start)[0] ?? null,
        ...q<object>(`SELECT json_build_object('open', (SELECT json_object_agg(severity, n) FROM (SELECT severity, count(*) n FROM site_fixes WHERE client_id = :'c'::uuid AND status IN ('proposed','approved') GROUP BY 1) a),
          'fixed', (SELECT count(*) FROM site_fixes WHERE client_id = :'c'::uuid AND status = 'done' AND done_at::date BETWEEN :'s'::date AND :'e'::date),
          'fixedList', (SELECT coalesce(json_agg(title ORDER BY done_at DESC), '[]') FROM (SELECT title, done_at FROM site_fixes WHERE client_id = :'c'::uuid AND status = 'done' AND done_at::date BETWEEN :'s'::date AND :'e'::date LIMIT 8) f));`, v) };
    }
    if (has('backlinks')) out.backlinks = q(`SELECT json_build_object(
        'profile', (SELECT json_build_object('at', pulled_at, 'summary', result -> 'summary') FROM market_data_pulls x JOIN clients c ON c.id = x.client_id
          WHERE x.client_id = :'c'::uuid AND kind = 'backlink_profile' AND error IS NULL AND x.result ->> 'domain' = regexp_replace(lower(coalesce(c.domain, '')), '^www\\.', '') AND pulled_at < :'e'::date + 1 ORDER BY pulled_at DESC LIMIT 1),
        'gained', (SELECT coalesce(sum((result ->> 'gained')::int), 0) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'link_watch' AND error IS NULL AND pulled_at::date BETWEEN :'s'::date AND :'e'::date),
        'lost', (SELECT coalesce(sum((result ->> 'lost')::int), 0) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'link_watch' AND error IS NULL AND pulled_at::date BETWEEN :'s'::date AND :'e'::date),
        'won', (SELECT count(*) FROM backlink_opportunities WHERE client_id = :'c'::uuid AND status = 'won' AND updated_at::date BETWEEN :'s'::date AND :'e'::date));`, v);
    if (has('social')) out.social = q(`SELECT coalesce(json_agg(json_build_object('at', published_at, 'networks', networks, 'message', left(message, 140),
        'likes', (SELECT sum(likes) FROM social_metrics m WHERE m.post_id = social_posts.id), 'comments', (SELECT sum(comments) FROM social_metrics m WHERE m.post_id = social_posts.id),
        'shares', (SELECT sum(shares) FROM social_metrics m WHERE m.post_id = social_posts.id)) ORDER BY published_at), '[]')
      FROM social_posts WHERE client_id = :'c'::uuid AND status IN ('published','partly_published') AND published_at::date BETWEEN :'s'::date AND :'e'::date;`, v);
    // Leads (083): counts only, never names or contact details.
    if (has('leads')) out.leads = q(`SELECT json_build_object(
        'total', (SELECT count(*) FROM ad_leads WHERE client_id = :'c'::uuid AND submitted_at::date BETWEEN :'s'::date AND :'e'::date),
        'prev', (SELECT count(*) FROM ad_leads WHERE client_id = :'c'::uuid AND submitted_at::date BETWEEN :'s'::date - (:'e'::date - :'s'::date + 1) AND :'s'::date - 1),
        'status', (SELECT coalesce(json_object_agg(status, n), '{}') FROM (SELECT status, count(*) n FROM ad_leads WHERE client_id = :'c'::uuid AND erased_at IS NULL
          AND submitted_at::date BETWEEN :'s'::date AND :'e'::date GROUP BY status) x),
        'replied', (SELECT count(*) FROM ad_leads WHERE client_id = :'c'::uuid AND replied_at IS NOT NULL AND submitted_at::date BETWEEN :'s'::date AND :'e'::date),
        'medianMinutes', (SELECT round(extract(epoch FROM percentile_cont(0.5) WITHIN GROUP (ORDER BY contacted_at - submitted_at)) / 60) FROM ad_leads
          WHERE client_id = :'c'::uuid AND contacted_at IS NOT NULL AND submitted_at::date BETWEEN :'s'::date AND :'e'::date),
        'forms', (SELECT coalesce(json_agg(x ORDER BY x.n DESC), '[]') FROM (SELECT coalesce(nullif(form_name, ''), 'Lead form') AS name, nullif(campaign, '') AS campaign, count(*) n,
          count(*) FILTER (WHERE status IN ('qualified', 'won')) AS qualified FROM ad_leads WHERE client_id = :'c'::uuid AND submitted_at::date BETWEEN :'s'::date AND :'e'::date
          GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 15) x),
        'jobs', (SELECT coalesce(json_agg(x ORDER BY x.n DESC, x.title), '[]') FROM (SELECT j.title, j.location, j.status, count(l.id) n,
          count(l.id) FILTER (WHERE l.status IN ('qualified', 'won')) AS qualified, count(l.id) FILTER (WHERE l.status = 'won') AS won
          FROM job_openings j JOIN ad_leads l ON l.client_id = j.client_id AND starts_with(lower(l.campaign), lower('job: ' || j.title)) AND l.submitted_at::date BETWEEN :'s'::date AND :'e'::date
          WHERE j.client_id = :'c'::uuid GROUP BY j.id, j.title, j.location, j.status ORDER BY 4 DESC LIMIT 20) x),
        'goal', (SELECT json_build_object('leads', g.monthly_leads, 'qualified', g.monthly_qualified, 'month', to_char(:'e'::date, 'FMMonth YYYY'),
          'full', :'e'::date = (date_trunc('month', :'e'::date) + interval '1 month - 1 day')::date,
          'gotLeads', (SELECT count(*) FROM ad_leads WHERE client_id = :'c'::uuid AND submitted_at::date BETWEEN date_trunc('month', :'e'::date)::date AND :'e'::date),
          'gotQualified', (SELECT count(*) FROM ad_leads WHERE client_id = :'c'::uuid AND status IN ('qualified', 'won') AND submitted_at::date BETWEEN date_trunc('month', :'e'::date)::date AND :'e'::date))
          FROM ad_lead_goals g WHERE g.client_id = :'c'::uuid AND (g.monthly_leads IS NOT NULL OR g.monthly_qualified IS NOT NULL)));`, v);
    // Comments on the client's posts in the period (hidden ones left out): received, answered (a reply or marked handled), median time to the first reply.
    if (has('social')) out.replies = q(`WITH k AS (SELECT c.done_at, coalesce(c.commented_at, c.seen_at) AS at, (SELECT min(r.sent_at) FROM social_replies r WHERE r.comment_id = c.id) AS first_reply
        FROM social_comments c WHERE c.client_id = :'c'::uuid AND c.hidden_at IS NULL AND coalesce(c.commented_at, c.seen_at)::date BETWEEN :'s'::date AND :'e'::date)
      SELECT json_build_object('total', (SELECT count(*) FROM k), 'answered', (SELECT count(*) FROM k WHERE first_reply IS NOT NULL OR done_at IS NOT NULL),
        'medianMinutes', (SELECT round(extract(epoch FROM percentile_cont(0.5) WITHIN GROUP (ORDER BY greatest(first_reply - at, interval '0'))) / 60) FROM k WHERE first_reply IS NOT NULL));`, v);
    if (has('social')) out.bio = q(`SELECT json_build_object('total', coalesce(sum(n), 0), 'top', (SELECT coalesce(json_agg(x ORDER BY x.n DESC), '[]') FROM (
        SELECT max(k.label) AS label, sum(k.n) AS n FROM bio_clicks k WHERE k.client_id = :'c'::uuid AND k.day BETWEEN :'s'::date AND :'e'::date GROUP BY k.target ORDER BY 2 DESC LIMIT 5) x))
      FROM bio_clicks WHERE client_id = :'c'::uuid AND day BETWEEN :'s'::date AND :'e'::date;`, v);
    // Job pages (112–114): views and Apply clicks per job in the period, with the top sources. Up to 15 jobs.
    if (has('social')) out.jobPages = q(`SELECT coalesce(json_agg(x ORDER BY x.n DESC, x.title), '[]') FROM (
        SELECT j.title, j.location, j.status, sum(v.n) AS n, sum(v.applies) AS applies,
          (SELECT coalesce(json_agg(json_build_object('source', s.source, 'n', s.n, 'applies', s.applies) ORDER BY s.n DESC, s.source), '[]') FROM (SELECT w.source, sum(w.n) n, sum(w.applies) applies
            FROM job_page_views w WHERE w.job_id = j.id AND w.day BETWEEN :'s'::date AND :'e'::date GROUP BY w.source ORDER BY 2 DESC, 1 LIMIT 3) s) AS sources
        FROM job_openings j JOIN job_page_views v ON v.job_id = j.id AND v.day BETWEEN :'s'::date AND :'e'::date
        WHERE j.client_id = :'c'::uuid GROUP BY j.id, j.title, j.location, j.status HAVING sum(v.n) + sum(v.applies) > 0 ORDER BY 4 DESC LIMIT 15) x;`, v);
    if (has('alerts')) out.alerts = q(`SELECT coalesce(json_agg(json_build_object('kind', kind, 'title', title, 'good', good, 'at', created_at) ORDER BY created_at DESC), '[]')
      FROM (SELECT * FROM alerts WHERE client_id = :'c'::uuid AND created_at::date BETWEEN :'s'::date AND :'e'::date ORDER BY created_at DESC LIMIT 15) a;`, v);
    return out;
  }

  /** The PDF. */
  function render(b: { agency: string; color: string; client: string; domain: string | null; period: { start: string; end: string; label: string }; note: string; sections: string[] }, d: Record<string, any>): Buffer {
    const doc = new Doc({ agency: b.agency, color: b.color, client: b.client, period: b.period.label });
    doc.para(`${longDate(b.period.start)} to ${longDate(b.period.end)}${b.domain ? ` · ${b.domain}` : ''}`, { color: '#666666' });
    if (b.note.trim()) { doc.h2('Summary'); doc.para(b.note.trim(), { size: 11 }); }
    const none = (t: string) => doc.para(t, { color: '#777777' });
    for (const s of b.sections) {
      const x = d[s];
      doc.h2(SECTION_NAMES[s]);
      if (s === 'search') {
        if (!x?.connected) { none(x?.error ? `Search Console couldn’t be read: ${x.error}` : 'Google Search Console isn’t connected for this client.'); continue; }
        if (x.error) { none(`Search Console couldn’t be read: ${x.error}`); continue; }
        const t = x.totals ?? {};
        doc.para(`Google search, the last 28 days of settled data (through ${x.through}), compared with the 28 days before.`, { size: 9, color: '#666666' });
        doc.kpis([{ label: 'Clicks from Google', value: fmt(t.clicks), sub: change(t.clicks, t.clicksPrev) }, { label: 'Times shown in Google', value: fmt(t.impressions) },
          { label: 'Average position', value: fmt(t.position, 1) }, ...(x.analytics ? [{ label: 'Website sessions (Analytics)', value: fmt(x.analytics.sessions), sub: `${fmt(x.analytics.keyEvents)} key events` }] : [])]);
        if (x.weeks?.length) doc.bars(x.weeks.map((w: any) => ({ label: `Week ending ${w.weekEnding}`, value: w.clicks, text: `${fmt(w.clicks)} clicks` })));
        doc.table(['Top searches', 'Clicks', 'Shown', 'Position'], (x.queries ?? []).map((r: any) => [r.query, fmt(r.clicks), fmt(r.impressions), fmt(r.position, 1)]));
        doc.table(['Top pages', 'Clicks', 'Shown', 'Position'], (x.pages ?? []).map((r: any) => [String(r.page).replace(/^https?:\/\/(www\.)?/, ''), fmt(r.clicks), fmt(r.impressions), fmt(r.position, 1)]));
      } else if (s === 'keywords') {
        const ks = (x ?? []).filter((k: any) => k.checked);
        if (!ks.length) { none('No keywords are tracked yet.'); continue; }
        const cnt = (f: (k: any) => number | null, n: number) => ks.filter((k: any) => f(k) && f(k)! <= n).length;
        doc.kpis([{ label: 'Keywords tracked', value: fmt(ks.length) }, { label: 'In the top 3', value: fmt(cnt(k => k.now, 3)), sub: change(cnt(k => k.now, 3), cnt(k => k.before, 3)) },
          { label: 'In the top 10', value: fmt(cnt(k => k.now, 10)), sub: change(cnt(k => k.now, 10), cnt(k => k.before, 10)) }, { label: 'In the top 100', value: fmt(cnt(k => k.now, 100)) }]);
        const sov = b.domain ? shareOfVoice(ks.map((k: any) => ({ volume: k.volume, position: k.now, rivals: k.rivals })), b.domain) : [];
        if (sov.length > 1) { doc.para('Share of Voice: estimated share of clicks across these keywords, compared with competitors.', { size: 9, color: '#666666' });
          doc.bars(sov.slice(0, 6).map(v => ({ label: v.domain, value: v.share, text: `${v.share}%`, own: v.client }))); }
        const ai = ks.filter((k: any) => k.aiOverview !== null && k.aiOverview !== undefined);
        if (ai.length) doc.para(`Google showed an AI Overview for ${ai.filter((k: any) => k.aiOverview).length} of ${ai.length} keywords and cited the site in ${ai.filter((k: any) => k.aiCited).length}.`);
        const mode = ks.filter((k: any) => k.aiModeCited !== null && k.aiModeCited !== undefined);
        if (mode.length) doc.para(`Google AI Mode cited the site for ${mode.filter((k: any) => k.aiModeCited).length} of the ${mode.length} keywords checked there.`);
        const pos = (p: number | null) => (p ? `#${p}` : '100+');
        const moved = ks.map((k: any) => ({ ...k, d: (k.before ?? 101) - (k.now ?? 101) })).sort((a: any, z: any) => Math.abs(z.d) - Math.abs(a.d) || (a.now ?? 101) - (z.now ?? 101));
        doc.table(['Keyword', 'Position', 'Before', 'Change', 'Searches/mo'], moved.slice(0, 25).map((k: any) => [k.keyword, pos(k.now), k.before === undefined ? '—' : pos(k.before),
          k.d > 0 ? `▲ ${k.d}` : k.d < 0 ? `▼ ${-k.d}` : '—', fmt(k.volume)]));
      } else if (s === 'ai') {
        if (!x?.answers) { none('No AI search checks in this period.'); continue; }
        doc.kpis([{ label: 'Named in AI answers', value: `${Math.round(x.named / x.answers * 100)}%`, sub: `${fmt(x.named)} of ${fmt(x.answers)} answers` },
          { label: 'Linked as a source', value: `${Math.round(x.linked / x.answers * 100)}%` }, { label: 'Tone when named', value: `${fmt(x.positive)} positive`, sub: `${fmt(x.neutral)} neutral · ${fmt(x.negative)} negative` }]);
        const names: Record<string, string> = { openai: 'ChatGPT', perplexity: 'Perplexity', gemini: 'Gemini' };
        doc.table(['AI tool', 'Answers', 'Named', 'Share'], x.engines.map((e: any) => [names[e.engine] ?? e.engine, fmt(e.answers), fmt(e.named), e.answers ? `${Math.round(e.named / e.answers * 100)}%` : '—']));
        const vt = x.voice.reduce((a: number, v: any) => a + Number(v.answers), 0);
        if (vt) { doc.para('AI Share of Voice: share of brand mentions across all answers.', { size: 9, color: '#666666' });
          doc.bars(x.voice.slice(0, 6).map((v: any) => ({ label: v.brand, value: Number(v.answers), text: `${Math.round(Number(v.answers) / vt * 100)}%`, own: !!b.domain && v.brand === b.domain }))); }
      } else if (s === 'local') {
        if (!x?.length) { none('No map-pack keywords are tracked yet.'); continue; }
        doc.table(['Keyword', 'Avg. map position', 'Before', 'Top-3 points', 'Before'], x.map((k: any) => [k.keyword, k.avg == null ? '20+' : fmt(k.avg, 1), k.avgBefore == null ? '—' : fmt(k.avgBefore, 1),
          `${k.top3} of ${k.points}`, k.top3Before == null ? '—' : String(k.top3Before)]));
      } else if (s === 'site') {
        if (!x?.now) { none('No site audit has finished yet.'); continue; }
        const open = x.open ?? {};
        doc.kpis([{ label: 'Site health score', value: `${x.now.score} / 100`, sub: x.before ? change(x.now.score, x.before.score) : '' }, { label: 'Issues fixed this period', value: fmt(x.fixed) },
          { label: 'Open issues', value: fmt((open.high ?? 0) + (open.medium ?? 0) + (open.low ?? 0)), sub: `${fmt(open.high ?? 0)} high priority` }]);
        if (x.fixedList?.length) doc.table(['Fixed this period'], x.fixedList.map((t: string) => [t]), [CW]);
      } else if (s === 'backlinks') {
        const sm = x?.profile?.summary;
        if (!sm && !x?.gained && !x?.lost && !x?.won) { none('No backlink data yet.'); continue; }
        doc.kpis([...(sm ? [{ label: 'Linking websites', value: fmt(sm.referringDomains) }, { label: 'Backlinks', value: fmt(sm.backlinks) }, { label: 'Authority (0–1000)', value: fmt(sm.authority) }] : []),
          { label: 'New linking sites', value: fmt(x.gained), sub: x.lost ? `${fmt(x.lost)} lost` : '' }, ...(x.won ? [{ label: 'Links won by outreach', value: fmt(x.won) }] : [])]);
      } else if (s === 'ads') {
        const paid: Record<string, any> = d.paid ?? {};
        const others = PAID_CHANNELS.filter(c => paid[c.key]?.connected);
        if (!x?.connected && !others.length) { none(x?.error ? `Meta ads couldn’t be read: ${x.error}` : 'No ad account is connected for this client.'); continue; }
        // Every channel side by side first, when there's more than one.
        const inputs: ChannelInput[] = [];
        if (x?.connected) inputs.push({ channel: 'meta', name: 'Meta', account: x.account ?? null, error: x.error ?? null, days: 28, spend: x.totals?.spend ?? 0, clicks: x.totals?.clicks ?? 0,
          impressions: x.totals?.impressions ?? 0, conversions: (x.totals?.leads ?? 0) + (x.totals?.purchases ?? 0), runningDaily: 0 });
        for (const c of others) inputs.push({ channel: c.key, name: c.name, account: paid[c.key].account ?? null, error: paid[c.key].error ?? null, days: 30, spend: paid[c.key].totals?.cost ?? 0,
          clicks: paid[c.key].totals?.clicks ?? 0, impressions: paid[c.key].totals?.impressions ?? 0, conversions: paid[c.key].totals?.conversions ?? 0, runningDaily: 0 });
        if (inputs.length > 1) {
          const cc = crossChannel(inputs);
          doc.para('All ad channels side by side. Meta counts leads and purchases over 28 days; the others count their own conversions over 30 days.', { size: 9, color: '#666666' });
          doc.table(['Channel', 'Spend', 'Per day', 'Clicks', 'Cost/click', 'Conversions', 'Cost/conv.'], cc.rows.map(r => r.error ? [r.name, 'couldn’t be read', '', '', '', '', '']
            : [r.name + (cc.best === r.channel ? ' (cheapest)' : ''), fmt(r.spend, 2), fmt(r.perDay, 2), fmt(r.clicks), r.cpc == null ? '—' : fmt(r.cpc, 2), fmt(r.conversions, 1), r.cpa == null ? '—' : fmt(r.cpa, 2)]),
            [CW * 0.25, CW * 0.13, CW * 0.11, CW * 0.11, CW * 0.12, CW * 0.14, CW * 0.14]);
        }
        if (x?.connected) {
          if (x.error) none(`Meta ads couldn’t be read: ${x.error}`);
          else {
            const t = x.totals ?? {}, cur = x.currency ? ` ${x.currency}` : '';
            doc.para(`Meta (Facebook and Instagram) ads, the last 28 days (through ${x.through}).`, { size: 9, color: '#666666' });
            doc.kpis([{ label: 'Ad spend', value: `${fmt(t.spend, 2)}${cur}`, sub: change(t.spend, t.spendPrev) }, { label: 'Clicks', value: fmt(t.clicks) }, { label: 'Leads', value: fmt(t.leads) },
              ...(t.roas ? [{ label: 'Return on ad spend', value: `${fmt(t.roas, 2)}x` }] : [])]);
            doc.table(['Campaign', 'Spend', 'Clicks', 'Leads'], (x.campaigns ?? []).map((c: any) => [c.name, fmt(c.spend, 2), fmt(c.clicks), fmt(c.leads)]));
          }
        }
        for (const c of others) {
          const d = paid[c.key];
          if (d.error) { none(`${c.name} couldn’t be read: ${d.error}`); continue; }
          const t = d.totals ?? {}, cur = d.currency ? ` ${d.currency}` : '';
          doc.para(`${c.name} ads, the last 30 days.`, { size: 9, color: '#666666' });
          doc.kpis([{ label: 'Ad spend', value: `${fmt(t.cost, 2)}${cur}` }, { label: 'Clicks', value: fmt(t.clicks) }, { label: 'Conversions', value: fmt(t.conversions, 1) },
            { label: 'Cost per conversion', value: t.conversions >= 1 ? fmt(t.cost / t.conversions, 2) : '—' }]);
          doc.table(['Campaign', 'Spend', 'Clicks', 'Conversions'], (d.campaigns ?? []).slice(0, 15).map((r: any) => [r.name, fmt(r.cost, 2), fmt(r.clicks), fmt(r.conversions, 1)]));
        }
      } else if (s === 'leads') {
        if (!x?.total) { none('No leads came in from lead forms in this period.'); continue; }
        const st = x.status ?? {};
        doc.kpis([{ label: 'Leads', value: fmt(x.total), sub: change(x.total, x.prev) }, { label: 'Contacted', value: fmt((st.contacted ?? 0) + (st.qualified ?? 0) + (st.won ?? 0)) },
          { label: 'Qualified', value: fmt((st.qualified ?? 0) + (st.won ?? 0)) }, st.won ? { label: 'Won', value: fmt(st.won) } : { label: 'Got the automatic reply', value: fmt(x.replied) }]);
        const gl = x.goal;
        if (gl) {
          const part = (goal: number | null, got: number, what: string) => goal ? `${fmt(goal)} ${what}, ${fmt(got)} ${gl.full ? 'came in' : 'so far'} (${Math.round(Number(got) / goal * 100)}%)` : '';
          doc.para(`Monthly goal for ${gl.month}: ` + [part(gl.leads, gl.gotLeads, 'leads'), part(gl.qualified, gl.gotQualified, 'qualified')].filter(Boolean).join('; ') + '.', { size: 10 });
        }
        if (x.medianMinutes != null) doc.para(`Median time from a lead coming in to the team reaching them: ${duration(Number(x.medianMinutes))}.`, { size: 10 });
        doc.para('Contacted counts leads the team reached, including those later qualified; qualified includes won. The change is against the period before.', { size: 9, color: '#666666' });
        doc.table(['Form', 'Campaign', 'Leads', 'Qualified'], (x.forms ?? []).map((f: any) => [f.name, f.campaign ?? '—', fmt(f.n), fmt(f.qualified)]), [CW * 0.38, CW * 0.38, CW * 0.12, CW * 0.12]);
        if (x.jobs?.length) {
          doc.para('Applicants by job: leads from job ads in this period (campaigns named “Job: ” and the job title).', { size: 10 });
          doc.table(['Job', 'Applicants', 'Qualified', 'Hired'], x.jobs.map((j: any) => [j.title + (j.location ? `, ${j.location}` : '') + (j.status === 'open' ? '' : j.status === 'filled' ? ' (filled)' : ' (closed)'),
            fmt(j.n), fmt(j.qualified), fmt(j.won)]), [CW * 0.58, CW * 0.14, CW * 0.14, CW * 0.14]);
        }
      } else if (s === 'social') {
        const bio = d.bio;
        if (bio?.total > 0) {
          doc.para(`Link-in-bio page: ${fmt(bio.total)} click${Number(bio.total) === 1 ? '' : 's'} in this period${bio.top?.length ? `, most on ${bio.top.slice(0, 3).map((t: any) => `“${t.label || 'a link'}” (${fmt(t.n)})`).join(', ')}` : ''}.`, { size: 10 });
        }
        const jp = d.jobPages;
        if (jp?.length) {
          const SRC: Record<string, string> = { facebook: 'Facebook', instagram: 'Instagram', linkedin: 'LinkedIn', google: 'Google', x: 'X', tiktok: 'TikTok', threads: 'Threads', bluesky: 'Bluesky',
            pinterest: 'Pinterest', youtube: 'YouTube', indeed: 'Indeed', search: 'Other search', bio: 'Link-in-bio page', other: 'Other sites', shared: 'Shared by visitors', jobfeed: 'Job boards', direct: 'Direct' };
          doc.para('Job pages: visits to each job’s page and clicks on its Apply button in this period, with where visitors came from.', { size: 10 });
          doc.table(['Job', 'Views', 'Apply clicks', 'Top sources'], jp.map((j: any) => [j.title + (j.location ? `, ${j.location}` : '') + (j.status === 'open' ? '' : j.status === 'filled' ? ' (filled)' : ' (closed)'),
            fmt(j.n), fmt(j.applies), (j.sources ?? []).map((s: any) => `${SRC[s.source] ?? s.source} ${fmt(s.n)}`).join(', ') || '—']), [CW * 0.4, CW * 0.12, CW * 0.14, CW * 0.34]);
        }
        const rp = d.replies;
        if (rp?.total > 0) {
          doc.para(`Comments on posts: ${fmt(rp.total)} in this period, ${fmt(rp.answered)} answered (${Math.round(Number(rp.answered) / Number(rp.total) * 100)}%)` +
            `${rp.medianMinutes != null ? `; replies typically went out within ${duration(Number(rp.medianMinutes))}` : ''}.`, { size: 10 });
        }
        if (!x?.length) { none('No posts were published in this period.'); continue; }
        const sum = (k: string) => x.reduce((a: number, p: any) => a + Number(p[k] ?? 0), 0);
        const counted = x.some((p: any) => p.likes != null || p.comments != null);
        doc.kpis([{ label: 'Posts published', value: fmt(x.length) }, ...(counted ? [{ label: 'Likes', value: fmt(sum('likes')) }, { label: 'Comments', value: fmt(sum('comments')) }, { label: 'Shares', value: fmt(sum('shares')) }]
          : [{ label: 'On Facebook', value: fmt(x.filter((p: any) => p.networks.includes('facebook')).length) }, { label: 'On Instagram', value: fmt(x.filter((p: any) => p.networks.includes('instagram')).length) }])]);
        const top = counted ? [...x].sort((a: any, b: any) => (Number(b.likes ?? 0) + Number(b.comments ?? 0) * 2 + Number(b.shares ?? 0) * 3) - (Number(a.likes ?? 0) + Number(a.comments ?? 0) * 2 + Number(a.shares ?? 0) * 3)) : x;
        doc.table(counted ? ['Post', 'Date', 'Likes', 'Comments'] : ['Post', 'Date'], top.slice(0, 15).map((p: any) => [p.message || '(image)', String(p.at).slice(0, 10), ...(counted ? [fmt(Number(p.likes ?? 0)), fmt(Number(p.comments ?? 0))] : [])]),
          counted ? [CW * 0.58, CW * 0.16, CW * 0.13, CW * 0.13] : [CW * 0.8, CW * 0.2]);
      } else if (s === 'alerts') {
        if (!x?.length) { none('Nothing notable changed in this period.'); continue; }
        doc.table(['What changed', 'Date'], x.map((a: any) => [`${a.good === true ? '▲ ' : a.good === false ? '▼ ' : ''}${a.title}`, String(a.at).slice(0, 10)]), [CW * 0.82, CW * 0.18]);
      }
    }
    doc.ensure(40); doc.y += 10;
    doc.para(`Prepared by ${b.agency}.`, { size: 8, color: '#888888' });
    return doc.pdf.bytes();
  }

  const brandOf = (clientId: string) => q<{ agencyId: string; agency: string; color: string; replyTo: string | null; client: string; domain: string | null } | null>(
    `SELECT json_build_object('agencyId', a.id, 'agency', a.name, 'color', a.brand_color, 'replyTo', a.email_sender, 'client', c.name, 'domain', regexp_replace(lower(c.domain), '^www\\.', ''))
     FROM clients c JOIN agencies a ON a.id = c.agency_id WHERE c.id = :'c'::uuid;`, { c: clientId });
  const cleanSections = (x: unknown[]) => { const s = SECTIONS.filter(k => x.map(String).includes(k)); if (!s.length) throw new AuthError(400, 'Choose at least one section'); return s as string[]; };

  /** Makes and stores a report; returns its id. */
  async function build(clientId: string, actor: string, o2: { sections: string[]; period: { start: string; end: string; label: string }; note: string; scheduleId?: string | null; title?: string }) {
    const b = brandOf(clientId); if (!b) throw new AuthError(404, 'Not found');
    const data = await gather(clientId, o2.sections, o2.period);
    const pdf = render({ agency: b.agency, color: b.color, client: b.client, domain: b.domain, period: o2.period, note: o2.note, sections: o2.sections }, data);
    const title = o2.title ?? `${b.client} report: ${o2.period.label}`;
    // The PDF goes in the SQL text (psql variables are command-line arguments, limited to 128 KB each on Linux); base64 has no quotes.
    const b64 = pdf.toString('base64');
    if (!/^[A-Za-z0-9+/=]*$/.test(b64)) throw new Error('bad base64');
    return q<{ id: string }>(`INSERT INTO reports (agency_id, client_id, schedule_id, title, period_start, period_end, sections, pdf, created_by)
      VALUES (:'a'::uuid, :'c'::uuid, nullif(:'sch', '')::uuid, :'t', :'s'::date, :'e'::date, :'sec'::text[], decode('${b64}', 'base64'), :'by') RETURNING json_build_object('id', id);`,
      { a: b.agencyId, c: clientId, sch: o2.scheduleId ?? '', t: title.slice(0, 300), s: o2.period.start, e: o2.period.end, sec: `{${o2.sections.join(',')}}`, by: actor });
  }
  async function deliver(reportId: string, recipients: string[], actor: string, note: string) {
    const r = q<{ title: string; clientId: string; pdf: string } | null>(`SELECT json_build_object('title', title, 'clientId', client_id, 'pdf', encode(pdf, 'base64')) FROM reports WHERE id = :'r'::uuid;`, { r: reportId });
    if (!r) throw new AuthError(404, 'Not found');
    if (!o.mailer.enabled) throw new AuthError(409, 'Email isn’t set up on this server yet. Download the PDF and send it yourself.');
    const b = brandOf(r.clientId)!;
    const html = `<div style="font-family:system-ui,sans-serif;max-width:600px"><p>${(note.trim() || `Here is ${b.client}’s report.`).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`).replace(/\n/g, '<br>')}</p><p style="color:#666">The report is attached as a PDF.</p><p style="color:#888;font-size:12px">${b.agency.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)}</p></div>`;
    let sent = 0;
    for (const to of recipients) {
      let status = 'sent', error = '';
      try { await o.mailer.send({ to, subject: r.title, text: `${note.trim() || `Here is ${b.client}’s report.`}\n\nThe report is attached as a PDF.\n\n${b.agency}`, html, fromName: b.agency, replyTo: b.replyTo,
        attachments: [{ name: `${r.title.replace(/[^\w .-]+/g, ' ').trim().slice(0, 80) || 'report'}.pdf`, type: 'application/pdf', data: Buffer.from(r.pdf, 'base64') }] }); sent++; }
      catch (e) { status = 'failed'; error = String((e as Error).message).slice(0, 300); }
      q(`INSERT INTO report_sends (report_id, recipient, sent_by, status, error) VALUES (:'r'::uuid, :'to', :'by', :'st', nullif(:'e', '')); SELECT 'null'::json;`, { r: reportId, to, by: actor, st: status, e: error });
    }
    return { sent, failed: recipients.length - sent };
  }
  const cleanRecipients = (x: unknown[]) => {
    const list = [...new Set(x.map(r => String(r ?? '').trim().toLowerCase()).filter(Boolean))];
    if (list.length > 10) throw new AuthError(400, 'Up to 10 recipients');
    if (list.some(r => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(r) || r.length > 200)) throw new AuthError(400, 'Check the email addresses');
    return list;
  };

  /** Reports edit: make a report now (at most 20 a day per client), optionally emailing it. */
  async function make(m: Member, clientId: string, i: { sections: unknown[]; period: string; note: string; recipients: unknown[] }) {
    need(m, clientId, 'edit');
    const sections = cleanSections(i.sections), recipients = cleanRecipients(i.recipients);
    if (q<number>(`SELECT to_json(count(*)) FROM reports WHERE client_id = :'c'::uuid AND created_at > now() - interval '1 day';`, { c: clientId }) >= 20)
      throw new AuthError(429, 'That’s 20 reports for this client today. Try again tomorrow.');
    const kind = (['last_month', 'last_7', 'last_30'].includes(i.period) ? i.period : 'last_30') as 'last_month' | 'last_7' | 'last_30';
    const r = await build(clientId, m.email, { sections, period: periodFor(kind, now()), note: i.note.slice(0, 2000) });
    const out = recipients.length ? await deliver(r.id, recipients, m.email, i.note) : { sent: 0, failed: 0 };
    return { id: r.id, ...out };
  }
  async function send(m: Member, reportId: string, recipientsIn: unknown[], note: string) {
    const c = as<string | null>(m, `SELECT to_json(client_id) FROM reports WHERE id = :'r'::uuid;`, { r: reportId });
    if (!c) throw new AuthError(404, 'Not found');
    need(m, c, 'edit');
    const recipients = cleanRecipients(recipientsIn);
    if (!recipients.length) throw new AuthError(400, 'Enter at least one email address');
    return deliver(reportId, recipients, m.email, note.slice(0, 2000));
  }
  /** Reports view: the PDF. */
  function download(m: Member, reportId: string): { title: string; pdf: Buffer } {
    const c = as<string | null>(m, `SELECT to_json(client_id) FROM reports WHERE id = :'r'::uuid;`, { r: reportId });
    if (!c) throw new AuthError(404, 'Not found');
    need(m, c, 'view');
    const r = q<{ title: string; pdf: string }>(`SELECT json_build_object('title', title, 'pdf', encode(pdf, 'base64')) FROM reports WHERE id = :'r'::uuid;`, { r: reportId });
    return { title: r.title, pdf: Buffer.from(r.pdf, 'base64') };
  }

  function saveSchedule(m: Member, clientId: string, i: { id?: string; name: string; sections: unknown[]; frequency: string; recipients: unknown[]; note: string; active: boolean }) {
    need(m, clientId, 'edit');
    const sections = cleanSections(i.sections), recipients = cleanRecipients(i.recipients), frequency = i.frequency === 'weekly' ? 'weekly' : 'monthly';
    const vars = { actor: m.email, c: clientId, i: i.id ?? '', n: (i.name.trim() || (frequency === 'weekly' ? 'Weekly report' : 'Monthly report')).slice(0, 120), sec: `{${sections.join(',')}}`, f: frequency,
      r: `{${recipients.join(',')}}`, note: i.note.slice(0, 2000), a: String(i.active !== false), next: nextRun(frequency, now()).toISOString() };
    if (i.id && !as<boolean>(m, `SELECT to_json(EXISTS (SELECT 1 FROM report_schedules WHERE id = :'i'::uuid AND client_id = :'c'::uuid));`, { i: i.id, c: clientId })) throw new AuthError(404, 'Not found');
    try {
      return q<{ id: string }>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
        ${i.id ? `UPDATE report_schedules SET name = :'n', sections = :'sec'::text[], frequency = :'f', recipients = :'r'::text[], note = :'note', active = :'a'::boolean,
            next_run_at = CASE WHEN frequency <> :'f' OR NOT active THEN :'next'::timestamptz ELSE next_run_at END, updated_by = :'actor', updated_at = now()
          WHERE id = :'i'::uuid RETURNING json_build_object('id', id);`
        : `INSERT INTO report_schedules (agency_id, client_id, name, sections, frequency, recipients, note, active, next_run_at, created_by, updated_by)
          SELECT agency_id, id, :'n', :'sec'::text[], :'f', :'r'::text[], :'note', :'a'::boolean, :'next'::timestamptz, :'actor', :'actor' FROM clients WHERE id = :'c'::uuid RETURNING json_build_object('id', id);`}
        COMMIT;`, vars);
    } catch (e) {
      if (/up to 5 report schedules/.test(String((e as { stderr?: string }).stderr ?? ''))) throw new AuthError(400, 'A client can have up to 5 report schedules. Turn one off first.');
      throw new AuthError(400, 'Check the schedule and try again');
    }
  }

  /** The hourly job: schedules that are due (agency active and may act); each makes one report and emails it. */
  async function runDue(): Promise<number> {
    const due = q<{ id: string; clientId: string; sections: string[]; frequency: 'weekly' | 'monthly'; recipients: string[]; note: string; name: string }[]>(`SELECT coalesce(json_agg(json_build_object('id', s.id, 'clientId', s.client_id,
        'sections', s.sections, 'frequency', s.frequency, 'recipients', s.recipients, 'note', s.note, 'name', s.name)), '[]')
      FROM report_schedules s JOIN clients c ON c.id = s.client_id JOIN agencies a ON a.id = c.agency_id
      WHERE s.active AND s.next_run_at <= :'now'::timestamptz AND c.archived_at IS NULL AND a.status = 'active' AND agency_may_act(a.id);`, { now: now().toISOString() });
    for (const s of due.slice(0, 20)) {
      // Move the schedule on first, so a failure can't send the same report over and over.
      q(`BEGIN; SELECT set_config('app.actor', 'system:reports', true) \\g /dev/null
         UPDATE report_schedules SET next_run_at = :'next'::timestamptz WHERE id = :'i'::uuid; SELECT 'null'::json; COMMIT;`, { i: s.id, next: nextRun(s.frequency, now()).toISOString() });
      try {
        const r = await build(s.clientId, 'system:reports', { sections: s.sections, period: periodFor(s.frequency === 'weekly' ? 'last_7' : 'last_month', now()), note: s.note, scheduleId: s.id });
        if (s.recipients.length && o.mailer.enabled) await deliver(r.id, s.recipients, 'system:reports', s.note);
      } catch (e) { console.error(e); }
    }
    return Math.min(due.length, 20);
  }

  function overview(m: Member, clientId: string) {
    need(m, clientId, 'view');
    return as<Record<string, unknown>>(m, `SELECT json_build_object(
      'edit', current_can('reports', 'edit'), 'mail', :'mail'::boolean, 'sections', :'sections'::jsonb,
      'schedules', (SELECT coalesce(json_agg(json_build_object('id', id, 'name', name, 'sections', sections, 'frequency', frequency, 'recipients', recipients, 'note', note, 'active', active, 'nextRunAt', next_run_at)
                     ORDER BY active DESC, name), '[]') FROM report_schedules WHERE client_id = :'c'::uuid),
      'reports', (SELECT coalesce(json_agg(json_build_object('id', r.id, 'title', r.title, 'start', r.period_start, 'end', r.period_end, 'by', r.created_by, 'at', r.created_at,
                     'sends', (SELECT coalesce(json_agg(json_build_object('to', recipient, 'status', status, 'at', sent_at) ORDER BY sent_at), '[]') FROM report_sends x WHERE x.report_id = r.id))
                   ORDER BY r.created_at DESC), '[]') FROM (SELECT id, title, period_start, period_end, created_by, created_at FROM reports WHERE client_id = :'c'::uuid ORDER BY created_at DESC LIMIT 50) r));`,
      { c: clientId, mail: String(o.mailer.enabled), sections: JSON.stringify(SECTIONS.map(k => ({ key: k, name: SECTION_NAMES[k] }))) });
  }

  return { gather, render, make, send, download, saveSchedule, runDue, overview };
}
export type Reports = ReturnType<typeof createReports>;
