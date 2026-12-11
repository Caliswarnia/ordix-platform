-- Hiding comments (2026-12-11): Facebook and Instagram comments can be hidden from the public (the commenter and
-- their friends still see them) from the inbox, or automatically when they contain a client's blocked words.
-- screened marks comments the blocked-words check has looked at; existing comments count as screened.
ALTER TABLE social_comments ADD COLUMN hidden_at timestamptz, ADD COLUMN hidden_by text CHECK (length(hidden_by) <= 320),
  ADD COLUMN screened boolean NOT NULL DEFAULT true;
ALTER TABLE social_comments ALTER COLUMN screened SET DEFAULT false;

CREATE TABLE social_comment_filters (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  enabled     boolean NOT NULL DEFAULT false,
  words       text[] NOT NULL DEFAULT '{}' CHECK (cardinality(words) <= 200),
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER social_comment_filters_audit AFTER INSERT OR UPDATE ON social_comment_filters FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER social_comment_filters_no_delete BEFORE DELETE ON social_comment_filters FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON social_comment_filters TO ordix_member;
ALTER TABLE social_comment_filters ENABLE ROW LEVEL SECURITY;
CREATE POLICY social_comment_filters_read ON social_comment_filters FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));
