-- Lead ads leads (2026-12-11): people who fill in a client's Facebook or Instagram lead form (Meta Lead Ads) are read
-- from each connected Page about every 15 minutes (and on "Get new leads"), kept here, and the team with Ads edit
-- access is emailed about new ones. The team marks each lead new, contacted, qualified or not a fit, adds a note, and
-- can download them as CSV. A lead can be erased: its answers, name, email and phone are cleared, the row stays so
-- it isn't read in again. Read with Ads view; changed only through the app.
CREATE TABLE ad_leads (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  source      text NOT NULL DEFAULT 'meta' CHECK (source IN ('meta')),
  ext_id      text NOT NULL CHECK (length(ext_id) BETWEEN 1 AND 100),
  page_id     text NOT NULL DEFAULT '' CHECK (length(page_id) <= 100),
  form_id     text NOT NULL DEFAULT '' CHECK (length(form_id) <= 100),
  form_name   text NOT NULL DEFAULT '' CHECK (length(form_name) <= 300),
  campaign    text NOT NULL DEFAULT '' CHECK (length(campaign) <= 300),
  ad          text NOT NULL DEFAULT '' CHECK (length(ad) <= 300),
  platform    text NOT NULL DEFAULT '' CHECK (length(platform) <= 20),
  name        text NOT NULL DEFAULT '' CHECK (length(name) <= 300),
  email       text NOT NULL DEFAULT '' CHECK (length(email) <= 300),
  phone       text NOT NULL DEFAULT '' CHECK (length(phone) <= 100),
  answers     jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(answers) = 'array'),
  submitted_at timestamptz NOT NULL,
  fetched_at  timestamptz NOT NULL DEFAULT now(),
  status      text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'qualified', 'not_fit')),
  note        text NOT NULL DEFAULT '' CHECK (length(note) <= 2000),
  updated_by  text,
  updated_at  timestamptz,
  erased_at   timestamptz,
  erased_by   text,
  UNIQUE (source, ext_id),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX ad_leads_client ON ad_leads (client_id, submitted_at DESC);
CREATE TRIGGER ad_leads_audit AFTER UPDATE ON ad_leads FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER ad_leads_no_delete BEFORE DELETE ON ad_leads FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON ad_leads TO ordix_member;
ALTER TABLE ad_leads ENABLE ROW LEVEL SECURITY;
CREATE POLICY ad_leads_read ON ad_leads FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));

-- When each Page's leads were last read (so the sweep reads only what's new).
CREATE TABLE ad_lead_syncs (
  client_id   uuid NOT NULL,
  page_id     text NOT NULL,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  checked_at  timestamptz NOT NULL DEFAULT now(),
  since       timestamptz,
  forms       int NOT NULL DEFAULT 0,
  error       text CHECK (length(error) <= 300),
  PRIMARY KEY (client_id, page_id),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
GRANT SELECT ON ad_lead_syncs TO ordix_member;
ALTER TABLE ad_lead_syncs ENABLE ROW LEVEL SECURITY;
CREATE POLICY ad_lead_syncs_read ON ad_lead_syncs FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));
