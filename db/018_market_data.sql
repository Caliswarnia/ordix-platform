-- Market data (competitors upgrade): with the agency's own DataForSEO API login (owner only, secret store), Ordix
-- can find a client's search competitors automatically (suggested, never confirmed on their own), list the Google
-- Ads keywords competitors bid on, and compare backlinks: sites that link to competitors but not to the client
-- become graded backlink opportunities. DataForSEO bills the agency per request, so each pull is recorded with
-- its cost and limited to once a day per client and kind. Their ads on Meta and Google are linked to the public
-- Meta Ad Library and Google Ads Transparency Center (no data source needed).

ALTER TABLE agency_api_keys DROP CONSTRAINT IF EXISTS agency_api_keys_provider_check,
  ADD CONSTRAINT agency_api_keys_provider_check CHECK (provider IN ('openai','perplexity','gemini','dataforseo'));
ALTER TABLE backlink_opportunities DROP CONSTRAINT IF EXISTS backlink_opportunities_source_check,
  ADD CONSTRAINT backlink_opportunities_source_check CHECK (source IN ('catalog','ai_search','import','agency','market_data'));

CREATE TABLE market_data_pulls (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('discover','ad_keywords','backlinks')),
  pulled_by   text NOT NULL,
  pulled_at   timestamptz NOT NULL DEFAULT now(),
  cost_usd    numeric(10,4) NOT NULL DEFAULT 0,
  result      jsonb NOT NULL DEFAULT '{}',
  error       text,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX market_data_pulls_client ON market_data_pulls (client_id, kind, pulled_at DESC);
CREATE TRIGGER market_data_pulls_audit AFTER INSERT ON market_data_pulls FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER market_data_pulls_no_change BEFORE UPDATE OR DELETE ON market_data_pulls FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON market_data_pulls TO ordix_member;
ALTER TABLE market_data_pulls ENABLE ROW LEVEL SECURITY;
CREATE POLICY market_read ON market_data_pulls FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND (current_can('competitors', 'view') OR (kind = 'backlinks' AND current_can('backlinks', 'view'))));
