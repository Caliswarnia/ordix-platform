-- Saved snippets (2026-12-08): per client, reusable bits of post text such as hashtag sets, sign-offs and disclaimers,
-- inserted into a post while writing it. Removing one archives it (kept for the audit log), never deletes.
CREATE TABLE social_snippets (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id    uuid NOT NULL REFERENCES agencies(id),
  client_id    uuid NOT NULL,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  body         text NOT NULL CHECK (length(body) BETWEEN 1 AND 2200),
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  archived_at  timestamptz,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX social_snippets_client ON social_snippets (client_id) WHERE archived_at IS NULL;
CREATE TRIGGER social_snippets_audit AFTER INSERT OR UPDATE ON social_snippets FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER social_snippets_no_delete BEFORE DELETE ON social_snippets FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON social_snippets TO ordix_member;
ALTER TABLE social_snippets ENABLE ROW LEVEL SECURITY;
CREATE POLICY social_snippets_read ON social_snippets FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));
