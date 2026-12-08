-- Public API and MCP server for agencies (Ahrefs parity): personal API keys. A key acts as the member who made it,
-- with exactly their access (row-level security as usual) and read-only: /v1/... GET routes and the /mcp tools only
-- read. The key is shown once; only its SHA-256 and a short prefix are kept. A member has at most 5 active keys;
-- the owner sees and can revoke every key in the agency. Keys stop working when revoked, expired, or when the
-- person or membership is turned off.
CREATE TABLE api_keys (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id      uuid NOT NULL REFERENCES agencies(id),
  membership_id  uuid NOT NULL REFERENCES memberships(id),
  person_id      uuid NOT NULL REFERENCES people(id),
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  prefix         text NOT NULL CHECK (prefix ~ '^ordix_[A-Za-z0-9_-]{6}$'),
  key_sha256     text NOT NULL UNIQUE CHECK (key_sha256 ~ '^[0-9a-f]{64}$'),
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz,
  last_used_at   timestamptz,
  revoked_at     timestamptz,
  revoked_by     text
);
CREATE INDEX api_keys_membership ON api_keys (membership_id) WHERE revoked_at IS NULL;
CREATE FUNCTION api_keys_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.agency_id, NEW.membership_id, NEW.person_id, NEW.name, NEW.prefix, NEW.key_sha256, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM (OLD.id, OLD.agency_id, OLD.membership_id, OLD.person_id, OLD.name, OLD.prefix, OLD.key_sha256, OLD.created_at, OLD.expires_at)
     OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
    RAISE EXCEPTION 'api_keys: only last use and revoking can change';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER api_keys_guard BEFORE UPDATE ON api_keys FOR EACH ROW EXECUTE FUNCTION api_keys_guard();
CREATE TRIGGER api_keys_audit AFTER INSERT OR UPDATE OF revoked_at ON api_keys FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER api_keys_no_delete BEFORE DELETE ON api_keys FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- The member a key acts as, in the same shape as session_for (null when the key or person can't be used).
CREATE FUNCTION api_key_session(p_key_sha256 text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  k   api_keys%ROWTYPE;
  p   people%ROWTYPE;
  ws  jsonb;
  cur jsonb;
BEGIN
  SELECT * INTO k FROM api_keys WHERE key_sha256 = p_key_sha256 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now());
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF NOT coalesce((SELECT enabled FROM person_sign_in WHERE person_id = k.person_id), false) THEN RETURN NULL; END IF;
  SELECT * INTO p FROM people WHERE id = k.person_id;
  ws := person_workspaces(p.id);
  SELECT w INTO cur FROM jsonb_array_elements(ws) w WHERE (w ->> 'membershipId')::uuid = k.membership_id;
  IF cur IS NULL THEN RETURN NULL; END IF;
  IF k.last_used_at IS NULL OR k.last_used_at < now() - interval '5 minutes' THEN UPDATE api_keys SET last_used_at = now() WHERE id = k.id; END IF;
  RETURN jsonb_build_object('personId', p.id, 'email', p.email, 'fullName', p.full_name, 'mustChangePassword', false,
    'workspaces', jsonb_build_array(cur), 'workspace', cur, 'keyId', k.id);
END $$;
-- Members never read api_keys directly; the app lists them (own keys; every key for the owner).
