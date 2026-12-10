-- TikTok post numbers (2026-12-10): likes, comments, shares and views for TikTok posts, read with the video.list
-- scope (TikTok accounts connected before this reconnect to allow it). Only posts TikTok made public have a post id.
ALTER TABLE social_metrics DROP CONSTRAINT IF EXISTS social_metrics_network_check,
  ADD CONSTRAINT social_metrics_network_check CHECK (network IN ('facebook','instagram','x','linkedin','tiktok'));
