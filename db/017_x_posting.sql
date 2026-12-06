-- X posting: a client's X account is connected like Google and Meta (OAuth 2.0 with PKCE; the rotating refresh
-- token lives in the secret store, replaced on every refresh), and posts can go to X alongside Facebook and
-- Instagram. Publishing follows the agency's live_actions setting like every other post.
-- X has no email for the login, so a connection's account_email holds the handle (@name).

ALTER TABLE oauth_apps DROP CONSTRAINT IF EXISTS oauth_apps_provider_check,
  ADD CONSTRAINT oauth_apps_provider_check CHECK (provider IN ('google','meta','x'));
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_provider_check,
  ADD CONSTRAINT connections_provider_check CHECK (provider IN ('google','meta','x'));
ALTER TABLE oauth_states DROP CONSTRAINT IF EXISTS oauth_states_provider_check,
  ADD CONSTRAINT oauth_states_provider_check CHECK (provider IN ('google','meta','x'));
ALTER TABLE connection_properties DROP CONSTRAINT IF EXISTS connection_properties_kind_check,
  ADD CONSTRAINT connection_properties_kind_check CHECK (kind IN ('search_console_site','ga4_property','meta_ad_account','meta_page','x_account'));

-- PKCE: the code verifier for an X sign-in is kept with its single-use state (set by the server right after
-- begin_connection) and handed back, then cleared, when the state is consumed.
ALTER TABLE oauth_states ADD COLUMN pkce_verifier text;
CREATE OR REPLACE FUNCTION consume_oauth_state(p_state_sha256 text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE s oauth_states%ROWTYPE; v text;
BEGIN
  SELECT pkce_verifier INTO v FROM oauth_states WHERE state_sha256 = p_state_sha256 AND used_at IS NULL AND expires_at > now() FOR UPDATE;
  UPDATE oauth_states SET used_at = now(), pkce_verifier = NULL
    WHERE state_sha256 = p_state_sha256 AND used_at IS NULL AND expires_at > now() RETURNING * INTO s;
  IF NOT FOUND THEN RAISE EXCEPTION 'This sign-in link has expired or was already used. Start again.'; END IF;
  IF NOT has_access(s.membership_id, 'accounts', 'edit') THEN RAISE EXCEPTION 'You no longer have access to connect accounts'; END IF;
  RETURN jsonb_build_object('membershipId', s.membership_id, 'clientId', s.client_id, 'provider', s.provider,
    'agencyId', (SELECT agency_id FROM memberships WHERE id = s.membership_id),
    'personId', (SELECT person_id FROM memberships WHERE id = s.membership_id), 'verifier', v);
END $$;

-- Posts can go to X too (up to all three networks).
ALTER TABLE social_posts DROP CONSTRAINT IF EXISTS social_posts_networks_check,
  ADD CONSTRAINT social_posts_networks_check CHECK (networks <@ '{facebook,instagram,x}' AND cardinality(networks) BETWEEN 1 AND 3);
