-- Server log analysis (Semrush Log File Analyzer, Ahrefs Bot Analytics): a client's web server access log (pasted or
-- uploaded, combined/common format or JSON lines such as Cloudflare's) is read once and only totals are kept: which
-- bots came (search engines, AI crawlers, SEO tools), how often, with what answers, verified by reverse DNS where the
-- bot publishes how; what Googlebot crawled and where it hit errors; and audited pages Googlebot didn't visit. The raw
-- log, IP addresses and visitors' details are never stored. Site health view to see, Site health edit to analyse.
CREATE TABLE log_analyses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  summary     jsonb NOT NULL,
  lines       int NOT NULL,
  from_at     timestamptz,
  to_at       timestamptz,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX log_analyses_client ON log_analyses (client_id, created_at DESC);
CREATE TRIGGER log_analyses_no_change BEFORE UPDATE OR DELETE ON log_analyses FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON log_analyses TO ordix_member;
ALTER TABLE log_analyses ENABLE ROW LEVEL SECURITY;
CREATE POLICY log_analyses_read ON log_analyses FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('site', 'view'));
