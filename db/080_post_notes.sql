-- Team notes on posts (2026-12-11): an internal thread on each post for the team (never sent to a network or shown on
-- client approval links). Anyone with Social view for the client can read and add notes; @name mentions a teammate
-- (by the part of their email before @, or their first name) who is emailed, as is the post's author. A note can be
-- removed by whoever wrote it: its text is cleared and the row stays. Written only through the app.
CREATE TABLE social_post_notes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id     uuid NOT NULL REFERENCES social_posts(id),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  author      text NOT NULL,
  body        text NOT NULL CHECK (length(body) <= 2000),
  mentions    text[] NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  removed_at  timestamptz,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX social_post_notes_post ON social_post_notes (post_id, created_at);
CREATE TRIGGER social_post_notes_audit AFTER INSERT OR UPDATE ON social_post_notes FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER social_post_notes_no_delete BEFORE DELETE ON social_post_notes FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON social_post_notes TO ordix_member;
ALTER TABLE social_post_notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY social_post_notes_read ON social_post_notes FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));
