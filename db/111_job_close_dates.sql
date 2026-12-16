-- Job closing dates (2026-12-16): a job opening can say when it closes ("Open until"). Once that day has ended
-- everywhere in the US, the hourly run marks it closed (actor system:jobs); it can be opened again by hand.
ALTER TABLE job_openings ADD COLUMN closes_on date;
