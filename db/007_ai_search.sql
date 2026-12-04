-- AI search visibility: buyer questions per client, monthly checks against AI answer engines through
-- their official APIs, and the competitor list shared with the Competitors module.

INSERT INTO modules (code, label, agency_only) VALUES
  ('ai',          'AI search',   false),
  ('competitors', 'Competitors', false),
  ('backlinks',   'Backlinks',   false);

-- What a client sells and where: used to write the starter questions.
CREATE TABLE client_profiles (
  client_id   uuid PRIMARY KEY,
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  industry    text NOT NULL DEFAULT '',
  services    text[] NOT NULL DEFAULT '{}',
  locations   text[] NOT NULL DEFAULT '{}',
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER client_profiles_audit AFTER INSERT OR UPDATE ON client_profiles
  FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');

CREATE TABLE ai_questions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  question    text NOT NULL CHECK (length(btrim(question)) BETWEEN 8 AND 300),
  active      boolean NOT NULL DEFAULT true,
  created_by  text NOT NULL DEFAULT coalesce(nullif(current_setting('app.actor', true), ''), 'system'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE UNIQUE INDEX ai_questions_unique ON ai_questions (client_id, lower(btrim(question)));
CREATE TRIGGER ai_questions_audit AFTER INSERT OR UPDATE ON ai_questions
  FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER ai_questions_no_delete BEFORE DELETE ON ai_questions FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Competitors: suggested by Ordix (Search Console, AI answers, search results) or added by the agency;
-- only confirmed ones count in reports.
CREATE TABLE client_competitors (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  name        text NOT NULL,
  domain      text NOT NULL CHECK (domain ~ '^[a-z0-9.-]+\.[a-z]{2,}$'),
  source      text NOT NULL CHECK (source IN ('agency','search_console','ai_search','serp')),
  status      text NOT NULL DEFAULT 'suggested' CHECK (status IN ('suggested','confirmed','rejected')),
  decided_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, domain),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER client_competitors_audit AFTER INSERT OR UPDATE ON client_competitors
  FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER client_competitors_no_delete BEFORE DELETE ON client_competitors FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Agency API keys for the answer engines (owner only); the key lives in the secret store.
CREATE TABLE agency_api_keys (
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  provider    text NOT NULL CHECK (provider IN ('openai','perplexity','gemini')),
  model       text NOT NULL,
  secret_ref  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agency_id, provider)
);
CREATE FUNCTION audit_api_key() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO audit_log (actor, agency_id, action, entity, entity_id, before, after)
  VALUES (coalesce(nullif(current_setting('app.actor', true), ''), 'system:unknown'), NEW.agency_id, lower(TG_OP), 'agency_api_keys',
          NEW.provider, CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) - 'secret_ref' END, to_jsonb(NEW) - 'secret_ref');
  RETURN NEW;
END $$;
CREATE TRIGGER agency_api_keys_audit AFTER INSERT OR UPDATE ON agency_api_keys FOR EACH ROW EXECUTE FUNCTION audit_api_key();

-- One answer per question, engine and month. Kept as recorded (append-only).
CREATE TABLE ai_checks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id     uuid NOT NULL REFERENCES agencies(id),
  client_id     uuid NOT NULL,
  question_id   uuid NOT NULL REFERENCES ai_questions(id),
  engine        text NOT NULL CHECK (engine IN ('openai','perplexity','gemini')),
  run_month     date NOT NULL CHECK (run_month = date_trunc('month', run_month)::date),
  checked_at    timestamptz NOT NULL DEFAULT now(),
  mentioned     boolean NOT NULL,
  linked        boolean NOT NULL,
  competitors   text[] NOT NULL DEFAULT '{}',
  sources       jsonb NOT NULL DEFAULT '[]',
  excerpt       text NOT NULL DEFAULT '',
  error         text,
  UNIQUE (question_id, engine, run_month),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER ai_checks_no_change BEFORE UPDATE OR DELETE ON ai_checks FOR EACH ROW EXECUTE FUNCTION forbid_change();

GRANT SELECT ON client_profiles, ai_questions, client_competitors, ai_checks TO ordix_member;
GRANT INSERT, UPDATE (industry, services, locations, updated_at) ON client_profiles TO ordix_member;
GRANT INSERT, UPDATE (question, active) ON ai_questions TO ordix_member;
GRANT INSERT, UPDATE (name, status, decided_by) ON client_competitors TO ordix_member;
GRANT SELECT (agency_id, provider, model, created_at) ON agency_api_keys TO ordix_member;
ALTER TABLE client_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_competitors ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE agency_api_keys ENABLE ROW LEVEL SECURITY;

CREATE POLICY profile_read ON client_profiles FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND (current_can('ai', 'view') OR current_can('competitors', 'view')));
CREATE POLICY profile_insert ON client_profiles FOR INSERT TO ordix_member
  WITH CHECK (can_reach_client(client_id) AND current_can('ai', 'edit'));
CREATE POLICY profile_update ON client_profiles FOR UPDATE TO ordix_member
  USING (can_reach_client(client_id) AND current_can('ai', 'edit')) WITH CHECK (can_reach_client(client_id));

CREATE POLICY question_read ON ai_questions FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND current_can('ai', 'view'));
CREATE POLICY question_insert ON ai_questions FOR INSERT TO ordix_member
  WITH CHECK (can_reach_client(client_id) AND current_can('ai', 'edit'));
CREATE POLICY question_update ON ai_questions FOR UPDATE TO ordix_member
  USING (can_reach_client(client_id) AND current_can('ai', 'edit')) WITH CHECK (can_reach_client(client_id));

CREATE POLICY check_read ON ai_checks FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND current_can('ai', 'view'));

CREATE POLICY competitor_read ON client_competitors FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND (current_can('competitors', 'view') OR current_can('ai', 'view')));
CREATE POLICY competitor_insert ON client_competitors FOR INSERT TO ordix_member
  WITH CHECK (can_reach_client(client_id) AND current_can('competitors', 'edit') AND source = 'agency');
CREATE POLICY competitor_update ON client_competitors FOR UPDATE TO ordix_member
  USING (can_reach_client(client_id) AND current_can('competitors', 'edit')) WITH CHECK (can_reach_client(client_id));

CREATE POLICY api_key_read ON agency_api_keys FOR SELECT TO ordix_member
  USING (agency_id = current_agency_id() AND current_client_id() IS NULL AND current_can('ai', 'view'));
