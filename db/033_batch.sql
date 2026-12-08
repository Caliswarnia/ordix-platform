-- Batch Analysis (Ahrefs parity): metrics for a pasted list of up to 2,000 domains or page URLs, from the agency's own
-- DataForSEO account: authority (rank 0-1000), backlinks, referring domains and main domains, spam score, and estimated
-- monthly organic and paid traffic with keyword counts (Google US). At most 5 batches a day per client.
-- Each batch is kept as history (never changed or deleted). Competitors view to see; Competitors edit to run.
ALTER TABLE market_data_pulls DROP CONSTRAINT IF EXISTS market_data_pulls_kind_check,
  ADD CONSTRAINT market_data_pulls_kind_check CHECK (kind IN ('discover','ad_keywords','backlinks','keyword_ideas','ranked_keywords','rank_check','domain_overview','backlink_profile','serp_brief','gbp_info','map_grid','content_gap','link_watch','mentions','batch'));

CREATE TABLE batch_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  targets     int NOT NULL CHECK (targets BETWEEN 1 AND 2000),
  rows        jsonb NOT NULL CHECK (jsonb_typeof(rows) = 'array'),   -- [{ target, type, rank, backlinks, refDomains, refMainDomains, spam, traffic, keywords, paidTraffic, paidKeywords }]
  cost_usd    numeric(10,4) NOT NULL DEFAULT 0,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX batch_runs_client ON batch_runs (client_id, created_at DESC);
CREATE TRIGGER batch_runs_no_change BEFORE UPDATE OR DELETE ON batch_runs FOR EACH ROW EXECUTE FUNCTION forbid_change();

GRANT SELECT ON batch_runs TO ordix_member;
ALTER TABLE batch_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY batch_runs_read ON batch_runs FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('competitors', 'view'));
