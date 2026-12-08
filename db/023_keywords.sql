-- Keywords (Semrush-style keyword research and rank tracking) from the agency's own DataForSEO account:
--   - research: keyword ideas for a seed (search volume, difficulty, cost per click, intent, questions) and the
--     keywords the client already ranks for; each pull is recorded with what DataForSEO charged (market_data_pulls);
--   - tracking: up to 200 keywords per client, each for a location and device, checked in Google once a day
--     (top 100); positions are kept as history and never edited.
-- Seeing it needs SEO view; research and tracking changes need SEO edit (they spend the agency's DataForSEO money).

ALTER TABLE market_data_pulls DROP CONSTRAINT IF EXISTS market_data_pulls_kind_check,
  ADD CONSTRAINT market_data_pulls_kind_check CHECK (kind IN ('discover','ad_keywords','backlinks','keyword_ideas','ranked_keywords','rank_check'));
DROP POLICY market_read ON market_data_pulls;
CREATE POLICY market_read ON market_data_pulls FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND (current_can('competitors', 'view') OR (kind = 'backlinks' AND current_can('backlinks', 'view'))
         OR (kind IN ('keyword_ideas', 'ranked_keywords', 'rank_check') AND current_can('seo', 'view'))));

CREATE TABLE tracked_keywords (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id) DEFAULT current_agency_id(),
  client_id   uuid NOT NULL,
  keyword     text NOT NULL CHECK (keyword = lower(btrim(keyword)) AND length(keyword) BETWEEN 1 AND 120 AND keyword !~ '[\x00-\x1f]'),
  location    text NOT NULL DEFAULT 'United States' CHECK (location ~ '^[A-Za-z .''-]+(,[A-Za-z .''-]+){0,3}$' AND length(location) <= 120),
  device      text NOT NULL DEFAULT 'desktop' CHECK (device IN ('desktop', 'mobile')),
  volume      int CHECK (volume IS NULL OR volume >= 0),
  difficulty  int CHECK (difficulty IS NULL OR difficulty BETWEEN 0 AND 100),
  cpc         numeric(10,2) CHECK (cpc IS NULL OR cpc >= 0),
  active      boolean NOT NULL DEFAULT true,
  added_by    text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE UNIQUE INDEX tracked_keywords_one ON tracked_keywords (client_id, keyword, location, device);
CREATE TRIGGER tracked_keywords_audit AFTER INSERT OR UPDATE ON tracked_keywords FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER tracked_keywords_no_delete BEFORE DELETE ON tracked_keywords FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- At most 200 active tracked keywords per client; only `active` and the keyword numbers change after adding.
CREATE FUNCTION tracked_keywords_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.client_id, NEW.agency_id, NEW.keyword, NEW.location, NEW.device, NEW.added_by, NEW.created_at)
       IS DISTINCT FROM (OLD.client_id, OLD.agency_id, OLD.keyword, OLD.location, OLD.device, OLD.added_by, OLD.created_at) THEN
    RAISE EXCEPTION 'A tracked keyword can only be paused or resumed' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.active AND (TG_OP = 'INSERT' OR NOT OLD.active)
     AND (SELECT count(*) FROM tracked_keywords WHERE client_id = NEW.client_id AND active AND id <> NEW.id) >= 200 THEN
    RAISE EXCEPTION 'A client can track up to 200 keywords' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tracked_keywords_guard BEFORE INSERT OR UPDATE ON tracked_keywords FOR EACH ROW EXECUTE FUNCTION tracked_keywords_guard();

CREATE TABLE keyword_ranks (
  tracked_id  uuid NOT NULL REFERENCES tracked_keywords(id),
  checked_on  date NOT NULL,
  checked_at  timestamptz NOT NULL DEFAULT now(),
  position    int CHECK (position IS NULL OR position BETWEEN 1 AND 100),   -- NULL: not in the top 100
  url         text CHECK (url IS NULL OR length(url) <= 2000),
  features    text[] NOT NULL DEFAULT '{}',                                 -- e.g. local_pack, featured_snippet, people_also_ask
  PRIMARY KEY (tracked_id, checked_on)
);
CREATE TRIGGER keyword_ranks_no_change BEFORE UPDATE OR DELETE ON keyword_ranks FOR EACH ROW EXECUTE FUNCTION forbid_change();

GRANT SELECT, INSERT ON tracked_keywords TO ordix_member;
GRANT UPDATE (active) ON tracked_keywords TO ordix_member;
GRANT SELECT ON keyword_ranks TO ordix_member;
ALTER TABLE tracked_keywords ENABLE ROW LEVEL SECURITY;
ALTER TABLE keyword_ranks ENABLE ROW LEVEL SECURITY;
CREATE POLICY tracked_read ON tracked_keywords FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('seo', 'view'));
CREATE POLICY tracked_add ON tracked_keywords FOR INSERT TO ordix_member
  WITH CHECK (agency_id = current_agency_id() AND can_reach_client(client_id) AND current_can('seo', 'edit') AND active);
CREATE POLICY tracked_change ON tracked_keywords FOR UPDATE TO ordix_member
  USING (can_reach_client(client_id) AND current_can('seo', 'edit')) WITH CHECK (can_reach_client(client_id) AND current_can('seo', 'edit'));
CREATE POLICY ranks_read ON keyword_ranks FOR SELECT TO ordix_member
  USING (EXISTS (SELECT 1 FROM tracked_keywords t WHERE t.id = keyword_ranks.tracked_id AND can_reach_client(t.client_id) AND current_can('seo', 'view')));
