-- Lead note history (2026-12-11): each saved note is kept with who wrote it and when, so the team sees the story of a
-- lead (left a voicemail, called back, interview booked). ad_leads.note stays the latest. Erasing a lead deletes its
-- notes (personal data). Notes saved before this are carried over from ad_leads.note.
CREATE TABLE ad_lead_notes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id     uuid NOT NULL REFERENCES ad_leads(id),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  body        text NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  written_by  text NOT NULL CHECK (length(written_by) <= 320),
  written_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX ad_lead_notes_lead ON ad_lead_notes (lead_id, written_at DESC);
GRANT SELECT ON ad_lead_notes TO ordix_member;
ALTER TABLE ad_lead_notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY ad_lead_notes_read ON ad_lead_notes FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));
INSERT INTO ad_lead_notes (lead_id, agency_id, client_id, body, written_by, written_at)
  SELECT id, agency_id, client_id, left(note, 2000), coalesce(updated_by, 'unknown'), coalesce(updated_at, fetched_at) FROM ad_leads WHERE note <> '' AND erased_at IS NULL;
