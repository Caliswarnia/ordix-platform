-- Social posting: compose posts for a client's Facebook Page and its linked Instagram account, publish now or
-- on a schedule, and see them on a content calendar. Owner decision 2026-12-05: Ordix publishes for agencies on
-- connected Pages. Publishing follows the agency's live_actions setting (011): 'immediate' lets social edit
-- publish or schedule; 'approve_first' sends posts to someone with social approve first.
-- Ordix keeps scheduled posts itself and publishes them when due (Instagram has no scheduling through its API).

CREATE TABLE social_posts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id     uuid NOT NULL REFERENCES agencies(id) DEFAULT current_agency_id(),
  client_id     uuid NOT NULL,
  page_id       text NOT NULL DEFAULT '',                 -- the Facebook Page (its id at Meta)
  networks      text[] NOT NULL DEFAULT '{facebook}' CHECK (networks <@ '{facebook,instagram}' AND cardinality(networks) BETWEEN 1 AND 2),
  message       text NOT NULL DEFAULT '' CHECK (length(message) <= 2200),
  link_url      text NOT NULL DEFAULT '' CHECK (link_url = '' OR link_url ~ '^https://'),
  image_url     text NOT NULL DEFAULT '' CHECK (image_url = '' OR image_url ~ '^https://'),
  scheduled_at  timestamptz,                              -- null: publish when sent
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','waiting_approval','scheduled','publishing','published','partly_published','failed','rejected')),
  results       jsonb NOT NULL DEFAULT '{}',              -- per network: {"id": "...", "url": "...", "error": "..."}
  created_by    text NOT NULL DEFAULT current_setting('app.actor', true),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id),
  CONSTRAINT instagram_needs_image CHECK (NOT ('instagram' = ANY (networks)) OR image_url <> '' OR status = 'draft'),
  CONSTRAINT something_to_post CHECK (message <> '' OR image_url <> '' OR status = 'draft')
);
CREATE INDEX social_posts_client ON social_posts (client_id, coalesce(scheduled_at, created_at));
CREATE INDEX social_posts_due ON social_posts (scheduled_at) WHERE status = 'scheduled';
CREATE TRIGGER social_posts_audit AFTER INSERT OR UPDATE ON social_posts FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER social_posts_no_delete BEFORE DELETE ON social_posts FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE FUNCTION social_posts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  IF OLD.status IN ('published','partly_published','publishing') AND (NEW.page_id, NEW.networks, NEW.message, NEW.link_url, NEW.image_url)
       IS DISTINCT FROM (OLD.page_id, OLD.networks, OLD.message, OLD.link_url, OLD.image_url) THEN
    RAISE EXCEPTION 'A published post can''t be edited here; edit it on Facebook or Instagram' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.client_id <> OLD.client_id OR NEW.agency_id <> OLD.agency_id OR NEW.created_by <> OLD.created_by THEN
    RAISE EXCEPTION 'A post stays with its client' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER social_posts_guard BEFORE UPDATE ON social_posts FOR EACH ROW EXECUTE FUNCTION social_posts_guard();

-- Members write drafts (social edit); scheduling, approval and publishing go through the app as the system
-- actor after the access checks, so members get no UPDATE on status or results.
GRANT SELECT ON social_posts TO ordix_member;
GRANT INSERT (client_id, page_id, networks, message, link_url, image_url, scheduled_at) ON social_posts TO ordix_member;
GRANT UPDATE (page_id, networks, message, link_url, image_url, scheduled_at) ON social_posts TO ordix_member;
ALTER TABLE social_posts ENABLE ROW LEVEL SECURITY;
CREATE POLICY social_read ON social_posts FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));
CREATE POLICY social_draft ON social_posts FOR INSERT TO ordix_member
  WITH CHECK (agency_id = current_agency_id() AND can_reach_client(client_id) AND current_can('social', 'edit') AND status = 'draft');
CREATE POLICY social_edit ON social_posts FOR UPDATE TO ordix_member
  USING (can_reach_client(client_id) AND current_can('social', 'edit') AND status IN ('draft','failed','rejected'))
  WITH CHECK (can_reach_client(client_id) AND current_can('social', 'edit'));

-- Images uploaded for posts and ads. The file is served at /media/<file_name> without a session, because
-- Instagram and Facebook fetch it from there; the name is random (128 bits), so it can't be guessed.
CREATE TABLE media_files (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id     uuid NOT NULL REFERENCES agencies(id) DEFAULT current_agency_id(),
  client_id     uuid NOT NULL,
  file_name     text NOT NULL UNIQUE CHECK (file_name ~ '^[0-9a-f]{32}\.(jpg|png)$'),
  content_type  text NOT NULL CHECK (content_type IN ('image/jpeg','image/png')),
  bytes         int NOT NULL CHECK (bytes > 0 AND bytes <= 8388608),
  original_name text NOT NULL DEFAULT '',
  uploaded_by   text NOT NULL DEFAULT current_setting('app.actor', true),
  uploaded_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER media_files_audit AFTER INSERT ON media_files FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER media_files_no_change BEFORE UPDATE OR DELETE ON media_files FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON media_files TO ordix_member;
GRANT INSERT (client_id, file_name, content_type, bytes, original_name) ON media_files TO ordix_member;
ALTER TABLE media_files ENABLE ROW LEVEL SECURITY;
CREATE POLICY media_read ON media_files FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND (current_can('social', 'view') OR current_can('ads', 'view')));
CREATE POLICY media_add ON media_files FOR INSERT TO ordix_member
  WITH CHECK (agency_id = current_agency_id() AND can_reach_client(client_id) AND (current_can('social', 'edit') OR current_can('ads', 'edit')));
