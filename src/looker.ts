import { BRAND } from './brand.ts';
// Looker Studio connector data (Ahrefs parity): flat tables for dashboards, read with an Ordix API key (041) through
//   GET /v1/looker/datasets                       the datasets and their fields
//   GET /v1/looker/data/<dataset>/<client id>     { dataset, fields, rows } for one client
// Each dataset is a slice of what the app already answers (the same GET, as the key's person), flattened into rows.
// The Apps Script connector that Looker Studio runs is in connectors/looker-studio/.
type Field = { name: string; label: string; dataType: 'STRING' | 'NUMBER' | 'BOOLEAN'; semanticType?: 'YEAR_MONTH_DAY' | 'URL' | 'PERCENT'; concept: 'DIMENSION' | 'METRIC'; pick: (r: any) => unknown };
type Dataset = { label: string; about: string; path: string; rows: (d: any) => any[]; fields: Field[] };

const dim = (name: string, label: string, pick: (r: any) => unknown, semanticType?: Field['semanticType']): Field => ({ name, label, dataType: 'STRING', concept: 'DIMENSION', pick, ...(semanticType ? { semanticType } : {}) });
const met = (name: string, label: string, pick: (r: any) => unknown, semanticType?: Field['semanticType']): Field => ({ name, label, dataType: 'NUMBER', concept: 'METRIC', pick, ...(semanticType ? { semanticType } : {}) });
const ymd = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10).replace(/-/g, '') : null;
const arr = (v: unknown) => Array.isArray(v) ? v : [];

export const DATASETS: Record<string, Dataset> = {
  search_weekly: { label: 'Search Console by week', about: 'Clicks and impressions for the last 12 weeks', path: 'seo', rows: d => arr(d.weeks),
    fields: [dim('week_ending', 'Week ending', r => ymd(r.weekEnding), 'YEAR_MONTH_DAY'), met('clicks', 'Clicks', r => r.clicks), met('impressions', 'Impressions', r => r.impressions)] },
  search_queries: { label: 'Top search queries', about: 'Top queries for the last 28 days', path: 'seo', rows: d => arr(d.queries),
    fields: [dim('query', 'Query', r => r.query), met('clicks', 'Clicks', r => r.clicks), met('impressions', 'Impressions', r => r.impressions), met('position', 'Average position', r => r.position)] },
  search_pages: { label: 'Top search pages', about: 'Top pages from Search Console for the last 28 days', path: 'seo', rows: d => arr(d.pages),
    fields: [dim('page', 'Page', r => r.page, 'URL'), met('clicks', 'Clicks', r => r.clicks), met('impressions', 'Impressions', r => r.impressions), met('position', 'Average position', r => r.position)] },
  tracked_keywords: { label: 'Tracked keywords', about: 'Daily rank tracking: latest position, a week ago and best', path: 'keywords', rows: d => arr(d.tracked).filter((t: any) => t.active),
    fields: [dim('keyword', 'Keyword', r => r.keyword), dim('location', 'Location', r => r.location), dim('device', 'Device', r => r.device), dim('url', 'Ranking page', r => r.url, 'URL'),
      dim('checked_on', 'Checked on', r => ymd(r.checkedOn), 'YEAR_MONTH_DAY'), met('position', 'Position', r => r.position), met('week_ago', 'Position a week ago', r => r.weekAgo),
      met('best', 'Best position', r => r.best), met('volume', 'Searches a month', r => r.volume), met('difficulty', 'Difficulty', r => r.difficulty)] },
  site_health: { label: 'Site health history', about: 'Score and issues found by each site audit', path: 'site', rows: d => arr(d.history),
    fields: [dim('audited_on', 'Audited on', r => ymd(r.at), 'YEAR_MONTH_DAY'), met('score', 'Score', r => r.score), met('pages', 'Pages', r => r.pages),
      met('high', 'High issues', r => r.counts?.high), met('medium', 'Medium issues', r => r.counts?.medium), met('low', 'Low issues', r => r.counts?.low)] },
  traffic_channels: { label: 'Traffic by channel (GA4)', about: 'Sessions by channel, last 28 days and the 28 before', path: 'traffic-sources', rows: d => arr(d.channels),
    fields: [dim('channel', 'Channel', r => r.channel), met('sessions', 'Sessions', r => r.sessions), met('sessions_prev', 'Sessions (28 days before)', r => r.sessionsPrev),
      met('engaged', 'Engaged sessions', r => r.engaged), met('key_events', 'Key events', r => r.keyEvents)] },
  traffic_weekly: { label: 'Sessions by week (GA4)', about: 'Sessions for the last 12 weeks', path: 'traffic-sources', rows: d => arr(d.weeks),
    fields: [dim('week', 'Week', r => ymd(r.week) ?? r.week), met('sessions', 'Sessions', r => r.total)] },
  ai_referrals: { label: 'Visits from AI assistants (GA4)', about: 'Sessions from ChatGPT, Perplexity, Gemini, Claude and others', path: 'traffic-sources', rows: d => arr(d.ai),
    fields: [dim('assistant', 'Assistant', r => r.source), met('sessions', 'Sessions', r => r.sessions), met('sessions_prev', 'Sessions (28 days before)', r => r.sessionsPrev), met('key_events', 'Key events', r => r.keyEvents)] },
  web_daily: { label: 'Web analytics by day', about: BRAND + '’s own script: visitors and page views, last 30 days', path: 'web-analytics', rows: d => arr(d.days),
    fields: [dim('date', 'Date', r => ymd(r.day), 'YEAR_MONTH_DAY'), met('visitors', 'Visitors', r => r.visitors), met('pageviews', 'Page views', r => r.pageviews)] },
  web_pages: { label: 'Web analytics top pages', about: 'Top pages from ' + BRAND + '’s own script, last 30 days', path: 'web-analytics', rows: d => arr(d.pages),
    fields: [dim('path', 'Page', r => r.path), met('pageviews', 'Page views', r => r.pageviews), met('visitors', 'Visitors', r => r.visitors)] },
  web_channels: { label: 'Web analytics channels', about: 'Visitors by channel (incl. AI assistants), last 30 days and the 30 before', path: 'web-analytics', rows: d => arr(d.channels),
    fields: [dim('channel', 'Channel', r => r.channel), met('visitors', 'Visitors', r => r.visitors), met('visitors_prev', 'Visitors (30 days before)', r => r.visitorsPrev)] },
  gbp_reviews: { label: 'Google reviews', about: 'The newest 50 Business Profile reviews', path: 'gbp', rows: d => arr(d.reviews),
    fields: [dim('reviewed_on', 'Reviewed on', r => ymd(r.at), 'YEAR_MONTH_DAY'), dim('reviewer', 'Reviewer', r => r.reviewer), dim('comment', 'Review', r => r.comment),
      { name: 'replied', label: 'Replied', dataType: 'BOOLEAN', concept: 'DIMENSION', pick: r => !!r.reply }, met('rating', 'Stars', r => r.rating)] },
};

/** The datasets and their fields, for the connector's config and schema. */
export function datasets() {
  return Object.entries(DATASETS).map(([id, d]) => ({ id, label: d.label, about: d.about,
    fields: d.fields.map(f => ({ name: f.name, label: f.label, dataType: f.dataType, concept: f.concept, ...(f.semanticType ? { semanticType: f.semanticType } : {}) })) }));
}

/** One dataset's rows for one client, from the app's own answer (`get` runs as the key's person). */
export async function data(id: string, clientId: string, get: (path: string) => Promise<unknown>) {
  const ds = DATASETS[id];
  if (!ds) return null;
  const d = await get(`/api/clients/${clientId}/${ds.path}`) as Record<string, any>;
  const rows = ds.rows(d ?? {}).map(r => ds.fields.map(f => {
    const v = f.pick(r);
    if (v === undefined || v === null || v === '') return null;
    if (f.dataType === 'NUMBER') { const n = Number(v); return Number.isFinite(n) ? n : null; }
    if (f.dataType === 'BOOLEAN') return !!v;
    return String(v);
  }));
  const note = d?.error ? String(d.error) : d && d.connected === false ? 'Not connected for this client' : null;
  return { dataset: id, fields: ds.fields.map(f => f.name), rows, ...(note ? { note } : {}) };
}
