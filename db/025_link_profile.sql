-- Backlink analytics (Semrush-style) for the client or any domain, from the agency's own DataForSEO account:
-- authority, backlinks, referring domains, follow share, spam score, 12 months of history, the strongest links
-- (one per site), top anchors, top referring domains and links lost in the last 90 days. Each look-up is a
-- market_data_pulls row (kind 'backlink_profile') with its cost; a domain is reused for 20 hours, at most 20 new
-- look-ups a day per client. Seeing it needs Backlinks view; new look-ups need Backlinks edit.
ALTER TABLE market_data_pulls DROP CONSTRAINT IF EXISTS market_data_pulls_kind_check,
  ADD CONSTRAINT market_data_pulls_kind_check CHECK (kind IN ('discover','ad_keywords','backlinks','keyword_ideas','ranked_keywords','rank_check','domain_overview','backlink_profile'));
DROP POLICY market_read ON market_data_pulls;
CREATE POLICY market_read ON market_data_pulls FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND (current_can('competitors', 'view') OR (kind IN ('backlinks', 'backlink_profile') AND current_can('backlinks', 'view'))
         OR (kind IN ('keyword_ideas', 'ranked_keywords', 'rank_check') AND current_can('seo', 'view'))));
