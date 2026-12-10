-- Client approval links by email (2026-12-10): when a link is made, Ordix can email it to up to 5 client addresses
-- (from the agency's name, replies to the person who made it); the addresses are kept on the link. When the client
-- answers, the link's maker and the post's author hear about it by email.
ALTER TABLE social_review_links ADD COLUMN sent_to text[] NOT NULL DEFAULT '{}' CHECK (cardinality(sent_to) <= 5);
GRANT SELECT (sent_to) ON social_review_links TO ordix_member;
