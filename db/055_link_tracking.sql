-- Link tracking (2026-12-09): when a client turns it on, links in its social posts get UTM tags as they are published
-- (utm_source = the network, utm_medium = social (organic for Business Profile), utm_campaign = the client's campaign name),
-- so visits show as social traffic in GA4 and Web analytics. Links that already carry any utm_ tag are left as they are.
-- One row per client, changed in place (audited), never deleted; no row means off.
CREATE TABLE social_link_tracking (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  enabled     boolean NOT NULL DEFAULT false,
  campaign    text NOT NULL DEFAULT 'social' CHECK (campaign ~ '^[A-Za-z0-9._-]{1,60}$'),
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER social_link_tracking_audit AFTER INSERT OR UPDATE ON social_link_tracking FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER social_link_tracking_no_delete BEFORE DELETE ON social_link_tracking FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON social_link_tracking TO ordix_member;
ALTER TABLE social_link_tracking ENABLE ROW LEVEL SECURITY;
CREATE POLICY social_link_tracking_read ON social_link_tracking FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));
