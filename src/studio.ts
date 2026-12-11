// AI studio: a client's own AI (Claude, ChatGPT or Gemini, with the client's own API key) writes landing pages,
// website pages and social posts, and makes images for posts (ChatGPT and Gemini). A client without its own key
// uses the agency's Anthropic key from Ask Ordix, so the agency owner can start without any extra setup.
//
// Pages are single HTML files with no scripts or forms (cleaned on the way in and served with a sandbox policy).
// Publishing puts a page at <app>/p/<random name>, following the agency's live_actions setting (database function
// studio_publish); taking it down needs only site edit. Social drafts go to the Social tab as ordinary post drafts,
// where the usual posting and approval rules apply. The AI is told never to invent facts (prices, phone numbers,
// reviews, licenses): it leaves [placeholders] for a person to fill in.
import Anthropic from '@anthropic-ai/sdk';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import { MEDIA_NAME, ALT_LIMIT, type Social } from './social.ts';
import { xLength } from './x.ts';
import { ASSISTANT_MODEL } from './assistant.ts';
import { BRAND } from './brand.ts';

type Member = SignedIn & { workspace: Workspace };
export type AiProvider = 'anthropic' | 'openai' | 'gemini';
type Kind = 'landing_page' | 'site_page' | 'social_post';
export const AI_PROVIDERS: AiProvider[] = ['anthropic', 'openai', 'gemini'];
export const AI_NAMES: Record<AiProvider, string> = { anthropic: 'Claude', openai: 'ChatGPT', gemini: 'Gemini' };
export const DEFAULT_MODELS: Record<AiProvider, { text: string; image: string }> = {
  anthropic: { text: 'claude-opus-5-5', image: '' },
  openai: { text: 'gpt-5', image: 'gpt-image-1' },
  gemini: { text: 'gemini-2.5-pro', image: 'gemini-2.5-flash-image' },
};
const MAX_PAGE_BYTES = 120_000, PER_HOUR = 20, MAX_OUT = 16_000;
const MODEL_RE = /^[A-Za-z0-9._:-]{1,80}$/;

/** Calls to the three AI providers' official APIs (the fetch is injectable for tests). */
export function createStudioAi(fetchFn: typeof fetch = fetch) {
  const claude = (key: string) => new Anthropic({ apiKey: key, baseURL: 'https://api.anthropic.com', maxRetries: 1, fetch: fetchFn });
  const name = (p: AiProvider) => AI_NAMES[p];
  async function http(p: AiProvider, url: string, key: string, body?: unknown) {
    let r: Response;
    const auth: Record<string, string> = p === 'openai' ? { authorization: `Bearer ${key}` } : { 'x-goog-api-key': key };
    try {
      r = await fetchFn(url, { method: body ? 'POST' : 'GET', redirect: 'error', headers: { 'content-type': 'application/json', ...auth }, body: body ? JSON.stringify(body) : undefined });
    } catch { throw new AuthError(502, `${BRAND} couldn’t reach ${name(p)}. Try again.`); }
    const d: any = await r.json().catch(() => ({}));
    if (r.status === 401 || r.status === 403 || (r.status === 400 && /api key/i.test(String(d?.error?.message))))
      throw new AuthError(400, `${name(p)} rejected the API key. Check it and save it again.`);
    if (r.status === 404) throw new AuthError(400, `${name(p)} doesn’t offer that model to this key. Check the model name.`);
    if (r.status === 429) throw new AuthError(429, `${name(p)} refused for now (rate limit or no credit left on the key). Try again later or add credit.`);
    if (!r.ok) throw new AuthError(502, `${name(p)} couldn’t do that (${String(d?.error?.message ?? r.status).slice(0, 200)}).`);
    return d;
  }
  const claudeError = (e: unknown): never => {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) throw new AuthError(400, 'Claude rejected the API key. Check it and save it again.');
    if (e instanceof Anthropic.NotFoundError) throw new AuthError(400, 'Claude doesn’t offer that model to this key. Check the model name.');
    if (e instanceof Anthropic.RateLimitError) throw new AuthError(429, 'Claude refused for now (rate limit). Try again in a minute.');
    if (e instanceof Anthropic.APIError) { console.error(e); throw new AuthError(502, BRAND + ' couldn’t get an answer from Claude. Try again.'); }
    throw e;
  };
  const gm = (model: string) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}`;

  return {
    /** Checks the key works with the model (and the image model, when given). */
    async check(p: AiProvider, key: string, model: string, imageModel: string) {
      for (const mdl of [model, imageModel].filter(Boolean)) {
        if (p === 'anthropic') { try { await claude(key).models.retrieve(mdl); } catch (e) { claudeError(e); } }
        else if (p === 'openai') await http(p, `https://api.openai.com/v1/models/${encodeURIComponent(mdl)}`, key);
        else await http(p, gm(mdl), key);
      }
    },
    /** `images` (PNG or JPEG) are shown to the model ahead of the prompt, for questions about what they show. */
    async write(p: AiProvider, key: string, model: string, system: string, prompt: string, images: { type: string; base64: string }[] = []): Promise<{ text: string; input: number; output: number }> {
      if (p === 'anthropic') {
        try {
          const content = images.length ? [...images.map(i => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.type as 'image/png' | 'image/jpeg', data: i.base64 } })), { type: 'text' as const, text: prompt }] : prompt;
          const r = await claude(key).beta.messages.create({ model, max_tokens: MAX_OUT, system, messages: [{ role: 'user', content }],
            thinking: { type: 'adaptive' }, output_config: { effort: 'medium' } } as Anthropic.Beta.MessageCreateParamsNonStreaming);
          if (r.stop_reason === 'refusal') throw new AuthError(422, 'Claude declined to write that. Change the brief and try again.');
          const text = r.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map(b => b.text).join('\n');
          return { text, input: r.usage.input_tokens ?? 0, output: r.usage.output_tokens ?? 0 };
        } catch (e) { if (e instanceof AuthError) throw e; return claudeError(e); }
      }
      if (p === 'openai') {
        const input = images.length ? [{ role: 'user', content: [...images.map(i => ({ type: 'input_image', image_url: `data:${i.type};base64,${i.base64}` })), { type: 'input_text', text: prompt }] }] : prompt;
        const d = await http(p, 'https://api.openai.com/v1/responses', key, { model, instructions: system, input, max_output_tokens: MAX_OUT });
        const text = (d.output ?? []).flatMap((o: any) => o.content ?? []).filter((c: any) => c.type === 'output_text').map((c: any) => c.text).join('\n');
        return { text, input: d.usage?.input_tokens ?? 0, output: d.usage?.output_tokens ?? 0 };
      }
      const d = await http(p, `${gm(model)}:generateContent`, key, { systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [...images.map(i => ({ inlineData: { mimeType: i.type, data: i.base64 } })), { text: prompt }] }], generationConfig: { maxOutputTokens: MAX_OUT } });
      const text = (d.candidates?.[0]?.content?.parts ?? []).map((x: any) => x.text ?? '').join('');
      return { text, input: d.usageMetadata?.promptTokenCount ?? 0, output: d.usageMetadata?.candidatesTokenCount ?? 0 };
    },
    /** One square image as PNG or JPEG bytes. */
    async image(p: AiProvider, key: string, model: string, prompt: string): Promise<{ type: string; base64: string }> {
      if (p === 'openai') {
        const d = await http(p, 'https://api.openai.com/v1/images/generations', key, { model, prompt, size: '1024x1024', n: 1 });
        const b64 = d.data?.[0]?.b64_json;
        if (!b64) throw new AuthError(502, 'ChatGPT didn’t return an image. Try again.');
        return { type: 'image/png', base64: b64 };
      }
      if (p === 'gemini') {
        const d = await http(p, `${gm(model)}:generateContent`, key, { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseModalities: ['IMAGE'] } });
        const part = (d.candidates?.[0]?.content?.parts ?? []).find((x: any) => x.inlineData?.data);
        if (!part) throw new AuthError(502, 'Gemini didn’t return an image. Try again.');
        return { type: part.inlineData.mimeType ?? 'image/png', base64: part.inlineData.data };
      }
      throw new AuthError(400, 'Claude doesn’t make images. Connect ChatGPT or Gemini for this client to make images.');
    },
  };
}
export type StudioAi = ReturnType<typeof createStudioAi>;

/** The HTML document from an AI answer, with scripts, frames, forms, event handlers and javascript: links removed. */
export function cleanHtml(raw: string): string {
  let s = raw.replace(/^[\s\S]*?```(?:html)?\s*\n/i, m => (/<html|<!doctype/i.test(m) ? m : '')).replace(/\n```[\s\S]*$/, '');
  const start = s.search(/<!doctype html|<html[\s>]/i);
  if (start > 0) s = s.slice(start);
  const end = s.toLowerCase().lastIndexOf('</html>');
  if (end >= 0) s = s.slice(0, end + 7);
  for (let i = 0; i < 3; i++) {     // repeat so nested or split tags can't survive one pass
    s = s.replace(/<(script|iframe|frame|frameset|object|embed|applet|noscript|template|form)\b[\s\S]*?<\/\1\s*>/gi, '')
         .replace(/<\/?(script|iframe|frame|frameset|object|embed|applet|base|form|input|textarea|select|button|portal)\b[^>]*>/gi, '')
         .replace(/<meta\b[^>]*http-equiv[^>]*>/gi, '')
         .replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
         .replace(/(href|src|action|formaction|xlink:href)\s*=\s*(["']?)\s*(javascript|vbscript|data:text\/html)[^"'\s>]*\2/gi, '$1="#"');
  }
  return s.trim();
}
export const pageTitle = (html: string) => (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);

const PAGE_RULES = `Write one complete, self-contained HTML5 page and reply with only the HTML (from <!DOCTYPE html> to </html>), no commentary.
Rules:
- All styling in one <style> block in the head. No JavaScript at all, no forms, no iframes, no external scripts. Google Fonts via a <link> to fonts.googleapis.com is fine.
- Mobile-first and responsive, readable contrast, semantic HTML (header, main, sections, footer), exactly one <h1>.
- A <title> of at most 60 characters and a <meta name="description"> of at most 155 characters.
- Calls to action are links (<a>) styled as buttons, pointing at the call-to-action link given, or at "#" if none is given.
- Images: use only image addresses given in the brief; otherwise design with color, shape and type instead of images.
- Never invent facts: no made-up prices, phone numbers, addresses, statistics, reviews, testimonials, awards, licenses or client names. Where such a detail would help, write a clear placeholder in square brackets, like [phone number], for a person to fill in.
- Plain, specific, persuasive copy for the audience in the brief. No lorem ipsum.`;

export function createStudio(o: { db: DbConfig; secrets: SecretStore; social: Social; ai?: StudioAi; publicUrl: string }) {
  const ai = o.ai ?? createStudioAi();
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const can = (m: Member, clientId: string, area: string, lvl: string) =>
    as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can(:'a', :'l'));`, { c: clientId, a: area, l: lvl });
  const need = (m: Member, clientId: string, area: string, lvl: string) => {
    if (!can(m, clientId, area, lvl)) throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include this area for this client' : 'Your role doesn’t allow this');
  };
  const recent = new Map<string, number[]>();   // client -> generation times (20 an hour)
  const base = o.publicUrl.replace(/\/$/, '');

  /** The AI to use for a client: its own key, or else the agency's Anthropic key from Ask Ordix. */
  function aiFor(clientId: string): { provider: AiProvider; model: string; imageModel: string; key: string; own: boolean } {
    const own = q<{ provider: AiProvider; model: string; image_model: string; secret_ref: string } | null>(
      `SELECT to_json(x) FROM (SELECT provider, model, image_model, secret_ref FROM client_ai WHERE client_id = :'c'::uuid AND purpose = 'text') x;`, { c: clientId });
    if (own) return { provider: own.provider, model: own.model, imageModel: own.image_model, key: o.secrets.get(own.secret_ref), own: true };
    const ag = q<{ model: string; secret_ref: string } | null>(`SELECT to_json(x) FROM (SELECT k.model, k.secret_ref FROM agency_assistant_keys k
      JOIN clients c ON c.agency_id = k.agency_id WHERE c.id = :'c'::uuid) x;`, { c: clientId });
    if (ag) return { provider: 'anthropic', model: ag.model || ASSISTANT_MODEL, imageModel: '', key: o.secrets.get(ag.secret_ref), own: false };
    throw new AuthError(409, 'Connect an AI for this client first (AI studio), or the agency owner can add an Anthropic key in Ask ' + BRAND + '.');
  }
  /** The AI that makes images: the client's image AI, else its writing AI when that one makes images. */
  function imageAiFor(clientId: string): { provider: AiProvider; imageModel: string; key: string } {
    const r = q<{ provider: AiProvider; image_model: string; secret_ref: string } | null>(`SELECT to_json(x) FROM (SELECT provider, image_model, secret_ref FROM client_ai
      WHERE client_id = :'c'::uuid AND image_model <> '' AND provider <> 'anthropic' ORDER BY purpose = 'image' DESC LIMIT 1) x;`, { c: clientId });
    if (!r) throw new AuthError(400, 'Claude doesn’t make images. Add an image AI for this client (Gemini from Google AI Studio, or ChatGPT) in the AI studio.');
    return { provider: r.provider, imageModel: r.image_model, key: o.secrets.get(r.secret_ref) };
  }

  function overview(m: Member, clientId: string) {
    const d = as<any>(m, `SELECT json_build_object(
        'ok', can_reach_client(:'c'::uuid) AND (current_can('site', 'view') OR current_can('social', 'view') OR current_can('accounts', 'view')),
        'pages', current_can('site', 'view'), 'pagesEdit', current_can('site', 'edit'), 'posts', current_can('social', 'view'), 'postsEdit', current_can('social', 'edit'),
        'accountsEdit', current_can('accounts', 'edit'),
        'mayPublish', current_can('site', 'approve') OR (current_can('site', 'edit') AND (SELECT live_actions FROM agencies WHERE id = current_agency_id()) = 'immediate'),
        'ai', (SELECT json_build_object('provider', provider, 'model', model, 'imageModel', image_model, 'addedBy', added_by, 'addedAt', added_at) FROM client_ai WHERE client_id = :'c'::uuid AND purpose = 'text'),
        'imageAi', (SELECT json_build_object('provider', provider, 'imageModel', image_model, 'addedBy', added_by, 'addedAt', added_at) FROM client_ai WHERE client_id = :'c'::uuid AND purpose = 'image'),
        'drafts', (SELECT coalesce(json_agg(json_build_object('id', id, 'kind', kind, 'title', title, 'brief', brief, 'linkUrl', link_url, 'networks', networks,
              'content', CASE WHEN kind = 'social_post' THEN content END, 'bytes', octet_length(content), 'imageUrl', image_url, 'provider', provider, 'model', model,
              'status', status, 'slug', slug, 'publishedAt', published_at, 'publishedBy', published_by, 'createdBy', created_by, 'createdAt', created_at,
              'changedSincePublish', status = 'published' AND published_content IS DISTINCT FROM content) ORDER BY created_at DESC), '[]')
            FROM (SELECT * FROM studio_drafts WHERE client_id = :'c'::uuid ORDER BY created_at DESC LIMIT 60) s));`, { c: clientId });
    if (!d.ok) throw new AuthError(403, 'Your role doesn’t include the AI studio for this client');
    const fallback = !d.ai && q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM agency_assistant_keys k JOIN clients c ON c.agency_id = k.agency_id WHERE c.id = :'c'::uuid));`, { c: clientId });
    for (const x of d.drafts) x.url = x.slug && x.status === 'published' ? `${base}/p/${x.slug}` : null;
    return { ...d, fallback, defaults: DEFAULT_MODELS, publicBase: `${base}/p/` };
  }

  /** Connected accounts edit: the client's own AI key, checked with the provider first. */
  async function connect(m: Member, clientId: string, b: { provider: string; model: string; imageModel: string; key: string; purpose?: string }) {
    need(m, clientId, 'accounts', 'edit');
    const purpose = b.purpose === 'image' ? 'image' : 'text';
    if (!(AI_PROVIDERS as string[]).includes(b.provider)) throw new AuthError(400, 'Choose Claude, ChatGPT or Gemini');
    if (purpose === 'image' && b.provider === 'anthropic') throw new AuthError(400, 'Claude doesn’t make images: choose Gemini or ChatGPT for images');
    const p = b.provider as AiProvider, key = b.key.trim();
    const model = (purpose === 'text' && b.model.trim()) || DEFAULT_MODELS[p].text;
    const imageModel = p === 'anthropic' ? '' : (b.imageModel.trim() || DEFAULT_MODELS[p].image);
    if (!MODEL_RE.test(model) || (imageModel && !MODEL_RE.test(imageModel))) throw new AuthError(400, 'Enter a model name like ' + DEFAULT_MODELS[p].text);
    if (!/^\S{20,300}$/.test(key)) throw new AuthError(400, `Paste the ${AI_NAMES[p]} API key`);
    if (p === 'anthropic' && !key.startsWith('sk-ant-')) throw new AuthError(400, 'Paste an Anthropic API key (it starts with sk-ant-)');
    await ai.check(p, key, model, imageModel);
    const ref = o.secrets.put(key);
    const old = q<string | null>(`SELECT to_json(secret_ref) FROM client_ai WHERE client_id = :'c'::uuid AND purpose = :'u';`, { c: clientId, u: purpose });
    try {
      q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
         INSERT INTO client_ai (client_id, agency_id, purpose, provider, model, image_model, secret_ref, added_by)
           SELECT id, agency_id, :'u', :'p', :'model', :'img', :'ref', :'actor' FROM clients WHERE id = :'c'::uuid
         ON CONFLICT (client_id, purpose) DO UPDATE SET provider = EXCLUDED.provider, model = EXCLUDED.model, image_model = EXCLUDED.image_model,
           secret_ref = EXCLUDED.secret_ref, added_by = EXCLUDED.added_by, added_at = now();
         SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, u: purpose, p, model, img: imageModel, ref });
    } catch { o.secrets.delete(ref); throw new AuthError(400, 'Check the AI details'); }
    if (old) o.secrets.delete(old);
    return purpose === 'image' ? { provider: p, imageModel, purpose } : { provider: p, model, imageModel };
  }

  function disconnect(m: Member, clientId: string, purpose = 'text') {
    need(m, clientId, 'accounts', 'edit');
    const ref = q<string | null>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      DELETE FROM client_ai WHERE client_id = :'c'::uuid AND purpose = :'u' RETURNING to_json(secret_ref); COMMIT;`, { actor: m.email, c: clientId, u: purpose === 'image' ? 'image' : 'text' });
    if (ref) o.secrets.delete(ref);
  }

  function limit(clientId: string) {
    const now = Date.now(), mine = (recent.get(clientId) ?? []).filter(t => t > now - 3600_000);
    if (mine.length >= PER_HOUR) throw new AuthError(429, `That’s ${PER_HOUR} AI requests for this client in the last hour. Try again later.`);
    recent.set(clientId, [...mine, now]);
  }

  function facts(m: Member, clientId: string) {
    const c = as<{ name: string; domain: string | null; industry: string | null; services: string[] | null; locations: string[] | null } | null>(m, `
      SELECT to_json(x) FROM (SELECT c.name, c.domain, p.industry, p.services, p.locations FROM clients c LEFT JOIN client_profiles p ON p.client_id = c.id WHERE c.id = :'c'::uuid) x;`, { c: clientId });
    if (!c) throw new AuthError(404, 'Client not found');
    return [`Business: ${c.name}`, c.domain ? `Website: https://${c.domain}` : '', c.industry ? `Industry: ${c.industry}` : '',
      c.services?.length ? `Services: ${c.services.join(', ')}` : '', c.locations?.length ? `Areas served: ${c.locations.join(', ')}` : ''].filter(Boolean).join('\n');
  }

  /** Writes a page (one draft) or three social post options (three drafts) with the client's AI. */
  async function generate(m: Member, clientId: string, b: { kind: string; brief: string; linkUrl: string; networks: string[] }) {
    const kind = b.kind as Kind;
    if (!['landing_page', 'site_page', 'social_post'].includes(kind)) throw new AuthError(400, 'Choose a landing page, a website page or social posts');
    need(m, clientId, kind === 'social_post' ? 'social' : 'site', 'edit');
    const brief = b.brief.trim();
    if (brief.length < 10) throw new AuthError(400, 'Describe what you want in a sentence or two');
    if (b.linkUrl && !/^https:\/\/\S+$/.test(b.linkUrl)) throw new AuthError(400, 'Links must start with https://');
    const networks = [...new Set(b.networks.filter(n => ['facebook', 'instagram', 'x', 'linkedin', 'google'].includes(n)))];
    if (kind === 'social_post' && !networks.length) throw new AuthError(400, 'Choose where to post');
    const who = aiFor(clientId);
    limit(clientId);
    const about = facts(m, clientId);
    const ins = (title: string, content: string, input: number, output: number) => as<{ id: string }>(m, `
      INSERT INTO studio_drafts (client_id, kind, title, brief, content, link_url, networks, provider, model, input_tokens, output_tokens)
      VALUES (:'c'::uuid, :'k', :'t', :'b', :'body', :'link', :'nets'::text[], :'p', :'model', :'i'::int, :'o'::int) RETURNING json_build_object('id', id);`,
      { c: clientId, k: kind, t: title.slice(0, 200), b: brief.slice(0, 4000), body: content, link: b.linkUrl, nets: `{${networks.join(',')}}`, p: who.provider, model: who.model, i: String(input), o: String(output) });

    if (kind !== 'social_post') {
      const what = kind === 'landing_page'
        ? 'a landing page (a focused jump page for an ad or campaign: one offer, one main call to action, no site navigation)'
        : 'a page for the business’s own website (clear sections, a simple header with the business name, a footer)';
      const r = await who_write(who, `You are a senior conversion copywriter and web designer. You write ${what}.\n\n${PAGE_RULES}`,
        `${about}\n\nCall-to-action link: ${b.linkUrl || '(none given)'}\n\nBrief:\n${brief}`);
      const html = cleanHtml(r.text);
      if (!/<html[\s>]/i.test(html) || !/<\/html>/i.test(html)) throw new AuthError(502, `${AI_NAMES[who.provider]} didn’t return a complete page. Try again.`);
      if (Buffer.byteLength(html) > MAX_PAGE_BYTES) throw new AuthError(502, 'The page came back too large. Ask for a shorter page.');
      const d = ins(pageTitle(html) || brief.slice(0, 80), html, r.input, r.output);
      return { ids: [d.id], provider: who.provider, model: who.model, own: who.own };
    }

    const xNote = networks.includes('x') ? ' Each post must fit on X: at most 240 characters, not counting the link.' : '';
    const r = await who_write(who, `You are a social media copywriter for small businesses. Write posts for ${networks.map(n => n === 'google' ? 'Google Business Profile' : n === 'x' ? 'X' : n).join(', ')}.
Reply with only JSON in this shape: {"posts":[{"text":"..."},{"text":"..."},{"text":"..."}]} with three different options.${xNote}
Don't put the link in the text (it's added separately). Hashtags: at most three, only if useful. Never invent facts (prices, phone numbers, reviews, statistics, awards); use a [placeholder] instead.`,
      `${about}\n\nLink for the post: ${b.linkUrl || '(none)'}\n\nBrief:\n${brief}`);
    const json = r.text.slice(r.text.indexOf('{'), r.text.lastIndexOf('}') + 1);
    let posts: string[] = [];
    try { posts = (JSON.parse(json).posts ?? []).map((p: any) => String(p?.text ?? '').trim()).filter(Boolean).slice(0, 3); } catch { /* handled below */ }
    if (!posts.length) throw new AuthError(502, `${AI_NAMES[who.provider]} didn’t return posts in the expected form. Try again.`);
    const ids = posts.map((t, i) => ins(t.slice(0, 80), t.slice(0, 2200), i === 0 ? r.input : 0, i === 0 ? r.output : 0).id);
    return { ids, provider: who.provider, model: who.model, own: who.own };
  }
  const who_write = (who: ReturnType<typeof aiFor>, system: string, prompt: string) => ai.write(who.provider, who.key, who.model, system, prompt);

  /** Three first messages to a lead (email or text), from the client's writing AI, using the form name, the lead's
   *  answers (contact details left out: only the first name goes) and the latest note. Nothing is stored or sent. */
  async function leadMessageIdeas(m: Member, leadId: string, b: { channel?: unknown }) {
    const l = as<{ clientId: string; name: string; form: string; status: string; answers: { name: string; value: string }[]; note: string; erased: boolean } | null>(m, `
      SELECT json_build_object('clientId', client_id, 'name', name, 'form', form_name, 'status', status, 'answers', answers, 'note', note, 'erased', erased_at IS NOT NULL)
      FROM ad_leads WHERE id = :'l'::uuid;`, { l: leadId });
    if (!l) throw new AuthError(404, 'Lead not found');
    need(m, l.clientId, 'ads', 'edit');
    if (l.erased) throw new AuthError(409, 'This lead was erased');
    const text = b.channel === 'text';
    const who = aiFor(l.clientId);
    limit(l.clientId);
    const skip = /^(full_?name|name|first_?name|last_?name|e-?mail|work_email|email_address|phone|phone_number|work_phone_number|mobile|cell|street_address|post_code|zip_code|date_of_birth)$/i;
    const answers = (Array.isArray(l.answers) ? l.answers : []).filter(a => a && !skip.test(String(a.name)) && String(a.value ?? '').trim())
      .slice(0, 20).map(a => `${String(a.name).replace(/_/g, ' ').slice(0, 80)}: ${String(a.value).slice(0, 300)}`).join('\n');
    const first = (l.name || '').trim().split(/\s+/)[0] || '';
    const r = await who_write(who, `You write the first message from a small business to someone who just filled in one of its forms (often a job application).
Write three different options for ${text ? 'a text message, each under 300 characters, no subject line' : 'a short email body (no subject line), three to six sentences'}: warm, specific to what they told the business, and ending with one clear next step (a call, a time to talk, or what to send).
Never invent facts (pay, schedules, addresses, phone numbers, dates); use a [placeholder] instead. Don't sign with a made-up name: end with [your name]. Reply with only JSON in this shape: {"options":["...","...","..."]}.`,
      `${facts(m, l.clientId)}\n\nForm: ${l.form || 'a lead form'}\nTheir first name: ${first || '(not given)'}${answers ? `\nWhat they answered:\n${answers}` : ''}${l.note ? `\nTeam note: ${l.note.slice(0, 500)}` : ''}`);
    const json = r.text.slice(r.text.indexOf('{'), r.text.lastIndexOf('}') + 1);
    let options: string[] = [];
    try { options = (JSON.parse(json).options ?? []).map((t: unknown) => String(t ?? '').trim().slice(0, 1250)).filter(Boolean).slice(0, 3); } catch { /* handled below */ }
    if (!options.length) throw new AuthError(502, `${AI_NAMES[who.provider]} didn’t answer in the expected form. Try again.`);
    return { options, provider: who.provider, own: who.own };
  }

  /** Three short reply options for a comment on one of the client's posts, from the client's writing AI; nothing is
   *  stored or sent (sending stays with the person, under the usual reply rules). */
  async function replyIdeas(m: Member, commentId: string) {
    const c = as<{ clientId: string; network: string; author: string | null; body: string; post: string } | null>(m, `SELECT json_build_object('clientId', k.client_id, 'network', k.network,
        'author', k.author, 'body', k.body, 'post', p.message) FROM social_comments k JOIN social_posts p ON p.id = k.post_id WHERE k.id = :'k'::uuid;`, { k: commentId });
    if (!c) throw new AuthError(404, 'Comment not found');
    need(m, c.clientId, 'social', 'edit');
    const who = aiFor(c.clientId);
    limit(c.clientId);
    const where = c.network === 'linkedin' ? 'LinkedIn' : c.network === 'instagram' ? 'Instagram' : 'Facebook';
    const r = await who_write(who, `You reply to comments on a small business's ${where} posts, as the business. Write three different short replies (one to three sentences each):
friendly, helpful and specific to the comment. If they ask something the facts don't answer (prices, pay, hours, availability), invite them to message or call rather than guessing, using a [placeholder] for any contact detail.
Never invent facts. Don't use hashtags. Reply with only JSON in this shape: {"options":["...","...","..."]}.`,
      `${facts(m, c.clientId)}

Post:
${(c.post || '(image only)').slice(0, 1500)}

Comment by ${c.author || 'someone'}:
${c.body.slice(0, 2000)}`);
    const json = r.text.slice(r.text.indexOf('{'), r.text.lastIndexOf('}') + 1);
    let options: string[] = [];
    try { options = (JSON.parse(json).options ?? []).map((t: unknown) => String(t ?? '').trim().slice(0, 1250)).filter(Boolean).slice(0, 3); } catch { /* handled below */ }
    if (!options.length) throw new AuthError(502, `${AI_NAMES[who.provider]} didn’t answer in the expected form. Try again.`);
    return { options, provider: who.provider, own: who.own };
  }

  /** Each network's character limit and style, for adapting one post to several networks. */
  const ADAPT: Record<string, [string, number, string]> = {
    facebook: ['Facebook', 2200, 'conversational, a clear call to action'], instagram: ['Instagram', 2200, 'visual and friendly, a few relevant hashtags at the end, no clickable links (say "link in bio")'],
    x: ['X', 250, 'very short and punchy, at most one hashtag'], linkedin: ['LinkedIn', 3000, 'professional, a little more detail, short paragraphs'],
    threads: ['Threads', 450, 'casual and short'], bluesky: ['Bluesky', 280, 'casual and short, no hashtags'], pinterest: ['Pinterest', 480, 'descriptive, searchable keywords'],
    google: ['Google Business Profile', 1400, 'plain and local, no hashtags'], tiktok: ['TikTok', 2000, 'casual, a hook first, a few hashtags'], youtube: ['YouTube', 4500, 'a clear description of the video'] };
  /** A version of the post for each ticked network, from the client's AI; nothing stored. Versions over a network's limit are left out. */
  async function adapt(m: Member, clientId: string, b: { text?: unknown; link?: unknown; networks?: unknown }) {
    need(m, clientId, 'social', 'edit');
    const text = String(b.text ?? '').trim().slice(0, 2200), link = String(b.link ?? '').trim().slice(0, 500);
    const nets = [...new Set((Array.isArray(b.networks) ? b.networks : []).map(String))].filter(n => ADAPT[n]);
    if (!text) throw new AuthError(400, 'Write the main text first');
    if (nets.length < 2) throw new AuthError(400, 'Tick two or more networks');
    const who = aiFor(clientId);
    limit(clientId);
    const r = await who_write(who, `You adapt a small business's social media post for each network, as the business. Keep the meaning, facts, offers and any [placeholders];
never invent facts. ${link ? 'The post has a link that is added automatically on networks that show it; don\'t write it in the text.' : ''}
Write one version per network, within its character limit:
${nets.map(n => `- ${n}: ${ADAPT[n][0]}, up to ${ADAPT[n][1]} characters, ${ADAPT[n][2]}`).join('\n')}
Reply with only JSON in this shape: {"texts":{${nets.map(n => `"${n}":"..."`).join(',')}}}.`,
      `${facts(m, clientId)}

Post:
${text}`);
    const json = r.text.slice(r.text.indexOf('{'), r.text.lastIndexOf('}') + 1);
    let got: Record<string, unknown> = {};
    try { got = JSON.parse(json).texts ?? {}; } catch { /* handled below */ }
    const texts: Record<string, string> = {}, tooLong: string[] = [];
    for (const n of nets) {
      const t = String(got[n] ?? '').trim();
      if (!t) continue;
      if (Array.from(t).length > ADAPT[n][1] + (n === 'x' || n === 'bluesky' ? 30 : 0)) { tooLong.push(n); continue; }
      texts[n] = t;
    }
    if (!Object.keys(texts).length && !tooLong.length) throw new AuthError(502, `${AI_NAMES[who.provider]} didn’t answer in the expected form. Try again.`);
    return { texts, tooLong, provider: who.provider, own: who.own };
  }

  const ASSIST: Record<string, string> = {
    write: 'Write three different options for this post from the brief.',
    shorter: 'Rewrite the post three ways, each clearly shorter and punchier, keeping the meaning and any [placeholders].',
    friendlier: 'Rewrite the post three ways in a warmer, friendlier, more conversational tone.',
    professional: 'Rewrite the post three ways in a more polished, professional tone.',
    hashtags: 'Suggest three different sets of 3 to 5 relevant hashtags for the post. Each option is only the hashtags, separated by spaces.',
    fix: 'Fix spelling, grammar and punctuation. Give three options: the corrected post, and two lightly improved versions.',
  };
  /** Help in the post editor: write options from a brief, or rewrite the text (shorter, friendlier, professional,
   *  hashtags, fix). Nothing is stored; the person picks an option into the editor. Same AI and hourly limit as the studio. */
  async function assist(m: Member, clientId: string, b: { mode: string; text: string; brief: string; networks: string[] }) {
    need(m, clientId, 'social', 'edit');
    const mode = String(b.mode ?? '');
    if (!ASSIST[mode]) throw new AuthError(400, 'Choose what the AI should do');
    const text = String(b.text ?? '').trim().slice(0, 2200), brief = String(b.brief ?? '').trim().slice(0, 2000);
    if (mode === 'write' && brief.length < 10) throw new AuthError(400, 'Describe the post in a sentence or two');
    if (mode !== 'write' && !text) throw new AuthError(400, 'Write some text first');
    const networks = [...new Set((Array.isArray(b.networks) ? b.networks : []).map(String).filter(n => ['facebook', 'instagram', 'x', 'linkedin', 'google'].includes(n)))];
    const who = aiFor(clientId);
    limit(clientId);
    const where = networks.length ? networks.map(n => n === 'google' ? 'Google Business Profile' : n === 'x' ? 'X' : n[0].toUpperCase() + n.slice(1)).join(', ') : 'social media';
    const xNote = networks.includes('x') && mode !== 'hashtags' ? ' Each option must fit on X: at most 240 characters.' : '';
    const r = await who_write(who, `You are a social media copywriter for small businesses, writing for ${where}. ${ASSIST[mode]}${xNote}
Reply with only JSON in this shape: {"options":["...","...","..."]}. Keep links that are in the text unchanged. Never invent facts (prices, phone numbers, reviews, statistics, awards); use a [placeholder] instead.`,
      `${facts(m, clientId)}\n\n${mode === 'write' ? `Brief:\n${brief}` : `Post:\n${text}`}`);
    const json = r.text.slice(r.text.indexOf('{'), r.text.lastIndexOf('}') + 1);
    let options: string[] = [];
    try { options = (JSON.parse(json).options ?? []).map((t: unknown) => String(t ?? '').trim().slice(0, 2200)).filter(Boolean).slice(0, 3); } catch { /* handled below */ }
    if (!options.length) throw new AuthError(502, `${AI_NAMES[who.provider]} didn’t answer in the expected form. Try again.`);
    return { options, provider: who.provider, model: who.model, own: who.own };
  }

  /** Image descriptions (alt text) for the client's own uploaded images, written by the client's AI looking at each one.
   *  Only images in the client's library (/media/ files on record for this client); up to 10, one AI request. */
  async function describeImages(m: Member, clientId: string, b: { images?: unknown; text?: unknown }) {
    need(m, clientId, 'social', 'edit');
    const prefix = `${base}/media/`;
    const urls = (Array.isArray(b.images) ? b.images : []).map(u => String(u ?? '')).slice(0, 10);
    if (!urls.length) throw new AuthError(400, 'Add an image first');
    const files = urls.map(u => {
      const name = u.startsWith(prefix) ? u.slice(prefix.length) : '';
      const mine = MEDIA_NAME.test(name) && as<boolean>(m, `SELECT to_json(EXISTS (SELECT 1 FROM media_files WHERE client_id = :'c'::uuid AND file_name = :'n'));`, { c: clientId, n: name });
      const f = mine ? o.social.media(name) : null;
      if (!f) throw new AuthError(400, 'The AI can describe only images uploaded in ' + BRAND + ' (or made in AI studio). Write the description yourself for images from other addresses.');
      return { type: f.type, base64: f.body.toString('base64') };
    });
    const who = aiFor(clientId);
    limit(clientId);
    const r = await ai.write(who.provider, who.key, who.model,
      `You write image descriptions (alt text) for social media posts, for people who use screen readers. For each image, in order, write one plain sentence of at most 200 characters saying what the image shows that matters for the post: people, setting, action, any visible text. Don't start with "Image of" or "Picture of", don't add hashtags, don't guess names, brands or places that aren't shown or given. Reply with only JSON: {"alts":["...", ...]} with exactly ${files.length} entries.`,
      `${facts(m, clientId)}${String(b.text ?? '').trim() ? `\n\nThe post:\n${String(b.text).trim().slice(0, 1500)}` : ''}\n\n${files.length} image${files.length > 1 ? 's' : ''} attached, in order.`, files);
    let alts: string[] = [];
    try { alts = (JSON.parse(r.text.slice(r.text.indexOf('{'), r.text.lastIndexOf('}') + 1)).alts ?? []).map((t: unknown) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, ALT_LIMIT)); } catch { /* handled below */ }
    if (alts.length !== files.length || alts.some(a => !a)) throw new AuthError(502, `${AI_NAMES[who.provider]} didn’t answer in the expected form. Try again.`);
    return { alts, provider: who.provider, model: who.model, own: who.own };
  }

  function draft(m: Member, id: string) {
    const d = as<any>(m, `SELECT to_json(s) FROM studio_drafts s WHERE id = :'id'::uuid;`, { id });
    if (!d) throw new AuthError(404, 'Draft not found');
    return d as { id: string; client_id: string; kind: Kind; title: string; content: string; link_url: string; networks: string[]; image_url: string; status: string; slug: string | null; published_content: string | null };
  }

  /** Edits a draft's title and text (pages are cleaned again). A published page stays as it was until published again. */
  function save(m: Member, id: string, b: { title?: string; content?: string }) {
    const d = draft(m, id);
    need(m, d.client_id, d.kind === 'social_post' ? 'social' : 'site', 'edit');
    let content = b.content ?? d.content;
    if (d.kind !== 'social_post' && b.content !== undefined) content = cleanHtml(content);
    if (d.kind === 'social_post') content = content.trim().slice(0, 2200);
    if (Buffer.byteLength(content) > MAX_PAGE_BYTES) throw new AuthError(400, 'That page is too large (120 KB at most)');
    const r = as<{ id: string } | null>(m, `UPDATE studio_drafts SET title = :'t', content = :'body', updated_at = now() WHERE id = :'id'::uuid RETURNING json_build_object('id', id);`,
      { id, t: (b.title ?? d.title).trim().slice(0, 200), body: content });
    if (!r) throw new AuthError(403, 'Your role doesn’t allow this');
    return { ok: true };
  }

  function publish(m: Member, id: string, on: boolean) {
    try {
      const r = as<{ id: string; status: string; slug: string | null }>(m, `SELECT studio_publish(:'id'::uuid, :'on'::boolean);`, { id, on: String(on) });
      return { ...r, url: r.slug && r.status === 'published' ? `${base}/p/${r.slug}` : null };
    } catch (e) {
      const msg = String((e as { stderr?: string }).stderr ?? '');
      if (/studio_needs_approval/.test(msg)) throw new AuthError(403, 'Publishing puts the page on the web. Your agency asks for someone with Site health approve access to do that.');
      if (/studio_no_edit/.test(msg)) throw new AuthError(403, 'Your role doesn’t allow this');
      if (/studio_not_a_page/.test(msg)) throw new AuthError(400, 'Only pages can be published; posts go to the Social tab');
      if (/studio_empty/.test(msg)) throw new AuthError(400, 'The page is empty');
      if (/studio_not_found/.test(msg)) throw new AuthError(404, 'Draft not found');
      throw e;
    }
  }

  /** A social draft becomes an ordinary post draft on the Social tab (posting rules apply there). */
  function toSocial(m: Member, id: string) {
    const d = draft(m, id);
    if (d.kind !== 'social_post') throw new AuthError(400, 'Only social drafts go to the Social tab');
    const post = o.social.saveDraft(m, d.client_id, null, { networks: d.networks, message: d.content, link_url: d.link_url, image_url: d.image_url });
    const over = d.networks.includes('x') && xLength(d.link_url && !d.content.includes(d.link_url) ? `${d.content}\n\n${d.link_url}` : d.content) > 280;
    return { postId: post.id, xTooLong: over };
  }

  /** An image for a social draft from the client's AI (ChatGPT or Gemini), saved like an upload. */
  async function makeImage(m: Member, id: string, extra: string) {
    const d = draft(m, id);
    if (d.kind !== 'social_post') throw new AuthError(400, 'Images are made for social drafts');
    need(m, d.client_id, 'social', 'edit');
    const who = imageAiFor(d.client_id);
    limit(d.client_id);
    const name = as<string>(m, `SELECT to_json(name) FROM clients WHERE id = :'c'::uuid;`, { c: d.client_id });
    const img = await ai.image(who.provider, who.key, who.imageModel,
      `A square social media image for ${name}, to go with this post: "${d.content.slice(0, 600)}". ${extra.trim().slice(0, 500)} ` +
      'Photographic or clean graphic style, no logos, no words or letters in the image, nothing misleading.');
    if (img.type !== 'image/png' && img.type !== 'image/jpeg') throw new AuthError(502, 'The AI returned an image type ' + BRAND + ' can’t post. Try again.');
    const { url } = o.social.upload(m, d.client_id, `data:${img.type};base64,${img.base64}`, 'ai-image');
    as(m, `UPDATE studio_drafts SET image_url = :'u', updated_at = now() WHERE id = :'id'::uuid; SELECT 'null'::json;`, { id, u: url });
    return { imageUrl: url };
  }

  /** The draft page for the signed-in person's preview (or download). */
  function preview(m: Member, id: string) {
    const d = draft(m, id);
    if (d.kind === 'social_post') throw new AuthError(400, 'Only pages have a preview');
    return { html: d.content, title: d.title };
  }

  /** A published page, for anyone (null when it doesn't exist, was taken down, or the agency or client is inactive). */
  function page(slug: string): string | null {
    if (!/^[0-9a-f]{32}$/.test(slug)) return null;
    return q<string | null>(`SELECT to_json(s.published_content) FROM studio_drafts s JOIN clients c ON c.id = s.client_id JOIN agencies a ON a.id = s.agency_id
      WHERE s.slug = :'s' AND s.status = 'published' AND c.archived_at IS NULL AND a.status = 'active';`, { s: slug });
  }

  return { overview, connect, disconnect, generate, assist, adapt, replyIdeas, leadMessageIdeas, describeImages, save, publish, toSocial, makeImage, preview, page, aiFor };
}
export type Studio = ReturnType<typeof createStudio>;

/** Headers for serving AI-written pages: a sandbox (no scripts, forms or same-origin access), no indexing. */
export const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; img-src https: data:; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  'x-robots-tag': 'noindex',
  'cache-control': 'no-cache',
};
