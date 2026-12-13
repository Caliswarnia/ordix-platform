-- Words to avoid in posts (2026-12-12): a client's list of words or phrases its posts must not use (a competitor's
-- name, a banned claim, a word legal asked to drop). The composer flags them as you type, and a post that uses one
-- can't be posted, scheduled, queued or sent for approval until it is changed. Whole words, any case.
CREATE TABLE social_post_words (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  words       text[] NOT NULL DEFAULT '{}' CHECK (cardinality(words) <= 100),
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER social_post_words_audit AFTER INSERT OR UPDATE ON social_post_words FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER social_post_words_no_delete BEFORE DELETE ON social_post_words FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON social_post_words TO ordix_member;
ALTER TABLE social_post_words ENABLE ROW LEVEL SECURITY;
CREATE POLICY social_post_words_read ON social_post_words FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));
