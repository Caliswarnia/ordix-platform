-- Lead follow-ups (2026-12-11): a date to get back to a lead ("call back Tuesday"). The daily lead reminder (085)
-- lists follow-ups due that day or overdue (up to 60 days) for leads not yet won or ruled out.
ALTER TABLE ad_leads ADD COLUMN follow_up_on date;
CREATE INDEX ad_leads_follow_up ON ad_leads (follow_up_on) WHERE follow_up_on IS NOT NULL AND erased_at IS NULL;
