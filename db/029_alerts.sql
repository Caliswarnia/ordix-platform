-- Alerts (Ahrefs parity, 029): Ordix watches the data it already keeps and records alerts per client:
--   rank      a tracked keyword moved 3+ places within the top 20, or entered or left the top 10 or top 3;
--   ai        Google's AI Overview started or stopped citing the client for a tracked keyword;
--   local     a map-pack grid's average position moved 2+ places, or 2+ more or fewer points in the top 3;
--   site      a new high-severity site health issue;
--   links     new and lost backlinks in the last week (a weekly DataForSEO pull, kind 'link_watch', only for clients
--             someone watches links for).
-- People choose, per client, which alerts they want and whether to get them by email (a digest; Amazon SES).
-- Everyone sees a client's alerts in its Alerts tab if they can see that area (SEO, Site health, Backlinks).
ALTER TABLE market_data_pulls DROP CONSTRAINT IF EXISTS market_data_pulls_kind_check,
  ADD CONSTRAINT market_data_pulls_kind_check CHECK (kind IN ('discover','ad_keywords','backlinks','keyword_ideas','ranked_keywords','rank_check','domain_overview','backlink_profile','serp_brief','gbp_info','map_grid','content_gap','link_watch'));
DROP POLICY market_read ON market_data_pulls;
CREATE POLICY market_read ON market_data_pulls FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND (current_can('competitors', 'view') OR (kind IN ('backlinks', 'backlink_profile', 'link_watch') AND current_can('backlinks', 'view'))
         OR (kind IN ('keyword_ideas', 'ranked_keywords', 'rank_check', 'serp_brief', 'gbp_info', 'map_grid', 'content_gap') AND current_can('seo', 'view'))));

CREATE TABLE alerts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('rank','ai','local','site','links')),
  area        text NOT NULL CHECK (area IN ('seo','site','backlinks')),
  key         text NOT NULL UNIQUE CHECK (length(key) <= 200),       -- the same change is never alerted twice
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  detail      jsonb NOT NULL DEFAULT '{}',
  good        boolean,                                                -- true: good news, false: bad news
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX alerts_client ON alerts (client_id, created_at DESC);
CREATE TRIGGER alerts_no_change BEFORE UPDATE OR DELETE ON alerts FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE alert_prefs (
  membership_id uuid NOT NULL REFERENCES memberships(id),
  client_id     uuid NOT NULL,
  agency_id     uuid NOT NULL REFERENCES agencies(id),
  kinds         text[] NOT NULL DEFAULT '{}' CHECK (kinds <@ ARRAY['rank','ai','local','site','links']),
  email         boolean NOT NULL DEFAULT true,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (membership_id, client_id),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER alert_prefs_audit AFTER INSERT OR UPDATE ON alert_prefs FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER alert_prefs_no_delete BEFORE DELETE ON alert_prefs FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE alert_emails (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  membership_id uuid NOT NULL REFERENCES memberships(id),
  client_id     uuid NOT NULL,
  alert_ids     uuid[] NOT NULL,
  through       timestamptz NOT NULL,                                -- alerts up to here are covered
  sent_at       timestamptz NOT NULL DEFAULT now(),
  status        text NOT NULL CHECK (status IN ('sent','failed')),
  error         text
);
CREATE INDEX alert_emails_member ON alert_emails (membership_id, client_id, sent_at DESC);
CREATE TRIGGER alert_emails_no_change BEFORE UPDATE OR DELETE ON alert_emails FOR EACH ROW EXECUTE FUNCTION forbid_change();

GRANT SELECT ON alerts, alert_prefs TO ordix_member;
ALTER TABLE alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE alert_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE alert_emails ENABLE ROW LEVEL SECURITY;
CREATE POLICY alerts_read ON alerts FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can(area, 'view'));
CREATE POLICY alert_prefs_own ON alert_prefs FOR SELECT TO ordix_member USING (membership_id = (current_membership()).id);
-- Preferences change through the app (as the database owner) for the signed-in person only.
