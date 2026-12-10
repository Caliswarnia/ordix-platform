// Microsoft Advertising API v13 (REST, JSON): the client's own Microsoft Advertising accounts (Bing, Yahoo, DuckDuckGo
// search ads) through a Microsoft sign-in (msads.manage scope). Every call carries Ordix's developer token
// (MICROSOFT_ADS_DEVELOPER_TOKEN, from the Microsoft Advertising Developer Portal); campaign calls also carry the
// manager customer id and the account id. Account ids are stored as "customer>account".
//
// Search campaigns, like Google's: campaign (Maximize clicks, daily budget, English, created paused), countries,
// negatives, one ad group with keywords, one responsive search ad, then switched on. Reports are asynchronous on
// Microsoft's side: submit, poll, download a zipped CSV; a report still being prepared is picked up on the next call.
import { inflateRawSync } from 'node:zlib';

const CAMPAIGN = 'https://campaign.api.bingads.microsoft.com/CampaignManagement/v13';
const CUSTOMER = 'https://clientcenter.api.bingads.microsoft.com/CustomerManagement/v13';
const REPORTING = 'https://reporting.api.bingads.microsoft.com/Reporting/v13';
export const MICROSOFT_SCOPES = ['openid', 'profile', 'email', 'offline_access', 'https://ads.microsoft.com/msads.manage'];
/** Country names as Microsoft's geographical locations file spells them (Location Type "Country"). */
export const COUNTRY_NAMES: Record<string, string> = { US: 'United States', CA: 'Canada', GB: 'United Kingdom', AU: 'Australia', NZ: 'New Zealand', IE: 'Ireland',
  MX: 'Mexico', DE: 'Germany', FR: 'France', ES: 'Spain', IT: 'Italy', NL: 'Netherlands', BR: 'Brazil', IN: 'India', JP: 'Japan', SG: 'Singapore',
  ZA: 'South Africa', AE: 'United Arab Emirates', PH: 'Philippines', PR: 'Puerto Rico' };
const MATCH: Record<string, string> = { broad: 'Broad', phrase: 'Phrase', exact: 'Exact' };

export class MicrosoftAdsError extends Error {
  status: number; reconnect: boolean;
  constructor(status: number, msg: string, reconnect = false) { super(msg); this.status = status; this.reconnect = reconnect; }
}
export interface MicrosoftApp { clientId: string; clientSecret: string; redirectUri: string }
export const splitMsAccount = (ext: string) => { const [customer, account] = ext.split('>'); return { customer, account }; };

export function microsoftAuthUrl(app: MicrosoftApp, state: string): string {
  const p = new URLSearchParams({ client_id: app.clientId, response_type: 'code', redirect_uri: app.redirectUri, response_mode: 'query', scope: MICROSOFT_SCOPES.join(' '), state, prompt: 'select_account' });
  return `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${p}`;
}

/** The first error message anywhere in a Microsoft response (REST errors and PartialErrors use Code/ErrorCode/Message). */
function firstError(d: any): { code: number | null; name: string; message: string } | null {
  if (!d || typeof d !== 'object') return null;
  if (typeof d.Message === 'string' && (d.Code != null || d.ErrorCode)) return { code: d.Code == null ? null : Number(d.Code), name: String(d.ErrorCode ?? ''), message: d.Message };
  for (const v of Object.values(d)) {
    if (v && typeof v === 'object') { const e = firstError(v); if (e) return e; }
  }
  return null;
}

/** Reads the first file of a zip archive (stored or deflated), or returns the bytes as text when it isn't a zip. */
export function unzipFirst(buf: Buffer): string {
  if (buf.readUInt32LE(0) !== 0x04034b50) return buf.toString('utf8');
  const method = buf.readUInt16LE(8), nameLen = buf.readUInt16LE(26), extraLen = buf.readUInt16LE(28);
  let size = buf.readUInt32LE(18);
  const start = 30 + nameLen + extraLen;
  if (size === 0) {   // sizes in the central directory (data descriptor used)
    const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const cd = buf.readUInt32LE(end + 16);
    size = buf.readUInt32LE(cd + 20);
  }
  const data = buf.subarray(start, start + size);
  return (method === 8 ? inflateRawSync(data) : data).toString('utf8');
}

/** Parses CSV (quoted fields, doubled quotes) into rows of strings. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], cell = '', quoted = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some(c => c !== '')) rows.push(row); row = []; }
    else cell += ch;
  }
  row.push(cell); if (row.some(c => c !== '')) rows.push(row);
  return rows;
}
const records = (text: string) => {
  const [head, ...body] = parseCsv(text);
  return (body ?? []).map(r => Object.fromEntries((head ?? []).map((h, i) => [h.trim(), (r[i] ?? '').trim()])) as Record<string, string>);
};
const num = (s: string | undefined) => { const n = Number(String(s ?? '').replace(/[,%]/g, '')); return Number.isFinite(n) ? n : 0; };

export function createMicrosoftAds(o: { fetchFn?: typeof fetch; developerToken?: string; pollMs?: number[] } = {}) {
  const f = o.fetchFn ?? fetch;
  const geo: { at: number; ids: Record<string, number> } = { at: 0, ids: {} };
  const pending = new Map<string, string>();   // account + report kind -> ReportRequestId still being prepared

  function devToken() {
    if (!o.developerToken) throw new MicrosoftAdsError(409, 'Microsoft Advertising isn’t set up on this server yet: add the developer token (MICROSOFT_ADS_DEVELOPER_TOKEN).');
    return o.developerToken;
  }
  async function call(token: string, method: string, url: string, body: unknown, ext?: string) {
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, developertoken: devToken(), 'content-type': 'application/json', accept: 'application/json' };
    if (ext) { const a = splitMsAccount(ext); headers.customerid = a.customer; headers.customeraccountid = a.account; }
    const r = await f(url, { method, headers, body: JSON.stringify(body ?? {}) });
    const d: any = await r.json().catch(() => ({}));
    const err = firstError(d);
    if (r.ok && !err) return d;
    if (r.status === 401 || err?.code === 109 || /AuthenticationTokenExpired|InvalidAccessToken/.test(err?.name ?? ''))
      throw new MicrosoftAdsError(401, 'Microsoft sign-in expired. Reconnect the Microsoft account.', true);
    if (err?.code === 105 || err?.code === 116 || /DeveloperToken/i.test(`${err?.name} ${err?.message}`))
      throw new MicrosoftAdsError(409, `Microsoft Advertising refused the developer token or sign-in: ${err?.message ?? 'authentication failed'}`);
    if (r.status === 429 || err?.code === 117) throw new MicrosoftAdsError(429, 'Microsoft Advertising’s call limit was reached. Try again in a minute.');
    if (err?.code === 106) throw new MicrosoftAdsError(403, 'This Microsoft login can’t manage that account. Reconnect with a login that has access.');
    throw new MicrosoftAdsError(r.ok ? 400 : 502, err?.message ? `Microsoft Advertising: ${err.message}` : `Microsoft Advertising returned an error (${r.status})`);
  }
  const accountId = (ext: string) => Number(splitMsAccount(ext).account);

  async function token(app: MicrosoftApp, form: Record<string, string>) {
    const r = await f('https://login.microsoftonline.com/common/oauth2/v2.0/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, scope: MICROSOFT_SCOPES.join(' '), ...form }).toString() });
    const d: any = await r.json().catch(() => ({}));
    if (!r.ok || !d.access_token) {
      const reconnect = d.error === 'invalid_grant';
      throw new MicrosoftAdsError(reconnect ? 401 : 400, reconnect ? 'Microsoft sign-in expired. Reconnect the Microsoft account.' : `Microsoft sign-in failed: ${d.error_description?.split('\r')[0] ?? d.error ?? r.status}`, reconnect);
    }
    let email: string | null = null;
    try { const c = JSON.parse(Buffer.from(String(d.id_token ?? '').split('.')[1] ?? '', 'base64url').toString()); email = c.email ?? c.preferred_username ?? null; } catch { /* no id token */ }
    return { accessToken: String(d.access_token), refreshToken: d.refresh_token ? String(d.refresh_token) : null, expiresIn: Number(d.expires_in ?? 3600),
      scopes: String(d.scope ?? '').split(' ').filter(Boolean), email };
  }

  /** Ids of countries from Microsoft's geographical locations file (refreshed daily). */
  async function countryIds(tok: string, ext: string, codes: string[]) {
    if (Date.now() - geo.at > 86400_000) {
      const d = await call(tok, 'POST', `${CAMPAIGN}/GeoLocationsFileUrl/Query`, { Version: '2.0', LanguageLocale: 'en' }, ext);
      const r = await f(String(d.FileUrl ?? ''));
      if (!r.ok) throw new MicrosoftAdsError(502, 'Couldn’t download Microsoft’s list of locations. Try again.');
      const ids: Record<string, number> = {};
      for (const row of records(unzipFirst(Buffer.from(await r.arrayBuffer()))))
        if (row['Location Type'] === 'Country' && row.Status !== 'Deprecated') ids[row['Bing Display Name']] = Number(row['Location Id']);
      geo.ids = ids; geo.at = Date.now();
    }
    return codes.map(c => {
      const id = geo.ids[COUNTRY_NAMES[c] ?? ''];
      if (!id) throw new MicrosoftAdsError(400, `Microsoft Advertising doesn’t list ${COUNTRY_NAMES[c] ?? c} as a country to target`);
      return id;
    });
  }

  async function report(tok: string, ext: string, kind: 'Campaign' | 'SearchQuery') {
    const key = `${ext}|${kind}`;
    let id = pending.get(key);
    if (!id) {
      const columns = kind === 'Campaign' ? ['CampaignId', 'CampaignName', 'CurrencyCode', 'Spend', 'Clicks', 'Impressions', 'ConversionsQualified']
        : ['SearchQuery', 'CampaignId', 'CampaignName', 'Spend', 'Clicks', 'Impressions', 'ConversionsQualified'];
      const d = await call(tok, 'POST', `${REPORTING}/GenerateReport/Submit`, { ReportRequest: { Type: `${kind}PerformanceReportRequest`, Format: 'Csv', ReportName: `Ordix ${kind} 30 days`,
        ExcludeReportHeader: true, ExcludeReportFooter: true, ExcludeColumnHeaders: false, ReturnOnlyCompleteData: false, Aggregation: 'Summary', Columns: columns,
        Scope: { AccountIds: [accountId(ext)] }, Time: { PredefinedTime: 'Last30Days' } } }, ext);
      id = String(d.ReportRequestId);
      pending.set(key, id);
    }
    for (const wait of o.pollMs ?? [1000, 2000, 3000, 4000, 5000]) {
      const d = await call(tok, 'POST', `${REPORTING}/GenerateReport/Poll`, { ReportRequestId: id }, ext);
      const st = d.ReportRequestStatus ?? {};
      if (st.Status === 'Success') {
        pending.delete(key);
        if (!st.ReportDownloadUrl) return [];
        const r = await f(String(st.ReportDownloadUrl));
        if (!r.ok) throw new MicrosoftAdsError(502, 'Couldn’t download the Microsoft Advertising report. Try again.');
        return records(unzipFirst(Buffer.from(await r.arrayBuffer())));
      }
      if (st.Status !== 'Pending') { pending.delete(key); throw new MicrosoftAdsError(502, 'Microsoft Advertising couldn’t prepare the report. Try again later.'); }
      await new Promise(res => setTimeout(res, wait));
    }
    throw new MicrosoftAdsError(503, 'Microsoft Advertising is still preparing the numbers. Look again in a minute.');
  }

  return {
    configured: !!o.developerToken,
    exchangeCode: (app: MicrosoftApp, code: string) => token(app, { grant_type: 'authorization_code', code, redirect_uri: app.redirectUri }),
    refresh: (app: MicrosoftApp, refreshToken: string) => token(app, { grant_type: 'refresh_token', refresh_token: refreshToken }),

    /** The ad accounts this login can manage: "Name (number, currency)", id "customer>account". */
    async accounts(tok: string) {
      const user = await call(tok, 'POST', `${CUSTOMER}/User/Query`, { UserId: null });
      const d = await call(tok, 'POST', `${CUSTOMER}/Accounts/Search`, { Predicates: [{ Field: 'UserId', Operator: 'Equals', Value: String(user.User?.Id ?? '') }],
        Ordering: [{ Field: 'Name', Order: 'Ascending' }], PageInfo: { Index: 0, Size: 1000 } });
      return ((d.Accounts ?? []) as any[]).filter(a => a.AccountLifeCycleStatus !== 'Inactive')
        .map(a => ({ id: `${a.ParentCustomerId}>${a.Id}`, label: `${a.Name} (${a.Number}${a.CurrencyCode ? ', ' + a.CurrencyCode : ''})` }));
    },
    async createCampaign(tok: string, ext: string, c: { name: string; budget: number; maxCpc: number | null }): Promise<string> {
      const d = await call(tok, 'POST', `${CAMPAIGN}/Campaigns`, { AccountId: accountId(ext), Campaigns: [{ Name: c.name, CampaignType: 'Search', Status: 'Paused',
        BudgetType: 'DailyBudgetStandard', DailyBudget: c.budget, Languages: ['English'],
        BiddingScheme: { Type: 'MaxClicks', ...(c.maxCpc != null ? { MaxCpc: { Amount: c.maxCpc } } : {}) } }] }, ext);
      const id = d.CampaignIds?.[0];
      if (id == null) throw new MicrosoftAdsError(502, 'Microsoft Advertising didn’t create the campaign');
      return String(id);
    },
    async targetCampaign(tok: string, ext: string, campaignId: string, countries: string[]) {
      const ids = await countryIds(tok, ext, countries);
      await call(tok, 'POST', `${CAMPAIGN}/CampaignCriterions`, { CriterionType: 'Targets', CampaignCriterions: ids.map(LocationId => ({
        CampaignId: Number(campaignId), Type: 'BiddableCampaignCriterion', Criterion: { Type: 'LocationCriterion', LocationId }, CriterionBid: { Type: 'BidMultiplier', Multiplier: 0 } })) }, ext);
    },
    async addNegatives(tok: string, ext: string, campaignId: string, terms: string[]) {
      if (!terms.length) return;
      await call(tok, 'POST', `${CAMPAIGN}/EntityNegativeKeywords`, { EntityNegativeKeywords: [{ EntityId: Number(campaignId), EntityType: 'Campaign',
        NegativeKeywords: terms.map(Text => ({ Text, MatchType: 'Phrase' })) }] }, ext);
    },
    async createAdGroup(tok: string, ext: string, campaignId: string, name: string): Promise<string> {
      const d = await call(tok, 'POST', `${CAMPAIGN}/AdGroups`, { CampaignId: Number(campaignId), AdGroups: [{ Name: name, Status: 'Active' }] }, ext);
      const id = d.AdGroupIds?.[0];
      if (id == null) throw new MicrosoftAdsError(502, 'Microsoft Advertising didn’t create the ad group');
      return String(id);
    },
    async addKeywords(tok: string, ext: string, adGroupId: string, keywords: string[], match: string) {
      await call(tok, 'POST', `${CAMPAIGN}/Keywords`, { AdGroupId: Number(adGroupId), Keywords: keywords.map(Text => ({ Text, MatchType: MATCH[match] ?? 'Phrase' })) }, ext);
    },
    async createAd(tok: string, ext: string, adGroupId: string, a: { finalUrl: string; headlines: string[]; descriptions: string[] }): Promise<string> {
      const text = (Text: string) => ({ Asset: { Type: 'TextAsset', Text } });
      const d = await call(tok, 'POST', `${CAMPAIGN}/Ads`, { AdGroupId: Number(adGroupId), Ads: [{ Type: 'ResponsiveSearch', FinalUrls: [a.finalUrl],
        Headlines: a.headlines.map(text), Descriptions: a.descriptions.map(text) }] }, ext);
      const id = d.AdIds?.[0];
      if (id == null) throw new MicrosoftAdsError(502, 'Microsoft Advertising didn’t create the ad');
      return String(id);
    },
    async setStatus(tok: string, ext: string, campaignId: string, on: boolean) {
      await call(tok, 'PUT', `${CAMPAIGN}/Campaigns`, { AccountId: accountId(ext), Campaigns: [{ Id: Number(campaignId), Status: on ? 'Active' : 'Paused' }] }, ext);
    },
    async setBudget(tok: string, ext: string, campaignId: string, daily: number) {
      await call(tok, 'PUT', `${CAMPAIGN}/Campaigns`, { AccountId: accountId(ext), Campaigns: [{ Id: Number(campaignId), DailyBudget: daily }] }, ext);
    },

    /** Last 30 days: totals, campaigns and the search terms that triggered ads (same shape as the Google report). */
    async report(tok: string, ext: string) {
      const [camps, terms] = await Promise.all([report(tok, ext, 'Campaign'), report(tok, ext, 'SearchQuery')]);
      const m = (r: Record<string, string>) => ({ cost: num(r.Spend), clicks: num(r.Clicks), impressions: num(r.Impressions), conversions: num(r.ConversionsQualified) });
      const campaigns = camps.map(r => ({ id: r.CampaignId, resourceName: r.CampaignId, name: r.CampaignName, status: '', ...m(r) })).sort((a, b) => b.cost - a.cost);
      const totals = campaigns.reduce((t, c) => ({ cost: t.cost + c.cost, clicks: t.clicks + c.clicks, impressions: t.impressions + c.impressions, conversions: t.conversions + c.conversions, conversionValue: 0 }),
        { cost: 0, clicks: 0, impressions: 0, conversions: 0, conversionValue: 0 });
      totals.cost = Math.round(totals.cost * 100) / 100;
      return {
        currency: camps[0]?.CurrencyCode || null, totals, campaigns: campaigns.slice(0, 25),
        searchTerms: terms.map(r => ({ term: r.SearchQuery, campaign: r.CampaignId, campaignName: r.CampaignName, ...m(r) })).sort((a, b) => b.cost - a.cost).slice(0, 100),
      };
    },
  };
}
export type MicrosoftAds = ReturnType<typeof createMicrosoftAds>;
