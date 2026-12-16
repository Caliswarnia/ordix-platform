-- Apply clicks by source (2026-12-16): the job page's Apply button carries where the visitor came from (?s=), and the
-- click adds to that source's row in job_page_views, so each source shows views and applies.
ALTER TABLE job_page_views ADD COLUMN applies int NOT NULL DEFAULT 0 CHECK (applies >= 0);
