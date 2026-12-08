-- AI prompt tracking (Ahrefs parity, 030): buyer questions can be tracked daily (up to 25 per client) instead of
-- monthly. Every answer now also records an estimated sentiment toward the client (from the sentences that name it)
-- and the client's place among the brands the answer names; the AI search tab adds AI Share of Voice (how often each
-- brand is named, last 30 days) and the sources the engines cite most.
ALTER TABLE ai_questions ADD COLUMN daily boolean NOT NULL DEFAULT false;
GRANT UPDATE (daily) ON ai_questions TO ordix_member;
CREATE FUNCTION ai_questions_daily_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.daily AND NEW.active AND (TG_OP = 'INSERT' OR NOT OLD.daily OR NOT OLD.active)
     AND (SELECT count(*) FROM ai_questions WHERE client_id = NEW.client_id AND daily AND active AND id <> NEW.id) >= 25 THEN
    RAISE EXCEPTION 'A client can track up to 25 questions daily' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ai_questions_daily_guard BEFORE INSERT OR UPDATE ON ai_questions FOR EACH ROW EXECUTE FUNCTION ai_questions_daily_guard();

-- One answer per question, engine and day (was: per month). Existing rows keep the day they were checked.
ALTER TABLE ai_checks ADD COLUMN run_day date,
  ADD COLUMN sentiment text CHECK (sentiment IS NULL OR sentiment IN ('positive','neutral','negative')),   -- NULL: not named, or checked before 030
  ADD COLUMN rank_in_answer int CHECK (rank_in_answer IS NULL OR rank_in_answer >= 1),                     -- 1: named before any competitor
  ADD COLUMN brands text[] NOT NULL DEFAULT '{}';                                                          -- client and competitor domains named, in order
ALTER TABLE ai_checks DISABLE TRIGGER ai_checks_no_change;
UPDATE ai_checks SET run_day = (checked_at AT TIME ZONE 'UTC')::date;
ALTER TABLE ai_checks ENABLE TRIGGER ai_checks_no_change;
ALTER TABLE ai_checks ALTER COLUMN run_day SET NOT NULL,
  ADD CONSTRAINT ai_checks_day_in_month CHECK (date_trunc('month', run_day)::date = run_month),
  DROP CONSTRAINT ai_checks_question_id_engine_run_month_key,
  ADD CONSTRAINT ai_checks_question_engine_day UNIQUE (question_id, engine, run_day);
CREATE INDEX ai_checks_client_day ON ai_checks (client_id, run_day DESC);
-- Writers that don't give a day get the day it was checked (or the month's first day for a back-filled month).
CREATE FUNCTION ai_checks_day() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.run_day IS NULL THEN
    NEW.run_day := CASE WHEN date_trunc('month', NEW.checked_at AT TIME ZONE 'UTC')::date = NEW.run_month THEN (NEW.checked_at AT TIME ZONE 'UTC')::date ELSE NEW.run_month END;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ai_checks_day BEFORE INSERT ON ai_checks FOR EACH ROW EXECUTE FUNCTION ai_checks_day();
