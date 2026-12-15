// Meta (Facebook and Instagram): OAuth sign-in for a client's own account, then read-only ad reporting.
// Every network call goes through `fetchFn`, so tests run against a simulated Meta.
//
// Permissions: ads_read and page listing for the dashboards, plus ads_management and pages_manage_ads so the
// paid media builder can create, launch, pause and change campaigns, plus pages_manage_posts, instagram_basic and
// instagram_content_publish for social posting (owner decisions 2026-12-05), plus leads_retrieval to read lead form answers. Set META_WRITE=0
// to ask for read-only permissions again. Ordix asks only for what it uses; never business_management.
// Meta has no refresh token: the short-lived token is exchanged for a long-lived one (about 60 days),
// after which the person reconnects. Version: Marketing API v25.0 (released 2026-02-18); set META_API_VERSION to move.
import type { FetchFn } from './google.ts';

const READ_SCOPES = ['email', 'ads_read', 'pages_show_list', 'pages_read_engagement'];
const WRITE_SCOPES = ['ads_management', 'pages_manage_ads', 'pages_manage_posts', 'instagram_basic', 'instagram_content_publish', 'pages_read_user_content', 'pages_manage_engagement', 'instagram_manage_comments', 'leads_retrieval'];
export const META_SCOPES = process.env.META_WRITE === '0' ? READ_SCOPES : [...READ_SCOPES, ...WRITE_SCOPES];
export const META_VERSION = process.env.META_API_VERSION ?? 'v25.0';

export interface MetaLead { id: string; formId: string; formName: string; at: string; campaign: string; ad: string; platform: string; answers: { name: string; value: string }[] }
export interface MetaApp { clientId: string; clientSecret: string; redirectUri: string }
export class MetaError extends Error {
  status: number; reconnect: boolean;
  constructor(status: number, msg: string, reconnect = false) { super(msg); this.status = status; this.reconnect = reconnect; }
}

export function metaAuthUrl(app: MetaApp, state: string, version = META_VERSION): string {
  const q = new URLSearchParams({ client_id: app.clientId, redirect_uri: app.redirectUri, state, response_type: 'code', scope: META_SCOPES.join(',') });
  return `https://www.facebook.com/${version}/dialog/oauth?${q}`;
}

/** Meta returns ad actions as a list; picks the total for the given action types. */
function actionTotal(list: { action_type: string; value: string }[] | undefined, types: string[]): number {
  return (list ?? []).filter(a => types.includes(a.action_type)).reduce((s, a) => s + Number(a.value || 0), 0);
}
const LEAD_TYPES = ['lead', 'onsite_conversion.lead_grouped', 'offsite_conversion.fb_pixel_lead'];
const PURCHASE_TYPES = ['purchase', 'omni_purchase', 'offsite_conversion.fb_pixel_purchase'];

export function createMeta(o: { fetchFn?: FetchFn; version?: string; sleep?: (ms: number) => Promise<void> } = {}) {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const f: FetchFn = o.fetchFn ?? ((url, init) => fetch(url, init) as unknown as ReturnType<FetchFn>);
  const v = o.version ?? META_VERSION;
  const graph = (path: string, params: Record<string, string>) => `https://graph.facebook.com/${v}/${path}?${new URLSearchParams(params)}`;

  async function get(path: string, token: string, params: Record<string, string> = {}) {
    const r = await f(graph(path, { ...params, access_token: token }));
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const code = d?.error?.code;
      if (code === 190 || r.status === 401) throw new MetaError(401, 'Meta sign-in expired. Reconnect the account.', true);
      if (code === 10 || code === 200 || r.status === 403) throw new MetaError(403, 'This Meta account doesn’t have access to that data');
      if (code === 4 || code === 17 || code === 80004) throw new MetaError(429, 'Meta is limiting requests right now. Try again in a few minutes.');
      throw new MetaError(502, `Meta returned an error (${r.status})`);
    }
    return d;
  }
  /** A write to the Graph API (form-encoded). Meta's own message is passed on, since it names the field to fix. */
  async function post(path: string, token: string, params: Record<string, string>) {
    const r = await f(`https://graph.facebook.com/${v}/${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, access_token: token }).toString() });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d?.error) {
      const code = d?.error?.code;
      if (code === 190 || r.status === 401) throw new MetaError(401, 'Meta sign-in expired. Reconnect the account.', true);
      if (code === 200 || code === 10 || code === 294) throw new MetaError(403, 'This Meta login can’t manage ads here. Reconnect it and allow ad management, or check its role on the ad account and Page.', true);
      if (code === 4 || code === 17 || code === 80004) throw new MetaError(429, 'Meta is limiting requests right now. Try again in a few minutes.');
      if (code === 9007) throw new MetaError(409, 'Instagram media not ready (9007)');
      const msg = d?.error?.error_user_msg || d?.error?.message;
      throw new MetaError(400, msg ? `Meta: ${String(msg).slice(0, 300)}` : `Meta returned an error (${r.status})`);
    }
    return d;
  }
  /** The Page's own token, for this request only (never stored). */
  async function pageToken(token: string, pageId: string): Promise<string> {
    const pages = await all('me/accounts', token, { fields: 'id,access_token' });
    const page = pages.find((x: { id: string }) => x.id === pageId);
    if (!page?.access_token) throw new MetaError(403, 'This Meta login no longer manages that Page. Reconnect with a Page admin.');
    return page.access_token as string;
  }
  async function all(path: string, token: string, params: Record<string, string>) {
    const out: any[] = [];
    let d = await get(path, token, { ...params, limit: '200' });
    out.push(...(d.data ?? []));
    for (let i = 0; i < 4 && d.paging?.next; i++) {          // a few pages at most
      const r = await f(d.paging.next); d = await r.json(); out.push(...(d.data ?? []));
    }
    return out;
  }

  return {
    version: v,
    /** Code from the redirect, then a long-lived token (about 60 days). */
    async exchangeCode(app: MetaApp, code: string) {
      const r1 = await f(graph('oauth/access_token', { client_id: app.clientId, client_secret: app.clientSecret, redirect_uri: app.redirectUri, code }));
      const d1 = await r1.json();
      if (!r1.ok || !d1.access_token) throw new MetaError(400, d1?.error?.message ?? 'Meta didn’t complete the sign-in. Try again.');
      const r2 = await f(graph('oauth/access_token', { grant_type: 'fb_exchange_token', client_id: app.clientId, client_secret: app.clientSecret, fb_exchange_token: d1.access_token }));
      const d2 = await r2.json();
      if (!r2.ok || !d2.access_token) throw new MetaError(400, 'Meta didn’t complete the sign-in. Try again.');
      const me = await get('me', d2.access_token, { fields: 'id,name,email' }).catch(() => ({}));
      const perms = await get('me/permissions', d2.access_token).catch(() => ({ data: [] }));
      return { accessToken: d2.access_token as string, expiresIn: Number(d2.expires_in ?? 60 * 86400),
               email: (me.email ?? me.name ?? null) as string | null,
               scopes: (perms.data ?? []).filter((p: { status: string }) => p.status === 'granted').map((p: { permission: string }) => p.permission) as string[] };
    },
    async revoke(token: string) {
      try { await f(graph('me/permissions', { access_token: token }), { method: 'DELETE' }); } catch { /* best effort */ }
    },
    /** A Page's lead forms and the leads sent since a time (Lead Ads; needs leads_retrieval and the Page's token). */
    async leads(token: string, pageId: string, since: Date | null): Promise<{ forms: number; leads: MetaLead[] }> {
      const pt = await pageToken(token, pageId);
      const forms = await all(`${pageId}/leadgen_forms`, pt, { fields: 'id,name,status' });
      const out: MetaLead[] = [];
      for (const fm of forms.slice(0, 50)) {
        const params: Record<string, string> = { fields: 'id,created_time,field_data,ad_name,campaign_name,platform' };
        if (since) params.filtering = JSON.stringify([{ field: 'time_created', operator: 'GREATER_THAN', value: Math.floor(since.getTime() / 1000) }]);
        for (const l of await all(`${fm.id}/leads`, pt, params)) out.push({ id: String(l.id), formId: String(fm.id), formName: String(fm.name ?? ''), at: String(l.created_time),
          campaign: String(l.campaign_name ?? ''), ad: String(l.ad_name ?? ''), platform: String(l.platform ?? ''),
          answers: (l.field_data ?? []).map((x: { name: string; values?: string[] }) => ({ name: String(x.name ?? ''), value: (x.values ?? []).join(', ') })) });
      }
      return { forms: forms.length, leads: out };
    },
    /** Conversions API for CRM: a lead's step (contacted, qualified) sent to a dataset, identified only by Meta's lead id. */
    async leadEvent(token: string, datasetId: string, leadId: string, eventName: string, at: Date, source: string) {
      if (!/^[0-9]{5,25}$/.test(datasetId)) throw new MetaError(400, 'The dataset id should be digits only');
      if (!/^[0-9]{1,20}$/.test(leadId)) throw new MetaError(400, 'This lead didn’t come from a Meta lead form');
      // lead_id is a 64-bit number: written into the JSON as digits, since a JavaScript number would round it.
      const data = `[{"event_name":${JSON.stringify(eventName)},"event_time":${Math.floor(at.getTime() / 1000)},"action_source":"system_generated",` +
        `"user_data":{"lead_id":${leadId}},"custom_data":{"event_source":"crm","lead_event_source":${JSON.stringify(source)}}}]`;
      const d = await post(`${datasetId}/events`, token, { data });
      return { received: Number(d.events_received ?? 0) };
    },
    async adAccounts(token: string): Promise<{ id: string; label: string }[]> {
      const rows = await all('me/adaccounts', token, { fields: 'id,name,currency,account_status' });
      return rows.map((a: { id: string; name: string; currency: string; account_status: number }) =>
        ({ id: a.id, label: `${a.name} (${a.currency}${a.account_status === 1 ? '' : ', not active'})` }));
    },
    async pages(token: string): Promise<{ id: string; label: string }[]> {
      const rows = await all('me/accounts', token, { fields: 'id,name' });   // page tokens are not requested or kept
      return rows.map((p: { id: string; name: string }) => ({ id: p.id, label: p.name }));
    },
    /** Publishes to a Facebook Page as the Page (its token is fetched for this request and never stored).
     *  With an image it's a photo post (the link goes in the text); otherwise a text or link post. */
    async publishToPage(token: string, pageId: string, p: { message: string; link?: string; image?: string; images?: string[]; alts?: string[]; video?: string; story?: boolean }) {
      const pt = await pageToken(token, pageId);
      if (p.story) {                                    // a Page Story: one photo (uploaded unpublished first) or one video (three-step upload)
        const storyUrl = `https://www.facebook.com/stories/${pageId}`;
        if (p.video) {
          const st = await post(`${pageId}/video_stories`, pt, { upload_phase: 'start' });
          const r = await f(String(st.upload_url), { method: 'POST', headers: { authorization: `OAuth ${pt}`, file_url: p.video } });
          const up = await r.json().catch(() => ({}));
          if (!r.ok || !up?.success) throw new MetaError(400, 'Facebook couldn’t take the Story video. Stories need MP4 or MOV, up to 60 seconds.');
          const d = await post(`${pageId}/video_stories`, pt, { upload_phase: 'finish', video_id: String(st.video_id) });
          return { id: String(d.post_id ?? st.video_id), url: storyUrl };
        }
        const photo = String((await post(`${pageId}/photos`, pt, { url: p.image ?? '', published: 'false' })).id);
        const d = await post(`${pageId}/photo_stories`, pt, { photo_id: photo });
        return { id: String(d.post_id ?? photo), url: storyUrl };
      }
      if (p.video) {                                    // a Page video: Meta fetches the file from our /video address
        const vd = await post(`${pageId}/videos`, pt, { file_url: p.video, description: [p.message, p.link && !p.message.includes(p.link) ? p.link : ''].filter(Boolean).join('\n\n') });
        const vid = String(vd.id);
        return { id: vid, url: `https://www.facebook.com/${pageId}/videos/${vid}` };
      }
      const caption = [p.message, p.link && !p.message.includes(p.link) ? p.link : ''].filter(Boolean).join('\n\n');
      if (p.images && p.images.length > 1) {          // several photos: each uploaded unpublished, then one post with them all
        const att: Record<string, string> = {};
        for (const [i, url] of p.images.entries()) att[`attached_media[${i}]`] = JSON.stringify({ media_fbid: String((await post(`${pageId}/photos`, pt, { url, published: 'false', ...(p.alts?.[i] ? { alt_text_custom: p.alts[i] } : {}) })).id) });
        const d = await post(`${pageId}/feed`, pt, { message: caption, ...att });
        const id = String(d.id);
        return { id, url: `https://www.facebook.com/${id}` };
      }
      const d = p.image
        ? await post(`${pageId}/photos`, pt, { url: p.image, caption, ...(p.alts?.[0] ? { alt_text_custom: p.alts[0] } : {}) })
        : await post(`${pageId}/feed`, pt, { message: p.message, ...(p.link ? { link: p.link } : {}) });
      const id = String(d.post_id ?? d.id);
      return { id, url: `https://www.facebook.com/${id}` };
    },
    /** Publishes an image post to the Instagram professional account linked to the Page: a media container,
     *  then media_publish (retried briefly while Instagram is still fetching the image). */
    async publishToInstagram(token: string, pageId: string, p: { caption: string; image?: string; images?: string[]; alts?: string[]; video?: string; story?: boolean }) {
      const pt = await pageToken(token, pageId);
      const ig = (await get(pageId, pt, { fields: 'instagram_business_account' })).instagram_business_account?.id;
      if (!ig) throw new MetaError(409, 'This Page has no linked Instagram professional account. Link one in the Page’s settings, then reconnect Meta.');
      const many = !p.story && !p.video && p.images && p.images.length > 1;
      const children: string[] = [];                   // a carousel: one item per image, then the carousel container
      const alt = (i: number) => (p.alts?.[i] ? { alt_text: p.alts[i] } : {});
      if (many) for (const [i, url] of p.images!.entries()) children.push(String((await post(`${ig}/media`, pt, { image_url: url, is_carousel_item: 'true', ...alt(i) })).id));
      const container = String((await post(`${ig}/media`, pt, p.story
        ? { media_type: 'STORIES', ...(p.video ? { video_url: p.video } : { image_url: p.image ?? '' }) }
        : p.video
        ? { media_type: 'REELS', video_url: p.video, caption: p.caption, share_to_feed: 'true' }
        : many ? { media_type: 'CAROUSEL', children: children.join(','), caption: p.caption }
        : { image_url: p.image ?? '', caption: p.caption, ...alt(0) })).id);
      if (p.video) {                                    // a Reel: wait (up to 5 minutes) for Instagram to process the video
        for (let i = 0; ; i++) {
          const st = await get(container, pt, { fields: 'status_code,status' }).catch(() => ({}));
          if (st.status_code === 'FINISHED') break;
          if (st.status_code === 'ERROR' || st.status_code === 'EXPIRED')
            throw new MetaError(400, `Instagram couldn’t process the video${st.status ? ` (${String(st.status).slice(0, 200)})` : ''}. ${p.story ? 'Stories need MP4 or MOV, up to 60 seconds' : 'Reels need MP4 or MOV, 3 seconds to 15 minutes'}.`);
          if (i >= 60) throw new MetaError(504, 'Instagram is still processing the video. Try again in a few minutes.');
          await sleep(5000);
        }
      }
      for (let i = 0; ; i++) {
        try {
          const id = String((await post(`${ig}/media_publish`, pt, { creation_id: container })).id);
          const link = await get(id, pt, { fields: 'permalink' }).catch(() => ({}));
          return { id, url: (link.permalink as string | undefined) ?? '' };
        } catch (e) {
          if (i >= 4 || !(e instanceof MetaError) || !/not ready|9007|being processed/i.test(e.message)) throw e;
          await sleep(3000);
        }
      }
    },
    /** Likes (reactions), comments and shares of posts Ordix published to the Page and its Instagram account. */
    async engagement(token: string, pageId: string, items: { network: 'facebook' | 'instagram'; id: string }[]) {
      const pt = await pageToken(token, pageId);
      const out: Record<string, { likes: number | null; comments: number | null; shares: number | null; error?: string }> = {};
      for (const it of items) {
        try {
          if (it.network === 'facebook') {
            const d = await get(it.id, pt, { fields: 'reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0),shares' });
            out[it.id] = { likes: d.reactions?.summary?.total_count ?? 0, comments: d.comments?.summary?.total_count ?? 0, shares: d.shares?.count ?? 0 };
          } else {
            const d = await get(it.id, pt, { fields: 'like_count,comments_count' });
            out[it.id] = { likes: d.like_count ?? null, comments: d.comments_count ?? null, shares: null };
          }
        } catch (e) { if (!(e instanceof MetaError)) throw e; out[it.id] = { likes: null, comments: null, shares: null, error: e.message }; }
      }
      return out;
    },
    /** Top-level comments on posts Ordix published (newest 50 each), with replies the Page already made. */
    async comments(token: string, pageId: string, items: { network: 'facebook' | 'instagram'; id: string }[]) {
      const pt = await pageToken(token, pageId);
      const out: Record<string, { id: string; author: string; text: string; at: string | null }[]> = {};
      for (const it of items) {
        try {
          const d = it.network === 'facebook'
            ? await get(`${it.id}/comments`, pt, { fields: 'id,message,from{id,name},created_time', filter: 'toplevel', order: 'reverse_chronological', limit: '50' })
            : await get(`${it.id}/comments`, pt, { fields: 'id,text,username,timestamp', limit: '50' });
          out[it.id] = (d.data ?? []).map((c: any) => ({ id: String(c.id), author: String(c.from?.name ?? c.username ?? '').slice(0, 200), text: String(c.message ?? c.text ?? ''), at: c.created_time ?? c.timestamp ?? null }))
            .filter((c: { text: string }, i: number) => c.text && (d.data[i]?.from?.id ?? '') !== pageId);
        } catch (e) { if (!(e instanceof MetaError)) throw e; }
      }
      return out;
    },
    /** Comments on a post the Page just published, as the Page (Facebook) or the Instagram account (the first comment). */
    async commentOnPost(token: string, pageId: string, network: 'facebook' | 'instagram', postId: string, message: string) {
      const pt = await pageToken(token, pageId);
      const d = await post(`${postId}/comments`, pt, { message });
      return { id: String(d.id ?? '') };
    },
    /** Hides a comment from the public (or shows it again): Facebook is_hidden, Instagram hide. */
    async hideComment(token: string, pageId: string, network: 'facebook' | 'instagram', commentId: string, hide: boolean) {
      const pt = await pageToken(token, pageId);
      await post(commentId, pt, network === 'facebook' ? { is_hidden: String(hide) } : { hide: String(hide) });
    },
    /** Replies to a comment as the Page (Facebook) or the Instagram account. */
    async replyToComment(token: string, pageId: string, network: 'facebook' | 'instagram', commentId: string, message: string) {
      const pt = await pageToken(token, pageId);
      const d = await post(network === 'facebook' ? `${commentId}/comments` : `${commentId}/replies`, pt, { message });
      return { id: String(d.id ?? '') };
    },
    /** A Page's followers and recent posts with reactions, comments and shares. The Page token is
     *  fetched for this request only and never stored. */
    async pageReport(token: string, pageId: string) {
      const pages = await all('me/accounts', token, { fields: 'id,access_token' });
      const page = pages.find((x: { id: string }) => x.id === pageId);
      if (!page?.access_token) throw new MetaError(403, 'This Meta login no longer manages that Page. Reconnect with a Page admin.');
      const pt = page.access_token as string;
      const [info, posts] = await Promise.all([
        get(pageId, pt, { fields: 'name,followers_count,fan_count,link' }),
        get(`${pageId}/posts`, pt, { fields: 'message,created_time,permalink_url,shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)', limit: '25' }),
      ]);
      const rows = (posts.data ?? []).map((x: any) => {
        const reactions = Number(x.reactions?.summary?.total_count ?? 0), comments = Number(x.comments?.summary?.total_count ?? 0), shares = Number(x.shares?.count ?? 0);
        return { created: x.created_time as string, text: String(x.message ?? '').slice(0, 140), link: x.permalink_url as string | undefined,
                 reactions, comments, shares, engagement: reactions + comments + shares };
      });
      const since = Date.now() - 28 * 86400000;
      const recent = rows.filter((r: { created: string }) => Date.parse(r.created) >= since);
      return {
        page: info.name as string, link: info.link as string | undefined,
        followers: Number(info.followers_count ?? info.fan_count ?? 0),
        posts28: recent.length,
        engagement28: recent.reduce((a: number, r: { engagement: number }) => a + r.engagement, 0),
        posts: rows,
      };
    },
    // ---- Paid media builder (writes). Everything is created PAUSED, then switched on by setStatus. ----
    async createCampaign(token: string, adAccountId: string, c: { name: string; objective: string; specialCategory: string }) {
      const d = await post(`${adAccountId}/campaigns`, token, { name: c.name, objective: OBJECTIVES[c.objective].objective, status: 'PAUSED',
        special_ad_categories: JSON.stringify(c.specialCategory === 'none' ? [] : [c.specialCategory.toUpperCase()]),
        is_adset_budget_sharing_enabled: 'false' });
      return String(d.id);
    },
    async createAdSet(token: string, adAccountId: string, a: { name: string; campaignId: string; objective: string; dailyBudget: number; countries: string[];
      ageMin: number; ageMax: number; start?: string | null; end?: string | null; pageId: string }) {
      const o = OBJECTIVES[a.objective];
      const params: Record<string, string> = { name: a.name, campaign_id: a.campaignId, status: 'ACTIVE',
        daily_budget: String(Math.round(a.dailyBudget * 100)), billing_event: 'IMPRESSIONS', optimization_goal: o.goal,
        bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
        targeting: JSON.stringify({ geo_locations: { countries: a.countries }, age_min: a.ageMin, age_max: a.ageMax }) };
      if (o.goal === 'POST_ENGAGEMENT') params.promoted_object = JSON.stringify({ page_id: a.pageId });
      if (a.start) params.start_time = new Date(`${a.start}T00:00:00Z`).toISOString();
      if (a.end) params.end_time = new Date(`${a.end}T23:59:00Z`).toISOString();
      return String((await post(`${adAccountId}/adsets`, token, params)).id);
    },
    async createCreative(token: string, adAccountId: string, c: { name: string; pageId: string; link: string; message: string; headline: string; image?: string; cta: string }) {
      const link: Record<string, unknown> = { link: c.link, message: c.message, name: c.headline, call_to_action: { type: c.cta, value: { link: c.link } } };
      if (c.image) link.picture = c.image;
      return String((await post(`${adAccountId}/adcreatives`, token, { name: c.name, object_story_spec: JSON.stringify({ page_id: c.pageId, link_data: link }) })).id);
    },
    async createAd(token: string, adAccountId: string, a: { name: string; adSetId: string; creativeId: string }) {
      return String((await post(`${adAccountId}/ads`, token, { name: a.name, adset_id: a.adSetId, creative: JSON.stringify({ creative_id: a.creativeId }), status: 'ACTIVE' })).id);
    },
    /** Switches a campaign (and so everything under it) on or off. */
    async setStatus(token: string, campaignId: string, on: boolean) { await post(campaignId, token, { status: on ? 'ACTIVE' : 'PAUSED' }); },
    async setDailyBudget(token: string, adSetId: string, amount: number) { await post(adSetId, token, { daily_budget: String(Math.round(amount * 100)) }); },

    /** Spend and results for an ad account: weekly spend, totals and top campaigns. */
    async adReport(token: string, adAccountId: string, since: string, until: string, prevSince: string, prevUntil: string) {
      const fields = 'spend,impressions,clicks,actions,action_values,purchase_roas,account_currency';
      const [weekly, total, prev, campaigns] = await Promise.all([
        get(`${adAccountId}/insights`, token, { fields: 'spend,date_start,date_stop', time_range: JSON.stringify({ since, until }), time_increment: '7' }),
        get(`${adAccountId}/insights`, token, { fields, time_range: JSON.stringify({ since: addDays(until, -27), until }) }),
        get(`${adAccountId}/insights`, token, { fields: 'spend', time_range: JSON.stringify({ since: prevSince, until: prevUntil }) }),
        get(`${adAccountId}/insights`, token, { level: 'campaign', fields: 'campaign_id,campaign_name,spend,clicks,actions,purchase_roas', time_range: JSON.stringify({ since: addDays(until, -27), until }), sort: 'spend_descending', limit: '10' }),
      ]);
      const t = total.data?.[0] ?? {};
      const spend = Number(t.spend ?? 0);
      const purchaseValue = actionTotal(t.action_values, PURCHASE_TYPES);
      return {
        currency: t.account_currency ?? null,
        weeks: (weekly.data ?? []).map((w: { date_start: string; date_stop: string; spend: string }) => ({ weekEnding: w.date_stop, spend: Number(w.spend ?? 0) })),
        totals: { spend, spendPrev: Number(prev.data?.[0]?.spend ?? 0), impressions: Number(t.impressions ?? 0), clicks: Number(t.clicks ?? 0),
          leads: actionTotal(t.actions, LEAD_TYPES), purchases: actionTotal(t.actions, PURCHASE_TYPES), purchaseValue,
          roas: spend > 0 && purchaseValue > 0 ? purchaseValue / spend : null },
        campaigns: (campaigns.data ?? []).map((c: { campaign_id?: string; campaign_name: string; spend: string; clicks: string; actions?: { action_type: string; value: string }[] }) =>
          ({ ...(c.campaign_id ? { id: c.campaign_id } : {}), name: c.campaign_name, spend: Number(c.spend ?? 0), clicks: Number(c.clicks ?? 0), leads: actionTotal(c.actions, LEAD_TYPES) })),
      };
    },
    /** Ad-level reach for the last 7 days and the 7 before, to spot tired creatives (see adFatigue). */
    async adFatigueData(token: string, adAccountId: string, until: string) {
      const fields = 'ad_id,ad_name,campaign_name,impressions,frequency,ctr,spend';
      const [cur, prev] = await Promise.all([
        get(`${adAccountId}/insights`, token, { level: 'ad', fields, time_range: JSON.stringify({ since: addDays(until, -6), until }), sort: 'spend_descending', limit: '50' }),
        get(`${adAccountId}/insights`, token, { level: 'ad', fields, time_range: JSON.stringify({ since: addDays(until, -13), until: addDays(until, -7) }), limit: '200' }),
      ]);
      const rows = (x: any): AdWeek[] => (x.data ?? []).map((r: any) => ({ id: String(r.ad_id ?? ''), name: String(r.ad_name ?? ''), campaign: String(r.campaign_name ?? ''),
        impressions: Number(r.impressions ?? 0), frequency: Number(r.frequency ?? 0), ctr: Number(r.ctr ?? 0), spend: Number(r.spend ?? 0) }));
      return { since: addDays(until, -6), until, ads: adFatigue(rows(cur), rows(prev)) };
    },
  };
}
/** The builder's goals and what Meta calls them (ODAX objectives, v25). */
export const OBJECTIVES: Record<string, { objective: string; goal: string; label: string }> = {
  traffic: { objective: 'OUTCOME_TRAFFIC', goal: 'LINK_CLICKS', label: 'Website visits' },
  awareness: { objective: 'OUTCOME_AWARENESS', goal: 'REACH', label: 'Reach and awareness' },
  engagement: { objective: 'OUTCOME_ENGAGEMENT', goal: 'POST_ENGAGEMENT', label: 'Post engagement' },
};
export interface AdWeek { id: string; name: string; campaign: string; impressions: number; frequency: number; ctr: number; spend: number }
/** Ads showing fatigue this week: people have seen them 3+ times on average and the click rate fell by a quarter or more
 *  against the week before, or the average reaches 5 views whatever the click rate. Ads under 1,000 views are too small to judge. */
export function adFatigue(cur: AdWeek[], prev: AdWeek[]) {
  const before = new Map(prev.map(p => [p.id, p]));
  const out: (AdWeek & { ctrPrev: number | null; ctrChange: number | null; reason: string })[] = [];
  for (const a of cur) {
    if (a.impressions < 1000) continue;
    const p = before.get(a.id), ctrPrev = p && p.impressions >= 500 ? p.ctr : null;
    const ctrChange = ctrPrev ? Math.round((a.ctr - ctrPrev) / ctrPrev * 100) : null;
    let reason = '';
    if (a.frequency >= 3 && ctrChange != null && ctrChange <= -25) reason = `Seen ${a.frequency.toFixed(1)} times each; clicks down ${-ctrChange}%`;
    else if (a.frequency >= 5) reason = `Seen ${a.frequency.toFixed(1)} times each`;
    if (reason) out.push({ ...a, ctrPrev, ctrChange, reason });
  }
  return out.sort((x, y) => y.spend - x.spend);
}
function addDays(day: string, n: number): string { return new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10); }
export type Meta = ReturnType<typeof createMeta>;
