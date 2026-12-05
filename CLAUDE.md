# Ordix Platform

White-label marketing software for agencies (SEO, site health and fixes, paid media, social, reporting), owned by Ordix LLC. Agencies license it and run their own clients; Ordix provides software only. Echelon Staffing Solutions is the first test tenant. Product spec: the "Marketing Platform — Product Spec" doc.

## Stack
Same conventions as the Health Company Platform: TypeScript on Node 22.18+ (native type stripping: no enums, parameter properties or namespaces), PostgreSQL 16, Node's built-in test runner, zero npm dependencies so far. Hosting target: AWS (separate account from the health platform).

## Commands
- `npm test` with `PGHOST`/`PGPORT`/`PGUSER` set: runs every test against throwaway databases
- `bash start.sh` (OWNER_EMAIL, OWNER_NAME): fresh local database with Echelon as the first agency, then the app at http://127.0.0.1:8800; prints the owner's one-time temporary password
- `node src/admin.ts create-agency | reset | suspend | reactivate | add-staff | forbid-aws`: Ordix staff tasks (`add-staff --email` opens the Ops page to that person; `forbid-aws --account --reason` puts an AWS account off limits to the ops agent)
- Migrations are ordered SQL files in `db/`; add new ones to `MIGRATIONS` in `test/helpers.ts`, the list in `start.sh` and `db:init` in package.json. Deployed servers apply them with `node src/migrate.ts` (tracked in `schema_migrations`, runs on app start)
- Deploy (`deploy/`): Docker Compose with the app, PostgreSQL 16 and Caddy (HTTPS); `deploy/setup.sh` once on the server, `deploy/update.sh` after each push. Secrets are typed on the server into `deploy/.env` (never committed). `TRUST_PROXY=1` reads the client IP from Caddy's X-Forwarded-For. Node runs only inside the app container, so on the server admin tasks run as `cd ~/ordix/deploy && sudo docker compose exec app node src/admin.ts ...`

## Rules that must not regress
- Tenant isolation lives in the database: requests run as `ordix_member` with row-level security, so an agency sees only its own rows and client-level people only their own client. New tables with agency data need `agency_id` and a policy in the same pattern.
- Access is per area (module): none, view, edit, approve. Owners have full access; client-level people never get margins, team or branding access.
- An active agency always keeps an active owner. Ended agencies stay ended; suspending or ending needs a reason.
- Every change is in the append-only audit log with its actor (`app.actor`).
- People sign in individually with password + authenticator code; lockout (5 tries, 15 minutes), 2-hour idle (005, owner decision 2026-12-03; was 30 minutes) and 12-hour session limits, code replay and workspace checks are enforced in the database (002). Sign-in state stays in `person_sign_in`, which members can't read; password hashes never reach the audit log. A session works in one agency workspace at a time, and a deactivated membership or suspended agency stops working at once.
- No secrets (authenticator keys, OAuth tokens, agency API keys) in the database or repo: the secret store holds them and the database keeps a reference.
- The API (`src/api.ts`) runs every request as the signed-in member through `asMember`; app-level checks give friendly messages but never replace the database's rules.
- Temporary passwords are issued only for people new to Ordix: an agency can never set a password for someone who already has a login or belongs to another agency.
- The browser app has no inline scripts or styles (Content-Security-Policy); white-label colors are set through the DOM.
- Connected accounts (003): only 'accounts' edit can connect or disconnect, for clients the member can reach (client admins can connect their own). Google scopes are read-only; Meta asks only for ads_read and page listing (never ads_management). OAuth states are single-use, expire in 10 minutes and must be finished by the same signed-in person. Tokens live only in the secret store; disconnecting deletes the token, revokes it with the provider (skipped while another open connection uses the same login and app, since revoking ends the whole grant) and removes synced properties, and a disconnected connection stays disconnected. Reconnecting the same login for a client replaces the earlier connection (006 `supersede_connections`: closed without revoking, dashboard choices carried over); older duplicates are folded at startup. Members never read token or app-secret references, and they never reach the audit log.
- Meta has no refresh token: the long-lived token (about 60 days) is stored with its expiry (004); the app warns inside 7 days and marks the connection needs_reconnect once it lapses. A state started for one provider can't be finished on another's return address.
- Agencies may bring their own Google or Meta app (owner only); the secret goes to the secret store.
- Ordix never manages client accounts; agencies are responsible for client authorizations, ad spend and site changes. The one narrow exception is the Ops agent (010) for clients Ordix itself operates under a written agreement (Echelon; the Health offer's marketing site and DNS only), and agency users can never reach it.
- AI search (007): official APIs only (OpenAI Responses web_search, Perplexity sonar, Gemini google_search grounding); no scraping of answer engines; keys are the agency owner's, in the secret store; checks once a month per question and engine (append-only), manual runs at most daily.
- Competitors (008): the crawler reads public pages only, obeys robots.txt (OrdixBot group first), waits 1 second between requests, never follows redirects off the site or to private networks, and stores page facts, never page text. Proposed changes go through `change_queue` (proposed → approved/rejected → done; approve level to decide), nothing changes a site automatically.
- Backlinks (009): opportunities are graded High/Medium/Low or Avoid with reasons; Avoid sites can't be worked (database check); outreach is drafts to copy and statuses tracked by hand: Ordix never sends email or buys links. Outreach history is append-only.
- Ops agent (010, Ordix staff only): `ordix_staff` people only, everyone else gets 404; no grants to `ordix_member`. Each ops client has a written agreement, an allowlist (Cloudflare zones, Pages projects, GitHub repos, AWS services) and its own least-privilege credentials in the secret store; marketing-and-DNS-only clients can't have AWS; AWS accounts in `ops_forbidden_accounts` (the health platform's BAA account) are refused, and every AWS use first checks the key's account. Reads run at once; changes are proposed with a diff (by staff or an agent token, which can only read and propose), approved by staff with an authenticator code, and destructive ones (deletes, rollbacks, reboots, company-email DNS records) confirmed again by typing the target; approvals expire after 24 hours. New DNS records are DNS only unless proposed otherwise. Actions can't be edited or deleted; `ops_events` keeps every step with its actor. The agent never touches patient data or the health platform's AWS account.

## Live status (2026-12-05)
- **Production:** https://app.ordixit.com on AWS Lightsail `ordix-app` (Ohio, Ubuntu 24.04, 2 GB) in the Ordix AWS account; repo cloned at `~/ordix` on the server; update with `bash ~/ordix/deploy/update.sh`. Owner's Mac copy: `~/ordix-platform`.
- **Google:** OAuth client "Ordix web" in project "My First Project" owned by hello@ordixit.com (testing mode; test user echelongd@gmail.com). Redirect registered.
- **Meta:** app "Ordix", App ID 1156221477087463, in the Ordix LLC business portfolio (development mode; business verification not offered yet).
- **Echelon tenant:** client "Echelon Staffing Solutions" with Google (Search Console sc-domain:echelonstaffingsolutions.com, GA4 G-CM44TYLJ8N) and Meta (Page "Echelon Staffing Solutions", no ad spend) connected.
- **Deployed (2026-12-05):** Social tab, AI search (007), competitor analysis (008), backlinks (009), Ops agent (010) are live at 221c51b. The owner is Ordix staff (`add-staff`), and the health platform's AWS account is in `ops_forbidden_accounts` (`forbid-aws`).
- **Owner still to do in the app:** add an AI engine key (AI search tab); add the Echelon and Health offer (marketing site and DNS only) ops clients and their credentials on the Ops page.
- **Next:** Echelon rankings (top goal) using Search Console, competitor and backlink data; Health offer as a client; Google OAuth verification and Meta App Review submissions (demo videos); Stripe billing (Phase 1 step 5).
- **Ideas from the Echelon SEO work:** AI-search prompt tracking (log whether a client is named/cited in ChatGPT, Perplexity, Gemini, AI Overviews for set buyer questions); referral tracking from AI tools; the site-health module can reuse the Echelon audit checks (titles ≤60, meta ≤155, sitemap lastmod, schema, indexing).
- Cloudflare Zero Trust team "OrdixApps" (ordixapps.cloudflareaccess.com) guards the owner's private demo apps; not used by app.ordixit.com.

## Phase 1 plan
1. Core: agencies, clients, people, access levels, audit log, isolation (done)
2. Sign-in: password + authenticator code, sessions, lockout, workspace choice (done)
3. Web server and screens: sign-in, workspaces, overview, clients, team and access, branding, activity log (done)
4. Connected accounts: Google (Search Console, Analytics) with the SEO dashboard, Meta (ad accounts, pages) with the Paid media dashboard (done)
   Config: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, META_APP_ID, META_APP_SECRET, META_API_VERSION (default v25.0), PUBLIC_URL (https://app.ordixit.com); redirects /oauth/google/callback and /oauth/meta/callback
5. AI search visibility, competitor analysis with an approval queue, backlinks, Ordix Ops agent (done 2026-12-04; deployed 2026-12-05)
6. Billing for agencies through Stripe
