-- LinkedIn Ads (owner request 2026-12-10): Sponsored Content campaigns (Website visits) on the client's own LinkedIn
-- ad account, built and run from Ordix like Meta campaigns. The LinkedIn connection (047) also asks for the
-- advertising scopes when Ordix's LinkedIn app has Advertising API access (LINKEDIN_ADS=1), and the ad accounts the
-- member can use become `linkedin_ad_account` properties.
--
-- A LinkedIn campaign is: a campaign group, a campaign (Website visits, countries, daily budget, maximum delivery,
-- created as a draft), a direct sponsored post by the client's company page (`page_id`: intro text in
-- `primary_text`, link and headline, optional image) and its creative, then the campaign switched on.
-- ext_budget holds the campaign group, ext_creative the post.
ALTER TABLE connection_properties DROP CONSTRAINT IF EXISTS connection_properties_kind_check,
  ADD CONSTRAINT connection_properties_kind_check CHECK (kind IN ('search_console_site','ga4_property','meta_ad_account','meta_page','x_account','gbp_location','linkedin_page','google_ads_account','microsoft_ads_account','tiktok_ad_account','linkedin_ad_account'));

ALTER TABLE paid_campaigns DROP CONSTRAINT IF EXISTS paid_campaigns_channel_check,
  ADD CONSTRAINT paid_campaigns_channel_check CHECK (channel IN ('meta','google','microsoft','tiktok','linkedin')),
  ADD CONSTRAINT linkedin_ad_text CHECK (channel <> 'linkedin' OR (length(primary_text) <= 600 AND length(headline) <= 200));

ALTER TABLE media_rules DROP CONSTRAINT IF EXISTS media_rules_channel_check,
  ADD CONSTRAINT media_rules_channel_check CHECK (channel IN ('any', 'meta', 'google', 'microsoft', 'tiktok', 'linkedin'));
