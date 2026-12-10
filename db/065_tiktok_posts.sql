-- TikTok posting (2026-12-10): Social posts can go to a client's TikTok account as a video (Content Posting API,
-- Direct Post). TikTok accounts connect through Login Kit with a separate TikTok developer app (TIKTOK_CLIENT_KEY /
-- TIKTOK_CLIENT_SECRET, or the agency's own), so they are their own provider, `tiktok_social`, apart from TikTok Ads.
-- The connected creator is the `tiktok_account` property.
--
-- TikTok requires the person posting to choose who can see the video (no default), whether comments, duets and
-- stitches are allowed, and to disclose promotional content; those choices are kept on the post. TikTok pulls the
-- video from the library address, then publishes in the background, so `results.tiktok` first holds the publish id
-- and the scheduler checks its status until TikTok says it's posted or failed.
ALTER TABLE oauth_apps DROP CONSTRAINT IF EXISTS oauth_apps_provider_check,
  ADD CONSTRAINT oauth_apps_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft','tiktok','tiktok_social'));
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_provider_check,
  ADD CONSTRAINT connections_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft','tiktok','tiktok_social'));
ALTER TABLE oauth_states DROP CONSTRAINT IF EXISTS oauth_states_provider_check,
  ADD CONSTRAINT oauth_states_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft','tiktok','tiktok_social'));
ALTER TABLE connection_properties DROP CONSTRAINT IF EXISTS connection_properties_kind_check,
  ADD CONSTRAINT connection_properties_kind_check CHECK (kind IN ('search_console_site','ga4_property','meta_ad_account','meta_page','x_account','gbp_location','linkedin_page',
    'google_ads_account','microsoft_ads_account','tiktok_ad_account','linkedin_ad_account','tiktok_account'));

ALTER TABLE social_posts DROP CONSTRAINT IF EXISTS social_posts_networks_check,
  ADD CONSTRAINT social_posts_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin,google,tiktok}' AND cardinality(networks) BETWEEN 1 AND 6),
  ADD COLUMN tiktok_privacy text NOT NULL DEFAULT '' CHECK (tiktok_privacy IN ('', 'PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY')),
  ADD COLUMN tiktok_comments boolean NOT NULL DEFAULT true,
  ADD COLUMN tiktok_duet boolean NOT NULL DEFAULT true,
  ADD COLUMN tiktok_stitch boolean NOT NULL DEFAULT true,
  ADD COLUMN tiktok_promo text NOT NULL DEFAULT 'none' CHECK (tiktok_promo IN ('none', 'own_brand', 'paid_partnership')),
  ADD CONSTRAINT tiktok_needs_video CHECK (NOT ('tiktok' = ANY (networks)) OR status = 'draft' OR (video_id IS NOT NULL AND tiktok_privacy <> ''));
GRANT INSERT (tiktok_privacy, tiktok_comments, tiktok_duet, tiktok_stitch, tiktok_promo), UPDATE (tiktok_privacy, tiktok_comments, tiktok_duet, tiktok_stitch, tiktok_promo) ON social_posts TO ordix_member;
ALTER TABLE studio_drafts DROP CONSTRAINT IF EXISTS studio_drafts_networks_check,
  ADD CONSTRAINT studio_drafts_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin,google,tiktok}');

CREATE OR REPLACE FUNCTION social_posts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  IF OLD.status IN ('published','partly_published','publishing') AND (NEW.page_id, NEW.networks, NEW.message, NEW.link_url, NEW.image_url, NEW.first_comment, NEW.video_id,
                                                                       NEW.tiktok_privacy, NEW.tiktok_comments, NEW.tiktok_duet, NEW.tiktok_stitch, NEW.tiktok_promo)
       IS DISTINCT FROM (OLD.page_id, OLD.networks, OLD.message, OLD.link_url, OLD.image_url, OLD.first_comment, OLD.video_id,
                         OLD.tiktok_privacy, OLD.tiktok_comments, OLD.tiktok_duet, OLD.tiktok_stitch, OLD.tiktok_promo) THEN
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
