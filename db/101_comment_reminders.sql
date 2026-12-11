-- Comment reminders (2026-12-11): once a day (from 14:00 UTC), people with Social edit on a client get one email
-- listing comments on its posts still unanswered after a day (no reply, not marked handled, not hidden, last 14 days).
-- One row per client marks the day it was sent, so each client is emailed at most once a day.
CREATE TABLE social_comment_nudges (
  client_id  uuid PRIMARY KEY,
  agency_id  uuid NOT NULL REFERENCES agencies(id),
  sent_on    date NOT NULL,
  comments   int NOT NULL DEFAULT 0,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
ALTER TABLE social_comment_nudges ENABLE ROW LEVEL SECURITY;
