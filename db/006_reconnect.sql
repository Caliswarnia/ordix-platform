-- Reconnecting the same Google or Meta login for a client replaces the earlier connection instead of
-- adding a second one. The earlier connection is closed (its local token deleted, never revoked, because
-- revoking would also cut off the new one: Google and Meta revoke the whole grant for that login and app).
-- Dashboard choices (selected site, property, ad account, Page) carry over when the new connection has them.

-- Closes every other open connection for the same client, provider and login as p_new, moves selections
-- to p_new's matching properties, and returns the closed connections' token references for the app to delete.
CREATE FUNCTION supersede_connections(p_new uuid) RETURNS text[] LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  n    connections%ROWTYPE;
  refs text[] := '{}';
  keep jsonb;
BEGIN
  SELECT * INTO n FROM connections WHERE id = p_new;
  IF NOT FOUND OR n.status = 'disconnected' OR n.account_email IS NULL THEN RETURN refs; END IF;
  -- Selections on the older connections, by kind and outside id.
  SELECT coalesce(jsonb_agg(jsonb_build_object('kind', p.kind, 'ext', p.external_id)), '[]') INTO keep
    FROM connection_properties p JOIN connections c ON c.id = p.connection_id
   WHERE c.client_id = n.client_id AND c.provider = n.provider AND lower(c.account_email) = lower(n.account_email)
     AND c.via_agency_app = n.via_agency_app AND c.id <> n.id AND c.status <> 'disconnected' AND p.selected;
  SELECT coalesce(array_agg(token_ref), '{}') INTO refs FROM connections c
   WHERE c.client_id = n.client_id AND c.provider = n.provider AND lower(c.account_email) = lower(n.account_email)
     AND c.via_agency_app = n.via_agency_app AND c.id <> n.id AND c.status <> 'disconnected';
  DELETE FROM connection_properties p USING connections c
   WHERE c.id = p.connection_id AND c.client_id = n.client_id AND c.provider = n.provider
     AND lower(c.account_email) = lower(n.account_email) AND c.via_agency_app = n.via_agency_app AND c.id <> n.id AND c.status <> 'disconnected';
  UPDATE connections c SET status = 'disconnected', token_ref = NULL, disconnected_at = now(),
         disconnected_by = coalesce(nullif(current_setting('app.actor', true), ''), 'system') || ' (replaced by reconnect)'
   WHERE c.client_id = n.client_id AND c.provider = n.provider AND lower(c.account_email) = lower(n.account_email)
     AND c.via_agency_app = n.via_agency_app AND c.id <> n.id AND c.status <> 'disconnected';
  -- Carry the dashboard choices over where the new connection has the same property.
  UPDATE connection_properties p SET selected = true
   WHERE p.connection_id = n.id AND EXISTS (SELECT 1 FROM jsonb_array_elements(keep) k WHERE k->>'kind' = p.kind AND k->>'ext' = p.external_id)
     AND NOT EXISTS (SELECT 1 FROM connection_properties y WHERE y.client_id = p.client_id AND y.kind = p.kind AND y.selected);
  RETURN refs;
END $$;
REVOKE ALL ON FUNCTION supersede_connections(uuid) FROM PUBLIC;

-- True when another open connection (any client) uses the same login through the same app, so revoking
-- this one's grant with the provider would cut that one off too.
CREATE FUNCTION grant_shared(p_connection uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM connections c JOIN connections o ON o.id <> c.id AND o.provider = c.provider
      AND lower(o.account_email) = lower(c.account_email) AND o.via_agency_app = c.via_agency_app
      AND (NOT c.via_agency_app OR o.agency_id = c.agency_id) AND o.status <> 'disconnected'
    WHERE c.id = p_connection AND c.account_email IS NOT NULL);
$$;
REVOKE ALL ON FUNCTION grant_shared(uuid) FROM PUBLIC;
