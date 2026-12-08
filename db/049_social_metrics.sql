-- How posts Ordix published are doing: likes, comments, shares (and views where the network gives them) per post
-- and network, read back from Facebook, Instagram, X and LinkedIn for 30 days after publishing (every 3 hours for
-- the first 2 days, then daily). The latest numbers only, overwritten on each check, so not audited.
CREATE TABLE social_metrics (
  post_id     uuid NOT NULL REFERENCES social_posts(id),
  network     text NOT NULL CHECK (network IN ('facebook','instagram','x','linkedin')),
  agency_id   uuid NOT NULL,
  client_id   uuid NOT NULL,
  likes       int CHECK (likes >= 0),
  comments    int CHECK (comments >= 0),
  shares      int CHECK (shares >= 0),
  views       int CHECK (views >= 0),
  error       text CHECK (length(error) <= 300),
  checked_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, network),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX social_metrics_client ON social_metrics (client_id);
GRANT SELECT ON social_metrics TO ordix_member;
ALTER TABLE social_metrics ENABLE ROW LEVEL SECURITY;
CREATE POLICY social_metrics_read ON social_metrics FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));
