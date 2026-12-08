// A polite crawler for public websites: reads robots.txt and obeys it, waits between requests, stays on
// the one site, fetches only http(s) HTML pages and keeps only page facts (title, description, first
// heading, word count, schema types, internal link count, response time) — never page text.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { FetchFn } from './google.ts';

export const USER_AGENT = 'OrdixBot/1.0 (+https://ordixit.com/bot)';

export interface PageFacts { url: string; status: number; ms: number; title: string; description: string; h1: string; words: number; schemaTypes: string[]; internalLinks: number;
  canonical: string; noindex: boolean; images: number; imagesNoAlt: number; lastmod?: string | null }
/** Site-wide facts for the site health audit: robots.txt and sitemap. */
export interface SiteFacts { robots: boolean; sitemap: boolean; sitemapUrls: number; sitemapNoLastmod: number; newestLastmod: string | null }

/** Rules from robots.txt for our bot (or *): returns a function that says whether a path may be fetched. */
export function robotsAllows(txt: string): (path: string) => boolean {
  const groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[] = [];
  let cur: (typeof groups)[number] | null = null, lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim(); if (!line) continue;
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i); if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === 'user-agent') { if (!cur || !lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); } cur.agents.push(val.toLowerCase()); lastWasAgent = true; continue; }
    lastWasAgent = false;
    if (cur && (key === 'allow' || key === 'disallow') && (val || key === 'allow')) cur.rules.push({ allow: key === 'allow', path: val });
  }
  const ours = groups.find(g => g.agents.some(a => a !== '*' && 'ordixbot'.startsWith(a))) ?? groups.find(g => g.agents.includes('*'));
  const rules = ours?.rules ?? [];
  const toRe = (p: string) => new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
  return (path: string) => {
    let best: { allow: boolean; len: number } | null = null;
    for (const r of rules) if (r.path && toRe(r.path).test(path) && (!best || r.path.length > best.len || (r.path.length === best.len && r.allow)))
      best = { allow: r.allow, len: r.path.length };
    return best ? best.allow : true;
  };
}

export const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
export const strip = (s: string) => decode(s.replace(/<[^>]+>/g, ' '));

/** Page facts from HTML (regex-based on purpose: no dependencies, and only a few fields are needed). */
export function parsePage(html: string, url: string, status: number, ms: number): PageFacts & { links: string[] } {
  const head = (re: RegExp) => decode(html.match(re)?.[1] ?? '');
  const title = head(/<title[^>]*>([\s\S]*?)<\/title>/i).slice(0, 300);
  const description = (head(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i) || head(/<meta[^>]+content=["']([^"']*)["'][^>]*name=["']description["']/i)).slice(0, 400);
  const h1 = strip(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? '').slice(0, 300);
  const body = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<noscript[\s\S]*?<\/noscript>/gi, ' ');
  const words = strip(body).split(' ').filter(w => /\w/.test(w)).length;
  const schemaTypes = new Set<string>();
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const walk = (x: unknown): void => {
        if (Array.isArray(x)) { x.forEach(walk); return; }
        if (x && typeof x === 'object') {
          const t = (x as Record<string, unknown>)['@type'];
          (Array.isArray(t) ? t : [t]).forEach(v => { if (typeof v === 'string') schemaTypes.add(v); });
          Object.values(x as Record<string, unknown>).forEach(walk);
        }
      };
      walk(JSON.parse(m[1]));
    } catch { /* ignore broken JSON-LD */ }
  }
  const canonical = (head(/<link[^>]+rel=["']canonical["'][^>]*href=["']([^"']*)["']/i) || head(/<link[^>]+href=["']([^"']*)["'][^>]*rel=["']canonical["']/i)).slice(0, 500);
  const robotsMeta = head(/<meta[^>]+name=["']robots["'][^>]*content=["']([^"']*)["']/i) || head(/<meta[^>]+content=["']([^"']*)["'][^>]*name=["']robots["']/i);
  const imgs = [...body.matchAll(/<img\b[^>]*>/gi)].map(m => m[0]);
  const imagesNoAlt = imgs.filter(t => !/\salt\s*=/i.test(t)).length;     // alt="" is fine (decorative); a missing alt isn't
  const origin = new URL(url);
  const links: string[] = [];
  for (const m of html.matchAll(/<a[^>]+href=["']([^"'#]+)["']/gi)) {
    try {
      const u = new URL(m[1], url);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && u.hostname.replace(/^www\./, '') === origin.hostname.replace(/^www\./, '')) { u.hash = ''; links.push(u.toString()); }
    } catch { /* skip bad links */ }
  }
  return { url, status, ms, title, description, h1, words, schemaTypes: [...schemaTypes].sort(), internalLinks: new Set(links).size,
    canonical, noindex: /noindex/i.test(robotsMeta), images: imgs.length, imagesNoAlt, links };
}

/** True when a host resolves only to public addresses (stops the crawler being pointed at private networks). */
export async function isPublicHost(host: string): Promise<boolean> {
  try {
    const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
    return addrs.length > 0 && addrs.every(a => !/^(10\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|0\.|::1$|f[cd]|fe80)/i.test(a.address));
  } catch { return false; }
}

export interface CrawlOptions { fetchFn?: FetchFn; maxPages?: number; delayMs?: number; checkHost?: (h: string) => Promise<boolean> }

/** Crawls up to maxPages HTML pages of one site, breadth-first from the home page and sitemap. */
/** A page address as a comparable key: host without www, path without a trailing slash, no query or fragment. */
export const pathKey = (u: string) => { try { const x = new URL(u); return x.hostname.toLowerCase().replace(/^www\./, '') + (x.pathname.replace(/\/+$/, '') || ''); } catch { return ''; } };

export async function crawlSite(domain: string, o: CrawlOptions = {}): Promise<{ pages: PageFacts[]; blocked: number; site: SiteFacts }> {
  // Redirects are followed by hand, and only within the same site, so a site can't bounce the crawler elsewhere.
  const f = o.fetchFn ?? ((u, i) => fetch(u, { ...(i as RequestInit), redirect: 'manual' }) as unknown as ReturnType<FetchFn>);
  const max = o.maxPages ?? 40, delay = o.delayMs ?? 1000;
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw new Error('Not a website domain');
  if (!(await (o.checkHost ?? isPublicHost)(domain))) throw new Error('This site isn’t on the public internet');
  const base = `https://${domain}`;
  const wait = () => new Promise(r => setTimeout(r, delay));
  const get = async (url: string) => {
    const t = Date.now();
    let r = await f(url, { headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xml;q=0.9,*/*;q=0.5' } } as never) as unknown as Response;
    for (let hops = 0; hops < 3 && r.status >= 300 && r.status < 400; hops++) {
      const loc = r.headers?.get?.('location'); if (!loc) break;
      const next = new URL(loc, url);
      if (next.hostname.replace(/^www\./, '') !== domain || !/^https?:$/.test(next.protocol)) break;
      url = next.toString();
      r = await f(url, { headers: { 'user-agent': USER_AGENT } } as never) as unknown as Response;
    }
    const text = r.ok ? await r.text() : '';
    return { status: r.status, ms: Date.now() - t, text, type: (r.headers?.get?.('content-type') ?? 'text/html') };
  };
  let allows = (_: string) => true;
  const lastmods = new Map<string, string>();
  const site: SiteFacts = { robots: false, sitemap: false, sitemapUrls: 0, sitemapNoLastmod: 0, newestLastmod: null };
  try { const r = await get(`${base}/robots.txt`); if (r.status === 200) { allows = robotsAllows(r.text); site.robots = true; } } catch { /* no robots.txt: everything allowed */ }
  const queue: string[] = [`${base}/`];
  try {
    await wait();
    const sm = await get(`${base}/sitemap.xml`);
    if (sm.status === 200 && /<(urlset|sitemapindex)/i.test(sm.text)) {
      site.sitemap = true;
      for (const m of sm.text.matchAll(/<url>([\s\S]*?)<\/url>/gi)) {
        site.sitemapUrls++;
        const lm = m[1].match(/<lastmod>\s*([^<\s]+)\s*<\/lastmod>/i)?.[1];
        const loc = m[1].match(/<loc>\s*([^<\s]+)\s*<\/loc>/i)?.[1];
        if (loc && lm && /^\d{4}-\d{2}-\d{2}/.test(lm)) lastmods.set(pathKey(loc), lm.slice(0, 25));
        if (!lm) site.sitemapNoLastmod++;
        else if (!site.newestLastmod || lm > site.newestLastmod) site.newestLastmod = lm.slice(0, 25);
      }
      for (const m of sm.text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) queue.push(m[1]);
    }
  } catch { /* no sitemap */ }
  const seen = new Set<string>(), pages: PageFacts[] = [];
  let blocked = 0;
  while (queue.length && pages.length < max) {
    const url = queue.shift()!;
    let u: URL; try { u = new URL(url); } catch { continue; }
    if (u.hostname.replace(/^www\./, '') !== domain || seen.has(u.toString())) continue;
    seen.add(u.toString());
    if (/\.(pdf|jpe?g|png|gif|webp|svg|zip|docx?|xlsx?|mp4|mp3|css|js|xml)$/i.test(u.pathname)) continue;
    if (u.pathname.startsWith('/cdn-cgi/')) continue;      // Cloudflare's own endpoints (e.g. email protection), not site pages
    if (!allows(u.pathname + u.search)) { blocked++; continue; }
    await wait();
    try {
      const r = await get(u.toString());
      if (!/html/i.test(r.type) || (r.status >= 300 && r.status < 400)) continue;   // a redirect off the site isn't followed
      const p = parsePage(r.text, u.toString(), r.status, r.ms);
      const { links, ...facts } = p;
      pages.push({ ...facts, lastmod: lastmods.get(pathKey(u.toString())) ?? null });
      for (const l of links) if (!seen.has(l)) queue.push(l);
    } catch { /* unreachable page: skip */ }
  }
  return { pages, blocked, site };
}

/** One page of a site, for the on-page check: public host only, robots.txt obeyed, redirects only within the
 *  site, HTML only, at most 2 MB. The HTML is used in memory and not kept. */
export async function fetchPage(pageUrl: string, domain: string, o: CrawlOptions = {}): Promise<{ url: string; status: number; html: string }> {
  const f = o.fetchFn ?? ((u, i) => fetch(u, { ...(i as RequestInit), redirect: 'manual' }) as unknown as ReturnType<FetchFn>);
  let u: URL; try { u = new URL(pageUrl); } catch { throw new Error('Enter the page’s full address, like https://example.com/page'); }
  const host = (h: string) => h.toLowerCase().replace(/^www\./, '');
  if (!/^https?:$/.test(u.protocol) || (host(u.hostname) !== domain && !host(u.hostname).endsWith('.' + domain)) || u.port) throw new Error(`Only pages on ${domain} can be checked`);
  if (!(await (o.checkHost ?? isPublicHost)(u.hostname))) throw new Error('This site isn’t on the public internet');
  const headers = { 'user-agent': USER_AGENT, accept: 'text/html' };
  try {
    const rb = await f(`${u.protocol}//${u.host}/robots.txt`, { headers } as never) as unknown as Response;
    if (rb.status === 200 && !robotsAllows(await rb.text())(u.pathname + u.search)) throw new Error('robots');
  } catch (e) { if ((e as Error).message === 'robots') throw new Error('The site’s robots.txt asks bots not to read this page'); }
  let r = await f(u.toString(), { headers } as never) as unknown as Response;
  for (let hops = 0; hops < 3 && r.status >= 300 && r.status < 400; hops++) {
    const loc = r.headers?.get?.('location'); if (!loc) break;
    const next = new URL(loc, u);
    if ((host(next.hostname) !== domain && !host(next.hostname).endsWith('.' + domain)) || !/^https?:$/.test(next.protocol)) throw new Error('The page redirects to another site');
    u = next; r = await f(u.toString(), { headers } as never) as unknown as Response;
  }
  if (!r.ok) throw new Error(`The page answered ${r.status}`);
  if (!/html/i.test(r.headers?.get?.('content-type') ?? 'text/html')) throw new Error('That address isn’t a web page');
  const html = await r.text();
  if (html.length > 2e6) throw new Error('That page is too large to check');
  return { url: u.toString(), status: r.status, html };
}
