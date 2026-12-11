-- Lead quality sent back to Meta (2026-12-11): when a lead from a Meta lead form is marked contacted or qualified,
-- the step is sent to the client's Meta dataset (Conversions API for CRM: event "contacted" or "qualified",
-- identified only by Meta's lead id), so campaigns can be optimized for leads that turn into real candidates. Each
-- step is sent once per lead. Set per client with Ads edit (the dataset id and on/off), read with Ads view.
CREATE TABLE ad_lead_quality (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  enabled     boolean NOT NULL DEFAULT false,
  dataset_id  text NOT NULL CHECK (dataset_id ~ '^[0-9]{5,25}$'),
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER ad_lead_quality_audit AFTER INSERT OR UPDATE ON ad_lead_quality FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER ad_lead_quality_no_delete BEFORE DELETE ON ad_lead_quality FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON ad_lead_quality TO ordix_member;
ALTER TABLE ad_lead_quality ENABLE ROW LEVEL SECURITY;
CREATE POLICY ad_lead_quality_read ON ad_lead_quality FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));

-- Which steps went to Meta for each lead, and the last error.
ALTER TABLE ad_leads ADD COLUMN quality_sent text[] NOT NULL DEFAULT '{}', ADD COLUMN quality_error text CHECK (length(quality_error) <= 300);
