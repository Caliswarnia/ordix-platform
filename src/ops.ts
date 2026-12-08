// Ops agent (Ordix staff only): DNS, Pages, code and hosting actions for clients Ordix operates under a
// written agreement (Echelon; the Health offer's marketing site and DNS). Never reachable by agency users.
//
// Reads run at once. Changes are proposed with a diff, approved by Ordix staff with an authenticator
// code, and — when destructive — confirmed a second time by typing the target; then the server runs them
// with that client's own least-privilege credential. The database enforces the allowed targets, the
// forbidden AWS accounts, the order of steps and the append-only history (010).
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { query, type DbConfig } from './db.ts';
import { AuthError, matchTotp, fromBase32 } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import { BRAND } from './brand.ts';

export type OpsFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
  Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
export type Provider = 'cloudflare' | 'github' | 'aws';
export interface Client { id: string; name: string; scope: string; cloudflareZones: string[]; pagesProjects: string[]; githubRepos: string[]; awsAccount: string | null; awsRegion: string; awsServices: string[] }
export interface Plan { summary: string; diff: string; destructive: boolean; params: Record<string, unknown> }

/** What can be read without approval, and what can be proposed. */
export const READS: Record<Provider, string[]> = {
  cloudflare: ['dns.list', 'pages.deployments'],
  github: ['github.commits', 'github.file'],
  aws: ['sts.identity', 'lightsail.instances', 'ses.identities', 's3.buckets'],
};
export const ACTIONS: Record<Provider, string[]> = {
  cloudflare: ['dns.upsert', 'dns.delete', 'pages.retry', 'pages.rollback'],
  github: ['github.put_file', 'github.delete_file'],
  aws: ['lightsail.snapshot', 'lightsail.reboot'],
};

/** A short line diff (longest common subsequence), with unchanged runs trimmed to 2 lines of context. */
export function lineDiff(before: string, after: string): string {
  const a = before.split('\n'), b = after.split('\n');
  if (a.length * b.length > 4_000_000) return `(file too large for a line diff: ${a.length} → ${b.length} lines)`;
  const n = a.length, m = b.length, L: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: string[] = []; let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { out.push('  ' + a[i]); i++; j++; }
    else if (i < n && (j >= m || L[i + 1][j] >= L[i][j + 1])) { out.push('- ' + a[i]); i++; }
    else { out.push('+ ' + b[j]); j++; }
  }
  const keep = out.map((l, k) => !l.startsWith('  ') || out.slice(Math.max(0, k - 2), k + 3).some(x => !x.startsWith('  ')));
  const lines: string[] = []; let skipped = 0;
  out.forEach((l, k) => { if (keep[k]) { if (skipped) lines.push(`  … ${skipped} unchanged lines`); skipped = 0; lines.push(l); } else skipped++; });
  return lines.join('\n') || '(no change)';
}

// ---------------------------------------------------------------------------
// AWS request signing (Signature Version 4), so no SDK is needed.
// ---------------------------------------------------------------------------
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s).digest();
export function signAws(o: { method: string; url: string; region: string; service: string; body: string; headers: Record<string, string>; key: { id: string; secret: string }; now: Date }): Record<string, string> {
  const u = new URL(o.url);
  const amz = o.now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''), day = amz.slice(0, 8);
  const headers: Record<string, string> = { ...o.headers, host: u.host, 'x-amz-date': amz, ...(o.service === 's3' ? { 'x-amz-content-sha256': sha256(o.body) } : {}) };
  const names = Object.keys(headers).map(h => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const qs = [...u.searchParams].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  const canonical = [o.method, u.pathname || '/', qs, names.map(n => `${n}:${lower[n]}\n`).join(''), names.join(';'), sha256(o.body)].join('\n');
  const scope = `${day}/${o.region}/${o.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amz, scope, sha256(canonical)].join('\n');
  const kSign = hmac(hmac(hmac(hmac('AWS4' + o.key.secret, day), o.region), o.service), 'aws4_request');
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${o.key.id}/${scope}, SignedHeaders=${names.join(';')}, Signature=${createHmac('sha256', kSign).update(toSign).digest('hex')}` };
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------
// DNS records that carry company email; changing them is treated as destructive (second confirmation).
const MAIL_RECORD = (r: { type: string; name: string; content?: string }) =>
  r.type === 'MX' || /^(autodiscover|_dmarc|selector\d\._domainkey|enterpriseregistration|enterpriseenrollment)\./i.test(r.name) || /^"?v=spf1/i.test(r.content ?? '');

export function providers(f: OpsFetch, now: () => Date) {
  async function call(url: string, init: { method?: string; headers?: Record<string, string>; body?: string }, label: string) {
    const r = await f(url, init); const text = await r.text();
    let data: any; try { data = text ? JSON.parse(text) : {}; } catch { data = text; }
    if (!r.ok) {
      const msg = (data && (data.errors?.[0]?.message || data.message || data.Message || data.__type)) || (typeof data === 'string' ? data.match(/<Message>([^<]+)/)?.[1] : '') || `HTTP ${r.status}`;
      throw new AuthError(502, `${label}: ${String(msg).slice(0, 200)}`);
    }
    return data;
  }

  // Cloudflare: an API token limited to the client's zone (DNS edit) and Pages.
  const cf = (token: string) => {
    const h = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const api = (path: string, init: { method?: string; body?: string } = {}) => call(`https://api.cloudflare.com/client/v4${path}`, { ...init, headers: h }, 'Cloudflare');
    const zoneId = async (zone: string) => { const d = await api(`/zones?name=${encodeURIComponent(zone)}`); if (!d.result?.[0]) throw new AuthError(404, `Zone ${zone} isn’t visible to this token`); return d.result[0].id as string; };
    const account = async () => { const d = await api('/accounts'); if (!d.result?.[0]) throw new AuthError(404, 'No Cloudflare account visible to this token'); return d.result[0].id as string; };
    const records = async (zone: string) => ((await api(`/zones/${await zoneId(zone)}/dns_records?per_page=500`)).result as any[])
      .map(r => ({ id: r.id, type: r.type, name: r.name, content: r.content, ttl: r.ttl, proxied: r.proxied, priority: r.priority }));
    const fqdn = (zone: string, name: string) => (name === '@' || name === '' ? zone : name.endsWith(zone) ? name : `${name}.${zone}`).toLowerCase();
    return {
      async read(what: string, target: string) {
        if (what === 'dns.list') return records(target);
        if (what === 'pages.deployments') {
          const d = await api(`/accounts/${await account()}/pages/projects/${encodeURIComponent(target)}/deployments?per_page=10`);
          return (d.result as any[]).map(x => ({ id: x.id, env: x.environment, branch: x.deployment_trigger?.metadata?.branch, commit: x.deployment_trigger?.metadata?.commit_hash?.slice(0, 7),
            message: x.deployment_trigger?.metadata?.commit_message?.split('\n')[0], status: x.latest_stage?.status, at: x.created_on, url: x.url }));
        }
        throw new AuthError(400, 'Unknown read');
      },
      async plan(action: string, target: string, p: Record<string, any>): Promise<Plan> {
        if (action === 'dns.upsert' || action === 'dns.delete') {
          const type = String(p.type ?? '').toUpperCase(), name = fqdn(target, String(p.name ?? ''));
          if (!/^(A|AAAA|CNAME|TXT|MX|CAA|SRV|NS)$/.test(type)) throw new AuthError(400, 'Record type must be A, AAAA, CNAME, TXT, MX, CAA, SRV or NS');
          if (!name.endsWith(target)) throw new AuthError(400, 'The record must be inside the zone');
          const existing = (await records(target)).filter(r => r.type === type && r.name.toLowerCase() === name);
          const show = (r: any) => `${r.type} ${r.name} → ${r.content}${r.priority != null ? ` (priority ${r.priority})` : ''} · ttl ${r.ttl === 1 ? 'auto' : r.ttl} · ${r.proxied ? 'PROXIED' : 'DNS only'}`;
          if (action === 'dns.delete') {
            if (!existing.length) throw new AuthError(404, `No ${type} record named ${name}`);
            const pick = p.content ? existing.filter(r => r.content === p.content) : existing;
            if (pick.length !== 1) throw new AuthError(400, 'More than one record matches; give the content of the one to delete');
            return { summary: `Delete ${type} ${name}`, diff: '- ' + show(pick[0]), destructive: true, params: { type, name, id: pick[0].id } };
          }
          if (typeof p.content !== 'string' || !p.content.trim()) throw new AuthError(400, 'Give the record content');
          // Every record stays DNS only (grey cloud) unless the proposal says otherwise on purpose.
          const rec = { type, name, content: p.content.trim(), ttl: Number(p.ttl ?? 1), proxied: p.proxied === true, ...(type === 'MX' ? { priority: Number(p.priority ?? 10) } : {}) };
          const same = p.replaceContent ? existing.filter(r => r.content === p.replaceContent) : type === 'TXT' || type === 'MX' ? existing.filter(r => r.content === rec.content) : existing;
          if (same.length > 1) throw new AuthError(400, 'More than one record matches; give replaceContent');
          const old = same[0];
          const mail = MAIL_RECORD(rec) || Boolean(old && MAIL_RECORD(old));
          return { summary: `${old ? 'Change' : 'Add'} ${type} ${name}${mail ? ' (company email record: needs a second confirmation)' : ''}`,
                   diff: (old ? '- ' + show(old) + '\n' : '') + '+ ' + show(rec), destructive: mail, params: { ...rec, id: old?.id ?? null } };
        }
        if (action === 'pages.retry' || action === 'pages.rollback') {
          if (!/^[0-9a-f-]{36}$/.test(String(p.deploymentId ?? ''))) throw new AuthError(400, 'Give the deploymentId from the deployments list');
          const list = await this.read('pages.deployments', target) as any[];
          const d = list.find(x => x.id === p.deploymentId); if (!d) throw new AuthError(404, 'That deployment isn’t among the last 10');
          return { summary: `${action === 'pages.retry' ? 'Rebuild' : 'Roll back the live site to'} ${target} deployment ${d.commit ?? d.id.slice(0, 8)} (${d.message ?? d.branch ?? ''})`,
                   diff: action === 'pages.rollback' ? `- live: ${list.find(x => x.env === 'production')?.commit ?? '?'}\n+ live: ${d.commit}` : `rebuild ${d.commit}`,
                   destructive: action === 'pages.rollback', params: { deploymentId: d.id } };
        }
        throw new AuthError(400, 'Unknown action');
      },
      async run(action: string, target: string, p: Record<string, any>) {
        if (action === 'dns.upsert') {
          const z = await zoneId(target), { id, ...rec } = p;
          const r = await api(id ? `/zones/${z}/dns_records/${id}` : `/zones/${z}/dns_records`, { method: id ? 'PUT' : 'POST', body: JSON.stringify(rec) });
          return { id: r.result?.id };
        }
        if (action === 'dns.delete') { await api(`/zones/${await zoneId(target)}/dns_records/${p.id}`, { method: 'DELETE' }); return { deleted: p.id }; }
        if (action === 'pages.retry' || action === 'pages.rollback') {
          const r = await api(`/accounts/${await account()}/pages/projects/${encodeURIComponent(target)}/deployments/${p.deploymentId}/${action === 'pages.retry' ? 'retry' : 'rollback'}`, { method: 'POST' });
          return { deployment: r.result?.id, url: r.result?.url };
        }
        throw new AuthError(400, 'Unknown action');
      },
    };
  };

  // GitHub: a fine-grained token limited to the client's repositories (Contents read and write).
  const gh = (token: string) => {
    const h = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'ordix-ops', 'content-type': 'application/json' };
    const api = (path: string, init: { method?: string; body?: string } = {}) => call(`https://api.github.com${path}`, { ...init, headers: h }, 'GitHub');
    const path = (p: unknown) => { const s = String(p ?? ''); if (!s || s.startsWith('/') || s.split('/').includes('..')) throw new AuthError(400, 'Give a file path inside the repository'); return s.split('/').map(encodeURIComponent).join('/'); };
    const file = async (repo: string, p: string, ref: string) => {
      try { const d = await api(`/repos/${repo}/contents/${path(p)}?ref=${encodeURIComponent(ref)}`); return { sha: d.sha as string, text: Buffer.from(d.content ?? '', 'base64').toString('utf8') }; }
      catch (e) { if (e instanceof AuthError && /Not Found/.test(e.message)) return null; throw e; }
    };
    const branchOf = async (repo: string, b: unknown) => String(b || (await api(`/repos/${repo}`)).default_branch);
    return {
      async read(what: string, target: string, p: Record<string, any> = {}) {
        if (what === 'github.commits') return ((await api(`/repos/${target}/commits?per_page=10${p.branch ? `&sha=${encodeURIComponent(p.branch)}` : ''}`)) as any[])
          .map(c => ({ sha: c.sha.slice(0, 7), message: c.commit.message.split('\n')[0], author: c.commit.author?.name, at: c.commit.author?.date }));
        if (what === 'github.file') { const f = await file(target, p.path, await branchOf(target, p.branch)); if (!f) throw new AuthError(404, 'No such file'); return { text: f.text.slice(0, 200_000) }; }
        throw new AuthError(400, 'Unknown read');
      },
      async plan(action: string, target: string, p: Record<string, any>): Promise<Plan> {
        const branch = await branchOf(target, p.branch), cur = await file(target, p.path, branch);
        const message = String(p.message ?? '').trim();
        if (!message) throw new AuthError(400, 'Give a commit message');
        if (action === 'github.put_file') {
          if (typeof p.content !== 'string') throw new AuthError(400, 'Give the new file content');
          if (cur && cur.text === p.content) throw new AuthError(400, 'That’s the same as the current file');
          return { summary: `${cur ? 'Change' : 'Add'} ${p.path} on ${target} (${branch}): ${message}`, diff: lineDiff(cur?.text ?? '', p.content), destructive: false,
                   params: { path: p.path, branch, message, content: p.content, sha: cur?.sha ?? null } };
        }
        if (action === 'github.delete_file') {
          if (!cur) throw new AuthError(404, 'No such file');
          return { summary: `Delete ${p.path} on ${target} (${branch}): ${message}`, diff: lineDiff(cur.text, ''), destructive: true, params: { path: p.path, branch, message, sha: cur.sha } };
        }
        throw new AuthError(400, 'Unknown action');
      },
      async run(action: string, target: string, p: Record<string, any>) {
        // The file's version at proposal time is sent, so GitHub refuses if it changed since the diff was shown.
        const author = { name: BRAND + ' Ops', email: 'ops@ordixit.com' };
        if (action === 'github.put_file') {
          const r = await api(`/repos/${target}/contents/${path(p.path)}`, { method: 'PUT', body: JSON.stringify({ message: p.message, branch: p.branch, content: Buffer.from(p.content, 'utf8').toString('base64'), committer: author, ...(p.sha ? { sha: p.sha } : {}) }) });
          return { commit: r.commit?.sha?.slice(0, 7), url: r.commit?.html_url };
        }
        if (action === 'github.delete_file') {
          const r = await api(`/repos/${target}/contents/${path(p.path)}`, { method: 'DELETE', body: JSON.stringify({ message: p.message, branch: p.branch, sha: p.sha, committer: author }) });
          return { commit: r.commit?.sha?.slice(0, 7) };
        }
        throw new AuthError(400, 'Unknown action');
      },
    };
  };

  // AWS: an IAM user's access key limited to the client's Lightsail/S3/SES resources.
  const aws = (keyJson: string, c: Client) => {
    const key = JSON.parse(keyJson) as { id: string; secret: string };
    const req = (service: string, host: string, method: string, path: string, body: string, headers: Record<string, string>, region = c.awsRegion) => {
      const url = `https://${host}${path}`;
      return call(url, { method, body: body || undefined, headers: signAws({ method, url, region, service, body, headers, key, now: now() }) }, 'AWS');
    };
    const lightsail = (op: string, body: object) => req('lightsail', `lightsail.${c.awsRegion}.amazonaws.com`, 'POST', '/', JSON.stringify(body),
      { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `Lightsail_20161128.${op}` });
    const identity = async () => {
      const x = await req('sts', 'sts.amazonaws.com', 'POST', '/', 'Action=GetCallerIdentity&Version=2011-06-15', { 'content-type': 'application/x-www-form-urlencoded' }, 'us-east-1');
      return { account: String(x).match(/<Account>(\d{12})<\/Account>/)?.[1] ?? '', arn: String(x).match(/<Arn>([^<]+)<\/Arn>/)?.[1] ?? '' };
    };
    return {
      identity,
      async read(what: string) {
        if (what === 'sts.identity') return identity();
        if (what === 'lightsail.instances') return ((await lightsail('GetInstances', {})).instances as any[] ?? []).map(i => ({ name: i.name, state: i.state?.name, ip: i.publicIpAddress, bundle: i.bundleId, blueprint: i.blueprintName }));
        if (what === 'ses.identities') return ((await req('ses', `email.${c.awsRegion}.amazonaws.com`, 'GET', '/v2/email/identities', '', {})).EmailIdentities as any[] ?? [])
          .map(i => ({ identity: i.IdentityName, type: i.IdentityType, sending: i.SendingEnabled, status: i.VerificationStatus }));
        if (what === 's3.buckets') return [...String(await req('s3', 's3.amazonaws.com', 'GET', '/', '', {}, 'us-east-1')).matchAll(/<Name>([^<]+)<\/Name>/g)].map(m => m[1]);
        throw new AuthError(400, 'Unknown read');
      },
      async plan(action: string, target: string, p: Record<string, any>): Promise<Plan> {
        const inst = ((await lightsail('GetInstances', {})).instances as any[] ?? []).find(i => i.name === target);
        if (!inst) throw new AuthError(404, `No Lightsail instance named ${target} in ${c.awsRegion}`);
        if (action === 'lightsail.snapshot') {
          const name = String(p.snapshotName || `${target}-${now().toISOString().slice(0, 10)}`);
          if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{1,254}$/.test(name)) throw new AuthError(400, 'Snapshot names use letters, numbers, dots, dashes and underscores');
          return { summary: `Snapshot Lightsail ${target} as ${name}`, diff: `+ snapshot ${name} of ${target} (${inst.state?.name})`, destructive: false, params: { snapshotName: name } };
        }
        if (action === 'lightsail.reboot') return { summary: `Reboot Lightsail ${target} (the site is down for a minute or two)`, diff: `${inst.state?.name} → rebooting → running`, destructive: true, params: {} };
        throw new AuthError(400, 'Unknown action');
      },
      async run(action: string, target: string, p: Record<string, any>) {
        if (action === 'lightsail.snapshot') { const r = await lightsail('CreateInstanceSnapshot', { instanceName: target, instanceSnapshotName: p.snapshotName }); return { operation: r.operations?.[0]?.id }; }
        if (action === 'lightsail.reboot') { const r = await lightsail('RebootInstance', { instanceName: target }); return { operation: r.operations?.[0]?.id }; }
        throw new AuthError(400, 'Unknown action');
      },
    };
  };
  // GoDaddy: a production API key and secret (sso-key). GoDaddy's PUT replaces every record of a type and name, so
  // the plan computes the full new set and shows it as the diff.
  const gd = (keyJson: string) => {
    const k = JSON.parse(keyJson) as { key: string; secret: string };
    const h = { authorization: `sso-key ${k.key}:${k.secret}`, accept: 'application/json', 'content-type': 'application/json' };
    const api = (path: string, init: { method?: string; body?: string } = {}) => call(`https://api.godaddy.com/v1${path}`, { ...init, headers: h }, 'GoDaddy');
    const host = (domain: string, name: unknown) => { const s = String(name ?? '').trim().toLowerCase().replace(/\.$/, '');
      const n = s === '' || s === '@' || s === domain ? '@' : s.endsWith('.' + domain) ? s.slice(0, -domain.length - 1) : s;
      if (!/^(@|\*|[a-z0-9_*]([a-z0-9_.-]{0,250}[a-z0-9_])?)$/.test(n)) throw new AuthError(400, 'Give a record name inside the domain, like @ or www');
      return n; };
    const list = async (domain: string) => ((await api(`/domains/${encodeURIComponent(domain)}/records`)) as any[])
      .map(r => ({ type: r.type, name: r.name, data: r.data, ttl: r.ttl, ...(r.priority != null ? { priority: r.priority } : {}) }));
    const show = (r: any) => `${r.type} ${r.name} → ${r.data}${r.priority != null ? ` (priority ${r.priority})` : ''} · ttl ${r.ttl}`;
    const path = (domain: string, type: string, name: string) => `/domains/${encodeURIComponent(domain)}/records/${type}/${encodeURIComponent(name)}`;
    return {
      async read(what: string, target: string) {
        if (what === 'godaddy.dns_list') return list(target);
        if (what === 'godaddy.domain') { const d = await api(`/domains/${encodeURIComponent(target)}`);
          return { domain: d.domain, status: d.status, expires: d.expires, renewAuto: d.renewAuto, locked: d.locked, nameServers: d.nameServers, privacy: d.privacy }; }
        throw new AuthError(400, 'Unknown read');
      },
      async plan(action: string, target: string, p: Record<string, any>): Promise<Plan> {
        if (action === 'godaddy.nameservers') {
          const ns = (Array.isArray(p.nameServers) ? p.nameServers : String(p.nameServers ?? '').split(/[\s,]+/)).map((x: unknown) => String(x).trim().toLowerCase().replace(/\.$/, '')).filter(Boolean);
          if (ns.length < 2 || ns.length > 13 || ns.some((x: string) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(x))) throw new AuthError(400, 'Give at least two name servers, like ada.ns.cloudflare.com');
          const cur = (await this.read('godaddy.domain', target) as any).nameServers ?? [];
          return { summary: `Point ${target} at new name servers (moves all of its DNS; needs a second confirmation)`, diff: cur.map((x: string) => '- ' + x).concat(ns.map((x: string) => '+ ' + x)).join('\n'),
                   destructive: true, params: { nameServers: ns } };
        }
        if (action !== 'godaddy.dns_upsert' && action !== 'godaddy.dns_delete') throw new AuthError(400, 'Unknown action');
        const type = String(p.type ?? '').toUpperCase(), name = host(target, p.name);
        if (!/^(A|AAAA|CNAME|TXT|MX|CAA|SRV|NS)$/.test(type)) throw new AuthError(400, 'Record type must be A, AAAA, CNAME, TXT, MX, CAA, SRV or NS');
        const existing = (await list(target)).filter(r => r.type === type && r.name.toLowerCase() === name);
        let next: any[];
        if (action === 'godaddy.dns_delete') {
          const pick = p.content ? existing.filter(r => r.data === p.content) : existing;
          if (!pick.length) throw new AuthError(404, `No ${type} record named ${name}`);
          if (pick.length > 1) throw new AuthError(400, 'More than one record matches; give the content of the one to delete');
          next = existing.filter(r => r !== pick[0]);
        } else {
          if (typeof p.content !== 'string' || !p.content.trim()) throw new AuthError(400, 'Give the record content');
          const rec = { type, name, data: p.content.trim(), ttl: Math.max(600, Number(p.ttl ?? 3600) || 3600), ...(type === 'MX' ? { priority: Number(p.priority ?? 10) } : {}) };
          const drop = p.replaceContent ? existing.filter(r => r.data === p.replaceContent) : type === 'TXT' || type === 'MX' || type === 'NS' ? existing.filter(r => r.data === rec.data) : existing;
          if (p.replaceContent && !drop.length) throw new AuthError(404, 'No record has that replaceContent');
          next = existing.filter(r => !drop.includes(r)).concat([rec]);
        }
        const mail = [...existing, ...next].some(r => MAIL_RECORD({ type: r.type, name: r.name === '@' ? target : `${r.name}.${target}`, content: r.data }));
        const removed = existing.filter(r => !next.includes(r)), added = next.filter(r => !existing.includes(r));
        const diff = removed.map(r => '- ' + show(r)).concat(added.map(r => '+ ' + show(r))).join('\n') || '(no change)';
        if (diff === '(no change)') throw new AuthError(400, 'That record is already there');
        return { summary: `${action === 'godaddy.dns_delete' ? 'Delete' : existing.length && removed.length ? 'Change' : 'Add'} ${type} ${name === '@' ? target : `${name}.${target}`}${mail ? ' (company email record: needs a second confirmation)' : ''}`,
                 diff, destructive: mail || action === 'godaddy.dns_delete', params: { type, name, records: next.map(r => ({ data: r.data, ttl: r.ttl, ...(r.priority != null ? { priority: r.priority } : {}) })) } };
      },
      async run(action: string, target: string, p: Record<string, any>) {
        if (action === 'godaddy.nameservers') { await api(`/domains/${encodeURIComponent(target)}`, { method: 'PATCH', body: JSON.stringify({ nameServers: p.nameServers }) }); return { nameServers: p.nameServers }; }
        if (p.records.length) await api(path(target, p.type, p.name), { method: 'PUT', body: JSON.stringify(p.records) });
        else await api(path(target, p.type, p.name), { method: 'DELETE' });
        return { type: p.type, name: p.name, records: p.records.length };
      },
    };
  };
  return { cf, gh, aws, gd };
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------
export function createOps(o: { db: DbConfig; secrets: SecretStore; fetchFn?: OpsFetch; now?: () => Date }) {
  const now = o.now ?? (() => new Date());
  const f: OpsFetch = o.fetchFn ?? ((u, i) => fetch(u, i as RequestInit) as unknown as ReturnType<OpsFetch>);
  const p = providers(f, now);
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const tx = <T>(actor: string, sql: string, vars: Record<string, string> = {}) =>
    q<T>(`BEGIN; SELECT set_config('app.actor', :'__actor', true) \\g /dev/null\n${sql}\nCOMMIT;`, { ...vars, __actor: actor });
  const dbMsg = (e: unknown) => String((e as { stderr?: string }).stderr ?? '').match(/ERROR:\s+(.*)/)?.[1]?.trim();

  /** Ordix staff only (by person, whatever agency workspace they're in). */
  const isStaff = (personId: string) => q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM ordix_staff WHERE person_id = :'p'::uuid));`, { p: personId });
  const requireStaff = (personId: string) => { if (!isStaff(personId)) throw new AuthError(404, 'Not found'); };

  const client = (id: string) => {
    const c = q<Client | null>(`SELECT json_build_object('id', id, 'name', name, 'scope', scope, 'cloudflareZones', cloudflare_zones, 'pagesProjects', pages_projects,
      'githubRepos', github_repos, 'awsAccount', aws_account, 'awsRegion', aws_region, 'awsServices', aws_services) FROM ops_clients WHERE id = :'c'::uuid AND active;`, { c: id });
    if (!c) throw new AuthError(404, 'No such ops client');
    return c;
  };
  const credential = (clientId: string, provider: Provider) => {
    const ref = q<string | null>(`SELECT to_json(secret_ref) FROM ops_credentials WHERE client_id = :'c'::uuid AND provider = :'p' AND revoked_at IS NULL;`, { c: clientId, p: provider });
    if (!ref) throw new AuthError(409, `Add this client’s ${provider} credential first`);
    return o.secrets.get(ref);
  };
  const allowed = (c: Client, provider: Provider, what: string, target: string) =>
    q<boolean>(`SELECT to_json(coalesce(ops_target_allowed(:'c'::uuid, :'p', :'w', :'t'), false));`, { c: c.id, p: provider, w: what, t: target });
  async function driver(c: Client, provider: Provider) {
    if (provider === 'cloudflare') return p.cf(credential(c.id, provider));
    if (provider === 'github') return p.gh(credential(c.id, provider));
    // An AWS key must belong to the client's own account, never a forbidden one (checked on every use).
    const a = p.aws(credential(c.id, provider), c);
    const who = await a.identity();
    const bad = q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM ops_forbidden_accounts WHERE aws_account = :'a'));`, { a: who.account });
    if (bad || who.account !== c.awsAccount) throw new AuthError(403, `This AWS key belongs to account ${who.account || 'unknown'}, not the client’s; nothing was done`);
    return a;
  }
  const checkProvider = (provider: string): Provider => { if (!['cloudflare', 'github', 'aws'].includes(provider)) throw new AuthError(400, 'Choose cloudflare, github or aws'); return provider as Provider; };

  function overview(personId: string) {
    requireStaff(personId);
    return q(`SELECT json_build_object(
      'clients', (SELECT coalesce(json_agg(json_build_object('id', c.id, 'name', c.name, 'agreement', c.agreement, 'scope', c.scope, 'cloudflareZones', c.cloudflare_zones,
          'pagesProjects', c.pages_projects, 'githubRepos', c.github_repos, 'awsAccount', c.aws_account, 'awsRegion', c.aws_region, 'awsServices', c.aws_services, 'active', c.active,
          'credentials', (SELECT coalesce(json_agg(json_build_object('id', k.id, 'provider', k.provider, 'note', k.note, 'addedBy', k.added_by, 'addedAt', k.added_at) ORDER BY k.provider), '[]')
                          FROM ops_credentials k WHERE k.client_id = c.id AND k.revoked_at IS NULL)) ORDER BY c.name), '[]') FROM ops_clients c),
      'actions', (SELECT coalesce(json_agg(x ORDER BY x.proposed_at DESC), '[]') FROM (SELECT a.id, a.client_id AS "clientId", c.name AS client, a.provider, a.action, a.target, a.summary, a.diff,
          a.destructive, a.status, a.proposed_by AS "proposedBy", a.proposed_at, a.approved_by AS "approvedBy", a.confirmed_by AS "confirmedBy", a.finished_at AS "finishedAt", a.result
          FROM ops_actions a JOIN ops_clients c ON c.id = a.client_id ORDER BY a.proposed_at DESC LIMIT 50) x),
      'tokens', (SELECT coalesce(json_agg(json_build_object('id', id, 'name', name, 'createdBy', created_by, 'createdAt', created_at)), '[]') FROM ops_agent_tokens WHERE revoked_at IS NULL),
      'forbidden', (SELECT coalesce(json_agg(json_build_object('account', aws_account, 'reason', reason)), '[]') FROM ops_forbidden_accounts),
      'reads', :'reads'::json, 'actionsAvailable', :'acts'::json);`, { reads: JSON.stringify(READS), acts: JSON.stringify(ACTIONS) });
  }

  function saveClient(personId: string, actor: string, b: { id?: string; name: string; agreement: string; scope: string; cloudflareZones: string[]; pagesProjects: string[]; githubRepos: string[]; awsAccount: string; awsRegion: string; awsServices: string[] }) {
    requireStaff(personId);
    const v = { id: b.id ?? '', n: b.name, ag: b.agreement, sc: b.scope, z: JSON.stringify(b.cloudflareZones.map(s => s.toLowerCase())), pp: JSON.stringify(b.pagesProjects),
                gr: JSON.stringify(b.githubRepos), aa: b.awsAccount, ar: b.awsRegion || 'us-east-2', as: JSON.stringify(b.awsServices) };
    const arr = (k: string) => `ARRAY(SELECT jsonb_array_elements_text(:'${k}'::jsonb))`;
    try {
      return tx<string>(actor, b.id
        ? `UPDATE ops_clients SET name = :'n', agreement = :'ag', scope = :'sc', cloudflare_zones = ${arr('z')}, pages_projects = ${arr('pp')}, github_repos = ${arr('gr')},
             aws_account = nullif(:'aa', ''), aws_region = :'ar', aws_services = ${arr('as')} WHERE id = :'id'::uuid RETURNING to_json(id);`
        : `INSERT INTO ops_clients (name, agreement, scope, cloudflare_zones, pages_projects, github_repos, aws_account, aws_region, aws_services)
             VALUES (:'n', :'ag', :'sc', ${arr('z')}, ${arr('pp')}, ${arr('gr')}, nullif(:'aa', ''), :'ar', ${arr('as')}) RETURNING to_json(id);`, v);
    } catch (e) { throw new AuthError(400, dbMsg(e) ?? 'That didn’t save'); }
  }

  function addCredential(personId: string, actor: string, clientId: string, provider: string, secret: string, note: string) {
    requireStaff(personId); client(clientId);
    const pv = checkProvider(provider);
    if (pv === 'aws') { try { const k = JSON.parse(secret); if (!/^AKIA[A-Z0-9]{16}$/.test(k.id) || typeof k.secret !== 'string') throw 0; } catch { throw new AuthError(400, 'For AWS, enter {"id":"AKIA…","secret":"…"}'); } }
    else if (secret.length < 20) throw new AuthError(400, 'That doesn’t look like a token');
    const ref = o.secrets.put(secret);
    try {
      tx(actor, `UPDATE ops_credentials SET revoked_at = now() WHERE client_id = :'c'::uuid AND provider = :'p' AND revoked_at IS NULL;
        INSERT INTO ops_credentials (client_id, provider, secret_ref, note, added_by) VALUES (:'c'::uuid, :'p', :'r', :'n', :'a'); SELECT 'null'::json;`,
        { c: clientId, p: pv, r: ref, n: note.slice(0, 200), a: actor });
    } catch (e) { o.secrets.delete(ref); throw new AuthError(400, dbMsg(e) ?? 'That didn’t save'); }
    // The replaced credential's secret is removed from the store (its row stays, revoked).
  }
  function revokeCredential(personId: string, actor: string, id: string) {
    requireStaff(personId);
    const ref = tx<string | null>(actor, `UPDATE ops_credentials SET revoked_at = now() WHERE id = :'i'::uuid AND revoked_at IS NULL RETURNING to_json(secret_ref);`, { i: id });
    if (!ref) throw new AuthError(404, 'Not found');
    o.secrets.delete(ref);
  }

  async function read(clientId: string, provider: string, what: string, target: string, params: Record<string, unknown> = {}) {
    const c = client(clientId), pv = checkProvider(provider);
    if (!READS[pv].includes(what)) throw new AuthError(400, 'Unknown read');
    const ok = pv === 'aws' && what === 'sts.identity' ? c.scope === 'full' && Boolean(c.awsAccount) : allowed(c, pv, what, pv === 'aws' ? (c.awsAccount ?? '') : target);
    if (!ok) throw new AuthError(403, 'That target isn’t in this client’s allowed list');
    const d = await driver(c, pv);
    return (d as { read(w: string, t: string, p?: Record<string, unknown>): Promise<unknown> }).read(what, target, params);
  }

  /** Proposes a change: reads the current state and stores the diff. The agent token may do this. */
  async function propose(actor: string, clientId: string, provider: string, action: string, target: string, params: Record<string, unknown>) {
    const c = client(clientId), pv = checkProvider(provider);
    if (!ACTIONS[pv].includes(action)) throw new AuthError(400, 'Unknown action');
    if (!allowed(c, pv, action, target)) throw new AuthError(403, 'That target isn’t in this client’s allowed list');
    const plan = await (await driver(c, pv)).plan(action, target, params as Record<string, any>);
    return tx<string>(actor, `INSERT INTO ops_actions (client_id, provider, action, target, params, summary, diff, destructive, proposed_by)
      VALUES (:'c'::uuid, :'p', :'a', :'t', :'pr'::jsonb, :'s', :'d', :'x'::boolean, :'by') RETURNING to_json(id);`,
      { c: clientId, p: pv, a: action, t: target, pr: JSON.stringify(plan.params), s: plan.summary.slice(0, 300), d: plan.diff.slice(0, 200_000), x: String(plan.destructive), by: actor });
  }

  /** An authenticator code from the approving staff member (each code works once; 5 misses lock it for 15 minutes). */
  const misses = new Map<string, number[]>();
  function stepUp(personId: string, code: string) {
    const recent = (misses.get(personId) ?? []).filter(t => t > Date.now() - 15 * 60_000);
    if (recent.length >= 5) throw new AuthError(423, 'Too many wrong codes. Try again in 15 minutes.');
    const ref = q<string | null>(`SELECT to_json(totp_secret_ref) FROM person_sign_in WHERE person_id = :'p'::uuid;`, { p: personId });
    const step = ref ? matchTotp(fromBase32(o.secrets.get(ref)), code.replace(/\s/g, ''), now()) : null;
    if (step === null) { misses.set(personId, [...recent, Date.now()]); throw new AuthError(401, 'That code didn’t work. Use the newest code from your authenticator app.'); }
    if (!q<boolean>(`SELECT to_json(use_totp_step(:'p'::uuid, :'s'::bigint));`, { p: personId, s: String(step) })) throw new AuthError(401, 'That code was already used. Wait for the next one.');
  }
  const row = (id: string) => {
    const r = q<{ clientId: string; provider: Provider; action: string; target: string; params: Record<string, any>; destructive: boolean; status: string } | null>(
      `SELECT json_build_object('clientId', client_id, 'provider', provider, 'action', action, 'target', target, 'params', params, 'destructive', destructive, 'status', status) FROM ops_actions WHERE id = :'i'::uuid;`, { i: id });
    if (!r) throw new AuthError(404, 'Not found');
    return r;
  };
  const step = (actor: string, id: string, sql: string, vars: Record<string, string> = {}) => {
    try { tx(actor, `${sql} SELECT 'null'::json;`, { ...vars, i: id }); } catch (e) { throw new AuthError(409, dbMsg(e) ?? 'That step isn’t allowed'); }
  };

  async function execute(actor: string, id: string) {
    const a = row(id);
    step(actor, id, `UPDATE ops_actions SET status = 'running' WHERE id = :'i'::uuid;`);
    try {
      const d = await driver(client(a.clientId), a.provider);
      const result = await d.run(a.action, a.target, a.params);
      step(actor, id, `UPDATE ops_actions SET status = 'done', finished_at = now(), result = :'r'::jsonb WHERE id = :'i'::uuid;`, { r: JSON.stringify(result ?? {}) });
      return { status: 'done', result };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      step(actor, id, `UPDATE ops_actions SET status = 'failed', finished_at = now(), result = :'r'::jsonb WHERE id = :'i'::uuid;`, { r: JSON.stringify({ error: msg.slice(0, 500) }) });
      return { status: 'failed', error: msg };
    }
  }

  /** Approve with an authenticator code; a non-destructive action runs right away. */
  async function approve(personId: string, actor: string, id: string, code: string) {
    requireStaff(personId);
    const a = row(id);
    if (a.status !== 'proposed') throw new AuthError(409, `It’s already ${a.status}`);
    stepUp(personId, code);
    step(actor, id, `UPDATE ops_actions SET status = 'approved', approved_by = :'by', approved_at = now() WHERE id = :'i'::uuid;`, { by: actor });
    return a.destructive ? { status: 'approved', next: 'confirm' } : execute(actor, id);
  }
  /** The second confirmation for destructive actions: type the target exactly. */
  async function confirm(personId: string, actor: string, id: string, typed: string) {
    requireStaff(personId);
    const a = row(id);
    if (!a.destructive || a.status !== 'approved') throw new AuthError(409, 'Only an approved destructive action needs this');
    if (typed.trim() !== a.target) throw new AuthError(400, `Type ${a.target} exactly to confirm`);
    step(actor, id, `UPDATE ops_actions SET status = 'confirmed', confirmed_by = :'by', confirmed_at = now() WHERE id = :'i'::uuid;`, { by: actor });
    return execute(actor, id);
  }
  function reject(personId: string, actor: string, id: string) {
    requireStaff(personId);
    step(actor, id, `UPDATE ops_actions SET status = 'rejected' WHERE id = :'i'::uuid;`);
  }

  // Agent tokens: the agent can read and propose, nothing else.
  function createToken(personId: string, actor: string, name: string) {
    requireStaff(personId);
    const token = 'ordix_ops_' + randomBytes(24).toString('base64url');
    tx(actor, `INSERT INTO ops_agent_tokens (name, token_sha256, created_by) VALUES (:'n', :'h', :'by'); SELECT 'null'::json;`, { n: name.slice(0, 80) || 'Ops agent', h: sha256(token), by: actor });
    return { token };
  }
  function revokeToken(personId: string, actor: string, id: string) {
    requireStaff(personId);
    if (!tx(actor, `UPDATE ops_agent_tokens SET revoked_at = now() WHERE id = :'i'::uuid AND revoked_at IS NULL RETURNING to_json(id);`, { i: id })) throw new AuthError(404, 'Not found');
  }
  /** The agent's name for the history, or an error. */
  function agent(header: string | undefined): string {
    const t = (header ?? '').match(/^Bearer\s+(ordix_ops_[A-Za-z0-9_-]{32})$/)?.[1];
    const name = t ? q<string | null>(`SELECT to_json(name) FROM ops_agent_tokens WHERE token_sha256 = :'h' AND revoked_at IS NULL;`, { h: sha256(t) }) : null;
    if (!name) throw new AuthError(401, 'Unknown or revoked agent token');
    return `agent:${name}`;
  }
  function action(id: string) {
    return q(`SELECT json_build_object('id', id, 'status', status, 'summary', summary, 'diff', diff, 'destructive', destructive, 'result', result) FROM ops_actions WHERE id = :'i'::uuid;`, { i: id })
      ?? (() => { throw new AuthError(404, 'Not found'); })();
  }

  return { isStaff, overview, saveClient, addCredential, revokeCredential, read, propose, approve, confirm, reject, createToken, revokeToken, agent, action, clientsForAgent: () =>
    q(`SELECT coalesce(json_agg(json_build_object('id', id, 'name', name, 'scope', scope, 'cloudflareZones', cloudflare_zones, 'pagesProjects', pages_projects, 'githubRepos', github_repos,
        'awsServices', aws_services, 'awsRegion', aws_region) ORDER BY name), '[]') FROM ops_clients WHERE active;`) };
}
export type Ops = ReturnType<typeof createOps>;
