-- IndexNow (Ahrefs parity): tell Bing, Yandex, Seznam, Naver and the other IndexNow engines that a client's pages
-- changed, so they're crawled again soon after a fix goes live instead of weeks later. (Google doesn't use IndexNow.)
-- Each client gets a key; the site must serve it at https://<host>/<key>.txt (Ordix can open a pull request adding the
-- file when the repository is connected; otherwise someone uploads it). Once Ordix has seen the file, pages are sent:
--   - automatically, every few minutes, for site fixes marked done since the last send (a merged pull request, a
--     WordPress or Webflow change published, or a fix marked done by hand), pages on the key's host only;
--   - by hand: pasted addresses, or every page from the latest site audit (10 sends a day per client).
-- Site health view to see; Site health edit to turn it on or off, check the file and send pages.
CREATE TABLE indexnow_sites (
  client_id      uuid PRIMARY KEY,
  agency_id      uuid NOT NULL REFERENCES agencies(id),
  key            text NOT NULL CHECK (key ~ '^[a-f0-9]{32}$'),
  host           text NOT NULL CHECK (length(host) BETWEEN 3 AND 253),   -- where the key file is (and the only host sent)
  active         boolean NOT NULL DEFAULT true,
  verified_at    timestamptz,                                           -- when Ordix last found the key file
  check_error    text,
  fixes_through  timestamptz NOT NULL DEFAULT now(),                     -- fixes done after this haven't been sent yet
  updated_by     text NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER indexnow_sites_audit AFTER INSERT OR UPDATE ON indexnow_sites FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER indexnow_sites_no_delete BEFORE DELETE ON indexnow_sites FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE indexnow_pings (
  id         bigserial PRIMARY KEY,
  client_id  uuid NOT NULL REFERENCES clients(id),
  at         timestamptz NOT NULL DEFAULT now(),
  trigger    text NOT NULL CHECK (trigger IN ('fix', 'manual', 'audit')),
  urls       text[] NOT NULL,
  status     int,                                                       -- IndexNow's HTTP answer (null: not reached)
  ok         boolean NOT NULL,
  message    text,
  sent_by    text NOT NULL
);
CREATE INDEX indexnow_pings_client ON indexnow_pings (client_id, at DESC);
CREATE TRIGGER indexnow_pings_append_only BEFORE UPDATE OR DELETE ON indexnow_pings FOR EACH ROW EXECUTE FUNCTION forbid_change();
-- Members never read these tables directly; the app reads them for people with Site health view.
