-- Ahrefs parity, part 1 (028):
--   - Content Gap: keywords up to 3 competitors rank for in Google (US) and the client doesn't, merged and ranked by
--     how many competitors share them and their volume (DataForSEO Labs domain_intersection; kind 'content_gap',
--     at most 3 a day per client). SEO view to see; SEO edit to pull.
--   - Rank tracking keeps, from the same results page and at no extra cost, the positions of the client's confirmed
--     competitors (Share of Voice) and whether Google showed an AI Overview and cited the client in it.
ALTER TABLE market_data_pulls DROP CONSTRAINT IF EXISTS market_data_pulls_kind_check,
  ADD CONSTRAINT market_data_pulls_kind_check CHECK (kind IN ('discover','ad_keywords','backlinks','keyword_ideas','ranked_keywords','rank_check','domain_overview','backlink_profile','serp_brief','gbp_info','map_grid','content_gap'));
DROP POLICY market_read ON market_data_pulls;
CREATE POLICY market_read ON market_data_pulls FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND (current_can('competitors', 'view') OR (kind IN ('backlinks', 'backlink_profile') AND current_can('backlinks', 'view'))
         OR (kind IN ('keyword_ideas', 'ranked_keywords', 'rank_check', 'serp_brief', 'gbp_info', 'map_grid', 'content_gap') AND current_can('seo', 'view'))));

ALTER TABLE keyword_ranks
  ADD COLUMN rivals jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(rivals) = 'object'),   -- { "competitor.com": position or null }
  ADD COLUMN ai_overview boolean,                                                             -- NULL: checked before 028
  ADD COLUMN ai_cited boolean;
