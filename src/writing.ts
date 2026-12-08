// Writing help (026): topic research, an SEO writing assistant and on-page checks.
//   - topic research (SEO edit): Google's top 10 for a keyword and location from the agency's DataForSEO account:
//     titles, descriptions, the questions people ask, related searches and the terms the top results use;
//     reused for 3 days, at most 30 new a day per client, each recorded with its cost;
//   - writing assistant (SEO edit): scores a draft (title, meta description, text) for a keyword: keyword placement,
//     lengths, readability (Flesch), related terms from the research, questions covered; works without DataForSEO
//     (no terms then);
//   - on-page check (SEO edit): the same for a live page on the client's own site, plus one H1, image alt text,
//     schema, canonical and noindex. Drafts and pages are read in memory and never stored.
import { query, asMember, type DbConfig } from './db.ts';
import { pullGate } from './budget.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import { dataForSeo, bare } from './marketdata.ts';
import { cleanKeyword, cleanLocation } from './keywords.ts';
import { fetchPage, parsePage, decode, strip, type CrawlOptions } from './crawl.ts';
import { BRAND } from './brand.ts';

type Member = SignedIn & { workspace: Workspace };
const PER_DAY = 30;
const STOP = new Set(('a an and are as at be by for from has have how i in is it its of on or our that the this to was what when where which who why will with you your ' +
  'can do does more most best top near me vs not all new get one any we they their them about into than then so if up out no yes us').split(' '));

export interface Brief {
  keyword: string; location: string;
  results: { rank: number; title: string; url: string; domain: string; description: string }[];
  questions: string[]; related: string[]; terms: string[]; avgTitle: number;
}
export interface Draft { keyword: string; title: string; description: string; h1?: string; headings?: string[]; text: string }
export interface Check { ok: boolean; label: string; detail: string; weight: number }

const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9'\s-]/g, ' ').split(/\s+/).filter(w => /[a-z0-9]/.test(w));

/** The terms the top results share: words and two-word phrases in at least 3 titles or descriptions. */
export function topTerms(texts: string[], keyword: string, max = 25): string[] {
  const kw = new Set(words(keyword));
  const df = new Map<string, number>();
  for (const t of texts) {
    const w = words(t).map(x => x.replace(/^'+|'+$/g, '')).filter(Boolean);
    const seen = new Set<string>();
    for (let i = 0; i < w.length; i++) {
      if (!STOP.has(w[i]) && !kw.has(w[i]) && w[i].length > 2 && !/^\d+$/.test(w[i])) seen.add(w[i]);
      if (i + 1 < w.length && !STOP.has(w[i]) && !STOP.has(w[i + 1]) && !(kw.has(w[i]) && kw.has(w[i + 1]))) seen.add(`${w[i]} ${w[i + 1]}`);
    }
    for (const s of seen) df.set(s, (df.get(s) ?? 0) + 1);
  }
  return [...df.entries()].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1] || b[0].split(' ').length - a[0].split(' ').length || a[0].localeCompare(b[0]))
    .map(([t]) => t).slice(0, max);
}

export function toBrief(keyword: string, location: string, result: any): Brief {
  const items: any[] = result?.items ?? [];
  const results = items.filter(i => i?.type === 'organic').map(i => ({ rank: Number(i.rank_group) || 0, title: decode(String(i.title ?? '')).slice(0, 200),
    url: /^https?:\/\//.test(String(i.url ?? '')) ? String(i.url).slice(0, 500) : '', domain: bare(String(i.domain ?? '')), description: decode(String(i.description ?? '')).slice(0, 400) }))
    .filter(r => r.url).sort((a, b) => a.rank - b.rank).slice(0, 10);
  const questions = [...new Set(items.filter(i => i?.type === 'people_also_ask').flatMap(i => (i.items ?? []).map((q: any) => decode(String(q?.title ?? '')).slice(0, 200))).filter(Boolean))].slice(0, 12);
  const related = [...new Set(items.filter(i => i?.type === 'related_searches').flatMap(i => (i.items ?? []).map((q: unknown) => cleanKeyword(q))).filter(Boolean))].slice(0, 12);
  const terms = topTerms([...results.map(r => `${r.title}. ${r.description}`), ...related], keyword);
  return { keyword, location, results, questions, related, terms, avgTitle: results.length ? Math.round(results.reduce((s, r) => s + r.title.length, 0) / results.length) : 0 };
}

const syllables = (w: string) => { const s = w.toLowerCase().replace(/[^a-z]/g, ''); if (s.length <= 3) return 1;
  return Math.max(1, (s.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '').match(/[aeiouy]{1,2}/g) ?? []).length); };
/** Flesch reading ease (higher is easier; 60-70 is plain English) and the US grade it roughly matches. */
export function readability(text: string): { flesch: number; grade: number; avgSentence: number } {
  const sentences = Math.max(1, (text.match(/[.!?]+(\s|$)/g) ?? []).length), w = words(text);
  if (!w.length) return { flesch: 0, grade: 0, avgSentence: 0 };
  const syl = w.reduce((s, x) => s + syllables(x), 0), wps = w.length / sentences, spw = syl / w.length;
  return { flesch: Math.round(Math.max(0, Math.min(100, 206.835 - 1.015 * wps - 84.6 * spw))), grade: Math.max(0, Math.round(0.39 * wps + 11.8 * spw - 15.59)), avgSentence: Math.round(wps) };
}

/** Scores a draft or page against a keyword (and the research, when there is one). */
export function analyze(d: Draft, brief: Brief | null, page?: { h1Count: number; imagesNoAlt: number; images: number; schemaTypes: string[]; canonical: string; noindex: boolean }) {
  const kw = cleanKeyword(d.keyword), text = d.text.replace(/\s+/g, ' ').trim(), low = ` ${words(text).join(' ')} `;
  const has = (s: string) => ` ${words(s).join(' ')} `.includes(` ${words(kw).join(' ')} `);
  const total = words(text).length, first = words(text).slice(0, 100).join(' ');
  const count = kw ? low.split(` ${words(kw).join(' ')} `).length - 1 : 0;
  const density = total ? Math.round(count * words(kw).length / total * 1000) / 10 : 0;
  const read = readability(text);
  const checks: Check[] = [];
  const add = (ok: boolean, label: string, detail: string, weight = 1) => checks.push({ ok, label, detail, weight });
  add(has(d.title), 'Keyword in the title', has(d.title) ? 'Yes' : `Put “${kw}” in the title, near the start.`, 2);
  add(d.title.length >= 30 && d.title.length <= 60, 'Title length', `${d.title.length} characters (aim for 30 to 60${brief?.avgTitle ? `; the top results average ${brief.avgTitle}` : ''}).`);
  add(d.description.length >= 70 && d.description.length <= 160, 'Meta description length', `${d.description.length} characters (aim for 70 to 160).`);
  add(has(d.description), 'Keyword in the meta description', has(d.description) ? 'Yes' : 'Mention the keyword once; Google bolds it in results.');
  if (d.h1 !== undefined) add(has(d.h1), 'Keyword in the main heading (H1)', d.h1 ? `“${d.h1.slice(0, 80)}”` : 'The page has no H1.');
  add(has(first), 'Keyword in the first 100 words', has(first) ? 'Yes' : 'Say what the page is about early.');
  add(total >= 600, 'Length', `${total} words${total < 300 ? '; thin pages rarely rank' : total < 600 ? '; most pages that rank well cover the topic in 600+ words' : ''}.`, 2);
  add(density >= 0.5 && density <= 3, 'Keyword use', `${count} time${count === 1 ? '' : 's'} (${density}% of words; aim for 0.5% to 3%, written naturally).`);
  add(read.flesch >= 50, 'Readability', `Flesch ${read.flesch} (about grade ${read.grade}); ${read.flesch >= 60 ? 'plain English' : read.flesch >= 50 ? 'fairly easy' : 'hard to read — shorter sentences and simpler words help'}. Average sentence ${read.avgSentence} words.`);
  const terms = (brief?.terms ?? []).map(t => ({ term: t, used: low.includes(` ${t} `) }));
  if (terms.length) { const used = terms.filter(t => t.used).length;
    add(used / terms.length >= 0.5, 'Related terms', `${used} of ${terms.length} terms the top results use (aim for half or more where they fit).`, 2); }
  if (brief?.questions.length) { const qs = brief.questions.filter(q => { const w = words(q).filter(x => !STOP.has(x) && x.length > 2); return w.length && w.filter(x => low.includes(` ${x} `)).length / w.length >= 0.6; });
    add(qs.length >= Math.min(2, brief.questions.length), 'Questions people ask', `${qs.length} of ${brief.questions.length} covered${qs.length < brief.questions.length ? '. Consider a short FAQ section.' : '.'}`); }
  if (page) {
    add(page.h1Count === 1, 'One main heading (H1)', `${page.h1Count} found.`);
    add(page.imagesNoAlt === 0, 'Image alt text', page.images ? `${page.imagesNoAlt} of ${page.images} images have no alt text.` : 'No images.');
    add(page.schemaTypes.length > 0, 'Structured data (schema)', page.schemaTypes.length ? page.schemaTypes.join(', ') : 'None; adding schema helps Google and AI answers understand the page.');
    add(!page.noindex, 'Can be indexed', page.noindex ? 'The page tells search engines not to index it (noindex).' : 'Yes');
    add(Boolean(page.canonical), 'Canonical link', page.canonical || 'None; add one so duplicates don’t compete.');
  }
  const weight = checks.reduce((s, c) => s + c.weight, 0), got = checks.reduce((s, c) => s + (c.ok ? c.weight : 0), 0);
  return { keyword: kw, score: weight ? Math.round(got / weight * 100) : 0, words: total, keywordCount: count, density, readability: read, checks, terms };
}

export function createWriting(o: { db: DbConfig; secrets: SecretStore; fetchFn?: typeof fetch; crawl?: CrawlOptions }) {
  const f = o.fetchFn ?? fetch;
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('seo', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include SEO for this client' : 'Your role doesn’t allow this');
  };
  const info = (clientId: string) => q<{ agencyId: string; domain: string | null }>(`SELECT json_build_object('agencyId', agency_id, 'domain', domain) FROM clients WHERE id = :'c'::uuid;`, { c: clientId });
  const credOf = (agencyId: string) => {
    const ref = q<string | null>(`SELECT to_json(secret_ref) FROM agency_api_keys WHERE agency_id = :'a'::uuid AND provider = 'dataforseo';`, { a: agencyId });
    return ref ? o.secrets.get(ref) : null;
  };
  const record = (actor: string, clientId: string, cost: number, result: object, error: string | null = null) =>
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO market_data_pulls (agency_id, client_id, kind, pulled_by, cost_usd, result, error)
         SELECT agency_id, id, 'serp_brief', :'actor', :'cost'::numeric, :'r'::jsonb, nullif(:'e', '') FROM clients WHERE id = :'c'::uuid;
       SELECT 'null'::json; COMMIT;`, { actor, c: clientId, cost: cost.toFixed(4), r: JSON.stringify(result), e: error ?? '' });
  const cached = (clientId: string, keyword: string, location: string) => q<Brief | null>(`SELECT result FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'serp_brief'
      AND error IS NULL AND result->>'keyword' = :'k' AND result->>'location' = :'l' AND pulled_at > now() - interval '3 days' ORDER BY pulled_at DESC LIMIT 1;`, { c: clientId, k: keyword, l: location });

  /** The research for a keyword: reused for 3 days, else Google's top 10 from DataForSEO (recorded with its cost). */
  async function getBrief(m: Member, clientId: string, keyword: string, location: string, required: boolean): Promise<(Brief & { reused: boolean }) | null> {
    const hit = cached(clientId, keyword, location);
    if (hit) return { ...hit, reused: true };
    const cred = credOf(info(clientId).agencyId);
    if (!cred) { if (required) throw new AuthError(409, 'Add the agency’s DataForSEO API login first (Competitors tab, owner only)'); return null; }
    try {
      pullGate(o.db, clientId, { daily: () => { if (q<number>(`SELECT to_json(count(*)) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'serp_brief' AND error IS NULL AND pulled_at > now() - interval '24 hours';`, { c: clientId }) >= PER_DAY)
        throw new AuthError(429, `That’s ${PER_DAY} topic research pulls for this client today. Try again tomorrow.`); } });
    } catch (e) { if (required) throw e; return null; }
    let cost = 0;
    try {
      const r = await dataForSeo(f, cred, 'POST', '/serp/google/organic/live/advanced', { keyword, location_name: location, language_code: 'en', depth: 10, people_also_ask_click_depth: 1 });
      cost = r.cost;
      const b = toBrief(keyword, location, r.result);
      record(m.email, clientId, cost, b);
      return { ...b, reused: false };
    } catch (e) { if (e instanceof AuthError) { record(m.email, clientId, cost, { keyword, location }, e.message); if (!required) return null; } throw e; }
  }
  const kwOf = (k: string) => { const x = cleanKeyword(k); if (x.length < 2) throw new AuthError(400, 'Enter the keyword the page should rank for'); return x; };

  async function research(m: Member, clientId: string, keyword: string, location: string) {
    need(m, clientId, 'edit');
    return getBrief(m, clientId, kwOf(keyword), cleanLocation(location), true);
  }
  async function check(m: Member, clientId: string, d: Draft & { location?: string }) {
    need(m, clientId, 'edit');
    const keyword = kwOf(d.keyword);
    if (!d.text.trim()) throw new AuthError(400, 'Paste the text to check');
    const brief = await getBrief(m, clientId, keyword, cleanLocation(d.location ?? ''), false);
    return { ...analyze({ ...d, keyword }, brief), research: Boolean(brief) };
  }
  async function checkPage(m: Member, clientId: string, url: string, keywordIn: string, location: string) {
    need(m, clientId, 'edit');
    const keyword = kwOf(keywordIn), domain = info(clientId).domain;
    if (!domain) throw new AuthError(400, 'Add the client’s website first');
    let pg: { url: string; status: number; html: string };
    try { pg = await fetchPage(url.trim(), bare(domain), o.crawl); } catch (e) { throw new AuthError(400, (e as Error).message || BRAND + ' couldn’t read that page'); }
    const facts = parsePage(pg.html, pg.url, pg.status, 0);
    const body = pg.html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<noscript[\s\S]*?<\/noscript>|<nav[\s\S]*?<\/nav>|<header[\s\S]*?<\/header>|<footer[\s\S]*?<\/footer>/gi, ' ');
    const text = strip(body.replace(/<\/(p|h[1-6]|li|div|br|section|article)>/gi, '. '));
    const headings = [...pg.html.matchAll(/<h([23])[^>]*>([\s\S]*?)<\/h\1>/gi)].map(x => strip(x[2]).slice(0, 150)).filter(Boolean).slice(0, 40);
    const brief = await getBrief(m, clientId, keyword, cleanLocation(location), false);
    const out = analyze({ keyword, title: facts.title, description: facts.description, h1: facts.h1, headings, text }, brief,
      { h1Count: (pg.html.match(/<h1[\s>]/gi) ?? []).length, imagesNoAlt: facts.imagesNoAlt, images: facts.images, schemaTypes: facts.schemaTypes, canonical: facts.canonical, noindex: facts.noindex });
    return { ...out, url: pg.url, title: facts.title, description: facts.description, h1: facts.h1, headings, research: Boolean(brief) };
  }
  function overview(m: Member, clientId: string) {
    need(m, clientId, 'view');
    return as<{ edit: boolean; connected: boolean; briefs: (Brief & { at: string; by: string })[]; spentThisMonth: number }>(m, `SELECT json_build_object(
      'edit', current_can('seo', 'edit'),
      'connected', EXISTS (SELECT 1 FROM clients c JOIN agency_api_keys k ON k.agency_id = c.agency_id AND k.provider = 'dataforseo' WHERE c.id = :'c'::uuid),
      'briefs', (SELECT coalesce(json_agg(y.result || jsonb_build_object('at', y.pulled_at, 'by', y.pulled_by) ORDER BY y.pulled_at DESC), '[]') FROM (
        SELECT * FROM (SELECT DISTINCT ON (result->>'keyword', result->>'location') result, pulled_at, pulled_by FROM market_data_pulls
          WHERE client_id = :'c'::uuid AND kind = 'serp_brief' AND error IS NULL ORDER BY result->>'keyword', result->>'location', pulled_at DESC) x
        ORDER BY pulled_at DESC LIMIT 20) y),
      'spentThisMonth', (SELECT coalesce(sum(cost_usd), 0)::float FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = 'serp_brief' AND pulled_at > date_trunc('month', now())));`, { c: clientId });
  }
  return { research, check, checkPage, overview };
}
export type Writing = ReturnType<typeof createWriting>;
