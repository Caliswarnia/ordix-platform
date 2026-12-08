// Local SEO (027): business listings and map-pack rankings from the agency's own DataForSEO account.
//   - the client's official name, address and phone (NAP), edited in the Local tab (SEO edit);
//   - "Find on Google" (SEO edit, at most 5 a day): the Google Business Profile as Google shows it (title, address, phone,
//     website, category, rating, reviews, claimed), from DataForSEO's Business Data API; its map position is kept;
//   - the listings check: the official details against the Google profile and the client's own home page
//     (phone and address, schema.org too), with search links to check Yelp, BBB, Facebook, Apple Maps and Bing by hand;
//   - map-pack rank grids: up to 20 local keywords per client, each on a 3x3, 5x5 or 7x7 grid of points around the
//     business, Google Maps' top 20 at each point; weekly (scheduled) or "Scan now" (once a day per keyword).
// Every pull is recorded in market_data_pulls with what DataForSEO charged.
import { query, asMember, type DbConfig } from './db.ts';
import { pullGate } from './budget.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import { dataForSeo, bare } from './marketdata.ts';
import { fetchPage, strip, decode, type CrawlOptions } from './crawl.ts';
import { cleanKeyword } from './keywords.ts';
import { BRAND } from './brand.ts';

type Member = SignedIn & { workspace: Workspace };
type Point = { lat: number; lng: number; rank: number | null; first: string | null };
const round = (n: unknown, d = 0) => { const x = Number(n); return Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null; };
const text = (v: unknown, max: number) => String(v ?? '').replace(/[\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Digits only, without a leading US country code. */
export function normPhone(p: unknown): string {
  const d = String(p ?? '').replace(/\D/g, '');
  return d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
}
const ABBR: Record<string, string> = { street: 'st', avenue: 'ave', boulevard: 'blvd', road: 'rd', drive: 'dr', lane: 'ln', court: 'ct', place: 'pl', suite: 'ste',
  highway: 'hwy', parkway: 'pkwy', north: 'n', south: 's', east: 'e', west: 'w', northeast: 'ne', northwest: 'nw', southeast: 'se', southwest: 'sw', apartment: 'apt',
  building: 'bldg', floor: 'fl', circle: 'cir', terrace: 'ter', trail: 'trl', square: 'sq', unit: 'ste', '#': 'ste' };
/** Lowercase words with common street abbreviations, no punctuation, no country. */
export function normAddress(a: unknown): string {
  return String(a ?? '').toLowerCase().replace(/#/g, ' # ').replace(/[.,]/g, ' ').replace(/\b(usa|united states|us)\s*$/, '').split(/\s+/).filter(Boolean)
    .map(w => ABBR[w] ?? w).join(' ').trim();
}
/** Same address: same street number and the same words, allowing the shorter to be contained in the longer (e.g. without the ZIP). */
export function sameAddress(a: string, b: string): boolean {
  const x = normAddress(a), y = normAddress(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  const num = (v: string) => v.match(/^\d+/)?.[0];
  return num(s) === num(l) && l.startsWith(s.split(' ').slice(0, 3).join(' ')) && s.split(' ').every(w => l.split(' ').includes(w));
}

/** Grid points (row by row from the north-west) around a centre, `spacing` km apart. */
export function gridPoints(lat: number, lng: number, size: number, spacingKm: number): { lat: number; lng: number }[] {
  const half = (size - 1) / 2, dLat = spacingKm / 111, dLng = spacingKm / (111 * Math.max(0.01, Math.cos(lat * Math.PI / 180)));
  const out: { lat: number; lng: number }[] = [];
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++)
    out.push({ lat: Math.round((lat + (half - r) * dLat) * 1e6) / 1e6, lng: Math.round((lng + (c - half) * dLng) * 1e6) / 1e6 });
  return out;
}
/** The business's position in a Google Maps results list (by its Google id, else its website), and who is first. */
export function findInMaps(items: any[], cid: string | null, domain: string): { rank: number | null; first: string | null } {
  const own = bare(domain);
  const list = items.filter(i => i?.type === 'maps_search').sort((a, b) => Number(a.rank_group) - Number(b.rank_group));
  const hit = list.find(i => (cid && String(i.cid ?? '') === cid) || (own && bare(i.domain ?? i.url ?? '') === own));
  const rank = hit ? Number(hit.rank_group ?? hit.rank_absolute) : NaN;
  return { rank: Number.isInteger(rank) && rank >= 1 && rank <= 20 ? rank : null, first: list[0] ? text(list[0].title, 120) || null : null };
}
/** Phones and addresses a home page shows (visible text and schema.org). */
export function pageNap(html: string): { phones: string[]; addresses: string[] } {
  const phones = new Set<string>(), addresses = new Set<string>();
  for (const m of html.matchAll(/href=["']tel:([^"']+)["']/gi)) phones.add(normPhone(decodeURIComponent(m[1])));
  for (const m of html.matchAll(/"telephone"\s*:\s*"([^"]+)"/gi)) phones.add(normPhone(m[1]));
  const body = strip(html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' '));
  for (const m of body.matchAll(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g)) phones.add(normPhone(m[0]));
  for (const m of html.matchAll(/"streetAddress"\s*:\s*"([^"]+)"[\s\S]{0,300}?"addressLocality"\s*:\s*"([^"]+)"/gi)) addresses.add(decode(`${m[1]} ${m[2]}`));
  for (const m of body.matchAll(/\b\d{1,6}\s+[A-Za-z0-9.' ]{2,40}\b(?:street|st|avenue|ave|boulevard|blvd|road|rd|drive|dr|lane|ln|way|court|ct|place|pl|parkway|pkwy|highway|hwy)\b\.?(?:[ ,]+(?:suite|ste|unit|#)\s*[\w-]+)?/gi))
    addresses.add(m[0].trim());
  return { phones: [...phones].filter(p => p.length === 10).slice(0, 20), addresses: [...addresses].slice(0, 20) };
}

export function createLocal(o: { db: DbConfig; secrets: SecretStore; fetchFn?: typeof fetch; crawl?: CrawlOptions }) {
  const f = o.fetchFn ?? fetch;
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, lvl: 'view' | 'edit') => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can('seo', :'l'));`, { c: clientId, l: lvl }))
      throw new AuthError(403, lvl === 'view' ? 'Your role doesn’t include SEO for this client' : 'Your role doesn’t allow this');
  };
  const client = (clientId: string) => q<{ agencyId: string; domain: string | null; name: string } | null>(
    `SELECT json_build_object('agencyId', agency_id, 'domain', domain, 'name', name) FROM clients WHERE id = :'c'::uuid;`, { c: clientId });
  const credFor = (agencyId: string) => {
    const ref = q<string | null>(`SELECT to_json(secret_ref) FROM agency_api_keys WHERE agency_id = :'a'::uuid AND provider = 'dataforseo';`, { a: agencyId });
    if (!ref) throw new AuthError(409, 'Add the agency’s DataForSEO API login first (Competitors tab, owner only)');
    return o.secrets.get(ref);
  };
  const record = (actor: string, clientId: string, kind: string, cost: number, result: object, error: string | null = null) =>
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO market_data_pulls (agency_id, client_id, kind, pulled_by, cost_usd, result, error)
         SELECT agency_id, id, :'k', :'actor', :'cost'::numeric, :'r'::jsonb, nullif(:'e', '') FROM clients WHERE id = :'c'::uuid;
       SELECT 'null'::json; COMMIT;`, { actor, c: clientId, k: kind, cost: cost.toFixed(4), r: JSON.stringify(result), e: error ?? '' });
  const pulls = (clientId: string, kind: string, hours: number) =>
    q<number>(`SELECT to_json(count(*)) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind = :'k' AND error IS NULL AND pulled_at > now() - make_interval(hours => :'h'::int);`, { c: clientId, k: kind, h: String(hours) });
  const profile = (clientId: string) => q<{ name: string; address: string; phone: string; website: string; gbp: any; cid: string | null; lat: number | null; lng: number | null } | null>(
    `SELECT json_build_object('name', name, 'address', address, 'phone', phone, 'website', website, 'gbp', gbp, 'cid', cid, 'lat', lat, 'lng', lng) FROM local_profiles WHERE client_id = :'c'::uuid;`, { c: clientId });

  /** The official name, address, phone and website (SEO edit). */
  function saveProfile(m: Member, clientId: string, p: { name: string; address: string; phone: string; website: string }) {
    need(m, clientId, 'edit');
    const v = { name: text(p.name, 200), address: text(p.address, 300), phone: text(p.phone, 40), website: text(p.website, 300) };
    if (!v.name) throw new AuthError(400, 'Enter the business name as it appears on Google');
    if (v.phone && normPhone(v.phone).length < 7) throw new AuthError(400, 'Enter a full phone number');
    if (v.website && !/^https?:\/\/[^\s/]+\.[^\s]+$/i.test(v.website)) throw new AuthError(400, 'Enter the website’s full address, like https://example.com');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       INSERT INTO local_profiles (client_id, agency_id, name, address, phone, website, updated_by)
         SELECT id, agency_id, :'n', :'a', :'p', :'w', :'actor' FROM clients WHERE id = :'c'::uuid
       ON CONFLICT (client_id) DO UPDATE SET name = EXCLUDED.name, address = EXCLUDED.address, phone = EXCLUDED.phone, website = EXCLUDED.website,
         updated_by = EXCLUDED.updated_by, updated_at = now();
       SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, n: v.name, a: v.address, p: v.phone, w: v.website });
    return { ok: true };
  }

  /** Finds the business on Google (Business Data API) and keeps its profile and map position. At most 5 a day. */
  async function findBusiness(m: Member, clientId: string) {
    need(m, clientId, 'edit');
    const c = client(clientId); if (!c) throw new AuthError(404, 'Not found');
    const p = profile(clientId);
    if (!p?.name) throw new AuthError(400, 'Save the business name and address first');
    pullGate(o.db, clientId, { daily: () => { if (pulls(clientId, 'gbp_info', 24) >= 5) throw new AuthError(429, 'That’s 5 lookups for this client today. Try again tomorrow.'); } });
    const cred = credFor(c.agencyId);
    let cost = 0;
    try {
      const r = await dataForSeo(f, cred, 'POST', '/business_data/google/my_business_info/live',
        { keyword: `${p.name} ${p.address}`.trim().slice(0, 700), location_name: 'United States', language_code: 'en' });
      cost += r.cost;
      const i = (r.result?.items ?? [])[0];
      if (!i) throw new AuthError(404, 'Google didn’t return a business profile for that name and address. Check them against Google Maps.');
      const lat = Number(i.latitude), lng = Number(i.longitude);
      const gbp = { title: text(i.title, 200), address: text(i.address, 300), phone: text(i.phone, 40), url: text(i.url, 500), domain: bare(text(i.domain, 253)),
        category: text(i.category, 120), extraCategories: (i.additional_categories ?? []).slice(0, 10).map((x: unknown) => text(x, 120)),
        rating: round(i.rating?.value, 1), reviews: round(i.rating?.votes_count) ?? 0, claimed: i.is_claimed === true, placeId: text(i.place_id, 200),
        hours: !!i.work_time?.work_hours?.timetable, photos: round(i.total_photos) ?? null, description: !!text(i.description, 10) };
      const cid = /^[0-9]{1,25}$/.test(String(i.cid ?? '')) ? String(i.cid) : '';
      const ok = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
      q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
         UPDATE local_profiles SET gbp = :'g'::jsonb, cid = nullif(:'cid', ''), lat = nullif(:'lat', '')::numeric, lng = nullif(:'lng', '')::numeric, gbp_at = now(),
           updated_by = :'actor', updated_at = now() WHERE client_id = :'c'::uuid;
         SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, g: JSON.stringify(gbp), cid, lat: ok ? lat.toFixed(6) : '', lng: ok ? lng.toFixed(6) : '' });
      record(m.email, clientId, 'gbp_info', cost, gbp);
      return { gbp, cost: round(cost, 4) };
    } catch (e) { if (e instanceof AuthError) record(m.email, clientId, 'gbp_info', cost, {}, e.message); throw e; }
  }

  /** Name, address and phone: official vs Google vs the client's home page, plus where to check by hand. Nothing is spent. */
  async function audit(m: Member, clientId: string) {
    need(m, clientId, 'edit');
    const c = client(clientId); if (!c) throw new AuthError(404, 'Not found');
    const p = profile(clientId);
    if (!p?.name) throw new AuthError(400, 'Save the business name and address first');
    const checks: { label: string; ok: boolean | null; detail: string }[] = [];
    const g = p.gbp;
    if (g) {
      const nm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      checks.push({ label: 'Google name matches', ok: nm(g.title) === nm(p.name), detail: g.title });
      checks.push({ label: 'Google address matches', ok: p.address ? sameAddress(p.address, g.address) : null, detail: g.address || '(none on Google)' });
      checks.push({ label: 'Google phone matches', ok: p.phone ? normPhone(p.phone) === normPhone(g.phone) : null, detail: g.phone || '(none on Google)' });
      const site = bare(p.website || c.domain || '');
      checks.push({ label: 'Google links to the website', ok: site ? g.domain === site : null, detail: g.url || '(no website on Google)' });
      checks.push({ label: 'Profile is claimed', ok: !!g.claimed, detail: g.claimed ? 'Claimed' : 'Not claimed: claim it at business.google.com' });
      checks.push({ label: 'Hours listed', ok: !!g.hours, detail: g.hours ? 'Listed' : 'Add opening hours' });
      checks.push({ label: 'Description written', ok: !!g.description, detail: g.description ? 'Written' : 'Add a business description' });
      checks.push({ label: 'Reviews', ok: (g.reviews ?? 0) >= 10, detail: `${g.reviews ?? 0} reviews${g.rating ? `, ${g.rating} stars` : ''}` });
    } else checks.push({ label: 'Google Business Profile', ok: null, detail: 'Use “Find on Google” first' });
    const domain = bare(p.website || c.domain || '');
    if (domain) {
      try {
        const pg = await fetchPage(`https://${domain}/`, domain, o.crawl);
        const nap = pageNap(pg.html);
        checks.push({ label: 'Website shows the phone', ok: p.phone ? nap.phones.includes(normPhone(p.phone)) : null,
          detail: nap.phones.length ? nap.phones.map(x => `(${x.slice(0, 3)}) ${x.slice(3, 6)}-${x.slice(6)}`).slice(0, 3).join(', ') : 'No phone found on the home page' });
        checks.push({ label: 'Website shows the address', ok: p.address ? nap.addresses.some(a => sameAddress(a, p.address) || normAddress(p.address).startsWith(normAddress(a))) : null,
          detail: nap.addresses[0] ?? 'No street address found on the home page' });
        checks.push({ label: 'LocalBusiness schema', ok: /application\/ld\+json[^>]*>[^<]*("streetAddress"|"telephone")/i.test(pg.html),
          detail: 'schema.org markup naming the business, address and phone' });
      } catch (e) { checks.push({ label: 'Website', ok: null, detail: (e as Error).message || BRAND + ' couldn’t read the home page' }); }
    }
    const qy = encodeURIComponent(`${p.name} ${p.address}`.trim());
    const links = [
      { name: 'Yelp', url: `https://www.yelp.com/search?find_desc=${encodeURIComponent(p.name)}&find_loc=${encodeURIComponent(p.address)}` },
      { name: 'BBB', url: `https://www.bbb.org/search?find_text=${encodeURIComponent(p.name)}&find_loc=${encodeURIComponent(p.address)}` },
      { name: 'Facebook', url: `https://www.facebook.com/search/pages/?q=${encodeURIComponent(p.name)}` },
      { name: 'Apple Maps', url: `https://maps.apple.com/?q=${qy}` },
      { name: 'Bing Places', url: `https://www.bing.com/maps?q=${qy}` },
      { name: 'Google Maps', url: `https://www.google.com/maps/search/?api=1&query=${qy}` }];
    return { checks, links, score: Math.round(100 * checks.filter(x => x.ok).length / Math.max(1, checks.filter(x => x.ok !== null).length)) };
  }

  function addKeyword(m: Member, clientId: string, keywordIn: string, gridIn: unknown, spacingIn: unknown) {
    need(m, clientId, 'edit');
    const keyword = cleanKeyword(keywordIn), grid = [3, 5, 7].includes(Number(gridIn)) ? Number(gridIn) : 5;
    const sp = Number(spacingIn), spacing = Number.isFinite(sp) && sp >= 0.2 && sp <= 10 ? Math.round(sp * 10) / 10 : 1;
    if (keyword.length < 2) throw new AuthError(400, 'Enter a keyword, like “plumber” or “emergency plumber”');
    try {
      return q<{ id: string }>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
        INSERT INTO local_keywords (agency_id, client_id, keyword, grid, spacing_km, added_by) SELECT agency_id, id, :'k', :'g'::int, :'s'::numeric, :'actor' FROM clients WHERE id = :'c'::uuid
          ON CONFLICT (client_id, keyword) DO UPDATE SET active = true, grid = EXCLUDED.grid, spacing_km = EXCLUDED.spacing_km RETURNING json_build_object('id', id);
        COMMIT;`, { actor: m.email, c: clientId, k: keyword, g: String(grid), s: String(spacing) });
    } catch (e) {
      if (/up to 20 local keywords/.test(String((e as { stderr?: string }).stderr ?? ''))) throw new AuthError(400, 'A client can track up to 20 local keywords. Pause some first.');
      throw new AuthError(400, 'Check the keyword and try again');
    }
  }
  function setActive(m: Member, id: string, active: boolean) {
    const c = as<string | null>(m, `SELECT to_json(client_id) FROM local_keywords WHERE id = :'i'::uuid;`, { i: id });
    if (!c) throw new AuthError(404, 'Not found');
    need(m, c, 'edit');
    try {
      q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
         UPDATE local_keywords SET active = :'a'::boolean WHERE id = :'i'::uuid; SELECT 'null'::json; COMMIT;`, { actor: m.email, i: id, a: String(active) });
    } catch { throw new AuthError(400, 'A client can track up to 20 local keywords. Pause some first.'); }
  }

  /** One grid scan: Google Maps' top 20 at each point, 5 at a time. Recorded as a scan and as a pull with its cost. */
  const scanning = new Set<string>();
  async function scanKeyword(keywordId: string, actor: string) {
    const k = q<{ clientId: string; keyword: string; grid: number; spacing: number } | null>(`SELECT json_build_object('clientId', client_id, 'keyword', keyword, 'grid', grid, 'spacing', spacing_km)
      FROM local_keywords WHERE id = :'i'::uuid;`, { i: keywordId });
    if (!k) throw new AuthError(404, 'Not found');
    const c = client(k.clientId)!, p = profile(k.clientId);
    if (p?.lat == null || p?.lng == null) throw new AuthError(400, 'Use “Find on Google” first, so ' + BRAND + ' knows where the business is');
    if (scanning.has(keywordId)) throw new AuthError(409, 'Already scanning');
    const cred = credFor(c.agencyId);
    scanning.add(keywordId);
    let cost = 0;
    try {
      const pts = gridPoints(Number(p.lat), Number(p.lng), k.grid, Number(k.spacing));
      const domain = bare(p.website || c.domain || p.gbp?.domain || '');
      const points: Point[] = new Array(pts.length);
      for (let i = 0; i < pts.length; i += 5) await Promise.all(pts.slice(i, i + 5).map(async (pt, j) => {
        const r = await dataForSeo(f, cred, 'POST', '/serp/google/maps/live/advanced', { keyword: k.keyword, location_coordinate: `${pt.lat},${pt.lng},15z`, language_code: 'en', depth: 20 });
        cost += r.cost;
        points[i + j] = { ...pt, ...findInMaps(r.result?.items ?? [], p.cid, domain) };
      }));
      const ranks = points.map(x => x.rank).filter((x): x is number => x !== null);
      const sum = { found: ranks.length, top3: ranks.filter(x => x <= 3).length, avg: ranks.length ? round(ranks.reduce((a, b) => a + b, 0) / ranks.length, 1) : null };
      q(`INSERT INTO local_scans (keyword_id, scanned_by, grid, spacing_km, points, avg_rank, found, top3, cost_usd)
         VALUES (:'i'::uuid, :'actor', :'g'::int, :'s'::numeric, :'p'::jsonb, nullif(:'avg', '')::numeric, :'f'::int, :'t'::int, :'cost'::numeric); SELECT 'null'::json;`,
        { i: keywordId, actor, g: String(k.grid), s: String(k.spacing), p: JSON.stringify(points), avg: sum.avg === null ? '' : String(sum.avg), f: String(sum.found), t: String(sum.top3), cost: cost.toFixed(4) });
      record(actor, k.clientId, 'map_grid', cost, { keyword: k.keyword, grid: k.grid, ...sum });
      return { keyword: k.keyword, points, ...sum, cost: round(cost, 4) };
    } catch (e) { if (e instanceof AuthError) record(actor, k.clientId, 'map_grid', cost, { keyword: k.keyword }, e.message); throw e; }
    finally { scanning.delete(keywordId); }
  }
  async function scanNow(m: Member, keywordId: string) {
    const c = as<string | null>(m, `SELECT to_json(client_id) FROM local_keywords WHERE id = :'i'::uuid;`, { i: keywordId });
    if (!c) throw new AuthError(404, 'Not found');
    need(m, c, 'edit');
    pullGate(o.db, c, { daily: () => { if (q<boolean>(`SELECT to_json(EXISTS (SELECT 1 FROM local_scans WHERE keyword_id = :'i'::uuid AND scanned_at > now() - interval '20 hours'));`, { i: keywordId }))
      throw new AuthError(429, 'Scanned today already. The grid below is current; try again tomorrow.'); }, last: () => q<string | null>(`SELECT to_json(max(scanned_at)) FROM local_scans WHERE keyword_id = :'i'::uuid;`, { i: keywordId }) });
    return scanKeyword(keywordId, m.email);
  }
  /** The weekly job: active keywords not scanned in 7 days, where the agency has DataForSEO and may act (billing). 20 a pass. */
  async function runDue(): Promise<number> {
    const due = q<string[]>(`SELECT coalesce(json_agg(k.id), '[]') FROM (SELECT k.id FROM local_keywords k JOIN clients c ON c.id = k.client_id JOIN agencies a ON a.id = c.agency_id
        JOIN local_profiles p ON p.client_id = k.client_id
      WHERE k.active AND c.archived_at IS NULL AND a.status = 'active' AND agency_may_act(a.id) AND p.lat IS NOT NULL
        AND EXISTS (SELECT 1 FROM agency_api_keys x WHERE x.agency_id = a.id AND x.provider = 'dataforseo')
        AND NOT EXISTS (SELECT 1 FROM local_scans s WHERE s.keyword_id = k.id AND s.scanned_at > now() - interval '7 days')
      ORDER BY k.created_at LIMIT 20) k;`);
    for (const id of due) { try { await scanKeyword(id, 'system:map-grid'); } catch (e) { if (!(e instanceof AuthError)) console.error(e); } }
    return due.length;
  }

  function overview(m: Member, clientId: string) {
    need(m, clientId, 'view');
    const d = as<Record<string, any>>(m, `SELECT json_build_object(
      'edit', current_can('seo', 'edit'),
      'connected', EXISTS (SELECT 1 FROM clients c JOIN agency_api_keys k ON k.agency_id = c.agency_id AND k.provider = 'dataforseo' WHERE c.id = :'c'::uuid),
      'profile', (SELECT json_build_object('name', name, 'address', address, 'phone', phone, 'website', website, 'gbp', gbp, 'lat', lat, 'lng', lng, 'gbpAt', gbp_at,
                  'updatedBy', updated_by, 'updatedAt', updated_at) FROM local_profiles WHERE client_id = :'c'::uuid),
      'lastError', (SELECT json_build_object('at', pulled_at, 'kind', kind, 'error', error) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind IN ('gbp_info', 'map_grid') ORDER BY pulled_at DESC LIMIT 1),
      'spentThisMonth', (SELECT coalesce(sum(cost_usd), 0) FROM market_data_pulls WHERE client_id = :'c'::uuid AND kind IN ('gbp_info', 'map_grid') AND pulled_at > date_trunc('month', now())),
      'keywords', (SELECT coalesce(json_agg(x ORDER BY x.active DESC, x.keyword), '[]') FROM (
        SELECT k.id, k.keyword, k.grid, k.spacing_km AS spacing, k.active,
          (SELECT json_build_object('at', s.scanned_at, 'grid', s.grid, 'points', s.points, 'avg', s.avg_rank, 'found', s.found, 'top3', s.top3)
             FROM local_scans s WHERE s.keyword_id = k.id ORDER BY s.scanned_at DESC LIMIT 1) AS latest,
          (SELECT coalesce(json_agg(json_build_object('at', h.scanned_at, 'avg', h.avg_rank, 'top3', h.top3, 'found', h.found) ORDER BY h.scanned_at), '[]')
             FROM (SELECT * FROM local_scans s WHERE s.keyword_id = k.id ORDER BY s.scanned_at DESC LIMIT 12) h) AS history
        FROM local_keywords k WHERE k.client_id = :'c'::uuid) x));`, { c: clientId });
    return { ...d, spentThisMonth: Number(d.spentThisMonth) };
  }

  return { saveProfile, findBusiness, audit, addKeyword, setActive, scanNow, runDue, overview };
}
export type Local = ReturnType<typeof createLocal>;
