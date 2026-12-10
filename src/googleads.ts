// Google Ads API (REST): the client's own Google Ads accounts through their Google sign-in (adwords scope).
// Since 2026-09-09 Google needs no developer token: access is the Google Cloud project's Google Ads API access level
// (Explorer, Basic or Standard), so calls carry only the OAuth token, plus login-customer-id when the account is
// reached through a manager account. Account ids are stored as "customer" or "manager>customer".
//
// Search campaigns only: budget, campaign (Maximize clicks, Google Search, created paused), countries + English,
// negatives, one ad group with keywords, one responsive search ad, then enabled. Reports use GAQL.
import type { FetchFn } from './google.ts';

export const GOOGLE_ADS_VERSION = 'v26';
/** Google's geo target ids for the countries the builder offers. */
export const GEO: Record<string, number> = { US: 2840, CA: 2124, GB: 2826, AU: 2036, NZ: 2554, IE: 2372, MX: 2484, DE: 2276, FR: 2250, ES: 2724, IT: 2380,
  NL: 2528, BR: 2076, IN: 2356, JP: 2392, SG: 2702, ZA: 2710, AE: 2784, PH: 2608, PR: 2630 };
const ENGLISH = 'languageConstants/1000';

export class GoogleAdsError extends Error {
  status: number; reconnect: boolean;
  constructor(status: number, msg: string, reconnect = false) { super(msg); this.status = status; this.reconnect = reconnect; }
}
const micros = (n: number) => String(Math.round(n * 1_000_000));
export const splitAccount = (ext: string) => { const [a, b] = ext.split('>'); return b ? { login: a, customer: b } : { login: '', customer: a }; };

export function createGoogleAds(o: { fetchFn?: FetchFn; version?: string } = {}) {
  const f: FetchFn = o.fetchFn ?? ((url, init) => fetch(url, init) as unknown as ReturnType<FetchFn>);
  const base = `https://googleads.googleapis.com/${o.version ?? GOOGLE_ADS_VERSION}`;

  async function call(token: string, path: string, body?: unknown, login = '') {
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    if (login) headers['login-customer-id'] = login;
    const r = await f(`${base}/${path}`, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (r.ok) return d;
    const errs = (d.error?.details ?? []).flatMap((x: any) => x.errors ?? []);
    const first = errs[0]?.message ?? d.error?.message ?? `Google Ads returned an error (${r.status})`;
    const code = JSON.stringify(errs[0]?.errorCode ?? {});
    if (r.status === 401) throw new GoogleAdsError(401, 'Google sign-in expired. Reconnect the Google account.', true);
    if (/CLOUD_PROJECT_NOT_APPROVED|DEVELOPER_TOKEN|NOT_APPROVED/.test(code + first))
      throw new GoogleAdsError(409, 'Google hasn’t given this Google Cloud project Google Ads API access for real accounts yet. Apply on the Google Ads API page in Google Cloud Console.');
    if (r.status === 403) throw new GoogleAdsError(403, `Google Ads refused: ${first}`);
    if (r.status === 429) throw new GoogleAdsError(429, 'Google Ads’ limit was reached. Try again in a minute.');
    throw new GoogleAdsError(r.status >= 500 ? 502 : 400, `Google Ads: ${first}`);
  }
  const search = async (token: string, ext: string, query: string) => {
    const a = splitAccount(ext);
    const d = await call(token, `customers/${a.customer}/googleAds:search`, { query }, a.login);
    return (d.results ?? []) as any[];
  };
  const mutate = async (token: string, ext: string, service: string, operations: unknown[]) => {
    const a = splitAccount(ext);
    const d = await call(token, `customers/${a.customer}/${service}:mutate`, { operations }, a.login);
    return ((d.results ?? []) as { resourceName: string }[]).map(x => x.resourceName);
  };

  return {
    /** Accounts this login can run campaigns in: direct accounts, plus the client accounts under any manager account. */
    async accounts(token: string): Promise<{ id: string; label: string }[]> {
      const names = ((await call(token, 'customers:listAccessibleCustomers')).resourceNames ?? []) as string[];
      const out = new Map<string, string>();
      for (const rn of names.slice(0, 50)) {
        const id = rn.split('/')[1];
        try {
          const c = (await search(token, id, 'SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.manager FROM customer LIMIT 1'))[0]?.customer;
          if (!c) continue;
          if (!c.manager) { out.set(id, `${c.descriptiveName || id} (${id}, ${c.currencyCode ?? ''})`); continue; }
          const kids = await search(token, id, 'SELECT customer_client.id, customer_client.descriptive_name, customer_client.currency_code, customer_client.manager, customer_client.status FROM customer_client WHERE customer_client.level <= 1');
          for (const k of kids) {
            const cc = k.customerClient;
            if (!cc || cc.manager || String(cc.id) === id || (cc.status && cc.status !== 'ENABLED')) continue;
            const key = `${id}>${cc.id}`;
            if (![...out.keys()].some(x => x === String(cc.id) || x.endsWith('>' + cc.id))) out.set(key, `${cc.descriptiveName || cc.id} (${cc.id}, ${cc.currencyCode ?? ''}, via ${c.descriptiveName || id})`);
          }
        } catch { /* an account this login can't read */ }
      }
      return [...out].map(([id, label]) => ({ id, label }));
    },

    async createBudget(token: string, ext: string, name: string, daily: number) {
      return (await mutate(token, ext, 'campaignBudgets', [{ create: { name, amountMicros: micros(daily), deliveryMethod: 'STANDARD', explicitlyShared: false } }]))[0];
    },
    async createCampaign(token: string, ext: string, c: { name: string; budget: string; maxCpc: number | null }) {
      return (await mutate(token, ext, 'campaigns', [{ create: {
        name: c.name, status: 'PAUSED', advertisingChannelType: 'SEARCH', campaignBudget: c.budget,
        targetSpend: c.maxCpc ? { cpcBidCeilingMicros: micros(c.maxCpc) } : {},
        networkSettings: { targetGoogleSearch: true, targetSearchNetwork: false, targetContentNetwork: false, targetPartnerSearchNetwork: false },
        containsEuPoliticalAdvertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
      } }]))[0];
    },
    /** Countries, English, and the campaign's negative keywords. */
    async targetCampaign(token: string, ext: string, campaign: string, countries: string[], negatives: string[]) {
      const ops: unknown[] = countries.map(cc => ({ create: { campaign, location: { geoTargetConstant: `geoTargetConstants/${GEO[cc]}` } } }));
      ops.push({ create: { campaign, language: { languageConstant: ENGLISH } } });
      for (const n of negatives) ops.push({ create: { campaign, negative: true, keyword: { text: n, matchType: 'PHRASE' } } });
      return mutate(token, ext, 'campaignCriteria', ops);
    },
    async addNegatives(token: string, ext: string, campaign: string, negatives: string[]) {
      return mutate(token, ext, 'campaignCriteria', negatives.map(n => ({ create: { campaign, negative: true, keyword: { text: n, matchType: 'PHRASE' } } })));
    },
    async createAdGroup(token: string, ext: string, campaign: string, name: string) {
      return (await mutate(token, ext, 'adGroups', [{ create: { name, campaign, status: 'ENABLED', type: 'SEARCH_STANDARD' } }]))[0];
    },
    async addKeywords(token: string, ext: string, adGroup: string, keywords: string[], matchType: string) {
      return mutate(token, ext, 'adGroupCriteria', keywords.map(k => ({ create: { adGroup, status: 'ENABLED', keyword: { text: k, matchType: matchType.toUpperCase() } } })));
    },
    async createAd(token: string, ext: string, adGroup: string, a: { finalUrl: string; headlines: string[]; descriptions: string[] }) {
      return (await mutate(token, ext, 'adGroupAds', [{ create: { adGroup, status: 'ENABLED', ad: { finalUrls: [a.finalUrl],
        responsiveSearchAd: { headlines: a.headlines.map(text => ({ text })), descriptions: a.descriptions.map(text => ({ text })) } } } }]))[0];
    },
    async setStatus(token: string, ext: string, campaign: string, on: boolean) {
      await mutate(token, ext, 'campaigns', [{ update: { resourceName: campaign, status: on ? 'ENABLED' : 'PAUSED' }, updateMask: 'status' }]);
    },
    async setBudget(token: string, ext: string, budget: string, daily: number) {
      await mutate(token, ext, 'campaignBudgets', [{ update: { resourceName: budget, amountMicros: micros(daily) }, updateMask: 'amount_micros' }]);
    },

    /** Last 30 days: totals, campaigns and the search terms that triggered ads. */
    async report(token: string, ext: string) {
      const [acct, camps, terms] = await Promise.all([
        search(token, ext, 'SELECT customer.currency_code, metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions, metrics.conversions_value FROM customer WHERE segments.date DURING LAST_30_DAYS'),
        search(token, ext, 'SELECT campaign.id, campaign.name, campaign.status, campaign.resource_name, metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions FROM campaign WHERE segments.date DURING LAST_30_DAYS AND campaign.status != \'REMOVED\' ORDER BY metrics.cost_micros DESC LIMIT 25'),
        search(token, ext, 'SELECT search_term_view.search_term, campaign.resource_name, campaign.name, metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions FROM search_term_view WHERE segments.date DURING LAST_30_DAYS ORDER BY metrics.cost_micros DESC LIMIT 100'),
      ]);
      const m = (x: any) => ({ cost: Number(x?.costMicros ?? 0) / 1e6, clicks: Number(x?.clicks ?? 0), impressions: Number(x?.impressions ?? 0), conversions: Number(x?.conversions ?? 0) });
      const t = acct[0] ?? {};
      return {
        currency: t.customer?.currencyCode ?? null,
        totals: { ...m(t.metrics), conversionValue: Number(t.metrics?.conversionsValue ?? 0) },
        campaigns: camps.map(c => ({ id: String(c.campaign?.id ?? ''), resourceName: c.campaign?.resourceName ?? '', name: c.campaign?.name ?? '', status: c.campaign?.status ?? '', ...m(c.metrics) })),
        searchTerms: terms.map(s => ({ term: s.searchTermView?.searchTerm ?? '', campaign: s.campaign?.resourceName ?? '', campaignName: s.campaign?.name ?? '', ...m(s.metrics) })),
      };
    },
  };
}
export type GoogleAds = ReturnType<typeof createGoogleAds>;
