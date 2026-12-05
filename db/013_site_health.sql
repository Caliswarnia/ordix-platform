-- Site health: an audit of the client's own site (the polite crawler from 008, plus canonical, noindex,
-- image alt text, robots.txt and sitemap facts), a health score, and a fix queue. Fixes need someone with
-- site approve; nothing changes a site automatically. Until the WordPress/Webflow connectors exist, an
-- approved fix is a task that someone marks done once the site is changed.

ALTER TABLE crawl_pages ADD COLUMN canonical text NOT NULL DEFAULT '',
                        ADD COLUMN noindex boolean NOT NULL DEFAULT false,
                        ADD COLUMN images int NOT NULL DEFAULT 0,
                        ADD COLUMN images_no_alt int NOT NULL DEFAULT 0;
ALTER TABLE site_crawls ADD COLUMN site jsonb NOT NULL DEFAULT '{}',
                        ADD COLUMN purpose text NOT NULL DEFAULT 'competitors' CHECK (purpose IN ('competitors','audit'));

-- People with site health access read the client's own crawls (competitor crawls stay with competitors access).
CREATE POLICY crawl_read_site ON site_crawls FOR SELECT TO ordix_member USING (role = 'client' AND can_reach_client(client_id) AND current_can('site', 'view'));
CREATE POLICY crawl_page_read_site ON crawl_pages FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND current_can('site', 'view') AND EXISTS (SELECT 1 FROM site_crawls s WHERE s.id = crawl_id AND s.role = 'client'));

CREATE TABLE site_fixes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id    uuid NOT NULL REFERENCES agencies(id),
  client_id    uuid NOT NULL,
  crawl_id     uuid NOT NULL REFERENCES site_crawls(id),
  check_key    text NOT NULL,                 -- which check found it, e.g. title_long
  severity     text NOT NULL CHECK (severity IN ('high','medium','low')),
  target_url   text,                          -- null for site-wide fixes
  title        text NOT NULL,
  detail       text NOT NULL,
  suggestion   text NOT NULL DEFAULT '',      -- a proposed value where Ordix can offer one (e.g. a shorter title)
  fingerprint  text NOT NULL,                 -- the same issue isn't queued twice while open
  status       text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved','rejected','done')),
  found_at     timestamptz NOT NULL DEFAULT now(),
  decided_by   text, decided_at timestamptz,
  done_by      text, done_at timestamptz,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id),
  CONSTRAINT fix_decision_recorded CHECK ((status = 'proposed') = (decided_by IS NULL)),
  CONSTRAINT fix_done_recorded CHECK ((status = 'done') = (done_by IS NOT NULL))
);
CREATE UNIQUE INDEX site_fixes_open ON site_fixes (client_id, fingerprint) WHERE status IN ('proposed','approved');
CREATE TRIGGER site_fixes_audit AFTER INSERT OR UPDATE ON site_fixes FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER site_fixes_no_delete BEFORE DELETE ON site_fixes FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE FUNCTION site_fixes_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A new audit closes open fixes it no longer finds (only the app's own audit, never a member).
  IF OLD.status = 'proposed' AND NEW.status = 'done' AND NEW.done_by = 'system:audit' AND current_user <> 'ordix_member' THEN RETURN NEW; END IF;
  IF NOT ((OLD.status = 'proposed' AND NEW.status IN ('approved','rejected')) OR (OLD.status = 'approved' AND NEW.status = 'done') OR OLD.status = NEW.status) THEN
    RAISE EXCEPTION 'A fix goes from proposed to approved or rejected, and from approved to done' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.check_key, NEW.title, NEW.detail, NEW.suggestion, NEW.target_url, NEW.client_id) IS DISTINCT FROM (OLD.check_key, OLD.title, OLD.detail, OLD.suggestion, OLD.target_url, OLD.client_id) THEN
    RAISE EXCEPTION 'A queued fix can''t be edited' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER site_fixes_guard BEFORE UPDATE ON site_fixes FOR EACH ROW EXECUTE FUNCTION site_fixes_guard();

GRANT SELECT ON site_fixes TO ordix_member;
GRANT UPDATE (status, decided_by, decided_at, done_by, done_at) ON site_fixes TO ordix_member;
ALTER TABLE site_fixes ENABLE ROW LEVEL SECURITY;
CREATE POLICY fix_read ON site_fixes FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('site', 'view'));
-- Approving or rejecting needs site approve; marking an approved fix done needs site edit.
CREATE POLICY fix_decide ON site_fixes FOR UPDATE TO ordix_member
  USING (can_reach_client(client_id) AND (current_can('site', 'approve') OR (status = 'approved' AND current_can('site', 'edit'))))
  WITH CHECK (can_reach_client(client_id) AND (current_can('site', 'approve') OR status = 'done'));
