// Pinterest Ads (075): the client's Pinterest ad accounts through the same Pinterest connection as posting (073), with
// the ads:read and ads:write scopes (Ordix's Pinterest app needs ads access; PINTEREST_ADS=1 turns it on). API v5.
//   accounts: GET /v5/ad_accounts (paged by bookmark), currency from the account
//   campaign / ad group / ad: POST /v5/ad_accounts/{id}/campaigns | ad_groups | ads (lists in, {items: [{data, exceptions}]} out)
//   changes:  PATCH the same paths with [{id, ...}] (campaign status; ad group budget_in_micro_currency)
//   the ad's Pin: POST /v5/pins on the client's chosen board (title, description, link, image fetched by Pinterest)
//   results:  GET /v5/ad_accounts/{id}/campaigns, then .../campaigns/analytics?campaign_ids=…&columns=…&granularity=TOTAL
// A campaign here is Consideration (traffic: billed per click, automatic bids), with the daily budget on its one ad
// group, targeting countries; it's built paused and switched on last. Money is in micro-units (× 1,000,000).
import { BRAND } from './brand.ts';

const API = 'https://api.pinterest.com/v5';
export const PINTEREST_AD_SCOPES = ['ads:read', 'ads:write'];

export class PinterestAdsError extends Error {
  status: number; reconnect: boolean;
  constructor(status: number, msg: string, reconnect = false) { super(msg); this.status = status; this.reconnect = reconnect; }
}
const micro = (x: number) => Math.round(x * 1_000_000);
const enc = encodeURIComponent;

export function createPinterestAds(fetchFn: typeof fetch = fetch) {
  const currency = new Map<string, string>();          // ad account -> currency

  async function call(method: string, path: string, token: string, json?: unknown): Promise<any> {
    let r: Response;
    try {
      r = await fetchFn(`${API}${path}`, { method, redirect: 'error', headers: { authorization: `Bearer ${token}`, accept: 'application/json',
        ...(json !== undefined ? { 'content-type': 'application/json' } : {}) }, body: json === undefined ? undefined : JSON.stringify(json) });
    } catch { throw new PinterestAdsError(502, BRAND + ' couldn’t reach Pinterest. Try again.'); }
    const d: any = await r.json().catch(() => ({}));
    const msg = String(d?.message ?? '').slice(0, 250);
    if (r.status === 401) throw new PinterestAdsError(401, 'Pinterest sign-in expired or was revoked. Reconnect Pinterest.', true);
    if (r.status === 403) throw new PinterestAdsError(403, `Pinterest refused${msg ? `: ${msg}` : ''}. The person who connected needs Admin or Campaign manager access to the ad account; reconnect Pinterest if ads access wasn’t allowed.`);
    if (r.status === 429) throw new PinterestAdsError(429, 'Pinterest’s limit was reached. Try again in a few minutes.');
    if (!r.ok) throw new PinterestAdsError(r.status >= 500 ? 502 : 400, `Pinterest: ${msg || `couldn’t do that (${r.status})`}`);
    return d;
  }
  /** Bulk create/update answers carry each item's own errors. */
  async function one(method: 'POST' | 'PATCH', path: string, token: string, item: Record<string, unknown>, what: string): Promise<string> {
    const d = await call(method, path, token, [item]);
    const it = d?.items?.[0];
    const ex = it?.exceptions?.[0] ?? (Array.isArray(it?.exceptions) ? null : it?.exceptions);
    if (ex?.message) throw new PinterestAdsError(400, `Pinterest: ${String(ex.message).slice(0, 250)}`);
    const id = it?.data?.id;
    if (!id) throw new PinterestAdsError(502, `Pinterest didn’t ${method === 'POST' ? 'create' : 'change'} the ${what}`);
    return String(id);
  }
  async function accountCurrency(token: string, account: string) {
    if (!currency.has(account)) currency.set(account, String((await call('GET', `/ad_accounts/${enc(account)}`, token))?.currency ?? 'USD'));
    return currency.get(account)!;
  }

  return {
    /** Ad accounts the person can use: "Name (id, currency)". */
    async accounts(token: string): Promise<{ id: string; label: string }[]> {
      const out: { id: string; label: string }[] = [];
      let bookmark = '';
      for (let i = 0; i < 3; i++) {
        const d = await call('GET', `/ad_accounts?${new URLSearchParams({ page_size: '100', ...(bookmark ? { bookmark } : {}) })}`, token);
        for (const a of d.items ?? []) {
          if (a.currency) currency.set(String(a.id), String(a.currency));
          out.push({ id: String(a.id), label: `${String(a.name ?? 'Pinterest ad account').slice(0, 150)} (${a.id}${a.currency ? ', ' + a.currency : ''})` });
        }
        if (!d.bookmark) break;
        bookmark = String(d.bookmark);
      }
      return out;
    },
    async createCampaign(token: string, account: string, name: string): Promise<string> {
      return one('POST', `/ad_accounts/${enc(account)}/campaigns`, token, { ad_account_id: account, name: name.slice(0, 255), status: 'PAUSED', objective_type: 'CONSIDERATION' }, 'campaign');
    },
    async createAdGroup(token: string, account: string, campaignId: string, g: { name: string; countries: string[]; budget: number }): Promise<string> {
      return one('POST', `/ad_accounts/${enc(account)}/ad_groups`, token, { ad_account_id: account, campaign_id: campaignId, name: g.name.slice(0, 255), status: 'ACTIVE',
        budget_type: 'DAILY', budget_in_micro_currency: micro(g.budget), billable_event: 'CLICKTHROUGH', bid_strategy_type: 'AUTOMATIC_BID',
        auto_targeting_enabled: true, targeting_spec: { GEO: g.countries }, start_time: Math.floor(Date.now() / 1000) }, 'ad group');
    },
    /** The ad's Pin, saved to the client's board. */
    async createPin(token: string, p: { board: string; title: string; description: string; link: string; image: string }): Promise<string> {
      const d = await call('POST', '/pins', token, { board_id: p.board, title: p.title.slice(0, 100), description: p.description.slice(0, 500), link: p.link,
        media_source: { source_type: 'image_url', url: p.image } });
      if (!d?.id) throw new PinterestAdsError(502, 'Pinterest didn’t create the ad’s Pin');
      return String(d.id);
    },
    async createAd(token: string, account: string, adGroupId: string, pinId: string, name: string): Promise<string> {
      return one('POST', `/ad_accounts/${enc(account)}/ads`, token, { ad_group_id: adGroupId, creative_type: 'REGULAR', pin_id: pinId, name: name.slice(0, 255), status: 'ACTIVE' }, 'ad');
    },
    async setStatus(token: string, account: string, campaignId: string, on: boolean) {
      await one('PATCH', `/ad_accounts/${enc(account)}/campaigns`, token, { id: campaignId, ad_account_id: account, status: on ? 'ACTIVE' : 'PAUSED' }, 'campaign');
    },
    async setBudget(token: string, account: string, adGroupId: string, daily: number) {
      await one('PATCH', `/ad_accounts/${enc(account)}/ad_groups`, token, { id: adGroupId, ad_account_id: account, budget_in_micro_currency: micro(daily) }, 'ad group');
    },
    /** Last 30 days by campaign (up to 250 campaigns); conversions are Pinterest's total conversions (Pinterest tag). */
    async report(token: string, account: string) {
      const day = (x: Date) => x.toISOString().slice(0, 10);
      const end = new Date(), start = new Date(end.getTime() - 29 * 86400_000);
      const [list, cur] = await Promise.all([
        call('GET', `/ad_accounts/${enc(account)}/campaigns?page_size=250&entity_statuses=ACTIVE,PAUSED`, token),
        accountCurrency(token, account).catch(() => null),
      ]);
      const name = Object.fromEntries(((list?.items ?? []) as any[]).map(c => [String(c.id), String(c.name ?? '')]));
      const ids = Object.keys(name);
      const rows: any[] = ids.length ? await call('GET', `/ad_accounts/${enc(account)}/campaigns/analytics?${new URLSearchParams({ start_date: day(start), end_date: day(end),
        campaign_ids: ids.join(','), columns: 'SPEND_IN_DOLLAR,TOTAL_IMPRESSION,TOTAL_CLICKTHROUGH,TOTAL_CONVERSIONS', granularity: 'TOTAL' })}`, token) : [];
      const n = (x: unknown) => { const v = Number(x); return Number.isFinite(v) ? v : 0; };
      const campaigns = (Array.isArray(rows) ? rows : []).map(r => {
        const id = String(r.CAMPAIGN_ID ?? '');
        return { id, name: name[id] || `Campaign ${id}`, cost: n(r.SPEND_IN_DOLLAR), clicks: n(r.TOTAL_CLICKTHROUGH), impressions: n(r.TOTAL_IMPRESSION), conversions: n(r.TOTAL_CONVERSIONS) };
      }).sort((x, y) => y.cost - x.cost);
      const totals = campaigns.reduce((t, c) => ({ cost: t.cost + c.cost, clicks: t.clicks + c.clicks, impressions: t.impressions + c.impressions, conversions: t.conversions + c.conversions }),
        { cost: 0, clicks: 0, impressions: 0, conversions: 0 });
      totals.cost = Math.round(totals.cost * 100) / 100;
      return { currency: cur, totals, campaigns: campaigns.slice(0, 25) };
    },
  };
}
export type PinterestAds = ReturnType<typeof createPinterestAds>;
