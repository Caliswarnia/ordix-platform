-- Microsoft Advertising (owner request 2026-12-10): Search campaigns on the client's own Microsoft Advertising account
-- (Bing, Yahoo, DuckDuckGo and partner search), built and run from Ordix exactly like Google Search campaigns.
-- A client connects Microsoft (a Microsoft sign-in with the msads.manage scope; Ordix's app from MICROSOFT_CLIENT_ID /
-- MICROSOFT_CLIENT_SECRET, or the agency's own) and chooses a `microsoft_ads_account` ("customer>account").
-- Microsoft campaigns use the same columns as Google's (keywords, negatives, match type, headlines, descriptions,
-- max cost per click, countries) and the same build steps record (`google_steps`).
ALTER TABLE oauth_apps DROP CONSTRAINT IF EXISTS oauth_apps_provider_check,
  ADD CONSTRAINT oauth_apps_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft'));
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_provider_check,
  ADD CONSTRAINT connections_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft'));
ALTER TABLE oauth_states DROP CONSTRAINT IF EXISTS oauth_states_provider_check,
  ADD CONSTRAINT oauth_states_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft'));
ALTER TABLE connection_properties DROP CONSTRAINT IF EXISTS connection_properties_kind_check,
  ADD CONSTRAINT connection_properties_kind_check CHECK (kind IN ('search_console_site','ga4_property','meta_ad_account','meta_page','x_account','gbp_location','linkedin_page','google_ads_account','microsoft_ads_account'));

ALTER TABLE paid_campaigns DROP CONSTRAINT IF EXISTS paid_campaigns_channel_check,
  ADD CONSTRAINT paid_campaigns_channel_check CHECK (channel IN ('meta','google','microsoft'));

-- Rules can target Microsoft campaigns; search term rules work on Google and Microsoft (not Meta).
ALTER TABLE media_rules DROP CONSTRAINT IF EXISTS media_rules_channel_check,
  ADD CONSTRAINT media_rules_channel_check CHECK (channel IN ('any', 'meta', 'google', 'microsoft'));
ALTER TABLE media_rules DROP CONSTRAINT search_terms_are_google,
  ADD CONSTRAINT search_terms_are_search CHECK (metric <> 'search_term_no_conversions' OR channel <> 'meta');
