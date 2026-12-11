-- One-tap lead updates from email (2026-12-11): each lead in a new-lead or reminder email carries a link made for that
-- recipient (/lead-link/<token>; only the token's SHA-256 is stored). It opens a small page with the lead's name, phone
-- and email and buttons to mark it contacted, qualified or not a fit, without signing in. A link works for 7 days and
-- only while the person it was sent to still has Ads edit access to the client; changes are recorded under their email.
CREATE TABLE ad_lead_links (
  token_sha256 text PRIMARY KEY CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  lead_id      uuid NOT NULL REFERENCES ad_leads(id),
  agency_id    uuid NOT NULL,
  client_id    uuid NOT NULL,
  sent_to      text NOT NULL CHECK (length(sent_to) <= 320),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL DEFAULT now() + interval '7 days',
  used_at      timestamptz,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX ad_lead_links_lead ON ad_lead_links (lead_id);
ALTER TABLE ad_lead_links ENABLE ROW LEVEL SECURITY;   -- server only: members never read tokens
