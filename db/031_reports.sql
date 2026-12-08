-- White-label PDF reports (Semrush/Ahrefs parity, 031): a branded PDF per client (the agency's name and color,
-- never Ordix's) from data Ordix already has: Search Console, rankings and Share of Voice, AI search, map grids,
-- site health, backlinks, Meta ads, social posts and alerts. Made on demand or on a schedule (weekly or monthly)
-- and emailed to up to 10 people (Amazon SES). Reports are kept as made (append-only) and can be downloaded again.
-- Reports view to see and download; reports edit to make, schedule and send.
CREATE TABLE report_schedules (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id    uuid NOT NULL REFERENCES agencies(id),
  client_id    uuid NOT NULL,
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  sections     text[] NOT NULL CHECK (cardinality(sections) >= 1 AND sections <@ ARRAY['search','keywords','ai','local','site','backlinks','ads','social','alerts']),
  frequency    text NOT NULL CHECK (frequency IN ('weekly','monthly')),
  recipients   text[] NOT NULL DEFAULT '{}' CHECK (cardinality(recipients) <= 10),
  note         text NOT NULL DEFAULT '' CHECK (length(note) <= 2000),     -- a message at the top of the report and email
  active       boolean NOT NULL DEFAULT true,
  next_run_at  timestamptz NOT NULL,
  created_by   text NOT NULL,
  updated_by   text NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX report_schedules_due ON report_schedules (next_run_at) WHERE active;
CREATE TRIGGER report_schedules_audit AFTER INSERT OR UPDATE ON report_schedules FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER report_schedules_no_delete BEFORE DELETE ON report_schedules FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE FUNCTION report_schedules_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM unnest(NEW.recipients) r WHERE r !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' OR r <> lower(r)) THEN
    RAISE EXCEPTION 'Recipients must be email addresses' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.active AND (TG_OP = 'INSERT' OR NOT OLD.active) AND (SELECT count(*) FROM report_schedules WHERE client_id = NEW.client_id AND active AND id <> NEW.id) >= 5 THEN
    RAISE EXCEPTION 'A client can have up to 5 report schedules' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER report_schedules_guard BEFORE INSERT OR UPDATE ON report_schedules FOR EACH ROW EXECUTE FUNCTION report_schedules_guard();

CREATE TABLE reports (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id     uuid NOT NULL REFERENCES agencies(id),
  client_id     uuid NOT NULL,
  schedule_id   uuid REFERENCES report_schedules(id),
  title         text NOT NULL,
  period_start  date NOT NULL,
  period_end    date NOT NULL CHECK (period_end >= period_start),
  sections      text[] NOT NULL,
  pdf           bytea NOT NULL CHECK (octet_length(pdf) <= 5000000),
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX reports_client ON reports (client_id, created_at DESC);
CREATE TRIGGER reports_no_change BEFORE UPDATE OR DELETE ON reports FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE report_sends (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id  uuid NOT NULL REFERENCES reports(id),
  recipient  text NOT NULL,
  sent_by    text NOT NULL,
  sent_at    timestamptz NOT NULL DEFAULT now(),
  status     text NOT NULL CHECK (status IN ('sent','failed')),
  error      text
);
CREATE INDEX report_sends_report ON report_sends (report_id);
CREATE TRIGGER report_sends_no_change BEFORE UPDATE OR DELETE ON report_sends FOR EACH ROW EXECUTE FUNCTION forbid_change();

GRANT SELECT ON report_schedules, report_sends TO ordix_member;
GRANT SELECT (id, agency_id, client_id, schedule_id, title, period_start, period_end, sections, created_by, created_at) ON reports TO ordix_member;
ALTER TABLE report_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_sends ENABLE ROW LEVEL SECURITY;
CREATE POLICY report_schedules_read ON report_schedules FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('reports', 'view'));
CREATE POLICY reports_read ON reports FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('reports', 'view'));
CREATE POLICY report_sends_read ON report_sends FOR SELECT TO ordix_member
  USING (EXISTS (SELECT 1 FROM reports r WHERE r.id = report_sends.report_id AND can_reach_client(r.client_id) AND current_can('reports', 'view')));
-- Changes and the PDF itself go through the app (as the database owner) after its reports check.
