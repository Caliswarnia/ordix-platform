// TikTok API for Business v1.3: the client's own TikTok ads account (advertiser) through an advertiser
// authorization of Ordix's TikTok developer app (TIKTOK_APP_ID / TIKTOK_APP_SECRET). Tokens don't expire; they stop
// working when the advertiser removes the app. Every call sends the token as Access-Token; answers come as
// {code, message, data} with code 0 for success.
//
// A campaign is Traffic: campaign and ad group created switched off (TikTok placement, countries looked up with
// /tool/region/, ages, daily budget, lowest cost per click), the video uploaded by URL with a cover image, a custom
// identity (the name shown on the ad), one video ad, then campaign and ad group switched on.
const API = 'https://business-api.tiktok.com/open_api/v1.3';
const AGES: [string, number, number][] = [['AGE_18_24', 18, 24], ['AGE_25_34', 25, 34], ['AGE_35_44', 35, 44], ['AGE_45_54', 45, 54], ['AGE_55_100', 55, 100]];

export class TikTokAdsError extends Error {
  status: number; reconnect: boolean;
  constructor(status: number, msg: string, reconnect = false) { super(msg); this.status = status; this.reconnect = reconnect; }
}
export interface TikTokApp { clientId: string; clientSecret: string; redirectUri: string }

export function tiktokAuthUrl(app: TikTokApp, state: string): string {
  return `https://business-api.tiktok.com/portal/auth?${new URLSearchParams({ app_id: app.clientId, state, redirect_uri: app.redirectUri })}`;
}
/** TikTok's age groups covering ages min to max (18 to 65 means everyone 18 and over). */
export function ageGroups(min: number, max: number): string[] {
  if (min <= 18 && max >= 65) return [];
  return AGES.filter(([, lo, hi]) => hi >= min && lo <= max).map(([g]) => g);
}
const day = (d: Date) => d.toISOString().slice(0, 10);

export function createTikTokAds(o: { fetchFn?: typeof fetch } = {}) {
  const f = o.fetchFn ?? fetch;
  const regions = new Map<string, { at: number; ids: Record<string, string> }>();   // advertiser -> country code -> location id

  async function call(token: string | null, method: 'GET' | 'POST', path: string, body: Record<string, unknown>) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token) headers['access-token'] = token;
    let url = `${API}${path}`;
    if (method === 'GET') url += '?' + new URLSearchParams(Object.entries(body).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
    const r = await f(url, { method, headers, body: method === 'POST' ? JSON.stringify(body) : undefined });
    const d: any = await r.json().catch(() => ({}));
    const code = Number(d.code ?? (r.ok ? 0 : -1));
    if (r.ok && code === 0) return d.data ?? {};
    if ([40102, 40104, 40105].includes(code) || r.status === 401) throw new TikTokAdsError(401, 'TikTok sign-in is no longer valid. Reconnect TikTok.', true);
    if ([40100, 40016, 40133].includes(code) || r.status === 429) throw new TikTokAdsError(429, 'TikTok’s call limit was reached. Try again in a minute.');
    if (code === 40001) throw new TikTokAdsError(403, `TikTok refused: ${d.message ?? 'no permission for this ad account'}`);
    throw new TikTokAdsError(code >= 50000 || !r.ok ? 502 : 400, d.message ? `TikTok: ${d.message}` : `TikTok returned an error (${r.status})`);
  }
  async function countryIds(tok: string, adv: string, codes: string[]) {
    let hit = regions.get(adv);
    if (!hit || Date.now() - hit.at > 86400_000) {
      const d = await call(tok, 'GET', '/tool/region/', { advertiser_id: adv, placements: ['PLACEMENT_TIKTOK'], objective_type: 'TRAFFIC', level_range: 'TO_COUNTRY' });
      const ids: Record<string, string> = {};
      for (const r of (d.region_info ?? []) as any[]) if (r.level === 'COUNTRY' && r.region_code) ids[String(r.region_code).toUpperCase()] = String(r.location_id);
      hit = { at: Date.now(), ids }; regions.set(adv, hit);
    }
    return codes.map(c => {
      if (!hit!.ids[c]) throw new TikTokAdsError(400, `TikTok doesn’t offer ads in ${c} for this account`);
      return hit!.ids[c];
    });
  }

  return {
    async exchangeCode(app: TikTokApp, code: string) {
      const d = await call(null, 'POST', '/oauth2/access_token/', { app_id: app.clientId, secret: app.clientSecret, auth_code: code }).catch(e => {
        throw new TikTokAdsError(400, `TikTok sign-in failed: ${(e as Error).message.replace(/^TikTok: /, '')}`);
      });
      if (!d.access_token) throw new TikTokAdsError(400, 'TikTok sign-in failed');
      return { accessToken: String(d.access_token), advertiserIds: (d.advertiser_ids ?? []).map(String) as string[], scopes: (d.scope ?? []).map(String) as string[] };
    },
    /** The ad accounts this authorization covers: "Name (id, currency)". */
    async accounts(app: TikTokApp, tok: string) {
      const d = await call(tok, 'GET', '/oauth2/advertiser/get/', { app_id: app.clientId, secret: app.clientSecret });
      const list = (d.list ?? []) as { advertiser_id: string; advertiser_name: string }[];
      if (!list.length) return [];
      const info = await call(tok, 'GET', '/advertiser/info/', { advertiser_ids: list.map(a => String(a.advertiser_id)), fields: ['advertiser_id', 'name', 'currency'] }).catch(() => ({ list: [] }));
      const cur = Object.fromEntries(((info.list ?? []) as any[]).map(a => [String(a.advertiser_id), a.currency]));
      return list.map(a => ({ id: String(a.advertiser_id), label: `${a.advertiser_name} (${a.advertiser_id}${cur[String(a.advertiser_id)] ? ', ' + cur[String(a.advertiser_id)] : ''})` }));
    },
    async createCampaign(tok: string, adv: string, name: string): Promise<string> {
      const d = await call(tok, 'POST', '/campaign/create/', { advertiser_id: adv, campaign_name: name, objective_type: 'TRAFFIC', budget_mode: 'BUDGET_MODE_INFINITE', operation_status: 'DISABLE' });
      if (!d.campaign_id) throw new TikTokAdsError(502, 'TikTok didn’t create the campaign');
      return String(d.campaign_id);
    },
    async createAdGroup(tok: string, adv: string, campaignId: string, g: { name: string; countries: string[]; ageMin: number; ageMax: number; budget: number }): Promise<string> {
      const ages = ageGroups(g.ageMin, g.ageMax);
      const d = await call(tok, 'POST', '/adgroup/create/', { advertiser_id: adv, campaign_id: campaignId, adgroup_name: g.name, promotion_type: 'WEBSITE',
        placement_type: 'PLACEMENT_TYPE_NORMAL', placements: ['PLACEMENT_TIKTOK'], location_ids: await countryIds(tok, adv, g.countries), ...(ages.length ? { age_groups: ages } : {}),
        gender: 'GENDER_UNLIMITED', budget_mode: 'BUDGET_MODE_DAY', budget: g.budget, schedule_type: 'SCHEDULE_FROM_NOW',
        schedule_start_time: new Date().toISOString().slice(0, 19).replace('T', ' '), optimization_goal: 'CLICK', billing_event: 'CPC', bid_type: 'BID_TYPE_NO_BID',
        pacing: 'PACING_MODE_SMOOTH', operation_status: 'DISABLE' });
      if (!d.adgroup_id) throw new TikTokAdsError(502, 'TikTok didn’t create the ad group');
      return String(d.adgroup_id);
    },
    /** Uploads the video from its URL; the cover URL comes back when TikTok has it ready. */
    async uploadVideo(tok: string, adv: string, url: string, fileName: string) {
      const d = await call(tok, 'POST', '/file/video/ad/upload/', { advertiser_id: adv, upload_type: 'UPLOAD_BY_URL', video_url: url, file_name: fileName });
      const v = Array.isArray(d) ? d[0] : d;
      if (!v?.video_id) throw new TikTokAdsError(502, 'TikTok didn’t accept the video. Check the link opens the video file itself (MP4 or MOV).');
      return { videoId: String(v.video_id), coverUrl: v.video_cover_url ? String(v.video_cover_url) : null };
    },
    async videoCover(tok: string, adv: string, videoId: string): Promise<string> {
      const d = await call(tok, 'GET', '/file/video/ad/info/', { advertiser_id: adv, video_ids: [videoId] });
      const url = d.list?.[0]?.video_cover_url;
      if (!url) throw new TikTokAdsError(503, 'TikTok is still processing the video. Try launching again in a few minutes.');
      return String(url);
    },
    async uploadImage(tok: string, adv: string, url: string, fileName: string): Promise<string> {
      const d = await call(tok, 'POST', '/file/image/ad/upload/', { advertiser_id: adv, upload_type: 'UPLOAD_BY_URL', image_url: url, file_name: fileName });
      if (!d.image_id) throw new TikTokAdsError(502, 'TikTok didn’t accept the cover image');
      return String(d.image_id);
    },
    async createIdentity(tok: string, adv: string, displayName: string): Promise<string> {
      const d = await call(tok, 'POST', '/identity/create/', { advertiser_id: adv, display_name: displayName });
      if (!d.identity_id) throw new TikTokAdsError(502, 'TikTok didn’t create the ad identity');
      return String(d.identity_id);
    },
    async createAd(tok: string, adv: string, adgroupId: string, a: { name: string; videoId: string; imageId: string; identityId: string; text: string; displayName: string; url: string; cta: string }): Promise<string> {
      const d = await call(tok, 'POST', '/ad/create/', { advertiser_id: adv, adgroup_id: adgroupId, creatives: [{ ad_name: a.name, identity_type: 'CUSTOMIZED_USER', identity_id: a.identityId,
        ad_format: 'SINGLE_VIDEO', video_id: a.videoId, image_ids: [a.imageId], ad_text: a.text, display_name: a.displayName, call_to_action: a.cta, landing_page_url: a.url }] });
      const id = d.ad_ids?.[0];
      if (!id) throw new TikTokAdsError(502, 'TikTok didn’t create the ad');
      return String(id);
    },
    async setStatus(tok: string, adv: string, campaignId: string, adgroupId: string | null, on: boolean) {
      const operation_status = on ? 'ENABLE' : 'DISABLE';
      if (on && adgroupId) await call(tok, 'POST', '/adgroup/status/update/', { advertiser_id: adv, adgroup_ids: [adgroupId], operation_status });
      await call(tok, 'POST', '/campaign/status/update/', { advertiser_id: adv, campaign_ids: [campaignId], operation_status });
    },
    /** A new daily budget; TikTok applies daily budget changes from the next day in the account's time zone. */
    async setBudget(tok: string, adv: string, adgroupId: string, daily: number) {
      await call(tok, 'POST', '/adgroup/budget/update/', { advertiser_id: adv, scheduled_budget: [{ adgroup_id: adgroupId, scheduled_budget: daily }] });
    },
    /** Last 30 days by campaign. */
    async report(tok: string, adv: string) {
      const end = new Date(), start = new Date(end.getTime() - 29 * 86400_000);
      const [d, info] = await Promise.all([
        call(tok, 'GET', '/report/integrated/get/', { advertiser_id: adv, report_type: 'BASIC', data_level: 'AUCTION_CAMPAIGN', dimensions: ['campaign_id'],
          metrics: ['campaign_name', 'spend', 'clicks', 'impressions', 'conversion'], start_date: day(start), end_date: day(end), page_size: 1000 }),
        call(tok, 'GET', '/advertiser/info/', { advertiser_ids: [adv], fields: ['advertiser_id', 'currency'] }).catch(() => ({ list: [] })),
      ]);
      const n = (x: unknown) => { const v = Number(x); return Number.isFinite(v) ? v : 0; };
      const campaigns = ((d.list ?? []) as any[]).map(r => ({ id: String(r.dimensions?.campaign_id ?? ''), name: String(r.metrics?.campaign_name ?? ''),
        cost: n(r.metrics?.spend), clicks: n(r.metrics?.clicks), impressions: n(r.metrics?.impressions), conversions: n(r.metrics?.conversion) }))
        .filter(c => c.cost || c.clicks || c.impressions).sort((a, b) => b.cost - a.cost);
      const totals = campaigns.reduce((t, c) => ({ cost: t.cost + c.cost, clicks: t.clicks + c.clicks, impressions: t.impressions + c.impressions, conversions: t.conversions + c.conversions }),
        { cost: 0, clicks: 0, impressions: 0, conversions: 0 });
      totals.cost = Math.round(totals.cost * 100) / 100;
      return { currency: info.list?.[0]?.currency ?? null, totals, campaigns: campaigns.slice(0, 25) };
    },
  };
}
export type TikTokAds = ReturnType<typeof createTikTokAds>;
