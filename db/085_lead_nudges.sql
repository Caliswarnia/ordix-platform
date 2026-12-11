-- Daily reminder about waiting leads (2026-12-11): once a day, from 14:00 UTC (morning in the US), the team with Ads edit
-- access for a client is emailed the leads still marked new after a day. One row per client records the last day sent,
-- so a reminder goes at most once a day. Written by the server only.
CREATE TABLE ad_lead_nudges (
  client_id  uuid PRIMARY KEY,
  agency_id  uuid NOT NULL REFERENCES agencies(id),
  sent_on    date NOT NULL,
  leads      int NOT NULL DEFAULT 0,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
GRANT SELECT ON ad_lead_nudges TO ordix_member;
ALTER TABLE ad_lead_nudges ENABLE ROW LEVEL SECURITY;
CREATE POLICY ad_lead_nudges_read ON ad_lead_nudges FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));
