-- Threads posting (2026-12-10): Social posts can go to a client's Threads profile (Meta's Threads API). A Threads
-- profile connects on its own (provider `threads`, Threads OAuth with the Threads app id and secret of Ordix's Meta
-- app, THREADS_APP_ID / THREADS_APP_SECRET, or the agency's own) and becomes the `threads_account` property. Posts are
-- text (up to 500 characters), with an optional image or library video that Threads fetches from the public address.
ALTER TABLE oauth_apps DROP CONSTRAINT IF EXISTS oauth_apps_provider_check,
  ADD CONSTRAINT oauth_apps_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft','tiktok','tiktok_social','threads'));
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_provider_check,
  ADD CONSTRAINT connections_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft','tiktok','tiktok_social','threads'));
ALTER TABLE oauth_states DROP CONSTRAINT IF EXISTS oauth_states_provider_check,
  ADD CONSTRAINT oauth_states_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft','tiktok','tiktok_social','threads'));
ALTER TABLE connection_properties DROP CONSTRAINT IF EXISTS connection_properties_kind_check,
  ADD CONSTRAINT connection_properties_kind_check CHECK (kind IN ('search_console_site','ga4_property','meta_ad_account','meta_page','x_account','gbp_location','linkedin_page',
    'google_ads_account','microsoft_ads_account','tiktok_ad_account','linkedin_ad_account','tiktok_account','youtube_channel','threads_account'));

ALTER TABLE social_posts DROP CONSTRAINT IF EXISTS social_posts_networks_check,
  ADD CONSTRAINT social_posts_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin,google,tiktok,youtube,threads}' AND cardinality(networks) BETWEEN 1 AND 8);
ALTER TABLE studio_drafts DROP CONSTRAINT IF EXISTS studio_drafts_networks_check,
  ADD CONSTRAINT studio_drafts_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin,google,tiktok,youtube,threads}');
ALTER TABLE social_feeds DROP CONSTRAINT IF EXISTS social_feeds_networks_check,
  ADD CONSTRAINT social_feeds_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin,google,threads}' AND cardinality(networks) BETWEEN 1 AND 6);
ALTER TABLE social_metrics DROP CONSTRAINT IF EXISTS social_metrics_network_check,
  ADD CONSTRAINT social_metrics_network_check CHECK (network IN ('facebook','instagram','x','linkedin','tiktok','youtube','threads'));
