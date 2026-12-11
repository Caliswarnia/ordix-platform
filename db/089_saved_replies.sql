-- Saved replies (2026-12-11): reusable answers to social comments, per client ("How to apply", "Pay and hours").
-- Social view reads them; Social edit adds and removes them (removed rows stay, with removed_at). {name} in the text is
-- filled with the commenter's first name when used. Written only through the app.
CREATE TABLE social_saved_replies (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  label       text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 60),
  body        text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 1250),
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  removed_at  timestamptz,
  removed_by  text,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX social_saved_replies_client ON social_saved_replies (client_id) WHERE removed_at IS NULL;
CREATE TRIGGER social_saved_replies_audit AFTER INSERT OR UPDATE ON social_saved_replies FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER social_saved_replies_no_delete BEFORE DELETE ON social_saved_replies FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON social_saved_replies TO ordix_member;
ALTER TABLE social_saved_replies ENABLE ROW LEVEL SECURITY;
CREATE POLICY social_saved_replies_read ON social_saved_replies FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));
