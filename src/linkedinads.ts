import { BRAND } from './brand.ts';
import { COUNTRY_NAMES } from './microsoftads.ts';
// LinkedIn Marketing API (Advertising API, versioned REST): the client's LinkedIn ad accounts through the same
// LinkedIn connection as company pages, with the r_ads, rw_ads and r_ads_reporting scopes (Ordix's LinkedIn app
// needs Advertising API access; LINKEDIN_ADS=1 turns it on).
//   accounts: GET /rest/adAccountUsers?q=authenticatedUser, then GET /rest/adAccounts/{id}
//   campaign group / campaign / creative: POST /rest/adAccounts/{id}/adCampaignGroups | adCampaigns | creatives (id in x-restli-id)
//   changes: POST /rest/adAccounts/{id}/adCampaigns/{id} with X-RestLi-Method PARTIAL_UPDATE {patch: {$set: {...}}}
//   ad post: POST /rest/posts as the company page with feedDistribution NONE (direct sponsored content)
//   countries: GET /rest/adTargetingEntities?q=typeahead&queryVersion=QUERY_USES_URNS&facet=urn:li:adTargetingFacet:locations&query=<name>
//   results: GET /rest/adAnalytics?q=analytics&pivot=CAMPAIGN&timeGranularity=ALL&dateRange=...&accounts=List(...)
// Every /rest call sends Linkedin-Version (YYYYMM) and X-Restli-Protocol-Version 2.0.0.
const REST = 'https://api.linkedin.com/rest';

export class LinkedInAdsError extends Error {
  status: number; reconnect: boolean;
  constructor(status: number, msg: string, reconnect = false) { super(msg); this.status = status; this.reconnect = reconnect; }
}
const lastId = (urnOrId: string | null) => String(urnOrId ?? '').split(':').pop() ?? '';
const enc = encodeURIComponent;

export function createLinkedInAds(fetchFn: typeof fetch = fetch, version = '202611') {
  const geo = new Map<string, string>();               // country code -> urn:li:geo:…
  const currency = new Map<string, string>();          // ad account -> currency

  async function call(method: string, path: string, token: string, json?: unknown, extra: Record<string, string> = {}) {
    const url = path.startsWith('https://') ? path : `${REST}${path}`;
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': 'Ordix', ...extra };
    if (url.startsWith(REST)) { headers['linkedin-version'] = version; headers['x-restli-protocol-version'] = '2.0.0'; }
    let body: string | Buffer | undefined;
    if (Buffer.isBuffer(json)) { headers['content-type'] = 'application/octet-stream'; body = json; }
    else if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
    let r: Response;
    try { r = await fetchFn(url, { method, headers, body, redirect: 'error' }); }
    catch { throw new LinkedInAdsError(502, BRAND + ' couldn’t reach LinkedIn. Try again.'); }
    const data: any = await r.json().catch(() => ({}));
    if (r.ok) return { data, id: r.headers.get('x-restli-id') ?? r.headers.get('x-linkedin-id') ?? (data?.id != null ? String(data.id) : '') };
    const detail = String(data?.message ?? '').slice(0, 250);
    if (r.status === 401) throw new LinkedInAdsError(401, 'LinkedIn sign-in expired or was revoked. Reconnect LinkedIn.', true);
    if (r.status === 403) throw new LinkedInAdsError(403, `LinkedIn refused${detail ? `: ${detail}` : ''}. The person who connected needs a Campaign Manager role on the ad account (and to be a page admin for the ad’s page).`);
    if (r.status === 429) throw new LinkedInAdsError(429, 'LinkedIn’s call limit was reached. Try again later.');
    throw new LinkedInAdsError(r.status >= 500 ? 502 : 400, `LinkedIn: ${detail || `couldn’t do that (${r.status})`}`);
  }
  async function accountCurrency(token: string, account: string) {
    if (!currency.has(account)) currency.set(account, String((await call('GET', `/adAccounts/${account}`, token)).data?.currency ?? 'USD'));
    return currency.get(account)!;
  }
  async function countryUrns(token: string, codes: string[]) {
    const out: string[] = [];
    for (const code of codes) {
      if (!geo.has(code)) {
        const name = COUNTRY_NAMES[code];
        if (!name) throw new LinkedInAdsError(400, `LinkedIn campaigns can target ${Object.keys(COUNTRY_NAMES).join(', ')} for now (not ${code})`);
        const { data } = await call('GET', `/adTargetingEntities?q=typeahead&queryVersion=QUERY_USES_URNS&facet=${enc('urn:li:adTargetingFacet:locations')}&query=${enc(name)}&locale=(language:en,country:US)`, token);
        const hit = ((data?.elements ?? []) as any[]).find(e => String(e.name ?? '').toLowerCase() === name.toLowerCase() && String(e.urn ?? '').startsWith('urn:li:geo:'));
        if (!hit) throw new LinkedInAdsError(400, `LinkedIn didn’t find ${name} as a place to target`);
        geo.set(code, String(hit.urn));
      }
      out.push(geo.get(code)!);
    }
    return out;
  }
  const patch = (token: string, account: string, campaignId: string, set: Record<string, unknown>) =>
    call('POST', `/adAccounts/${account}/adCampaigns/${campaignId}`, token, { patch: { $set: set } }, { 'x-restli-method': 'PARTIAL_UPDATE' });

  return {
    /** Ad accounts the member can manage: "Name (id, currency)". */
    async accounts(token: string) {
      const { data } = await call('GET', '/adAccountUsers?q=authenticatedUser', token);
      const ids = [...new Set(((data?.elements ?? []) as any[]).filter(e => e.role !== 'VIEWER').map(e => lastId(e.account)).filter(Boolean))].slice(0, 50);
      const out = await Promise.all(ids.map(async id => {
        try {
          const a = (await call('GET', `/adAccounts/${id}`, token)).data;
          if (a?.status && !['ACTIVE', 'DRAFT'].includes(a.status)) return null;
          if (a?.currency) currency.set(id, a.currency);
          return { id, label: `${a?.name ?? 'LinkedIn ad account'} (${id}${a?.currency ? ', ' + a.currency : ''})` };
        } catch { return { id, label: `LinkedIn ad account ${id}` }; }
      }));
      return out.filter(Boolean) as { id: string; label: string }[];
    },
    async createCampaignGroup(token: string, account: string, name: string): Promise<string> {
      const { id } = await call('POST', `/adAccounts/${account}/adCampaignGroups`, token, { account: `urn:li:sponsoredAccount:${account}`, name: name.slice(0, 100), status: 'ACTIVE',
        runSchedule: { start: Date.now() } });
      if (!id) throw new LinkedInAdsError(502, 'LinkedIn didn’t create the campaign group');
      return lastId(id);
    },
    async createCampaign(token: string, account: string, groupId: string, c: { name: string; countries: string[]; budget: number; org: string }): Promise<string> {
      const [cur, places] = await Promise.all([accountCurrency(token, account), countryUrns(token, c.countries)]);
      const { id } = await call('POST', `/adAccounts/${account}/adCampaigns`, token, {
        account: `urn:li:sponsoredAccount:${account}`, campaignGroup: `urn:li:sponsoredCampaignGroup:${groupId}`, name: c.name.slice(0, 100),
        associatedEntity: `urn:li:organization:${c.org}`,
        // Maximum delivery (automated bidding): billed per impression, optimized for clicks; unitCost is unused but required.
        type: 'SPONSORED_UPDATES', objectiveType: 'WEBSITE_VISIT', costType: 'CPM', optimizationTargetType: 'MAX_CLICK', unitCost: { amount: '0', currencyCode: cur },
        dailyBudget: { amount: c.budget.toFixed(2), currencyCode: cur }, locale: { country: 'US', language: 'en' },
        targetingCriteria: { include: { and: [
          { or: { 'urn:li:adTargetingFacet:locations': places } },
          { or: { 'urn:li:adTargetingFacet:interfaceLocales': ['urn:li:locale:en_US'] } },
        ] } },
        offsiteDeliveryEnabled: false, politicalIntent: 'NOT_POLITICAL', runSchedule: { start: Date.now() }, status: 'DRAFT' });
      if (!id) throw new LinkedInAdsError(502, 'LinkedIn didn’t create the campaign');
      return lastId(id);
    },
    /** The ad's post: by the company page, shown only as an ad (not in the page's feed). */
    async createPost(token: string, account: string, org: string, p: { text: string; url: string; title: string; imageUrl: string | null }): Promise<string> {
      let thumbnail: string | undefined;
      if (p.imageUrl) {
        const img = await fetchFn(p.imageUrl, { redirect: 'follow' }).catch(() => null);
        if (!img?.ok) throw new LinkedInAdsError(400, 'Couldn’t download the image. Check the image link opens the picture itself.');
        const up = (await call('POST', '/images?action=initializeUpload', token, { initializeUploadRequest: { owner: `urn:li:organization:${org}` } })).data;
        const url = String(up?.value?.uploadUrl ?? ''); thumbnail = String(up?.value?.image ?? '');
        if (!/^https:\/\/[^/]*linkedin\.com\//.test(url) || !thumbnail.startsWith('urn:li:image:')) throw new LinkedInAdsError(502, 'LinkedIn didn’t accept the image');
        await call('PUT', url, token, Buffer.from(await img.arrayBuffer()));
      }
      const { id } = await call('POST', '/posts', token, { author: `urn:li:organization:${org}`, commentary: p.text, visibility: 'PUBLIC',
        distribution: { feedDistribution: 'NONE', targetEntities: [], thirdPartyDistributionChannels: [] },
        content: { article: { source: p.url, title: p.title, ...(thumbnail ? { thumbnail } : {}) } }, lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false,
        adContext: { dscAdAccount: `urn:li:sponsoredAccount:${account}`, dscStatus: 'ACTIVE' } });
      if (!id) throw new LinkedInAdsError(502, 'LinkedIn didn’t create the ad’s post');
      return id;
    },
    async createCreative(token: string, account: string, campaignId: string, postUrn: string): Promise<string> {
      const { id } = await call('POST', `/adAccounts/${account}/creatives`, token, { campaign: `urn:li:sponsoredCampaign:${campaignId}`, content: { reference: postUrn }, intendedStatus: 'ACTIVE' });
      if (!id) throw new LinkedInAdsError(502, 'LinkedIn didn’t create the ad');
      return lastId(decodeURIComponent(id));
    },
    async setStatus(token: string, account: string, campaignId: string, on: boolean) { await patch(token, account, campaignId, { status: on ? 'ACTIVE' : 'PAUSED' }); },
    async setBudget(token: string, account: string, campaignId: string, daily: number) {
      await patch(token, account, campaignId, { dailyBudget: { amount: daily.toFixed(2), currencyCode: await accountCurrency(token, account) } });
    },
    /** Last 30 days by campaign; conversions are website conversions (Insight Tag). */
    async report(token: string, account: string) {
      const end = new Date(), start = new Date(end.getTime() - 29 * 86400_000);
      const d = (x: Date) => `(year:${x.getUTCFullYear()},month:${x.getUTCMonth() + 1},day:${x.getUTCDate()})`;
      const [a, names, cur] = await Promise.all([
        call('GET', `/adAnalytics?q=analytics&pivot=CAMPAIGN&timeGranularity=ALL&dateRange=(start:${d(start)},end:${d(end)})&accounts=List(${enc(`urn:li:sponsoredAccount:${account}`)})` +
          '&fields=pivotValues,costInLocalCurrency,clicks,impressions,externalWebsiteConversions', token),
        call('GET', `/adAccounts/${account}/adCampaigns?q=search&pageSize=1000`, token).catch(() => ({ data: { elements: [] } })),
        accountCurrency(token, account).catch(() => null),
      ]);
      const name = Object.fromEntries(((names.data?.elements ?? []) as any[]).map(c => [String(c.id), String(c.name ?? '')]));
      const n = (x: unknown) => { const v = Number(x); return Number.isFinite(v) ? v : 0; };
      const campaigns = ((a.data?.elements ?? []) as any[]).map(e => {
        const id = lastId(String(e.pivotValues?.[0] ?? ''));
        return { id, name: name[id] || `Campaign ${id}`, cost: n(e.costInLocalCurrency), clicks: n(e.clicks), impressions: n(e.impressions), conversions: n(e.externalWebsiteConversions) };
      }).sort((x, y) => y.cost - x.cost);
      const totals = campaigns.reduce((t, c) => ({ cost: t.cost + c.cost, clicks: t.clicks + c.clicks, impressions: t.impressions + c.impressions, conversions: t.conversions + c.conversions }),
        { cost: 0, clicks: 0, impressions: 0, conversions: 0 });
      totals.cost = Math.round(totals.cost * 100) / 100;
      return { currency: cur, totals, campaigns: campaigns.slice(0, 25) };
    },
  };
}
export type LinkedInAds = ReturnType<typeof createLinkedInAds>;
