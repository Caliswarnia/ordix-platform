-- Owner invites (owner request 2026-12-11): when an owner sets the first password for a new owner, that person may
-- keep it at first sign-in instead of choosing a new one. Cleared once they keep or change it.
ALTER TABLE person_sign_in ADD COLUMN may_keep_password boolean NOT NULL DEFAULT false;
ALTER TABLE sign_in_events DROP CONSTRAINT sign_in_events_outcome_check;
ALTER TABLE sign_in_events ADD CONSTRAINT sign_in_events_outcome_check CHECK (outcome IN ('signed_in','bad_password','bad_code','code_reused','locked',
  'unknown_or_disabled','no_workspace','mfa_enrolled','password_changed','password_kept','workspace_chosen','signed_out'));
