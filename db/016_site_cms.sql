-- Site platform connectors: a client's WordPress or Webflow site can be connected so approved site-health fixes
-- (too-long titles and meta descriptions) are applied to the page directly instead of becoming tasks.
--   WordPress: the site address, a WordPress user and an application password (Users > Profile > Application
--     Passwords). Titles and descriptions are written to the SEO plugin's fields (Yoast, Rank Math or SEOPress)
--     through the WordPress REST API; the plugin must expose them to the API (Ordix shows a short snippet if not).
--   Webflow: a site API token with Pages read/write and Sites read/write. Page SEO fields are updated and the site
--     is published (or the change is left staged in Webflow for someone to publish).
-- Applying changes the live site, so it follows the agency's live_actions setting like merging a pull request.

CREATE TABLE client_cms (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id) DEFAULT current_agency_id(),
  platform    text NOT NULL CHECK (platform IN ('wordpress','webflow')),
  site_url    text NOT NULL DEFAULT '' CHECK (site_url = '' OR site_url ~ '^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/-]*)?$'),
  site_id     text NOT NULL DEFAULT '' CHECK (site_id ~ '^[A-Za-z0-9]{0,64}$'),   -- Webflow site id
  site_name   text NOT NULL DEFAULT '',
  username    text NOT NULL DEFAULT '',                                           -- WordPress user the application password belongs to
  seo_plugin  text NOT NULL DEFAULT '',                                           -- WordPress: yoast, rankmath, seopress or '' (none found)
  secret_ref  text NOT NULL,
  added_by    text NOT NULL DEFAULT current_setting('app.actor', true),
  added_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE FUNCTION audit_client_cms() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO audit_log (actor, agency_id, action, entity, entity_id, before, after)
  VALUES (coalesce(nullif(current_setting('app.actor', true), ''), 'system:unknown'), coalesce(NEW.agency_id, OLD.agency_id), lower(TG_OP), 'client_cms',
          coalesce(NEW.client_id, OLD.client_id)::text, CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) - 'secret_ref' END,
          CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) - 'secret_ref' END);
  RETURN coalesce(NEW, OLD);
END $$;
CREATE TRIGGER client_cms_audit AFTER INSERT OR UPDATE OR DELETE ON client_cms FOR EACH ROW EXECUTE FUNCTION audit_client_cms();
-- Members see which site is connected, never the credential reference; connecting goes through the app (accounts edit).
GRANT SELECT (client_id, agency_id, platform, site_url, site_id, site_name, username, seo_plugin, added_by, added_at) ON client_cms TO ordix_member;
ALTER TABLE client_cms ENABLE ROW LEVEL SECURITY;
CREATE POLICY cms_read ON client_cms FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND (current_can('site', 'view') OR current_can('accounts', 'view')));

-- Where a fix was applied (platform and page/post id) and when; a staged Webflow change waits for publishing.
ALTER TABLE site_fixes ADD COLUMN applied_via text CHECK (applied_via IN ('wordpress','webflow')),
                       ADD COLUMN applied_ref text, ADD COLUMN applied_at timestamptz, ADD COLUMN applied_by text;
