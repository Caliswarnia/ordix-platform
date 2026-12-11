-- Approval reminders (2026-12-11): one follow-up email to approvers when a post still waits for approval and goes out
-- within a day (or has waited 2 days). approval_reminded_for holds the approval_notified_at it reminded about, so each
-- round of waiting gets at most one reminder (a post sent back for approval gets a new round).
ALTER TABLE social_posts ADD COLUMN approval_reminded_for timestamptz;
