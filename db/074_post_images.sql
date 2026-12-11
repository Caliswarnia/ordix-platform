-- Several images in one post (2026-12-11): a post's first image stays in image_url and up to 9 more go in more_images,
-- in order. They go out as a carousel on Instagram and Threads, a multi-photo post on Facebook and LinkedIn, and
-- several images on X and Bluesky (up to 4 there). Google Business Profile and Pinterest take one image, and a post
-- with a video has no images. Like the other content columns, they can't change once the post is out.
CREATE FUNCTION all_https(a text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(bool_and(x ~ '^https://\S+$' AND length(x) <= 500), true) FROM unnest(a) x
$$;
ALTER TABLE social_posts ADD COLUMN more_images text[] NOT NULL DEFAULT '{}'
  CONSTRAINT social_posts_more_images_check CHECK (cardinality(more_images) <= 9 AND all_https(more_images) AND (cardinality(more_images) = 0 OR (image_url <> '' AND video_id IS NULL)));
GRANT INSERT (more_images), UPDATE (more_images) ON social_posts TO ordix_member;

CREATE FUNCTION social_posts_images_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('published','partly_published','publishing') AND NEW.more_images IS DISTINCT FROM OLD.more_images THEN
    RAISE EXCEPTION 'A published post can''t be edited here; edit it on the network' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER social_posts_images_frozen BEFORE UPDATE ON social_posts FOR EACH ROW EXECUTE FUNCTION social_posts_images_frozen();
