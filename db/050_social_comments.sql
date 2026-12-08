-- Social inbox: comments people leave on posts Ordix published (Facebook, Instagram, LinkedIn), read back with the
-- post numbers, and replies sent from Ordix. Replies are public, so they follow the agency's live_actions setting
-- like posts (approve_first: social approve). Comments are a copy of what the network shows (refreshed, not audited);
-- each reply sent is kept in social_replies (append-only, audited).
CREATE TABLE social_comments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id     uuid NOT NULL REFERENCES social_posts(id),
  network     text NOT NULL CHECK (network IN ('facebook','instagram','linkedin')),
  agency_id   uuid NOT NULL,
  client_id   uuid NOT NULL,
  ext_id      text NOT NULL CHECK (length(ext_id) <= 300),
  author      text CHECK (length(author) <= 200),
  body        text NOT NULL CHECK (length(body) <= 8000),
  commented_at timestamptz,
  seen_at     timestamptz NOT NULL DEFAULT now(),
  done_by     text,                                                   -- marked handled without a reply
  done_at     timestamptz,
  UNIQUE (network, ext_id),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX social_comments_client ON social_comments (client_id, commented_at DESC);
GRANT SELECT ON social_comments TO ordix_member;
ALTER TABLE social_comments ENABLE ROW LEVEL SECURITY;
CREATE POLICY social_comments_read ON social_comments FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));

CREATE TABLE social_replies (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  comment_id  uuid NOT NULL REFERENCES social_comments(id),
  agency_id   uuid NOT NULL,
  client_id   uuid NOT NULL,
  body        text NOT NULL CHECK (length(body) BETWEEN 1 AND 1250),
  ext_id      text,
  sent_by     text NOT NULL,
  sent_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX social_replies_comment ON social_replies (comment_id);
CREATE TRIGGER social_replies_audit AFTER INSERT ON social_replies FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER social_replies_append_only BEFORE UPDATE OR DELETE ON social_replies FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON social_replies TO ordix_member;
ALTER TABLE social_replies ENABLE ROW LEVEL SECURITY;
CREATE POLICY social_replies_read ON social_replies FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));
