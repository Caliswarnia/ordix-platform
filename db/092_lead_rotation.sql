-- Lead rotation (2026-12-11): per client, new leads are assigned in turn to the chosen teammates (emails; each must
-- have Ads edit for the client when a lead arrives, or they're skipped). next_index is where the next lead goes.
CREATE TABLE ad_lead_rotation (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  enabled     boolean NOT NULL DEFAULT false,
  members     text[] NOT NULL DEFAULT '{}' CHECK (cardinality(members) <= 20),
  next_index  int NOT NULL DEFAULT 0 CHECK (next_index >= 0),
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER ad_lead_rotation_audit AFTER INSERT OR UPDATE ON ad_lead_rotation FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER ad_lead_rotation_no_delete BEFORE DELETE ON ad_lead_rotation FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON ad_lead_rotation TO ordix_member;
ALTER TABLE ad_lead_rotation ENABLE ROW LEVEL SECURITY;
CREATE POLICY ad_lead_rotation_read ON ad_lead_rotation FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));
