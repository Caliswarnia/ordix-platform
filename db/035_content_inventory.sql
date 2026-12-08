-- Content inventory (Ahrefs parity): every page of the client's site from the latest site health crawl, joined with
-- its Search Console clicks (last 28 days vs the 28 before, and 90 days) and its sitemap date, flagged as declining,
-- getting no search traffic, out of date, thin or broken, with a suggested action. Nothing is pulled from paid APIs.
-- The team records what to do with each page (content_decisions: keep, update, expand, merge, redirect, remove,
-- with a note); decisions are audited and replaced, never deleted. SEO view to see; SEO edit to decide.
ALTER TABLE crawl_pages ADD COLUMN lastmod text CHECK (lastmod IS NULL OR length(lastmod) <= 25);   -- the sitemap's <lastmod> for the page

CREATE TABLE content_decisions (
  client_id   uuid NOT NULL,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  page        text NOT NULL CHECK (length(page) BETWEEN 1 AND 1000),   -- host without www + path, no trailing slash
  action      text NOT NULL CHECK (action IN ('keep','update','expand','merge','redirect','remove')),
  note        text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  decided_by  text NOT NULL,
  decided_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, page),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER content_decisions_audit AFTER INSERT OR UPDATE ON content_decisions FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER content_decisions_no_delete BEFORE DELETE ON content_decisions FOR EACH ROW EXECUTE FUNCTION forbid_change();

GRANT SELECT ON content_decisions TO ordix_member;
ALTER TABLE content_decisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY content_decisions_read ON content_decisions FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('seo', 'view'));
