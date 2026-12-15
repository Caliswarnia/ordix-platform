-- Stories (2026-12-14): a Social post can go out as a Story on the client's Facebook Page and Instagram account
-- instead of a feed post. A Story is one image or one video (up to 60 seconds); its text, link and first comment are
-- not posted (Stories have no caption), so the editor says so. Stories only go to Facebook and Instagram.
ALTER TABLE social_posts
  ADD COLUMN story boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT story_meta_only CHECK (NOT story OR networks <@ '{facebook,instagram}');
-- A video counts as something to post (a video with no text used to fail at publishing with a general error).
ALTER TABLE social_posts DROP CONSTRAINT something_to_post,
  ADD CONSTRAINT something_to_post CHECK (message <> '' OR image_url <> '' OR video_id IS NOT NULL OR status = 'draft');
GRANT INSERT (story), UPDATE (story) ON social_posts TO ordix_member;

CREATE OR REPLACE FUNCTION social_posts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  IF OLD.status IN ('published','partly_published','publishing') AND (NEW.page_id, NEW.networks, NEW.message, NEW.link_url, NEW.image_url, NEW.first_comment, NEW.video_id,
                                                                       NEW.tiktok_privacy, NEW.tiktok_comments, NEW.tiktok_duet, NEW.tiktok_stitch, NEW.tiktok_promo,
                                                                       NEW.youtube_title, NEW.youtube_privacy, NEW.youtube_kids, NEW.youtube_synthetic, NEW.story)
       IS DISTINCT FROM (OLD.page_id, OLD.networks, OLD.message, OLD.link_url, OLD.image_url, OLD.first_comment, OLD.video_id,
                         OLD.tiktok_privacy, OLD.tiktok_comments, OLD.tiktok_duet, OLD.tiktok_stitch, OLD.tiktok_promo,
                         OLD.youtube_title, OLD.youtube_privacy, OLD.youtube_kids, OLD.youtube_synthetic, OLD.story) THEN
    RAISE EXCEPTION 'A published post can''t be edited here; edit it on the network' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.client_id <> OLD.client_id OR NEW.agency_id <> OLD.agency_id OR NEW.created_by <> OLD.created_by THEN
    RAISE EXCEPTION 'A post stays with its client' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'waiting_approval' AND OLD.status <> 'waiting_approval' THEN NEW.approval_notified_at := NULL;
  ELSIF NEW.status <> 'waiting_approval' AND OLD.status = 'waiting_approval' THEN NEW.approval_notified_at := coalesce(NEW.approval_notified_at, now());
  END IF;
  IF NEW.status IN ('failed','partly_published') AND OLD.status IN ('publishing','published') AND current_setting('app.actor', true) = 'system:scheduler' THEN
    NEW.failure_notified_at := NULL;
  END IF;
  RETURN NEW;
END $$;
