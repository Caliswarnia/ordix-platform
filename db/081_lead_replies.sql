-- Automatic replies to new leads (2026-12-11): a client can have an email sent to each person who fills in its lead
-- forms ("Thanks for applying, we'll call you within a day"), from the client's name with replies going to the
-- client's chosen address. Sent only to leads that arrived in the last 2 days (never to the backlog read on the first
-- check), once per lead. Set with Ads edit, read with Ads view; changed only through the app.
CREATE TABLE ad_lead_replies (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  enabled     boolean NOT NULL DEFAULT false,
  reply_to    text NOT NULL CHECK (reply_to ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' AND length(reply_to) <= 200),
  subject     text NOT NULL CHECK (length(subject) BETWEEN 1 AND 150),
  body        text NOT NULL CHECK (length(body) BETWEEN 1 AND 3000),
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER ad_lead_replies_audit AFTER INSERT OR UPDATE ON ad_lead_replies FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER ad_lead_replies_no_delete BEFORE DELETE ON ad_lead_replies FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON ad_lead_replies TO ordix_member;
ALTER TABLE ad_lead_replies ENABLE ROW LEVEL SECURITY;
CREATE POLICY ad_lead_replies_read ON ad_lead_replies FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));

ALTER TABLE ad_leads ADD COLUMN replied_at timestamptz, ADD COLUMN reply_error text CHECK (length(reply_error) <= 300);
