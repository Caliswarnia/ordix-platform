// Media buying (059): spend guardrails, paid keyword analysis and the AI media buyer, on top of the paid media builder.
//
// Guardrails are hard limits per client (daily cap, monthly run-rate cap, the most one change may raise a budget);
// paidmedia.ts checks them before any launch, resume or budget change, at request time and again when an approval
// runs it. Only someone with Paid media approve access (or the agency owner) sets them.
//
// The AI media buyer reads the client's campaigns, results, guardrails and keyword numbers, and proposes actions
// (pause, resume, budget change, keywords to add, notes) with its reasoning and expected impact. It never acts:
// a person applies a proposal, which then runs through the same checks, approvals and guardrails as doing it by
// hand. Proposals expire after 72 hours. It uses the agency's Anthropic key (Ask Ordix); 10 runs a client a day.
import Anthropic from '@anthropic-ai/sdk';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import type { Connections } from './connections.ts';
import { DAYS_A_MONTH, type PaidMedia, type Campaign } from './paidmedia.ts';
import { ASSISTANT_MODEL } from './assistant.ts';
import { BRAND } from './brand.ts';

type Member = SignedIn & { workspace: Workspace };
const RUNS_A_DAY = 10, MAX_PROPOSALS = 8;
/** Share of a keyword's searches assumed to click a top ad: a planning figure, shown as such on screen. */
export const AD_CTR = 0.04;
export type Proposal = { kind: 'pause' | 'resume' | 'budget' | 'keywords' | 'negatives' | 'note'; campaign_id: string; budget: number; keywords: string[]; title: string; rationale: string; impact: string };

export const PLAN_TOOL: Anthropic.Beta.BetaTool = {
  name: 'submit_plan', strict: true,
  description: 'Submit your review of this client’s paid media: a short summary and up to 8 proposed actions. Each action is reviewed by a person before anything changes.',
  input_schema: {
    type: 'object', additionalProperties: false, required: ['summary', 'proposals'],
    properties: {
      summary: { type: 'string', description: 'Two to four sentences: how the account is doing and the most important thing to do.' },
      proposals: { type: 'array', items: {
        type: 'object', additionalProperties: false, required: ['kind', 'campaign_id', 'budget', 'keywords', 'title', 'rationale', 'impact'],
        properties: {
          kind: { type: 'string', enum: ['pause', 'resume', 'budget', 'keywords', 'negatives', 'note'] },
          campaign_id: { type: 'string', description: 'The campaign id for pause, resume, budget and negatives; empty otherwise.' },
          budget: { type: 'number', description: 'The new daily budget for kind budget; 0 otherwise.' },
          keywords: { type: 'array', items: { type: 'string' }, description: 'For keywords: 1 to 50 search keywords to add; for negatives: 1 to 50 search terms to block; empty otherwise.' },
          title: { type: 'string', description: 'The action in a few words, e.g. "Pause Hiring: forklift drivers".' },
          rationale: { type: 'string', description: 'Why, citing the numbers you were given.' },
          impact: { type: 'string', description: 'What you expect to change, with a rough number when the data supports one.' },
        } } },
    },
  },
};

const SYSTEM = `You are the media buyer in ${BRAND}, a marketing platform agencies use for their clients. You review one client's paid media and propose actions.

You get the client's campaigns (with ids, channel, status and daily budgets), recent Meta, Google Ads, Microsoft Advertising, TikTok, LinkedIn and Pinterest results (with the Google and Microsoft search terms that triggered ads), the spend guardrails and keyword numbers. Propose only what the data supports, most valuable first, at most 8. Kinds:
- pause: a running campaign that is wasting money (spend without results).
- resume: a paused campaign worth running again.
- budget: a new daily budget for an active or paused campaign. Stay inside the guardrails: never above the most one change may raise it, and keep the total of running daily budgets under the daily cap and the monthly cap divided by ${DAYS_A_MONTH}. Lowering is always allowed.
- negatives: search terms to block on a Google or Microsoft campaign (from that platform's search terms: spend with no conversions and clearly off-topic or job-seeker/free/DIY intent the client doesn't want).
- keywords: search keywords worth buying, from the keyword numbers (high searches, reasonable cost per click, where the client doesn't already rank near the top organically).
- note: anything else a person should know or do (tracking, creative, landing page), with no change attached.

Never invent numbers or campaign ids. If there is too little data, say so in the summary and propose fewer actions. Write plainly for a busy marketer. Call submit_plan once.`;

/** One ad channel's recent numbers, as the cross-channel report takes them. */
export type ChannelInput = { channel: string; name: string; account: string | null; error: string | null; days: number;
  spend: number; clicks: number; impressions: number; conversions: number; runningDaily: number };
const LABEL: Record<string, string> = { meta: 'Meta', google: 'Google Ads', microsoft: 'Microsoft Advertising', tiktok: 'TikTok', linkedin: 'LinkedIn', pinterest: 'Pinterest' };
export const MIN_CONVERSIONS = 3;
export const MOVE_WAIT_DAYS = 7;   // after a budget move, no new one for this long (the 28/30-day numbers need time)   // fewer than this and a cost per conversion is too noisy to compare
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Every connected ad channel side by side (spend per day, cost per click and per conversion, share of spend), and,
 *  when one channel clearly converts cheaper than another, a suggestion to move a quarter of the worse one's running
 *  daily budget to it. A suggestion only: applying it is up to a person (budget changes keep their guardrails). */
export function crossChannel(list: ChannelInput[]) {
  const live = list.filter(c => !c.error && c.spend > 0);
  const total = live.reduce((t, c) => t + c.spend / c.days, 0);
  const rows = list.map(c => ({ channel: c.channel, name: c.name, account: c.account, error: c.error, days: c.days,
    spend: r2(c.spend), perDay: r2(c.spend / c.days), clicks: c.clicks, impressions: c.impressions, conversions: Math.round(c.conversions * 10) / 10,
    cpc: c.clicks ? r2(c.spend / c.clicks) : null, ctr: c.impressions ? Math.round(c.clicks / c.impressions * 10000) / 100 : null,
    cpa: c.conversions >= 1 ? r2(c.spend / c.conversions) : null, share: total && !c.error ? Math.round(c.spend / c.days / total * 1000) / 10 : null,
    runningDaily: r2(c.runningDaily) }));
  const measured = live.filter(c => c.conversions >= MIN_CONVERSIONS).map(c => ({ ...c, cpa: c.spend / c.conversions })).sort((a, b) => a.cpa - b.cpa);
  const best = measured[0];
  let suggestion: { from: string; to: string; amount: number; reason: string; canApply: boolean } | null = null;
  if (best) {
    // The worst: spending at least two of the best channel's conversions with none, else the dearest measured one at 1.5× or more.
    const dry = live.filter(c => c.channel !== best.channel && c.conversions < 1 && c.spend >= 2 * best.cpa && c.runningDaily > 0).sort((a, b) => b.spend - a.spend)[0];
    const dear = measured.slice(1).reverse().find(c => c.cpa >= 1.5 * best.cpa && c.runningDaily > 0);
    const from = dry ?? dear;
    if (from) {
      const amount = Math.max(1, Math.round(from.runningDaily * 0.25));
      suggestion = { from: from.channel, to: best.channel, amount, canApply: best.runningDaily > 0,
        reason: dry ? `${from.name} spent ${r2(from.spend)} in ${from.days} days with no conversions, while ${best.name} gets them for ${r2(best.cpa)} each.`
          : `${from.name} pays ${r2(from.spend / from.conversions)} per conversion, ${Math.round(((from.spend / from.conversions) / best.cpa) * 10) / 10}× what ${best.name} pays (${r2(best.cpa)}).` };
    }
  }
  return { rows, totalPerDay: r2(total), best: best?.channel ?? null, suggestion,
    note: `Meta counts leads and purchases over 28 days; the others count their own conversions over 30 days. Channels with fewer than ${MIN_CONVERSIONS} conversions aren’t compared on cost per conversion.` };
}

export function createMediaBuying(o: { db: DbConfig; secrets: SecretStore; connections: Connections; paid: PaidMedia; fetchFn?: typeof fetch }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const rights = (m: Member, clientId: string) => as<{ view: boolean; edit: boolean; approve: boolean; owner: boolean }>(m, `SELECT json_build_object(
      'view', can_reach_client(:'c'::uuid) AND current_can('ads', 'view'), 'edit', can_reach_client(:'c'::uuid) AND current_can('ads', 'edit'),
      'approve', can_reach_client(:'c'::uuid) AND current_can('ads', 'approve'), 'owner', can_reach_client(:'c'::uuid) AND coalesce((current_membership()).is_owner, false));`, { c: clientId });
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    const r = rights(m, clientId);
    if (!r[lvl]) throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include paid media for this client' : 'Your role doesn’t allow changing paid media');
    return r;
  };
  const expire = (clientId: string) => q(`UPDATE media_proposals SET status = 'expired', decided_at = now(), decided_by = 'system'
    WHERE client_id = :'c'::uuid AND status = 'proposed' AND expires_at < now(); SELECT 'null'::json;`, { c: clientId });
  const campaigns = (clientId: string) => q<Campaign[]>(`SELECT coalesce(json_agg(to_json(p) ORDER BY p.created_at DESC), '[]') FROM paid_campaigns p WHERE p.client_id = :'c'::uuid;`, { c: clientId });

  /** Paid keyword analysis from the client's tracked keywords: estimated clicks and cost, and where paid fills an organic gap. */
  function keywordAnalysis(clientId: string, monthlyBudget: number | null) {
    const rows = q<{ keyword: string; volume: number | null; cpc: number | null; position: number | null }[]>(`
      SELECT coalesce(json_agg(json_build_object('keyword', t.keyword, 'volume', t.volume, 'cpc', t.cpc::float, 'position', r.position) ORDER BY t.volume DESC NULLS LAST), '[]')
      FROM (SELECT DISTINCT ON (keyword) * FROM tracked_keywords WHERE client_id = :'c'::uuid AND active ORDER BY keyword, volume DESC NULLS LAST) t
      LEFT JOIN LATERAL (SELECT position FROM keyword_ranks WHERE tracked_id = t.id ORDER BY checked_on DESC LIMIT 1) r ON true;`, { c: clientId });
    const keywords = rows.map(k => {
      const clicks = k.volume ? Math.round(k.volume * AD_CTR) : 0, cost = k.cpc != null ? Math.round(clicks * k.cpc * 100) / 100 : null;
      const organicTop = k.position != null && k.position <= 3;
      const verdict = !k.volume || k.cpc == null ? 'no data' : organicTop ? 'ranks organically' : k.position != null && k.position <= 10 ? 'support organic' : 'paid opportunity';
      return { ...k, clicks, cost, verdict };
    });
    // Fill the budget with opportunities in order of clicks per dollar.
    const opp = keywords.filter(k => k.verdict === 'paid opportunity' || k.verdict === 'support organic').filter(k => k.cost && k.cost > 0)
      .sort((a, b) => a.cpc! - b.cpc! || b.clicks - a.clicks);
    let left = monthlyBudget ?? Infinity; const plan: string[] = [];
    let planCost = 0, planClicks = 0;
    for (const k of opp) if (k.cost! <= left) { plan.push(k.keyword); left -= k.cost!; planCost += k.cost!; planClicks += k.clicks; }
    return { keywords, ctr: AD_CTR, plan: { budget: monthlyBudget, keywords: plan, cost: Math.round(planCost * 100) / 100, clicks: planClicks } };
  }

  function proposals(clientId: string) {
    return q<unknown[]>(`SELECT coalesce(json_agg(json_build_object('id', p.id, 'kind', p.kind, 'campaignId', p.campaign_id, 'campaign', c.name, 'budget', p.budget::float,
        'currentBudget', c.daily_budget::float, 'keywords', p.keywords, 'title', p.title, 'rationale', p.rationale, 'impact', p.impact, 'source', p.source, 'status', p.status,
        'error', p.error, 'createdBy', p.created_by, 'createdAt', p.created_at, 'expiresAt', p.expires_at, 'decidedBy', p.decided_by, 'decidedAt', p.decided_at) ORDER BY p.created_at DESC), '[]')
      FROM (SELECT * FROM media_proposals WHERE client_id = :'c'::uuid ORDER BY created_at DESC LIMIT 60) p LEFT JOIN paid_campaigns c ON c.id = p.campaign_id;`, { c: clientId });
  }

  /** The Media buying screen. */
  async function overview(m: Member, clientId: string) {
    const r = need(m, clientId, 'view');
    expire(clientId);
    const g = o.paid.guardrails(clientId), daily = o.paid.committed(clientId);
    let results: Record<string, any> = { connected: false };
    try { results = await o.connections.ads(m, clientId); } catch (e) { if (!(e instanceof AuthError)) throw e; }
    let google: Record<string, any> = { connected: false };
    try { google = await o.connections.googleAdsReport(m, clientId); } catch (e) { if (!(e instanceof AuthError)) throw e; }
    const googleSpend = google.connected && !google.error ? Math.round(google.totals.cost * 100) / 100 : null;
    let microsoft: Record<string, any> = { connected: false };
    try { microsoft = await o.connections.microsoftAdsReport(m, clientId); } catch (e) { if (!(e instanceof AuthError)) throw e; }
    let linkedin: Record<string, any> = { connected: false };
    try { linkedin = await o.connections.linkedInAdsReport(m, clientId); } catch (e) { if (!(e instanceof AuthError)) throw e; }
    const linkedinSpend = linkedin.connected && !linkedin.error ? Math.round(linkedin.totals.cost * 100) / 100 : null;
    let pinterest: Record<string, any> = { connected: false };
    try { pinterest = await o.connections.pinterestAdsReport(m, clientId); } catch (e) { if (!(e instanceof AuthError)) throw e; }
    const pinterestSpend = pinterest.connected && !pinterest.error ? Math.round(pinterest.totals.cost * 100) / 100 : null;
    let tiktok: Record<string, any> = { connected: false };
    try { tiktok = await o.connections.tiktokAdsReport(m, clientId); } catch (e) { if (!(e instanceof AuthError)) throw e; }
    const tiktokSpend = tiktok.connected && !tiktok.error ? Math.round(tiktok.totals.cost * 100) / 100 : null;
    const microsoftSpend = microsoft.connected && !microsoft.error ? Math.round(microsoft.totals.cost * 100) / 100 : null;
    const spend28 = results.totals?.spend ?? null;
    const capUse = (v: number, cap: number | null | undefined) => cap ? Math.round(v / cap * 1000) / 10 : null;
    const pacing = { dailyBudgets: daily, monthlyRunRate: Math.round(daily * DAYS_A_MONTH * 100) / 100, spend28, googleSpend30: googleSpend, microsoftSpend30: microsoftSpend, tiktokSpend30: tiktokSpend, linkedinSpend30: linkedinSpend, pinterestSpend30: pinterestSpend, currency: results.currency ?? google.currency ?? microsoft.currency ?? null,
      dailyCapUse: capUse(daily, g?.dailyCap), monthlyCapUse: capUse(daily * DAYS_A_MONTH, g?.monthlyCap), spend28CapUse: spend28 != null ? capUse(spend28, g?.monthlyCap) : null };
    const alert = g && [pacing.dailyCapUse, pacing.monthlyCapUse, pacing.spend28CapUse].some(x => x != null && x >= g.alertPct);
    const running = (ch: string) => campaigns(clientId).filter(c => c.channel === ch && ['active', 'waiting_approval'].includes(c.status)).reduce((t, c) => t + Number(c.daily_budget), 0);
    const inputs: ChannelInput[] = [];
    if (results.connected) inputs.push({ channel: 'meta', name: LABEL.meta, account: results.account ?? null, error: results.error ?? null, days: 28, spend: results.totals?.spend ?? 0,
      clicks: results.totals?.clicks ?? 0, impressions: results.totals?.impressions ?? 0, conversions: (results.totals?.leads ?? 0) + (results.totals?.purchases ?? 0), runningDaily: running('meta') });
    for (const [ch, d] of [['google', google], ['microsoft', microsoft], ['tiktok', tiktok], ['linkedin', linkedin], ['pinterest', pinterest]] as const)
      if (d.connected) inputs.push({ channel: ch, name: LABEL[ch], account: d.account ?? null, error: d.error ?? null, days: 30, spend: d.totals?.cost ?? 0,
        clicks: d.totals?.clicks ?? 0, impressions: d.totals?.impressions ?? 0, conversions: d.totals?.conversions ?? 0, runningDaily: running(ch) });
    const channels = crossChannel(inputs);
    // After a move, the numbers behind the suggestion stay the same for weeks: no new move for MOVE_WAIT_DAYS.
    const lastMove = q<{ from: string; to: string; amount: number; at: string; by: string } | null>(`SELECT json_build_object('from', from_channel, 'to', to_channel, 'amount', amount, 'at', moved_at, 'by', moved_by)
      FROM budget_moves WHERE client_id = :'c'::uuid ORDER BY moved_at DESC LIMIT 1;`, { c: clientId });
    const waitUntil = lastMove ? new Date(Date.parse(lastMove.at) + MOVE_WAIT_DAYS * 86400_000).toISOString() : null;
    const resting = !!waitUntil && Date.parse(waitUntil) > Date.now();
    const channelsView = { ...channels, lastMove, ...(channels.suggestion && resting ? { suggestion: { ...channels.suggestion, canApply: false, waitUntil } } : {}) };
    const aiReady = q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM agency_assistant_keys k JOIN clients c ON c.agency_id = k.agency_id WHERE c.id = :'c'::uuid));`, { c: clientId });
    const runs = q<unknown[]>(`SELECT coalesce(json_agg(json_build_object('runBy', run_by, 'summary', summary, 'proposals', proposals, 'at', created_at) ORDER BY created_at DESC), '[]')
      FROM (SELECT * FROM media_agent_runs WHERE client_id = :'c'::uuid ORDER BY created_at DESC LIMIT 5) x;`, { c: clientId });
    return { edit: r.edit, setGuardrails: r.approve || r.owner, guardrails: g, pacing, alert: !!alert, aiReady, runs, channels: channelsView,
      proposals: proposals(clientId), keywords: keywordAnalysis(clientId, g?.monthlyCap ?? null),
      google: google.connected ? { account: google.account, error: google.error ?? null, totals: google.totals ?? null, campaigns: google.campaigns ?? [], searchTerms: google.searchTerms ?? [] } : null,
      linkedin: linkedin.connected ? { account: linkedin.account, error: linkedin.error ?? null, totals: linkedin.totals ?? null, campaigns: linkedin.campaigns ?? [] } : null,
      pinterest: pinterest.connected ? { account: pinterest.account, error: pinterest.error ?? null, totals: pinterest.totals ?? null, campaigns: pinterest.campaigns ?? [] } : null,
      tiktok: tiktok.connected ? { account: tiktok.account, error: tiktok.error ?? null, totals: tiktok.totals ?? null, campaigns: tiktok.campaigns ?? [] } : null,
      microsoft: microsoft.connected ? { account: microsoft.account, error: microsoft.error ?? null, totals: microsoft.totals ?? null, campaigns: microsoft.campaigns ?? [], searchTerms: microsoft.searchTerms ?? [] } : null,
      campaigns: campaigns(clientId).map(c => ({ id: c.id, name: c.name, channel: c.channel, status: c.status, dailyBudget: Number(c.daily_budget), extCampaign: c.ext_campaign, negatives: c.negatives })) };
  }

  /** Applies the cross-channel suggestion: lowers the running campaigns on one channel and raises those on the other by
   *  the same daily amount, split by their current budgets. Each change goes through the usual budget change (approval
   *  first when the agency asks for it, guardrails checked), lowering first so caps leave room for the raises. */
  async function moveBudget(m: Member, clientId: string, b: Record<string, unknown>) {
    need(m, clientId, 'edit');
    const s = (await overview(m, clientId)).channels.suggestion;
    if (s?.waitUntil) throw new AuthError(409, `Budget was moved for this client on ${s.waitUntil ? new Date(Date.parse(s.waitUntil) - MOVE_WAIT_DAYS * 86400_000).toISOString().slice(0, 10) : ''}. Give the new budgets ${MOVE_WAIT_DAYS} days before moving again.`);
    if (!s || s.from !== b.from || s.to !== b.to || s.amount !== Number(b.amount)) throw new AuthError(409, 'The numbers have changed since this page loaded. Look at the suggestion again.');
    const running = (ch: string) => campaigns(clientId).filter(c => c.channel === ch && c.status === 'active');
    const from = running(s.from), to = running(s.to);
    if (!from.length || !to.length) throw new AuthError(409, `There are no running ${!from.length ? LABEL[s.from] : LABEL[s.to]} campaigns in ${BRAND} to move budget ${!from.length ? 'from' : 'to'}`);
    const split = (list: Campaign[], total: number) => {
      const sum = list.reduce((t, c) => t + Number(c.daily_budget), 0);
      let left = total;
      return list.map((c, i) => { const part = i === list.length - 1 ? r2(left) : r2(total * Number(c.daily_budget) / sum); left -= part; return { c, part }; });
    };
    // Plan the whole move first: no more than the lowered campaigns can give (budgets stay at 1 or more) or the raised
    // ones may take in one change under the guardrails. The total stays the same, so the caps hold once the lowering runs.
    const g = o.paid.guardrails(clientId);
    const canGive = from.reduce((t, c) => t + Number(c.daily_budget) - 1, 0);
    const canTake = g ? to.reduce((t, c) => t + Math.floor(Number(c.daily_budget) * g.maxIncreasePct) / 100, 0) : Infinity;
    const move = r2(Math.min(s.amount, canGive, canTake));
    if (move < 1) throw new AuthError(409, 'The guardrails leave no room to move budget between these channels right now');
    const plan = [...split(from, move).map(({ c, part }) => ({ c, next: r2(Number(c.daily_budget) - part) })),
                  ...split(to, move).map(({ c, part }) => ({ c, next: r2(Number(c.daily_budget) + part) }))].filter(x => x.next !== Number(x.c.daily_budget));
    const changes: { campaign: string; channel: string; from: number; to: number; outcome: 'done' | 'waiting' | 'refused'; error?: string }[] = [];
    for (const x of plan) {   // lowering first, so the caps leave room for the raises
      try {
        const r = await o.paid.live(m, x.c.id, 'budget', x.next);
        changes.push({ campaign: x.c.name, channel: x.c.channel, from: Number(x.c.daily_budget), to: x.next, outcome: r.waiting ? 'waiting' : 'done' });
      } catch (e) {
        if (!(e instanceof AuthError)) throw e;
        changes.push({ campaign: x.c.name, channel: x.c.channel, from: Number(x.c.daily_budget), to: x.next, outcome: 'refused', error: e.message });
      }
    }
    if (changes.some(x => x.outcome !== 'refused'))
      q(`BEGIN; SELECT set_config('app.actor', :'by', true) \\g /dev/null
        INSERT INTO budget_moves (agency_id, client_id, from_channel, to_channel, amount, moved_by) SELECT agency_id, id, :'f', :'t', :'a'::numeric, :'by' FROM clients WHERE id = :'c'::uuid;
        SELECT 'null'::json; COMMIT;`, { by: m.email, c: clientId, f: s.from, t: s.to, a: String(move) });
    return { changes, moved: move, capped: move < s.amount ? `Moved ${move.toFixed(2)} of ${s.amount.toFixed(2)}: ${move === r2(canTake) ? `the guardrails allow raising a budget by ${g!.maxIncreasePct}% in one change` : 'the lowered campaigns can’t go below 1 a day'}.` : null };
  }

  /** Approve access (or the agency owner): set or clear the client's guardrails. */
  function setGuardrails(m: Member, clientId: string, b: Record<string, unknown>) {
    const r = need(m, clientId, 'view');
    if (!r.approve && !r.owner) throw new AuthError(403, 'Only someone with Paid media approve access can set spend guardrails');
    const money = (k: string, max: number) => {
      const v = b[k];
      if (v === null || v === undefined || v === '') return '';
      const n = Number(v);
      if (!Number.isFinite(n) || n < 1 || n > max) throw new AuthError(400, `Set the ${k === 'dailyCap' ? 'daily' : 'monthly'} cap between 1 and ${max.toLocaleString('en-US')}, or leave it empty`);
      return String(Math.round(n * 100) / 100);
    };
    const pct = (k: string, lo: number, hi: number, dflt: number) => {
      const n = b[k] === undefined || b[k] === '' ? dflt : Number(b[k]);
      if (!Number.isInteger(n) || n < lo || n > hi) throw new AuthError(400, `Set ${k === 'maxIncreasePct' ? 'the most one change can raise a budget' : 'the alert level'} between ${lo}% and ${hi}%`);
      return String(n);
    };
    const v = { daily: money('dailyCap', 1_000_000), monthly: money('monthlyCap', 30_000_000), inc: pct('maxIncreasePct', 1, 1000, 50), alert: pct('alertPct', 10, 100, 80) };
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO spend_guardrails (client_id, agency_id, daily_cap, monthly_cap, max_increase_pct, alert_pct, updated_by)
         SELECT id, agency_id, nullif(:'d', '')::numeric, nullif(:'mo', '')::numeric, :'inc'::int, :'al'::int, :'actor' FROM clients WHERE id = :'c'::uuid
       ON CONFLICT (client_id) DO UPDATE SET daily_cap = EXCLUDED.daily_cap, monthly_cap = EXCLUDED.monthly_cap, max_increase_pct = EXCLUDED.max_increase_pct,
         alert_pct = EXCLUDED.alert_pct, updated_by = EXCLUDED.updated_by, updated_at = now();
       SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, d: v.daily, mo: v.monthly, inc: v.inc, al: v.alert });
    return o.paid.guardrails(clientId);
  }

  /** Checks a proposal against the client's campaigns and guardrails; returns the reason it can't stand, or null. */
  function invalid(clientId: string, p: Proposal, camps: Campaign[]): string | null {
    if (!['pause', 'resume', 'budget', 'keywords', 'negatives', 'note'].includes(p.kind)) return 'unknown kind';
    if (!p.title?.trim()) return 'no title';
    if (p.kind === 'keywords') {
      const k = (p.keywords ?? []).map(x => String(x).toLowerCase().trim()).filter(Boolean);
      return k.length && k.length <= 50 && k.every(x => x.length <= 120 && !/[\x00-\x1f]/.test(x)) ? null : 'keywords: 1 to 50, each up to 120 characters';
    }
    if (p.kind === 'note') return null;
    const c = camps.find(x => x.id === p.campaign_id);
    if (!c) return 'not one of this client’s campaigns';
    if (p.kind === 'negatives') {
      const k = (p.keywords ?? []).map(x => String(x).toLowerCase().trim()).filter(Boolean);
      if (c.channel !== 'google' && c.channel !== 'microsoft') return 'negative keywords are for Google and Microsoft campaigns';
      return k.length && k.length <= 50 && k.every(x => x.length <= 80 && !/[\x00-\x1f]/.test(x)) ? null : 'negatives: 1 to 50, each up to 80 characters';
    }
    if (p.kind === 'pause') return c.status === 'active' ? null : 'only a running campaign can be paused';
    if (p.kind === 'resume') return c.status === 'paused' ? o.paid.blocked(c, 'resume') : 'only a paused campaign can be resumed';
    if (!(Number.isFinite(p.budget) && p.budget >= 1 && p.budget <= 100000)) return 'budget between 1 and 100,000';
    if (!['active', 'paused'].includes(c.status)) return 'only an active or paused campaign’s budget can change';
    return o.paid.blocked(c, 'budget', Math.round(p.budget * 100) / 100);
  }
  function save(actor: string, clientId: string, p: Proposal, source: 'agent' | 'assistant' | 'rule') {
    const camp = ['pause', 'resume', 'budget', 'negatives'].includes(p.kind) ? p.campaign_id : '';
    const kw = p.kind === 'keywords' || p.kind === 'negatives' ? [...new Set(p.keywords.map(x => String(x).toLowerCase().trim()).filter(Boolean))] : [];
    return q<{ id: string }>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      INSERT INTO media_proposals (agency_id, client_id, campaign_id, kind, budget, keywords, title, rationale, impact, source, created_by)
        SELECT agency_id, id, nullif(:'camp', '')::uuid, :'kind', nullif(:'b', '')::numeric, :'kw'::text[], left(:'t', 200), left(:'r', 4000), left(:'i', 1000), :'src', :'actor'
        FROM clients WHERE id = :'c'::uuid RETURNING json_build_object('id', id); COMMIT;`,
      { actor, c: clientId, camp, kind: p.kind, b: p.kind === 'budget' ? String(Math.round(p.budget * 100) / 100) : '',
        kw: '{' + kw.map(x => '"' + x.replace(/["\\]/g, '') + '"').join(',') + '}', t: p.title.trim(), r: p.rationale ?? '', i: p.impact ?? '', src: source });
  }

  /** Ask Ordix (or another caller) queues one proposal for a person to apply. */
  function propose(m: Member, clientId: string, p: Proposal, source: 'agent' | 'assistant' = 'assistant') {
    need(m, clientId, 'edit');
    const why = invalid(clientId, p, campaigns(clientId));
    if (why) throw new AuthError(400, `That proposal can’t be queued: ${why}`);
    return save(m.email, clientId, p, source);
  }

  /** Runs the AI media buyer for a client: its proposals go to the queue, nothing changes on the ad platform. */
  async function runAgent(m: Member, clientId: string) {
    need(m, clientId, 'edit');
    const runsToday = q<number>(`SELECT count(*) FROM media_agent_runs WHERE client_id = :'c'::uuid AND created_at > now() - interval '24 hours';`, { c: clientId });
    if (runsToday >= RUNS_A_DAY) throw new AuthError(429, `That’s ${RUNS_A_DAY} media buyer runs for this client today. Try again tomorrow.`);
    const key = q<{ ref: string; model: string } | null>(`SELECT to_json(k) FROM (SELECT k.secret_ref AS ref, k.model FROM agency_assistant_keys k
      JOIN clients c ON c.agency_id = k.agency_id WHERE c.id = :'c'::uuid) k;`, { c: clientId });
    if (!key) throw new AuthError(409, `The media buyer uses the agency’s Anthropic key. The agency owner can add it in Ask ${BRAND}.`);

    const view = await overview(m, clientId);
    const camps = campaigns(clientId);
    const r = view.pacing, g = view.guardrails;
    let results: Record<string, any> = {};
    try { results = await o.connections.ads(m, clientId); } catch { /* shown as missing */ }
    const brief = {
      client: q<string>(`SELECT to_json(name) FROM clients WHERE id = :'c'::uuid;`, { c: clientId }),
      campaigns: camps.map(c => ({ id: c.id, channel: c.channel, platform_campaign_id: c.ext_campaign, keywords: c.keywords, negatives: c.negatives, name: c.name, status: c.status, objective: c.objective, daily_budget: Number(c.daily_budget), launched_at: c.launched_at, countries: c.countries })),
      guardrails: g ? { daily_cap: g.dailyCap, monthly_cap: g.monthlyCap, most_one_change_raises_a_budget_pct: g.maxIncreasePct } : 'none set',
      all_channels_side_by_side: view.channels,
      running_daily_budgets: r.dailyBudgets, monthly_run_rate: r.monthlyRunRate,
      meta_results_last_28_days: results.connected ? (results.error ? { error: results.error } : { currency: results.currency, totals: results.totals, top_campaigns: results.campaigns, weekly_spend: results.weeks }) : 'Meta ad account not connected',
      linkedin_ads_last_30_days: view.linkedin ? (view.linkedin.error ? { error: view.linkedin.error } : { totals: view.linkedin.totals, campaigns: view.linkedin.campaigns }) : 'LinkedIn ad account not connected',
      pinterest_ads_last_30_days: view.pinterest ? (view.pinterest.error ? { error: view.pinterest.error } : { totals: view.pinterest.totals, campaigns: view.pinterest.campaigns }) : 'Pinterest ad account not connected',
      tiktok_ads_last_30_days: view.tiktok ? (view.tiktok.error ? { error: view.tiktok.error } : { totals: view.tiktok.totals, campaigns: view.tiktok.campaigns }) : 'TikTok ad account not connected',
      microsoft_advertising_last_30_days: view.microsoft ? (view.microsoft.error ? { error: view.microsoft.error } : { totals: view.microsoft.totals, campaigns: view.microsoft.campaigns, search_terms: view.microsoft.searchTerms.slice(0, 60) }) : 'Microsoft Advertising account not connected',
      google_ads_last_30_days: view.google ? (view.google.error ? { error: view.google.error } : { totals: view.google.totals, campaigns: view.google.campaigns, search_terms: view.google.searchTerms.slice(0, 60) }) : 'Google Ads account not connected',
      keywords: { assumed_ad_click_rate: AD_CTR, list: view.keywords.keywords.slice(0, 40) },
      open_proposals: (view.proposals as any[]).filter(p => p.status === 'proposed').map(p => p.title),
    };

    const client = new Anthropic({ apiKey: o.secrets.get(key.ref), baseURL: 'https://api.anthropic.com', maxRetries: 2, ...(o.fetchFn ? { fetch: o.fetchFn } : {}) });
    let out: { summary: string; proposals: Proposal[] } | null = null, input = 0, output = 0;
    try {
      const res = await client.beta.messages.create({
        model: key.model || ASSISTANT_MODEL, max_tokens: 8000, system: SYSTEM, tools: [PLAN_TOOL], tool_choice: { type: 'tool', name: 'submit_plan' },
        messages: [{ role: 'user', content: 'Review this client’s paid media and submit your plan.\n\n' + JSON.stringify(brief) }],
      } as Anthropic.Beta.MessageCreateParamsNonStreaming);
      input = res.usage.input_tokens ?? 0; output = res.usage.output_tokens ?? 0;
      if (res.stop_reason === 'refusal') throw new AuthError(422, 'Claude declined to review this account.');
      const use = res.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use' && b.name === 'submit_plan');
      if (!use) throw new AuthError(502, 'The media buyer didn’t return a plan. Try again.');
      out = use.input as { summary: string; proposals: Proposal[] };
    } catch (e) {
      if (e instanceof AuthError) throw e;
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError)
        throw new AuthError(502, `Anthropic rejected the agency’s API key. The agency owner can replace it in Ask ${BRAND}.`);
      if (e instanceof Anthropic.RateLimitError) throw new AuthError(429, 'Claude is busy (Anthropic rate limit). Try again in a minute.');
      if (e instanceof Anthropic.APIError) { console.error(e); throw new AuthError(502, 'The media buyer couldn’t reach Claude. Try again.'); }
      throw e;
    }
    const kept: string[] = [], dropped: { title: string; reason: string }[] = [];
    for (const p of (out.proposals ?? []).slice(0, MAX_PROPOSALS)) {
      const why = invalid(clientId, p, camps);
      if (why) { dropped.push({ title: String(p.title ?? ''), reason: why }); continue; }
      kept.push(save(m.email, clientId, p, 'agent').id);
    }
    const summary = String(out.summary ?? '').slice(0, 4000);
    q(`INSERT INTO media_agent_runs (agency_id, client_id, run_by, model, summary, proposals, input_tokens, output_tokens)
       SELECT agency_id, id, :'p', :'model', :'s', :'n'::int, :'i'::int, :'o'::int FROM clients WHERE id = :'c'::uuid; SELECT 'null'::json;`,
      { c: clientId, p: m.email, model: key.model || ASSISTANT_MODEL, s: summary, n: String(kept.length), i: String(input), o: String(output) });
    return { summary, proposals: kept.length, dropped };
  }

  function proposal(m: Member, id: string) {
    const p = as<{ id: string; client_id: string; kind: Proposal['kind']; campaign_id: string | null; budget: number | null; keywords: string[]; status: string; expires_at: string } | null>(m,
      `SELECT to_json(p) FROM media_proposals p WHERE id = :'id'::uuid;`, { id });
    if (!p) throw new AuthError(404, 'Proposal not found');
    return p;
  }
  const decide = (actor: string, id: string, status: string, error: string | null = null) =>
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       UPDATE media_proposals SET status = :'s', error = nullif(:'e', ''), decided_by = :'actor', decided_at = now() WHERE id = :'id'::uuid; SELECT 'null'::json; COMMIT;`,
      { actor, id, s: status, e: error ?? '' });

  /** Applies a proposal through the paid media builder (its access checks, approvals and guardrails). */
  async function apply(m: Member, id: string) {
    const p = proposal(m, id);
    need(m, p.client_id, 'edit');
    expire(p.client_id);
    const cur = q<string>(`SELECT to_json(status) FROM media_proposals WHERE id = :'id'::uuid;`, { id });
    if (cur !== 'proposed' && cur !== 'failed') throw new AuthError(409, `This proposal is ${cur.replace('_', ' ')}`);
    if (p.kind === 'note') throw new AuthError(409, 'A note has nothing to apply; dismiss it when it’s handled');
    try {
      if (p.kind === 'keywords') {
        q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
           INSERT INTO tracked_keywords (agency_id, client_id, keyword, added_by)
             SELECT c.agency_id, c.id, k, :'actor' FROM clients c, unnest(:'kw'::text[]) k WHERE c.id = :'c'::uuid
           ON CONFLICT DO NOTHING; SELECT 'null'::json; COMMIT;`,
          { actor: m.email, c: p.client_id, kw: '{' + p.keywords.map(x => '"' + x.replace(/["\\]/g, '') + '"').join(',') + '}' });
        decide(m.email, id, 'applied');
        return { status: 'applied', message: `Added ${p.keywords.length} keywords to tracking` };
      }
      if (p.kind === 'negatives') { await o.paid.addNegatives(m, p.campaign_id!, p.keywords); decide(m.email, id, 'applied'); return { status: 'applied', message: `Blocked ${p.keywords.length} search terms` }; }
      if (p.kind === 'pause') { await o.paid.pause(m, p.campaign_id!); decide(m.email, id, 'applied'); return { status: 'applied', message: 'Campaign paused' }; }
      const r = await o.paid.live(m, p.campaign_id!, p.kind, p.kind === 'budget' ? Number(p.budget) : undefined);
      decide(m.email, id, r.waiting ? 'waiting_approval' : 'applied');
      return { status: r.waiting ? 'waiting_approval' : 'applied', message: r.waiting ? 'Sent for approval' : p.kind === 'budget' ? 'Budget changed' : 'Campaign resumed' };
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'It couldn’t be applied';
      decide(m.email, id, 'failed', msg.slice(0, 500));
      throw e;
    }
  }

  function dismiss(m: Member, id: string) {
    need(m, proposal(m, id).client_id, 'edit');
    expire(proposal(m, id).client_id);
    const p = proposal(m, id);
    if (!['proposed', 'failed'].includes(p.status)) throw new AuthError(409, `This proposal is ${p.status.replace('_', ' ')}`);
    decide(m.email, id, 'dismissed');
    return { status: 'dismissed' };
  }

  /** Rules (061) queue proposals as themselves; the same checks as the media buyer's. */
  function queue(actor: string, clientId: string, p: Proposal): string | null {
    expire(clientId);
    return invalid(clientId, p, campaigns(clientId)) ?? (save(actor, clientId, p, 'rule'), null);
  }

  return { overview, moveBudget, setGuardrails, keywordAnalysis, propose, runAgent, apply, dismiss, queue };
}
export type MediaBuying = ReturnType<typeof createMediaBuying>;
