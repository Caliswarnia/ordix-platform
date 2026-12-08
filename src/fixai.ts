// AI-written site fixes (040). For site-health issues waiting for a decision, the client's AI (its own Claude, ChatGPT
// or Gemini key from the AI studio, else the agency's Claude key from Ask Ordix) reads the live page and writes the
// fix: a title (≤60 characters), a meta description (≤155), a main heading, alt text for each image without one,
// business schema (JSON-LD) for the home page, what to add to a thin page, and internal links to add (only to pages
// the audit found). One request per page, at most 15 pages a run; Site health edit runs it (5 runs an hour per
// client), or it runs after every audit when the client's setting says so. Every run is logged with its tokens.
// Auto-approve (Site health approve sets it): chosen kinds of fix are approved as soon as they're queued and written.
// The AI is told never to invent facts; anything it would need to know is left as a [placeholder].
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import { fetchPage, strip, decode, type CrawlOptions } from './crawl.ts';
import { bare } from './marketdata.ts';
import type { AiProvider, StudioAi } from './studio.ts';

type Member = SignedIn & { workspace: Workspace };
type Ai = { provider: AiProvider; model: string; key: string; own: boolean };
/** Which part of the AI's answer each kind of fix uses. */
export const AI_FIELD: Record<string, 'title' | 'description' | 'h1' | 'alt' | 'schema' | 'outline' | 'links'> = {
  title_missing: 'title', title_short: 'title', title_long: 'title', desc_missing: 'description', desc_long: 'description',
  h1_missing: 'h1', img_alt: 'alt', schema_home: 'schema', thin: 'outline', few_links: 'links',
};
export const AUTO_KINDS = ['title_long', 'title_short', 'title_missing', 'desc_long', 'desc_missing', 'img_alt', 'canonical_missing', 'robots_missing'];
const MAX_PAGES = 15, RUNS_PER_HOUR = 5;
const one = (s: unknown, max: number) => typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** The page's facts the AI needs: title, description, H1, main text and the images that have no alt text. */
export function pageFacts(html: string) {
  const attr = (tag: string, name: string) => decode(tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))?.slice(2).find(x => x !== undefined) ?? '');
  const body = html.replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ');
  const imgs = [...html.matchAll(/<img\b[^>]*>/gi)].map(m => m[0]);
  return {
    title: strip(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? ''),
    description: attr(html.match(/<meta\b[^>]*name\s*=\s*["']description["'][^>]*>/i)?.[0] ?? '', 'content'),
    h1: strip(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? ''),
    text: strip(body.match(/<main\b[\s\S]*?<\/main>/i)?.[0] ?? body.match(/<body\b[\s\S]*<\/body>/i)?.[0] ?? body).slice(0, 6000),
    noAlt: [...new Set(imgs.filter(t => !/\salt\s*=\s*["'][^"']+["']/i.test(t)).map(t => attr(t, 'src')).filter(Boolean))].slice(0, 20),
  };
}

/** The JSON object in an AI answer (fenced or not). */
export function parseJson(text: string): Record<string, unknown> | null {
  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  if (s < 0 || e <= s) return null;
  try { const v = JSON.parse(text.slice(s, e + 1)); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
}

/** What the AI wrote for one fix, checked: lengths, only images on the page, only links to pages the audit found. */
export function checkAnswer(key: string, a: Record<string, unknown>, ctx: { noAlt: string[]; pages: string[]; self: string }): Record<string, unknown> | null {
  const f = AI_FIELD[key];
  if (f === 'title') { const t = one(a.title, 200); return t && t.length <= 60 ? { text: t } : null; }
  if (f === 'description') { const t = one(a.description, 400); return t && t.length >= 50 && t.length <= 155 ? { text: t } : null; }
  if (f === 'h1') { const t = one(a.h1, 200); return t && t.length <= 90 ? { text: t } : null; }
  if (f === 'alt') {
    const alt = (Array.isArray(a.alt) ? a.alt : []).map((x: any) => ({ src: one(x?.src, 500), alt: one(x?.alt, 200) }))
      .filter(x => ctx.noAlt.includes(x.src) && x.alt && x.alt.length <= 125);
    return alt.length ? { alt } : null;
  }
  if (f === 'schema') {
    const s = a.schema as any;
    if (!s || typeof s !== 'object' || !String(s['@context'] ?? '').includes('schema.org') || !s['@type']) return null;
    const json = JSON.stringify(s);
    return json.length <= 5000 && !/<\/?script/i.test(json) ? { schema: s } : null;
  }
  if (f === 'outline') { const o = (Array.isArray(a.outline) ? a.outline : []).map(x => one(x, 300)).filter(Boolean).slice(0, 8); return o.length ? { outline: o } : null; }
  if (f === 'links') {
    const links = (Array.isArray(a.links) ? a.links : []).map((x: any) => ({ url: one(x?.url, 500), anchor: one(x?.anchor, 80) }))
      .filter(x => x.anchor && x.url !== ctx.self && ctx.pages.includes(x.url)).slice(0, 5);
    return links.length ? { links } : null;
  }
  return null;
}

const SYSTEM = `You are an expert SEO editor fixing problems on one page of a business's website. Reply with one JSON object only, no commentary.
Rules:
- Write for the business's customers, in the page's own language and voice, specific to what the page is about.
- Never invent facts: no prices, phone numbers, addresses, statistics, reviews, awards, licenses or client names that aren't on the page. If a fact is needed, write a [placeholder] in square brackets.
- Titles at most 60 characters (lead with what the page offers, the place if the page names one, then the brand). Meta descriptions 120–155 characters with a reason to click.
- Only include the keys you are asked for.`;

export function createFixAi(o: { db: DbConfig; ai: StudioAi; aiFor: (clientId: string) => Ai; crawl?: CrawlOptions }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit' | 'approve') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('site', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include site health for this client' : 'Your role doesn’t allow this');
  };
  const running = new Set<string>();

  function settings(clientId: string) {
    return q<{ aiDrafts: boolean; autoApprove: string[] }>(`SELECT json_build_object('aiDrafts', coalesce(s.ai_drafts, false), 'autoApprove', coalesce(s.auto_approve, '{}'))
      FROM clients c LEFT JOIN site_fix_settings s ON s.client_id = c.id WHERE c.id = :'c'::uuid;`, { c: clientId });
  }
  function info(m: Member, clientId: string) {
    need(m, clientId, 'view');
    let ai: { name: string; own: boolean } | null = null;
    try { const a = o.aiFor(clientId); ai = { name: { anthropic: 'Claude', openai: 'ChatGPT', gemini: 'Gemini' }[a.provider], own: a.own }; } catch { /* none set up */ }
    const runs = q<unknown[]>(`SELECT coalesce(json_agg(json_build_object('at', at, 'by', run_by, 'provider', provider, 'pages', pages, 'fixes', fixes, 'error', error) ORDER BY at DESC), '[]')
      FROM (SELECT * FROM site_fix_ai_runs WHERE client_id = :'c'::uuid ORDER BY at DESC LIMIT 5) x;`, { c: clientId });
    return { ...settings(clientId), ai, running: running.has(clientId), runs, kinds: AUTO_KINDS };
  }
  /** Site health approve: write fixes after every audit, and which kinds to approve automatically. */
  function setSettings(m: Member, clientId: string, b: { aiDrafts?: unknown; autoApprove?: unknown }) {
    need(m, clientId, 'approve');
    const cur = settings(clientId);
    const aiDrafts = typeof b.aiDrafts === 'boolean' ? b.aiDrafts : cur.aiDrafts;
    const auto = Array.isArray(b.autoApprove) ? [...new Set(b.autoApprove.filter((k): k is string => typeof k === 'string' && AUTO_KINDS.includes(k)))] : cur.autoApprove;
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO site_fix_settings (client_id, agency_id, ai_drafts, auto_approve, updated_by) SELECT id, agency_id, :'d'::boolean, string_to_array(nullif(:'a', ''), ','), :'actor' FROM clients WHERE id = :'c'::uuid
       ON CONFLICT (client_id) DO UPDATE SET ai_drafts = EXCLUDED.ai_drafts, auto_approve = coalesce(EXCLUDED.auto_approve, '{}'), updated_by = EXCLUDED.updated_by, updated_at = now();
       SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, d: String(aiDrafts), a: auto.join(',') });
    const approved = auto.length ? autoApprove(clientId) : 0;
    return { ...info(m, clientId), approved };
  }

  /** Approves waiting fixes of the kinds the client chose, once there's text to use (or none is needed). */
  function autoApprove(clientId: string): number {
    const kinds = settings(clientId).autoApprove;
    if (!kinds.length) return 0;
    return q<number>(`BEGIN; SELECT set_config('app.actor', 'system:auto-approve', true) \\g /dev/null
      WITH up AS (UPDATE site_fixes SET status = 'approved', decided_by = 'system:auto-approve', decided_at = now()
        WHERE client_id = :'c'::uuid AND status = 'proposed' AND check_key = ANY (string_to_array(:'k', ','))
          AND (check_key IN ('canonical_missing', 'robots_missing') OR coalesce(ai->>'text', '') <> '' OR ai ? 'alt' OR (check_key IN ('title_long', 'desc_long') AND suggestion <> ''))
        RETURNING 1) SELECT to_json(count(*)) FROM up; COMMIT;`, { c: clientId, k: kinds.join(',') });
  }

  async function write(clientId: string, actor: string): Promise<{ pages: number; fixes: number; skipped: number }> {
    const ai = o.aiFor(clientId);
    const c = q<{ agencyId: string; name: string; domain: string | null }>(`SELECT json_build_object('agencyId', agency_id, 'name', name, 'domain', domain) FROM clients WHERE id = :'c'::uuid;`, { c: clientId });
    if (!c.domain) throw new AuthError(400, 'Add the client’s website first');
    const fixes = q<{ id: string; key: string; url: string; detail: string }[]>(`SELECT coalesce(json_agg(json_build_object('id', id, 'key', check_key, 'url', target_url, 'detail', detail) ORDER BY found_at), '[]')
      FROM site_fixes WHERE client_id = :'c'::uuid AND status = 'proposed' AND ai IS NULL AND target_url IS NOT NULL AND check_key = ANY (string_to_array(:'k', ','));`, { c: clientId, k: Object.keys(AI_FIELD).join(',') });
    const pages = q<string[]>(`SELECT coalesce(json_agg(p.url), '[]') FROM crawl_pages p WHERE p.crawl_id = (SELECT id FROM site_crawls WHERE client_id = :'c'::uuid AND role = 'client' AND purpose = 'audit'
      AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1) AND p.status = 200 AND NOT coalesce(p.noindex, false);`, { c: clientId });
    const byUrl = new Map<string, typeof fixes>();
    for (const f of fixes) (byUrl.get(f.url) ?? byUrl.set(f.url, []).get(f.url)!).push(f);
    let input = 0, output = 0, written = 0, done = 0, skipped = 0, error: string | null = null;
    try {
      for (const [url, list] of [...byUrl].slice(0, MAX_PAGES)) {
        let facts;
        try { facts = pageFacts((await fetchPage(url, bare(c.domain), o.crawl)).html); } catch { skipped += list.length; continue; }
        const want = [...new Set(list.map(f => AI_FIELD[f.key]))];
        const ask = [`Business: ${c.name} (${bare(c.domain)})`, `Page: ${url}`, `Current title: ${facts.title || '(none)'}`, `Current meta description: ${facts.description || '(none)'}`,
          `Current H1: ${facts.h1 || '(none)'}`, '', 'Problems found:', ...list.map(f => `- ${f.detail}`), '',
          'Reply with a JSON object with these keys:',
          ...want.map(w => ({ title: '"title": the new page title', description: '"description": the new meta description', h1: '"h1": the page’s main heading',
            alt: `"alt": [{"src", "alt"}] alt text for each of these images, judged from the page text and the file name: ${JSON.stringify(facts.noAlt)}`,
            schema: '"schema": a JSON-LD object (Organization, LocalBusiness or the most specific schema.org type) using only facts on the page, with [placeholders] for anything missing',
            outline: '"outline": up to 8 short points (sections or questions to answer) to add so the page covers its topic in depth',
            links: `"links": [{"url", "anchor"}] up to 5 pages on this site to link to from this page, with natural link text, chosen only from: ${JSON.stringify(pages.filter(p => p !== url).slice(0, 80))}` })[w]),
          '', 'The page’s text:', facts.text || '(no text found)'].join('\n');
        const r = await o.ai.write(ai.provider, ai.key, ai.model, SYSTEM, ask);
        input += r.input; output += r.output; done++;
        const answer = parseJson(r.text);
        for (const f of list) {
          const v = answer && checkAnswer(f.key, answer, { noAlt: facts.noAlt, pages, self: url });
          if (!v) { skipped++; continue; }
          q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
             UPDATE site_fixes SET ai = :'v'::jsonb WHERE id = :'i'::uuid AND status = 'proposed' AND ai IS NULL; SELECT 'null'::json; COMMIT;`,
            { actor, i: f.id, v: JSON.stringify({ ...v, by: ai.provider, model: ai.model, at: new Date().toISOString() }) });
          written++;
        }
      }
    } catch (e) { error = e instanceof AuthError ? e.message : 'The AI couldn’t do that'; if (!(e instanceof AuthError)) console.error(e); }
    q(`INSERT INTO site_fix_ai_runs (agency_id, client_id, run_by, provider, model, pages, fixes, input_tokens, output_tokens, error)
       VALUES (:'a'::uuid, :'c'::uuid, :'by', :'p', :'m', :'pg'::int, :'fx'::int, :'in'::int, :'out'::int, nullif(:'e', '')); SELECT 'null'::json;`,
      { a: c.agencyId, c: clientId, by: actor, p: ai.provider, m: ai.model, pg: String(done), fx: String(written), in: String(input), out: String(output), e: error ?? '' });
    if (error && !written) throw new AuthError(502, error);
    autoApprove(clientId);
    return { pages: done, fixes: written, skipped: skipped + Math.max(0, fixes.length - [...byUrl].slice(0, MAX_PAGES).reduce((a, [, l]) => a + l.length, 0)) };
  }

  /** "Write fixes with AI" (Site health edit). */
  async function draft(m: Member, clientId: string) {
    need(m, clientId, 'edit');
    if (running.has(clientId)) throw new AuthError(409, 'The AI is already writing fixes for this client');
    if (q<number>(`SELECT to_json(count(*)) FROM site_fix_ai_runs WHERE client_id = :'c'::uuid AND run_by NOT LIKE 'system:%' AND at > now() - interval '1 hour';`, { c: clientId }) >= RUNS_PER_HOUR)
      throw new AuthError(429, `That’s ${RUNS_PER_HOUR} AI runs this hour for this client. Try again later.`);
    o.aiFor(clientId);                                     // says what to set up when there's no AI
    running.add(clientId);
    try { return await write(clientId, m.email); } finally { running.delete(clientId); }
  }

  /** After every audit: write fixes when the client asked for that, then auto-approve. Never throws. */
  async function afterAudit(clientId: string) {
    try {
      if (settings(clientId).aiDrafts && !running.has(clientId)) {
        running.add(clientId);
        try { await write(clientId, 'system:ai-fixes'); } finally { running.delete(clientId); }
      } else autoApprove(clientId);
    } catch (e) { if (!(e instanceof AuthError)) console.error(e); try { autoApprove(clientId); } catch { /* nothing to do */ } }
  }

  return { info, setSettings, draft, afterAudit, autoApprove };
}
export type FixAi = ReturnType<typeof createFixAi>;
