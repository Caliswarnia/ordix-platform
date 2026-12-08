-- Competitor traffic estimates (Semrush-style domain overview) from the agency's own DataForSEO account: for the
-- client, its confirmed competitors or any domain, Google organic and paid traffic estimates, keyword counts and
-- positions, 12 months of history and the top pages. Each look-up is a market_data_pulls row (kind 'domain_overview')
-- with its cost; a domain is reused for 20 hours, at most 30 new look-ups a day per client.
-- Seeing it needs Competitors view; new look-ups need Competitors edit.
ALTER TABLE market_data_pulls DROP CONSTRAINT IF EXISTS market_data_pulls_kind_check,
  ADD CONSTRAINT market_data_pulls_kind_check CHECK (kind IN ('discover','ad_keywords','backlinks','keyword_ideas','ranked_keywords','rank_check','domain_overview'));
