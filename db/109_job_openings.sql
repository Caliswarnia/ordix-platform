-- Job openings (2026-12-15): a client's open jobs (title, place, pay, schedule, apply link, details), kept on the
-- Social tab. Each one can become a post draft or a Meta job ad (Employment category) in one tap, and is marked
-- filled or closed when it's done (rows stay). Social view reads them; Social edit adds, edits and closes them.
CREATE TABLE job_openings (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  title       text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 100),
  location    text NOT NULL DEFAULT '' CHECK (length(location) <= 100),
  pay         text NOT NULL DEFAULT '' CHECK (length(pay) <= 60),
  schedule    text NOT NULL DEFAULT '' CHECK (length(schedule) <= 60),
  apply_url   text NOT NULL DEFAULT '' CHECK (apply_url = '' OR (length(apply_url) <= 500 AND apply_url ~ '^https://\S+$')),
  details     text NOT NULL DEFAULT '' CHECK (length(details) <= 1000),
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'filled', 'closed')),
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX job_openings_client ON job_openings (client_id, status);
CREATE TRIGGER job_openings_audit AFTER INSERT OR UPDATE ON job_openings FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER job_openings_no_delete BEFORE DELETE ON job_openings FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON job_openings TO ordix_member;
ALTER TABLE job_openings ENABLE ROW LEVEL SECURITY;
CREATE POLICY job_openings_read ON job_openings FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));
