-- Speed to lead (2026-12-11): when a lead is first marked contacted or qualified, the time is kept, so the team sees
-- how fast leads are reached (median over 30 days) and which new leads have waited more than a day. Set by the
-- database, never by a request.
ALTER TABLE ad_leads ADD COLUMN contacted_at timestamptz;
CREATE FUNCTION ad_leads_contacted_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('contacted', 'qualified') AND NEW.contacted_at IS NULL THEN NEW.contacted_at := greatest(now(), NEW.submitted_at); END IF;
  IF TG_OP = 'UPDATE' AND OLD.contacted_at IS NOT NULL THEN NEW.contacted_at := OLD.contacted_at; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ad_leads_contacted_at BEFORE INSERT OR UPDATE ON ad_leads FOR EACH ROW EXECUTE FUNCTION ad_leads_contacted_at();
