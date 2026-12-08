-- Keyword clustering (Ahrefs parity): a list of keywords grouped into topics a single page can target.
--   - "By wording" (free, up to 2,000 keywords): keywords that share their main words after dropping filler words and
--     plural endings;
--   - "By Google results" (up to 200 keywords, at most 3 a day per client): keywords whose Google top 10 share at
--     least 3 pages, the way Ahrefs' parent topics work; uses the agency's DataForSEO account (one search per keyword
--     plus one volume look-up), recorded as kind 'clusters'.
-- Each run is kept as history (never changed or deleted). SEO view to see; SEO edit to run.
ALTER TABLE market_data_pulls DROP CONSTRAINT IF EXISTS market_data_pulls_kind_check,
  ADD CONSTRAINT market_data_pulls_kind_check CHECK (kind IN ('discover','ad_keywords','backlinks','keyword_ideas','ranked_keywords','rank_check','domain_overview','backlink_profile','serp_brief','gbp_info','map_grid','content_gap','link_watch','mentions','batch','clusters'));
DROP POLICY market_read ON market_data_pulls;
CREATE POLICY market_read ON market_data_pulls FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND (current_can('competitors', 'view') OR (kind IN ('backlinks', 'backlink_profile', 'link_watch', 'mentions') AND current_can('backlinks', 'view'))
         OR (kind IN ('keyword_ideas', 'ranked_keywords', 'rank_check', 'serp_brief', 'gbp_info', 'map_grid', 'content_gap', 'clusters') AND current_can('seo', 'view'))));

CREATE TABLE keyword_clusters (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  method      text NOT NULL CHECK (method IN ('words','serp')),
  keywords    int NOT NULL CHECK (keywords BETWEEN 1 AND 2000),
  clusters    jsonb NOT NULL CHECK (jsonb_typeof(clusters) = 'array'),   -- [{ name, volume, intent, keywords: [{ keyword, volume, difficulty, intent }], pages: [url] }]
  cost_usd    numeric(10,4) NOT NULL DEFAULT 0,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX keyword_clusters_client ON keyword_clusters (client_id, created_at DESC);
CREATE TRIGGER keyword_clusters_no_change BEFORE UPDATE OR DELETE ON keyword_clusters FOR EACH ROW EXECUTE FUNCTION forbid_change();

GRANT SELECT ON keyword_clusters TO ordix_member;
ALTER TABLE keyword_clusters ENABLE ROW LEVEL SECURITY;
CREATE POLICY keyword_clusters_read ON keyword_clusters FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('seo', 'view'));
