// Auto DataForSEO refresh (087, owner request 2026-12-11). A client whose active budget (its own, else the agency's)
// is in auto mode has its market data refreshed by the server every `cooldown_minutes` (15 or more) while this
// month's spend is under the budget: what the site ranks for, traffic side by side with its competitors, their Google
// Ads keywords and the backlink gap. Each refresh goes through the module's own checks (pullGate: budget, cooldown,
// 500 a day), runs as the agency owner's membership and is recorded as `system:auto-pull`. Manual mode (the default)
// never pulls by itself. Errors are skipped (a refresh that can't run, say no confirmed competitors, just waits).
import { query, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';

type Member = SignedIn & { workspace: Workspace };
type Run = (m: Member, clientId: string) => Promise<unknown>;
export const AUTO_ACTOR = 'system:auto-pull';

export function createAutoPull(o: { db: DbConfig; jobs: { kind: string; run: Run }[]; perPass?: number }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  let busy = false;

  /** Clients in auto mode with budget left, the owner membership to act as, and which refreshes are due. */
  function due() {
    return q<{ client: string; agency: string; membership: string; due: string[] }[]>(`SELECT coalesce(json_agg(x), '[]') FROM (
      SELECT c.id AS client, a.name AS agency, om.id AS membership,
        (SELECT coalesce(json_agg(k), '[]') FROM unnest(:'kinds'::text[]) k WHERE NOT EXISTS (SELECT 1 FROM market_data_pulls p
          WHERE p.client_id = c.id AND p.kind = k AND p.pulled_at > now() - make_interval(mins => b.cooldown_minutes))) AS due
      FROM clients c JOIN agencies a ON a.id = c.agency_id
      JOIN LATERAL (SELECT * FROM market_budgets b WHERE b.agency_id = c.agency_id AND (b.client_id = c.id OR b.client_id IS NULL) AND b.active
        ORDER BY b.client_id NULLS LAST LIMIT 1) b ON true
      JOIN LATERAL (SELECT m.id FROM memberships m WHERE m.agency_id = c.agency_id AND m.is_owner AND m.active ORDER BY m.created_at LIMIT 1) om ON true
      WHERE b.mode = 'auto' AND c.archived_at IS NULL AND c.domain IS NOT NULL AND agency_may_act(c.agency_id)
        AND (SELECT coalesce(sum(cost_usd), 0) FROM market_data_pulls p WHERE p.client_id = c.id AND p.pulled_at >= date_trunc('month', now())) < b.monthly_usd
      ORDER BY c.id LIMIT :'n'::int) x WHERE json_array_length(x.due) > 0;`, { kinds: `{${o.jobs.map(j => j.kind).join(',')}}`, n: String(o.perPass ?? 20) });
  }

  /** One pass: runs the due refreshes, one at a time. Returns how many ran without an error. */
  async function tick() {
    if (busy) return 0;
    busy = true;
    let ran = 0;
    try {
      for (const d of due()) {
        const m: Member = { personId: '', email: AUTO_ACTOR, fullName: 'Auto refresh', mustChangePassword: false, workspaces: [],
          workspace: { membershipId: d.membership, agency: d.agency, agencySlug: '', clientId: null, client: null, title: 'Owner', isOwner: true } };
        for (const j of o.jobs) {
          if (!d.due.includes(j.kind)) continue;
          try { await j.run(m, d.client); ran++; } catch (e) {
            if (!(e instanceof AuthError)) console.error('auto pull', j.kind, (e as Error).message);
            if (e instanceof AuthError && e.status === 429 && /budget/.test(e.message)) break;   // used up: stop this client
          }
        }
      }
    } finally { busy = false; }
    return ran;
  }
  return { tick, due };
}
