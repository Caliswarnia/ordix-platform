// Site platform connectors (016): approved site-health fixes applied straight to a client's WordPress or Webflow
// site, instead of becoming tasks. Ordix changes only titles and meta descriptions (too long, too short or missing; the
// AI's text when it wrote one, 040), page by page:
//   - WordPress (REST API, application password): the page or post is found by its address, and the SEO plugin's
//     title or description field (Yoast, Rank Math or SEOPress) is set to the approved text. The plugin's fields
//     must be open to the WordPress API; Ordix shows a short snippet that does that when they aren't. Saving in
//     WordPress is live at once.
//   - Webflow (Data API v2, site token with Pages and Sites read/write): the static page with that address gets
//     its SEO title or description updated, only when the page's current text in Webflow matches the live page.
//     Then the site is published, or the change is left staged for someone to publish in Webflow (the next audit
//     closes the fix once it's live). Publishing in Webflow also publishes any other unpublished Webflow changes.
// Applying changes the live site, so it follows the agency's live_actions setting (the same rule as merging a
// site-fix pull request): 'immediate' lets site edit apply, 'approve_first' needs site approve. Staging a Webflow
// change without publishing needs only site edit. Anything Ordix can't place exactly is skipped with the reason.
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import { CMS_KEYS } from './sitehealth.ts';
import { BRAND } from './brand.ts';

type Member = SignedIn & { workspace: Workspace };
type Res = { status: number; data: any; location?: string | null };
interface Fix { id: string; key: string; url: string | null; title: string; suggestion: string; current: string }
interface Site { platform: 'wordpress' | 'webflow'; siteUrl: string; siteId: string; username: string; plugin: string; ref: string; domain: string | null }

export const CMS_FIXABLE = CMS_KEYS;
/** The SEO plugin fields Ordix writes, per plugin. */
export const WP_FIELDS: Record<string, { title: string; desc: string; name: string }> = {
  yoast: { title: '_yoast_wpseo_title', desc: '_yoast_wpseo_metadesc', name: 'Yoast SEO' },
  rankmath: { title: 'rank_math_title', desc: 'rank_math_description', name: 'Rank Math' },
  seopress: { title: '_seopress_titles_title', desc: '_seopress_titles_desc', name: 'SEOPress' },
};
/** A must-use plugin that opens the SEO plugin's two fields to the WordPress API for people who can edit the post. */
export function wpSnippet(plugin: string): string {
  const f = WP_FIELDS[plugin] ?? WP_FIELDS.yoast;
  return `<?php\n// Lets ${BRAND} (and other apps signed in as an editor) set the ${f.name} title and meta description.\n` +
    `// Save as wp-content/mu-plugins/ordix-seo-fields.php\nadd_action('init', function () {\n` +
    `  foreach (['${f.title}', '${f.desc}'] as $key) {\n    foreach (['post', 'page'] as $type) {\n` +
    `      register_post_meta($type, $key, ['type' => 'string', 'single' => true, 'show_in_rest' => true,\n` +
    `        'auth_callback' => function ($allowed, $meta_key, $post_id) { return current_user_can('edit_post', $post_id); }]);\n    }\n  }\n});\n`;
}
const trimPath = (p: string) => (p.replace(/[?#].*$/, '').replace(/\/+$/, '') || '/');

export function createSiteCms(o: { db: DbConfig; secrets: SecretStore; mayPublish: (m: Member, clientId: string) => boolean; fetchFn?: typeof fetch }) {
  const f = o.fetchFn ?? fetch;
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const need = (m: Member, clientId: string, area: string, lvl: string) => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can(:'a', :'l'));`, { c: clientId, a: area, l: lvl }))
      throw new AuthError(403, 'Your role doesn’t allow this');
  };
  const call = async (url: string, init: { method?: string; headers: Record<string, string>; body?: unknown }): Promise<Res> => {
    const r = await f(url, { method: init.method ?? 'GET', redirect: 'manual', headers: { accept: 'application/json', 'user-agent': 'Ordix', ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body) });
    return { status: r.status, data: await r.json().catch(() => ({})), location: r.headers.get('location') };
  };
  const wp = (site: { siteUrl: string; username: string }, password: string) => (method: string, path: string, body?: unknown) =>
    call(`${site.siteUrl}/wp-json${path}`, { method, body, headers: { authorization: `Basic ${Buffer.from(`${site.username}:${password}`).toString('base64')}` } });
  const wf = (token: string) => (method: string, path: string, body?: unknown) =>
    call(`https://api.webflow.com/v2${path}`, { method, body, headers: { authorization: `Bearer ${token}` } });
  const fail = (name: string, r: Res, what: string): never => {
    if (r.status >= 300 && r.status < 400) throw new AuthError(502, `${name} sent ${BRAND} to another address (${String(r.location ?? '').slice(0, 120)}). Connect the site with that address.`);
    if (r.status === 401) throw new AuthError(502, `${name} rejected the sign-in. Connect the site again with a new ${name === 'WordPress' ? 'application password' : 'token'}.`);
    if (r.status === 403) throw new AuthError(502, `${name} refused to ${what}. ${name === 'WordPress' ? 'The WordPress user needs to be an Editor or Administrator.' : 'The token needs Pages and Sites: read and write.'}`);
    if (r.status === 429) throw new AuthError(429, `${name} asked ${BRAND} to slow down. Try again in a minute.`);
    throw new AuthError(502, `${name} couldn’t ${what} (${r.status}${r.data?.message ? `: ${String(r.data.message).slice(0, 120)}` : ''}).`);
  };
  const siteOf = (clientId: string) => q<Site | null>(`SELECT to_json(x) FROM (SELECT s.platform, s.site_url AS "siteUrl", s.site_id AS "siteId", s.username,
      s.seo_plugin AS plugin, s.secret_ref AS ref, c.domain FROM client_cms s JOIN clients c ON c.id = s.client_id WHERE s.client_id = :'c'::uuid) x;`, { c: clientId });
  const domainOf = (clientId: string) => q<string | null>(`SELECT to_json(domain) FROM clients WHERE id = :'c'::uuid;`, { c: clientId });
  const sameSite = (host: string, domain: string | null) => !domain || host === domain || host === `www.${domain}` || `www.${host}` === domain;

  /** Connected accounts edit: the client's WordPress or Webflow site, checked with the platform before it's saved. */
  async function connect(m: Member, clientId: string, b: { platform: string; siteUrl?: string; username?: string; password?: string; token?: string; siteId?: string }) {
    need(m, clientId, 'accounts', 'edit');
    const domain = domainOf(clientId);
    let row: { platform: string; siteUrl: string; siteId: string; siteName: string; username: string; plugin: string }, secret: string;
    if (b.platform === 'wordpress') {
      let u: URL;
      try { u = new URL((b.siteUrl ?? '').trim().replace(/^(?!https?:\/\/)/, 'https://')); } catch { throw new AuthError(400, 'Enter the site address, e.g. https://example.com'); }
      if (u.protocol !== 'https:') throw new AuthError(400, 'The site must use https so the password is never sent in the clear');
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) || /^[0-9.]+$/.test(u.hostname)) throw new AuthError(400, 'Enter the site’s public address, e.g. https://example.com');
      if (!sameSite(u.hostname.toLowerCase(), domain)) throw new AuthError(400, `That address isn’t this client’s website (${domain})`);
      const siteUrl = `https://${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '').replace(/\/wp-admin.*$/, '')}`;
      const username = (b.username ?? '').trim(), password = (b.password ?? '').trim();
      if (!username || password.replace(/\s/g, '').length < 16) throw new AuthError(400, 'Enter the WordPress username and an application password (Users → Profile → Application Passwords)');
      const api = wp({ siteUrl, username }, password);
      const me = await api('GET', '/wp/v2/users/me?context=edit');
      if (me.status === 404) throw new AuthError(400, BRAND + ' couldn’t find the WordPress API at that address');
      if (me.status !== 200) fail('WordPress', me, 'sign in');
      const caps = me.data?.capabilities ?? {};
      if (!caps.edit_pages || !caps.edit_posts || !caps.edit_others_pages) throw new AuthError(400, 'This WordPress user can’t edit every page. Use an Editor or Administrator.');
      const idx = await api('GET', '/');
      const ns: string[] = Array.isArray(idx.data?.namespaces) ? idx.data.namespaces : [];
      const plugin = ns.includes('yoast/v1') ? 'yoast' : ns.includes('rankmath/v1') ? 'rankmath' : ns.includes('seopress/v1') ? 'seopress' : '';
      row = { platform: 'wordpress', siteUrl, siteId: '', siteName: String(idx.data?.name ?? '').slice(0, 200), username, plugin };
      secret = password;
    } else if (b.platform === 'webflow') {
      const token = (b.token ?? '').trim();
      if (token.length < 20) throw new AuthError(400, 'Paste a Webflow site API token (Site settings → Apps & integrations → API access)');
      const api = wf(token);
      const sites = await api('GET', '/sites');
      if (sites.status !== 200) fail('Webflow', sites, 'list the sites');
      const list: { id: string; displayName?: string; shortName?: string; customDomains?: { id: string; url: string }[] }[] = sites.data?.sites ?? [];
      const want = (b.siteId ?? '').trim();
      const matches = want ? list.filter(s => s.id === want)
        : list.filter(s => (s.customDomains ?? []).some(d => sameSite(String(d.url).replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase(), domain)));
      const site = matches.length === 1 ? matches[0] : !want && list.length === 1 ? list[0] : null;
      if (!site) throw new AuthError(400, list.length ? `${BRAND} couldn’t tell which Webflow site is ${domain ?? 'this client’s'}. Enter its site ID.` : 'This token can’t see any Webflow site');
      if (domain && (site.customDomains ?? []).length && !(site.customDomains ?? []).some(d => sameSite(String(d.url).replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase(), domain)))
        throw new AuthError(400, `That Webflow site isn’t published on this client’s website (${domain})`);
      const pages = await api('GET', `/sites/${site.id}/pages?limit=1`);
      if (pages.status !== 200) fail('Webflow', pages, 'read the site’s pages');
      if (!/^[A-Za-z0-9]{1,64}$/.test(site.id)) throw new AuthError(502, 'Webflow returned an unexpected site ID');
      row = { platform: 'webflow', siteUrl: '', siteId: site.id, siteName: String(site.displayName ?? site.shortName ?? '').slice(0, 200), username: '', plugin: '' };
      secret = token;
    } else throw new AuthError(400, 'Choose WordPress or Webflow');

    const ref = o.secrets.put(secret);
    const old = q<string | null>(`SELECT to_json(secret_ref) FROM client_cms WHERE client_id = :'c'::uuid;`, { c: clientId });
    try {
      q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
         INSERT INTO client_cms (client_id, agency_id, platform, site_url, site_id, site_name, username, seo_plugin, secret_ref, added_by)
           SELECT id, agency_id, :'p', :'url', :'sid', :'name', :'user', :'plugin', :'ref', :'actor' FROM clients WHERE id = :'c'::uuid
         ON CONFLICT (client_id) DO UPDATE SET platform = EXCLUDED.platform, site_url = EXCLUDED.site_url, site_id = EXCLUDED.site_id, site_name = EXCLUDED.site_name,
           username = EXCLUDED.username, seo_plugin = EXCLUDED.seo_plugin, secret_ref = EXCLUDED.secret_ref, added_by = EXCLUDED.added_by, added_at = now();
         SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, p: row.platform, url: row.siteUrl, sid: row.siteId, name: row.siteName, user: row.username, plugin: row.plugin, ref });
    } catch { o.secrets.delete(ref); throw new AuthError(400, 'Check the site details'); }
    if (old) o.secrets.delete(old);
    return info(m, clientId);
  }

  function disconnect(m: Member, clientId: string) {
    need(m, clientId, 'accounts', 'edit');
    const ref = q<string | null>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      DELETE FROM client_cms WHERE client_id = :'c'::uuid RETURNING to_json(secret_ref); COMMIT;`, { actor: m.email, c: clientId });
    if (ref) o.secrets.delete(ref);
  }

  function info(m: Member, clientId: string) {
    const s = as<{ platform: string; siteUrl: string; siteId: string; siteName: string; username: string; plugin: string; addedBy: string; addedAt: string } | null>(m, `SELECT to_json(x) FROM (
      SELECT platform, site_url AS "siteUrl", site_id AS "siteId", site_name AS "siteName", username, seo_plugin AS plugin, added_by AS "addedBy", added_at AS "addedAt"
      FROM client_cms WHERE client_id = :'c'::uuid) x;`, { c: clientId });
    return s && { ...s, pluginName: WP_FIELDS[s.plugin]?.name ?? null, snippet: s.platform === 'wordpress' && s.plugin ? wpSnippet(s.plugin) : null };
  }

  const markApplied = (m: Member, ids: string[], platform: string, refs: Record<string, string>, done: boolean) => {
    if (!ids.length) return;
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       UPDATE site_fixes SET applied_via = :'p', applied_ref = (:'refs'::jsonb)->>id::text, applied_at = coalesce(applied_at, now()), applied_by = coalesce(applied_by, :'actor')
         ${done ? `, status = 'done', done_by = :'actor', done_at = now()` : ''}
       WHERE id = ANY (string_to_array(:'ids', ',')::uuid[]) AND status = 'approved';
       SELECT 'null'::json; COMMIT;`, { actor: m.email, p: platform, refs: JSON.stringify(refs), ids: ids.join(',') });
  };

  async function publishWebflow(api: ReturnType<typeof wf>, siteId: string) {
    const s = await api('GET', `/sites/${siteId}`);
    if (s.status !== 200) fail('Webflow', s, 'read the site');
    const p = await api('POST', `/sites/${siteId}/publish`, { customDomains: (s.data?.customDomains ?? []).map((d: { id: string }) => d.id), publishToWebflowSubdomain: true });
    if (p.status !== 200 && p.status !== 202) fail('Webflow', p, 'publish the site');
  }

  /** Applies every approved title/description fix it can place exactly. Webflow: publish, or stage only. */
  async function apply(m: Member, clientId: string, publish = true) {
    const site = siteOf(clientId);
    need(m, clientId, 'site', 'edit');
    if (!site) throw new AuthError(409, 'Connect the client’s WordPress or Webflow site first (Connected accounts)');
    const live = site.platform === 'wordpress' || publish;
    if (live && !o.mayPublish(m, clientId)) throw new AuthError(403, site.platform === 'webflow'
      ? 'Publishing changes the live site. Your agency asks for someone with Site health approve access to do that; you can stage the changes in Webflow instead.'
      : 'Saving in WordPress changes the live site. Your agency asks for someone with Site health approve access to do that.');
    const fixes = as<Fix[]>(m, `SELECT coalesce(json_agg(json_build_object('id', id, 'key', check_key, 'url', target_url, 'title', title,
        'suggestion', coalesce(nullif(ai->>'text', ''), suggestion), 'current', current_value) ORDER BY found_at), '[]')
      FROM site_fixes WHERE client_id = :'c'::uuid AND status = 'approved' AND pr_url IS NULL AND applied_at IS NULL AND check_key = ANY (string_to_array(:'k', ','));`,
      { c: clientId, k: CMS_FIXABLE.join(',') });
    if (!fixes.length) throw new AuthError(409, `No approved title or description fixes are waiting to apply in ${site.platform === 'wordpress' ? 'WordPress' : 'Webflow'}`);
    const secret = o.secrets.get(site.ref);
    const applied: { fix: Fix; ref: string }[] = [], skipped: { fix: Fix; why: string }[] = [];
    const isTitle = (fx: Fix) => fx.key.startsWith('title_');

    if (site.platform === 'wordpress') {
      const api = wp(site, secret);
      const fields = WP_FIELDS[site.plugin];
      let front: number | null | undefined;
      for (const fix of fixes) {
        if (!fix.suggestion || !fix.url) { skipped.push({ fix, why: 'run a new audit first (this fix has no suggested text)' }); continue; }
        if (!fields) { skipped.push({ fix, why: 'no SEO plugin found (Yoast, Rank Math or SEOPress), so the title comes from the theme. Change it in WordPress.' }); continue; }
        const path = trimPath(new URL(fix.url).pathname);
        let item: { id: number; meta?: Record<string, unknown> } | null = null, type = 'pages';
        if (path === '/') {
          if (front === undefined) {
            const s = await api('GET', '/wp/v2/settings');
            if (s.status !== 200 && s.status !== 403) fail('WordPress', s, 'read the site settings');
            front = s.status === 200 && s.data?.show_on_front === 'page' && Number(s.data?.page_on_front) > 0 ? Number(s.data.page_on_front) : null;
          }
          if (front) { const r = await api('GET', `/wp/v2/pages/${front}?context=edit&_fields=id,link,meta`); if (r.status === 200) item = r.data; }
          if (!item) { skipped.push({ fix, why: 'the home page shows the latest posts, so its title is set in the SEO plugin’s settings. Change it there.' }); continue; }
        } else {
          const slug = path.split('/').pop()!;
          for (const t of ['pages', 'posts']) {
            const r = await api('GET', `/wp/v2/${t}?slug=${encodeURIComponent(decodeURIComponent(slug))}&context=edit&_fields=id,link,meta&status=publish`);
            if (r.status !== 200) fail('WordPress', r, 'look up the page');
            const hit = (r.data as { id: number; link: string; meta?: Record<string, unknown> }[]).find(x => { try { return trimPath(new URL(x.link).pathname) === path; } catch { return false; } });
            if (hit) { item = hit; type = t; break; }
          }
          if (!item) { skipped.push({ fix, why: BRAND + ' couldn’t find a WordPress page or post at that address (it may be an archive or come from another plugin)' }); continue; }
        }
        const key = isTitle(fix) ? fields.title : fields.desc;
        if (!item.meta || !(key in item.meta)) { skipped.push({ fix, why: `${fields.name}’s fields aren’t open to the WordPress API yet. Add the ${BRAND} snippet shown in Connected accounts, then apply again.` }); continue; }
        const r = await api('POST', `/wp/v2/${type}/${item.id}`, { meta: { [key]: fix.suggestion } });
        if (r.status !== 200) { if (r.status === 401 || r.status === 429) fail('WordPress', r, 'save the page'); skipped.push({ fix, why: `WordPress didn’t save it (${r.status})` }); continue; }
        if (r.data?.meta && r.data.meta[key] !== fix.suggestion) { skipped.push({ fix, why: 'WordPress accepted the change but didn’t keep it; check the SEO plugin’s settings' }); continue; }
        applied.push({ fix, ref: `${type.slice(0, -1)}:${item.id}` });
      }
      markApplied(m, applied.map(a => a.fix.id), 'wordpress', Object.fromEntries(applied.map(a => [a.fix.id, a.ref])), true);
      return { platform: 'wordpress', applied: applied.length, published: applied.length > 0, skipped: skipped.map(s => ({ id: s.fix.id, title: s.fix.title, why: s.why })) };
    }

    // Webflow: static pages only, matched by published address, and only when Webflow's text matches the live page.
    const api = wf(secret);
    const pages: { id: string; title?: string; slug?: string; parentId?: string | null; collectionId?: string | null; publishedPath?: string; seo?: { title?: string | null; description?: string | null } }[] = [];
    for (let offset = 0; offset < 1000; offset += 100) {
      const r = await api('GET', `/sites/${site.siteId}/pages?limit=100&offset=${offset}`);
      if (r.status !== 200) fail('Webflow', r, 'read the site’s pages');
      pages.push(...(r.data?.pages ?? []));
      if (pages.length >= (r.data?.pagination?.total ?? 0) || !(r.data?.pages ?? []).length) break;
    }
    for (const fix of fixes) {
      if (!fix.suggestion || !fix.url) { skipped.push({ fix, why: 'run a new audit first (this fix has no suggested text)' }); continue; }
      const path = trimPath(new URL(fix.url).pathname);
      const page = pages.find(p => p.publishedPath && trimPath(p.publishedPath) === path)
        ?? (path === '/' ? pages.find(p => !p.parentId && !p.collectionId && (p.slug === '' || p.slug === 'index' || p.publishedPath === '/index')) : undefined);
      if (!page) {
        const template = pages.some(p => p.collectionId && p.publishedPath && path.startsWith(trimPath(p.publishedPath).replace(/\/[^/]*$/, '') + '/'));
        skipped.push({ fix, why: template ? 'this is a CMS collection page; its title comes from the collection’s fields. Change it in the Webflow CMS.' : BRAND + ' couldn’t find a Webflow page at that address' }); continue;
      }
      if (page.collectionId) { skipped.push({ fix, why: 'this is a CMS collection page; its title comes from the collection’s fields. Change it in the Webflow CMS.' }); continue; }
      const now = isTitle(fix) ? (page.seo?.title || page.title || '') : (page.seo?.description || '');
      if (fix.current && now.trim() !== fix.current.trim()) { skipped.push({ fix, why: 'the text in Webflow doesn’t match the live page (there may be unpublished changes). Change it in Webflow.' }); continue; }
      const seo = { title: isTitle(fix) ? fix.suggestion : (page.seo?.title ?? page.title ?? ''), description: isTitle(fix) ? (page.seo?.description ?? '') : fix.suggestion };
      const r = await api('PUT', `/pages/${page.id}`, { seo });
      if (r.status !== 200) { if (r.status === 401 || r.status === 403 || r.status === 429) fail('Webflow', r, 'update the page'); skipped.push({ fix, why: `Webflow didn’t save it (${r.status})` }); continue; }
      page.seo = seo;
      applied.push({ fix, ref: `page:${page.id}` });
    }
    const refs = Object.fromEntries(applied.map(a => [a.fix.id, a.ref])), ids = applied.map(a => a.fix.id);
    markApplied(m, ids, 'webflow', refs, false);
    let published = false, publishError: string | undefined;
    if (publish && applied.length) {
      try { await publishWebflow(api, site.siteId); published = true; markApplied(m, ids, 'webflow', refs, true); }
      catch (e) { if (!(e instanceof AuthError)) throw e; publishError = e.message; }
    }
    return { platform: 'webflow', applied: applied.length, published, ...(publishError ? { publishError } : {}), skipped: skipped.map(s => ({ id: s.fix.id, title: s.fix.title, why: s.why })) };
  }

  /** Webflow: publishes the site and marks fixes staged there as done. */
  async function publishStaged(m: Member, clientId: string) {
    const site = siteOf(clientId);
    need(m, clientId, 'site', 'edit');
    if (!site || site.platform !== 'webflow') throw new AuthError(409, 'Connect the client’s Webflow site first (Connected accounts)');
    if (!o.mayPublish(m, clientId)) throw new AuthError(403, 'Publishing changes the live site. Your agency asks for someone with Site health approve access to do that.');
    const staged = q<{ id: string; ref: string }[]>(`SELECT coalesce(json_agg(json_build_object('id', id, 'ref', applied_ref)), '[]') FROM site_fixes
      WHERE client_id = :'c'::uuid AND status = 'approved' AND applied_via = 'webflow';`, { c: clientId });
    if (!staged.length) throw new AuthError(409, 'No changes are staged in Webflow');
    await publishWebflow(wf(o.secrets.get(site.ref)), site.siteId);
    markApplied(m, staged.map(s => s.id), 'webflow', Object.fromEntries(staged.map(s => [s.id, s.ref])), true);
    return { published: staged.length };
  }

  return { connect, disconnect, info, apply, publishStaged };
}
export type SiteCms = ReturnType<typeof createSiteCms>;
