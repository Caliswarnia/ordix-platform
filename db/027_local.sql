-- Local SEO (Semrush-style listings and map rankings) from the agency's own DataForSEO account:
--   - the client's official name, address and phone (NAP), its Google Business Profile as Google shows it
--     (found with DataForSEO's Business Data API), and a consistency check against the client's own website;
--   - map-pack rank grids: up to 20 local keywords per client, each scanned on a 3x3, 5x5 or 7x7 grid of points
--     around the business in Google Maps (top 20), weekly or on demand; scans are history and never edited.
-- SEO view to see; SEO edit to change or spend. Each DataForSEO pull is a market_data_pulls row with its cost.
ALTER TABLE market_data_pulls DROP CONSTRAINT IF EXISTS market_data_pulls_kind_check,
  ADD CONSTRAINT market_data_pulls_kind_check CHECK (kind IN ('discover','ad_keywords','backlinks','keyword_ideas','ranked_keywords','rank_check','domain_overview','backlink_profile','serp_brief','gbp_info','map_grid'));
DROP POLICY market_read ON market_data_pulls;
CREATE POLICY market_read ON market_data_pulls FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND (current_can('competitors', 'view') OR (kind IN ('backlinks', 'backlink_profile') AND current_can('backlinks', 'view'))
         OR (kind IN ('keyword_ideas', 'ranked_keywords', 'rank_check', 'serp_brief', 'gbp_info', 'map_grid') AND current_can('seo', 'view'))));

CREATE TABLE local_profiles (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  name        text NOT NULL DEFAULT '' CHECK (length(name) <= 200),
  address     text NOT NULL DEFAULT '' CHECK (length(address) <= 300),
  phone       text NOT NULL DEFAULT '' CHECK (length(phone) <= 40),
  website     text NOT NULL DEFAULT '' CHECK (length(website) <= 300),
  gbp         jsonb,                                   -- the Google Business Profile as found: title, address, phone, url, category, rating, reviews, claimed, cid
  cid         text CHECK (cid IS NULL OR cid ~ '^[0-9]{1,25}$'),
  lat         numeric(9,6) CHECK (lat IS NULL OR lat BETWEEN -90 AND 90),
  lng         numeric(9,6) CHECK (lng IS NULL OR lng BETWEEN -180 AND 180),
  gbp_at      timestamptz,
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER local_profiles_audit AFTER INSERT OR UPDATE ON local_profiles FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER local_profiles_no_delete BEFORE DELETE ON local_profiles FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE local_keywords (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  keyword     text NOT NULL CHECK (keyword = lower(btrim(keyword)) AND length(keyword) BETWEEN 2 AND 120 AND keyword !~ '[\x00-\x1f]'),
  grid        int NOT NULL DEFAULT 5 CHECK (grid IN (3, 5, 7)),
  spacing_km  numeric(4,1) NOT NULL DEFAULT 1.0 CHECK (spacing_km BETWEEN 0.2 AND 10),
  active      boolean NOT NULL DEFAULT true,
  added_by    text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id),
  UNIQUE (client_id, keyword)
);
CREATE TRIGGER local_keywords_audit AFTER INSERT OR UPDATE ON local_keywords FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER local_keywords_no_delete BEFORE DELETE ON local_keywords FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE FUNCTION local_keywords_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.active AND (TG_OP = 'INSERT' OR NOT OLD.active)
     AND (SELECT count(*) FROM local_keywords WHERE client_id = NEW.client_id AND active AND id <> NEW.id) >= 20 THEN
    RAISE EXCEPTION 'A client can track up to 20 local keywords' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER local_keywords_guard BEFORE INSERT OR UPDATE ON local_keywords FOR EACH ROW EXECUTE FUNCTION local_keywords_guard();

CREATE TABLE local_scans (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  keyword_id  uuid NOT NULL REFERENCES local_keywords(id),
  scanned_at  timestamptz NOT NULL DEFAULT now(),
  scanned_by  text NOT NULL,
  grid        int NOT NULL,
  spacing_km  numeric(4,1) NOT NULL,
  points      jsonb NOT NULL,                            -- [{ lat, lng, rank (null = not in the top 20), first }]
  avg_rank    numeric(4,1),                              -- over points where the business appears
  found       int NOT NULL,
  top3        int NOT NULL,
  cost_usd    numeric(10,4) NOT NULL DEFAULT 0
);
CREATE INDEX local_scans_keyword ON local_scans (keyword_id, scanned_at DESC);
CREATE TRIGGER local_scans_no_change BEFORE UPDATE OR DELETE ON local_scans FOR EACH ROW EXECUTE FUNCTION forbid_change();

GRANT SELECT ON local_profiles, local_keywords, local_scans TO ordix_member;
ALTER TABLE local_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE local_keywords ENABLE ROW LEVEL SECURITY;
ALTER TABLE local_scans ENABLE ROW LEVEL SECURITY;
CREATE POLICY local_profiles_read ON local_profiles FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('seo', 'view'));
CREATE POLICY local_keywords_read ON local_keywords FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('seo', 'view'));
CREATE POLICY local_scans_read ON local_scans FOR SELECT TO ordix_member
  USING (EXISTS (SELECT 1 FROM local_keywords k WHERE k.id = local_scans.keyword_id AND can_reach_client(k.client_id) AND current_can('seo', 'view')));
-- Changes go through the app (as the database owner) after its SEO edit check, recorded with the person as actor.
