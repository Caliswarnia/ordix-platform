-- Video posts (2026-12-09): a post can carry a video from the client's video library instead of an image. Facebook
-- gets it as a Page video and Instagram as a Reel (Meta fetches it from /video/<name>). Other networks refuse video
-- posts for now. The server checks the video is the same client's and ready; a post has an image or a video, not both.
ALTER TABLE social_posts ADD COLUMN video_id uuid REFERENCES video_files(id),
  ADD CONSTRAINT social_posts_image_or_video CHECK (video_id IS NULL OR image_url = '');
ALTER TABLE social_posts DROP CONSTRAINT instagram_needs_image,
  ADD CONSTRAINT instagram_needs_image CHECK (NOT ('instagram' = ANY (networks)) OR image_url <> '' OR video_id IS NOT NULL OR status = 'draft');
GRANT INSERT (video_id), UPDATE (video_id) ON social_posts TO ordix_member;

CREATE OR REPLACE FUNCTION social_posts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  IF OLD.status IN ('published','partly_published','publishing') AND (NEW.page_id, NEW.networks, NEW.message, NEW.link_url, NEW.image_url, NEW.first_comment, NEW.video_id)
       IS DISTINCT FROM (OLD.page_id, OLD.networks, OLD.message, OLD.link_url, OLD.image_url, OLD.first_comment, OLD.video_id) THEN
    RAISE EXCEPTION 'A published post can''t be edited here; edit it on Facebook or Instagram' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.client_id <> OLD.client_id OR NEW.agency_id <> OLD.agency_id OR NEW.created_by <> OLD.created_by THEN
    RAISE EXCEPTION 'A post stays with its client' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'waiting_approval' AND OLD.status <> 'waiting_approval' THEN NEW.approval_notified_at := NULL;
  ELSIF NEW.status <> 'waiting_approval' AND OLD.status = 'waiting_approval' THEN NEW.approval_notified_at := coalesce(NEW.approval_notified_at, now());
  END IF;
  IF NEW.status IN ('failed','partly_published') AND OLD.status = 'publishing' AND current_setting('app.actor', true) = 'system:scheduler' THEN
    NEW.failure_notified_at := NULL;
  END IF;
  RETURN NEW;
END $$;
