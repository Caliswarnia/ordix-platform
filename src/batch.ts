// Batch Analysis (033, Ahrefs parity): metrics for a pasted list of up to 2,000 domains or page URLs, from the
// agency's own DataForSEO account, 1,000 targets per request: authority (Backlinks bulk_ranks, 0-1000), backlinks,
// referring domains and main domains, spam score (0-100), and estimated monthly organic and paid visits with keyword
// counts (DataForSEO Labs bulk_traffic_estimation, Google US, English). About ten requests at most per batch.
// Competitors edit runs a batch (at most 5 a day per client); Competitors view sees past batches and downloads CSV.
import { query, asMember, type DbConfig } from './db.ts';
import { pullGate } from './budget.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import { dataForSeo } from './marketdata.ts';

type Member = SignedIn & { workspace: Workspace };
const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const MAX_TARGETS = 2000;
const PER_DAY = 5;
export interface BatchRow { target: string; type: 'domain' | 'page'; rank: number | null; backlinks: number | null; refDomains: number | null; refMainDomains: number | null;
  spam: number | null; traffic: number | null; keywords: number | null; paidTraffic: number | null; paidKeywords: number | null }

/** Domains (no www) and page URLs from pasted text, one per line or separated by commas or spaces; duplicates and junk dropped. */
export function parseTargets(input: string): { targets: { target: string; type: 'domain' | 'page' }[]; invalid: string[] } {
  const seen = new Set<string>(), targets: { target: string; type: 'domain' | 'page' }[] = [], invalid: string[] = [];
  for (const raw of String(input ?? '').split(/[\s,;]+/).map(s => s.trim()).filter(Boolean)) {
    let t = '', type: 'domain' | 'page' = 'domain';
    if (/^https?:\/\//i.test(raw)) {
      try {
        const u = new URL(raw), host = u.hostname.toLowerCase().replace(/^www\./, '');
        if (!DOMAIN.test(host) || u.username || u.password || u.port) throw new Error();
        if ((u.pathname === '/' || u.pathname === '') && !u.search) t = host;
        else { t = `${u.protocol}//${u.hostname.toLowerCase()}${u.pathname}${u.search}`; type = 'page'; }
      } catch { invalid.push(raw.slice(0, 100)); continue; }
    } else {
      t = raw.toLowerCase().replace(/^www\./, '').replace(/\/+$/, '');
      if (!DOMAIN.test(t)) { invalid.push(raw.slice(0, 100)); continue; }
    }
    if (t.length > 1000 || seen.has(t)) continue;
    seen.add(t); targets.push({ target: t, type });
  }
  return { targets, invalid };
}

/** A CSV cell: quoted, and text a spreadsheet would run as a formula is prefixed with an apostrophe. */
export const csvCell = (v: unknown) => { const s = v === null || v === undefined ? '' : String(v); return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`; };

const num = (v: unknown) => { const x = Number(v); return v === null || v === undefined || !Number.isFinite(x) ? null : Math.round(x); };
/** The five bulk metrics for up to 2,000 targets, 1,000 per request. A failure is thrown with `cost` (what was charged) on it. */
export async function bulkMetrics(f: typeof fetch, cred: string, targets: { target: string; type: 'domain' | 'page' }[]): Promise<{ rows: BatchRow[]; cost: number }> {
  const by = new Map<string, BatchRow>(targets.map(t => [t.target, { target: t.target, type: t.type, rank: null, backlinks: null, refDomains: null, refMainDomains: null, spam: null,
    traffic: null, keywords: null, paidTraffic: null, paidKeywords: null }]));
  const find = (t: unknown) => { const k = String(t ?? '').toLowerCase(); return by.get(k) ?? by.get(k.replace(/^www\./, '')) ?? [...by.values()].find(r => r.target.toLowerCase() === k); };
  let cost = 0;
  try {
    for (let s = 0; s < targets.length; s += 1000) {
      const chunk = targets.slice(s, s + 1000).map(t => t.target);
      const calls = await Promise.allSettled([
        dataForSeo(f, cred, 'POST', '/backlinks/bulk_ranks/live', { targets: chunk, rank_scale: 'one_thousand' }),
        dataForSeo(f, cred, 'POST', '/backlinks/bulk_backlinks/live', { targets: chunk }),
        dataForSeo(f, cred, 'POST', '/backlinks/bulk_referring_domains/live', { targets: chunk }),
        dataForSeo(f, cred, 'POST', '/backlinks/bulk_spam_score/live', { targets: chunk }),
        dataForSeo(f, cred, 'POST', '/dataforseo_labs/google/bulk_traffic_estimation/live', { targets: chunk, location_code: 2840, language_code: 'en', item_types: ['organic', 'paid'] })]);
      for (const c of calls) if (c.status === 'fulfilled') cost += c.value.cost;
      const bad = calls.find(c => c.status === 'rejected') as PromiseRejectedResult | undefined;
      if (bad) throw bad.reason;
      const items = (k: number) => ((calls[k] as PromiseFulfilledResult<{ result: any }>).value.result?.items ?? []) as any[];
      for (const it of items(0)) { const r = find(it.target); if (r) r.rank = num(it.rank); }
      for (const it of items(1)) { const r = find(it.target); if (r) r.backlinks = num(it.backlinks); }
      for (const it of items(2)) { const r = find(it.target); if (r) { r.refDomains = num(it.referring_domains); r.refMainDomains = num(it.referring_main_domains); } }
      for (const it of items(3)) { const r = find(it.target); if (r) r.spam = num(it.spam_score); }
      for (const it of items(4)) { const r = find(it.target); if (r) { const o2 = it.metrics?.organic, p = it.metrics?.paid;
        r.traffic = num(o2?.etv) ?? 0; r.keywords = num(o2?.count) ?? 0; r.paidTraffic = num(p?.etv) ?? 0; r.paidKeywords = num(p?.count) ?? 0; } }
    }
  } catch (e) { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { cost }); }
  return { rows: [...by.values()], cost };
}

export function createBatch(o: { db: DbConfig; secrets: SecretStore; fetchFn?: typeof fetch }) {
  const f = o.fetchFn ?? fetch;
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('competitors', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include Competitors for this client' : 'Your role doesn’t allow this');
  };
  const credRef = (clientId: string) => q<string | null>(`SELECT to_json(k.secret_ref) FROM clients c JOIN agency_api_keys k ON k.agency_id = c.agency_id AND k.provider = 'dataforseo' WHERE c.id = :'c'::uuid;`, { c: clientId });
  const record = (actor: string, clientId: string, cost: number, result: object, error: string | null = null) =>
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO market_data_pulls (agency_id, client_id, kind, pulled_by, cost_usd, result, error)
         SELECT agency_id, id, 'batch', :'actor', :'cost'::numeric, :'r'::jsonb, nullif(:'e', '') FROM clients WHERE id = :'c'::uuid;
       SELECT 'null'::json; COMMIT;`, { actor, c: clientId, cost: cost.toFixed(4), r: JSON.stringify(result), e: error ?? '' });
  async function run(m: Member, clientId: string, i: { name: string; text: string }) {
    need(m, clientId, 'edit');
    const { targets, invalid } = parseTargets(i.text);
    if (!targets.length) throw new AuthError(400, 'Paste domains or page addresses, one per line');
    if (targets.length > MAX_TARGETS) throw new AuthError(400, `Up to ${MAX_TARGETS.toLocaleString('en-US')} at a time (that’s ${targets.length.toLocaleString('en-US')})`);
    const ref = credRef(clientId);
    if (!ref) throw new AuthError(409, 'Add the agency’s DataForSEO API login first (Competitors tab, owner only)');
    pullGate(o.db, clientId, { daily: () => { if (q<number>(`SELECT to_json(count(*)) FROM batch_runs WHERE client_id = :'c'::uuid AND created_at > now() - interval '1 day';`, { c: clientId }) >= PER_DAY)
      throw new AuthError(429, `That’s ${PER_DAY} batches for this client today. Try again tomorrow.`); } });
    const cred = o.secrets.get(ref);
    let rows: BatchRow[], cost = 0;
    try { ({ rows, cost } = await bulkMetrics(f, cred, targets)); }
    catch (e) {
      const msg = e instanceof AuthError ? e.message : 'DataForSEO couldn’t do that';
      record(m.email, clientId, (e as { cost?: number }).cost ?? 0, { targets: targets.length }, msg);
      if (e instanceof AuthError) throw e;
      throw new AuthError(502, msg);
    }
    const name = String(i.name ?? '').replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 120) || `${targets.length} ${targets.length === 1 ? 'target' : 'targets'}`;
    const id = q<string>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO batch_runs (agency_id, client_id, name, targets, rows, cost_usd, created_by) SELECT agency_id, id, :'n', :'t'::int, :'rows'::jsonb, :'cost'::numeric, :'actor' FROM clients WHERE id = :'c'::uuid
      RETURNING to_json(id); COMMIT;`, { actor: m.email, c: clientId, n: name, t: String(rows.length), rows: JSON.stringify(rows), cost: cost.toFixed(4) });
    record(m.email, clientId, cost, { batch: id, targets: rows.length });
    return { id, targets: rows.length, invalid: invalid.slice(0, 20), invalidCount: invalid.length, cost: Math.round(cost * 10000) / 10000 };
  }

  function get(m: Member, batchId: string) {
    const b = as<{ id: string; clientId: string; name: string; targets: number; rows: BatchRow[]; cost: number; by: string; at: string } | null>(m, `SELECT json_build_object('id', id, 'clientId', client_id,
      'name', name, 'targets', targets, 'rows', rows, 'cost', cost_usd, 'by', created_by, 'at', created_at) FROM batch_runs WHERE id = :'i'::uuid;`, { i: batchId });
    if (!b) throw new AuthError(404, 'Not found');
    need(m, b.clientId, 'view');
    return b;
  }
  function csv(m: Member, batchId: string): { name: string; csv: string } {
    const b = get(m, batchId);
    const head = ['Target', 'Type', 'Authority (0-1000)', 'Backlinks', 'Referring domains', 'Referring main domains', 'Spam score', 'Organic traffic / mo', 'Organic keywords', 'Paid traffic / mo', 'Paid keywords'];
    const lines = [head, ...b.rows.map(r => [r.target, r.type, r.rank, r.backlinks, r.refDomains, r.refMainDomains, r.spam, r.traffic, r.keywords, r.paidTraffic, r.paidKeywords])];
    return { name: b.name, csv: '﻿' + lines.map(l => l.map(csvCell).join(',')).join('\r\n') + '\r\n' };
  }
  function overview(m: Member, clientId: string) {
    need(m, clientId, 'view');
    return as<Record<string, unknown>>(m, `SELECT json_build_object('edit', current_can('competitors', 'edit'), 'connected', :'conn'::boolean, 'max', :'max'::int, 'perDay', :'pd'::int,
      'today', (SELECT count(*) FROM batch_runs WHERE client_id = :'c'::uuid AND created_at > now() - interval '1 day'),
      'batches', (SELECT coalesce(json_agg(json_build_object('id', id, 'name', name, 'targets', targets, 'cost', cost_usd, 'by', created_by, 'at', created_at) ORDER BY created_at DESC), '[]')
                  FROM (SELECT id, name, targets, cost_usd, created_by, created_at FROM batch_runs WHERE client_id = :'c'::uuid ORDER BY created_at DESC LIMIT 30) x));`,
      { c: clientId, conn: String(!!credRef(clientId)), max: String(MAX_TARGETS), pd: String(PER_DAY) });
  }
  return { run, get, csv, overview };
}
export type Batch = ReturnType<typeof createBatch>;
