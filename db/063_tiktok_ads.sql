-- TikTok Ads (owner request 2026-12-10): Traffic campaigns on the client's own TikTok ads account (TikTok API for
-- Business), built and run from Ordix like Meta campaigns. A client connects TikTok (an advertiser authorization
-- through Ordix's TikTok developer app, TIKTOK_APP_ID / TIKTOK_APP_SECRET, or the agency's own) and chooses a
-- `tiktok_ad_account` (advertiser id).
--
-- A TikTok campaign is: a Traffic campaign, one ad group (TikTok placement, countries, ages, daily budget, lowest cost
-- per click, created switched off) and one video ad (the video from `video_url`, the ad text in `primary_text` up to
-- 100 characters, the name shown on the ad in `display_name`, the landing page and a call to action). `google_steps`
-- records the uploaded video, cover and identity so a failed launch resumes without duplicates.
ALTER TABLE oauth_apps DROP CONSTRAINT IF EXISTS oauth_apps_provider_check,
  ADD CONSTRAINT oauth_apps_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft','tiktok'));
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_provider_check,
  ADD CONSTRAINT connections_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft','tiktok'));
ALTER TABLE oauth_states DROP CONSTRAINT IF EXISTS oauth_states_provider_check,
  ADD CONSTRAINT oauth_states_provider_check CHECK (provider IN ('google','meta','x','linkedin','microsoft','tiktok'));
ALTER TABLE connection_properties DROP CONSTRAINT IF EXISTS connection_properties_kind_check,
  ADD CONSTRAINT connection_properties_kind_check CHECK (kind IN ('search_console_site','ga4_property','meta_ad_account','meta_page','x_account','gbp_location','linkedin_page','google_ads_account','microsoft_ads_account','tiktok_ad_account'));

ALTER TABLE paid_campaigns DROP CONSTRAINT IF EXISTS paid_campaigns_channel_check,
  ADD CONSTRAINT paid_campaigns_channel_check CHECK (channel IN ('meta','google','microsoft','tiktok')),
  ADD COLUMN video_url    text NOT NULL DEFAULT '' CHECK (video_url = '' OR video_url ~ '^https://'),
  ADD COLUMN display_name text NOT NULL DEFAULT '' CHECK (length(display_name) <= 40),
  ADD CONSTRAINT tiktok_ad_text CHECK (channel <> 'tiktok' OR length(primary_text) <= 100);
GRANT INSERT (video_url, display_name) ON paid_campaigns TO ordix_member;
GRANT UPDATE (video_url, display_name) ON paid_campaigns TO ordix_member;

-- A launched campaign's ads stay fixed (now including the video and display name).
CREATE OR REPLACE FUNCTION paid_campaigns_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  IF OLD.ext_campaign IS NOT NULL AND (NEW.channel, NEW.objective, NEW.special_category, NEW.page_id, NEW.headline, NEW.primary_text, NEW.link_url, NEW.image_url, NEW.ad_account,
                                       NEW.keywords, NEW.match_type, NEW.headlines, NEW.descriptions, NEW.video_url, NEW.display_name)
       IS DISTINCT FROM (OLD.channel, OLD.objective, OLD.special_category, OLD.page_id, OLD.headline, OLD.primary_text, OLD.link_url, OLD.image_url, OLD.ad_account,
                         OLD.keywords, OLD.match_type, OLD.headlines, OLD.descriptions, OLD.video_url, OLD.display_name) THEN
    RAISE EXCEPTION 'A launched campaign''s ad and audience can''t be edited; copy it into a new draft instead' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.ext_campaign IS NOT NULL AND NOT (OLD.negatives <@ NEW.negatives) THEN
    RAISE EXCEPTION 'Negative keywords on a launched campaign can only be added' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.client_id <> OLD.client_id OR NEW.agency_id <> OLD.agency_id OR NEW.created_by <> OLD.created_by THEN
    RAISE EXCEPTION 'A campaign stays with its client' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE media_rules DROP CONSTRAINT IF EXISTS media_rules_channel_check,
  ADD CONSTRAINT media_rules_channel_check CHECK (channel IN ('any', 'meta', 'google', 'microsoft', 'tiktok'));
ALTER TABLE media_rules DROP CONSTRAINT search_terms_are_search,
  ADD CONSTRAINT search_terms_are_search CHECK (metric <> 'search_term_no_conversions' OR channel IN ('any', 'google', 'microsoft'));
