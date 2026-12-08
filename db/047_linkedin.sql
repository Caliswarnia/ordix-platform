-- LinkedIn company pages: a client's LinkedIn connects like the others (OAuth 2.0 authorization code; Ordix's app
-- from LINKEDIN_CLIENT_ID/LINKEDIN_CLIENT_SECRET, or the agency's own), the pages the person administers become
-- `linkedin_page` properties (the selected one is posted as), and posts can go to LinkedIn alongside the others.
-- Tokens last 60 days; a refresh token is kept only when LinkedIn gives one.
ALTER TABLE oauth_apps DROP CONSTRAINT IF EXISTS oauth_apps_provider_check,
  ADD CONSTRAINT oauth_apps_provider_check CHECK (provider IN ('google','meta','x','linkedin'));
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_provider_check,
  ADD CONSTRAINT connections_provider_check CHECK (provider IN ('google','meta','x','linkedin'));
ALTER TABLE oauth_states DROP CONSTRAINT IF EXISTS oauth_states_provider_check,
  ADD CONSTRAINT oauth_states_provider_check CHECK (provider IN ('google','meta','x','linkedin'));
ALTER TABLE connection_properties DROP CONSTRAINT IF EXISTS connection_properties_kind_check,
  ADD CONSTRAINT connection_properties_kind_check CHECK (kind IN ('search_console_site','ga4_property','meta_ad_account','meta_page','x_account','gbp_location','linkedin_page'));
ALTER TABLE social_posts DROP CONSTRAINT IF EXISTS social_posts_networks_check,
  ADD CONSTRAINT social_posts_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin}' AND cardinality(networks) BETWEEN 1 AND 4);
ALTER TABLE studio_drafts DROP CONSTRAINT IF EXISTS studio_drafts_networks_check,
  ADD CONSTRAINT studio_drafts_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin}');
