-- Infrastructure for agency owners (owner decision 2026-12-05): per client, the agency owner can connect the client's
-- Cloudflare, GitHub, GoDaddy and AWS with least-privilege credentials and look things up or change them from Ordix,
-- with the same rules as the Ordix Ops agent (010):
--   - only targets on the client's allowed list (zones, Pages projects, repos, GoDaddy domains, AWS services);
--   - changes are proposed with a diff, approved by the agency owner with an authenticator code, destructive ones
--     confirmed again by typing the target, approvals expire after 24 hours, actions are never edited or deleted;
--   - AWS accounts in ops_forbidden_accounts (the health platform's BAA account) are refused here too, and every AWS
--     use first checks which account the key belongs to.
-- Only owners see any of it (row-level security); credentials stay in the secret store.

CREATE TABLE infra_scopes (
  client_id        uuid PRIMARY KEY,
  agency_id        uuid NOT NULL REFERENCES agencies(id),
  cloudflare_zones text[] NOT NULL DEFAULT '{}',
  pages_projects   text[] NOT NULL DEFAULT '{}',
  github_repos     text[] NOT NULL DEFAULT '{}' CHECK (array_to_string(github_repos, ',') ~ '^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(,|$))*$'),
  godaddy_domains  text[] NOT NULL DEFAULT '{}',
  aws_account      text CHECK (aws_account ~ '^\d{12}$'),
  aws_region       text NOT NULL DEFAULT 'us-east-2' CHECK (aws_region ~ '^[a-z]{2}(-[a-z]+)+-\d$'),
  aws_services     text[] NOT NULL DEFAULT '{}' CHECK (aws_services <@ ARRAY['lightsail','s3','ses']),
  updated_by       text NOT NULL DEFAULT current_setting('app.actor', true),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE FUNCTION infra_scope_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.aws_account IS NOT NULL AND EXISTS (SELECT 1 FROM ops_forbidden_accounts WHERE aws_account = NEW.aws_account) THEN
    RAISE EXCEPTION 'That AWS account is off limits in Ordix' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER infra_scope_guard BEFORE INSERT OR UPDATE ON infra_scopes FOR EACH ROW EXECUTE FUNCTION infra_scope_guard();
CREATE TRIGGER infra_scopes_no_delete BEFORE DELETE ON infra_scopes FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE infra_credentials (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  provider    text NOT NULL CHECK (provider IN ('cloudflare','github','godaddy','aws')),
  secret_ref  text NOT NULL,
  note        text NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  added_by    text NOT NULL,
  added_at    timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE UNIQUE INDEX infra_credentials_active ON infra_credentials (client_id, provider) WHERE revoked_at IS NULL;
CREATE FUNCTION infra_credential_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.revoked_at IS NOT NULL OR NEW.secret_ref <> OLD.secret_ref OR NEW.provider <> OLD.provider OR NEW.client_id <> OLD.client_id) THEN
    RAISE EXCEPTION 'A credential can only be revoked; add a new one instead' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER infra_credential_guard BEFORE INSERT OR UPDATE ON infra_credentials FOR EACH ROW EXECUTE FUNCTION infra_credential_guard();
CREATE TRIGGER infra_credentials_no_delete BEFORE DELETE ON infra_credentials FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE infra_actions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id     uuid NOT NULL REFERENCES agencies(id),
  client_id     uuid NOT NULL,
  provider      text NOT NULL CHECK (provider IN ('cloudflare','github','godaddy','aws')),
  action        text NOT NULL,
  target        text NOT NULL,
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
  result        jsonb,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX infra_actions_client ON infra_actions (client_id, proposed_at DESC);

-- Is this target on the client's allowed list (and the AWS account not forbidden)?
CREATE FUNCTION infra_target_allowed(p_client uuid, p_provider text, p_action text, p_target text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce((SELECT CASE p_provider
    WHEN 'cloudflare' THEN (p_action LIKE 'dns.%' AND p_target = ANY (s.cloudflare_zones)) OR (p_action LIKE 'pages.%' AND p_target = ANY (s.pages_projects))
    WHEN 'github'     THEN p_target = ANY (s.github_repos)
    WHEN 'godaddy'    THEN p_target = ANY (s.godaddy_domains)
    WHEN 'aws'        THEN s.aws_account IS NOT NULL AND (p_action = 'sts.identity' OR split_part(p_action, '.', 1) = ANY (s.aws_services))
                           AND NOT EXISTS (SELECT 1 FROM ops_forbidden_accounts f WHERE f.aws_account = s.aws_account)
    ELSE false END
  FROM infra_scopes s JOIN clients c ON c.id = s.client_id WHERE s.client_id = p_client AND c.archived_at IS NULL), false);
$$;
REVOKE ALL ON FUNCTION infra_target_allowed(uuid, text, text, text) FROM PUBLIC;

CREATE FUNCTION infra_is_owner(p_agency uuid, p_email text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM memberships m JOIN people p ON p.id = m.person_id JOIN agencies a ON a.id = m.agency_id
                 WHERE m.agency_id = p_agency AND p.email = p_email AND m.is_owner AND m.active AND a.status = 'active') $$;

CREATE FUNCTION infra_action_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'proposed' THEN RAISE EXCEPTION 'Actions start as proposed' USING ERRCODE = 'check_violation'; END IF;
    IF NOT infra_target_allowed(NEW.client_id, NEW.provider, NEW.action, NEW.target) THEN
      RAISE EXCEPTION 'That target isn''t on this client''s allowed list' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.agency_id, NEW.client_id, NEW.provider, NEW.action, NEW.target, NEW.params, NEW.summary, NEW.diff, NEW.destructive, NEW.proposed_by, NEW.proposed_at)
     IS DISTINCT FROM (OLD.agency_id, OLD.client_id, OLD.provider, OLD.action, OLD.target, OLD.params, OLD.summary, OLD.diff, OLD.destructive, OLD.proposed_by, OLD.proposed_at) THEN
    RAISE EXCEPTION 'A proposed action can''t be edited; propose a new one' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT ((OLD.status = 'proposed'  AND NEW.status IN ('approved','rejected'))
       OR (OLD.status = 'approved'  AND NEW.status IN ('confirmed','rejected') AND OLD.destructive)
       OR (OLD.status = 'approved'  AND NEW.status IN ('running','rejected') AND NOT OLD.destructive)
       OR (OLD.status = 'confirmed' AND NEW.status IN ('running','rejected'))
       OR (OLD.status = 'running'   AND NEW.status IN ('done','failed'))) THEN
    RAISE EXCEPTION 'Not allowed: % to %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'approved' AND (NEW.approved_at IS NULL OR NOT infra_is_owner(NEW.agency_id, NEW.approved_by)) THEN
    RAISE EXCEPTION 'Only the agency owner can approve' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'confirmed' AND (NEW.confirmed_at IS NULL OR NOT infra_is_owner(NEW.agency_id, NEW.confirmed_by)) THEN
    RAISE EXCEPTION 'Only the agency owner can confirm' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'running' THEN
    IF NOT infra_target_allowed(NEW.client_id, NEW.provider, NEW.action, NEW.target) THEN
      RAISE EXCEPTION 'That target is no longer allowed for this client' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.approved_at < now() - interval '24 hours' THEN
      RAISE EXCEPTION 'Approval expired (24 hours); propose it again' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER infra_action_guard BEFORE INSERT OR UPDATE ON infra_actions FOR EACH ROW EXECUTE FUNCTION infra_action_guard();
CREATE TRIGGER infra_actions_no_delete BEFORE DELETE ON infra_actions FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Audit log (credentials without their secret reference).
CREATE FUNCTION audit_infra() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO audit_log (actor, agency_id, action, entity, entity_id, before, after)
  VALUES (coalesce(nullif(current_setting('app.actor', true), ''), 'system:unknown'), NEW.agency_id, lower(TG_OP), TG_TABLE_NAME,
          coalesce(to_jsonb(NEW) ->> 'id', to_jsonb(NEW) ->> 'client_id'),
          CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) - 'secret_ref' END, to_jsonb(NEW) - 'secret_ref');
  RETURN NEW;
END $$;
CREATE TRIGGER infra_scopes_audit AFTER INSERT OR UPDATE ON infra_scopes FOR EACH ROW EXECUTE FUNCTION audit_infra();
CREATE TRIGGER infra_credentials_audit AFTER INSERT OR UPDATE ON infra_credentials FOR EACH ROW EXECUTE FUNCTION audit_infra();
CREATE TRIGGER infra_actions_audit AFTER INSERT OR UPDATE ON infra_actions FOR EACH ROW EXECUTE FUNCTION audit_infra();

-- Owners read their agency's rows (never secret references); all writes go through the app after its checks.
GRANT SELECT ON infra_scopes, infra_actions TO ordix_member;
GRANT SELECT (id, agency_id, client_id, provider, note, added_by, added_at, revoked_at) ON infra_credentials TO ordix_member;
ALTER TABLE infra_scopes ENABLE ROW LEVEL SECURITY;
ALTER TABLE infra_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE infra_actions ENABLE ROW LEVEL SECURITY;
CREATE POLICY infra_scopes_owner ON infra_scopes FOR SELECT TO ordix_member USING (agency_id = current_agency_id() AND coalesce((current_membership()).is_owner, false) AND can_reach_client(client_id));
CREATE POLICY infra_credentials_owner ON infra_credentials FOR SELECT TO ordix_member USING (agency_id = current_agency_id() AND coalesce((current_membership()).is_owner, false) AND can_reach_client(client_id));
CREATE POLICY infra_actions_owner ON infra_actions FOR SELECT TO ordix_member USING (agency_id = current_agency_id() AND coalesce((current_membership()).is_owner, false) AND can_reach_client(client_id));
