// SERP volatility (044, Semrush Sensor parity): how much Google's top 10 moved from one day to the next for the
// keywords Ordix tracks. Free: the daily rank check already reads each keyword's results page, and since 044 keeps its
// top 10 organic pages (`keyword_ranks.top10`). A keyword's change is 0 (same pages in the same order) to 10 (a
// completely different top 10); a day's score is the average over keywords checked that day and within 2 days before.
// Shown per client (its tracked keywords, with the keywords that moved most) and, for people not limited to one
// client, across all the agency's tracked keywords. Bands as Semrush's: under 2 low, under 5 normal, under 8 high,
// 8 and up very high.
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';

type Member = SignedIn & { workspace: Workspace };
type Row = { id: string; keyword: string; day: string; position: number | null; top10: string[] };
const DAYS = 30;

/** A result page as a comparable key: host without www, path without trailing slash, no query. */
export const pageKey = (u: string) => { try { const x = new URL(u); return x.hostname.toLowerCase().replace(/^www\./, '') + (x.pathname.replace(/\/+$/, '') || ''); } catch { return ''; } };
/** The top 10 organic pages of a results page (DataForSEO SERP advanced items), in order. */
export function topPages(items: any[]): string[] {
  const out: string[] = [];
  for (const x of [...(Array.isArray(items) ? items : [])].filter(x => x?.type === 'organic').sort((a, b) => (a.rank_group ?? 0) - (b.rank_group ?? 0))) {
    const k = pageKey(String(x.url ?? ''));
    if (k && !out.includes(k)) out.push(k);
    if (out.length === 10) break;
  }
  return out;
}
/** 0 to 10: how far the pages moved between two top 10s (a page missing from one counts as 11th there). */
export function serpChange(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const pos = (l: string[], p: string) => { const i = l.indexOf(p); return i < 0 ? 11 : i + 1; };
  let moved = 0;
  for (const p of new Set([...a, ...b])) moved += Math.abs(pos(a, p) - pos(b, p));
  return Math.round(Math.min(10, moved / 110 * 10) * 10) / 10;   // 110: two top 10s with no page in common
}
export const band = (s: number | null) => s === null ? null : s < 2 ? 'low' : s < 5 ? 'normal' : s < 8 ? 'high' : 'very high';

/** Day-over-day changes per keyword (the check before, within 2 days), and the daily averages. */
export function daily(rows: Row[]) {
  const byKw = new Map<string, Row[]>();
  for (const r of rows) if (r.top10?.length) (byKw.get(r.id) ?? byKw.set(r.id, []).get(r.id)!).push(r);
  const changes: { id: string; keyword: string; day: string; score: number; position: number | null; was: number | null; entered: string[]; left: string[] }[] = [];
  for (const list of byKw.values()) {
    list.sort((a, b) => a.day.localeCompare(b.day));
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1], b = list[i];
      if ((Date.parse(b.day) - Date.parse(a.day)) / 864e5 > 2) continue;
      changes.push({ id: b.id, keyword: b.keyword, day: b.day, score: serpChange(a.top10, b.top10), position: b.position, was: a.position,
        entered: b.top10.filter(p => !a.top10.includes(p)), left: a.top10.filter(p => !b.top10.includes(p)) });
    }
  }
  const days = new Map<string, number[]>();
  for (const c of changes) (days.get(c.day) ?? days.set(c.day, []).get(c.day)!).push(c.score);
  const series = [...days.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([day, l]) => { const score = Math.round(l.reduce((s, x) => s + x, 0) / l.length * 10) / 10; return { day, score, band: band(score), keywords: l.length }; });
  return { changes, series };
}

export function createVolatility(o: { db: DbConfig }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const rows = (where: string, vars: Record<string, string>) => q<Row[]>(`SELECT coalesce(json_agg(json_build_object('id', t.id, 'keyword', t.keyword, 'day', r.checked_on, 'position', r.position, 'top10', r.top10)), '[]')
    FROM keyword_ranks r JOIN tracked_keywords t ON t.id = r.tracked_id JOIN clients c ON c.id = t.client_id
    WHERE ${where} AND r.top10 IS NOT NULL AND r.checked_on > current_date - ${DAYS + 3};`, vars);

  function overview(m: Member, clientId: string) {
    const a = as<{ ok: boolean; agencyWide: boolean }>(m, `SELECT json_build_object('ok', can_reach_client(:'c'::uuid) AND current_can('seo', 'view'), 'agencyWide', current_client_id() IS NULL);`, { c: clientId });
    if (!a.ok) throw new AuthError(403, 'Your role doesn’t include SEO for this client');
    const cut = new Date(Date.now() - DAYS * 864e5).toISOString().slice(0, 10);
    const mine = daily(rows(`t.client_id = :'c'::uuid`, { c: clientId }));
    const series = mine.series.filter(s => s.day > cut), latest = series.at(-1) ?? null;
    const moved = latest ? mine.changes.filter(c => c.day === latest.day && c.score > 0).sort((x, y) => y.score - x.score).slice(0, 15) : [];
    let agency: { series: typeof series; latest: (typeof series)[number] | null } | null = null;
    if (a.agencyWide) {
      const all = daily(rows(`c.agency_id = (SELECT agency_id FROM clients WHERE id = :'c'::uuid) AND c.archived_at IS NULL`, { c: clientId })).series.filter(s => s.day > cut);
      agency = { series: all, latest: all.at(-1) ?? null };
    }
    return { series, latest, moved, agency, average: series.length ? Math.round(series.reduce((s, x) => s + x.score, 0) / series.length * 10) / 10 : null };
  }
  return { overview };
}
export type Volatility = ReturnType<typeof createVolatility>;
