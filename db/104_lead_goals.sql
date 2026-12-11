-- Monthly lead goals (2026-12-11): how many leads, and how many qualified leads (Qualified or Won), the client should
-- get each calendar month (UTC), so the team sees whether the month is on pace. Set with Ads edit, read with Ads view.
CREATE TABLE ad_lead_goals (
  client_id          uuid PRIMARY KEY,
  agency_id          uuid NOT NULL REFERENCES agencies(id),
  monthly_leads      int CHECK (monthly_leads BETWEEN 1 AND 100000),
  monthly_qualified  int CHECK (monthly_qualified BETWEEN 1 AND 100000),
  updated_by         text NOT NULL,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER ad_lead_goals_audit AFTER INSERT OR UPDATE ON ad_lead_goals FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER ad_lead_goals_no_delete BEFORE DELETE ON ad_lead_goals FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON ad_lead_goals TO ordix_member;
ALTER TABLE ad_lead_goals ENABLE ROW LEVEL SECURITY;
CREATE POLICY ad_lead_goals_read ON ad_lead_goals FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));
