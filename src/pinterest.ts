// Pinterest (073): a client's Pinterest account, connected with Pinterest's OAuth (API v5, PINTEREST_APP_ID /
// PINTEREST_APP_SECRET or the agency's own app), then image Pins on a chosen board and their numbers.
//   sign-in: https://www.pinterest.com/oauth/ (scopes boards:read, pins:read, pins:write, user_accounts:read)
//            → POST https://api.pinterest.com/v5/oauth/token (Basic client id:secret; access token ~30 days, refresh
//            token ~1 year, refreshed with grant_type=refresh_token)
//   boards: GET /v5/boards (paged by bookmark); account: GET /v5/user_account
//   post: POST /v5/pins {board_id, title, description, link, alt_text, media_source: {source_type: image_url, url}}
//         Pinterest fetches the image from its public address. Pins here are images (video Pins need Pinterest's
//         separate media upload and aren't supported yet).
//   numbers: GET /v5/pins/{id}/analytics?metric_types=IMPRESSION,SAVE,PIN_CLICK,OUTBOUND_CLICK (last 90 days at most)
// Title up to 100 characters, description up to 500, link up to 2048.
import { BRAND } from './brand.ts';

export class PinterestError extends Error {
  status: number; reconnect: boolean;
  constructor(status: number, message: string, reconnect = false) { super(message); this.status = status; this.reconnect = reconnect; }
}
export const PINTEREST_SCOPES = ['boards:read', 'pins:read', 'pins:write', 'user_accounts:read'];
export const PINTEREST_TITLE_LIMIT = 100;
export const PINTEREST_LIMIT = 500;
const API = 'https://api.pinterest.com/v5';

/** With `ads`, also asks for ads:read and ads:write (Pinterest Ads, 075; only when Ordix's app has ads access). */
export function pinterestAuthUrl(app: { clientId: string; redirectUri: string }, state: string, ads = false): string {
  const q = new URLSearchParams({ client_id: app.clientId, redirect_uri: app.redirectUri, response_type: 'code', scope: [...PINTEREST_SCOPES, ...(ads ? ['ads:read', 'ads:write'] : [])].join(','), state });
  return `https://www.pinterest.com/oauth/?${q}`;
}
/** A Pin's title: the given one, else the text's first line, cut to 100 characters. */
export function pinterestTitle(title: string | null | undefined, message: string): string {
  const t = (title?.trim() || message.split('\n').map(s => s.trim()).find(Boolean) || '').replace(/\s+/g, ' ');
  return Array.from(t).length > PINTEREST_TITLE_LIMIT ? Array.from(t).slice(0, PINTEREST_TITLE_LIMIT - 1).join('') + '…' : t;
}

export function createPinterest(fetchFn: typeof fetch = fetch) {
  async function send(url: string, init: RequestInit = {}): Promise<any> {
    let r: Response;
    try { r = await fetchFn(url, { ...init, redirect: 'error' }); }
    catch { throw new PinterestError(502, BRAND + ' couldn’t reach Pinterest. Try again.'); }
    const d: any = await r.json().catch(() => ({}));
    if (r.ok) return d;
    const msg = String(d?.message ?? d?.error_description ?? d?.error ?? '').slice(0, 300);
    if (r.status === 401 || d?.code === 2 || /invalid_grant|expired|invalid.*token/i.test(msg)) throw new PinterestError(401, 'Pinterest sign-in expired. Reconnect Pinterest.', true);
    if (r.status === 403) throw new PinterestError(403, `Pinterest refused that${msg ? `: ${msg}` : ''}. Reconnect Pinterest and allow posting, or check the board.`);
    if (r.status === 429) throw new PinterestError(429, 'Pinterest’s limit was reached. Try again in a few minutes.');
    throw new PinterestError(r.status >= 500 ? 502 : 400, `Pinterest couldn’t do that${msg ? `: ${msg}` : ` (${r.status})`}`);
  }
  const basic = (app: { clientId: string; clientSecret: string }) => `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString('base64')}`;
  const tokenCall = (app: { clientId: string; clientSecret: string }, data: Record<string, string>) =>
    send(`${API}/oauth/token`, { method: 'POST', headers: { authorization: basic(app), 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data).toString() });
  const tokens = (d: any) => ({ accessToken: String(d.access_token), expiresIn: Number(d.expires_in ?? 2592000),
    refreshToken: d.refresh_token ? String(d.refresh_token) : null, refreshExpiresIn: d.refresh_token_expires_in ? Number(d.refresh_token_expires_in) : null });
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  return {
    /** The code from the redirect → tokens and the account's name. */
    async exchangeCode(app: { clientId: string; clientSecret: string; redirectUri: string }, code: string) {
      const t = tokens(await tokenCall(app, { grant_type: 'authorization_code', code, redirect_uri: app.redirectUri }));
      const me = await send(`${API}/user_account`, { headers: auth(t.accessToken) });
      const username = String(me.username ?? '');
      return { ...t, user: { id: String(me.id ?? username), username } };
    },
    /** A new access token (Pinterest may hand out a new refresh token too). */
    async refresh(app: { clientId: string; clientSecret: string }, refreshToken: string) {
      return tokens(await tokenCall(app, { grant_type: 'refresh_token', refresh_token: refreshToken }));
    },
    /** The account's boards (up to 500), secret ones marked. */
    async boards(token: string): Promise<{ id: string; label: string }[]> {
      const out: { id: string; label: string }[] = [];
      let bookmark = '';
      for (let i = 0; i < 5; i++) {
        const d = await send(`${API}/boards?${new URLSearchParams({ page_size: '100', ...(bookmark ? { bookmark } : {}) })}`, { headers: auth(token) });
        for (const b of d.items ?? []) out.push({ id: String(b.id), label: `${String(b.name ?? 'Board').slice(0, 150)}${b.privacy === 'SECRET' ? ' (secret)' : ''}` });
        if (!d.bookmark) break;
        bookmark = String(d.bookmark);
      }
      return out;
    },
    /** Creates an image Pin on a board; returns its id and address. */
    async pin(token: string, p: { board: string; title: string; description: string; link?: string; image: string; alt?: string }): Promise<{ id: string; url: string }> {
      const body: Record<string, unknown> = { board_id: p.board, title: p.title, description: p.description, media_source: { source_type: 'image_url', url: p.image } };
      if (p.link) body.link = p.link;
      if (p.alt) body.alt_text = p.alt.slice(0, 500);
      const d = await send(`${API}/pins`, { method: 'POST', headers: { ...auth(token), 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const id = String(d.id);
      return { id, url: `https://www.pinterest.com/pin/${encodeURIComponent(id)}/` };
    },
    /** Impressions (views), saves (shares) and clicks over the last 90 days, one Pin at a time. */
    async metrics(token: string, ids: string[], today = new Date()): Promise<Record<string, { views: number | null; likes: number | null; comments: number | null; shares: number | null }>> {
      const day = (d: Date) => d.toISOString().slice(0, 10);
      const q = new URLSearchParams({ start_date: day(new Date(today.getTime() - 89 * 86400000)), end_date: day(today), metric_types: 'IMPRESSION,SAVE,PIN_CLICK,OUTBOUND_CLICK' });
      const out: Record<string, { views: number | null; likes: number | null; comments: number | null; shares: number | null }> = {};
      for (const id of ids) {
        const d = await send(`${API}/pins/${encodeURIComponent(id)}/analytics?${q}`, { headers: auth(token) });
        const s = d?.all?.summary_metrics ?? {};
        const n = (k: string) => Number.isFinite(Number(s[k])) ? Number(s[k]) : null;
        out[id] = { views: n('IMPRESSION'), likes: null, comments: null, shares: n('SAVE') };
      }
      return out;
    },
  };
}
export type Pinterest = ReturnType<typeof createPinterest>;
