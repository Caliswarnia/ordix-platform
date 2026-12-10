-- Budget moves (2026-12-10): each Move it on the cross-channel suggestion is recorded, so the same client isn't offered
-- another move for 7 days (the 28/30-day numbers behind the suggestion don't change right after a move, so it would
-- keep suggesting the same shift). Written by the server after the access check; members read their own clients'.
CREATE TABLE budget_moves (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id    uuid NOT NULL REFERENCES agencies(id),
  client_id    uuid NOT NULL,
  from_channel text NOT NULL CHECK (from_channel IN ('meta','google','microsoft','tiktok','linkedin')),
  to_channel   text NOT NULL CHECK (to_channel IN ('meta','google','microsoft','tiktok','linkedin')),
  amount       numeric(12,2) NOT NULL CHECK (amount > 0),
  moved_by     text NOT NULL,
  moved_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX budget_moves_client ON budget_moves (client_id, moved_at DESC);
CREATE TRIGGER budget_moves_audit AFTER INSERT ON budget_moves FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER budget_moves_no_change BEFORE UPDATE OR DELETE ON budget_moves FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON budget_moves TO ordix_member;
ALTER TABLE budget_moves ENABLE ROW LEVEL SECURITY;
CREATE POLICY budget_moves_read ON budget_moves FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));
