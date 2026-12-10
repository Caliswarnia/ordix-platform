-- Pinterest posting (2026-12-10): Social posts can go to a client's Pinterest board as image Pins. A Pinterest account
-- connects with Pinterest's OAuth (provider `pinterest`; Ordix's app PINTEREST_APP_ID / PINTEREST_APP_SECRET, or the
-- agency's own); its boards become `pinterest_board` properties and the chosen one gets the Pins. The Pin's title is
-- the text's first line (up to 100 characters), the description the text (up to 500), and the link the post's link.
ALTER TABLE oauth_apps DROP CONSTRAINT IF EXISTS oauth_apps_provider_check,
  ADD CONSTRAINT oauth_apps_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft','tiktok','tiktok_social','threads','pinterest'));
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_provider_check,
  ADD CONSTRAINT connections_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft','tiktok','tiktok_social','threads','bluesky','pinterest'));
ALTER TABLE oauth_states DROP CONSTRAINT IF EXISTS oauth_states_provider_check,
  ADD CONSTRAINT oauth_states_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft','tiktok','tiktok_social','threads','bluesky','pinterest'));
ALTER TABLE connection_properties DROP CONSTRAINT IF EXISTS connection_properties_kind_check,
  ADD CONSTRAINT connection_properties_kind_check CHECK (kind IN ('search_console_site','ga4_property','meta_ad_account','meta_page','x_account','gbp_location','linkedin_page',
    'google_ads_account','microsoft_ads_account','tiktok_ad_account','linkedin_ad_account','tiktok_account','youtube_channel','threads_account','bluesky_account','pinterest_board'));

ALTER TABLE social_posts DROP CONSTRAINT IF EXISTS social_posts_networks_check,
  ADD CONSTRAINT social_posts_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin,google,tiktok,youtube,threads,bluesky,pinterest}' AND cardinality(networks) BETWEEN 1 AND 10);
ALTER TABLE studio_drafts DROP CONSTRAINT IF EXISTS studio_drafts_networks_check,
  ADD CONSTRAINT studio_drafts_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin,google,tiktok,youtube,threads,bluesky,pinterest}');
ALTER TABLE social_metrics DROP CONSTRAINT IF EXISTS social_metrics_network_check,
  ADD CONSTRAINT social_metrics_network_check CHECK (network IN ('facebook','instagram','x','linkedin','tiktok','youtube','threads','bluesky','pinterest'));
