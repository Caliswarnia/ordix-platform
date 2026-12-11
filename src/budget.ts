// DataForSEO budgets (042). The agency owner sets a monthly DataForSEO budget for every client or for one client.
// With an active budget, a client's paid pulls aren't held to the fixed daily limits: they run until this month's
// spend for the client reaches the budget, with a cooldown between refreshes of the same data (the pulls that used to
// be once a day) and a safety ceiling of 500 pulls a day. Without a budget, each module's daily limit applies.
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';

type Member = SignedIn & { workspace: Workspace };
export type Budget = { monthlyUsd: number; cooldownMinutes: number; mode: 'manual' | 'auto'; spent: number; scope: 'client' | 'agency' };
const MAX_PULLS_A_DAY = 500;
const money = (n: number) => `$${n.toFixed(2)}`;

/** The client's active budget (its own, else the agency's) and this month's DataForSEO spend, or null. */
export function budgetFor(db: DbConfig, clientId: string): Budget | null {
  return query<Budget | null>(db, `SELECT json_build_object('monthlyUsd', b.monthly_usd, 'cooldownMinutes', b.cooldown_minutes, 'mode', b.mode, 'scope', CASE WHEN b.client_id IS NULL THEN 'agency' ELSE 'client' END,
      'spent', (SELECT coalesce(sum(cost_usd), 0) FROM market_data_pulls WHERE client_id = c.id AND pulled_at >= date_trunc('month', now())))
    FROM clients c JOIN LATERAL (SELECT * FROM market_budgets b WHERE b.agency_id = c.agency_id AND (b.client_id = c.id OR b.client_id IS NULL) AND b.active
      ORDER BY b.client_id NULLS LAST LIMIT 1) b ON true WHERE c.id = :'c'::uuid;`, { c: clientId });
}

/**
 * Whether a paid pull may run now. Without a budget, `daily` (the module's own daily limit) decides. With one: the
 * budget must have room, and when `last` is given (data that used to be refreshed once a day) the cooldown must have
 * passed since that pull.
 */
export function pullGate(db: DbConfig, clientId: string, o: { daily: () => void; last?: () => string | null }): void {
  const b = budgetFor(db, clientId);
  if (!b) return o.daily();
  if (Number(b.spent) >= Number(b.monthlyUsd))
    throw new AuthError(429, `This month’s DataForSEO budget for this client (${money(Number(b.monthlyUsd))}) is used up. The agency owner can raise it in Competitors → Market data.`);
  if (o.last && b.cooldownMinutes > 0) {
    const at = o.last();
    const wait = at ? Math.ceil(b.cooldownMinutes - (Date.now() - Date.parse(at)) / 60000) : 0;
    if (wait > 0) throw new AuthError(429, `Pulled ${b.cooldownMinutes - wait < 1 ? 'just now' : `${b.cooldownMinutes - wait} min ago`}. Try again in ${wait} min (the budget’s cooldown).`);
  }
  if (query<number>(db, `SELECT to_json(count(*)) FROM market_data_pulls WHERE client_id = :'c'::uuid AND pulled_at > now() - interval '1 day';`, { c: clientId }) >= MAX_PULLS_A_DAY)
    throw new AuthError(429, `That’s ${MAX_PULLS_A_DAY} DataForSEO pulls for this client today, the most allowed. Try again tomorrow.`);
}

/** The newest successful pull of a kind for a client (for `pullGate`'s cooldown). */
export const lastPullAt = (db: DbConfig, clientId: string, kind: string) =>
  query<string | null>(db, `SELECT to_json(max(pulled_at)) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = :'k' AND error IS NULL;`, { c: clientId, k: kind });

export function createBudgets(o: { db: DbConfig }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const ownerAgency = (m: Member) => {
    const r = as<{ owner: boolean; agency: string }>(m, `SELECT json_build_object('owner', coalesce((current_membership()).is_owner, false), 'agency', current_agency_id());`);
    if (!r.owner) throw new AuthError(403, 'Only the agency owner can set DataForSEO budgets');
    return r.agency;
  };

  /** Owner: the agency's budget, each client's own, and each client's spend this month. */
  function list(m: Member) {
    const agency = ownerAgency(m);
    return q<unknown>(`SELECT json_build_object(
        'agency', (SELECT json_build_object('monthlyUsd', monthly_usd, 'cooldownMinutes', cooldown_minutes, 'mode', mode, 'active', active, 'updatedBy', updated_by, 'updatedAt', updated_at)
          FROM market_budgets WHERE agency_id = :'a'::uuid AND client_id IS NULL),
        'clients', (SELECT coalesce(json_agg(json_build_object('id', c.id, 'name', c.name,
            'spent', (SELECT coalesce(sum(cost_usd), 0) FROM market_data_pulls p WHERE p.client_id = c.id AND p.pulled_at >= date_trunc('month', now())),
            'budget', (SELECT json_build_object('monthlyUsd', monthly_usd, 'cooldownMinutes', cooldown_minutes, 'mode', mode, 'active', active) FROM market_budgets b WHERE b.client_id = c.id))
          ORDER BY c.name), '[]') FROM clients c WHERE c.agency_id = :'a'::uuid AND c.archived_at IS NULL));`, { a: agency });
  }

  /** Owner: sets (or turns off) the agency's budget, or one client's. */
  function set(m: Member, b: { clientId?: unknown; monthlyUsd?: unknown; cooldownMinutes?: unknown; mode?: unknown; active?: unknown }) {
    const agency = ownerAgency(m);
    const clientId = typeof b.clientId === 'string' && b.clientId ? b.clientId : null;
    if (clientId && !q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM clients WHERE id::text = :'c' AND agency_id = :'a'::uuid));`, { c: clientId, a: agency })) throw new AuthError(404, 'Not found');
    const usd = Number(b.monthlyUsd), cool = b.cooldownMinutes === undefined ? 60 : Number(b.cooldownMinutes), active = b.active !== false;
    if (!Number.isFinite(usd) || usd <= 0 || usd > 100000) throw new AuthError(400, 'Enter a monthly budget in dollars, more than 0');
    if (!Number.isInteger(cool) || cool < 0 || cool > 1440) throw new AuthError(400, 'The cooldown is 0 to 1,440 minutes');
    const mode = b.mode === undefined ? 'manual' : b.mode;
    if (mode !== 'manual' && mode !== 'auto') throw new AuthError(400, 'The mode is manual or auto');
    if (mode === 'auto' && cool < 15) throw new AuthError(400, 'Auto refreshes every 15 minutes at the most often; enter 15 or more');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO market_budgets (agency_id, client_id, monthly_usd, cooldown_minutes, mode, active, updated_by) VALUES (:'a'::uuid, nullif(:'c', '')::uuid, :'u'::numeric, :'cd'::int, :'md', :'on'::boolean, :'actor')
       ON CONFLICT (agency_id, client_id) DO UPDATE SET monthly_usd = EXCLUDED.monthly_usd, cooldown_minutes = EXCLUDED.cooldown_minutes, mode = EXCLUDED.mode, active = EXCLUDED.active, updated_by = EXCLUDED.updated_by, updated_at = now();
       SELECT 'null'::json; COMMIT;`, { actor: m.email, a: agency, c: clientId ?? '', u: usd.toFixed(2), cd: String(cool), md: mode, on: String(active) });
    return list(m);
  }
  return { list, set };
}
export type Budgets = ReturnType<typeof createBudgets>;
