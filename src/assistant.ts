// The Ordix assistant: answers questions in the chat panel on every page, using Claude with read-only tools.
// Every tool runs as the signed-in person through the same module functions the screens use, so row-level
// security and access levels decide what it can see; it can't change anything. The agency owner supplies the
// Anthropic API key (secret store). No question or answer text is stored; token use is (assistant_usage).
import Anthropic from '@anthropic-ai/sdk';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import type { Connections } from './connections.ts';
import type { AiSearch } from './aisearch.ts';
import type { Competitors } from './competitors.ts';
import type { Backlinks } from './backlinks.ts';
import type { PaidMedia } from './paidmedia.ts';
import type { MediaBuying, Proposal } from './mediabuying.ts';
import type { Social } from './social.ts';
import type { SiteHealth } from './sitehealth.ts';
import { BRAND } from './brand.ts';

type Member = SignedIn & { workspace: Workspace };
export const ASSISTANT_MODEL = 'claude-opus-5-5';
const MAX_ROUNDS = 8, MAX_RESULT = 24_000;

const SYSTEM = `You are the ${BRAND} assistant, built into a marketing platform that agencies use to run their clients' SEO, site health, paid media, social, AI search visibility, competitors and backlinks.

Answer the person's questions using the tools, which return live data from their workspace. Only the data the person is allowed to see comes back; when a tool says they can't access something, tell them plainly. Never guess numbers: if the data isn't there (for example an account isn't connected), say what's missing and where in ${BRAND} to fix it.

You can read, and for paid media you can propose. You can't change campaigns, posts, sites or settings yourself. When someone asks for a paid media change (pause, resume, a budget, keywords to buy), queue it with propose_media_change: it lands in the client's Media buying tab, where a person applies it, and the spend guardrails still apply. Tell them that. For anything else, explain the steps in ${BRAND} (which client, which tab, which button).

Write short, plain answers for busy marketers: lead with the answer, then the few numbers or items that support it. Use simple lists when they help. Name clients, pages and campaigns as they appear in ${BRAND}.`;

const id = { type: 'string', description: 'The client’s id, from list_clients' } as const;
const clientTool = (name: string, description: string): Anthropic.Beta.BetaTool => ({
  name, description, strict: true,
  input_schema: { type: 'object', properties: { client_id: id }, required: ['client_id'], additionalProperties: false },
});
export const TOOLS: Anthropic.Beta.BetaTool[] = [
  { name: 'list_clients', description: 'The clients this person can see: id, name, website, site platform and how many accounts are connected. Call this first to find client ids.',
    strict: true, input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false } },
  clientTool('connected_accounts', 'A client’s connected Google and Meta accounts, their status and which properties feed the dashboards.'),
  clientTool('seo_report', 'Search Console clicks and impressions by week, top queries and pages, and Google Analytics totals for a client.'),
  clientTool('paid_media', 'Meta ad spend and results for the last 28 days, Google Ads results and search terms for the last 30 days, plus campaigns built in ' + BRAND + ' (Meta and Google) with their status and budgets.'),
  clientTool('media_buying', 'Spend guardrails, pacing against the caps, the AI media buyer’s open proposals and the paid keyword analysis (estimated clicks and cost) for a client.'),
  { name: 'propose_media_change', strict: true,
    description: 'Queue a paid media proposal for a person to apply in the Media buying tab. Nothing changes on the ad platform until they do. Use campaign ids from paid_media or media_buying.',
    input_schema: { type: 'object', additionalProperties: false, required: ['client_id', 'kind', 'campaign_id', 'budget', 'keywords', 'title', 'rationale', 'impact'], properties: {
      client_id: id, kind: { type: 'string', enum: ['pause', 'resume', 'budget', 'keywords', 'negatives', 'note'] },
      campaign_id: { type: 'string', description: 'For pause, resume, budget and negatives; empty otherwise' }, budget: { type: 'number', description: 'New daily budget for budget; 0 otherwise' },
      keywords: { type: 'array', items: { type: 'string' }, description: 'For keywords (to buy) or negatives (Google search terms to block): 1 to 50; empty otherwise' },
      title: { type: 'string' }, rationale: { type: 'string' }, impact: { type: 'string' } } } },
  clientTool('social', 'The client’s Facebook Page followers and recent post engagement, plus posts drafted, scheduled or published from ' + BRAND + '.'),
  clientTool('site_health', 'The client’s site health score and trend, the latest audit, and the fix queue.'),
  clientTool('ai_search', 'AI search visibility: buyer questions, whether ChatGPT, Perplexity and Gemini name or cite the client, and competitor gaps.'),
  clientTool('competitors', 'The client’s competitors, the latest site comparison and the queue of proposed changes.'),
  clientTool('backlinks', 'Link opportunities for the client with quality grades and outreach status.'),
];

export function createAssistant(o: { db: DbConfig; secrets: SecretStore; connections: Connections; ai: AiSearch; competitors: Competitors;
  backlinks: Backlinks; paid: PaidMedia; media: MediaBuying; social: Social; site: SiteHealth; fetchFn?: typeof fetch }) {
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const recent = new Map<string, number[]>();     // person -> question times, for a simple rate limit

  const agencyOf = (m: Member) => q<string>(`SELECT to_json(agency_id) FROM memberships WHERE id = :'m'::uuid;`, { m: m.workspace.membershipId });
  const isOwner = (m: Member) => as<boolean>(m, `SELECT to_json(coalesce((current_membership()).is_owner, false));`);

  function status(m: Member) {
    const key = q<{ model: string } | null>(`SELECT to_json(k) FROM (SELECT model FROM agency_assistant_keys WHERE agency_id = :'a'::uuid) k;`, { a: agencyOf(m) });
    return { ready: !!key, model: key?.model ?? null, owner: isOwner(m) };
  }

  /** Owner only: the agency's Anthropic API key for the assistant. */
  function saveKey(m: Member, key: string) {
    if (!isOwner(m)) throw new AuthError(403, 'Only the agency owner can add the assistant’s key');
    if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(key.trim())) throw new AuthError(400, 'Paste an Anthropic API key (it starts with sk-ant-)');
    const a = agencyOf(m), ref = o.secrets.put(key.trim());
    const old = q<string | null>(`SELECT to_json(secret_ref) FROM agency_assistant_keys WHERE agency_id = :'a'::uuid;`, { a });
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO agency_assistant_keys (agency_id, model, secret_ref) VALUES (:'a'::uuid, :'model', :'ref')
       ON CONFLICT (agency_id) DO UPDATE SET model = EXCLUDED.model, secret_ref = EXCLUDED.secret_ref, updated_at = now();
       SELECT 'null'::json; COMMIT;`, { actor: m.email, a, model: ASSISTANT_MODEL, ref });
    if (old) o.secrets.delete(old);
  }

  /** Runs one tool as the person. Access problems come back as tool errors the model can explain. */
  async function runTool(m: Member, name: string, input: Record<string, unknown>): Promise<unknown> {
    const c = String(input.client_id ?? '');
    if (name !== 'list_clients' && !/^[0-9a-f-]{36}$/.test(c)) throw new AuthError(400, 'Use a client id from list_clients');
    switch (name) {
      case 'list_clients': return as(m, `SELECT coalesce(json_agg(json_build_object('id', c.id, 'name', c.name, 'website', c.domain, 'platform', c.cms,
          'connectedAccounts', (SELECT count(*) FROM connections x WHERE x.client_id = c.id AND x.status = 'connected')) ORDER BY c.name), '[]') FROM clients c WHERE c.archived_at IS NULL;`);
      case 'connected_accounts': {
        if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('accounts', 'view'));`, { c })) throw new AuthError(403, 'This person can’t see connected accounts for that client');
        return o.connections.list(m, c);
      }
      case 'seo_report': return o.connections.seo(m, c);
      case 'paid_media': return { results: await o.connections.ads(m, c), google: await o.connections.googleAdsReport(m, c), microsoft: await o.connections.microsoftAdsReport(m, c), tiktok: await o.connections.tiktokAdsReport(m, c), linkedin: await o.connections.linkedInAdsReport(m, c), pinterest: await o.connections.pinterestAdsReport(m, c), builder: o.paid.overview(m, c) };
      case 'media_buying': return o.media.overview(m, c);
      case 'propose_media_change': { const p = o.media.propose(m, c, input as unknown as Proposal, 'assistant'); return { queued: true, id: p.id, note: 'A person applies it in the client’s Media buying tab.' }; }
      case 'social': return { page: await o.connections.social(m, c), posts: o.social.overview(m, c) };
      case 'site_health': return o.site.overview(m, c);
      case 'ai_search': return o.ai.overview(m, c);
      case 'competitors': return { list: o.ai.competitors(m, c), analysis: o.competitors.overview(m, c) };
      case 'backlinks': return o.backlinks.list(m, c);
      default: throw new AuthError(400, `There is no tool called ${name}`);
    }
  }

  async function chat(m: Member, history: { role: string; text: string }[], context: { clientId?: string; page?: string }) {
    const now = Date.now(), mine = (recent.get(m.email) ?? []).filter(t => t > now - 10 * 60_000);
    if (mine.length >= 30) throw new AuthError(429, 'That’s a lot of questions in a few minutes. Try again shortly.');
    recent.set(m.email, [...mine, now]);

    const turns = history.filter(h => (h.role === 'user' || h.role === 'assistant') && typeof h.text === 'string' && h.text.trim())
      .slice(-20).map(h => ({ role: h.role as 'user' | 'assistant', text: h.text.trim().slice(0, 4000) }));
    while (turns.length && turns[0].role !== 'user') turns.shift();
    if (!turns.length || turns[turns.length - 1].role !== 'user') throw new AuthError(400, 'Ask a question');

    const agency = agencyOf(m);
    const key = q<{ ref: string; model: string } | null>(`SELECT to_json(k) FROM (SELECT secret_ref AS ref, model FROM agency_assistant_keys WHERE agency_id = :'a'::uuid) k;`, { a: agency });
    if (!key) throw new AuthError(409, 'The assistant needs an Anthropic API key. The agency owner can add it in the assistant panel.');

    // Where the person is in Ordix goes with their latest question (not the system prompt, which stays cacheable).
    let where = '';
    if (context.clientId && /^[0-9a-f-]{36}$/.test(context.clientId)) {
      const name = as<string | null>(m, `SELECT to_json(name) FROM clients WHERE id = :'c'::uuid;`, { c: context.clientId });
      if (name) where = `[The person is looking at client "${name}" (id ${context.clientId})${context.page ? `, ${context.page} tab` : ''}.]\n\n`;
    } else if (context.page) where = `[The person is on the ${context.page} page.]\n\n`;

    const messages: Anthropic.Beta.BetaMessageParam[] = turns.map((t, i) =>
      ({ role: t.role, content: i === turns.length - 1 ? where + t.text : t.text }));
    // The address is fixed so an environment variable (ANTHROPIC_BASE_URL) can never send the key elsewhere.
    const client = new Anthropic({ apiKey: o.secrets.get(key.ref), baseURL: 'https://api.anthropic.com', maxRetries: 2, ...(o.fetchFn ? { fetch: o.fetchFn } : {}) });
    let input = 0, output = 0, calls = 0, answer = '';
    try {
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const r = await client.beta.messages.create({
          model: key.model, max_tokens: 16000, system: SYSTEM, tools: TOOLS, messages,
          output_config: { effort: 'medium' },
          betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
        } as Anthropic.Beta.MessageCreateParamsNonStreaming);
        input += r.usage.input_tokens ?? 0; output += r.usage.output_tokens ?? 0;
        if (r.stop_reason === 'refusal') { answer = 'I can’t help with that one. Try asking about your clients’ marketing data.'; break; }
        if (r.stop_reason === 'pause_turn') { messages.push({ role: 'assistant', content: r.content }); continue; }
        const uses = r.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
        if (r.stop_reason !== 'tool_use' || !uses.length) {
          answer = r.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map(b => b.text).join('\n').trim();
          if (r.stop_reason === 'max_tokens') answer += '\n\n(The answer was cut short. Ask for a narrower part.)';
          break;
        }
        messages.push({ role: 'assistant', content: r.content });
        const results: Anthropic.Beta.BetaToolResultBlockParam[] = await Promise.all(uses.map(async u => {
          calls++;
          try {
            const text = JSON.stringify(await runTool(m, u.name, (u.input ?? {}) as Record<string, unknown>));
            return { type: 'tool_result' as const, tool_use_id: u.id, content: text.length > MAX_RESULT ? text.slice(0, MAX_RESULT) + '… (cut)' : text };
          } catch (e) {
            if (!(e instanceof AuthError)) console.error(e);
            return { type: 'tool_result' as const, tool_use_id: u.id, is_error: true, content: e instanceof AuthError ? e.message : 'That data couldn’t be read right now.' };
          }
        }));
        messages.push({ role: 'user', content: results });
      }
      if (!answer) answer = 'I couldn’t finish that in time. Try a more specific question.';
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError)
        throw new AuthError(502, 'Anthropic rejected the assistant’s API key. The agency owner can replace it in the assistant panel.');
      if (e instanceof Anthropic.RateLimitError) throw new AuthError(429, 'The assistant is busy (Anthropic rate limit). Try again in a minute.');
      if (e instanceof Anthropic.APIError) { console.error(e); throw new AuthError(502, 'The assistant couldn’t reach Claude. Try again.'); }
      throw e;
    } finally {
      if (input || output) q(`INSERT INTO assistant_usage (agency_id, person_email, model, input_tokens, output_tokens, tool_calls)
        VALUES (:'a'::uuid, :'p', :'model', :'i'::int, :'o'::int, :'n'::int); SELECT 'null'::json;`,
        { a: agency, p: m.email, model: key.model, i: String(input), o: String(output), n: String(calls) });
    }
    return { answer, toolCalls: calls };
  }

  return { status, saveKey, chat, runTool };
}
export type Assistant = ReturnType<typeof createAssistant>;
