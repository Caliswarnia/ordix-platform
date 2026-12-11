// Media buying rules (061): conditions on a client's running campaigns, checked once a day (or with Run now), that
// pause a campaign, lower or raise its budget, block Google search terms that spend without converting, or flag it.
//
// Numbers come from the same reports the screens use: Google Ads (last 30 days, by campaign and search term) and
// Meta (last 28 days, top campaigns by spend; conversions are leads). A campaign with no numbers is left alone.
// A rule either acts by itself (set by someone with Paid media approve access or the owner, so its changes count as
// approved) or queues a proposal for a person to apply. Both go through the spend guardrails. A rule touches the
// same campaign at most once per cooldown; a search term is blocked once. Everything a rule did is logged.
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { Connections } from './connections.ts';
import type { PaidMedia, Campaign } from './paidmedia.ts';
import type { MediaBuying } from './mediabuying.ts';

type Member = SignedIn & { workspace: Workspace };
export type Rule = { id: string; agency_id: string; client_id: string; name: string; channel: 'any' | 'meta' | 'google' | 'microsoft' | 'tiktok' | 'linkedin' | 'pinterest'; metric: string; threshold: number;
  action: 'pause' | 'lower_budget' | 'raise_budget' | 'block_terms' | 'flag'; change_pct: number | null; mode: 'act' | 'propose'; cooldown_days: number; enabled: boolean };
type Data = { meta?: Record<string, any>; google?: Record<string, any>; microsoft?: Record<string, any>; tiktok?: Record<string, any>; linkedin?: Record<string, any>; pinterest?: Record<string, any> };
type Stats = { spend: number; conversions: number; clicks: number; period: string };

export const METRICS: Record<string, string> = {
  spend_no_conversions: 'Spent at least this with no conversions',
  cost_per_conversion_above: 'Cost per conversion above this',
  cost_per_conversion_below: 'Cost per conversion below this (at least 3 conversions)',
  cost_per_click_above: 'Cost per click above this (at least 10 clicks)',
  search_term_no_conversions: 'A search term (Google or Microsoft) spent at least this with no conversions',
};
const ACTIONS = ['pause', 'lower_budget', 'raise_budget', 'block_terms', 'flag'];
const two = (n: number) => n.toFixed(2);

export function createMediaRules(o: { db: DbConfig; connections: Connections; paid: PaidMedia; media: MediaBuying }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const rights = (m: Member, clientId: string) => as<{ view: boolean; edit: boolean; approve: boolean }>(m, `SELECT json_build_object(
      'view', can_reach_client(:'c'::uuid) AND current_can('ads', 'view'), 'edit', can_reach_client(:'c'::uuid) AND current_can('ads', 'edit'),
      'approve', can_reach_client(:'c'::uuid) AND (current_can('ads', 'approve') OR coalesce((current_membership()).is_owner, false)));`, { c: clientId });
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    const r = rights(m, clientId);
    if (!r[lvl]) throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include paid media for this client' : 'Your role doesn’t allow changing paid media');
    return r;
  };
  const rule = (id: string) => q<Rule | null>(`SELECT to_json(r) FROM (SELECT *, threshold::float AS threshold FROM media_rules WHERE id = :'id'::uuid AND NOT removed) r;`, { id });

  function list(m: Member, clientId: string) {
    const r = need(m, clientId, 'view');
    const rules = q<unknown[]>(`SELECT coalesce(json_agg(to_json(r) ORDER BY r.created_at), '[]') FROM (SELECT id, name, channel, metric, threshold::float AS threshold, action, change_pct,
        mode, cooldown_days, enabled, last_run_at, created_by, updated_by, updated_at, created_at FROM media_rules WHERE client_id = :'c'::uuid AND NOT removed) r;`, { c: clientId });
    const runs = q<unknown[]>(`SELECT coalesce(json_agg(json_build_object('rule', r.name, 'campaign', c.name, 'outcome', x.outcome, 'detail', x.detail, 'terms', x.terms,
        'runBy', x.run_by, 'at', x.created_at) ORDER BY x.created_at DESC), '[]')
      FROM (SELECT * FROM media_rule_runs WHERE client_id = :'c'::uuid ORDER BY created_at DESC LIMIT 40) x JOIN media_rules r ON r.id = x.rule_id LEFT JOIN paid_campaigns c ON c.id = x.campaign_id;`, { c: clientId });
    return { edit: r.edit, approve: r.approve, metrics: METRICS, rules, runs };
  }

  /** Adds or changes a rule. A rule that acts by itself needs approve access (or the owner). */
  function save(m: Member, clientId: string, b: Record<string, unknown>) {
    const r = need(m, clientId, 'edit');
    const id = typeof b.id === 'string' && b.id ? b.id : '';
    const old = id ? rule(id) : null;
    if (id && (!old || old.client_id !== clientId)) throw new AuthError(404, 'Rule not found');
    const name = String(b.name ?? '').trim(), channel = String(b.channel ?? 'any'), metric = String(b.metric ?? ''), action = String(b.action ?? ''), mode = String(b.mode ?? 'propose');
    const threshold = Number(b.threshold), pct = b.change_pct === '' || b.change_pct == null ? null : Number(b.change_pct), cooldown = b.cooldown_days === '' || b.cooldown_days == null ? 7 : Number(b.cooldown_days);
    if (!name || name.length > 120) throw new AuthError(400, 'Give the rule a name (up to 120 characters)');
    if (!['any', 'meta', 'google', 'microsoft', 'tiktok', 'linkedin', 'pinterest'].includes(channel)) throw new AuthError(400, 'Choose which campaigns: all, Meta, Google, Microsoft, TikTok, LinkedIn or Pinterest');
    if (metric === 'search_term_no_conversions' && ['meta', 'tiktok', 'linkedin', 'pinterest'].includes(channel)) throw new AuthError(400, 'Search terms are for Google and Microsoft campaigns');
    if (!METRICS[metric]) throw new AuthError(400, 'Choose a condition');
    if (!ACTIONS.includes(action)) throw new AuthError(400, 'Choose what the rule does');
    if (mode !== 'act' && mode !== 'propose') throw new AuthError(400, 'Choose whether the rule acts or proposes');
    if (!(Number.isFinite(threshold) && threshold > 0 && threshold <= 1_000_000)) throw new AuthError(400, 'Set the amount above 0 and up to 1,000,000');
    if (!(Number.isInteger(cooldown) && cooldown >= 1 && cooldown <= 90)) throw new AuthError(400, 'Set the wait between actions from 1 to 90 days');
    const budgetAction = action === 'lower_budget' || action === 'raise_budget';
    if (budgetAction && !(Number.isInteger(pct) && pct! >= 1 && pct! <= 100)) throw new AuthError(400, 'Set how much to change the budget, from 1% to 100%');
    if (action === 'lower_budget' && pct === 100) throw new AuthError(400, 'To stop a campaign, choose Pause instead of lowering its budget by 100%');
    if ((metric === 'search_term_no_conversions') !== (action === 'block_terms')) throw new AuthError(400, 'Blocking search terms goes with the search term condition, and only with it');
    if (metric === 'cost_per_conversion_below' && !['raise_budget', 'flag'].includes(action)) throw new AuthError(400, 'A low cost per conversion can raise the budget or flag the campaign');
    if (action === 'raise_budget' && metric !== 'cost_per_conversion_below') throw new AuthError(400, 'Only a low cost per conversion can raise a budget');
    if ((mode === 'act' || old?.mode === 'act') && !r.approve) throw new AuthError(403, 'Only someone with Paid media approve access can set a rule that acts by itself; choose Propose');
    const v = { actor: m.email, c: clientId, id, name, channel, metric, action, mode, t: String(Math.round(threshold * 100) / 100), p: budgetAction ? String(pct) : '', cd: String(cooldown) };
    try {
      return q<unknown>(id ? `BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
          UPDATE media_rules SET name = :'name', channel = :'channel', metric = :'metric', threshold = :'t'::numeric, action = :'action', change_pct = nullif(:'p', '')::int,
            mode = :'mode', cooldown_days = :'cd'::int, updated_by = :'actor', updated_at = now() WHERE id = :'id'::uuid RETURNING json_build_object('id', id); COMMIT;`
        : `BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
          INSERT INTO media_rules (agency_id, client_id, name, channel, metric, threshold, action, change_pct, mode, cooldown_days, created_by, updated_by)
            SELECT agency_id, id, :'name', :'channel', :'metric', :'t'::numeric, :'action', nullif(:'p', '')::int, :'mode', :'cd'::int, :'actor', :'actor' FROM clients WHERE id = :'c'::uuid
          RETURNING json_build_object('id', id); COMMIT;`, v);
    } catch (e) { throw new AuthError(400, e instanceof Error ? e.message.replace(/^.*ERROR:\s*/s, '').split('\n')[0] : 'Check the rule'); }
  }

  /** Switch a rule on or off, or remove it. Anyone with edit can switch one off; switching on one that acts needs approve. */
  function setState(m: Member, id: string, change: 'on' | 'off' | 'remove') {
    const x = rule(id);
    const r = x ? rights(m, x.client_id) : null;
    if (!x || !r!.view) throw new AuthError(404, 'Rule not found');
    if (!r!.edit) throw new AuthError(403, 'Your role doesn’t allow changing paid media');
    if (change === 'on' && x.mode === 'act' && !r!.approve) throw new AuthError(403, 'Only someone with Paid media approve access can switch on a rule that acts by itself');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       UPDATE media_rules SET ${change === 'remove' ? 'removed = true, enabled = false' : `enabled = ${change === 'on'}`}, updated_by = :'actor', updated_at = now() WHERE id = :'id'::uuid;
       SELECT 'null'::json; COMMIT;`, { actor: m.email, id });
    return { ok: true };
  }

  const log = (x: Rule, campaignId: string | null, outcome: string, detail: string, runBy: string, terms: string[] = []) =>
    q(`INSERT INTO media_rule_runs (agency_id, client_id, rule_id, campaign_id, outcome, detail, terms, run_by)
       VALUES (:'a'::uuid, :'c'::uuid, :'r'::uuid, nullif(:'camp', '')::uuid, :'o', left(:'d', 2000), :'t'::text[], :'by'); SELECT 'null'::json;`,
      { a: x.agency_id, c: x.client_id, r: x.id, camp: campaignId ?? '', o: outcome, d: detail, by: runBy,
        t: '{' + terms.map(t => '"' + t.replace(/["\\]/g, '') + '"').join(',') + '}' });
  const cooling = (x: Rule, campaignId: string) => q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM media_rule_runs WHERE rule_id = :'r'::uuid AND campaign_id = :'c'::uuid
      AND outcome <> 'failed' AND created_at > now() - make_interval(days => :'d'::int)));`, { r: x.id, c: campaignId, d: String(x.cooldown_days) });

  /** Checks one rule against the client's running campaigns and does (or proposes) what it says. */
  async function check(x: Rule, runBy: string, data: Data) {
    const actor = `rule “${x.name}”`;
    const camps = q<Campaign[]>(`SELECT coalesce(json_agg(to_json(p)), '[]') FROM paid_campaigns p WHERE client_id = :'c'::uuid AND status = 'active' AND ext_campaign IS NOT NULL
      AND (:'ch' = 'any' OR channel = :'ch');`, { c: x.client_id, ch: x.channel });
    let did = 0;
    for (const c of camps) {
      const stats = await numbers(c, data);
      if (!stats) continue;
      if (x.metric === 'search_term_no_conversions') { if (c.channel === 'google' || c.channel === 'microsoft') did += await blockTerms(x, c, actor, runBy, c.channel === 'microsoft' ? data.microsoft : data.google); continue; }
      const cpa = stats.conversions > 0 ? stats.spend / stats.conversions : null, cpc = stats.clicks > 0 ? stats.spend / stats.clicks : null;
      const t = x.threshold;
      const hit = x.metric === 'spend_no_conversions' ? stats.spend >= t && stats.conversions === 0
        : x.metric === 'cost_per_conversion_above' ? stats.spend >= t && (cpa == null || cpa > t)
        : x.metric === 'cost_per_conversion_below' ? stats.conversions >= 3 && cpa! < t
        : x.metric === 'cost_per_click_above' ? stats.clicks >= 10 && cpc! > t : false;
      if (!hit || cooling(x, c.id)) continue;
      const why = x.metric === 'spend_no_conversions' ? `Spent ${two(stats.spend)} with no conversions in the ${stats.period}`
        : x.metric === 'cost_per_click_above' ? `Cost per click ${two(cpc!)} in the ${stats.period} (${stats.clicks} clicks)`
        : cpa == null ? `Spent ${two(stats.spend)} with no conversions in the ${stats.period}`
        : `Cost per conversion ${two(cpa)} in the ${stats.period} (${stats.conversions} conversions, ${two(stats.spend)} spent)`;
      const because = `${why}; the rule is ${x.metric.includes('below') ? 'below' : x.metric === 'spend_no_conversions' ? 'at least' : 'above'} ${two(t)}.`;
      const cur = Number(c.daily_budget);
      const budget = x.action === 'lower_budget' ? Math.max(1, Math.round(cur * (1 - x.change_pct! / 100) * 100) / 100)
        : x.action === 'raise_budget' ? Math.round(cur * (1 + x.change_pct! / 100) * 100) / 100 : 0;
      const what = x.action === 'pause' ? `Pause ${c.name}` : x.action === 'flag' ? `Check ${c.name}` : `${x.action === 'raise_budget' ? 'Raise' : 'Lower'} ${c.name} to ${two(budget)} a day`;
      did++;
      if (x.action === 'flag' || x.mode === 'propose') {
        const stop = o.media.queue(actor, x.client_id, x.action === 'flag'
          ? { kind: 'note', campaign_id: '', budget: 0, keywords: [], title: what, rationale: because, impact: '' }
          : { kind: x.action === 'pause' ? 'pause' : 'budget', campaign_id: c.id, budget, keywords: [], title: what, rationale: because, impact: '' });
        log(x, c.id, stop ? 'blocked' : 'proposed', stop ? `${because} ${what} wasn’t proposed: ${stop}` : `${because} Proposed: ${what}.`, runBy);
        continue;
      }
      try {
        if (x.action === 'pause') await o.paid.unattended.pause(actor, c);
        else await o.paid.unattended.budget(actor, c, budget);
        log(x, c.id, 'done', `${because} Done: ${what}${x.action === 'pause' ? '' : ` (was ${two(cur)})`}.`, runBy);
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'It couldn’t be done';
        log(x, c.id, e instanceof AuthError && e.status === 409 ? 'blocked' : 'failed', `${because} ${what} didn’t happen: ${msg}`, runBy);
      }
    }
    return did;
  }

  async function numbers(c: Campaign, data: Data): Promise<Stats | null> {
    if (c.channel === 'pinterest') {
      const pd = data.pinterest ??= await o.connections.pinterestAdsData(c.client_id);
      const row = pd.connected && !pd.error ? (pd.campaigns ?? []).find((r: any) => r.id === c.ext_campaign) : null;
      return row ? { spend: row.cost, conversions: row.conversions, clicks: row.clicks, period: 'last 30 days' } : null;
    }
    if (c.channel === 'linkedin') {
      const l = data.linkedin ??= await o.connections.linkedInAdsData(c.client_id);
      const row = l.connected && !l.error ? (l.campaigns ?? []).find((r: any) => r.id === c.ext_campaign) : null;
      return row ? { spend: row.cost, conversions: row.conversions, clicks: row.clicks, period: 'last 30 days' } : null;
    }
    if (c.channel === 'tiktok') {
      const tt = data.tiktok ??= await o.connections.tiktokAdsData(c.client_id);
      const row = tt.connected && !tt.error ? (tt.campaigns ?? []).find((r: any) => r.id === c.ext_campaign) : null;
      return row ? { spend: row.cost, conversions: row.conversions, clicks: row.clicks, period: 'last 30 days' } : null;
    }
    if (c.channel === 'microsoft') {
      const ms = data.microsoft ??= await o.connections.microsoftAdsData(c.client_id);
      const row = ms.connected && !ms.error ? (ms.campaigns ?? []).find((r: any) => r.id === c.ext_campaign) : null;
      return row ? { spend: row.cost, conversions: row.conversions, clicks: row.clicks, period: 'last 30 days' } : null;
    }
    if (c.channel === 'google') {
      const g = data.google ??= await o.connections.googleAdsData(c.client_id);
      const row = g.connected && !g.error ? (g.campaigns ?? []).find((r: any) => r.resourceName === c.ext_campaign) : null;
      return row ? { spend: row.cost, conversions: row.conversions, clicks: row.clicks, period: 'last 30 days' } : null;
    }
    const mt = data.meta ??= await o.connections.adsData(c.client_id);
    const row = mt.connected && !mt.error ? (mt.campaigns ?? []).find((r: any) => r.id === c.ext_campaign) : null;
    return row ? { spend: row.spend, conversions: row.leads, clicks: row.clicks, period: 'last 28 days' } : null;
  }

  async function blockTerms(x: Rule, c: Campaign, actor: string, runBy: string, g: Record<string, any> | undefined) {
    const open = new Set(q<string[]>(`SELECT coalesce(json_agg(DISTINCT k), '[]') FROM media_proposals, unnest(keywords) k
      WHERE campaign_id = :'c'::uuid AND kind = 'negatives' AND status IN ('proposed', 'waiting_approval');`, { c: c.id }));
    const terms = [...new Set(((g?.searchTerms ?? []) as any[]).filter(s => s.campaign === c.ext_campaign && s.cost >= x.threshold && s.conversions === 0)
      .map(s => String(s.term).toLowerCase().trim()).filter(t => t && t.length <= 80 && !c.negatives.includes(t) && !open.has(t)))].slice(0, 50);
    if (!terms.length) return 0;
    const because = `${terms.length} search term${terms.length > 1 ? 's' : ''} spent at least ${two(x.threshold)} with no conversions in the last 30 days.`;
    if (x.mode === 'propose') {
      const stop = o.media.queue(actor, x.client_id, { kind: 'negatives', campaign_id: c.id, budget: 0, keywords: terms, title: `Block ${terms.length} search term${terms.length > 1 ? 's' : ''} on ${c.name}`, rationale: because, impact: '' });
      log(x, c.id, stop ? 'blocked' : 'proposed', stop ? `${because} Not proposed: ${stop}` : `${because} Proposed blocking them.`, runBy, terms);
      return 1;
    }
    try { await o.paid.unattended.negatives(actor, c, terms); log(x, c.id, 'done', `${because} Blocked them.`, runBy, terms); }
    catch (e) { log(x, c.id, 'failed', `${because} Blocking failed: ${e instanceof Error ? e.message : 'unknown error'}`, runBy, terms); }
    return 1;
  }

  const stamp = (id: string) => q(`UPDATE media_rules SET last_run_at = now() WHERE id = :'id'::uuid; SELECT 'null'::json;`, { id });

  /** Run now (ads edit): checks the client's rules that are on, or one rule. */
  async function runNow(m: Member, clientId: string, ruleId?: string) {
    need(m, clientId, 'edit');
    const ids = q<string[]>(`SELECT coalesce(json_agg(id), '[]') FROM media_rules WHERE client_id = :'c'::uuid AND enabled AND NOT removed AND (:'r' = '' OR id = nullif(:'r', '')::uuid);`, { c: clientId, r: ruleId ?? '' });
    const data = {};
    let hits = 0;
    for (const id of ids) { hits += await check(rule(id)!, m.email, data); stamp(id); }
    return { rules: ids.length, hits };
  }

  /** The daily schedule: every rule that is on and hasn't been checked for about a day. */
  async function tick() {
    const due = q<{ id: string; client_id: string }[]>(`SELECT coalesce(json_agg(json_build_object('id', id, 'client_id', client_id) ORDER BY client_id), '[]') FROM media_rules
      WHERE enabled AND NOT removed AND (last_run_at IS NULL OR last_run_at < now() - interval '20 hours');`);
    const data: Record<string, Data> = {};
    for (const d of due) {
      try { await check(rule(d.id)!, 'schedule', data[d.client_id] ??= {}); } catch (e) { console.error('media rule', d.id, e); }
      stamp(d.id);
    }
    return due.length;
  }

  return { list, save, setState, runNow, tick };
}
export type MediaRules = ReturnType<typeof createMediaRules>;
