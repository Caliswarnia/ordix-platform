-- Portfolios (Ahrefs parity): named groups of up to 200 domains or pages per client (the client's own sites, a set of
-- competitors, a city's directories...), tracked together over time: authority, backlinks, referring domains, spam score
-- and estimated organic and paid traffic per site, with combined totals and their history. Each refresh is a
-- snapshot from the agency's DataForSEO account (bulk endpoints, recorded as kind 'portfolio'); refreshed weekly on
-- their own, or by hand once a day. Competitors view to see; Competitors edit to make, change, archive and refresh.
ALTER TABLE market_data_pulls DROP CONSTRAINT IF EXISTS market_data_pulls_kind_check,
  ADD CONSTRAINT market_data_pulls_kind_check CHECK (kind IN ('discover','ad_keywords','backlinks','keyword_ideas','ranked_keywords','rank_check','domain_overview','backlink_profile','serp_brief','gbp_info','map_grid','content_gap','link_watch','mentions','batch','clusters','portfolio'));

CREATE TABLE portfolios (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id    uuid NOT NULL REFERENCES agencies(id),
  client_id    uuid NOT NULL,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  targets      jsonb NOT NULL CHECK (jsonb_typeof(targets) = 'array' AND jsonb_array_length(targets) BETWEEN 1 AND 200),   -- [{ target, type }]
  weekly       boolean NOT NULL DEFAULT true,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   text NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  archived_at  timestamptz,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX portfolios_client ON portfolios (client_id) WHERE archived_at IS NULL;
CREATE TRIGGER portfolios_audit AFTER INSERT OR UPDATE ON portfolios FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER portfolios_no_delete BEFORE DELETE ON portfolios FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE portfolio_snapshots (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_id  uuid NOT NULL REFERENCES portfolios(id),
  agency_id     uuid NOT NULL REFERENCES agencies(id),
  client_id     uuid NOT NULL REFERENCES clients(id),
  at            timestamptz NOT NULL DEFAULT now(),
  rows          jsonb NOT NULL CHECK (jsonb_typeof(rows) = 'array'),   -- batch rows (see batch_runs)
  totals        jsonb NOT NULL,                                          -- { sites, traffic, keywords, paidTraffic, backlinks, refDomains, avgRank }
  cost_usd      numeric(10,4) NOT NULL DEFAULT 0,
  taken_by      text NOT NULL
);
CREATE INDEX portfolio_snapshots_p ON portfolio_snapshots (portfolio_id, at DESC);
CREATE TRIGGER portfolio_snapshots_no_change BEFORE UPDATE OR DELETE ON portfolio_snapshots FOR EACH ROW EXECUTE FUNCTION forbid_change();

GRANT SELECT ON portfolios, portfolio_snapshots TO ordix_member;
ALTER TABLE portfolios ENABLE ROW LEVEL SECURITY;
ALTER TABLE portfolio_snapshots ENABLE ROW LEVEL SECURITY;
CREATE POLICY portfolios_read ON portfolios FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('competitors', 'view'));
CREATE POLICY portfolio_snapshots_read ON portfolio_snapshots FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('competitors', 'view'));
