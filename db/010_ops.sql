-- Ops agent (Ordix staff only): hosting, DNS and code actions for the few clients Ordix operates
-- under a written agreement. Agency members never reach any of this: no grants to ordix_member, and
-- row-level security on with no member policies.
--
-- Flow: an action is proposed (by staff or the agent token) with a diff of what will change, an Ordix
-- staff member approves it with an authenticator code, a destructive action also needs a second
-- confirmation (typing the target), and only then does the server run it with that client's own
-- least-privilege credential. Every step is in ops_events (append-only).

CREATE TABLE ordix_staff (
  person_id  uuid PRIMARY KEY REFERENCES people(id),
  added_at   timestamptz NOT NULL DEFAULT now(),
  added_by   text NOT NULL
);

-- AWS accounts the agent may never touch (the health platform's BAA account goes here).
CREATE TABLE ops_forbidden_accounts (
  aws_account  text PRIMARY KEY CHECK (aws_account ~ '^\d{12}$'),
  reason       text NOT NULL
);

CREATE TABLE ops_clients (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name             text NOT NULL UNIQUE,
  agreement        text NOT NULL CHECK (length(agreement) >= 10),   -- the written agreement this rests on
  scope            text NOT NULL CHECK (scope IN ('full','marketing_dns')),
  cloudflare_zones text[] NOT NULL DEFAULT '{}',   -- zone names, e.g. echelonstaffingsolutions.com
  pages_projects   text[] NOT NULL DEFAULT '{}',   -- Cloudflare Pages project names
  github_repos     text[] NOT NULL DEFAULT '{}',   -- owner/repo
  aws_account      text CHECK (aws_account ~ '^\d{12}$'),
  aws_region       text NOT NULL DEFAULT 'us-east-2',
  aws_services     text[] NOT NULL DEFAULT '{}' CHECK (aws_services <@ ARRAY['lightsail','s3','ses']),
  active           boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- "Marketing site and DNS only" clients never get AWS.
  CONSTRAINT marketing_dns_has_no_aws CHECK (scope = 'full' OR (aws_account IS NULL AND aws_services = '{}'))
);
CREATE FUNCTION ops_client_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.aws_account IS NOT NULL AND EXISTS (SELECT 1 FROM ops_forbidden_accounts WHERE aws_account = NEW.aws_account) THEN
    RAISE EXCEPTION 'That AWS account is off limits to the ops agent' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ops_client_guard BEFORE INSERT OR UPDATE ON ops_clients FOR EACH ROW EXECUTE FUNCTION ops_client_guard();
CREATE TRIGGER ops_clients_no_delete BEFORE DELETE ON ops_clients FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- One credential per client and provider, held in the secret store (the database keeps the reference).
CREATE TABLE ops_credentials (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id   uuid NOT NULL REFERENCES ops_clients(id),
  provider    text NOT NULL CHECK (provider IN ('cloudflare','github','aws')),
  secret_ref  text NOT NULL,
  note        text NOT NULL DEFAULT '',     -- what the credential is limited to, e.g. "Zone DNS edit, Pages edit"
  added_by    text NOT NULL,
  added_at    timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);
CREATE UNIQUE INDEX ops_credentials_active ON ops_credentials (client_id, provider) WHERE revoked_at IS NULL;
CREATE FUNCTION ops_credential_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.provider = 'aws' AND (SELECT scope FROM ops_clients WHERE id = NEW.client_id) <> 'full' THEN
    RAISE EXCEPTION 'This client is marketing site and DNS only; no AWS credential' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND (OLD.revoked_at IS NOT NULL OR NEW.secret_ref <> OLD.secret_ref OR NEW.provider <> OLD.provider OR NEW.client_id <> OLD.client_id) THEN
    RAISE EXCEPTION 'A credential can only be revoked; add a new one instead' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ops_credential_guard BEFORE INSERT OR UPDATE ON ops_credentials FOR EACH ROW EXECUTE FUNCTION ops_credential_guard();
CREATE TRIGGER ops_credentials_no_delete BEFORE DELETE ON ops_credentials FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- The agent's API tokens: may read and propose, never approve or run. Only the SHA-256 is kept.
CREATE TABLE ops_agent_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  token_sha256 text NOT NULL UNIQUE,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

CREATE TABLE ops_actions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     uuid NOT NULL REFERENCES ops_clients(id),
  provider      text NOT NULL CHECK (provider IN ('cloudflare','github','aws')),
  action        text NOT NULL,
  target        text NOT NULL,            -- zone, Pages project, owner/repo, or AWS resource
  params        jsonb NOT NULL DEFAULT '{}',
  summary       text NOT NULL,
  diff          text NOT NULL DEFAULT '',
  destructive   boolean NOT NULL,
  status        text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved','confirmed','running','done','failed','rejected')),
  proposed_by   text NOT NULL,
  proposed_at   timestamptz NOT NULL DEFAULT now(),
  approved_by   text, approved_at timestamptz,
  confirmed_by  text, confirmed_at timestamptz,
  finished_at   timestamptz,
  result        jsonb
);
CREATE INDEX ops_actions_open ON ops_actions (status, proposed_at DESC);

-- Is this target inside what the client allows for this provider?
CREATE FUNCTION ops_target_allowed(p_client uuid, p_provider text, p_action text, p_target text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT c.active AND CASE p_provider
    WHEN 'cloudflare' THEN (p_action LIKE 'dns.%' AND p_target = ANY (c.cloudflare_zones)) OR (p_action LIKE 'pages.%' AND p_target = ANY (c.pages_projects))
    WHEN 'github'     THEN p_target = ANY (c.github_repos)
    WHEN 'aws'        THEN c.scope = 'full' AND c.aws_account IS NOT NULL AND split_part(p_action, '.', 1) = ANY (c.aws_services)
                           AND NOT EXISTS (SELECT 1 FROM ops_forbidden_accounts f WHERE f.aws_account = c.aws_account)
    ELSE false END
  FROM ops_clients c WHERE c.id = p_client;
$$;

CREATE FUNCTION ops_action_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE staff boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'proposed' THEN RAISE EXCEPTION 'Actions start as proposed' USING ERRCODE = 'check_violation'; END IF;
    IF NOT coalesce(ops_target_allowed(NEW.client_id, NEW.provider, NEW.action, NEW.target), false) THEN
      RAISE EXCEPTION 'That target isn''t in this client''s allowed list' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.client_id, NEW.provider, NEW.action, NEW.target, NEW.params, NEW.summary, NEW.diff, NEW.destructive, NEW.proposed_by, NEW.proposed_at)
     IS DISTINCT FROM (OLD.client_id, OLD.provider, OLD.action, OLD.target, OLD.params, OLD.summary, OLD.diff, OLD.destructive, OLD.proposed_by, OLD.proposed_at) THEN
    RAISE EXCEPTION 'A proposed action can''t be edited; propose a new one' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT ((OLD.status = 'proposed'  AND NEW.status IN ('approved','rejected'))
       OR (OLD.status = 'approved'  AND NEW.status IN ('confirmed','rejected') AND OLD.destructive)
       OR (OLD.status = 'approved'  AND NEW.status IN ('running','rejected') AND NOT OLD.destructive)
       OR (OLD.status = 'confirmed' AND NEW.status IN ('running','rejected'))
       OR (OLD.status = 'running'   AND NEW.status IN ('done','failed'))) THEN
    RAISE EXCEPTION 'Not allowed: % to %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'approved' THEN
    SELECT EXISTS (SELECT 1 FROM ordix_staff s JOIN people p ON p.id = s.person_id WHERE p.email = NEW.approved_by) INTO staff;
    IF NOT staff OR NEW.approved_at IS NULL THEN RAISE EXCEPTION 'Only Ordix staff can approve' USING ERRCODE = 'check_violation'; END IF;
  END IF;
  IF NEW.status = 'confirmed' AND (NEW.confirmed_by IS NULL OR NEW.confirmed_at IS NULL
       OR NOT EXISTS (SELECT 1 FROM ordix_staff s JOIN people p ON p.id = s.person_id WHERE p.email = NEW.confirmed_by)) THEN
    RAISE EXCEPTION 'Only Ordix staff can confirm' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'running' THEN
    IF NOT coalesce(ops_target_allowed(NEW.client_id, NEW.provider, NEW.action, NEW.target), false) THEN
      RAISE EXCEPTION 'That target is no longer allowed for this client' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.approved_at < now() - interval '24 hours' THEN
      RAISE EXCEPTION 'Approval expired (24 hours); propose it again' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ops_action_guard BEFORE INSERT OR UPDATE ON ops_actions FOR EACH ROW EXECUTE FUNCTION ops_action_guard();
CREATE TRIGGER ops_actions_no_delete BEFORE DELETE ON ops_actions FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Every change to the ops tables, with its actor (append-only).
CREATE TABLE ops_events (
  id       bigserial PRIMARY KEY,
  at       timestamptz NOT NULL DEFAULT now(),
  actor    text NOT NULL,
  entity   text NOT NULL,
  entity_id text NOT NULL,
  op       text NOT NULL,
  before   jsonb,
  after    jsonb
);
CREATE TRIGGER ops_events_no_change BEFORE UPDATE OR DELETE ON ops_events FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE FUNCTION ops_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO ops_events (actor, entity, entity_id, op, before, after) VALUES (
    coalesce(nullif(current_setting('app.actor', true), ''), 'system:unknown'), TG_TABLE_NAME,
    coalesce(to_jsonb(NEW) ->> 'id', to_jsonb(NEW) ->> 'person_id', to_jsonb(NEW) ->> 'aws_account'), lower(TG_OP),
    CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) - 'secret_ref' - 'token_sha256' END, to_jsonb(NEW) - 'secret_ref' - 'token_sha256');
  RETURN NEW;
END $$;
CREATE TRIGGER ordix_staff_audit AFTER INSERT OR UPDATE ON ordix_staff FOR EACH ROW EXECUTE FUNCTION ops_audit();
CREATE TRIGGER ops_forbidden_audit AFTER INSERT OR UPDATE ON ops_forbidden_accounts FOR EACH ROW EXECUTE FUNCTION ops_audit();
CREATE TRIGGER ops_forbidden_no_delete BEFORE DELETE ON ops_forbidden_accounts FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER ops_clients_audit AFTER INSERT OR UPDATE ON ops_clients FOR EACH ROW EXECUTE FUNCTION ops_audit();
CREATE TRIGGER ops_credentials_audit AFTER INSERT OR UPDATE ON ops_credentials FOR EACH ROW EXECUTE FUNCTION ops_audit();
CREATE TRIGGER ops_agent_tokens_audit AFTER INSERT OR UPDATE ON ops_agent_tokens FOR EACH ROW EXECUTE FUNCTION ops_audit();
CREATE TRIGGER ops_actions_audit AFTER INSERT OR UPDATE ON ops_actions FOR EACH ROW EXECUTE FUNCTION ops_audit();

-- Members get nothing here.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['ordix_staff','ops_forbidden_accounts','ops_clients','ops_credentials','ops_agent_tokens','ops_actions','ops_events'] LOOP
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC, ordix_member', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION ops_target_allowed(uuid, text, text, text) FROM PUBLIC;
