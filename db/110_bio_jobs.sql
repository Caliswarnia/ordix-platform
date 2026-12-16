-- Open jobs on the link-in-bio page (2026-12-15): a client's open job openings (109) can show on its public page,
-- each with an Apply button. Apply clicks are counted like other page clicks (bio_clicks, target = the job's id).
ALTER TABLE bio_pages ADD COLUMN show_jobs boolean NOT NULL DEFAULT true;
