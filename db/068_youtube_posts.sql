-- YouTube posting (2026-12-10): Social video posts can go to a client's YouTube channel. The channel comes from the
-- client's Google connection (the Google sign-in now also asks for youtube.upload and youtube.readonly; Google logins
-- connected earlier reconnect to add it) as a `youtube_channel` property. A YouTube post needs a library video, a
-- title (up to 100 characters; the first line of the text when left empty), who can see it and an explicit answer
-- to "made for kids" (YouTube and COPPA require it); altered or synthetic realistic content can be disclosed.
ALTER TABLE connection_properties DROP CONSTRAINT IF EXISTS connection_properties_kind_check,
  ADD CONSTRAINT connection_properties_kind_check CHECK (kind IN ('search_console_site','ga4_property','meta_ad_account','meta_page','x_account','gbp_location','linkedin_page',
    'google_ads_account','microsoft_ads_account','tiktok_ad_account','linkedin_ad_account','tiktok_account','youtube_channel'));

ALTER TABLE social_posts DROP CONSTRAINT IF EXISTS social_posts_networks_check,
  ADD CONSTRAINT social_posts_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin,google,tiktok,youtube}' AND cardinality(networks) BETWEEN 1 AND 7),
  ADD COLUMN youtube_title     text NOT NULL DEFAULT '' CHECK (length(youtube_title) <= 100 AND youtube_title !~ '[<>]'),
  ADD COLUMN youtube_privacy   text NOT NULL DEFAULT '' CHECK (youtube_privacy IN ('', 'public', 'unlisted', 'private')),
  ADD COLUMN youtube_kids      boolean,
  ADD COLUMN youtube_synthetic boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT youtube_needs_video CHECK (NOT ('youtube' = ANY (networks)) OR status = 'draft' OR (video_id IS NOT NULL AND youtube_privacy <> '' AND youtube_kids IS NOT NULL));
GRANT INSERT (youtube_title, youtube_privacy, youtube_kids, youtube_synthetic), UPDATE (youtube_title, youtube_privacy, youtube_kids, youtube_synthetic) ON social_posts TO ordix_member;
ALTER TABLE studio_drafts DROP CONSTRAINT IF EXISTS studio_drafts_networks_check,
  ADD CONSTRAINT studio_drafts_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin,google,tiktok,youtube}');
ALTER TABLE social_metrics DROP CONSTRAINT IF EXISTS social_metrics_network_check,
  ADD CONSTRAINT social_metrics_network_check CHECK (network IN ('facebook','instagram','x','linkedin','tiktok','youtube'));

CREATE OR REPLACE FUNCTION social_posts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  IF OLD.status IN ('published','partly_published','publishing') AND (NEW.page_id, NEW.networks, NEW.message, NEW.link_url, NEW.image_url, NEW.first_comment, NEW.video_id,
                                                                       NEW.tiktok_privacy, NEW.tiktok_comments, NEW.tiktok_duet, NEW.tiktok_stitch, NEW.tiktok_promo,
                                                                       NEW.youtube_title, NEW.youtube_privacy, NEW.youtube_kids, NEW.youtube_synthetic)
       IS DISTINCT FROM (OLD.page_id, OLD.networks, OLD.message, OLD.link_url, OLD.image_url, OLD.first_comment, OLD.video_id,
                         OLD.tiktok_privacy, OLD.tiktok_comments, OLD.tiktok_duet, OLD.tiktok_stitch, OLD.tiktok_promo,
                         OLD.youtube_title, OLD.youtube_privacy, OLD.youtube_kids, OLD.youtube_synthetic) THEN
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
