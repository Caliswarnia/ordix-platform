-- Google AI Mode tracking: chosen tracked keywords (up to 50 a client) are also asked in Google AI Mode during the
-- daily rank check, at one extra results page each. Each check stores whether the client's site is cited, which
-- confirmed competitors are cited, and the top cited domains. NULL on a rank row: AI Mode wasn't checked that day.
ALTER TABLE tracked_keywords ADD COLUMN ai_mode boolean NOT NULL DEFAULT false;
GRANT UPDATE (ai_mode) ON tracked_keywords TO ordix_member;

ALTER TABLE keyword_ranks
  ADD COLUMN ai_mode_cited boolean,
  ADD COLUMN ai_mode_rivals jsonb CHECK (ai_mode_rivals IS NULL OR jsonb_typeof(ai_mode_rivals) = 'object'),
  ADD COLUMN ai_mode_sources text[] CHECK (ai_mode_sources IS NULL OR cardinality(ai_mode_sources) <= 10);

CREATE FUNCTION tracked_keywords_ai_mode_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ai_mode AND (TG_OP = 'INSERT' OR NOT OLD.ai_mode)
     AND (SELECT count(*) FROM tracked_keywords WHERE client_id = NEW.client_id AND ai_mode AND id <> NEW.id) >= 50 THEN
    RAISE EXCEPTION 'A client can check up to 50 keywords in AI Mode' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tracked_keywords_ai_mode_guard BEFORE INSERT OR UPDATE ON tracked_keywords FOR EACH ROW EXECUTE FUNCTION tracked_keywords_ai_mode_guard();
