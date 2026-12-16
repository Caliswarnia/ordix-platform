-- Job page views by source (2026-12-16): each view is counted under where the visitor came from: the post's
-- utm_source when the link carries one, else the referring site (google, facebook, instagram, linkedin, x, tiktok,
-- threads, bluesky, pinterest, youtube, indeed, other), else direct. Earlier views count as direct.
ALTER TABLE job_page_views ADD COLUMN source text NOT NULL DEFAULT 'direct' CHECK (source ~ '^[a-z0-9_-]{1,30}$');
ALTER TABLE job_page_views DROP CONSTRAINT job_page_views_pkey;
ALTER TABLE job_page_views ADD PRIMARY KEY (job_id, day, source);
