-- Repeating posts (2026-12-11): a post can go out again every 1 to 12 weeks, up to 52 more times. When it's published
-- (or partly published), Ordix schedules a copy for the next date and the copy carries the remaining repeats; the post
-- it came from keeps none. Copies are scheduled straight away because the same content already passed the agency's
-- approval gate; to change one, take it back to drafts (that sends it through the gate again). repeat_of points at the
-- first post of the series.
ALTER TABLE social_posts
  ADD COLUMN repeat_weeks int CHECK (repeat_weeks BETWEEN 1 AND 12),
  ADD COLUMN repeat_left int NOT NULL DEFAULT 0 CHECK (repeat_left BETWEEN 0 AND 52),
  ADD COLUMN repeat_of uuid REFERENCES social_posts(id),
  ADD CONSTRAINT social_posts_repeat_pair CHECK ((repeat_weeks IS NULL) = (repeat_left = 0));
GRANT INSERT (repeat_weeks, repeat_left), UPDATE (repeat_weeks, repeat_left) ON social_posts TO ordix_member;
CREATE INDEX social_posts_repeat_of ON social_posts (repeat_of) WHERE repeat_of IS NOT NULL;
