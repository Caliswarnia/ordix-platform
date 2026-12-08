-- Blog feeds to drafts (2026-12-08): a client's RSS or Atom feed (its blog, news or job listings) is checked hourly,
-- and each new item becomes a Social draft (title, short summary, link, image if the feed has one) for the team to
-- review and schedule. Nothing is published by itself. Items already in the feed when it's added are only marked seen.
CREATE TABLE social_feeds (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id        uuid NOT NULL REFERENCES agencies(id),
  client_id        uuid NOT NULL,
  url              text NOT NULL CHECK (url ~ '^https?://' AND length(url) <= 500),
  title            text NOT NULL DEFAULT '' CHECK (length(title) <= 200),
  networks         text[] NOT NULL CHECK (networks <@ '{facebook,instagram,x,linkedin,google}' AND cardinality(networks) BETWEEN 1 AND 5),
  page_id          text NOT NULL DEFAULT '',
  active           boolean NOT NULL DEFAULT true,
  seen             text[] NOT NULL DEFAULT '{}',          -- ids of the newest items already handled (up to 300)
  drafts           int NOT NULL DEFAULT 0 CHECK (drafts >= 0),
  last_checked_at  timestamptz,
  last_error       text CHECK (length(last_error) <= 300),
  created_by       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX social_feeds_due ON social_feeds (last_checked_at) WHERE active;
-- Audited when people add, change or turn off a feed; the hourly bookkeeping (seen, counts, errors) isn't.
CREATE TRIGGER social_feeds_audit_insert AFTER INSERT ON social_feeds FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER social_feeds_audit_update AFTER UPDATE OF url, networks, page_id, active ON social_feeds FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER social_feeds_no_delete BEFORE DELETE ON social_feeds FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON social_feeds TO ordix_member;
ALTER TABLE social_feeds ENABLE ROW LEVEL SECURITY;
CREATE POLICY social_feeds_read ON social_feeds FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));
