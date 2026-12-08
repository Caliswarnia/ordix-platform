// Infrastructure for agency owners: per client, the client's Cloudflare (DNS, Pages), GitHub (files in its repos),
// GoDaddy (DNS, name servers) and AWS (Lightsail, S3, SES) from inside Ordix, so nobody has to jump between consoles.
// Same rules as the Ordix Ops agent (010), with the agency owner in the staff role:
//   - each client has an allowed list (zones, Pages projects, repos, GoDaddy domains, AWS account and services) and its
//     own least-privilege credentials (secret store);
//   - reads run at once; changes are proposed with a diff, approved by the owner with an authenticator code, and
//     destructive ones (deletes, rollbacks, reboots, name servers, company-email DNS records) confirmed again by typing
//     the target; approvals expire after 24 hours;
//   - AWS accounts in ops_forbidden_accounts (the health platform's BAA account) are refused, and every AWS use first
//     checks which account the key belongs to.
// The provider code (requests, plans, diffs) is shared with the Ops agent (ops.ts). The database enforces the list,
// the owner-only approvals, the order of steps and the history (021).
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, matchTotp, fromBase32, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import { providers, type OpsFetch, type Client } from './ops.ts';

type Member = SignedIn & { workspace: Workspace };
export type InfraProvider = 'cloudflare' | 'github' | 'godaddy' | 'aws';
const PROVIDERS: InfraProvider[] = ['cloudflare', 'github', 'godaddy', 'aws'];
export const INFRA_READS: Record<InfraProvider, string[]> = {
  cloudflare: ['dns.list', 'pages.deployments'],
  github: ['github.commits', 'github.file'],
  godaddy: ['godaddy.domain', 'godaddy.dns_list'],
  aws: ['sts.identity', 'lightsail.instances', 'ses.identities', 's3.buckets'],
};
export const INFRA_ACTIONS: Record<InfraProvider, string[]> = {
  cloudflare: ['dns.upsert', 'dns.delete', 'pages.retry', 'pages.rollback'],
  github: ['github.put_file', 'github.delete_file'],
  godaddy: ['godaddy.dns_upsert', 'godaddy.dns_delete', 'godaddy.nameservers'],
  aws: ['lightsail.snapshot', 'lightsail.reboot'],
};
interface Scope { cloudflareZones: string[]; pagesProjects: string[]; githubRepos: string[]; godaddyDomains: string[]; awsAccount: string | null; awsRegion: string; awsServices: string[] }

export function createInfra(o: { db: DbConfig; secrets: SecretStore; fetchFn?: OpsFetch; now?: () => Date }) {
  const now = o.now ?? (() => new Date());
  const f: OpsFetch = o.fetchFn ?? ((u, i) => fetch(u, i as RequestInit) as unknown as ReturnType<OpsFetch>);
  const p = providers(f, now);
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const tx = <T>(actor: string, sql: string, vars: Record<string, string> = {}) =>
    q<T>(`BEGIN; SELECT set_config('app.actor', :'__actor', true) \\g /dev/null\n${sql}\nCOMMIT;`, { ...vars, __actor: actor });
  const dbMsg = (e: unknown) => String((e as { stderr?: string }).stderr ?? '').match(/ERROR:\s+(.*)/)?.[1]?.trim();

  /** The agency owner, for a client they can reach; everyone else gets "not found". */
  function owner(m: Member, clientId: string): string {
    const a = as<{ ok: boolean; agency: string } | null>(m, `SELECT json_build_object('ok', coalesce((current_membership()).is_owner, false) AND can_reach_client(:'c'::uuid), 'agency', current_agency_id());`, { c: clientId });
    if (!a?.ok) throw new AuthError(404, 'Not found');
    return a.agency;
  }
  const scopeOf = (clientId: string): Scope & { id: string } => {
    const s = q<Scope | null>(`SELECT json_build_object('cloudflareZones', cloudflare_zones, 'pagesProjects', pages_projects, 'githubRepos', github_repos, 'godaddyDomains', godaddy_domains,
      'awsAccount', aws_account, 'awsRegion', aws_region, 'awsServices', aws_services) FROM infra_scopes WHERE client_id = :'c'::uuid;`, { c: clientId });
    return { id: clientId, ...(s ?? { cloudflareZones: [], pagesProjects: [], githubRepos: [], godaddyDomains: [], awsAccount: null, awsRegion: 'us-east-2', awsServices: [] }) };
  };
  const credential = (clientId: string, provider: InfraProvider) => {
    const ref = q<string | null>(`SELECT to_json(secret_ref) FROM infra_credentials WHERE client_id = :'c'::uuid AND provider = :'p' AND revoked_at IS NULL;`, { c: clientId, p: provider });
    if (!ref) throw new AuthError(409, `Add this client’s ${provider === 'godaddy' ? 'GoDaddy' : provider === 'aws' ? 'AWS' : provider === 'github' ? 'GitHub' : 'Cloudflare'} credential first`);
    return o.secrets.get(ref);
  };
  const allowed = (clientId: string, provider: InfraProvider, what: string, target: string) =>
    q<boolean>(`SELECT to_json(infra_target_allowed(:'c'::uuid, :'p', :'w', :'t'));`, { c: clientId, p: provider, w: what, t: target });
  const checkProvider = (provider: string): InfraProvider => { if (!(PROVIDERS as string[]).includes(provider)) throw new AuthError(400, 'Choose Cloudflare, GitHub, GoDaddy or AWS'); return provider as InfraProvider; };

  async function driver(clientId: string, provider: InfraProvider) {
    if (provider === 'cloudflare') return p.cf(credential(clientId, provider));
    if (provider === 'github') return p.gh(credential(clientId, provider));
    if (provider === 'godaddy') return p.gd(credential(clientId, provider));
    // An AWS key must belong to the client's own account, never a forbidden one (checked on every use).
    const s = scopeOf(clientId);
    const a = p.aws(credential(clientId, provider), { ...s, name: '', scope: 'full' } as Client);
    const who = await a.identity();
    const bad = q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM ops_forbidden_accounts WHERE aws_account = :'a'));`, { a: who.account });
    if (bad || !s.awsAccount || who.account !== s.awsAccount) throw new AuthError(403, `This AWS key belongs to account ${who.account || 'unknown'}, not the client’s; nothing was done`);
    return a;
  }

  function overview(m: Member, clientId: string) {
    owner(m, clientId);
    return {
      ...as<object>(m, `SELECT json_build_object(
        'scope', (SELECT json_build_object('cloudflareZones', cloudflare_zones, 'pagesProjects', pages_projects, 'githubRepos', github_repos, 'godaddyDomains', godaddy_domains,
            'awsAccount', aws_account, 'awsRegion', aws_region, 'awsServices', aws_services, 'updatedBy', updated_by, 'updatedAt', updated_at) FROM infra_scopes WHERE client_id = :'c'::uuid),
        'credentials', (SELECT coalesce(json_agg(json_build_object('id', id, 'provider', provider, 'note', note, 'addedBy', added_by, 'addedAt', added_at) ORDER BY provider), '[]')
            FROM infra_credentials WHERE client_id = :'c'::uuid AND revoked_at IS NULL),
        'actions', (SELECT coalesce(json_agg(json_build_object('id', id, 'provider', provider, 'action', action, 'target', target, 'summary', summary, 'diff', diff, 'destructive', destructive,
            'status', status, 'proposedBy', proposed_by, 'proposedAt', proposed_at, 'approvedBy', approved_by, 'confirmedBy', confirmed_by, 'finishedAt', finished_at, 'result', result)
            ORDER BY proposed_at DESC), '[]') FROM (SELECT * FROM infra_actions WHERE client_id = :'c'::uuid ORDER BY proposed_at DESC LIMIT 50) a));`, { c: clientId }),
      reads: INFRA_READS, actionsAvailable: INFRA_ACTIONS,
    };
  }

  /** The client's allowed list. */
  function saveScope(m: Member, clientId: string, b: { cloudflareZones: string[]; pagesProjects: string[]; githubRepos: string[]; godaddyDomains: string[]; awsAccount: string; awsRegion: string; awsServices: string[] }) {
    const agency = owner(m, clientId);
    const dom = (l: string[]) => l.map(s => s.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')).filter(s => {
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s)) throw new AuthError(400, `${s} isn’t a domain like example.com`); return true; });
    for (const r of b.githubRepos) if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r)) throw new AuthError(400, `${r} isn’t a repository like owner/name`);
    for (const x of b.pagesProjects) if (!/^[a-z0-9-]{1,58}$/.test(x)) throw new AuthError(400, `${x} isn’t a Pages project name`);
    if (b.awsAccount && !/^\d{12}$/.test(b.awsAccount)) throw new AuthError(400, 'An AWS account number has 12 digits');
    const svc = b.awsServices.map(s => s.toLowerCase());
    if (svc.some(s => !['lightsail', 's3', 'ses'].includes(s))) throw new AuthError(400, 'AWS services can be lightsail, s3 and ses');
    const arr = (v: string[]) => JSON.stringify([...new Set(v)]);
    try {
      tx(m.email, `INSERT INTO infra_scopes (client_id, agency_id, cloudflare_zones, pages_projects, github_repos, godaddy_domains, aws_account, aws_region, aws_services, updated_by)
        VALUES (:'c'::uuid, :'ag'::uuid, ARRAY(SELECT jsonb_array_elements_text(:'z'::jsonb)), ARRAY(SELECT jsonb_array_elements_text(:'pp'::jsonb)), ARRAY(SELECT jsonb_array_elements_text(:'gr'::jsonb)),
                ARRAY(SELECT jsonb_array_elements_text(:'gd'::jsonb)), nullif(:'aa', ''), :'ar', ARRAY(SELECT jsonb_array_elements_text(:'as'::jsonb)), :'__actor')
        ON CONFLICT (client_id) DO UPDATE SET cloudflare_zones = EXCLUDED.cloudflare_zones, pages_projects = EXCLUDED.pages_projects, github_repos = EXCLUDED.github_repos,
          godaddy_domains = EXCLUDED.godaddy_domains, aws_account = EXCLUDED.aws_account, aws_region = EXCLUDED.aws_region, aws_services = EXCLUDED.aws_services,
          updated_by = EXCLUDED.updated_by, updated_at = now();
        SELECT 'null'::json;`, { c: clientId, ag: agency, z: arr(dom(b.cloudflareZones)), pp: arr(b.pagesProjects), gr: arr(b.githubRepos), gd: arr(dom(b.godaddyDomains)),
          aa: b.awsAccount, ar: b.awsRegion || 'us-east-2', as: arr(svc) });
    } catch (e) { throw new AuthError(400, dbMsg(e) ?? 'That didn’t save'); }
  }

  function addCredential(m: Member, clientId: string, provider: string, secret: string, note: string) {
    const agency = owner(m, clientId), pv = checkProvider(provider);
    if (pv === 'aws') { try { const k = JSON.parse(secret); if (!/^AKIA[A-Z0-9]{16}$/.test(k.id) || typeof k.secret !== 'string' || k.secret.length < 30) throw 0; } catch { throw new AuthError(400, 'For AWS, enter {"id":"AKIA…","secret":"…"} (an IAM user’s access key)'); } }
    else if (pv === 'godaddy') { try { const k = JSON.parse(secret); if (typeof k.key !== 'string' || typeof k.secret !== 'string' || k.key.length < 10 || k.secret.length < 10) throw 0; } catch { throw new AuthError(400, 'For GoDaddy, enter {"key":"…","secret":"…"} (a production API key)'); } }
    else if (secret.length < 20 || /\s/.test(secret)) throw new AuthError(400, 'That doesn’t look like a token');
    const ref = o.secrets.put(secret);
    let old: string | null = null;
    try {
      // Two statements: the partial unique index would see the old active row if both ran in one statement.
      old = tx<string | null>(m.email, `WITH r AS (UPDATE infra_credentials SET revoked_at = now() WHERE client_id = :'c'::uuid AND provider = :'p' AND revoked_at IS NULL RETURNING secret_ref)
          SELECT coalesce(max(secret_ref), '') AS old FROM r \\gset
        INSERT INTO infra_credentials (agency_id, client_id, provider, secret_ref, note, added_by) VALUES (:'ag'::uuid, :'c'::uuid, :'p', :'r', :'n', :'__actor');
        SELECT to_json(nullif(:'old', ''));`, { c: clientId, ag: agency, p: pv, r: ref, n: note.slice(0, 200) });
    } catch (e) { o.secrets.delete(ref); throw new AuthError(400, dbMsg(e) ?? 'That didn’t save'); }
    if (old) o.secrets.delete(old);
  }

  function revokeCredential(m: Member, id: string) {
    const c = q<{ client: string } | null>(`SELECT json_build_object('client', client_id) FROM infra_credentials WHERE id = :'i'::uuid AND revoked_at IS NULL;`, { i: id });
    if (!c) throw new AuthError(404, 'Not found');
    owner(m, c.client);
    const ref = tx<string | null>(m.email, `UPDATE infra_credentials SET revoked_at = now() WHERE id = :'i'::uuid AND revoked_at IS NULL RETURNING to_json(secret_ref);`, { i: id });
    if (ref) o.secrets.delete(ref);
  }

  async function read(m: Member, clientId: string, provider: string, what: string, target: string, params: Record<string, unknown> = {}) {
    owner(m, clientId);
    const pv = checkProvider(provider);
    if (!INFRA_READS[pv].includes(what)) throw new AuthError(400, 'Unknown look-up');
    if (!allowed(clientId, pv, what, pv === 'aws' ? '' : target)) throw new AuthError(403, 'That isn’t on this client’s allowed list');
    const d = await driver(clientId, pv);
    return (d as { read(w: string, t: string, p?: Record<string, unknown>): Promise<unknown> }).read(what, target, params);
  }

  /** Reads the current state and stores the change with its diff, waiting for the owner's approval. */
  async function propose(m: Member, clientId: string, provider: string, action: string, target: string, params: Record<string, unknown>) {
    const agency = owner(m, clientId), pv = checkProvider(provider);
    if (!INFRA_ACTIONS[pv].includes(action)) throw new AuthError(400, 'Unknown action');
    if (!allowed(clientId, pv, action, target)) throw new AuthError(403, 'That isn’t on this client’s allowed list');
    const plan = await (await driver(clientId, pv)).plan(action, target, params as Record<string, any>);
    try {
      return { id: tx<string>(m.email, `INSERT INTO infra_actions (agency_id, client_id, provider, action, target, params, summary, diff, destructive, proposed_by)
        VALUES (:'ag'::uuid, :'c'::uuid, :'p', :'a', :'t', :'pr'::jsonb, :'s', :'d', :'x'::boolean, :'__actor') RETURNING to_json(id);`,
        { ag: agency, c: clientId, p: pv, a: action, t: target, pr: JSON.stringify(plan.params), s: plan.summary.slice(0, 300), d: plan.diff.slice(0, 200_000), x: String(plan.destructive) }),
        summary: plan.summary, diff: plan.diff, destructive: plan.destructive };
    } catch (e) { throw new AuthError(400, dbMsg(e) ?? 'That couldn’t be proposed'); }
  }

  /** The owner's authenticator code (each code works once; 5 misses lock approvals for 15 minutes). */
  const misses = new Map<string, number[]>();
  function stepUp(personId: string, code: string) {
    const recent = (misses.get(personId) ?? []).filter(t => t > Date.now() - 15 * 60_000);
    if (recent.length >= 5) throw new AuthError(423, 'Too many wrong codes. Try again in 15 minutes.');
    const ref = q<string | null>(`SELECT to_json(totp_secret_ref) FROM person_sign_in WHERE person_id = :'p'::uuid;`, { p: personId });
    const st = ref ? matchTotp(fromBase32(o.secrets.get(ref)), code.replace(/\s/g, ''), now()) : null;
    if (st === null) { misses.set(personId, [...recent, Date.now()]); throw new AuthError(401, 'That code didn’t work. Use the newest code from your authenticator app.'); }
    if (!q<boolean>(`SELECT to_json(use_totp_step(:'p'::uuid, :'s'::bigint));`, { p: personId, s: String(st) })) throw new AuthError(401, 'That code was already used. Wait for the next one.');
  }
  const row = (m: Member, id: string) => {
    const r = q<{ clientId: string; provider: InfraProvider; action: string; target: string; params: Record<string, any>; destructive: boolean; status: string } | null>(
      `SELECT json_build_object('clientId', client_id, 'provider', provider, 'action', action, 'target', target, 'params', params, 'destructive', destructive, 'status', status) FROM infra_actions WHERE id = :'i'::uuid;`, { i: id });
    if (!r) throw new AuthError(404, 'Not found');
    owner(m, r.clientId);
    return r;
  };
  const step = (actor: string, id: string, sql: string, vars: Record<string, string> = {}) => {
    try { tx(actor, `${sql} SELECT 'null'::json;`, { ...vars, i: id }); } catch (e) { throw new AuthError(409, dbMsg(e) ?? 'That step isn’t allowed'); }
  };
  async function execute(actor: string, id: string, a: ReturnType<typeof row>) {
    step(actor, id, `UPDATE infra_actions SET status = 'running' WHERE id = :'i'::uuid;`);
    try {
      const result = await (await driver(a.clientId, a.provider)).run(a.action, a.target, a.params);
      step(actor, id, `UPDATE infra_actions SET status = 'done', finished_at = now(), result = :'r'::jsonb WHERE id = :'i'::uuid;`, { r: JSON.stringify(result ?? {}) });
      return { status: 'done', result };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      step(actor, id, `UPDATE infra_actions SET status = 'failed', finished_at = now(), result = :'r'::jsonb WHERE id = :'i'::uuid;`, { r: JSON.stringify({ error: msg.slice(0, 500) }) });
      return { status: 'failed', error: msg };
    }
  }
  /** Approve with an authenticator code; a non-destructive change runs right away. */
  async function approve(m: Member, id: string, code: string) {
    const a = row(m, id);
    if (a.status !== 'proposed') throw new AuthError(409, `It’s already ${a.status}`);
    stepUp(m.personId, code);
    step(m.email, id, `UPDATE infra_actions SET status = 'approved', approved_by = :'__actor', approved_at = now() WHERE id = :'i'::uuid;`);
    return a.destructive ? { status: 'approved', next: 'confirm' } : execute(m.email, id, a);
  }
  /** The second confirmation for destructive changes: type the target exactly. */
  async function confirm(m: Member, id: string, typed: string) {
    const a = row(m, id);
    if (!a.destructive || a.status !== 'approved') throw new AuthError(409, 'Only an approved destructive change needs this');
    if (typed.trim() !== a.target) throw new AuthError(400, `Type ${a.target} exactly to confirm`);
    step(m.email, id, `UPDATE infra_actions SET status = 'confirmed', confirmed_by = :'__actor', confirmed_at = now() WHERE id = :'i'::uuid;`);
    return execute(m.email, id, a);
  }
  function reject(m: Member, id: string) {
    row(m, id);
    step(m.email, id, `UPDATE infra_actions SET status = 'rejected' WHERE id = :'i'::uuid;`);
  }

  return { overview, saveScope, addCredential, revokeCredential, read, propose, approve, confirm, reject };
}
export type Infra = ReturnType<typeof createInfra>;
