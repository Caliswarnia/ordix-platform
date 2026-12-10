-- Google Ads execution (owner request 2026-12-10): Search campaigns built and run from Ordix on the client's own
-- Google Ads account, next to Meta. Google retired developer tokens on 2026-09-09; access is now the Google Cloud
-- project's Google Ads API access level, so nothing here stores a token beyond the client's own Google sign-in
-- (the adwords scope is added to the Google connection).
--
-- A Google campaign is: a budget, a Search campaign (Maximize clicks, Google Search only, created paused), its
-- countries and English as the language, campaign-level negative keywords, one ad group with the keywords and one
-- responsive search ad (3-15 headlines up to 30 characters, 2-4 descriptions up to 90). `google_steps` records the
-- pieces already created, so a failed launch resumes where it stopped. Negative keywords can be added after launch.

ALTER TABLE connection_properties DROP CONSTRAINT IF EXISTS connection_properties_kind_check,
  ADD CONSTRAINT connection_properties_kind_check CHECK (kind IN ('search_console_site','ga4_property','meta_ad_account','meta_page','x_account','gbp_location','linkedin_page','google_ads_account'));

-- The longest text in a list (CHECK constraints can't hold subqueries).
CREATE FUNCTION max_text_length(a text[]) RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce(max(length(x)), 0) FROM unnest(a) x $$;

ALTER TABLE paid_campaigns
  ADD COLUMN keywords      text[] NOT NULL DEFAULT '{}',
  ADD COLUMN negatives     text[] NOT NULL DEFAULT '{}',
  ADD COLUMN match_type    text NOT NULL DEFAULT 'phrase' CHECK (match_type IN ('broad','phrase','exact')),
  ADD COLUMN headlines     text[] NOT NULL DEFAULT '{}',
  ADD COLUMN descriptions  text[] NOT NULL DEFAULT '{}',
  ADD COLUMN max_cpc       numeric(10,2) CHECK (max_cpc IS NULL OR (max_cpc >= 0.01 AND max_cpc <= 1000)),
  ADD COLUMN ext_budget    text,
  ADD COLUMN google_steps  text[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT google_keywords CHECK (cardinality(keywords) <= 200 AND cardinality(negatives) <= 500),
  ADD CONSTRAINT google_ad_text CHECK (cardinality(headlines) <= 15 AND cardinality(descriptions) <= 4
    AND max_text_length(headlines) <= 30 AND max_text_length(descriptions) <= 90 AND max_text_length(keywords) <= 80 AND max_text_length(negatives) <= 80),
  ADD CONSTRAINT google_has_no_special_category CHECK (channel = 'meta' OR special_category = 'none');

-- A launched campaign's ads and keywords stay fixed (negatives may grow), as for Meta.
CREATE OR REPLACE FUNCTION paid_campaigns_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  IF OLD.ext_campaign IS NOT NULL AND (NEW.channel, NEW.objective, NEW.special_category, NEW.page_id, NEW.headline, NEW.primary_text, NEW.link_url, NEW.image_url, NEW.ad_account,
                                       NEW.keywords, NEW.match_type, NEW.headlines, NEW.descriptions)
       IS DISTINCT FROM (OLD.channel, OLD.objective, OLD.special_category, OLD.page_id, OLD.headline, OLD.primary_text, OLD.link_url, OLD.image_url, OLD.ad_account,
                         OLD.keywords, OLD.match_type, OLD.headlines, OLD.descriptions) THEN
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

GRANT INSERT (keywords, negatives, match_type, headlines, descriptions, max_cpc) ON paid_campaigns TO ordix_member;
GRANT UPDATE (keywords, negatives, match_type, headlines, descriptions, max_cpc) ON paid_campaigns TO ordix_member;

-- Proposals can add negative keywords to a Google campaign.
ALTER TABLE media_proposals DROP CONSTRAINT media_proposals_kind_check,
  ADD CONSTRAINT media_proposals_kind_check CHECK (kind IN ('pause', 'resume', 'budget', 'keywords', 'negatives', 'note'));
ALTER TABLE media_proposals DROP CONSTRAINT campaign_actions_name_one,
  ADD CONSTRAINT campaign_actions_name_one CHECK ((kind IN ('pause', 'resume', 'budget', 'negatives')) = (campaign_id IS NOT NULL));
ALTER TABLE media_proposals DROP CONSTRAINT keywords_need_list,
  ADD CONSTRAINT keywords_need_list CHECK (kind NOT IN ('keywords', 'negatives') OR cardinality(keywords) BETWEEN 1 AND 50);
