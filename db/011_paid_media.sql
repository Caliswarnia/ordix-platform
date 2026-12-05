-- Paid media builder: campaigns drafted step by step in Ordix, then launched on the ad platform.
-- Meta first (Marketing API, the client's own ad account and Page); Google Ads waits for a developer token.
--
-- Owner decision 2026-12-05: Ordix may create, launch, pause and change campaigns on connected ad accounts.
-- Each agency chooses how live actions run: 'immediate' (the default: edit access launches directly) or
-- 'approve_first' (launches, resumes and budget changes wait for someone with approve access).
-- Pausing always runs at once. Every step is in the audit log with its actor; campaigns are never deleted.

ALTER TABLE agencies ADD COLUMN live_actions text NOT NULL DEFAULT 'immediate' CHECK (live_actions IN ('immediate','approve_first'));

/** Owner only: how launches and budget changes run for the whole agency. */
CREATE FUNCTION set_live_actions(p_mode text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT coalesce((current_membership()).is_owner, false) THEN
    RAISE EXCEPTION 'Only the agency owner can change how live actions run' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE agencies SET live_actions = p_mode WHERE id = current_agency_id();
END $$;
REVOKE ALL ON FUNCTION set_live_actions(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION set_live_actions(text) TO ordix_member;

CREATE TABLE paid_campaigns (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id      uuid NOT NULL REFERENCES agencies(id) DEFAULT current_agency_id(),
  client_id      uuid NOT NULL,
  channel        text NOT NULL CHECK (channel IN ('meta','google')),
  name           text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  objective      text NOT NULL DEFAULT 'traffic' CHECK (objective IN ('traffic','awareness','engagement')),
  special_category text NOT NULL DEFAULT 'none' CHECK (special_category IN ('none','employment','housing','credit')),
  countries      text[] NOT NULL DEFAULT '{US}',
  cities         text NOT NULL DEFAULT '',            -- free text for the person; Meta targeting uses countries
  age_min        int NOT NULL DEFAULT 18 CHECK (age_min BETWEEN 18 AND 65),
  age_max        int NOT NULL DEFAULT 65 CHECK (age_max BETWEEN 18 AND 65),
  daily_budget   numeric(12,2) NOT NULL DEFAULT 10 CHECK (daily_budget >= 1 AND daily_budget <= 100000),
  start_date     date,
  end_date       date,
  page_id        text NOT NULL DEFAULT '',
  headline       text NOT NULL DEFAULT '' CHECK (length(headline) <= 255),
  primary_text   text NOT NULL DEFAULT '' CHECK (length(primary_text) <= 2000),
  link_url       text NOT NULL DEFAULT '' CHECK (link_url = '' OR link_url ~ '^https://'),
  image_url      text NOT NULL DEFAULT '' CHECK (image_url = '' OR image_url ~ '^https://'),
  call_to_action text NOT NULL DEFAULT 'LEARN_MORE' CHECK (call_to_action IN ('LEARN_MORE','APPLY_NOW','CONTACT_US','SIGN_UP','GET_QUOTE','BOOK_NOW')),
  status         text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','waiting_approval','launching','active','paused','failed','rejected')),
  pending        jsonb,                               -- the live action waiting for approval: {"action": "launch"|"resume"|"budget", "budget"?: n}
  ad_account     text NOT NULL DEFAULT '',            -- act_… the campaign was launched in
  ext_campaign   text, ext_adset text, ext_creative text, ext_ad text,
  error          text,
  created_by     text NOT NULL DEFAULT current_setting('app.actor', true),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  launched_at    timestamptz,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id),
  CONSTRAINT ages_in_order CHECK (age_min <= age_max),
  CONSTRAINT dates_in_order CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date),
  -- Meta requires broad age targeting for employment, housing and credit ads.
  CONSTRAINT special_category_ages CHECK (special_category = 'none' OR (age_min = 18 AND age_max = 65)),
  CONSTRAINT pending_only_waiting CHECK ((status = 'waiting_approval') = (pending IS NOT NULL))
);
CREATE INDEX paid_campaigns_client ON paid_campaigns (client_id, created_at DESC);
CREATE TRIGGER paid_campaigns_audit AFTER INSERT OR UPDATE ON paid_campaigns FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER paid_campaigns_no_delete BEFORE DELETE ON paid_campaigns FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE FUNCTION paid_campaigns_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  -- Once a campaign exists on the ad platform its setup is fixed; only status, budget and dates follow it.
  IF OLD.ext_campaign IS NOT NULL AND (NEW.channel, NEW.objective, NEW.special_category, NEW.page_id, NEW.headline, NEW.primary_text, NEW.link_url, NEW.image_url, NEW.ad_account)
       IS DISTINCT FROM (OLD.channel, OLD.objective, OLD.special_category, OLD.page_id, OLD.headline, OLD.primary_text, OLD.link_url, OLD.image_url, OLD.ad_account) THEN
    RAISE EXCEPTION 'A launched campaign''s ad and audience can''t be edited; copy it into a new draft instead' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.client_id <> OLD.client_id OR NEW.agency_id <> OLD.agency_id OR NEW.created_by <> OLD.created_by THEN
    RAISE EXCEPTION 'A campaign stays with its client' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER paid_campaigns_guard BEFORE UPDATE ON paid_campaigns FOR EACH ROW EXECUTE FUNCTION paid_campaigns_guard();

-- Members draft and edit campaigns (ads: edit) while they're drafts; launching, pausing and status changes
-- go through the app as the system actor after the access checks, so members get no UPDATE on status.
GRANT SELECT ON paid_campaigns TO ordix_member;
GRANT INSERT (client_id, channel, name, objective, special_category, countries, cities, age_min, age_max, daily_budget, start_date, end_date,
              page_id, headline, primary_text, link_url, image_url, call_to_action) ON paid_campaigns TO ordix_member;
GRANT UPDATE (name, objective, special_category, countries, cities, age_min, age_max, daily_budget, start_date, end_date,
              page_id, headline, primary_text, link_url, image_url, call_to_action) ON paid_campaigns TO ordix_member;
ALTER TABLE paid_campaigns ENABLE ROW LEVEL SECURITY;
CREATE POLICY paid_read ON paid_campaigns FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));
CREATE POLICY paid_draft ON paid_campaigns FOR INSERT TO ordix_member
  WITH CHECK (agency_id = current_agency_id() AND can_reach_client(client_id) AND current_can('ads', 'edit') AND status = 'draft');
CREATE POLICY paid_edit ON paid_campaigns FOR UPDATE TO ordix_member
  USING (can_reach_client(client_id) AND current_can('ads', 'edit') AND status IN ('draft','failed','rejected'))
  WITH CHECK (can_reach_client(client_id) AND current_can('ads', 'edit'));
