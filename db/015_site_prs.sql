-- Site fixes as GitHub pull requests: a client's website repository can be connected (repo, branch, and a
-- fine-grained token limited to that repo: Contents and Pull requests, read and write). Approved fixes that
-- Ordix can make exactly (a too-long title or meta description found verbatim in the repo, a missing canonical
-- link on a plain HTML page, a missing robots.txt) go on a new branch with a pull request. Ordix never pushes to
-- the main branch and never merges: a person reviews and merges in GitHub. A merged pull request marks its fixes done.

CREATE TABLE client_repos (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id) DEFAULT current_agency_id(),
  repo        text NOT NULL CHECK (repo ~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'),
  branch      text NOT NULL DEFAULT 'main' CHECK (branch ~ '^[A-Za-z0-9_./-]{1,100}$'),
  site_root   text NOT NULL DEFAULT '' CHECK (site_root ~ '^([A-Za-z0-9_.-]+/)*$'),   -- folder holding the published HTML, e.g. 'public/'
  secret_ref  text NOT NULL,
  added_by    text NOT NULL DEFAULT current_setting('app.actor', true),
  added_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE FUNCTION audit_client_repo() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO audit_log (actor, agency_id, action, entity, entity_id, before, after)
  VALUES (coalesce(nullif(current_setting('app.actor', true), ''), 'system:unknown'), coalesce(NEW.agency_id, OLD.agency_id), lower(TG_OP), 'client_repos',
          coalesce(NEW.client_id, OLD.client_id)::text, CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) - 'secret_ref' END,
          CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) - 'secret_ref' END);
  RETURN coalesce(NEW, OLD);
END $$;
CREATE TRIGGER client_repos_audit AFTER INSERT OR UPDATE OR DELETE ON client_repos FOR EACH ROW EXECUTE FUNCTION audit_client_repo();
-- Members see which repo is connected, never the token reference; connecting goes through the app (accounts edit).
GRANT SELECT (client_id, agency_id, repo, branch, site_root, added_by, added_at) ON client_repos TO ordix_member;
ALTER TABLE client_repos ENABLE ROW LEVEL SECURITY;
CREATE POLICY repo_read ON client_repos FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND (current_can('site', 'view') OR current_can('accounts', 'view')));

ALTER TABLE site_fixes ADD COLUMN current_value text NOT NULL DEFAULT '',   -- the page's current title or description, for exact edits
                       ADD COLUMN pr_url text, ADD COLUMN pr_number int, ADD COLUMN pr_branch text;
