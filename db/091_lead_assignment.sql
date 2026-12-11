-- Lead assignment (2026-12-11): a lead can be given to one teammate who has Ads edit for the client (their email).
-- They're emailed with a one-tap link. Cleared with ''. Written only through the app (audited like other lead changes).
ALTER TABLE ad_leads ADD COLUMN assigned_to text CHECK (length(assigned_to) <= 320), ADD COLUMN assigned_at timestamptz;
