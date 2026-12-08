// Public API and MCP server (041, Ahrefs parity). See db/041_api_keys.sql.
//   - keys: "ordx_" + 40 letters and digits, shown once; only the sha256 is kept. Each person makes their own (up to
//     5 working at once), optionally expiring; a key runs as that person in that workspace, so it sees exactly what
//     they see in the app. The agency owner sees and revokes every key in the agency;
//   - REST: GET https://app.ordixit.com/v1/<path> with "Authorization: Bearer <key>" answers what GET /api/<path>
//     answers in the app (e.g. /v1/clients, /v1/clients/:id/keywords). Read-only: anything but GET is refused;
//     Ordix ops is never reachable. 120 requests a minute per key;
//   - MCP (streamable HTTP, stateless JSON-RPC): POST /mcp with the same header. Tools: list_clients,
//     get_client_data (one area of one client), get_item (a keyword grouping, batch or portfolio);
//   - Looker Studio: GET /v1/looker/datasets and /v1/looker/data/<dataset>/<client id> (src/looker.ts).
import { createHash, randomBytes } from 'node:crypto';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { datasets as lookerDatasets, data as lookerData } from './looker.ts';

type Member = SignedIn & { workspace: Workspace };
type Get = (path: string, m: Member) => Promise<unknown>;
const KEY = /^ordx_[A-Za-z0-9]{40}$/;
const PER_MINUTE = 120, MAX_KEYS = 5, MAX_TEXT = 200_000;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const PROTOCOL = '2025-06-18';

/** The areas get_client_data can read, and the app path for each. */
export const AREAS: Record<string, { path: string; about: string }> = {
  seo: { path: 'seo', about: 'Search Console and Analytics headline numbers' },
  'search-console': { path: 'search-console', about: 'Search Console queries and pages vs the prior 28 days, with opportunities' },
  'traffic-sources': { path: 'traffic-sources', about: 'GA4 sessions by channel, referring sites, AI assistant visits, landing pages' },
  'web-analytics': { path: 'web-analytics', about: 'Ordix’s own page-view stats: visitors, channels, sources, top pages' },
  keywords: { path: 'keywords', about: 'Keyword research, what the site ranks for, tracked keywords with positions' },
  clusters: { path: 'clusters', about: 'Past keyword groupings' },
  inventory: { path: 'inventory', about: 'Every page with search clicks, problems and a suggested action' },
  site: { path: 'site', about: 'Site health: score history, latest audit, fix queue' },
  indexnow: { path: 'indexnow', about: 'IndexNow key status and recent sends' },
  backlinks: { path: 'backlinks', about: 'Link opportunities and outreach' },
  'link-profile': { path: 'link-profile', about: 'Backlink analytics for the client and looked-up domains' },
  mentions: { path: 'mentions', about: 'Brand mentions and link prospects' },
  competitors: { path: 'competitors', about: 'Competitor list' },
  'competitor-analysis': { path: 'competitors/analysis', about: 'Competitor crawls and comparison' },
  market: { path: 'market', about: 'Market data: discovered competitors, ad keywords, backlink gap' },
  traffic: { path: 'traffic', about: 'Traffic estimates for the client and competitors' },
  batch: { path: 'batch', about: 'Past batch analyses' },
  portfolios: { path: 'portfolios', about: 'Portfolios with their latest totals' },
  ai: { path: 'ai', about: 'AI search visibility: questions, trend, gaps' },
  local: { path: 'local', about: 'Business details, listings check, local keywords with map grids' },
  gbp: { path: 'gbp', about: 'Google Business Profile reviews, rating and posts' },
  writing: { path: 'writing', about: 'Topic research done for this client' },
  alerts: { path: 'alerts', about: 'Recent alerts' },
  reports: { path: 'reports', about: 'Reports made and schedules' },
  ads: { path: 'ads', about: 'Meta ad spend and results' },
  social: { path: 'social', about: 'Facebook Page followers and recent posts' },
  posts: { path: 'posts', about: 'Social posts' },
};
const ITEMS: Record<string, string> = { cluster: 'clusters', batch: 'batches', portfolio: 'portfolios' };
const TOOLS = [
  { name: 'list_clients', title: 'List clients', description: 'The clients this key can see, with their ids, names and websites.', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true } },
  { name: 'get_client_data', title: 'Get client data', description: 'One area of Ordix data for one client. Areas: ' + Object.entries(AREAS).map(([k, v]) => `${k} (${v.about})`).join('; ') + '.',
    inputSchema: { type: 'object', properties: { client_id: { type: 'string', description: 'The client id from list_clients' }, area: { type: 'string', enum: Object.keys(AREAS) } }, required: ['client_id', 'area'], additionalProperties: false },
    annotations: { readOnlyHint: true } },
  { name: 'get_item', title: 'Get one item', description: 'One keyword grouping (cluster), batch analysis or portfolio in full, by the id shown in get_client_data.',
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: Object.keys(ITEMS) }, id: { type: 'string' } }, required: ['kind', 'id'], additionalProperties: false },
    annotations: { readOnlyHint: true } },
];

export function createPublicApi(o: { db: DbConfig; get: Get; version?: string }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const used = new Map<string, number>(); let minute = 0;

  // ---- keys, managed from the app ----
  function list(m: Member) {
    const owner = m.workspace.isOwner;
    return { owner, max: MAX_KEYS, keys: q<unknown[]>(`SELECT coalesce(json_agg(json_build_object('id', k.id, 'name', k.name, 'prefix', k.prefix, 'person', p.full_name, 'email', p.email,
        'mine', k.membership_id = :'mem'::uuid, 'createdAt', k.created_at, 'expiresAt', k.expires_at, 'lastUsedAt', k.last_used_at, 'revokedAt', k.revoked_at, 'revokedBy', k.revoked_by) ORDER BY k.created_at DESC), '[]')
      FROM api_keys k JOIN people p ON p.id = k.person_id JOIN memberships ms ON ms.id = :'mem'::uuid
      WHERE k.agency_id = ms.agency_id AND (k.membership_id = :'mem'::uuid OR :'owner'::boolean);`, { mem: m.workspace.membershipId, owner: String(owner) }) };
  }
  function create(m: Member, b: { name?: unknown; days?: unknown }) {
    const name = typeof b.name === 'string' ? b.name.trim().slice(0, 80) : '';
    if (!name) throw new AuthError(400, 'Name the key (for example “Claude desktop” or “Looker script”)');
    const days = b.days == null || b.days === '' ? null : Number(b.days);
    if (days != null && (!Number.isInteger(days) || days < 1 || days > 730)) throw new AuthError(400, 'Choose 1 to 730 days, or no expiry');
    const live = q<number>(`SELECT to_json(count(*)) FROM api_keys WHERE membership_id = :'m'::uuid AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now());`, { m: m.workspace.membershipId });
    if (live >= MAX_KEYS) throw new AuthError(409, `You have ${MAX_KEYS} working keys. Revoke one first.`);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const key = 'ordx_' + [...randomBytes(40)].map(x => alphabet[x % 62]).join('');
    const id = q<string>(`BEGIN; SELECT set_config('app.actor', :'by', true) \\g /dev/null
      INSERT INTO api_keys (agency_id, membership_id, person_id, name, prefix, key_sha256, created_by, expires_at)
        SELECT agency_id, id, person_id, :'n', :'pre', :'h', :'by', now() + make_interval(days => nullif(:'d', '')::int) FROM memberships WHERE id = :'m'::uuid
        RETURNING to_json(id); COMMIT;`, { by: m.email, n: name, pre: key.slice(0, 11), h: sha(key), d: days == null ? '' : String(days), m: m.workspace.membershipId });
    return { id, key, prefix: key.slice(0, 11) };
  }
  function revoke(m: Member, id: string) {
    if (!UUID.test(id)) throw new AuthError(404, 'Key not found');
    const ok = q<boolean>(`BEGIN; SELECT set_config('app.actor', :'by', true) \\g /dev/null
      WITH me AS (SELECT agency_id FROM memberships WHERE id = :'m'::uuid)
      UPDATE api_keys k SET revoked_at = now(), revoked_by = :'by' FROM me WHERE k.id = :'k'::uuid AND k.agency_id = me.agency_id AND k.revoked_at IS NULL
        AND (k.membership_id = :'m'::uuid OR :'owner'::boolean) RETURNING to_json(true); COMMIT;`, { by: m.email, m: m.workspace.membershipId, k: id, owner: String(m.workspace.isOwner) });
    if (!ok) throw new AuthError(404, 'Key not found');
    return { ok: true };
  }

  // ---- using a key ----
  /** The person a key runs as, or a 401. */
  function memberFor(header: string | undefined): Member {
    const key = (header ?? '').match(/^Bearer\s+(\S+)$/i)?.[1] ?? '';
    if (!KEY.test(key)) throw new AuthError(401, 'Send an Ordix API key: Authorization: Bearer ordx_…');
    const k = q<{ id: string; membershipId: string; personId: string; email: string; fullName: string; ws: Workspace | null } | null>(`
      SELECT to_json(x) FROM (SELECT k.id, k.membership_id AS "membershipId", k.person_id AS "personId", p.email, p.full_name AS "fullName",
        (SELECT w FROM jsonb_array_elements(person_workspaces(k.person_id)) w WHERE (w ->> 'membershipId')::uuid = k.membership_id) AS ws
      FROM api_keys k JOIN people p ON p.id = k.person_id WHERE k.key_sha256 = :'h' AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())) x;`, { h: sha(key) });
    if (!k || !k.ws) throw new AuthError(401, 'This API key isn’t valid (revoked, expired, or its person no longer has access)');
    const now = Math.floor(Date.now() / 60000);
    if (now !== minute) { used.clear(); minute = now; }
    const n = (used.get(k.id) ?? 0) + 1; used.set(k.id, n);
    if (n > PER_MINUTE) throw new AuthError(429, `Up to ${PER_MINUTE} requests a minute per key`);
    if (n === 1) q(`UPDATE api_keys SET last_used_at = now() WHERE id = :'k'::uuid; SELECT 'null'::json;`, { k: k.id });
    return { personId: k.personId, email: k.email, fullName: k.fullName, mustChangePassword: false, workspaces: [k.ws], workspace: k.ws };
  }

  /** GET /v1/<path>: the app's own GET /api/<path>, as the key's person. */
  async function rest(method: string, path: string, auth: string | undefined) {
    const m = memberFor(auth);
    if (method !== 'GET') throw new AuthError(405, 'The Ordix API is read-only: use GET');
    const rest = path.replace(/^\/v1\/?/, '');
    if (!rest || /^ops(\/|$)/.test(rest)) throw new AuthError(404, 'Not found');
    // Looker Studio connector (see src/looker.ts and connectors/looker-studio/).
    if (rest === 'looker/datasets') return { datasets: lookerDatasets() };
    const lk = rest.match(/^looker\/data\/([a-z_]+)\/([0-9a-f-]{36})$/);
    if (lk) {
      const out = await lookerData(lk[1], lk[2], p => o.get(p, m));
      if (!out) throw new AuthError(404, 'No such dataset');
      return out;
    }
    return o.get('/api/' + rest, m);
  }

  // ---- MCP ----
  async function callTool(m: Member, name: string, a: Record<string, unknown>) {
    if (name === 'list_clients') {
      const cs = await o.get('/api/clients', m) as { id: string; name: string; domain?: string | null }[];
      return cs.map(c => ({ id: c.id, name: c.name, domain: c.domain ?? null }));
    }
    if (name === 'get_client_data') {
      const area = AREAS[String(a.area ?? '')], id = String(a.client_id ?? '');
      if (!area) throw new AuthError(400, `area must be one of: ${Object.keys(AREAS).join(', ')}`);
      if (!UUID.test(id)) throw new AuthError(400, 'client_id must be a client id from list_clients');
      return o.get(`/api/clients/${id}/${area.path}`, m);
    }
    if (name === 'get_item') {
      const kind = ITEMS[String(a.kind ?? '')], id = String(a.id ?? '');
      if (!kind || !UUID.test(id)) throw new AuthError(400, 'kind must be cluster, batch or portfolio, with its id');
      return o.get(`/api/${kind}/${id}`, m);
    }
    throw new AuthError(404, `No tool called ${name}`);
  }
  type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };
  /** One JSON-RPC message (or a batch); returns the reply, or null for notifications. */
  async function mcp(body: string, auth: string | undefined): Promise<unknown> {
    const m = memberFor(auth);
    let msg: Rpc | Rpc[];
    try { msg = JSON.parse(body); } catch { return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }; }
    if (Array.isArray(msg)) { const out = (await Promise.all(msg.map(x => one(m, x)))).filter(x => x !== null); return out.length ? out : null; }
    return one(m, msg);
  }
  async function one(m: Member, r: Rpc): Promise<unknown> {
    if (!r || typeof r !== 'object' || r.jsonrpc !== '2.0' || typeof r.method !== 'string') return { jsonrpc: '2.0', id: r?.id ?? null, error: { code: -32600, message: 'Invalid request' } };
    if (r.id === undefined) return null;                                   // notifications (e.g. notifications/initialized)
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id: r.id, result });
    if (r.method === 'initialize') return ok({ protocolVersion: typeof r.params?.protocolVersion === 'string' ? r.params.protocolVersion : PROTOCOL,
      capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'ordix', title: 'Ordix', version: o.version ?? '1.0.0' },
      instructions: 'Read-only access to the Ordix SEO and marketing data this key’s person can see. Start with list_clients, then get_client_data for an area.' });
    if (r.method === 'ping') return ok({});
    if (r.method === 'tools/list') return ok({ tools: TOOLS });
    if (r.method === 'tools/call') {
      try {
        const data = await callTool(m, String(r.params?.name ?? ''), (r.params?.arguments && typeof r.params.arguments === 'object') ? r.params.arguments : {});
        let text = JSON.stringify(data);
        if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + '… (cut short; ask for a narrower area)';
        return ok({ content: [{ type: 'text', text }], isError: false });
      } catch (e) {
        if (e instanceof AuthError) return ok({ content: [{ type: 'text', text: e.message }], isError: true });
        throw e;
      }
    }
    return { jsonrpc: '2.0', id: r.id, error: { code: -32601, message: `Method not found: ${r.method}` } };
  }

  return { list, create, revoke, memberFor, rest, mcp };
}
export type PublicApi = ReturnType<typeof createPublicApi>;
