-- Not a fit reasons (2026-12-11): why a lead didn't fit, chosen when it's marked Not a fit, so the ads team can see
-- which campaigns bring the wrong people and why. Cleared when the lead moves to another status.
ALTER TABLE ad_leads ADD COLUMN not_fit_reason text CHECK (not_fit_reason IN ('location', 'experience', 'availability', 'pay', 'unreachable', 'duplicate', 'spam', 'other'));
