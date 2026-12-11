// Paid media builder: draft a campaign step by step, then launch, pause, resume or change its budget on the
// client's own ad account: Meta (Marketing API), Google Ads Search campaigns (060, googleads.ts) or Microsoft
// Advertising Search campaigns (062, microsoftads.ts; built like Google's) or TikTok Traffic campaigns with a video ad
// (063, tiktokads.ts), LinkedIn Sponsored Content campaigns (064, linkedinads.ts) or Pinterest Consideration campaigns
// promoting a Pin (075, pinterestads.ts).
//
// Drafts are written as the member (row-level security: ads edit, the client must be reachable). Live actions
// (launch, resume, budget) follow the agency's setting: 'immediate' runs them for anyone with ads edit;
// 'approve_first' parks them until someone with ads approve approves. Pausing always runs at once.
// The ad platform calls run after the database checks, with the member as the recorded actor.
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { MetaError, OBJECTIVES, type Meta } from './meta.ts';
import type { Connections } from './connections.ts';
import { GoogleAdsError, GEO, type GoogleAds } from './googleads.ts';
import { MicrosoftAdsError, COUNTRY_NAMES, type MicrosoftAds } from './microsoftads.ts';
import { TikTokAdsError, type TikTokAds } from './tiktokads.ts';
import { LinkedInAdsError, type LinkedInAds } from './linkedinads.ts';
import { PinterestAdsError, type PinterestAds } from './pinterestads.ts';

type Member = SignedIn & { workspace: Workspace };
export type Action = 'launch' | 'resume' | 'budget';
export type Guardrails = { dailyCap: number | null; monthlyCap: number | null; maxIncreasePct: number; alertPct: number; updatedBy: string; updatedAt: string };
export const DAYS_A_MONTH = 30.4;
export interface Campaign {
  id: string; client_id: string; channel: 'meta' | 'google' | 'microsoft' | 'tiktok' | 'linkedin' | 'pinterest'; name: string; objective: string; special_category: string;
  countries: string[]; cities: string; age_min: number; age_max: number; daily_budget: number; start_date: string | null; end_date: string | null;
  page_id: string; headline: string; primary_text: string; link_url: string; image_url: string; call_to_action: string;
  status: string; pending: { action: Action; budget?: number; prev: string } | null; ad_account: string;
  ext_campaign: string | null; ext_adset: string | null; ext_creative: string | null; ext_ad: string | null; error: string | null;
  created_by: string; created_at: string; launched_at: string | null;
  keywords: string[]; negatives: string[]; match_type: string; headlines: string[]; descriptions: string[]; max_cpc: number | null;
  ext_budget: string | null; google_steps: string[]; video_url: string; display_name: string;
}
const FIELDS = ['name', 'objective', 'special_category', 'countries', 'cities', 'age_min', 'age_max', 'daily_budget', 'start_date', 'end_date',
  'page_id', 'headline', 'primary_text', 'link_url', 'image_url', 'call_to_action', 'video_url', 'display_name'] as const;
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

/** Splits text (one per line, or commas for keywords) or a list into clean, de-duplicated items. */
export function listOf(x: unknown, commas: boolean): string[] {
  const raw = Array.isArray(x) ? x.map(String) : String(x ?? '').split(commas ? /[\n,]+/ : /\n+/);
  return [...new Set(raw.map(v => v.replace(/\s+/g, ' ').trim()).filter(Boolean))];
}
const pgArray = (a: string[]) => '{' + a.map(v => '"' + v.replace(/["\\]/g, '') + '"').join(',') + '}';
const ACCOUNT = { meta: 'meta_ad_account', google: 'google_ads_account', microsoft: 'microsoft_ads_account', tiktok: 'tiktok_ad_account', linkedin: 'linkedin_ad_account', pinterest: 'pinterest_ad_account' } as const;
const PLATFORM = { meta: 'Meta', google: 'Google Ads', microsoft: 'Microsoft Advertising', tiktok: 'TikTok Ads', linkedin: 'LinkedIn Campaign Manager', pinterest: 'Pinterest Ads Manager' } as const;
/** An ad platform error as the app's error, keeping the platform's own message. */
const platformError = (e: unknown) => e instanceof GoogleAdsError || e instanceof MicrosoftAdsError || e instanceof TikTokAdsError || e instanceof LinkedInAdsError || e instanceof PinterestAdsError || e instanceof MetaError
  ? new AuthError(e.status === 429 ? 429 : e.status === 409 ? 409 : 502, e.message) : e;

export function createPaidMedia(o: { db: DbConfig; connections: Connections; meta: Meta; googleAds?: GoogleAds; microsoftAds?: MicrosoftAds; tiktokAds?: TikTokAds; linkedInAds?: LinkedInAds; pinterestAds?: PinterestAds }) {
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
    const gacct = o.connections.selected(clientId, ['google_ads_account'])[0] ?? null;
    const macct = o.connections.selected(clientId, ['microsoft_ads_account'])[0] ?? null;
    const tacct = o.connections.selected(clientId, ['tiktok_ad_account'])[0] ?? null;
    const lacct = o.connections.selected(clientId, ['linkedin_ad_account'])[0] ?? null;
    const liPages = q<{ id: string; label: string }[]>(`
      SELECT coalesce(json_agg(DISTINCT jsonb_build_object('id', p.external_id, 'label', p.label)), '[]')
      FROM connection_properties p JOIN connections c ON c.id = p.connection_id
      WHERE p.client_id = :'c'::uuid AND p.kind = 'linkedin_page' AND c.status <> 'disconnected';`, { c: clientId });
    const pacct = o.connections.selected(clientId, ['pinterest_ad_account'])[0] ?? null;
    const boards = q<{ id: string; label: string }[]>(`
      SELECT coalesce(json_agg(DISTINCT jsonb_build_object('id', p.external_id, 'label', p.label)), '[]')
      FROM connection_properties p JOIN connections c ON c.id = p.connection_id
      WHERE p.client_id = :'c'::uuid AND p.kind = 'pinterest_board' AND c.status <> 'disconnected';`, { c: clientId });
    const pages = q<{ id: string; label: string }[]>(`
      SELECT coalesce(json_agg(DISTINCT jsonb_build_object('id', p.external_id, 'label', p.label)), '[]')
      FROM connection_properties p JOIN connections c ON c.id = p.connection_id
      WHERE p.client_id = :'c'::uuid AND p.kind = 'meta_page' AND c.status <> 'disconnected';`, { c: clientId });
    return { ...d, adAccount: acct ? { label: acct.label, status: acct.status } : null, googleAccount: gacct ? { label: gacct.label, status: gacct.status } : null,
             microsoftAccount: macct ? { label: macct.label, status: macct.status } : null, microsoftReady: !!o.microsoftAds?.configured,
             tiktokAccount: tacct ? { label: tacct.label, status: tacct.status } : null,
             linkedInAccount: lacct ? { label: lacct.label, status: lacct.status } : null, linkedInReady: !!o.linkedInAds, linkedInPages: liPages,
             pinterestAccount: pacct ? { label: pacct.label, status: pacct.status } : null, pinterestReady: !!o.pinterestAds, pinterestBoards: boards,
             countries: Object.keys(GEO), pages,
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
    const channel = ['google', 'microsoft', 'tiktok', 'linkedin', 'pinterest'].includes(String(input.channel)) ? String(input.channel) : 'meta';
    const who = channel === 'microsoft' ? 'Microsoft' : 'Google';
    const kw = listOf(input.keywords, true).map(k => k.toLowerCase()), neg = listOf(input.negatives, true).map(k => k.toLowerCase());
    const heads = listOf(input.headlines, false), descs = listOf(input.descriptions, false);
    const mt = ['broad', 'phrase', 'exact'].includes(String(input.match_type)) ? String(input.match_type) : 'phrase';
    const cpc = input.max_cpc === '' || input.max_cpc == null ? '' : String(Number(input.max_cpc));
    if (channel === 'tiktok') {
      if (v.primary_text.length > 100) throw new AuthError(400, 'TikTok ad text can be up to 100 characters');
      if (v.display_name.length > 40) throw new AuthError(400, 'The name shown on the ad can be up to 40 characters');
      v.special_category = 'none'; v.page_id = ''; v.objective = 'traffic';
    }
    if (channel === 'linkedin') {
      if (v.primary_text.length > 600) throw new AuthError(400, 'Keep LinkedIn intro text to 600 characters (LinkedIn cuts it after about 150 in the feed)');
      if (v.headline.length > 200) throw new AuthError(400, 'LinkedIn headlines can be up to 200 characters');
      v.special_category = 'none'; v.objective = 'traffic';
    }
    if (channel === 'pinterest') {
      if (Array.from(v.primary_text).length > 500) throw new AuthError(400, 'Pin descriptions can be up to 500 characters');
      if (Array.from(v.headline).length > 100) throw new AuthError(400, 'Pin titles can be up to 100 characters');
      if (v.image_url && !/^https:\/\/\S+$/.test(v.image_url)) throw new AuthError(400, 'The image link must start with https://');
      v.special_category = 'none'; v.objective = 'traffic';
    }
    if (channel === 'google' || channel === 'microsoft') {
      if (kw.length > 200 || kw.some(k => k.length > 80 || k.split(' ').length > 10)) throw new AuthError(400, 'Use up to 200 keywords, each up to 80 characters and 10 words');
      if (neg.length > 500 || neg.some(k => k.length > 80)) throw new AuthError(400, 'Use up to 500 negative keywords, each up to 80 characters');
      if (heads.length > 15 || heads.some(h => h.length > 30)) throw new AuthError(400, `${who} allows up to 15 headlines of up to 30 characters`);
      if (descs.length > 4 || descs.some(h => h.length > 90)) throw new AuthError(400, `${who} allows up to 4 descriptions of up to 90 characters`);
      if (cpc && !(Number(cpc) >= 0.01 && Number(cpc) <= 1000)) throw new AuthError(400, 'Set the most to pay per click between 0.01 and 1,000, or leave it empty');
      const known = channel === 'microsoft' ? COUNTRY_NAMES : GEO;
      const bad = v.countries.slice(1, -1).split(',').filter(c => !(c in known));
      if (bad.length) throw new AuthError(400, `${who} campaigns can target ${Object.keys(known).join(', ')} for now (not ${bad.join(', ')})`);
      v.special_category = 'none'; v.page_id = ''; v.objective = 'traffic';
    }
    Object.assign(v, { keywords: pgArray(kw), negatives: pgArray(neg), headlines: pgArray(heads), descriptions: pgArray(descs), match_type: mt, max_cpc: cpc, channel });
    if (v.objective && !OBJECTIVES[v.objective]) throw new AuthError(400, 'Choose a goal');
    const cols = `name = :'name', objective = coalesce(nullif(:'objective', ''), 'traffic'), special_category = coalesce(nullif(:'special_category', ''), 'none'),
      countries = :'countries'::text[], cities = :'cities', age_min = coalesce(nullif(:'age_min', '')::int, 18), age_max = coalesce(nullif(:'age_max', '')::int, 65),
      daily_budget = coalesce(nullif(:'daily_budget', '')::numeric, 10), start_date = nullif(:'start_date', '')::date, end_date = nullif(:'end_date', '')::date,
      page_id = :'page_id', headline = :'headline', primary_text = :'primary_text', link_url = :'link_url', image_url = :'image_url',
      call_to_action = coalesce(nullif(:'call_to_action', ''), 'LEARN_MORE'), keywords = :'keywords'::text[], negatives = :'negatives'::text[],
      match_type = :'match_type', headlines = :'headlines'::text[], descriptions = :'descriptions'::text[], max_cpc = nullif(:'max_cpc', '')::numeric,
      video_url = :'video_url', display_name = :'display_name'`;
    try {
      if (id) {
        const r = as<Campaign | null>(m, `UPDATE paid_campaigns SET ${cols} WHERE id = :'id'::uuid AND client_id = :'c'::uuid AND channel = :'channel' RETURNING to_json(paid_campaigns.*);`, { ...v, id, c: clientId });
        if (!r) throw new AuthError(403, 'Only drafts can be edited, by someone with Paid media edit access');
        return r;
      }
      return as<Campaign>(m, `
        INSERT INTO paid_campaigns (client_id, channel, name) VALUES (:'c'::uuid, :'channel', :'name') RETURNING id \\gset
        UPDATE paid_campaigns SET ${cols} WHERE id = :'id'::uuid RETURNING to_json(paid_campaigns.*);`, { ...v, c: clientId });
    } catch (e) {
      if (e instanceof AuthError) throw e;
      throw new AuthError(400, dbMessage(e, 'Check the campaign details'));
    }
  }

  function readyToLaunch(c: Campaign) {
    const missing = c.channel === 'pinterest'
      ? [!c.page_id && 'the board for the Pin', !c.link_url && 'a website link', !c.image_url && 'an image', !c.headline && 'a Pin title'].filter(Boolean)
      : c.channel === 'linkedin'
      ? [!c.page_id && 'the company page', !c.link_url && 'a website link', !c.primary_text && 'the intro text', !c.headline && 'a headline'].filter(Boolean)
      : c.channel === 'tiktok'
      ? [!c.video_url && 'a video', !c.link_url && 'a website link', !c.primary_text && 'the ad text', !c.display_name && 'the name shown on the ad'].filter(Boolean)
      : c.channel !== 'meta'
      ? [!c.link_url && 'a website link', !c.keywords.length && 'keywords', c.headlines.length < 3 && 'at least 3 headlines', c.descriptions.length < 2 && 'at least 2 descriptions'].filter(Boolean)
      : [!c.page_id && 'a Facebook Page', !c.link_url && 'a website link', !c.primary_text && 'the ad text', !c.headline && 'a headline'].filter(Boolean);
    if (missing.length) throw new AuthError(400, `Add ${missing.join(', ')} before launching`);
    if (c.channel === 'google' && !o.googleAds) throw new AuthError(409, 'Google Ads isn’t set up on this server');
    if (c.channel === 'linkedin' && !o.linkedInAds) throw new AuthError(409, 'LinkedIn Ads isn’t set up on this server yet (Ordix’s LinkedIn app needs Advertising API access)');
    if (c.channel === 'pinterest' && !o.pinterestAds) throw new AuthError(409, 'Pinterest Ads isn’t set up on this server yet (Ordix’s Pinterest app needs ads access)');
    if (c.channel === 'tiktok' && !o.tiktokAds) throw new AuthError(409, 'TikTok Ads isn’t set up on this server');
    if (c.channel === 'microsoft' && !o.microsoftAds?.configured) throw new AuthError(409, 'Microsoft Advertising isn’t set up on this server yet (it needs a developer token)');
  }
  /** The client's selected ad account for the campaign's channel, checked against where the campaign already runs. */
  function account(c: Campaign, launched: boolean) {
    const acct = o.connections.selected(c.client_id, [ACCOUNT[c.channel]])[0];
    const where = c.channel === 'meta' ? 'Meta Ads Manager' : PLATFORM[c.channel];
    if (!acct) throw new AuthError(409, launched ? `The ad account this campaign runs in is no longer connected; change it in ${where}`
      : `Choose this client’s ${c.channel === 'meta' ? 'Meta ad account' : PLATFORM[c.channel] + ' account'} in Connected accounts first`);
    if (launched && acct.ext !== c.ad_account) throw new AuthError(409, `The ad account this campaign runs in is no longer connected; change it in ${where}`);
    return acct;
  }

  /** Creates the Google Search campaign piece by piece (resuming where an earlier attempt stopped), then enables it. */
  async function runLaunchGoogle(actor: string, c: Campaign): Promise<Campaign> {
    const acct = account(c, false), g = o.googleAds!;
    if (c.ad_account && c.ad_account !== acct.ext && c.ext_campaign) throw new AuthError(409, 'This campaign was started in another ad account; copy it into a new draft');
    sys(actor, c.id, `status = 'launching', pending = NULL, error = NULL`);
    try {
      const token = await o.connections.accessToken(acct.conn), ext = acct.ext;
      let cur = c;
      const step = (name: string) => cur.google_steps.includes(name);
      const done = (name: string, set = '', vars: Record<string, string> = {}) =>
        (cur = sys(actor, c.id, `google_steps = array_append(google_steps, :'step')${set ? ', ' + set : ''}`, { ...vars, step: name }));
      if (!cur.ext_budget) cur = sys(actor, c.id, `ext_budget = :'x', ad_account = :'a'`, { x: await g.createBudget(token, ext, `${c.name} · budget · ${c.id.slice(0, 8)}`, Number(c.daily_budget)), a: ext });
      if (!cur.ext_campaign) cur = sys(actor, c.id, `ext_campaign = :'x'`, { x: await g.createCampaign(token, ext, { name: c.name, budget: cur.ext_budget!, maxCpc: c.max_cpc == null ? null : Number(c.max_cpc) }) });
      if (!step('targeting')) { await g.targetCampaign(token, ext, cur.ext_campaign!, c.countries, c.negatives); done('targeting'); }
      if (!cur.ext_adset) cur = sys(actor, c.id, `ext_adset = :'x'`, { x: await g.createAdGroup(token, ext, cur.ext_campaign!, `${c.name} · ad group`) });
      if (!step('keywords')) { await g.addKeywords(token, ext, cur.ext_adset!, c.keywords, c.match_type); done('keywords'); }
      if (!cur.ext_ad) cur = sys(actor, c.id, `ext_ad = :'x'`, { x: await g.createAd(token, ext, cur.ext_adset!, { finalUrl: c.link_url, headlines: c.headlines, descriptions: c.descriptions }) });
      await g.setStatus(token, ext, cur.ext_campaign!, true);
      return sys(actor, c.id, `status = 'active', launched_at = coalesce(launched_at, now())`);
    } catch (e) {
      const msg = e instanceof GoogleAdsError || e instanceof AuthError ? e.message : 'Launch failed. Try again.';
      sys(actor, c.id, `status = 'failed', error = :'e'`, { e: msg });
      throw new AuthError(e instanceof GoogleAdsError && e.status === 429 ? 429 : e instanceof GoogleAdsError && e.status === 409 ? 409 : 502, msg);
    }
  }

  /** Creates the Microsoft Search campaign piece by piece (resuming where an earlier attempt stopped), then switches it on. */
  async function runLaunchMicrosoft(actor: string, c: Campaign): Promise<Campaign> {
    const acct = account(c, false), ms = o.microsoftAds!;
    if (c.ad_account && c.ad_account !== acct.ext && c.ext_campaign) throw new AuthError(409, 'This campaign was started in another ad account; copy it into a new draft');
    sys(actor, c.id, `status = 'launching', pending = NULL, error = NULL`);
    try {
      const token = await o.connections.accessToken(acct.conn), ext = acct.ext;
      let cur = c;
      const step = (name: string) => cur.google_steps.includes(name);
      const done = (name: string) => (cur = sys(actor, c.id, `google_steps = array_append(google_steps, :'step')`, { step: name }));
      if (!cur.ext_campaign) cur = sys(actor, c.id, `ext_campaign = :'x', ad_account = :'a'`, { x: await ms.createCampaign(token, ext, { name: c.name, budget: Number(c.daily_budget), maxCpc: c.max_cpc == null ? null : Number(c.max_cpc) }), a: ext });
      if (!step('targeting')) { await ms.targetCampaign(token, ext, cur.ext_campaign!, c.countries); done('targeting'); }
      if (!step('negatives')) { await ms.addNegatives(token, ext, cur.ext_campaign!, c.negatives); done('negatives'); }
      if (!cur.ext_adset) cur = sys(actor, c.id, `ext_adset = :'x'`, { x: await ms.createAdGroup(token, ext, cur.ext_campaign!, `${c.name} · ad group`) });
      if (!step('keywords')) { await ms.addKeywords(token, ext, cur.ext_adset!, c.keywords, c.match_type); done('keywords'); }
      if (!cur.ext_ad) cur = sys(actor, c.id, `ext_ad = :'x'`, { x: await ms.createAd(token, ext, cur.ext_adset!, { finalUrl: c.link_url, headlines: c.headlines, descriptions: c.descriptions }) });
      await ms.setStatus(token, ext, cur.ext_campaign!, true);
      return sys(actor, c.id, `status = 'active', launched_at = coalesce(launched_at, now())`);
    } catch (e) {
      const msg = e instanceof MicrosoftAdsError || e instanceof AuthError ? e.message : 'Launch failed. Try again.';
      sys(actor, c.id, `status = 'failed', error = :'e'`, { e: msg });
      throw new AuthError(e instanceof MicrosoftAdsError && (e.status === 429 || e.status === 409) ? e.status : 502, msg);
    }
  }

  /** Creates the Pinterest campaign (paused), ad group, the ad's Pin and the ad, resuming where an earlier attempt stopped, then switches it on. */
  async function runLaunchPinterest(actor: string, c: Campaign): Promise<Campaign> {
    const acct = account(c, false), pa = o.pinterestAds!;
    if (c.ad_account && c.ad_account !== acct.ext && c.ext_campaign) throw new AuthError(409, 'This campaign was started in another ad account; copy it into a new draft');
    sys(actor, c.id, `status = 'launching', pending = NULL, error = NULL`);
    try {
      const token = await o.connections.accessToken(acct.conn), ad = acct.ext;
      let cur = c;
      if (!cur.ext_campaign) cur = sys(actor, c.id, `ext_campaign = :'x', ad_account = :'a'`, { x: await pa.createCampaign(token, ad, c.name), a: ad });
      if (!cur.ext_adset) cur = sys(actor, c.id, `ext_adset = :'x'`, { x: await pa.createAdGroup(token, ad, cur.ext_campaign!, { name: `${c.name} · ad group`, countries: c.countries, budget: Number(c.daily_budget) }) });
      if (!cur.ext_creative) cur = sys(actor, c.id, `ext_creative = :'x'`, { x: await pa.createPin(token, { board: c.page_id, title: c.headline, description: c.primary_text, link: c.link_url, image: c.image_url }) });
      if (!cur.ext_ad) cur = sys(actor, c.id, `ext_ad = :'x'`, { x: await pa.createAd(token, ad, cur.ext_adset!, cur.ext_creative!, `${c.name} · ad`) });
      await pa.setStatus(token, ad, cur.ext_campaign!, true);
      return sys(actor, c.id, `status = 'active', launched_at = coalesce(launched_at, now())`);
    } catch (e) {
      const msg = e instanceof PinterestAdsError || e instanceof AuthError ? e.message : 'Launch failed. Try again.';
      sys(actor, c.id, `status = 'failed', error = :'e'`, { e: msg });
      throw new AuthError(e instanceof PinterestAdsError && (e.status === 429 || e.status === 409) ? e.status : 502, msg);
    }
  }

  /** Creates the LinkedIn campaign group, campaign (draft), sponsored post and creative, resuming where an earlier attempt stopped, then switches it on. */
  async function runLaunchLinkedIn(actor: string, c: Campaign): Promise<Campaign> {
    const acct = account(c, false), li = o.linkedInAds!;
    if (c.ad_account && c.ad_account !== acct.ext && c.ext_campaign) throw new AuthError(409, 'This campaign was started in another ad account; copy it into a new draft');
    sys(actor, c.id, `status = 'launching', pending = NULL, error = NULL`);
    try {
      const token = await o.connections.accessToken(acct.conn), ad = acct.ext;
      let cur = c;
      if (!cur.ext_budget) cur = sys(actor, c.id, `ext_budget = :'x', ad_account = :'a'`, { x: await li.createCampaignGroup(token, ad, c.name), a: ad });
      if (!cur.ext_campaign) cur = sys(actor, c.id, `ext_campaign = :'x'`, { x: await li.createCampaign(token, ad, cur.ext_budget!, { name: c.name, countries: c.countries, budget: Number(c.daily_budget), org: c.page_id }) });
      if (!cur.ext_creative) cur = sys(actor, c.id, `ext_creative = :'x'`, { x: await li.createPost(token, ad, c.page_id, { text: c.primary_text, url: c.link_url, title: c.headline, imageUrl: c.image_url || null }) });
      if (!cur.ext_ad) cur = sys(actor, c.id, `ext_ad = :'x'`, { x: await li.createCreative(token, ad, cur.ext_campaign!, cur.ext_creative!) });
      await li.setStatus(token, ad, cur.ext_campaign!, true);
      return sys(actor, c.id, `status = 'active', launched_at = coalesce(launched_at, now())`);
    } catch (e) {
      const msg = e instanceof LinkedInAdsError || e instanceof AuthError ? e.message : 'Launch failed. Try again.';
      sys(actor, c.id, `status = 'failed', error = :'e'`, { e: msg });
      throw new AuthError(e instanceof LinkedInAdsError && (e.status === 429 || e.status === 409) ? e.status : 502, msg);
    }
  }

  /** Creates the TikTok campaign, ad group (switched off) and video ad, resuming where an earlier attempt stopped, then switches them on. */
  async function runLaunchTikTok(actor: string, c: Campaign): Promise<Campaign> {
    const acct = account(c, false), tt = o.tiktokAds!;
    if (c.ad_account && c.ad_account !== acct.ext && c.ext_campaign) throw new AuthError(409, 'This campaign was started in another ad account; copy it into a new draft');
    sys(actor, c.id, `status = 'launching', pending = NULL, error = NULL`);
    try {
      const token = await o.connections.accessToken(acct.conn), adv = acct.ext;
      let cur = c;
      // Uploaded pieces are kept in google_steps as "name:id" so a retry reuses them.
      const got = (name: string) => cur.google_steps.find(x => x.startsWith(name + ':'))?.slice(name.length + 1) ?? null;
      const keep = (name: string, id: string) => { cur = sys(actor, c.id, `google_steps = array_append(google_steps, :'step')`, { step: `${name}:${id}` }); return id; };
      if (!cur.ext_campaign) cur = sys(actor, c.id, `ext_campaign = :'x', ad_account = :'a'`, { x: await tt.createCampaign(token, adv, c.name), a: adv });
      if (!cur.ext_adset) cur = sys(actor, c.id, `ext_adset = :'x'`, { x: await tt.createAdGroup(token, adv, cur.ext_campaign!, {
        name: `${c.name} · ad group`, countries: c.countries, ageMin: c.age_min, ageMax: c.age_max, budget: Number(c.daily_budget) }) });
      let video = got('video'), cover = got('cover');
      if (!video) { const v = await tt.uploadVideo(token, adv, c.video_url, `${c.id.slice(0, 8)}-${Date.now()}`); video = keep('video', v.videoId); if (v.coverUrl && !cover) cover = keep('cover', await tt.uploadImage(token, adv, v.coverUrl, `${c.id.slice(0, 8)}-cover-${Date.now()}`)); }
      if (!cover) cover = keep('cover', await tt.uploadImage(token, adv, (await tt.videoCover(token, adv, video)), `${c.id.slice(0, 8)}-cover-${Date.now()}`));
      const identity = got('identity') ?? keep('identity', await tt.createIdentity(token, adv, c.display_name));
      if (!cur.ext_ad) cur = sys(actor, c.id, `ext_ad = :'x'`, { x: await tt.createAd(token, adv, cur.ext_adset!, { name: c.name, videoId: video, imageId: cover, identityId: identity,
        text: c.primary_text, displayName: c.display_name, url: c.link_url, cta: c.call_to_action }) });
      await tt.setStatus(token, adv, cur.ext_campaign!, cur.ext_adset!, true);
      return sys(actor, c.id, `status = 'active', launched_at = coalesce(launched_at, now())`);
    } catch (e) {
      const msg = e instanceof TikTokAdsError || e instanceof AuthError ? e.message : 'Launch failed. Try again.';
      sys(actor, c.id, `status = 'failed', error = :'e'`, { e: msg });
      throw new AuthError(e instanceof TikTokAdsError && (e.status === 429 || e.status === 409) ? e.status : 502, msg);
    }
  }

  /** Creates everything on Meta (resuming where an earlier attempt stopped), then switches it on. */
  async function runLaunch(actor: string, c: Campaign): Promise<Campaign> {
    readyToLaunch(c);
    if (c.channel === 'google') return runLaunchGoogle(actor, c);
    if (c.channel === 'microsoft') return runLaunchMicrosoft(actor, c);
    if (c.channel === 'tiktok') return runLaunchTikTok(actor, c);
    if (c.channel === 'linkedin') return runLaunchLinkedIn(actor, c);
    if (c.channel === 'pinterest') return runLaunchPinterest(actor, c);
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
    const acct = account(c, true);
    const token = await o.connections.accessToken(acct.conn);
    if (c.channel === 'pinterest') {
      try {
        if (action === 'resume') { await o.pinterestAds!.setStatus(token, acct.ext, c.ext_campaign!, true); return sys(actor, c.id, `status = 'active', pending = NULL`); }
        await o.pinterestAds!.setBudget(token, acct.ext, c.ext_adset!, budget!);
      } catch (e) { throw platformError(e); }
      return sys(actor, c.id, `daily_budget = :'b'::numeric, status = :'s', pending = NULL`, { b: String(budget), s: c.pending?.prev ?? c.status });
    }
    if (c.channel === 'linkedin') {
      try {
        if (action === 'resume') { await o.linkedInAds!.setStatus(token, acct.ext, c.ext_campaign!, true); return sys(actor, c.id, `status = 'active', pending = NULL`); }
        await o.linkedInAds!.setBudget(token, acct.ext, c.ext_campaign!, budget!);
      } catch (e) { throw platformError(e); }
      return sys(actor, c.id, `daily_budget = :'b'::numeric, status = :'s', pending = NULL`, { b: String(budget), s: c.pending?.prev ?? c.status });
    }
    if (c.channel === 'tiktok') {
      try {
        if (action === 'resume') { await o.tiktokAds!.setStatus(token, acct.ext, c.ext_campaign!, c.ext_adset!, true); return sys(actor, c.id, `status = 'active', pending = NULL`); }
        await o.tiktokAds!.setBudget(token, acct.ext, c.ext_adset!, budget!);
      } catch (e) { throw platformError(e); }
      return sys(actor, c.id, `daily_budget = :'b'::numeric, status = :'s', pending = NULL`, { b: String(budget), s: c.pending?.prev ?? c.status });
    }
    if (c.channel === 'microsoft') {
      try {
        if (action === 'resume') { await o.microsoftAds!.setStatus(token, acct.ext, c.ext_campaign!, true); return sys(actor, c.id, `status = 'active', pending = NULL`); }
        await o.microsoftAds!.setBudget(token, acct.ext, c.ext_campaign!, budget!);
      } catch (e) { throw platformError(e); }
      return sys(actor, c.id, `daily_budget = :'b'::numeric, status = :'s', pending = NULL`, { b: String(budget), s: c.pending?.prev ?? c.status });
    }
    if (c.channel === 'google') {
      try {
        if (action === 'resume') { await o.googleAds!.setStatus(token, acct.ext, c.ext_campaign!, true); return sys(actor, c.id, `status = 'active', pending = NULL`); }
        await o.googleAds!.setBudget(token, acct.ext, c.ext_budget!, budget!);
      } catch (e) { if (e instanceof GoogleAdsError) throw new AuthError(e.status === 429 ? 429 : 502, e.message); throw e; }
      return sys(actor, c.id, `daily_budget = :'b'::numeric, status = :'s', pending = NULL`, { b: String(budget), s: c.pending?.prev ?? c.status });
    }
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
    return pauseAs(m.email, camp);
  }
  async function pauseAs(actor: string, camp: Campaign): Promise<Campaign> {
    if (camp.status !== 'active') throw new AuthError(409, 'Only a running campaign can be paused');
    const acct = account(camp, true), token = await o.connections.accessToken(acct.conn);
    if (camp.channel === 'google') {
      try { await o.googleAds!.setStatus(token, acct.ext, camp.ext_campaign!, false); }
      catch (e) { if (e instanceof GoogleAdsError) throw new AuthError(502, e.message); throw e; }
    } else if (camp.channel === 'pinterest') {
      try { await o.pinterestAds!.setStatus(token, acct.ext, camp.ext_campaign!, false); } catch (e) { throw platformError(e); }
    } else if (camp.channel === 'linkedin') {
      try { await o.linkedInAds!.setStatus(token, acct.ext, camp.ext_campaign!, false); } catch (e) { throw platformError(e); }
    } else if (camp.channel === 'tiktok') {
      try { await o.tiktokAds!.setStatus(token, acct.ext, camp.ext_campaign!, camp.ext_adset!, false); } catch (e) { throw platformError(e); }
    } else if (camp.channel === 'microsoft') {
      try { await o.microsoftAds!.setStatus(token, acct.ext, camp.ext_campaign!, false); } catch (e) { throw platformError(e); }
    } else await o.meta.setStatus(token, camp.ext_campaign!, false);
    return sys(actor, camp.id, `status = 'paused'`);
  }

  /** Google: adds negative keywords to a launched campaign (a cost-saving action, so it runs at once for ads edit). */
  async function addNegatives(m: Member, id: string, input: unknown): Promise<Campaign> {
    const { edit, camp } = context(m, id);
    if (!edit) throw new AuthError(403, 'Your role doesn’t allow changing paid media');
    return negativesAs(m.email, camp, input);
  }
  async function negativesAs(actor: string, camp: Campaign, input: unknown): Promise<Campaign> {
    const id = camp.id;
    if (camp.channel !== 'google' && camp.channel !== 'microsoft') throw new AuthError(409, 'Negative keywords are for Google and Microsoft campaigns');
    const list = listOf(input, true).map(k => k.toLowerCase()).filter(k => !camp.negatives.includes(k));
    if (!list.length) throw new AuthError(400, 'Enter negative keywords that aren’t on this campaign yet');
    if (list.length > 50 || list.some(k => k.length > 80)) throw new AuthError(400, 'Add up to 50 negative keywords at a time, each up to 80 characters');
    if (camp.negatives.length + list.length > 500) throw new AuthError(400, 'A campaign can have up to 500 negative keywords here');
    if (!camp.ext_campaign) {   // not launched yet: they go in with the launch
      return sys(actor, id, `negatives = negatives || :'n'::text[]`, { n: pgArray(list) });
    }
    if (!['active', 'paused'].includes(camp.status)) throw new AuthError(409, `This campaign is ${camp.status.replace('_', ' ')}`);
    const acct = account(camp, true);
    try {
      const tok = await o.connections.accessToken(acct.conn);
      if (camp.channel === 'microsoft') await o.microsoftAds!.addNegatives(tok, acct.ext, camp.ext_campaign, list);
      else await o.googleAds!.addNegatives(tok, acct.ext, camp.ext_campaign, list);
    } catch (e) { throw e instanceof GoogleAdsError ? new AuthError(e.status === 429 ? 429 : 502, e.message) : platformError(e); }
    return sys(actor, id, `negatives = negatives || :'n'::text[]`, { n: pgArray(list) });
  }

  /** Rules (061) acting unattended: a rule that acts was set by an approver, so its changes run as approved; the
   *  guardrails still apply (run() checks them). The actor names the rule in the audit log. */
  const unattended = {
    campaign: (id: string) => q<Campaign | null>(`SELECT to_json(p) FROM paid_campaigns p WHERE id = :'id'::uuid;`, { id }),
    pause: (actor: string, c: Campaign) => pauseAs(actor, c),
    budget: (actor: string, c: Campaign, budget: number) => {
      if (!['active', 'paused'].includes(c.status)) throw new AuthError(409, `This campaign is ${c.status.replace('_', ' ')}`);
      return run(actor, c, 'budget', budget);
    },
    negatives: (actor: string, c: Campaign, terms: string[]) => negativesAs(actor, c, terms),
  };

  function setMode(m: Member, mode: string): void {
    if (mode !== 'immediate' && mode !== 'approve_first') throw new AuthError(400, 'Choose immediate or approve_first');
    try { as(m, `SELECT set_live_actions(:'mode'); SELECT 'null'::json;`, { mode }); }
    catch (e) { throw new AuthError(403, dbMessage(e, 'Only the agency owner can change this')); }
  }

  return { overview, saveDraft, live, decide, pause, addNegatives, setMode, guardrails, committed, blocked, context, unattended };
}
export type PaidMedia = ReturnType<typeof createPaidMedia>;
