-- AI-written site fixes: Claude (or the client's own ChatGPT, Gemini or Claude key from the AI studio) writes the actual
-- fix for site-health issues while they wait for a decision: titles, meta descriptions, main headings, image alt text,
-- business schema for the home page, what to add to thin pages, and internal links to add. The AI's version is kept
-- next to the audit's own suggestion (`ai`); approving the fix approves the AI's text, and the pull request and
-- WordPress/Webflow connectors use it. The AI can only write on fixes still waiting for a decision.
-- Per client (Site health approve to change): write fixes with AI after every audit, and approve some kinds of fix
-- automatically. Publishing still follows the agency's live_actions setting.
ALTER TABLE site_fixes ADD COLUMN ai jsonb;    -- { text?, alt?: [{src, alt}], schema?, outline?: [..], links?: [{url, anchor}], by, model, at }

CREATE OR REPLACE FUNCTION site_fixes_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A new audit closes open fixes it no longer finds (only the app's own audit, never a member).
  IF OLD.status = 'proposed' AND NEW.status = 'done' AND NEW.done_by = 'system:audit' AND current_user <> 'ordix_member' THEN RETURN NEW; END IF;
  IF NOT ((OLD.status = 'proposed' AND NEW.status IN ('approved','rejected')) OR (OLD.status = 'approved' AND NEW.status = 'done') OR OLD.status = NEW.status) THEN
    RAISE EXCEPTION 'A fix goes from proposed to approved or rejected, and from approved to done' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.check_key, NEW.title, NEW.detail, NEW.suggestion, NEW.target_url, NEW.client_id) IS DISTINCT FROM (OLD.check_key, OLD.title, OLD.detail, OLD.suggestion, OLD.target_url, OLD.client_id) THEN
    RAISE EXCEPTION 'A queued fix can''t be edited' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.ai IS DISTINCT FROM OLD.ai AND (OLD.status <> 'proposed' OR NEW.status <> 'proposed') THEN
    RAISE EXCEPTION 'The AI can only write fixes that are waiting for a decision' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TABLE site_fix_settings (
  client_id     uuid PRIMARY KEY,
  agency_id     uuid NOT NULL REFERENCES agencies(id),
  ai_drafts     boolean NOT NULL DEFAULT false,                -- write fixes with AI after every audit
  auto_approve  text[] NOT NULL DEFAULT '{}' CHECK (auto_approve <@ ARRAY['title_long','title_short','title_missing','desc_long','desc_missing','img_alt','canonical_missing','robots_missing']),
  updated_by    text NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER site_fix_settings_audit AFTER INSERT OR UPDATE ON site_fix_settings FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER site_fix_settings_no_delete BEFORE DELETE ON site_fix_settings FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Every AI run: who, which AI, how many pages and fixes, tokens used (append-only).
CREATE TABLE site_fix_ai_runs (
  id             bigserial PRIMARY KEY,
  agency_id      uuid NOT NULL REFERENCES agencies(id),
  client_id      uuid NOT NULL REFERENCES clients(id),
  at             timestamptz NOT NULL DEFAULT now(),
  run_by         text NOT NULL,
  provider       text,
  model          text,
  pages          int NOT NULL DEFAULT 0,
  fixes          int NOT NULL DEFAULT 0,
  input_tokens   int NOT NULL DEFAULT 0,
  output_tokens  int NOT NULL DEFAULT 0,
  error          text
);
CREATE INDEX site_fix_ai_runs_client ON site_fix_ai_runs (client_id, at DESC);
CREATE TRIGGER site_fix_ai_runs_append_only BEFORE UPDATE OR DELETE ON site_fix_ai_runs FOR EACH ROW EXECUTE FUNCTION forbid_change();
-- Members read neither table directly; the app reads them for people with Site health view.
