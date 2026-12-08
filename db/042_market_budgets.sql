-- DataForSEO budgets (owner request 2026-12-08: pull data more often than once a day). The agency owner sets a monthly
-- DataForSEO budget in dollars, for every client (client_id NULL) or for one client (overrides the agency's). While a
-- client has an active budget, the fixed daily pull limits give way to it: pulls are allowed until this month's spend
-- for the client (market_data_pulls.cost_usd) reaches the budget, with a cooldown in minutes between refreshes of the
-- same data (the pulls that were once a day). Without a budget the daily limits apply as before.
CREATE TABLE market_budgets (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id         uuid NOT NULL REFERENCES agencies(id),
  client_id         uuid,
  monthly_usd       numeric(10,2) NOT NULL CHECK (monthly_usd > 0 AND monthly_usd <= 100000),
  cooldown_minutes  int NOT NULL DEFAULT 60 CHECK (cooldown_minutes BETWEEN 0 AND 1440),
  active            boolean NOT NULL DEFAULT true,
  updated_by        text NOT NULL,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id),
  UNIQUE NULLS NOT DISTINCT (agency_id, client_id)
);
CREATE TRIGGER market_budgets_audit AFTER INSERT OR UPDATE ON market_budgets FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER market_budgets_no_delete BEFORE DELETE ON market_budgets FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON market_budgets TO ordix_member;
ALTER TABLE market_budgets ENABLE ROW LEVEL SECURITY;
CREATE POLICY market_budgets_read ON market_budgets FOR SELECT TO ordix_member USING (agency_id = current_agency_id());
