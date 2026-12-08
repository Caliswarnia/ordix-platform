-- Content Explorer (Ahrefs parity): web pages that mention the client's brand, from DataForSEO's Content Analysis
-- API (the agency's own account), and which of them link to the client's site. Pages that mention the brand but don't
-- link to it are link prospects: the outreach is "thanks for the mention, could you link it?".
--   - mention_watch: up to 5 search terms per client (default: the client's name), domains to leave out, and whether
--     to look again weekly (new mentions found weekly become alerts of kind 'mention').
--   - mentions: one row per page (client, url); never deleted; only the link check (links_to_client, when, error)
--     changes after it's found. The link check reads the page itself (public hosts only, robots.txt obeyed).
-- Backlinks view to see; Backlinks edit to change, search (at most 3 a day per client) or check links.
ALTER TABLE market_data_pulls DROP CONSTRAINT IF EXISTS market_data_pulls_kind_check,
  ADD CONSTRAINT market_data_pulls_kind_check CHECK (kind IN ('discover','ad_keywords','backlinks','keyword_ideas','ranked_keywords','rank_check','domain_overview','backlink_profile','serp_brief','gbp_info','map_grid','content_gap','link_watch','mentions'));
DROP POLICY market_read ON market_data_pulls;
CREATE POLICY market_read ON market_data_pulls FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND (current_can('competitors', 'view') OR (kind IN ('backlinks', 'backlink_profile', 'link_watch', 'mentions') AND current_can('backlinks', 'view'))
         OR (kind IN ('keyword_ideas', 'ranked_keywords', 'rank_check', 'serp_brief', 'gbp_info', 'map_grid', 'content_gap') AND current_can('seo', 'view'))));

ALTER TABLE alerts DROP CONSTRAINT IF EXISTS alerts_kind_check, ADD CONSTRAINT alerts_kind_check CHECK (kind IN ('rank','ai','local','site','links','mention'));
ALTER TABLE alert_prefs DROP CONSTRAINT IF EXISTS alert_prefs_kinds_check, ADD CONSTRAINT alert_prefs_kinds_check CHECK (kinds <@ ARRAY['rank','ai','local','site','links','mention']);
ALTER TABLE backlink_opportunities DROP CONSTRAINT IF EXISTS backlink_opportunities_source_check,
  ADD CONSTRAINT backlink_opportunities_source_check CHECK (source IN ('catalog','ai_search','import','agency','market_data','mention'));

CREATE TABLE mention_watch (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  terms       text[] NOT NULL CHECK (cardinality(terms) BETWEEN 1 AND 5),
  exclude     text[] NOT NULL DEFAULT '{}' CHECK (cardinality(exclude) <= 20),
  weekly      boolean NOT NULL DEFAULT false,
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER mention_watch_audit AFTER INSERT OR UPDATE ON mention_watch FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER mention_watch_no_delete BEFORE DELETE ON mention_watch FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE mentions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id       uuid NOT NULL REFERENCES agencies(id),
  client_id       uuid NOT NULL,
  url             text NOT NULL CHECK (url ~ '^https?://' AND length(url) <= 1000),
  domain          text NOT NULL CHECK (length(domain) BETWEEN 1 AND 253),
  term            text NOT NULL CHECK (length(term) <= 120),
  title           text NOT NULL DEFAULT '' CHECK (length(title) <= 300),
  snippet         text NOT NULL DEFAULT '' CHECK (length(snippet) <= 600),
  published_at    timestamptz,
  sentiment       text CHECK (sentiment IN ('positive','negative','neutral')),
  domain_rank     int,
  via             text NOT NULL CHECK (via IN ('search','watch')),
  found_at        timestamptz NOT NULL DEFAULT now(),
  links_to_client boolean,                                 -- null: not checked (or the page couldn't be read)
  link_checked_at timestamptz,
  link_error      text CHECK (length(link_error) <= 200),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id),
  UNIQUE (client_id, url)
);
CREATE INDEX mentions_client ON mentions (client_id, found_at DESC);
CREATE FUNCTION mentions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Mentions are history and can''t be deleted' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF to_jsonb(NEW) - ARRAY['links_to_client','link_checked_at','link_error'] IS DISTINCT FROM to_jsonb(OLD) - ARRAY['links_to_client','link_checked_at','link_error'] THEN
    RAISE EXCEPTION 'Only the link check of a mention can change' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER mentions_guard BEFORE UPDATE OR DELETE ON mentions FOR EACH ROW EXECUTE FUNCTION mentions_guard();

GRANT SELECT ON mention_watch, mentions TO ordix_member;
ALTER TABLE mention_watch ENABLE ROW LEVEL SECURITY;
ALTER TABLE mentions ENABLE ROW LEVEL SECURITY;
CREATE POLICY mention_watch_read ON mention_watch FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('backlinks', 'view'));
CREATE POLICY mentions_read ON mentions FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('backlinks', 'view'));
