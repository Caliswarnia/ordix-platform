-- First comment (2026-12-08): text posted as the first comment right after a post goes out on Facebook, Instagram
-- or LinkedIn (hashtags, a link, a call to action). A comment that fails doesn't fail the post; its result is kept in
-- results.<network>.firstCommentId or .firstCommentError, and the comments inbox leaves it out.
ALTER TABLE social_posts ADD COLUMN first_comment text NOT NULL DEFAULT '' CHECK (length(first_comment) <= 2200);
GRANT INSERT (first_comment), UPDATE (first_comment) ON social_posts TO ordix_member;

CREATE OR REPLACE FUNCTION social_posts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  IF OLD.status IN ('published','partly_published','publishing') AND (NEW.page_id, NEW.networks, NEW.message, NEW.link_url, NEW.image_url, NEW.first_comment)
       IS DISTINCT FROM (OLD.page_id, OLD.networks, OLD.message, OLD.link_url, OLD.image_url, OLD.first_comment) THEN
    RAISE EXCEPTION 'A published post can''t be edited here; edit it on Facebook or Instagram' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.client_id <> OLD.client_id OR NEW.agency_id <> OLD.agency_id OR NEW.created_by <> OLD.created_by THEN
    RAISE EXCEPTION 'A post stays with its client' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
