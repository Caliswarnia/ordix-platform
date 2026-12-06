// Backlinks: finds places a client could earn a link, grades each one, and tracks outreach by hand.
// Sources: a vetted catalog (directories and associations, by industry), sites AI answers cite for the
// client's questions, and CSV exports the agency imports (competitor links from any SEO tool, or the
// client's own linking sites from Search Console). Ordix never buys links or sends email.
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { hostOf } from './aisearch.ts';

type Member = SignedIn & { workspace: Workspace };
export type Quality = 'high' | 'medium' | 'low' | 'avoid';
export type Kind = 'directory' | 'association' | 'citation_source' | 'competitor_link' | 'local' | 'industry' | 'media' | 'other';
interface Entry { domain: string; name: string; kind: Kind; url?: string; industries?: string[]; note: string }

/** Vetted places most businesses should be listed; industry entries apply when the client's industry matches. */
export const CATALOG: Entry[] = [
  { domain: 'bbb.org', name: 'Better Business Bureau', kind: 'directory', url: 'https://www.bbb.org/get-accredited', note: 'Trusted business directory; profile links back' },
  { domain: 'business.google.com', name: 'Google Business Profile', kind: 'local', url: 'https://business.google.com', note: 'Drives local results and maps' },
  { domain: 'bingplaces.com', name: 'Bing Places', kind: 'local', url: 'https://www.bingplaces.com', note: 'Feeds Bing, Copilot and ChatGPT local answers' },
  { domain: 'businessconnect.apple.com', name: 'Apple Business Connect', kind: 'local', url: 'https://businessconnect.apple.com', note: 'Apple Maps and Siri' },
  { domain: 'linkedin.com', name: 'LinkedIn company page', kind: 'directory', url: 'https://www.linkedin.com/company/setup/new/', note: 'Company profile with website link' },
  { domain: 'clutch.co', name: 'Clutch', kind: 'directory', url: 'https://clutch.co/get-listed', note: 'B2B vendor directory with reviews' },
  { domain: 'crunchbase.com', name: 'Crunchbase', kind: 'directory', url: 'https://www.crunchbase.com', note: 'Company profile often cited by AI tools' },
  { domain: 'uschamber.com', name: 'Local chamber of commerce', kind: 'local', note: 'Join the chamber in each city you serve; member directories link out' },
  { domain: 'americanstaffing.net', name: 'American Staffing Association', kind: 'association', industries: ['staffing'], url: 'https://americanstaffing.net/membership/', note: 'Industry association member directory' },
  { domain: 'clearlyrated.com', name: 'ClearlyRated', kind: 'industry', industries: ['staffing'], url: 'https://www.clearlyrated.com', note: 'Staffing reviews and Best of Staffing awards' },
  { domain: 'shrm.org', name: 'SHRM Vendor Directory', kind: 'industry', industries: ['staffing', 'hr'], url: 'https://vendordirectory.shrm.org', note: 'HR buyers search vendors here' },
  { domain: 'staffingindustry.com', name: 'Staffing Industry Analysts', kind: 'media', industries: ['staffing'], url: 'https://www.staffingindustry.com', note: 'Industry news; pitch data and expert comment' },
  { domain: 'nahc.org', name: 'National Association for Home Care & Hospice', kind: 'association', industries: ['healthcare', 'home health'], url: 'https://www.nahc.org', note: 'Home health association' },
  { domain: 'legitscript.com', name: 'LegitScript certification', kind: 'industry', industries: ['telehealth', 'pharmacy'], url: 'https://www.legitscript.com', note: 'Certified sites are listed; required for health ads' },
];

// Sites AI answers cite that aren't realistic link sources (or are redirect hosts).
const NOT_LINKABLE = /(^|\.)(wikipedia\.org|reddit\.com|youtube\.com|google\.com|googleusercontent\.com|amazon\.com|x\.com|twitter\.com|instagram\.com|facebook\.com|quora\.com|tiktok\.com)$/;
const SPAM_TLD = /\.(xyz|top|click|loan|win|bid|gq|ml|cf|tk|work|link|review|buzz|rest|icu)$/;
const SPAM_WORDS = /(backlink|linkbuild|link-build|guest-?post|pbn|seo-?(directory|links|boost)|free-?directory|article-?directory|links?-?for-?sale|buy-?links|rank-?boost)/;
const OFF_TOPIC = /(casino|poker|betting|loan|payday|crypto|forex|cbd|vape|escort|replica|pills)/;

/** Grades a linking site and says why. */
export function grade(domain: string, ctx: { industryWords: string[]; citedTimes?: number; competitorCount?: number; catalog?: boolean }): { quality: Quality; reasons: string[] } {
  const d = domain.toLowerCase();
  const avoid: string[] = [];
  if (SPAM_TLD.test(d)) avoid.push('Top-level domain mostly used by spam sites');
  if (SPAM_WORDS.test(d)) avoid.push('Looks like a link-selling or SEO directory site');
  if (OFF_TOPIC.test(d)) avoid.push('Off-topic industry often tied to link schemes');
  if ((d.match(/-/g) ?? []).length >= 3 || /\d{3,}/.test(d)) avoid.push('Domain pattern common in private blog networks');
  if (avoid.length) return { quality: 'avoid', reasons: avoid };
  const why: string[] = [];
  let score = 0;
  if (/\.(gov|edu)$/.test(d) || /\.gov\.[a-z]{2}$/.test(d)) { score += 3; why.push('Government or education site'); }
  if (ctx.catalog) { score += 2; why.push('Vetted directory or association'); }
  if ((ctx.citedTimes ?? 0) >= 2) { score += 2; why.push(`Cited ${ctx.citedTimes} times in AI answers to the client’s buyer questions`); }
  else if ((ctx.citedTimes ?? 0) === 1) { score += 1; why.push('Cited in an AI answer to a buyer question'); }
  if ((ctx.competitorCount ?? 0) >= 2) { score += 2; why.push(`Links to ${ctx.competitorCount} competitors`); }
  else if ((ctx.competitorCount ?? 0) === 1) { score += 1; why.push('Links to a competitor'); }
  if (ctx.industryWords.some(w => w.length > 3 && d.includes(w))) { score += 1; why.push('Same industry'); }
  if (!why.length) why.push('No signals yet; check the site before reaching out');
  return { quality: score >= 3 ? 'high' : score >= 1 ? 'medium' : 'low', reasons: why };
}

/** Domains from a CSV export (first column that looks like a URL or domain in each row). */
export function domainsFromCsv(csv: string): { domain: string; url: string }[] {
  const out = new Map<string, string>();
  for (const line of csv.split(/\r?\n/).slice(0, 20000)) {
    for (const cell of line.split(/[,\t;]/).map(c => c.replace(/^["']|["']$/g, '').trim())) {
      const url = /^https?:\/\//i.test(cell) ? cell : /^[a-z0-9.-]+\.[a-z]{2,}(\/.*)?$/i.test(cell) ? `https://${cell}` : '';
      const d = url && hostOf(url);
      if (d && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) { if (!out.has(d)) out.set(d, url); break; }
    }
  }
  return [...out].slice(0, 1000).map(([domain, url]) => ({ domain, url }));
}

export function outreachDraft(o: { client: string; website: string; site: string; kind: Kind; services: string[] }): string {
  const what = o.services.slice(0, 2).join(' and ') || 'our services';
  const ask = o.kind === 'directory' || o.kind === 'local' || o.kind === 'association' || o.kind === 'industry'
    ? `We'd like to be listed in your directory. Here are our details:\n\n${o.client}\n${o.website}\n`
    : `If it's useful for your readers, we'd be glad to share data or an expert quote on ${what}, or to be considered for a mention where it fits.\n`;
  return `Subject: ${o.client} – ${o.kind === 'media' || o.kind === 'citation_source' ? 'expert source for your coverage' : 'listing request'}\n\nHi,\n\nI'm reaching out from ${o.client} (${o.website}), which provides ${what}.\n\n${ask}\nThank you,\n[Your name]\n[Your title], ${o.client}`;
}

export function createBacklinks(o: { db: DbConfig }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: string) => {
    const r = as<{ reach: boolean; can: boolean }>(m, `SELECT json_build_object('reach', can_reach_client(:'c'::uuid), 'can', current_can('backlinks', :'l'));`, { c: clientId, l: lvl });
    if (!r.reach) throw new AuthError(404, 'Client not found');
    if (!r.can) throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include this area for this client' : 'Your role doesn’t allow changes here');
  };
  const context = (clientId: string) => q<{ name: string; domain: string | null; industry: string; services: string[]; competitors: string[]; cited: Record<string, number> }>(`
    SELECT json_build_object('name', c.name, 'domain', c.domain,
      'industry', coalesce(p.industry, ''), 'services', coalesce(p.services, '{}'),
      'competitors', (SELECT coalesce(json_agg(domain), '[]') FROM client_competitors WHERE client_id = c.id AND status = 'confirmed'),
      'cited', (SELECT coalesce(json_object_agg(h, n), '{}') FROM (SELECT s ->> 'host' AS h, count(*) AS n FROM ai_checks x, jsonb_array_elements(x.sources) s
                 WHERE x.client_id = c.id AND NOT (s ->> 'own')::boolean GROUP BY 1) t))
    FROM clients c LEFT JOIN client_profiles p ON p.client_id = c.id WHERE c.id = :'c'::uuid;`, { c: clientId });
  const industryWords = (c: { industry: string; services: string[] }) => [c.industry, ...c.services].join(' ').toLowerCase().split(/[^a-z]+/).filter(w => w.length > 3);

  function insert(m: Member, clientId: string, rows: object[]): number {
    // psql takes values as command-line arguments (about 128 KB each), so large imports go in chunks.
    if (rows.length > 150) { let n = 0; for (let i = 0; i < rows.length; i += 150) n += insert(m, clientId, rows.slice(i, i + 150)); return n; }
    return as<number>(m, `WITH ins AS (INSERT INTO backlink_opportunities (agency_id, client_id, domain, url, name, kind, quality, reasons, source, competitors)
        SELECT c.agency_id, c.id, r->>'domain', nullif(r->>'url', ''), r->>'name', r->>'kind', r->>'quality',
               ARRAY(SELECT jsonb_array_elements_text(r->'reasons')), r->>'source', ARRAY(SELECT jsonb_array_elements_text(coalesce(r->'competitors', '[]')))
        FROM clients c, jsonb_array_elements(:'rows'::jsonb) r WHERE c.id = :'c'::uuid
        ON CONFLICT (client_id, domain) DO NOTHING RETURNING 1) SELECT count(*) FROM ins;`, { c: clientId, rows: JSON.stringify(rows) });
  }

  /** Adds catalog entries for the client's industry and sites AI answers cite. */
  function discover(m: Member, clientId: string): number {
    need(m, clientId, 'edit');
    const c = context(clientId);
    const iw = industryWords(c), own = (c.domain ?? '').toLowerCase();
    const rows: object[] = [];
    for (const e of CATALOG) {
      if (e.industries && !e.industries.some(i => iw.some(w => i.includes(w) || w.includes(i.split(' ')[0])))) continue;
      const g = grade(e.domain, { industryWords: iw, catalog: true, citedTimes: c.cited[e.domain] ?? 0 });
      rows.push({ domain: e.domain, url: e.url ?? '', name: e.name, kind: e.kind, source: 'catalog', quality: g.quality, reasons: [e.note, ...g.reasons] });
    }
    for (const [d, n] of Object.entries(c.cited)) {
      if (!d || d === own || NOT_LINKABLE.test(d) || c.competitors.includes(d) || CATALOG.some(e => e.domain === d)) continue;
      const g = grade(d, { industryWords: iw, citedTimes: n });
      rows.push({ domain: d, url: `https://${d}`, name: d, kind: 'citation_source', source: 'ai_search', quality: g.quality, reasons: g.reasons });
    }
    return rows.length ? insert(m, clientId, rows) : 0;
  }

  /** Imports linking sites from a CSV export: a competitor's links (opportunities) or the client's own (marked won). */
  function importCsv(m: Member, clientId: string, csv: string, of: 'competitor' | 'client', competitor: string): number {
    need(m, clientId, 'edit');
    const c = context(clientId);
    const list = domainsFromCsv(csv).filter(x => x.domain !== (c.domain ?? '') && !c.competitors.includes(x.domain));
    if (!list.length) throw new AuthError(400, 'No websites found in that file');
    const iw = industryWords(c);
    const rows = list.map(x => {
      const g = grade(x.domain, { industryWords: iw, citedTimes: c.cited[x.domain] ?? 0, competitorCount: of === 'competitor' ? 1 : 0 });
      return { domain: x.domain, url: x.url, name: x.domain, kind: of === 'competitor' ? 'competitor_link' : 'other', source: 'import', quality: g.quality,
               reasons: of === 'client' ? ['Already links to the client', ...g.reasons] : g.reasons, competitors: of === 'competitor' && competitor ? [competitor] : [] };
    });
    const added = insert(m, clientId, rows);
    if (of === 'competitor' && competitor)
      as(m, `SELECT backlink_note_competitor(:'c'::uuid, :'comp', :'d'::jsonb); SELECT 'null'::json;`, { c: clientId, comp: competitor, d: JSON.stringify(list.map(x => x.domain)) });
    if (of === 'client')
      as(m, `UPDATE backlink_opportunities SET status = 'won', updated_at = now() WHERE client_id = :'c'::uuid AND domain IN (SELECT jsonb_array_elements_text(:'d'::jsonb)) AND status = 'new' AND quality <> 'avoid'; SELECT 'null'::json;`,
        { c: clientId, d: JSON.stringify(list.map(x => x.domain)) });
    return added;
  }

  function add(m: Member, clientId: string, url: string, kind: Kind): void {
    need(m, clientId, 'edit');
    const d = hostOf(/^https?:\/\//i.test(url) ? url : `https://${url}`);
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) throw new AuthError(400, 'Enter a website, like example.com');
    const c = context(clientId);
    const g = grade(d, { industryWords: industryWords(c), citedTimes: c.cited[d] ?? 0 });
    if (!insert(m, clientId, [{ domain: d, url: /^https?:\/\//i.test(url) ? url : `https://${url}`, name: d, kind, source: 'agency', quality: g.quality, reasons: g.reasons }]))
      throw new AuthError(409, 'That site is already on the list');
  }

  function list(m: Member, clientId: string) {
    need(m, clientId, 'view');
    return as(m, `SELECT coalesce(json_agg(json_build_object('id', id, 'domain', domain, 'url', url, 'name', name, 'kind', kind, 'quality', quality, 'reasons', reasons,
        'source', source, 'competitors', competitors, 'status', status, 'contact', contact, 'draft', draft, 'updatedAt', updated_at)
        ORDER BY array_position(ARRAY['high','medium','low','avoid'], quality), status = 'won', name), '[]')
      FROM backlink_opportunities WHERE client_id = :'c'::uuid;`, { c: clientId });
  }

  /** Updates outreach (status, contact) and logs it; "draft" builds the outreach email text. Never sends. */
  function update(m: Member, id: string, p: { status?: string; contact?: string; note?: string; draft?: boolean }) {
    const row = as<{ clientId: string; domain: string; kind: Kind } | null>(m, `SELECT json_build_object('clientId', client_id, 'domain', domain, 'kind', kind) FROM backlink_opportunities WHERE id = :'i'::uuid;`, { i: id });
    if (!row) throw new AuthError(404, 'Not found');
    need(m, row.clientId, 'edit');
    let draft = '';
    if (p.draft) {
      const c = context(row.clientId);
      draft = outreachDraft({ client: c.name, website: c.domain ? `https://${c.domain}` : '', site: row.domain, kind: row.kind, services: c.services });
    }
    const status = p.status ?? (p.draft ? 'drafting' : '');
    if (status && !['new', 'drafting', 'contacted', 'replied', 'won', 'lost', 'skipped'].includes(status)) throw new AuthError(400, 'Unknown status');
    try {
      as(m, `UPDATE backlink_opportunities SET status = coalesce(nullif(:'s', ''), status), contact = coalesce(nullif(:'ct', ''), contact),
               draft = coalesce(nullif(:'d', ''), draft), updated_at = now() WHERE id = :'i'::uuid;
             INSERT INTO backlink_events (opportunity_id, agency_id, client_id, status, note)
               SELECT id, agency_id, client_id, status, :'n' FROM backlink_opportunities WHERE id = :'i'::uuid AND (:'s' <> '' OR :'n' <> '');
             SELECT 'null'::json;`, { i: id, s: status, ct: (p.contact ?? '').trim().slice(0, 200), d: draft, n: (p.note ?? '').trim().slice(0, 500) });
    } catch (e) {
      const msg = String((e as { stderr?: string }).stderr ?? '').match(/ERROR:\s+(.*)/)?.[1];
      throw new AuthError(409, msg ?? 'That change isn’t allowed');
    }
    return draft ? { draft } : { ok: true };
  }

  /** Backlink gap from market data: sites linking to competitors (not the client) become graded opportunities;
   *  sites already linking to the client are marked won. Returns how many opportunities were added. */
  function importGap(m: Member, clientId: string, gap: { domain: string; competitors: string[]; rank: number }[], clientLinks: string[]): number {
    need(m, clientId, 'edit');
    const c = context(clientId);
    const iw = industryWords(c), own = (c.domain ?? '').toLowerCase();
    const rows = gap.filter(x => x.domain !== own && !NOT_LINKABLE.test(x.domain) && !c.competitors.includes(x.domain) && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(x.domain)).map(x => {
      const g = grade(x.domain, { industryWords: iw, citedTimes: c.cited[x.domain] ?? 0, competitorCount: x.competitors.length });
      return { domain: x.domain, url: `https://${x.domain}`, name: x.domain, kind: 'competitor_link', source: 'market_data', quality: g.quality,
        reasons: [`Links to ${x.competitors.length === 1 ? x.competitors[0] : `${x.competitors.length} competitors`}, not to the client`, `Authority ${x.rank} of 1000 (DataForSEO rank)`, ...g.reasons],
        competitors: x.competitors };
    });
    const added = rows.length ? insert(m, clientId, rows) : 0;
    if (clientLinks.length)
      as(m, `UPDATE backlink_opportunities SET status = 'won', updated_at = now() WHERE client_id = :'c'::uuid AND domain IN (SELECT jsonb_array_elements_text(:'d'::jsonb)) AND status = 'new' AND quality <> 'avoid'; SELECT 'null'::json;`,
        { c: clientId, d: JSON.stringify(clientLinks) });
    return added;
  }

  return { discover, importCsv, add, list, update, importGap };
}
export type Backlinks = ReturnType<typeof createBacklinks>;
