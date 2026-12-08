// Site fixes as GitHub pull requests. A client's website repository is connected with a fine-grained token
// limited to that repo (Contents and Pull requests: read and write). "Open a pull request" takes the client's
// approved fixes that Ordix can make exactly, puts them on a new branch and opens one pull request:
//   - title too long / description too long: the page's current text is found verbatim in the repo's text files
//     (exactly one place, as written or HTML-escaped) and replaced with the approved suggestion. This works for
//     plain HTML sites and for generated sites whose titles live in source files (e.g. build scripts, data files);
//   - missing canonical link: added to the page's HTML file, when the page is a plain HTML file in the repo;
//   - missing robots.txt: added next to the site's index.html.
// Anything Ordix can't place exactly is skipped with the reason. Ordix never pushes to the base branch directly.
// Merging (owner decision 2026-12-05) can happen in GitHub or from Ordix ("Merge and publish", or "Fix and publish"
// to open and merge in one step). Merging publishes to the live site, so it follows the agency's live_actions
// setting: 'immediate' lets site edit merge; 'approve_first' needs site approve. Ordix squash-merges only a pull
// request it opened, only when GitHub says it can merge cleanly, then deletes the branch.
// When the pull request is merged its fixes are marked done; if it's closed unmerged they can be sent again.
import { randomBytes } from 'node:crypto';
import { query, asMember, type DbConfig } from './db.ts';
import { AuthError, type SignedIn, type Workspace } from './auth.ts';
import type { SecretStore } from './secrets.ts';
import { PR_FIXABLE } from './sitehealth.ts';
import { BRAND } from './brand.ts';

type Member = SignedIn & { workspace: Workspace };
type Gh = (method: string, path: string, body?: unknown) => Promise<{ status: number; data: any }>;
interface Fix { id: string; key: string; url: string | null; title: string; suggestion: string; current: string; ai: { alt?: { src: string; alt: string }[]; schema?: object } | null }

const TEXT_FILE = /\.(html?|py|js|mjs|cjs|ts|tsx|jsx|json|ya?ml|toml|md|mdx|txt|njk|liquid|hbs|ejs|astro|vue|svelte|php|erb|xml)$/i;
const SKIP_DIR = /(^|\/)(node_modules|dist|build|\.git|vendor|\.next|\.cache|out)\//;
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const unb64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');
const count = (hay: string, needle: string) => { let n = 0, i = 0; while ((i = hay.indexOf(needle, i)) !== -1) { n++; i += needle.length; } return n; };

/** The repo files a page address may be served from on a plain HTML site. */
export function htmlCandidates(path: string, root: string): string[] {
  const p = path.replace(/^\/+/, '').replace(/[?#].*$/, '');
  if (!p) return [`${root}index.html`];
  if (p.endsWith('/')) return [`${root}${p}index.html`];
  if (/\.html?$/.test(p)) return [`${root}${p}`];
  return [`${root}${p}.html`, `${root}${p}/index.html`];
}

export function createSitePrs(o: { db: DbConfig; secrets: SecretStore; fetchFn?: typeof fetch; now?: () => Date; syncEveryMs?: number }) {
  const f = o.fetchFn ?? fetch;
  const q = <T>(sql: string, vars: Record<string, string> = {}) => query<T>(o.db, sql, vars);
  const as = <T>(m: Member, sql: string, vars: Record<string, string> = {}) => asMember<T>(o.db, m.workspace.membershipId, m.email, sql, vars);
  const lastSync = new Map<string, number>();

  const github = (token: string): Gh => async (method, path, body) => {
    const r = await f(`https://api.github.com${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'Ordix', 'content-type': 'application/json' } });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  const fail = (r: { status: number; data: any }, what: string): never => {
    if (r.status === 401) throw new AuthError(502, 'GitHub rejected the token. Connect the repository again with a new token.');
    if (r.status === 403 || r.status === 404) throw new AuthError(502, `GitHub refused to ${what}. Check the token can read and write Contents and Pull requests on this repository.`);
    throw new AuthError(502, `GitHub couldn’t ${what} (${r.status}${r.data?.message ? `: ${String(r.data.message).slice(0, 120)}` : ''}).`);
  };
  const need = (m: Member, clientId: string, area: string, lvl: string) => {
    if (!as<boolean>(m, `SELECT to_json(can_reach_client(:'c'::uuid) AND current_can(:'a', :'l'));`, { c: clientId, a: area, l: lvl }))
      throw new AuthError(403, 'Your role doesn’t allow this');
  };
  const repoOf = (clientId: string) => q<{ repo: string; branch: string; root: string; ref: string; domain: string | null } | null>(`
    SELECT to_json(x) FROM (SELECT r.repo, r.branch, r.site_root AS root, r.secret_ref AS ref, c.domain FROM client_repos r JOIN clients c ON c.id = r.client_id
    WHERE r.client_id = :'c'::uuid) x;`, { c: clientId });

  /** Connected accounts edit: the website's repository, checked with GitHub before it's saved. */
  async function connect(m: Member, clientId: string, repo: string, branch: string, root: string, token: string) {
    need(m, clientId, 'accounts', 'edit');
    repo = repo.trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
    branch = branch.trim() || 'main';
    root = root.trim().replace(/^\/+/, ''); if (root && !root.endsWith('/')) root += '/';
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new AuthError(400, 'Enter the repository as owner/name, e.g. Caliswarnia/echelon-site');
    if (token.trim().length < 20) throw new AuthError(400, 'Paste a GitHub fine-grained token for this repository');
    const gh = github(token.trim());
    const r = await gh('GET', `/repos/${repo}`);
    if (r.status !== 200) fail(r, 'open that repository');
    if (r.data?.permissions && r.data.permissions.push === false) throw new AuthError(400, 'This token can only read the repository. Give it Contents and Pull requests: read and write.');
    const b = await gh('GET', `/repos/${repo}/branches/${encodeURIComponent(branch)}`);
    if (b.status !== 200) throw new AuthError(400, `The repository has no branch called ${branch}`);
    const ref = o.secrets.put(token.trim());
    const old = q<string | null>(`SELECT to_json(secret_ref) FROM client_repos WHERE client_id = :'c'::uuid;`, { c: clientId });
    try {
      q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
         INSERT INTO client_repos (client_id, agency_id, repo, branch, site_root, secret_ref, added_by)
           SELECT id, agency_id, :'repo', :'branch', :'root', :'ref', :'actor' FROM clients WHERE id = :'c'::uuid
         ON CONFLICT (client_id) DO UPDATE SET repo = EXCLUDED.repo, branch = EXCLUDED.branch, site_root = EXCLUDED.site_root, secret_ref = EXCLUDED.secret_ref,
           added_by = EXCLUDED.added_by, added_at = now();
         SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, repo, branch, root, ref });
    } catch (e) { o.secrets.delete(ref); throw new AuthError(400, 'Check the repository details'); }
    if (old) o.secrets.delete(old);
    return { repo, branch, root };
  }

  function disconnect(m: Member, clientId: string) {
    need(m, clientId, 'accounts', 'edit');
    const ref = q<string | null>(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
      DELETE FROM client_repos WHERE client_id = :'c'::uuid RETURNING to_json(secret_ref); COMMIT;`, { actor: m.email, c: clientId });
    if (ref) o.secrets.delete(ref);
  }

  function info(m: Member, clientId: string) {
    return as<{ repo: string; branch: string; root: string; addedBy: string; addedAt: string } | null>(m, `SELECT to_json(x) FROM (
      SELECT repo, branch, site_root AS root, added_by AS "addedBy", added_at AS "addedAt" FROM client_repos WHERE client_id = :'c'::uuid) x;`, { c: clientId });
  }

  /** Site edit: one pull request with every approved fix Ordix can make exactly. */
  async function open(m: Member, clientId: string) {
    need(m, clientId, 'site', 'edit');
    const repo = repoOf(clientId);
    if (!repo) throw new AuthError(409, 'Connect the website’s GitHub repository first (Connected accounts)');
    const fixes = as<Fix[]>(m, `SELECT coalesce(json_agg(json_build_object('id', id, 'key', check_key, 'url', target_url, 'title', title,
        'suggestion', coalesce(nullif(ai->>'text', ''), suggestion), 'current', current_value, 'ai', ai) ORDER BY found_at), '[]')
      FROM site_fixes WHERE client_id = :'c'::uuid AND status = 'approved' AND pr_url IS NULL AND applied_at IS NULL AND check_key = ANY (string_to_array(:'k', ','));`,
      { c: clientId, k: PR_FIXABLE.join(',') });
    if (!fixes.length) throw new AuthError(409, 'No approved fixes are waiting that ' + BRAND + ' can make in a pull request');
    const gh = github(o.secrets.get(repo.ref));
    const base = await gh('GET', `/repos/${repo.repo}/git/ref/heads/${encodeURIComponent(repo.branch)}`);
    if (base.status !== 200) fail(base, `read the ${repo.branch} branch`);
    const baseSha: string = base.data.object.sha;
    const tree = await gh('GET', `/repos/${repo.repo}/git/trees/${baseSha}?recursive=1`);
    if (tree.status !== 200) fail(tree, 'list the repository files');
    const blobs = new Map<string, { sha: string; size: number }>(
      (tree.data.tree ?? []).filter((t: { type: string }) => t.type === 'blob').map((t: { path: string; sha: string; size: number }) => [t.path, { sha: t.sha, size: t.size }]));

    const files = new Map<string, { sha: string | null; text: string; original: string }>();   // path -> working copy
    const read = async (path: string) => {
      if (files.has(path)) return files.get(path)!;
      const b = blobs.get(path); if (!b) return null;
      const r = await gh('GET', `/repos/${repo.repo}/git/blobs/${b.sha}`);
      if (r.status !== 200) fail(r, `read ${path}`);
      const text = unb64(r.data.content ?? ''); const w = { sha: b.sha, text, original: text };
      files.set(path, w); return w;
    };
    let searchable: string[] | null = null;
    const textFiles = () => searchable ??= [...blobs].filter(([p, b]) => TEXT_FILE.test(p) && !SKIP_DIR.test(p) && b.size < 1_000_000).map(([p]) => p).slice(0, 400);

    const applied: { fix: Fix; file: string; what: string }[] = [], skipped: { fix: Fix; why: string }[] = [];
    for (const fix of fixes) {
      try {
        if (fix.key === 'title_long' || fix.key === 'desc_long') {
          if (!fix.current || !fix.suggestion) { skipped.push({ fix, why: 'run a new audit first (this fix predates exact edits)' }); continue; }
          const forms = [...new Set([fix.current, esc(fix.current)])];
          const hits: { path: string; form: string }[] = [];
          for (const p of textFiles()) {
            const w = await read(p); if (!w) continue;
            for (const form of forms) for (let i = 0; i < count(w.text, form); i++) hits.push({ path: p, form });
          }
          if (hits.length !== 1) { skipped.push({ fix, why: hits.length ? `the current text appears in ${hits.length} places, so ${BRAND} can’t tell which one to change` : 'the current text isn’t written out in the repository (it may be put together from parts), so change it by hand' }); continue; }
          const w = files.get(hits[0].path)!, replacement = hits[0].form === fix.current ? fix.suggestion : esc(fix.suggestion);
          w.text = w.text.replace(hits[0].form, () => replacement);
          applied.push({ fix, file: hits[0].path, what: `${fix.key === 'title_long' ? 'Title' : 'Meta description'}: “${fix.current}” → “${fix.suggestion}”` });
        } else if (fix.key === 'canonical_missing') {
          const path = fix.url ? new URL(fix.url).pathname : '/';
          let done = false;
          for (const cand of htmlCandidates(path, repo.root)) {
            const w = await read(cand); if (!w) continue;
            if (/<link[^>]+rel=["']canonical["']/i.test(w.text)) { skipped.push({ fix, why: `${cand} already has a canonical link` }); done = true; break; }
            if (!/<\/head>/i.test(w.text)) break;
            const href = `https://${repo.domain ?? new URL(fix.url!).hostname}${path}`;
            w.text = w.text.replace(/<\/head>/i, m0 => `  <link rel="canonical" href="${esc(href)}">\n${m0}`);
            applied.push({ fix, file: cand, what: `Canonical link added: ${href}` }); done = true; break;
          }
          if (!done) skipped.push({ fix, why: 'the page isn’t a plain HTML file in the repository (a generated site adds this in its template)' });
        } else if (['title_short', 'title_missing', 'desc_missing', 'img_alt', 'schema_home'].includes(fix.key)) {
          // The AI's fix, placed in the page's own HTML file (plain HTML sites; a generated site changes its template).
          const isText = fix.key !== 'img_alt' && fix.key !== 'schema_home';
          if (isText ? !fix.suggestion : !(fix.key === 'img_alt' ? fix.ai?.alt?.length : fix.ai?.schema)) { skipped.push({ fix, why: 'no text to use yet: write the fix with AI first' }); continue; }
          const path = fix.url ? new URL(fix.url).pathname : '/';
          let w: { text: string } | null = null, file = '';
          for (const cand of htmlCandidates(path, repo.root)) { const x = await read(cand); if (x && /<\/head>/i.test(x.text)) { w = x; file = cand; break; } }
          if (!w) { skipped.push({ fix, why: 'the page isn’t a plain HTML file in the repository (a generated site changes this in its template)' }); continue; }
          if (fix.key === 'title_short' || fix.key === 'title_missing') {
            const tag = `<title>${esc(fix.suggestion)}</title>`;
            w.text = /<title\b[^>]*>[\s\S]*?<\/title>/i.test(w.text) ? w.text.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, () => tag) : w.text.replace(/<\/head>/i, m0 => `  ${tag}\n${m0}`);
            applied.push({ fix, file, what: `Title: “${fix.suggestion}”` });
          } else if (fix.key === 'desc_missing') {
            if (/<meta\b[^>]*name\s*=\s*["']description["']/i.test(w.text)) { skipped.push({ fix, why: `${file} already has a meta description` }); continue; }
            w.text = w.text.replace(/<\/head>/i, m0 => `  <meta name="description" content="${esc(fix.suggestion)}">\n${m0}`);
            applied.push({ fix, file, what: `Meta description: “${fix.suggestion}”` });
          } else if (fix.key === 'img_alt') {
            let n = 0;
            for (const a of fix.ai!.alt!) {
              const srcRe = new RegExp(`<img\\b(?![^>]*\\salt\\s*=\\s*["'][^"']+["'])[^>]*\\ssrc\\s*=\\s*["']${a.src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*>`, 'gi');
              w.text = w.text.replace(srcRe, tag => { n++; return tag.replace(/\salt\s*=\s*(""|'')/i, '').replace(/^<img\b/i, `<img alt="${esc(a.alt)}"`); });
            }
            if (!n) { skipped.push({ fix, why: 'the images weren’t found as written in the page’s file' }); continue; }
            applied.push({ fix, file, what: `Alt text added to ${n} image${n === 1 ? '' : 's'}` });
          } else {
            if (/application\/ld\+json/i.test(w.text)) { skipped.push({ fix, why: `${file} already has structured data; merge the suggested schema by hand` }); continue; }
            const json = JSON.stringify(fix.ai!.schema, null, 2).replace(/</g, '\\u003c');
            w.text = w.text.replace(/<\/head>/i, m0 => `  <script type="application/ld+json">\n${json}\n  </script>\n${m0}`);
            applied.push({ fix, file, what: 'Business schema (JSON-LD) added' });
          }
        } else if (fix.key === 'robots_missing') {
          const target = `${repo.root}robots.txt`;
          if (blobs.has(target) || files.has(target)) { skipped.push({ fix, why: `${target} already exists in the repository` }); continue; }
          if (!blobs.has(`${repo.root}index.html`)) { skipped.push({ fix, why: BRAND + ' can’t tell where the published site files live (no index.html at the site folder)' }); continue; }
          const text = `User-agent: *\nAllow: /\n\nSitemap: https://${repo.domain}/sitemap.xml\n`;
          files.set(target, { sha: null, text, original: '' });
          applied.push({ fix, file: target, what: 'robots.txt added (allows crawling, lists the sitemap)' });
        }
      } catch (e) {
        if (e instanceof AuthError && e.status === 502) throw e;
        skipped.push({ fix, why: BRAND + ' couldn’t read that page’s file' });
      }
    }
    if (!applied.length) return { url: null, applied: 0, skipped: skipped.map(s => ({ id: s.fix.id, title: s.fix.title, why: s.why })) };

    // A new branch from the base, one commit per changed file, then the pull request. The base branch is never touched.
    const branch = `ordix/site-fixes-${(o.now?.() ?? new Date()).toISOString().slice(0, 10)}-${randomBytes(3).toString('hex')}`;
    const mk = await gh('POST', `/repos/${repo.repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: baseSha });
    if (mk.status !== 201) fail(mk, 'create a branch');
    for (const [path, w] of files) {
      if (w.text === w.original) continue;
      const put = await gh('PUT', `/repos/${repo.repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, {
        message: `${BRAND} site fix: ${path}`, content: b64(w.text), branch, ...(w.sha ? { sha: w.sha } : {}) });
      if (put.status !== 200 && put.status !== 201) fail(put, `commit ${path}`);
    }
    const body = [`Site health fixes approved in ${BRAND} for **${repo.domain ?? repo.repo}**. Review the wording and the preview build, then merge here or from ${BRAND}.`, '',
      '### Changes', ...applied.map(a => `- \`${a.file}\`: ${a.what}`),
      ...(skipped.length ? ['', '### Not included (change by hand)', ...skipped.map(s => `- ${s.fix.title}${s.fix.url ? ` (${s.fix.url})` : ''}: ${s.why}`)] : []),
      '', `Opened by ${m.email} through ${BRAND}.`].join('\n');
    const pr = await gh('POST', `/repos/${repo.repo}/pulls`, { title: `Site health fixes (${applied.length})`, head: branch, base: repo.branch, body });
    if (pr.status !== 201) fail(pr, 'open the pull request');
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       UPDATE site_fixes SET pr_url = :'url', pr_number = :'n'::int, pr_branch = :'b' WHERE id = ANY (string_to_array(:'ids', ',')::uuid[]) AND status = 'approved';
       SELECT 'null'::json; COMMIT;`, { actor: m.email, url: pr.data.html_url, n: String(pr.data.number), b: branch, ids: applied.map(a => a.fix.id).join(',') });
    lastSync.delete(clientId);
    return { url: pr.data.html_url as string, applied: applied.length, skipped: skipped.map(s => ({ id: s.fix.id, title: s.fix.title, why: s.why })) };
  }

  /** Who may merge: site approve, or site edit when the agency runs live actions at once. */
  function mayMerge(m: Member, clientId: string): boolean {
    const a = as<{ edit: boolean; approve: boolean; mode: string }>(m, `SELECT json_build_object('edit', can_reach_client(:'c'::uuid) AND current_can('site', 'edit'),
      'approve', can_reach_client(:'c'::uuid) AND current_can('site', 'approve'), 'mode', (SELECT live_actions FROM agencies WHERE id = current_agency_id()));`, { c: clientId });
    return a.approve || (a.edit && a.mode === 'immediate');
  }

  /** Squash-merges a pull request Ordix opened for this client, then deletes its branch and marks its fixes done. */
  async function merge(m: Member, clientId: string, prNumber: number) {
    if (!mayMerge(m, clientId)) throw new AuthError(403, 'Merging publishes to the live site. Your agency asks for someone with Site health approve access to do that.');
    const repo = repoOf(clientId);
    if (!repo) throw new AuthError(409, 'Connect the website\u2019s GitHub repository first (Connected accounts)');
    const fixes = q<{ branch: string; n: number }[]>(`SELECT coalesce(json_agg(DISTINCT jsonb_build_object('branch', pr_branch, 'n', pr_number)), '[]')
      FROM site_fixes WHERE client_id = :'c'::uuid AND pr_number = :'n'::int;`, { c: clientId, n: String(prNumber) });
    if (!fixes.length) throw new AuthError(404, BRAND + ' didn\u2019t open that pull request for this client');
    const gh = github(o.secrets.get(repo.ref));
    let pr = await gh('GET', `/repos/${repo.repo}/pulls/${prNumber}`);
    if (pr.status !== 200) fail(pr, 'read the pull request');
    if (pr.data.merged_at) { await sync(clientId, true); return { merged: true, already: true }; }
    if (pr.data.state !== 'open') throw new AuthError(409, 'That pull request was closed in GitHub. Send the fixes again.');
    for (let i = 0; i < 3 && pr.data.mergeable == null; i++) {        // GitHub works out mergeability in the background
      await new Promise(r => setTimeout(r, 1500));
      pr = await gh('GET', `/repos/${repo.repo}/pulls/${prNumber}`);
    }
    if (pr.data.mergeable === false) throw new AuthError(409, 'GitHub can\u2019t merge this pull request cleanly (the files changed since). Close it in GitHub and send the fixes again.');
    if (pr.data.mergeable_state === 'blocked') throw new AuthError(409, 'The repository\u2019s branch rules block this merge (required reviews or checks). Merge it in GitHub.');
    const r = await gh('PUT', `/repos/${repo.repo}/pulls/${prNumber}/merge`, { merge_method: 'squash', sha: pr.data.head?.sha,
      commit_title: `${pr.data.title} (#${prNumber})`, commit_message: `Merged from ${BRAND} by ${m.email}.` });
    if (r.status === 405 || r.status === 409) throw new AuthError(409, `GitHub didn\u2019t merge it: ${String(r.data?.message ?? 'not mergeable').slice(0, 160)}`);
    if (r.status !== 200) fail(r, 'merge the pull request');
    const branch = fixes[0].branch;
    if (branch?.startsWith('ordix/')) await gh('DELETE', `/repos/${repo.repo}/git/refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`).catch(() => null);
    q(`BEGIN; SELECT set_config('app.actor', :'actor', true) \\g /dev/null
       UPDATE site_fixes SET status = 'done', done_by = :'actor', done_at = now() WHERE client_id = :'c'::uuid AND pr_number = :'n'::int AND status = 'approved';
       SELECT 'null'::json; COMMIT;`, { actor: m.email, c: clientId, n: String(prNumber) });
    return { merged: true, sha: r.data.sha as string };
  }

  /** "Fix and publish": opens the pull request and merges it in one step (same rules as merging). */
  async function openAndMerge(m: Member, clientId: string) {
    if (!mayMerge(m, clientId)) throw new AuthError(403, 'Publishing fixes needs Site health approve access in your agency. Open a pull request instead.');
    const opened = await open(m, clientId);
    if (!opened.url) return { ...opened, merged: false };
    const n = Number(opened.url.split('/').pop());
    try { return { ...opened, ...(await merge(m, clientId, n)) }; }
    catch (e) { if (e instanceof AuthError) return { ...opened, merged: false, mergeError: e.message }; throw e; }
  }

  /** Site edit: a pull request adding one new file next to the site's index.html (e.g. the IndexNow key file). */
  async function addFile(m: Member, clientId: string, name: string, text: string, what: string) {
    need(m, clientId, 'site', 'edit');
    const repo = repoOf(clientId);
    if (!repo) throw new AuthError(409, 'Connect the website’s GitHub repository first (Connected accounts)');
    const gh = github(o.secrets.get(repo.ref));
    const base = await gh('GET', `/repos/${repo.repo}/git/ref/heads/${encodeURIComponent(repo.branch)}`);
    if (base.status !== 200) fail(base, `read the ${repo.branch} branch`);
    const tree = await gh('GET', `/repos/${repo.repo}/git/trees/${base.data.object.sha}?recursive=1`);
    if (tree.status !== 200) fail(tree, 'list the repository files');
    const paths = new Set((tree.data.tree ?? []).filter((t: { type: string }) => t.type === 'blob').map((t: { path: string }) => t.path));
    const target = `${repo.root}${name}`;
    if (paths.has(target)) return { url: null, exists: true, path: target };
    if (!paths.has(`${repo.root}index.html`)) throw new AuthError(409, BRAND + ' can’t tell where the published site files live (no index.html at the site folder). Add the file by hand.');
    const branch = `ordix/${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 40)}-${randomBytes(3).toString('hex')}`;
    const mk = await gh('POST', `/repos/${repo.repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: base.data.object.sha });
    if (mk.status !== 201) fail(mk, 'create a branch');
    const put = await gh('PUT', `/repos/${repo.repo}/contents/${target.split('/').map(encodeURIComponent).join('/')}`, { message: `${BRAND}: add ${target}`, content: b64(text), branch });
    if (put.status !== 200 && put.status !== 201) fail(put, `commit ${target}`);
    const pr = await gh('POST', `/repos/${repo.repo}/pulls`, { title: `Add ${what}`, head: branch, base: repo.branch,
      body: `Adds \`${target}\` (${what}). It changes nothing else on the site.\n\nOpened by ${m.email} through ${BRAND}.` });
    if (pr.status !== 201) fail(pr, 'open the pull request');
    return { url: pr.data.html_url as string, exists: false, path: target };
  }

  /** Marks fixes done when their pull request was merged; clears the link when it was closed unmerged. */
  async function sync(clientId: string, force = false): Promise<void> {
    if (!force && (lastSync.get(clientId) ?? 0) > Date.now() - (o.syncEveryMs ?? 30_000)) return;   // GitHub is asked at most every 30 s per client
    lastSync.set(clientId, Date.now());
    const repo = repoOf(clientId); if (!repo) return;
    const open = q<number[]>(`SELECT coalesce(json_agg(DISTINCT pr_number), '[]') FROM site_fixes WHERE client_id = :'c'::uuid AND status = 'approved' AND pr_number IS NOT NULL;`, { c: clientId });
    if (!open.length) return;
    const gh = github(o.secrets.get(repo.ref));
    for (const n of open) {
      const r = await gh('GET', `/repos/${repo.repo}/pulls/${n}`);
      if (r.status !== 200) continue;
      if (r.data.merged_at) q(`BEGIN; SELECT set_config('app.actor', 'system:github', true) \\g /dev/null
          UPDATE site_fixes SET status = 'done', done_by = :'by', done_at = now() WHERE client_id = :'c'::uuid AND pr_number = :'n'::int AND status = 'approved';
          SELECT 'null'::json; COMMIT;`, { c: clientId, n: String(n), by: `github:${r.data.merged_by?.login ?? 'merged'}` });
      else if (r.data.state === 'closed') q(`BEGIN; SELECT set_config('app.actor', 'system:github', true) \\g /dev/null
          UPDATE site_fixes SET pr_url = NULL, pr_number = NULL, pr_branch = NULL WHERE client_id = :'c'::uuid AND pr_number = :'n'::int AND status = 'approved';
          SELECT 'null'::json; COMMIT;`, { c: clientId, n: String(n) });
    }
  }

  return { connect, disconnect, info, open, merge, openAndMerge, mayMerge, sync, addFile };
}
export type SitePrs = ReturnType<typeof createSitePrs>;
