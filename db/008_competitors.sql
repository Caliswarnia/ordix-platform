-- Competitor analysis: polite crawls of the client's and confirmed competitors' public pages
-- (titles, descriptions, headings, schema types, link counts, speed — never page text), the comparison,
-- and a queue of proposed changes that an approver must accept before anything is done.

CREATE TABLE site_crawls (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id    uuid NOT NULL REFERENCES agencies(id),
  client_id    uuid NOT NULL,
  domain       text NOT NULL,
  role         text NOT NULL CHECK (role IN ('client','competitor')),
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  pages        int NOT NULL DEFAULT 0,
  blocked      int NOT NULL DEFAULT 0,     -- pages skipped because robots.txt disallows them
  error        text,
  started_by   text NOT NULL,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX site_crawls_client ON site_crawls (client_id, domain, started_at DESC);

CREATE TABLE crawl_pages (
  crawl_id     uuid NOT NULL REFERENCES site_crawls(id),
  agency_id    uuid NOT NULL REFERENCES agencies(id),
  client_id    uuid NOT NULL,
  url          text NOT NULL,
  status       int NOT NULL,
  ms           int NOT NULL,
  title        text NOT NULL DEFAULT '',
  description  text NOT NULL DEFAULT '',
  h1           text NOT NULL DEFAULT '',
  words        int NOT NULL DEFAULT 0,
  schema_types text[] NOT NULL DEFAULT '{}',
  internal_links int NOT NULL DEFAULT 0,
  PRIMARY KEY (crawl_id, url)
);
CREATE TRIGGER crawl_pages_no_change BEFORE UPDATE OR DELETE ON crawl_pages FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE change_queue (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id    uuid NOT NULL REFERENCES agencies(id),
  client_id    uuid NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('new_page','rewrite','schema','link','speed')),
  target_url   text,
  title        text NOT NULL,
  detail       text NOT NULL,
  evidence     jsonb NOT NULL DEFAULT '{}',
  fingerprint  text NOT NULL,              -- same suggestion isn't queued twice while open
  status       text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','approved','rejected','done')),
  proposed_at  timestamptz NOT NULL DEFAULT now(),
  decided_by   text,
  decided_at   timestamptz,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id),
  CONSTRAINT decision_recorded CHECK ((status = 'proposed') = (decided_by IS NULL))
);
CREATE UNIQUE INDEX change_queue_open ON change_queue (client_id, fingerprint) WHERE status IN ('proposed','approved');
CREATE TRIGGER change_queue_audit AFTER INSERT OR UPDATE ON change_queue FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER change_queue_no_delete BEFORE DELETE ON change_queue FOR EACH ROW EXECUTE FUNCTION forbid_change();
-- Decisions only move forward: proposed -> approved | rejected, approved -> done.
CREATE FUNCTION change_queue_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT ((OLD.status = 'proposed' AND NEW.status IN ('approved','rejected')) OR (OLD.status = 'approved' AND NEW.status = 'done') OR OLD.status = NEW.status) THEN
    RAISE EXCEPTION 'A change can go from proposed to approved or rejected, and from approved to done' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.kind <> OLD.kind OR NEW.client_id <> OLD.client_id OR NEW.title <> OLD.title OR NEW.detail <> OLD.detail THEN
    RAISE EXCEPTION 'A proposed change can''t be edited after it''s queued' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER change_queue_guard BEFORE UPDATE ON change_queue FOR EACH ROW EXECUTE FUNCTION change_queue_guard();

GRANT SELECT ON site_crawls, crawl_pages, change_queue TO ordix_member;
GRANT UPDATE (status, decided_by, decided_at) ON change_queue TO ordix_member;
ALTER TABLE site_crawls ENABLE ROW LEVEL SECURITY;
ALTER TABLE crawl_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_queue ENABLE ROW LEVEL SECURITY;
CREATE POLICY crawl_read ON site_crawls FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('competitors', 'view'));
CREATE POLICY crawl_page_read ON crawl_pages FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('competitors', 'view'));
CREATE POLICY change_read ON change_queue FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('competitors', 'view'));
-- Approving or rejecting needs 'approve'; marking an approved change done needs 'edit'.
CREATE POLICY change_decide ON change_queue FOR UPDATE TO ordix_member
  USING (can_reach_client(client_id) AND (current_can('competitors', 'approve') OR (status = 'approved' AND current_can('competitors', 'edit'))))
  WITH CHECK (can_reach_client(client_id) AND (current_can('competitors', 'approve') OR status = 'done'));
