-- Job page views (2026-12-16): visits to each open job's public page (/bio/<slug>/jobs/<id>), counted per day,
-- with crawlers left out, so a job shows views next to its apply clicks. Written by the server only.
CREATE TABLE job_page_views (
  job_id    uuid NOT NULL REFERENCES job_openings(id),
  client_id uuid NOT NULL,
  day       date NOT NULL DEFAULT current_date,
  n         int NOT NULL DEFAULT 0 CHECK (n >= 0),
  PRIMARY KEY (job_id, day)
);
GRANT SELECT ON job_page_views TO ordix_member;
ALTER TABLE job_page_views ENABLE ROW LEVEL SECURITY;
CREATE POLICY job_page_views_read ON job_page_views FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));
