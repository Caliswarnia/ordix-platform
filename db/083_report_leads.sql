-- Leads in client reports (2026-12-11): report schedules may include the new "leads" section (lead form leads in the
-- period: counts by form, campaign and follow-up status, never names or contact details). The Social posts section
-- also shows link-in-bio clicks, so it needs no new section.
ALTER TABLE report_schedules DROP CONSTRAINT report_schedules_sections_check;
ALTER TABLE report_schedules ADD CONSTRAINT report_schedules_sections_check
  CHECK (cardinality(sections) >= 1 AND sections <@ ARRAY['search','keywords','ai','local','site','backlinks','ads','leads','social','alerts']);
