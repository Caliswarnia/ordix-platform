// Portfolios (039, Ahrefs parity): named groups of up to 200 domains or pages per client, tracked together over time.
// A refresh takes the five bulk metrics for every site (batch.ts `bulkMetrics`, the agency's DataForSEO account) and
// keeps them as a snapshot with combined totals; the portfolio shows each site against the snapshot before and the
// totals' history. Creating or editing one costs nothing; "Refresh now" is once a day per portfolio, and portfolios
// that have been refreshed at least once refresh weekly on their own (unless weekly is off). At most 10 per client.
import { query, asMember, type DbConfig } from './db.ts';
import { pullGate } from './budget.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import { parseTargets, bulkMetrics, type BatchRow } from './batch.ts';
import { bare } from './marketdata.ts';

type Member = SignedIn & { workspace: Workspace };
export const MAX_SITES = 200, MAX_PORTFOLIOS = 10;
export interface Totals { sites: number; traffic: number; keywords: number; paidTraffic: number; backlinks: number; refDomains: number; avgRank: number | null }

/** Combined numbers for a snapshot. Referring domains are summed per site (a domain linking to two sites counts twice). */
export function totalsOf(rows: BatchRow[]): Totals {
  const sum = (k: keyof BatchRow) => rows.reduce((a, r) => a + (typeof r[k] === 'number' ? r[k] as number : 0), 0);
  const ranks = rows.map(r => r.rank).filter((x): x is number => typeof x === 'number');
  return { sites: rows.length, traffic: sum('traffic'), keywords: sum('keywords'), paidTraffic: sum('paidTraffic'), backlinks: sum('backlinks'), refDomains: sum('refDomains'),
    avgRank: ranks.length ? Math.round(ranks.reduce((a, b) => a + b, 0) / ranks.length) : null };
}

export function createPortfolios(o: { db: DbConfig; secrets: SecretStore; fetchFn?: typeof fetch }) {
  const f = o.fetchFn ?? fetch;
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('competitors', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include Competitors for this client' : 'Your role doesn’t allow this');
  };
  const credRef = (clientId: string) => q<string | null>(`SELECT to_json(k.secret_ref) FROM clients c JOIN agency_api_keys k ON k.agency_id = c.agency_id AND k.provider = 'dataforseo' WHERE c.id = :'c'::uuid;`, { c: clientId });
  const owned = (m: Member, id: string) => {
    const p = /^[0-9a-f-]{36}$/.test(id) ? as<{ clientId: string; archived: boolean } | null>(m, `SELECT json_build_object('clientId', client_id, 'archived', archived_at IS NOT NULL) FROM portfolios WHERE id = :'i'::uuid;`, { i: id }) : null;
    if (!p) throw new AuthError(404, 'Portfolio not found');
    return p;
  };
  const cleanName = (v: unknown) => String(v ?? '').replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 120);
  const sites = (text: unknown) => {
    const { targets, invalid } = parseTargets(String(text ?? ''));
    if (!targets.length) throw new AuthError(400, 'Add domains or page addresses, one per line');
    if (targets.length > MAX_SITES) throw new AuthError(400, `Up to ${MAX_SITES} sites in a portfolio (that’s ${targets.length})`);
    return { targets, invalid };
  };

  function list(m: Member, clientId: string) {
    need(m, clientId, 'view');
    const d = as<Record<string, any>>(m, `SELECT json_build_object('edit', current_can('competitors', 'edit'),
      'portfolios', (SELECT coalesce(json_agg(json_build_object('id', p.id, 'name', p.name, 'count', jsonb_array_length(p.targets), 'weekly', p.weekly,
          'last', (SELECT json_build_object('at', s.at, 'totals', s.totals) FROM portfolio_snapshots s WHERE s.portfolio_id = p.id ORDER BY s.at DESC LIMIT 1),
          'prev', (SELECT s.totals FROM portfolio_snapshots s WHERE s.portfolio_id = p.id ORDER BY s.at DESC OFFSET 1 LIMIT 1)) ORDER BY p.created_at), '[]')
        FROM portfolios p WHERE p.client_id = :'c'::uuid AND p.archived_at IS NULL),
      'domain', (SELECT domain FROM clients WHERE id = :'c'::uuid),
      'rivals', (SELECT coalesce(json_agg(domain ORDER BY created_at), '[]') FROM client_competitors WHERE client_id = :'c'::uuid AND status = 'confirmed'));`, { c: clientId });
    return { ...d, domain: d.domain ? bare(d.domain) : null, connected: !!credRef(clientId), max: MAX_PORTFOLIOS, maxSites: MAX_SITES };
  }

  function create(m: Member, clientId: string, b: { name?: unknown; text?: unknown; weekly?: unknown }) {
    need(m, clientId, 'edit');
    const name = cleanName(b.name);
    if (!name) throw new AuthError(400, 'Name the portfolio');
    const { targets, invalid } = sites(b.text);
    if (q<number>(`SELECT to_json(count(*)) FROM portfolios WHERE client_id = :'c'::uuid AND archived_at IS NULL;`, { c: clientId }) >= MAX_PORTFOLIOS)
      throw new AuthError(409, `A client can have ${MAX_PORTFOLIOS} portfolios. Archive one first.`);
    const id = q<string>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO portfolios (agency_id, client_id, name, targets, weekly, created_by, updated_by) SELECT agency_id, id, :'n', :'t'::jsonb, :'w'::boolean, :'actor', :'actor'
        FROM clients WHERE id = :'c'::uuid RETURNING to_json(id); COMMIT;`, { actor: m.email, c: clientId, n: name, t: JSON.stringify(targets), w: String(b.weekly !== false) });
    return { id, sites: targets.length, invalid: invalid.slice(0, 20) };
  }

  function update(m: Member, id: string, b: { name?: unknown; text?: unknown; weekly?: unknown; archive?: unknown }) {
    const p = owned(m, id);
    need(m, p.clientId, 'edit');
    if (p.archived) throw new AuthError(409, 'That portfolio is archived');
    if (b.archive === true) {
      q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
         UPDATE portfolios SET archived_at = now(), updated_by = :'actor', updated_at = now() WHERE id = :'i'::uuid; SELECT 'null'::json; COMMIT;`, { actor: m.email, i: id });
      return { archived: true };
    }
    const name = b.name === undefined ? null : cleanName(b.name);
    if (name === '') throw new AuthError(400, 'Name the portfolio');
    const t = b.text === undefined ? null : sites(b.text);
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       UPDATE portfolios SET name = coalesce(nullif(:'n', ''), name), targets = coalesce(nullif(:'t', '')::jsonb, targets),
         weekly = coalesce(nullif(:'w', '')::boolean, weekly), updated_by = :'actor', updated_at = now() WHERE id = :'i'::uuid; SELECT 'null'::json; COMMIT;`,
      { actor: m.email, i: id, n: name ?? '', t: t ? JSON.stringify(t.targets) : '', w: typeof b.weekly === 'boolean' ? String(b.weekly) : '' });
    return { ok: true, sites: t?.targets.length, invalid: t?.invalid.slice(0, 20) };
  }

  function get(m: Member, id: string) {
    const p = owned(m, id);
    need(m, p.clientId, 'view');
    const d = as<Record<string, any>>(m, `SELECT json_build_object('id', p.id, 'clientId', p.client_id, 'name', p.name, 'targets', p.targets, 'weekly', p.weekly, 'archived', p.archived_at IS NOT NULL,
      'createdBy', p.created_by, 'edit', current_can('competitors', 'edit'),
      'snapshots', (SELECT coalesce(json_agg(json_build_object('at', at, 'totals', totals, 'cost', cost_usd, 'by', taken_by) ORDER BY at), '[]')
                    FROM (SELECT * FROM portfolio_snapshots WHERE portfolio_id = p.id ORDER BY at DESC LIMIT 52) x),
      'rows', (SELECT rows FROM portfolio_snapshots WHERE portfolio_id = p.id ORDER BY at DESC LIMIT 1),
      'prevRows', (SELECT rows FROM portfolio_snapshots WHERE portfolio_id = p.id ORDER BY at DESC OFFSET 1 LIMIT 1),
      'today', EXISTS (SELECT 1 FROM portfolio_snapshots WHERE portfolio_id = p.id AND taken_by NOT LIKE 'system:%' AND at > now() - interval '1 day'))
      FROM portfolios p WHERE p.id = :'i'::uuid;`, { i: id });
    const prev = new Map(((d.prevRows ?? []) as BatchRow[]).map(r => [r.target, r]));
    const rows = ((d.rows ?? []) as BatchRow[]).map(r => ({ ...r, prev: prev.get(r.target) ? { rank: prev.get(r.target)!.rank, traffic: prev.get(r.target)!.traffic, refDomains: prev.get(r.target)!.refDomains } : null }));
    delete d.prevRows;
    return { ...d, rows, connected: !!credRef(p.clientId) };
  }

  async function snapshot(id: string, actor: string) {
    const p = q<{ clientId: string; targets: { target: string; type: 'domain' | 'page' }[] }>(`SELECT json_build_object('clientId', client_id, 'targets', targets) FROM portfolios WHERE id = :'i'::uuid;`, { i: id });
    const ref = credRef(p.clientId);
    if (!ref) throw new AuthError(409, 'Add the agency’s DataForSEO API login first (Competitors tab, owner only)');
    const record = (cost: number, result: object, error = '') => q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO market_data_pulls (agency_id, client_id, kind, pulled_by, cost_usd, result, error)
         SELECT agency_id, id, 'portfolio', :'actor', :'cost'::numeric, :'r'::jsonb, nullif(:'e', '') FROM clients WHERE id = :'c'::uuid; SELECT 'null'::json; COMMIT;`,
      { actor, c: p.clientId, cost: cost.toFixed(4), r: JSON.stringify(result), e: error });
    let rows: BatchRow[], cost: number;
    try { ({ rows, cost } = await bulkMetrics(f, o.secrets.get(ref), p.targets)); }
    catch (e) {
      const msg = e instanceof AuthError ? e.message : 'DataForSEO couldn’t do that';
      record((e as { cost?: number }).cost ?? 0, { portfolio: id }, msg);
      throw e instanceof AuthError ? e : new AuthError(502, msg);
    }
    const totals = totalsOf(rows);
    q(`INSERT INTO portfolio_snapshots (portfolio_id, agency_id, client_id, rows, totals, cost_usd, taken_by) SELECT p.id, p.agency_id, p.client_id, :'r'::jsonb, :'t'::jsonb, :'cost'::numeric, :'by'
       FROM portfolios p WHERE p.id = :'i'::uuid; SELECT 'null'::json;`, { i: id, r: JSON.stringify(rows), t: JSON.stringify(totals), cost: cost.toFixed(4), by: actor });
    record(cost, { portfolio: id, sites: rows.length });
    return { totals, cost: Math.round(cost * 10000) / 10000 };
  }

  /** Competitors edit, once a day per portfolio. */
  async function refresh(m: Member, id: string) {
    const p = owned(m, id);
    need(m, p.clientId, 'edit');
    if (p.archived) throw new AuthError(409, 'That portfolio is archived');
    pullGate(o.db, p.clientId, { daily: () => { if (q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM portfolio_snapshots WHERE portfolio_id = :'i'::uuid AND taken_by NOT LIKE 'system:%' AND at > now() - interval '1 day'));`, { i: id }))
      throw new AuthError(429, 'Refreshed by hand in the last day. Try again tomorrow.'); }, last: () => q<string | null>(`SELECT to_json(max(at)) FROM portfolio_snapshots WHERE portfolio_id = :'i'::uuid;`, { i: id }) });
    return snapshot(id, m.email);
  }

  /** Hourly: portfolios refreshed at least once, weekly on, whose last snapshot is a week old. */
  async function runWeekly() {
    const due = q<string[]>(`SELECT coalesce(json_agg(p.id), '[]') FROM portfolios p JOIN clients c ON c.id = p.client_id JOIN agencies a ON a.id = c.agency_id
      WHERE p.archived_at IS NULL AND p.weekly AND c.archived_at IS NULL AND a.status = 'active'
        AND (SELECT max(at) FROM portfolio_snapshots s WHERE s.portfolio_id = p.id) < now() - interval '7 days';`);
    let done = 0;
    for (const id of due) { try { await snapshot(id, 'system:portfolios'); done++; } catch (e) { if (!(e instanceof AuthError)) console.error(e); } }
    return done;
  }

  return { list, create, update, get, refresh, runWeekly };
}
export type Portfolios = ReturnType<typeof createPortfolios>;
