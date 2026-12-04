-- Backlinks: link opportunities for a client, each graded High, Medium, Low or Avoid with the reasons,
-- and outreach tracked by hand (drafts and statuses only; Ordix never sends or buys anything).

CREATE TABLE backlink_opportunities (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id    uuid NOT NULL REFERENCES agencies(id),
  client_id    uuid NOT NULL,
  domain       text NOT NULL CHECK (domain ~ '^[a-z0-9.-]+\.[a-z]{2,}$'),
  url          text,
  name         text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('directory','association','citation_source','competitor_link','local','industry','media','other')),
  quality      text NOT NULL CHECK (quality IN ('high','medium','low','avoid')),
  reasons      text[] NOT NULL DEFAULT '{}',
  source       text NOT NULL CHECK (source IN ('catalog','ai_search','import','agency')),
  competitors  text[] NOT NULL DEFAULT '{}',
  status       text NOT NULL DEFAULT 'new' CHECK (status IN ('new','drafting','contacted','replied','won','lost','skipped')),
  contact      text NOT NULL DEFAULT '',
  draft        text NOT NULL DEFAULT '',
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, domain),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER backlink_opportunities_audit AFTER INSERT OR UPDATE ON backlink_opportunities FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER backlink_opportunities_no_delete BEFORE DELETE ON backlink_opportunities FOR EACH ROW EXECUTE FUNCTION forbid_change();
-- An "Avoid" site can't be worked as outreach.
CREATE FUNCTION backlink_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.quality = 'avoid' AND NEW.status NOT IN ('new','skipped') THEN
    RAISE EXCEPTION 'This site is marked Avoid; don''t pursue a link from it' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER backlink_guard BEFORE INSERT OR UPDATE ON backlink_opportunities FOR EACH ROW EXECUTE FUNCTION backlink_guard();

-- Outreach history: every status change with its note (append-only).
CREATE TABLE backlink_events (
  id              bigserial PRIMARY KEY,
  opportunity_id  uuid NOT NULL REFERENCES backlink_opportunities(id),
  agency_id       uuid NOT NULL REFERENCES agencies(id),
  client_id       uuid NOT NULL,
  status          text NOT NULL,
  note            text NOT NULL DEFAULT '',
  actor           text NOT NULL DEFAULT coalesce(nullif(current_setting('app.actor', true), ''), 'system'),
  at              timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER backlink_events_no_change BEFORE UPDATE OR DELETE ON backlink_events FOR EACH ROW EXECUTE FUNCTION forbid_change();

GRANT SELECT ON backlink_opportunities, backlink_events TO ordix_member;
GRANT INSERT ON backlink_opportunities TO ordix_member;
GRANT UPDATE (status, contact, draft, updated_at) ON backlink_opportunities TO ordix_member;
GRANT INSERT ON backlink_events TO ordix_member;
GRANT USAGE ON SEQUENCE backlink_events_id_seq TO ordix_member;
ALTER TABLE backlink_opportunities ENABLE ROW LEVEL SECURITY;
ALTER TABLE backlink_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY backlink_read ON backlink_opportunities FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('backlinks', 'view'));
CREATE POLICY backlink_insert ON backlink_opportunities FOR INSERT TO ordix_member WITH CHECK (can_reach_client(client_id) AND current_can('backlinks', 'edit'));
CREATE POLICY backlink_update ON backlink_opportunities FOR UPDATE TO ordix_member
  USING (can_reach_client(client_id) AND current_can('backlinks', 'edit')) WITH CHECK (can_reach_client(client_id));
CREATE POLICY backlink_event_read ON backlink_events FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('backlinks', 'view'));
CREATE POLICY backlink_event_insert ON backlink_events FOR INSERT TO ordix_member WITH CHECK (can_reach_client(client_id) AND current_can('backlinks', 'edit'));

-- Records that a competitor gets a link from these sites; a site linking to 2+ competitors becomes High.
-- Runs as the member (actor recorded) but may touch the graded columns members can't update directly.
CREATE FUNCTION backlink_note_competitor(p_client uuid, p_competitor text, p_domains jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT (can_reach_client(p_client) AND current_can('backlinks', 'edit')) THEN
    RAISE EXCEPTION 'Your role doesn''t allow changes here' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE backlink_opportunities b SET competitors = array_append(b.competitors, p_competitor), updated_at = now()
   WHERE b.client_id = p_client AND b.domain IN (SELECT jsonb_array_elements_text(p_domains)) AND NOT (p_competitor = ANY (b.competitors));
  UPDATE backlink_opportunities b SET quality = 'high', reasons = array_append(b.reasons, 'Links to ' || cardinality(b.competitors) || ' competitors'), updated_at = now()
   WHERE b.client_id = p_client AND cardinality(b.competitors) >= 2 AND b.quality IN ('medium','low');
END $$;
REVOKE ALL ON FUNCTION backlink_note_competitor(uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION backlink_note_competitor(uuid, text, jsonb) TO ordix_member;
