-- Won leads (2026-12-11): a lead can be marked Won (hired, signed, became a customer). Won counts as reached and
-- qualified everywhere, and gives cost per win.
ALTER TABLE ad_leads DROP CONSTRAINT ad_leads_status_check;
ALTER TABLE ad_leads ADD CONSTRAINT ad_leads_status_check CHECK (status IN ('new', 'contacted', 'qualified', 'won', 'not_fit'));
CREATE OR REPLACE FUNCTION ad_leads_contacted_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('contacted', 'qualified', 'won') AND NEW.contacted_at IS NULL THEN NEW.contacted_at := greatest(now(), NEW.submitted_at); END IF;
  IF TG_OP = 'UPDATE' AND OLD.contacted_at IS NOT NULL THEN NEW.contacted_at := OLD.contacted_at; END IF;
  RETURN NEW;
END $$;
