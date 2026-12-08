-- Google Business Profile in the Social tab: posts can also go to the client's Business Profile location (the one
-- chosen in Connected accounts), now or scheduled, with the same approval rules as the other networks. Each one is
-- recorded in gbp_posts like the Local tab's posts and counts toward the same 10 a day per client.
ALTER TABLE social_posts DROP CONSTRAINT IF EXISTS social_posts_networks_check,
  ADD CONSTRAINT social_posts_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin,google}' AND cardinality(networks) BETWEEN 1 AND 5);
ALTER TABLE studio_drafts DROP CONSTRAINT IF EXISTS studio_drafts_networks_check,
  ADD CONSTRAINT studio_drafts_networks_check CHECK (networks <@ '{facebook,instagram,x,linkedin,google}');
