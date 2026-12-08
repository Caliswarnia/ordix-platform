-- Google Business Profile management (Ahrefs parity): the client's Business Profile location, chosen in Connected
-- accounts from the client's Google connection (scope business.manage), feeds the Local tab:
--   - reviews, read live from Google (cached a few minutes), with replies written, changed or removed from Ordix;
--   - posts (Google "updates": text up to 1,500 characters and an optional button), published and deleted from Ordix.
-- Replies and posts are public, so they follow the agency's live_actions setting like other live changes:
-- 'immediate' lets SEO edit publish; 'approve_first' needs SEO approve. SEO view sees reviews and posts.
-- Google must approve the Ordix Google project for the Business Profile APIs before any of this answers.
ALTER TABLE connection_properties DROP CONSTRAINT IF EXISTS connection_properties_kind_check,
  ADD CONSTRAINT connection_properties_kind_check CHECK (kind IN ('search_console_site','ga4_property','meta_ad_account','meta_page','x_account','gbp_location'));

CREATE TABLE gbp_posts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  location    text NOT NULL CHECK (location ~ '^accounts/[^/]+/locations/[^/]+$'),
  google_name text NOT NULL,                                           -- accounts/A/locations/L/localPosts/P
  summary     text NOT NULL CHECK (length(summary) BETWEEN 1 AND 1500),
  cta_type    text CHECK (cta_type IN ('LEARN_MORE','BOOK','ORDER','SHOP','SIGN_UP','CALL')),
  cta_url     text CHECK (length(cta_url) <= 500),
  search_url  text,
  posted_by   text NOT NULL,
  posted_at   timestamptz NOT NULL DEFAULT now(),
  deleted_by  text,
  deleted_at  timestamptz,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX gbp_posts_client ON gbp_posts (client_id, posted_at DESC);
CREATE FUNCTION gbp_posts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.agency_id, NEW.client_id, NEW.location, NEW.google_name, NEW.summary, NEW.cta_type, NEW.cta_url, NEW.search_url, NEW.posted_by, NEW.posted_at)
     IS DISTINCT FROM (OLD.id, OLD.agency_id, OLD.client_id, OLD.location, OLD.google_name, OLD.summary, OLD.cta_type, OLD.cta_url, OLD.search_url, OLD.posted_by, OLD.posted_at)
     OR OLD.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'gbp_posts: only marking a post deleted is allowed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER gbp_posts_guard BEFORE UPDATE ON gbp_posts FOR EACH ROW EXECUTE FUNCTION gbp_posts_guard();
CREATE TRIGGER gbp_posts_audit AFTER INSERT OR UPDATE ON gbp_posts FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER gbp_posts_no_delete BEFORE DELETE ON gbp_posts FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Every reply written or removed from Ordix (append-only).
CREATE TABLE gbp_replies (
  id          bigserial PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL REFERENCES clients(id),
  location    text NOT NULL,
  review_id   text NOT NULL,
  rating      int CHECK (rating BETWEEN 1 AND 5),
  reviewer    text,
  action      text NOT NULL CHECK (action IN ('reply', 'delete')),
  reply       text CHECK (length(reply) <= 4096),
  by_email    text NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX gbp_replies_client ON gbp_replies (client_id, at DESC);
CREATE TRIGGER gbp_replies_append_only BEFORE UPDATE OR DELETE ON gbp_replies FOR EACH ROW EXECUTE FUNCTION forbid_change();
-- Members never read these tables directly; the app reads them for people with SEO view.
