-- Link-in-bio pages (2026-12-11): each client can have one public page (/bio/<slug>) to put in its Instagram, TikTok,
-- Threads or Pinterest profile. It shows the client's name, a short intro, buttons for up to 20 links and, if wanted,
-- the latest published image posts (each opens the post's link). The page footer names the agency, not the product.
-- A page shows only while it is published, the client isn't archived and the agency may act. Clicks are counted per
-- day for each button and post; the visitor isn't recorded.
CREATE TABLE bio_pages (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL UNIQUE,
  slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{1,58}[a-z0-9])$'),
  title       text NOT NULL DEFAULT '' CHECK (length(title) <= 100),
  intro       text NOT NULL DEFAULT '' CHECK (length(intro) <= 300),
  links       jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(links) = 'array' AND jsonb_array_length(links) <= 20),
  show_posts  boolean NOT NULL DEFAULT true,
  published   boolean NOT NULL DEFAULT false,
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER bio_pages_audit AFTER INSERT OR UPDATE ON bio_pages FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER bio_pages_no_delete BEFORE DELETE ON bio_pages FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON bio_pages TO ordix_member;
ALTER TABLE bio_pages ENABLE ROW LEVEL SECURITY;
CREATE POLICY bio_pages_read ON bio_pages FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));

-- Clicks per day: target is 'l<n>' for the n-th button (0-based, as saved) or a post's id.
CREATE TABLE bio_clicks (
  page_id  uuid NOT NULL REFERENCES bio_pages(id),
  client_id uuid NOT NULL,
  day      date NOT NULL DEFAULT current_date,
  target   text NOT NULL CHECK (target ~ '^(l[0-9]{1,2}|[0-9a-f-]{36})$'),
  label    text NOT NULL DEFAULT '' CHECK (length(label) <= 200),
  n        int NOT NULL DEFAULT 0 CHECK (n >= 0),
  PRIMARY KEY (page_id, day, target)
);
GRANT SELECT ON bio_clicks TO ordix_member;
ALTER TABLE bio_clicks ENABLE ROW LEVEL SECURITY;
CREATE POLICY bio_clicks_read ON bio_clicks FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('social', 'view'));
