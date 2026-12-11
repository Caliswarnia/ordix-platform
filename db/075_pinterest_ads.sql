-- Pinterest Ads (2026-12-11): Consideration (traffic) campaigns on the client's own Pinterest ad account, built and run
-- from Ordix like the other channels. The Pinterest connection (073) also asks for ads:read and ads:write when
-- Ordix's Pinterest app has ads access (PINTEREST_ADS=1), and the ad accounts become `pinterest_ad_account` properties.
--
-- A Pinterest campaign is: a campaign (paused), an ad group (daily budget, countries, automatic bids, billed per click),
-- the ad's Pin on the client's chosen board (`page_id` holds the board; title in `headline`, description in
-- `primary_text`, link and image), and the ad; then the campaign is switched on. ext_adset holds the ad group,
-- ext_creative the Pin.
ALTER TABLE connection_properties DROP CONSTRAINT IF EXISTS connection_properties_kind_check,
  ADD CONSTRAINT connection_properties_kind_check CHECK (kind IN ('search_console_site','ga4_property','meta_ad_account','meta_page','x_account','gbp_location','linkedin_page',
    'google_ads_account','microsoft_ads_account','tiktok_ad_account','linkedin_ad_account','tiktok_account','youtube_channel','threads_account','bluesky_account','pinterest_board',
    'pinterest_ad_account'));

ALTER TABLE paid_campaigns DROP CONSTRAINT IF EXISTS paid_campaigns_channel_check,
  ADD CONSTRAINT paid_campaigns_channel_check CHECK (channel IN ('meta','google','microsoft','tiktok','linkedin','pinterest')),
  ADD CONSTRAINT pinterest_ad_text CHECK (channel <> 'pinterest' OR (length(primary_text) <= 500 AND length(headline) <= 100));

ALTER TABLE media_rules DROP CONSTRAINT IF EXISTS media_rules_channel_check,
  ADD CONSTRAINT media_rules_channel_check CHECK (channel IN ('any', 'meta', 'google', 'microsoft', 'tiktok', 'linkedin', 'pinterest'));

ALTER TABLE budget_moves DROP CONSTRAINT IF EXISTS budget_moves_from_channel_check, DROP CONSTRAINT IF EXISTS budget_moves_to_channel_check,
  ADD CONSTRAINT budget_moves_from_channel_check CHECK (from_channel IN ('meta','google','microsoft','tiktok','linkedin','pinterest')),
  ADD CONSTRAINT budget_moves_to_channel_check CHECK (to_channel IN ('meta','google','microsoft','tiktok','linkedin','pinterest'));
