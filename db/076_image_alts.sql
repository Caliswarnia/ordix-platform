-- Image descriptions (alt text, 2026-12-11): one per post image, in the same order as the images (image_url, then
-- more_images); an empty one means none. Sent where the network takes it: Facebook (alt_text_custom), Instagram and
-- Threads (alt_text), X (media metadata), LinkedIn (altText), Bluesky (alt) and Pinterest (alt_text). Up to 500
-- characters each (Pinterest's limit, the smallest). Fixed once the post is out, like the images.
CREATE FUNCTION all_short(a text[], n int) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(bool_and(length(x) <= n), true) FROM unnest(a) x
$$;
ALTER TABLE social_posts ADD COLUMN image_alts text[] NOT NULL DEFAULT '{}'
  CONSTRAINT social_posts_image_alts_check CHECK (cardinality(image_alts) <= 10 AND all_short(image_alts, 500));
GRANT INSERT (image_alts), UPDATE (image_alts) ON social_posts TO ordix_member;

CREATE OR REPLACE FUNCTION social_posts_images_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('published','partly_published','publishing') AND (NEW.more_images, NEW.image_alts) IS DISTINCT FROM (OLD.more_images, OLD.image_alts) THEN
    RAISE EXCEPTION 'A published post can''t be edited here; edit it on the network' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
