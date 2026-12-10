// Paid media builder: draft a campaign step by step, then launch, pause, resume or change its budget on the
// client's own ad account. Meta first (Marketing API); Google Ads waits for a Google Ads developer token.
//
// Drafts are written as the member (row-level security: ads edit, the client must be reachable). Live actions
// (launch, resume, budget) follow the agency's setting: 'immediate' runs them for anyone with ads edit;
// 'approve_first' parks them until someone with ads approve approves. Pausing always runs at once.
// The ad platform calls run after the database checks, with the member as the recorded actor.
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { MetaError, OBJECTIVES, type Meta } from './meta.ts';
import type { Connections } from './connections.ts';

type Member = SignedIn & { workspace: Workspace };
export type Action = 'launch' | 'resume' | 'budget';
export type Guardrails = { dailyCap: number | null; monthlyCap: number | null; maxIncreasePct: number; alertPct: number; updatedBy: string; updatedAt: string };
export const DAYS_A_MONTH = 30.4;
export interface Campaign {
  id: string; client_id: string; channel: 'meta' | 'google'; name: string; objective: string; special_category: string;
  countries: string[]; cities: string; age_min: number; age_max: number; daily_budget: number; start_date: string | null; end_date: string | null;
  page_id: string; headline: string; primary_text: string; link_url: string; image_url: string; call_to_action: string;
  status: string; pending: { action: Action; budget?: number; prev: string } | null; ad_account: string;
  ext_campaign: string | null; ext_adset: string | null; ext_creative: string | null; ext_ad: string | null; error: string | null;
  created_by: string; created_at: string; launched_at: string | null;
}
const FIELDS = ['name', 'objective', 'special_category', 'countries', 'cities', 'age_min', 'age_max', 'daily_budget', 'start_date', 'end_date',
  'page_id', 'headline', 'primary_text', 'link_url', 'image_url', 'call_to_action'] as const;
const dbMessage = (e: unknown, fallback: string) => {
  const m = String((e as { stderr?: string }).stderr ?? '').match(/ERROR:\s+(.*)/);
  if (!m) return fallback;
  const msg = m[1].trim();
  if (/special_category_ages/.test(msg)) return 'Employment, housing and credit ads must target ages 18 to 65';
  if (/ages_in_order/.test(msg)) return 'The youngest age must be below the oldest';
  if (/dates_in_order/.test(msg)) return 'The end date must be after the start date';
  if (/link_url_check|image_url_check/.test(msg)) return 'Links and images must start with https://';
  if (/daily_budget_check/.test(msg)) return 'Set a daily budget between 1 and 100,000';
  if (/name_check/.test(msg)) return 'Give the campaign a name';
  if (/row-level security|permission denied/.test(msg)) return 'Your role doesn’t allow this';
  if (/violates (check|not-null|foreign key|unique)/.test(msg)) return fallback;
  return msg;
};

export function createPaidMedia(o: { db: DbConfig; connections: Connections; meta: Meta }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  /** System write with the member as the actor, after the access checks have passed. */
  const sys = (actor: string, id: string, set: string, vars: Record<string, string> = {}) =>
    q<Campaign>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      UPDATE paid_campaigns SET ${set} WHERE id = :'id'::uuid RETURNING to_json(paid_campaigns.*); COMMIT;`, { ...vars, actor, id });

  function context(m: Member, id: string) {
    const c = as<{ edit: boolean; approve: boolean; mode: string; camp: Campaign | null }>(m, `
      SELECT json_build_object('edit', current_can('ads', 'edit'), 'approve', current_can('ads', 'approve'),
        'mode', (SELECT live_actions FROM agencies WHERE id = current_agency_id()),
        'camp', (SELECT to_json(p) FROM paid_campaigns p WHERE p.id = :'id'::uuid));`, { id });
    if (!c.camp) throw new AuthError(404, 'Campaign not found');
    return c as { edit: boolean; approve: boolean; mode: string; camp: Campaign };
  }

  /** The builder screen: campaigns, the selected ad account, the client's Pages and how live actions run. */
  function overview(m: Member, clientId: string) {
    const d = as<{ ok: boolean; edit: boolean; approve: boolean; owner: boolean; mode: string; campaigns: Campaign[] }>(m, `
      SELECT json_build_object('ok', can_reach_client(:'c'::uuid) AND current_can('ads', 'view'),
        'edit', current_can('ads', 'edit'), 'approve', current_can('ads', 'approve'),
        'owner', coalesce((current_membership()).is_owner, false),
        'mode', (SELECT live_actions FROM agencies WHERE id = current_agency_id()),
        'campaigns', (SELECT coalesce(json_agg(to_json(p) ORDER BY p.created_at DESC), '[]') FROM paid_campaigns p WHERE p.client_id = :'c'::uuid));`, { c: clientId });
    if (!d.ok) throw new AuthError(403, 'Your role doesn’t include paid media for this client');
    const acct = o.connections.selected(clientId, ['meta_ad_account'])[0] ?? null;
    const pages = q<{ id: string; label: string }[]>(`
      SELECT coalesce(json_agg(DISTINCT jsonb_build_object('id', p.external_id, 'label', p.label)), '[]')
      FROM connection_properties p JOIN connections c ON c.id = p.connection_id
      WHERE p.client_id = :'c'::uuid AND p.kind = 'meta_page' AND c.status <> 'disconnected';`, { c: clientId });
    return { ...d, adAccount: acct ? { label: acct.label, status: acct.status } : null, pages,
             objectives: Object.entries(OBJECTIVES).map(([key, v]) => ({ key, label: v.label })) };
  }

  /** Creates or updates a draft (or a failed/rejected campaign that never reached the ad platform). */
  function saveDraft(m: Member, clientId: string, id: string | null, input: Record<string, unknown>): Campaign {
    const v: Record<string, string> = {};
    for (const k of FIELDS) {
      const x = input[k];
      if (k === 'countries') {
        const list = (Array.isArray(x) ? x : String(x ?? 'US').split(/[\s,]+/)).map(s => String(s).trim().toUpperCase()).filter(Boolean);
        if (!list.length || list.length > 25 || list.some(s => !/^[A-Z]{2}$/.test(s))) throw new AuthError(400, 'Enter countries as two-letter codes, like US or US, CA');
        v[k] = `{${list.join(',')}}`;
      } else v[k] = x == null ? '' : String(x).trim().slice(0, k === 'primary_text' ? 2000 : 255);
    }
    if (!v.name) throw new AuthError(400, 'Give the campaign a name');
    if (v.objective && !OBJECTIVES[v.objective]) throw new AuthError(400, 'Choose a goal');
    const cols = `name = :'name', objective = coalesce(nullif(:'objective', ''), 'traffic'), special_category = coalesce(nullif(:'special_category', ''), 'none'),
      countries = :'countries'::text[], cities = :'cities', age_min = coalesce(nullif(:'age_min', '')::int, 18), age_max = coalesce(nullif(:'age_max', '')::int, 65),
      daily_budget = coalesce(nullif(:'daily_budget', '')::numeric, 10), start_date = nullif(:'start_date', '')::date, end_date = nullif(:'end_date', '')::date,
      page_id = :'page_id', headline = :'headline', primary_text = :'primary_text', link_url = :'link_url', image_url = :'image_url',
      call_to_action = coalesce(nullif(:'call_to_action', ''), 'LEARN_MORE')`;
    try {
      if (id) {
        const r = as<Campaign | null>(m, `UPDATE paid_campaigns SET ${cols} WHERE id = :'id'::uuid AND client_id = :'c'::uuid RETURNING to_json(paid_campaigns.*);`, { ...v, id, c: clientId });
        if (!r) throw new AuthError(403, 'Only drafts can be edited, by someone with Paid media edit access');
        return r;
      }
      return as<Campaign>(m, `
        INSERT INTO paid_campaigns (client_id, channel, name) VALUES (:'c'::uuid, 'meta', :'name') RETURNING id \\gset
        UPDATE paid_campaigns SET ${cols} WHERE id = :'id'::uuid RETURNING to_json(paid_campaigns.*);`, { ...v, c: clientId });
    } catch (e) {
      if (e instanceof AuthError) throw e;
      throw new AuthError(400, dbMessage(e, 'Check the campaign details'));
    }
  }

  function readyToLaunch(c: Campaign) {
    const missing = [!c.page_id && 'a Facebook Page', !c.link_url && 'a website link', !c.primary_text && 'the ad text', !c.headline && 'a headline'].filter(Boolean);
    if (missing.length) throw new AuthError(400, `Add ${missing.join(', ')} before launching`);
    if (c.channel !== 'meta') throw new AuthError(409, 'Google Ads campaigns need a Google Ads developer token first');
  }

  /** Creates everything on Meta (resuming where an earlier attempt stopped), then switches it on. */
  async function runLaunch(actor: string, c: Campaign): Promise<Campaign> {
    readyToLaunch(c);
    const acct = o.connections.selected(c.client_id, ['meta_ad_account'])[0];
    if (!acct) throw new AuthError(409, 'Choose this client’s Meta ad account in Connected accounts first');
    if (c.ad_account && c.ad_account !== acct.ext && c.ext_campaign) throw new AuthError(409, 'This campaign was started in another ad account; copy it into a new draft');
    sys(actor, c.id, `status = 'launching', pending = NULL, error = NULL`);
    try {
      const token = await o.connections.accessToken(acct.conn);
      let cur = c;
      if (!cur.ext_campaign) {
        const ext = await o.meta.createCampaign(token, acct.ext, { name: c.name, objective: c.objective, specialCategory: c.special_category });
        cur = sys(actor, c.id, `ext_campaign = :'x', ad_account = :'a'`, { x: ext, a: acct.ext });
      }
      if (!cur.ext_adset) {
        const ext = await o.meta.createAdSet(token, acct.ext, { name: `${c.name} · audience`, campaignId: cur.ext_campaign!, objective: c.objective,
          dailyBudget: Number(c.daily_budget), countries: c.countries, ageMin: c.age_min, ageMax: c.age_max, start: c.start_date, end: c.end_date, pageId: c.page_id });
        cur = sys(actor, c.id, `ext_adset = :'x'`, { x: ext });
      }
      if (!cur.ext_creative) {
        const ext = await o.meta.createCreative(token, acct.ext, { name: `${c.name} · creative`, pageId: c.page_id, link: c.link_url,
          message: c.primary_text, headline: c.headline, image: c.image_url || undefined, cta: c.call_to_action });
        cur = sys(actor, c.id, `ext_creative = :'x'`, { x: ext });
      }
      if (!cur.ext_ad) {
        const ext = await o.meta.createAd(token, acct.ext, { name: `${c.name} · ad`, adSetId: cur.ext_adset!, creativeId: cur.ext_creative! });
        cur = sys(actor, c.id, `ext_ad = :'x'`, { x: ext });
      }
      await o.meta.setStatus(token, cur.ext_campaign!, true);
      return sys(actor, c.id, `status = 'active', launched_at = coalesce(launched_at, now())`);
    } catch (e) {
      const msg = e instanceof MetaError || e instanceof AuthError ? e.message : 'Launch failed. Try again.';
      sys(actor, c.id, `status = 'failed', error = :'e'`, { e: msg });
      throw new AuthError(e instanceof MetaError && e.status === 429 ? 429 : 502, msg);
    }
  }

  async function run(actor: string, c: Campaign, action: Action, budget?: number): Promise<Campaign> {
    const stop = blocked(c, action, budget);           // checked again when an approval runs it: others may have changed since
    if (stop) throw new AuthError(409, stop);
    if (action === 'launch') return runLaunch(actor, c);
    const acct = o.connections.selected(c.client_id, ['meta_ad_account'])[0];
    if (!acct || acct.ext !== c.ad_account) throw new AuthError(409, 'The ad account this campaign runs in is no longer connected');
    const token = await o.connections.accessToken(acct.conn);
    if (action === 'resume') { await o.meta.setStatus(token, c.ext_campaign!, true); return sys(actor, c.id, `status = 'active', pending = NULL`); }
    await o.meta.setDailyBudget(token, c.ext_adset!, budget!);
    return sys(actor, c.id, `daily_budget = :'b'::numeric, status = :'s', pending = NULL`, { b: String(budget), s: c.pending?.prev ?? c.status });
  }

  /** The client's spend guardrails (059), or null when none are set. */
  function guardrails(clientId: string): Guardrails | null {
    return q<Guardrails | null>(`SELECT to_json(x) FROM (SELECT daily_cap::float AS "dailyCap", monthly_cap::float AS "monthlyCap", max_increase_pct AS "maxIncreasePct",
      alert_pct AS "alertPct", updated_by AS "updatedBy", updated_at AS "updatedAt" FROM spend_guardrails WHERE client_id = :'c'::uuid) x;`, { c: clientId });
  }
  /** The total daily budget of the client's running campaigns (active or waiting for approval), leaving one out. */
  function committed(clientId: string, except = '00000000-0000-0000-0000-000000000000'): number {
    return q<number>(`SELECT to_json(coalesce(sum(daily_budget), 0)::float) FROM paid_campaigns WHERE client_id = :'c'::uuid AND id <> :'x'::uuid
      AND (status IN ('active', 'launching') OR (status = 'waiting_approval' AND pending->>'prev' = 'active'));`, { c: clientId, x: except });
  }
  /** Why the guardrails stop this change, or null when it fits. Lowering a budget and pausing always fit. */
  function blocked(c: Campaign, action: Action, budget?: number): string | null {
    const g = guardrails(c.client_id);
    if (!g) return null;
    const next = action === 'budget' ? budget! : Number(c.daily_budget);
    if (action === 'budget') {
      const cur = Number(c.daily_budget);
      if (next <= cur) return null;
      const most = Math.floor(cur * (1 + g.maxIncreasePct / 100) * 100) / 100;
      if (next > most) return `The guardrails allow raising a daily budget by ${g.maxIncreasePct}% in one change (up to ${most.toFixed(2)} from ${cur.toFixed(2)})`;
    }
    const total = committed(c.client_id, c.id) + next;
    if (g.dailyCap != null && total > g.dailyCap + 1e-9)
      return `That would put this client’s running daily budgets at ${total.toFixed(2)}, over the daily cap of ${g.dailyCap.toFixed(2)}`;
    if (g.monthlyCap != null && total * DAYS_A_MONTH > g.monthlyCap + 1e-9)
      return `That would put this client’s monthly run rate at ${(total * DAYS_A_MONTH).toFixed(2)}, over the monthly cap of ${g.monthlyCap.toFixed(2)}`;
    return null;
  }

  /** Launch, resume or change the budget: runs now, or waits for approval when the agency asks for that. */
  async function live(m: Member, id: string, action: Action, budget?: number): Promise<{ campaign: Campaign; waiting: boolean }> {
    const { edit, approve, mode, camp } = context(m, id);
    if (!edit) throw new AuthError(403, 'Your role doesn’t allow changing paid media');
    const from: Record<Action, string[]> = { launch: ['draft', 'failed', 'rejected'], resume: ['paused'], budget: ['active', 'paused'] };
    if (!from[action].includes(camp.status)) throw new AuthError(409, `This campaign is ${camp.status.replace('_', ' ')}`);
    if (action === 'budget' && !(Number.isFinite(budget) && budget! >= 1 && budget! <= 100000)) throw new AuthError(400, 'Set a daily budget between 1 and 100,000');
    if (action === 'launch') readyToLaunch(camp);
    const stop = blocked(camp, action, budget);
    if (stop) throw new AuthError(409, stop);
    if (mode === 'approve_first' && !approve) {
      const pending = JSON.stringify({ action, prev: camp.status, ...(action === 'budget' ? { budget } : {}) });
      return { campaign: sys(m.email, id, `status = 'waiting_approval', pending = :'p'::jsonb`, { p: pending }), waiting: true };
    }
    return { campaign: await run(m.email, camp, action, budget), waiting: false };
  }

  async function decide(m: Member, id: string, ok: boolean): Promise<Campaign> {
    const { approve, camp } = context(m, id);
    if (!approve) throw new AuthError(403, 'Only someone with Paid media approve access can decide this');
    if (camp.status !== 'waiting_approval' || !camp.pending) throw new AuthError(409, 'Nothing is waiting for approval on this campaign');
    if (!ok) return sys(m.email, id, `status = :'s', pending = NULL`, { s: camp.pending.action === 'launch' ? 'rejected' : camp.pending.prev });
    return run(m.email, { ...camp, status: camp.pending.prev }, camp.pending.action, camp.pending.budget);
  }

  /** Pausing is a safety action: anyone with ads edit can do it at once. */
  async function pause(m: Member, id: string): Promise<Campaign> {
    const { edit, camp } = context(m, id);
    if (!edit) throw new AuthError(403, 'Your role doesn’t allow changing paid media');
    if (camp.status !== 'active') throw new AuthError(409, 'Only a running campaign can be paused');
    const acct = o.connections.selected(camp.client_id, ['meta_ad_account'])[0];
    if (!acct || acct.ext !== camp.ad_account) throw new AuthError(409, 'The ad account this campaign runs in is no longer connected; pause it in Meta Ads Manager');
    await o.meta.setStatus(await o.connections.accessToken(acct.conn), camp.ext_campaign!, false);
    return sys(m.email, id, `status = 'paused'`);
  }

  function setMode(m: Member, mode: string): void {
    if (mode !== 'immediate' && mode !== 'approve_first') throw new AuthError(400, 'Choose immediate or approve_first');
    try { as(m, `SELECT set_live_actions(:'mode'); SELECT 'null'::json;`, { mode }); }
    catch (e) { throw new AuthError(403, dbMessage(e, 'Only the agency owner can change this')); }
  }

  return { overview, saveDraft, live, decide, pause, setMode, guardrails, committed, blocked, context };
}
export type PaidMedia = ReturnType<typeof createPaidMedia>;
