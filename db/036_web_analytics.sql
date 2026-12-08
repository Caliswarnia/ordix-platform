-- Web analytics (Ahrefs parity): a privacy-first script the client's site loads from Ordix
-- (<script defer src="https://app.ordixit.com/a.js" data-site="KEY">). No cookies and nothing stored on the device;
-- no IP address or user agent is kept. A visitor is a daily hash of (that day's random salt, IP, user agent, site);
-- each day's salt is deleted the next day, so visitors can't be followed from one day to the next. Only page views
-- from pages on the client's own domain are kept; bots are dropped; events older than 400 days are deleted.
-- SEO view to see; Site health edit to turn the script on, off or give it a new key.
CREATE TABLE web_sites (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  key         text NOT NULL UNIQUE CHECK (key ~ '^[a-z0-9]{20}$'),
  active      boolean NOT NULL DEFAULT true,
  updated_by  text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER web_sites_audit AFTER INSERT OR UPDATE ON web_sites FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER web_sites_no_delete BEFORE DELETE ON web_sites FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE web_events (
  id        bigserial PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES clients(id),
  at        timestamptz NOT NULL DEFAULT now(),
  path      text NOT NULL CHECK (length(path) BETWEEN 1 AND 300),
  referrer  text CHECK (length(referrer) <= 253),                 -- the referring host only
  source    text CHECK (length(source) <= 100),                   -- utm_source, or the referring host
  medium    text CHECK (length(medium) <= 50),
  campaign  text CHECK (length(campaign) <= 100),
  channel   text NOT NULL CHECK (channel IN ('direct','search','ai','social','email','paid','referral')),
  device    text NOT NULL CHECK (device IN ('mobile','tablet','desktop')),
  visitor   bigint NOT NULL                                       -- the daily hash; meaningless once that day's salt is gone
);
CREATE INDEX web_events_client ON web_events (client_id, at);

CREATE TABLE web_salts (
  day   date PRIMARY KEY,
  salt  text NOT NULL
);
-- Members never read these tables directly; the app reads them for people with SEO view.
