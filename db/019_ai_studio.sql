-- AI studio: each client can bring the AI of its choice (Claude, ChatGPT or Gemini, with the client's own API key
-- in the secret store) to write landing pages, website pages and social posts, and to make images for posts
-- (ChatGPT and Gemini only). A client without its own key uses the agency's Anthropic key from Ask Ordix.
-- Drafts are kept here. A page can be published at <app>/p/<random name> (served sandboxed: no scripts, no forms),
-- which follows the agency's live_actions setting like any other live change; taking a page down needs only
-- site edit. Social drafts go to the Social tab as ordinary post drafts.

CREATE TABLE client_ai (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id) DEFAULT current_agency_id(),
  provider    text NOT NULL CHECK (provider IN ('anthropic','openai','gemini')),
  model       text NOT NULL CHECK (model ~ '^[A-Za-z0-9._:-]{1,80}$'),
  image_model text NOT NULL DEFAULT '' CHECK (image_model ~ '^[A-Za-z0-9._:-]{0,80}$'),
  secret_ref  text NOT NULL,
  added_by    text NOT NULL DEFAULT current_setting('app.actor', true),
  added_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE FUNCTION audit_client_ai() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO audit_log (actor, agency_id, action, entity, entity_id, before, after)
  VALUES (coalesce(nullif(current_setting('app.actor', true), ''), 'system:unknown'), coalesce(NEW.agency_id, OLD.agency_id), lower(TG_OP), 'client_ai',
          coalesce(NEW.client_id, OLD.client_id)::text, CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) - 'secret_ref' END,
          CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) - 'secret_ref' END);
  RETURN coalesce(NEW, OLD);
END $$;
CREATE TRIGGER client_ai_audit AFTER INSERT OR UPDATE OR DELETE ON client_ai FOR EACH ROW EXECUTE FUNCTION audit_client_ai();
GRANT SELECT (client_id, agency_id, provider, model, image_model, added_by, added_at) ON client_ai TO ordix_member;
ALTER TABLE client_ai ENABLE ROW LEVEL SECURITY;
CREATE POLICY client_ai_read ON client_ai FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND (current_can('accounts', 'view') OR current_can('site', 'view') OR current_can('social', 'view')));

CREATE TABLE studio_drafts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id         uuid NOT NULL REFERENCES agencies(id) DEFAULT current_agency_id(),
  client_id         uuid NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('landing_page','site_page','social_post')),
  title             text NOT NULL DEFAULT '' CHECK (length(title) <= 200),
  brief             text NOT NULL DEFAULT '' CHECK (length(brief) <= 4000),
  content           text NOT NULL DEFAULT '' CHECK (octet_length(content) <= 120000),
  link_url          text NOT NULL DEFAULT '' CHECK (link_url = '' OR link_url ~ '^https://'),
  image_url         text NOT NULL DEFAULT '' CHECK (image_url = '' OR image_url ~ '^https?://'),
  networks          text[] NOT NULL DEFAULT '{}' CHECK (networks <@ '{facebook,instagram,x}'),
  provider          text NOT NULL CHECK (provider IN ('anthropic','openai','gemini')),
  model             text NOT NULL,
  input_tokens      int NOT NULL DEFAULT 0,
  output_tokens     int NOT NULL DEFAULT 0,
  status            text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','unpublished')),
  slug              text UNIQUE CHECK (slug ~ '^[0-9a-f]{32}$'),
  published_content text,
  published_at      timestamptz,
  published_by      text,
  created_by        text NOT NULL DEFAULT current_setting('app.actor', true),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id),
  CHECK (kind <> 'social_post' OR status = 'draft'),
  CHECK (status <> 'published' OR (slug IS NOT NULL AND published_content IS NOT NULL))
);
CREATE INDEX studio_drafts_client ON studio_drafts (client_id, created_at DESC);
-- The page text stays out of the audit log (it can be long); everything else is logged.
CREATE FUNCTION audit_studio_drafts() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO audit_log (actor, agency_id, action, entity, entity_id, before, after)
  VALUES (coalesce(nullif(current_setting('app.actor', true), ''), 'system:unknown'), coalesce(NEW.agency_id, OLD.agency_id), lower(TG_OP), 'studio_drafts',
          coalesce(NEW.id, OLD.id)::text, CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) - 'content' - 'published_content' END,
          CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) - 'content' - 'published_content' END);
  RETURN coalesce(NEW, OLD);
END $$;
CREATE TRIGGER studio_drafts_audit AFTER INSERT OR UPDATE ON studio_drafts FOR EACH ROW EXECUTE FUNCTION audit_studio_drafts();
CREATE TRIGGER studio_drafts_no_delete BEFORE DELETE ON studio_drafts FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE FUNCTION studio_area(p_kind text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_kind = 'social_post' THEN 'social' ELSE 'site' END $$;
GRANT SELECT ON studio_drafts TO ordix_member;
-- Members write drafts; status, address and the published copy change only through studio_publish.
GRANT INSERT (client_id, kind, title, brief, content, link_url, networks, provider, model, input_tokens, output_tokens) ON studio_drafts TO ordix_member;
GRANT UPDATE (title, content, image_url, updated_at) ON studio_drafts TO ordix_member;
ALTER TABLE studio_drafts ENABLE ROW LEVEL SECURITY;
CREATE POLICY studio_read ON studio_drafts FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND current_can(studio_area(kind), 'view'));
CREATE POLICY studio_insert ON studio_drafts FOR INSERT TO ordix_member
  WITH CHECK (agency_id = current_agency_id() AND can_reach_client(client_id) AND current_can(studio_area(kind), 'edit'));
CREATE POLICY studio_update ON studio_drafts FOR UPDATE TO ordix_member
  USING (can_reach_client(client_id) AND current_can(studio_area(kind), 'edit'))
  WITH CHECK (can_reach_client(client_id) AND current_can(studio_area(kind), 'edit'));

-- Publishing a page puts it on the public web, so it follows live_actions (approve_first: site approve);
-- taking it down is always allowed with site edit. Republishing keeps the same address.
CREATE FUNCTION studio_publish(p_id uuid, p_on boolean) RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d studio_drafts;
BEGIN
  SELECT * INTO d FROM studio_drafts WHERE id = p_id AND agency_id = current_agency_id() FOR UPDATE;
  IF NOT FOUND OR NOT can_reach_client(d.client_id) OR NOT current_can('site', 'view') THEN RAISE EXCEPTION 'studio_not_found'; END IF;
  IF d.kind = 'social_post' THEN RAISE EXCEPTION 'studio_not_a_page'; END IF;
  IF NOT current_can('site', 'edit') THEN RAISE EXCEPTION 'studio_no_edit'; END IF;
  IF p_on THEN
    IF NOT (current_can('site', 'approve') OR (SELECT live_actions FROM agencies WHERE id = d.agency_id) = 'immediate') THEN
      RAISE EXCEPTION 'studio_needs_approval';
    END IF;
    IF btrim(d.content) = '' THEN RAISE EXCEPTION 'studio_empty'; END IF;
    UPDATE studio_drafts SET status = 'published', published_content = content,
           slug = coalesce(slug, replace(gen_random_uuid()::text, '-', '')),
           published_at = now(), published_by = current_setting('app.actor', true)
     WHERE id = p_id RETURNING * INTO d;
  ELSE
    UPDATE studio_drafts SET status = 'unpublished', published_content = NULL WHERE id = p_id RETURNING * INTO d;
  END IF;
  RETURN json_build_object('id', d.id, 'status', d.status, 'slug', d.slug);
END $$;
REVOKE ALL ON FUNCTION studio_publish(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION studio_publish(uuid, boolean) TO ordix_member;
