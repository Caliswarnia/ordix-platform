-- Bluesky posting (2026-12-10): Social posts can go to a client's Bluesky account. Bluesky needs no developer app:
-- a person with Connected accounts edit access enters the account's handle and an app password (Bluesky, Settings,
-- Privacy and security, App passwords), kept encrypted like other tokens, with the rotating session. The account
-- becomes the `bluesky_account` property (external id = the account's DID). Posts are text (300 graphemes) with
-- up to one uploaded image here (up to 1 MB); the first comment is posted as a reply.
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_provider_check,
  ADD CONSTRAINT connections_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft','tiktok','tiktok_social','threads','bluesky'));
ALTER TABLE oauth_states DROP CONSTRAINT IF EXISTS oauth_states_provider_check,
  ADD CONSTRAINT oauth_states_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft','tiktok','tiktok_social','threads','bluesky'));
ALTER TABLE connection_properties DROP CONSTRAINT IF EXISTS connection_properties_kind_check,
  ADD CONSTRAINT connection_properties_kind_check CHECK (kind IN ('search_console_site','ga4_property','meta_ad_account','meta_page','x_account','gbp_location','linkedin_page',
    'google_ads_account','microsoft_ads_account','tiktok_ad_account','linkedin_ad_account','tiktok_account','youtube_channel','threads_account','bluesky_account'));

ALTER TABLE social_posts DROP CONSTRAINT IF EXISTS social_posts_networks_check,
  ADD CONSTRAINT social_posts_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin,google,tiktok,youtube,threads,bluesky}' AND cardinality(networks) BETWEEN 1 AND 9);
ALTER TABLE studio_drafts DROP CONSTRAINT IF EXISTS studio_drafts_networks_check,
  ADD CONSTRAINT studio_drafts_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin,google,tiktok,youtube,threads,bluesky}');
ALTER TABLE social_feeds DROP CONSTRAINT IF EXISTS social_feeds_networks_check,
  ADD CONSTRAINT social_feeds_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin,google,threads,bluesky}' AND cardinality(networks) BETWEEN 1 AND 7);
ALTER TABLE social_metrics DROP CONSTRAINT IF EXISTS social_metrics_network_check,
  ADD CONSTRAINT social_metrics_network_check CHECK (network IN ('facebook','instagram','x','linkedin','tiktok','youtube','threads','bluesky'));
