-- Post labels (2026-12-09): up to 5 short labels per post (a campaign, a content pillar, "hiring"), to filter the Social
-- tab and see numbers per label. Labels are internal: they can change on any post, published ones included (the guard
-- trigger leaves them out). The server checks each label; the database keeps the list short.
ALTER TABLE social_posts ADD COLUMN labels text[] NOT NULL DEFAULT '{}'
  CHECK (cardinality(labels) <= 5 AND length(array_to_string(labels, ',')) <= 160);
GRANT INSERT (labels), UPDATE (labels) ON social_posts TO ordix_member;
CREATE INDEX social_posts_labels ON social_posts USING gin (labels);
