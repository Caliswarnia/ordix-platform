-- Writing help (Semrush-style SEO writing assistant, topic research and on-page checks). Topic research reads
-- Google's top 10 for a keyword from the agency's own DataForSEO account (titles, descriptions, the questions people
-- ask, related searches, the terms the top results use); each is a market_data_pulls row (kind 'serp_brief') with
-- its cost, reused for 3 days, at most 30 new ones a day per client. Drafts and pages are checked in memory and not
-- stored. SEO view to see past research; SEO edit to research and check.
ALTER TABLE market_data_pulls DROP CONSTRAINT IF EXISTS market_data_pulls_kind_check,
  ADD CONSTRAINT market_data_pulls_kind_check CHECK (kind IN ('discover','ad_keywords','backlinks','keyword_ideas','ranked_keywords','rank_check','domain_overview','backlink_profile','serp_brief'));
DROP POLICY market_read ON market_data_pulls;
CREATE POLICY market_read ON market_data_pulls FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND (current_can('competitors', 'view') OR (kind IN ('backlinks', 'backlink_profile') AND current_can('backlinks', 'view'))
         OR (kind IN ('keyword_ideas', 'ranked_keywords', 'rank_check', 'serp_brief') AND current_can('seo', 'view'))));
