-- Lead message templates (2026-12-11): saved first messages for reaching leads, per client ("Thanks for applying",
-- "Interview times"). Ads view reads them; Ads edit adds and removes them (removed rows stay). {first_name}, {name},
-- {form} and {client} are filled in the browser; Ordix doesn't send them: the team copies the text or opens their own
-- email or phone app with it.
CREATE TABLE ad_lead_templates (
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
CREATE INDEX ad_lead_templates_client ON ad_lead_templates (client_id) WHERE removed_at IS NULL;
CREATE TRIGGER ad_lead_templates_audit AFTER INSERT OR UPDATE ON ad_lead_templates FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER ad_lead_templates_no_delete BEFORE DELETE ON ad_lead_templates FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON ad_lead_templates TO ordix_member;
ALTER TABLE ad_lead_templates ENABLE ROW LEVEL SECURITY;
CREATE POLICY ad_lead_templates_read ON ad_lead_templates FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));
