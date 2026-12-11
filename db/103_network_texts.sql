-- Different text per network (2026-12-11): optional captions that replace the post's text on one network, e.g. a short
-- version for X and a longer one for LinkedIn. Keys are network names; networks without one use the post's text.
ALTER TABLE social_posts ADD COLUMN network_texts jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(network_texts) = 'object' AND length(network_texts::text) <= 30000);
GRANT INSERT (network_texts), UPDATE (network_texts) ON social_posts TO ordix_member;
