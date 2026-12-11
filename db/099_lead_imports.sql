-- Imported leads (2026-12-11): leads from elsewhere (a job board, an event sign-up sheet, another CRM) brought in from a
-- CSV, with the source name in platform. They join the same list, follow-ups, reminders and reports; no emails or
-- automatic replies are sent for them (ones left New do join the daily waiting-leads reminder).
ALTER TABLE ad_leads DROP CONSTRAINT ad_leads_source_check;
ALTER TABLE ad_leads ADD CONSTRAINT ad_leads_source_check CHECK (source IN ('meta', 'web', 'import'));
