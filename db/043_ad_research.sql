-- Ad research (Semrush Advertising and PLA research parity): the Google ads and Shopping results shown for up to 20
-- keywords in one location, from the agency's DataForSEO account (Google SERP, one request per keyword), kept as a
-- market_data_pulls row of kind 'ad_research': each keyword's text ads (advertiser, position, headline, description,
-- landing page) and Shopping products (title, seller, price), and the advertisers and sellers across the keywords.
ALTER TABLE market_data_pulls DROP CONSTRAINT IF EXISTS market_data_pulls_kind_check,
  ADD CONSTRAINT market_data_pulls_kind_check CHECK (kind IN ('discover','ad_keywords','backlinks','keyword_ideas','ranked_keywords','rank_check','domain_overview','backlink_profile','serp_brief','gbp_info','map_grid','content_gap','link_watch','mentions','batch','clusters','portfolio','ad_research'));
