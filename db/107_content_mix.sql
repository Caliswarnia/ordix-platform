-- Content mix targets (2026-12-13): the share of a client's posts each label should get (Hiring 40%, Team 30%,
-- Tips 30%). The Social tab compares the last 30 days and what's planned for the next 30 days with the targets.
-- targets is a JSON array of {label, pct}: up to 10 labels, whole percents 1-100, adding up to at most 100.
CREATE TABLE social_label_targets (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  targets     jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(targets) = 'array' AND jsonb_array_length(targets) <= 10),
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER social_label_targets_audit AFTER INSERT OR UPDATE ON social_label_targets FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER social_label_targets_no_delete BEFORE DELETE ON social_label_targets FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON social_label_targets TO ordix_member;
ALTER TABLE social_label_targets ENABLE ROW LEVEL SECURITY;
CREATE POLICY social_label_targets_read ON social_label_targets FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));
