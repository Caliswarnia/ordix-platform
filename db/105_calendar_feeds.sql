-- Calendar feeds (2026-12-11): a private .ics link per person (per membership) with the posts coming up (scheduled or
-- waiting for approval, next 60 days) and published in the last 14 days, across the clients they can reach with
-- Social view, to subscribe to in Google Calendar, Outlook or Apple Calendar. Only the token's SHA-256 is stored; one
-- live link per membership (making a new one stops the old); it works only while the membership is active.
CREATE TABLE calendar_feeds (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id      uuid NOT NULL REFERENCES agencies(id),
  membership_id  uuid NOT NULL REFERENCES memberships(id),
  token_sha256   text NOT NULL UNIQUE CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  created_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  revoked_at     timestamptz,
  last_used_at   timestamptz
);
CREATE UNIQUE INDEX calendar_feeds_live ON calendar_feeds (membership_id) WHERE revoked_at IS NULL;
CREATE TRIGGER calendar_feeds_audit AFTER INSERT OR UPDATE OF revoked_at ON calendar_feeds FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER calendar_feeds_no_delete BEFORE DELETE ON calendar_feeds FOR EACH ROW EXECUTE FUNCTION forbid_change();
