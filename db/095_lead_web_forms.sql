-- Website lead forms (2026-12-11): a client's own website form can post to /lead-form/<token>; each submission becomes
-- a lead (source 'web') with the same emails, rotation and automatic reply as lead ads. The token is the form's public
-- address (it sits in the site's HTML), so it's stored as is; a new one can be made to stop the old address.
ALTER TABLE ad_leads DROP CONSTRAINT ad_leads_source_check;
ALTER TABLE ad_leads ADD CONSTRAINT ad_leads_source_check CHECK (source IN ('meta', 'web'));
CREATE TABLE ad_lead_web_forms (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  token       text NOT NULL UNIQUE CHECK (token ~ '^[A-Za-z0-9_-]{43}$'),
  enabled     boolean NOT NULL DEFAULT true,
  thanks_url  text NOT NULL DEFAULT '' CHECK (thanks_url = '' OR (thanks_url ~ '^https://\S{3,}$' AND length(thanks_url) <= 508)),
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER ad_lead_web_forms_audit AFTER INSERT OR UPDATE ON ad_lead_web_forms FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER ad_lead_web_forms_no_delete BEFORE DELETE ON ad_lead_web_forms FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON ad_lead_web_forms TO ordix_member;
ALTER TABLE ad_lead_web_forms ENABLE ROW LEVEL SECURITY;
CREATE POLICY ad_lead_web_forms_read ON ad_lead_web_forms FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));
