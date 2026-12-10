-- Client approval links (2026-12-10): someone with Social approve access makes a private link (/review/<token>) for a
-- client. Whoever has it sees that client's posts waiting for approval, with previews, and can approve each one
-- (scheduled, or published now if its time has passed: the same as Approve in the app) or ask for changes with a
-- comment (the post goes back to drafts with the comment shown on it). Only the token's SHA-256 is stored. A link
-- lasts 14 days unless removed sooner, and works only while its maker still has Social approve access for the client.
CREATE TABLE social_review_links (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id      uuid NOT NULL REFERENCES agencies(id),
  client_id      uuid NOT NULL,
  token_sha256   text NOT NULL UNIQUE CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  label          text NOT NULL DEFAULT '' CHECK (length(label) <= 100),
  membership_id  uuid NOT NULL REFERENCES memberships(id),
  created_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL DEFAULT now() + interval '14 days',
  revoked_at     timestamptz,
  revoked_by     text,
  last_used_at   timestamptz,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX social_review_links_client ON social_review_links (client_id, created_at DESC);
CREATE TRIGGER social_review_links_audit AFTER INSERT OR UPDATE ON social_review_links FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER social_review_links_no_delete BEFORE DELETE ON social_review_links FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT (id, agency_id, client_id, label, created_by, created_at, expires_at, revoked_at, revoked_by, last_used_at) ON social_review_links TO ordix_member;
ALTER TABLE social_review_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY social_review_links_read ON social_review_links FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));

-- Every answer given through a link, kept (insert-only, audited).
CREATE TABLE social_review_decisions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id     uuid NOT NULL REFERENCES social_review_links(id),
  post_id     uuid NOT NULL REFERENCES social_posts(id),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  decision    text NOT NULL CHECK (decision IN ('approved', 'changes')),
  reviewer    text NOT NULL CHECK (length(reviewer) BETWEEN 1 AND 100),
  comment     text NOT NULL DEFAULT '' CHECK (length(comment) <= 2000),
  decided_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX social_review_decisions_post ON social_review_decisions (post_id, decided_at DESC);
CREATE TRIGGER social_review_decisions_audit AFTER INSERT OR UPDATE ON social_review_decisions FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER social_review_decisions_no_change BEFORE UPDATE OR DELETE ON social_review_decisions FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON social_review_decisions TO ordix_member;
ALTER TABLE social_review_decisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY social_review_decisions_read ON social_review_decisions FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));

-- The client's latest "please change" comment, shown on the draft; cleared when the post is sent for approval again.
ALTER TABLE social_posts ADD COLUMN review_note text CHECK (length(review_note) <= 2200);
CREATE FUNCTION social_posts_review_note() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('waiting_approval', 'scheduled', 'publishing', 'published') AND OLD.status = 'draft' THEN NEW.review_note := NULL; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER social_posts_review_note BEFORE UPDATE ON social_posts FOR EACH ROW EXECUTE FUNCTION social_posts_review_note();
