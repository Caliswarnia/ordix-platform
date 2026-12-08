-- Public API and MCP server (Ahrefs parity): read-only access to Ordix for an agency's own tools, scripts and AI
-- assistants (Claude, ChatGPT and others that speak MCP). Every person makes their own keys; a key acts as that
-- person in that workspace, with exactly their access, and can only read (GET). Only a hash of the key is kept;
-- the key is shown once. Keys stop working when revoked, when they expire, or when the person's membership ends.
-- The agency owner sees and can revoke every key in the agency.
CREATE TABLE api_keys (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id      uuid NOT NULL REFERENCES agencies(id),
  membership_id  uuid NOT NULL REFERENCES memberships(id),
  person_id      uuid NOT NULL REFERENCES people(id),
  name           text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  prefix         text NOT NULL CHECK (prefix ~ '^ordx_[A-Za-z0-9]{6}$'),       -- shown so people can tell keys apart
  key_sha256     text NOT NULL UNIQUE CHECK (key_sha256 ~ '^[a-f0-9]{64}$'),
  created_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz,
  last_used_at   timestamptz,
  revoked_by     text,
  revoked_at     timestamptz
);
CREATE INDEX api_keys_membership ON api_keys (membership_id);
CREATE FUNCTION api_keys_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.agency_id, NEW.membership_id, NEW.person_id, NEW.name, NEW.prefix, NEW.key_sha256, NEW.created_by, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM (OLD.id, OLD.agency_id, OLD.membership_id, OLD.person_id, OLD.name, OLD.prefix, OLD.key_sha256, OLD.created_by, OLD.created_at, OLD.expires_at)
     OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
    RAISE EXCEPTION 'api_keys: only last use and revoking can change';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER api_keys_guard BEFORE UPDATE ON api_keys FOR EACH ROW EXECUTE FUNCTION api_keys_guard();
CREATE TRIGGER api_keys_audit AFTER INSERT OR UPDATE OF revoked_at ON api_keys FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER api_keys_no_delete BEFORE DELETE ON api_keys FOR EACH ROW EXECUTE FUNCTION forbid_change();
-- Members never read this table directly; the app shows people their own keys (and the owner all of them).
