-- Posting queue (2026-12-08): each client can have weekly time slots (for example Mon/Wed/Fri 09:30) in a time zone.
-- "Add to queue" schedules a draft at the next slot no other scheduled or waiting post of that client already uses.
-- One row per client, changed in place (audited); slots is a JSON array of {"day": 0-6 (Sunday = 0), "time": "HH:MM"}.
CREATE TABLE social_queues (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  tz          text NOT NULL CHECK (length(tz) BETWEEN 1 AND 64),
  slots       jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(slots) = 'array' AND jsonb_array_length(slots) <= 50),
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER social_queues_audit AFTER INSERT OR UPDATE ON social_queues FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER social_queues_no_delete BEFORE DELETE ON social_queues FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON social_queues TO ordix_member;
ALTER TABLE social_queues ENABLE ROW LEVEL SECURITY;
CREATE POLICY social_queues_read ON social_queues FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));
