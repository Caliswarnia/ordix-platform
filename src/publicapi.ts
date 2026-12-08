// Public API and MCP server for agencies (041, Ahrefs parity). See db/041_api_keys.sql.
//   - API keys: a member makes keys for themselves (Settings → API keys); a key acts as them, with their access, and
//     only reads. Shown once ("ordix_" + 43 characters); only the SHA-256 and the first 12 characters are kept.
//     At most 5 active per member; expiry 30, 90 or 365 days, or never. The owner sees and can revoke every key.
//   - /v1/<path>: GET only, `Authorization: Bearer <key>`; the same answers as /api/<path> in the app, for the read
//     routes listed in V1 (no secrets, settings, team or infrastructure routes).
//   - /mcp: a Model Context Protocol server (Streamable HTTP, JSON answers, no streaming) with the same key, whose tools
//     are the same reads, so Claude, ChatGPT or any MCP client can answer questions about the agency's clients.
//   - 300 requests a minute per key.
import { createHash, randomBytes } from 'node:crypto';
import { datasets as lookerDatasets, data as lookerData } from './looker.ts';
import type { IncomingMessage } from 'node:http';
import { query, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { BRAND } from './brand.ts';

type Member = SignedIn & { workspace: Workspace };
export const KEY = /^ordix_[A-Za-z0-9_-]{43}$/;
const PER_MEMBER = 5, PER_MINUTE = 300;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** The read routes /v1 serves (paths after /api). */
export const V1: RegExp[] = [
  /^\/session$/, /^\/clients$/,
  /^\/clients\/[0-9a-f-]{36}\/(seo|search-console|traffic-sources|keywords|site|backlinks|link-profile|competitors|competitors\/analysis|traffic|market|ai|mentions|inventory|web-analytics|gbp|portfolios|clusters|batch|ad-research|volatility|logs|reports|alerts|ads|social|indexnow)$/,
  /^\/(portfolios|clusters|batches|ad-research|log-analyses)\/[0-9a-f-]{36}$/,
];

interface Tool { name: string; description: string; path: (a: Record<string, string>) => string; args: string[] }
const C = (what: string, sub: string, description: string): Tool => ({ name: what, description, args: ['client_id'], path: a => `/api/clients/${a.client_id}/${sub}` });
export const TOOLS: Tool[] = [
  { name: 'whoami', description: 'Who the key belongs to, their agency and what they can see.', args: [], path: () => '/api/session' },
  { name: 'list_clients', description: 'The clients this key can see, with their ids and websites. Call this first to get a client_id.', args: [], path: () => '/api/clients' },
  C('get_search_overview', 'seo', 'Google Search Console clicks, impressions and position, and Google Analytics sessions for a client (last 28 days and the trend).'),
  C('get_search_console', 'search-console', 'Search Console insights: top queries and pages, rising and falling ones, near-page-one opportunities.'),
  C('get_traffic_sources', 'traffic-sources', 'Google Analytics channels, referring sites, visits from AI assistants and landing pages.'),
  C('get_keywords', 'keywords', 'Tracked keywords with their Google positions, keyword research and what the site ranks for.'),
  C('get_site_health', 'site', 'Site health: score history, the latest audit and the queue of fixes with their status.'),
  C('get_backlink_opportunities', 'backlinks', 'Link opportunities with quality grades and outreach status.'),
  C('get_link_profile', 'link-profile', 'Backlink analytics: authority, referring domains, new and lost links.'),
  C('get_competitors', 'competitors', 'The client’s competitors (confirmed and suggested).'),
  C('get_competitor_analysis', 'competitors/analysis', 'The latest comparison of the client’s site with competitors’ sites and the proposed changes.'),
  C('get_traffic_estimates', 'traffic', 'Estimated organic traffic for the client and its competitors.'),
  C('get_market_data', 'market', 'Discovered competitors, their Google Ads keywords and the backlink gap.'),
  C('get_ai_search', 'ai', 'AI search visibility: how often answer engines mention the client, and the gaps.'),
  C('get_mentions', 'mentions', 'Web mentions of the brand and link prospects.'),
  C('get_content_inventory', 'inventory', 'Every page with search clicks, problems and a suggested action.'),
  C('get_web_analytics', 'web-analytics', BRAND + ' web analytics: visitors, page views, channels and top pages (last 30 days).'),
  C('get_business_profile', 'gbp', 'Google Business Profile reviews, rating and posts.'),
  C('get_portfolios', 'portfolios', 'Portfolios (groups of sites) with their latest totals.'),
  C('get_reports', 'reports', 'Reports made and report schedules.'),
  C('get_alerts', 'alerts', 'Recent alerts (rank changes, lost links, site issues) and alert settings.'),
  C('get_meta_ads', 'ads', 'Meta (Facebook and Instagram) ad spend and results.'),
  { name: 'get_portfolio', description: 'One portfolio: each site’s metrics against the refresh before, and the totals history.', args: ['portfolio_id'], path: a => `/api/portfolios/${a.portfolio_id}` },
];

export function createPublicApi(o: { db: DbConfig; handle: (req: IncomingMessage, path: string, m: Member) => Promise<unknown>; version?: string }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const counts = new Map<string, number>(); let minute = 0;

  /** Your keys (every key in the agency for the owner). */
  function list(m: Member) {
    const owner = m.workspace.isOwner;
    const keys = q<unknown[]>(`SELECT coalesce(json_agg(json_build_object('id', k.id, 'name', k.name, 'prefix', k.prefix, 'person', p.email, 'mine', k.membership_id = :'m'::uuid,
        'createdAt', k.created_at, 'expiresAt', k.expires_at, 'lastUsedAt', k.last_used_at, 'revokedAt', k.revoked_at, 'revokedBy', k.revoked_by) ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC), '[]')
      FROM api_keys k JOIN people p ON p.id = k.person_id JOIN memberships mb ON mb.id = :'m'::uuid
      WHERE k.agency_id = mb.agency_id AND (k.membership_id = mb.id OR :'own'::boolean);`, { m: m.workspace.membershipId, own: String(owner) });
    return { keys, owner, max: PER_MEMBER };
  }

  function create(m: Member, b: { name?: unknown; days?: unknown }) {
    const name = String(b.name ?? '').replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 80);
    if (!name) throw new AuthError(400, 'Name the key (what will use it)');
    const days = b.days === null || b.days === 0 ? 0 : Number(b.days ?? 90);
    if (![0, 30, 90, 365].includes(days)) throw new AuthError(400, 'Choose 30, 90 or 365 days, or no expiry');
    if (q<number>(`SELECT to_json(count(*)) FROM api_keys WHERE membership_id = :'m'::uuid AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now());`, { m: m.workspace.membershipId }) >= PER_MEMBER)
      throw new AuthError(409, `You have ${PER_MEMBER} active keys. Revoke one first.`);
    const key = 'ordix_' + randomBytes(32).toString('base64url');
    const id = q<string>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO api_keys (agency_id, membership_id, person_id, name, prefix, key_sha256, expires_at)
        SELECT agency_id, id, person_id, :'n', :'pre', :'h', CASE WHEN :'d'::int = 0 THEN NULL ELSE now() + make_interval(days => :'d'::int) END
        FROM memberships WHERE id = :'m'::uuid AND active RETURNING to_json(id); COMMIT;`,
      { actor: m.email, m: m.workspace.membershipId, n: name, pre: key.slice(0, 12), h: sha(key), d: String(days) });
    if (!id) throw new AuthError(403, 'Your membership isn’t active');
    return { id, key, prefix: key.slice(0, 12) };
  }

  function revoke(m: Member, id: string) {
    const done = q<boolean>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      WITH r AS (UPDATE api_keys k SET revoked_at = now(), revoked_by = :'actor' FROM memberships mb
        WHERE mb.id = :'m'::uuid AND k.id = :'i'::uuid AND k.agency_id = mb.agency_id AND k.revoked_at IS NULL AND (k.membership_id = mb.id OR mb.is_owner) RETURNING 1)
      SELECT to_json(EXISTS (SELECT 1 FROM r)); COMMIT;`, { actor: m.email, m: m.workspace.membershipId, i: id });
    if (!done) throw new AuthError(404, 'Key not found');
    return { ok: true };
  }

  /** The member a request's key acts as (401 otherwise), counted against the per-minute limit. */
  function resolve(header: string | undefined): Member {
    const t = (header ?? '').match(/^Bearer\s+(\S+)$/)?.[1] ?? '';
    if (!KEY.test(t)) throw new AuthError(401, 'Send an ' + BRAND + ' API key: Authorization: Bearer ordix_…');
    const s = q<(Member & { keyId: string }) | null>(`SELECT api_key_session(:'h');`, { h: sha(t) });
    if (!s) throw new AuthError(401, 'That API key is revoked, expired or no longer allowed');
    const now = Math.floor(Date.now() / 60000);
    if (now !== minute) { counts.clear(); minute = now; }
    const n = (counts.get(s.keyId) ?? 0) + 1; counts.set(s.keyId, n);
    if (n > PER_MINUTE) throw new AuthError(429, `Up to ${PER_MINUTE} requests a minute per key`);
    return s;
  }

  /** GET /v1/<path>: the matching /api read route. */
  async function v1(req: IncomingMessage, path: string) {
    if (req.method !== 'GET') throw new AuthError(405, 'The ' + BRAND + ' API only reads (GET)');
    const m = resolve(req.headers.authorization);
    const sub = path.slice(3);
    // Looker Studio connector (src/looker.ts): fixed datasets, each one of the client read routes below, flattened.
    if (sub === '/looker/datasets') return { datasets: lookerDatasets() };
    const lk = sub.match(/^\/looker\/data\/([a-z_]+)\/([0-9a-f-]{36})$/);
    if (lk) {
      const out = await lookerData(lk[1], lk[2], p => o.handle(req, p, m));
      if (!out) throw new AuthError(404, 'No such dataset');
      return out;
    }
    if (!V1.some(r => r.test(sub))) throw new AuthError(404, 'Not found');
    return o.handle(req, '/api' + sub, m);
  }

  /** POST /mcp: one JSON-RPC message (or a batch); returns the reply, or null for notifications. */
  async function mcp(req: IncomingMessage, raw: string): Promise<unknown> {
    const m = resolve(req.headers.authorization);
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }; }
    const get = Object.create(req, { method: { value: 'GET' } }) as IncomingMessage;   // tools only ever read
    if (Array.isArray(msg)) { const out = (await Promise.all(msg.slice(0, 20).map(x => one(m, get, x)))).filter(x => x !== null); return out.length ? out : null; }
    return one(m, get, msg);
  }
  async function one(m: Member, req: IncomingMessage, x: any): Promise<unknown> {
    const id = x?.id ?? null, reply = (result: unknown) => ({ jsonrpc: '2.0', id, result }), fail = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (!x || x.jsonrpc !== '2.0' || typeof x.method !== 'string') return fail(-32600, 'Invalid request');
    if (x.id === undefined) return null;                                       // notifications (e.g. notifications/initialized)
    switch (x.method) {
      case 'initialize': {
        const asked = String(x.params?.protocolVersion ?? '');
        return reply({ protocolVersion: ['2025-06-18', '2025-03-26', '2024-11-05'].includes(asked) ? asked : '2025-06-18', capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'ordix', title: BRAND, version: o.version ?? '1.0.0' },
          instructions: 'Read-only access to the agency’s clients in ' + BRAND + ' (SEO, site health, keywords, backlinks, competitors, analytics, reviews). Call list_clients first for client ids. Numbers are what ' + BRAND + ' has stored or fetched; say when something isn’t connected.' });
      }
      case 'ping': return reply({});
      case 'tools/list':
        return reply({ tools: TOOLS.map(t => ({ name: t.name, description: t.description, annotations: { readOnlyHint: true, openWorldHint: false },
          inputSchema: { type: 'object', properties: Object.fromEntries(t.args.map(a => [a, { type: 'string', description: a === 'client_id' ? 'A client id from list_clients' : 'A portfolio id from get_portfolios' }])), required: t.args } })) });
      case 'tools/call': {
        const t = TOOLS.find(t => t.name === x.params?.name);
        if (!t) return fail(-32602, `Unknown tool: ${String(x.params?.name ?? '').slice(0, 60)}`);
        const a = (x.params?.arguments ?? {}) as Record<string, string>;
        for (const k of t.args) if (typeof a[k] !== 'string' || !/^[0-9a-f-]{36}$/.test(a[k])) return reply({ isError: true, content: [{ type: 'text', text: `${k} must be an id (call ${k === 'client_id' ? 'list_clients' : 'get_portfolios'} first)` }] });
        try {
          const data = await o.handle(req, t.path(a), m);
          let text = JSON.stringify(data);
          if (text.length > 200_000) text = text.slice(0, 200_000) + '… (cut: the answer was over 200,000 characters)';
          return reply({ content: [{ type: 'text', text }] });
        } catch (e) {
          if (!(e instanceof AuthError)) { console.error(e); return reply({ isError: true, content: [{ type: 'text', text: 'Something went wrong in ' + BRAND }] }); }
          return reply({ isError: true, content: [{ type: 'text', text: e.message }] });
        }
      }
      default: return fail(-32601, `Method not found: ${x.method.slice(0, 60)}`);
    }
  }

  return { list, create, revoke, resolve, v1, mcp };
}
export type PublicApi = ReturnType<typeof createPublicApi>;
