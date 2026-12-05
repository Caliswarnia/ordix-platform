-- The Ordix assistant: a chat panel on every page that answers questions from the data the signed-in person
-- can see. It reads only: every tool runs as that person (row-level security), and it can't change anything.
-- It calls Claude with the agency owner's own Anthropic API key (kept in the secret store, like other keys).

CREATE TABLE agency_assistant_keys (
  agency_id   uuid PRIMARY KEY REFERENCES agencies(id),
  model       text NOT NULL,
  secret_ref  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION audit_assistant_key() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO audit_log (actor, agency_id, action, entity, entity_id, before, after)
  VALUES (coalesce(nullif(current_setting('app.actor', true), ''), 'system:unknown'), NEW.agency_id, lower(TG_OP), 'agency_assistant_keys',
          NEW.agency_id::text, CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) - 'secret_ref' END, to_jsonb(NEW) - 'secret_ref');
  RETURN NEW;
END $$;
CREATE TRIGGER agency_assistant_keys_audit AFTER INSERT OR UPDATE ON agency_assistant_keys FOR EACH ROW EXECUTE FUNCTION audit_assistant_key();
-- Members never read the key reference; the app reads it as the database owner after its checks.

-- Token use per question, so an agency can see what the assistant costs (no question or answer text is kept).
CREATE TABLE assistant_usage (
  id            bigserial PRIMARY KEY,
  agency_id     uuid NOT NULL REFERENCES agencies(id),
  person_email  text NOT NULL,
  asked_at      timestamptz NOT NULL DEFAULT now(),
  model         text NOT NULL,
  input_tokens  int NOT NULL DEFAULT 0,
  output_tokens int NOT NULL DEFAULT 0,
  tool_calls    int NOT NULL DEFAULT 0
);
CREATE INDEX assistant_usage_agency ON assistant_usage (agency_id, asked_at DESC);
GRANT SELECT ON assistant_usage TO ordix_member;
ALTER TABLE assistant_usage ENABLE ROW LEVEL SECURITY;
CREATE POLICY assistant_usage_read ON assistant_usage FOR SELECT TO ordix_member
  USING (agency_id = current_agency_id() AND coalesce((current_membership()).is_owner, false));
