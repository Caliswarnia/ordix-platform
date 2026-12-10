-- Media buying rules (owner request 2026-12-09, "full execution, control spend"): conditions on a client's running
-- campaigns, checked once a day, that pause, lower or raise a budget, block wasted Google search terms, or flag a
-- campaign. Each rule either acts by itself or only queues a proposal for a person to apply.
--
-- A rule that acts is set (and switched on) only by someone with Paid media approve access or the agency owner: its
-- changes count as approved. Everything it does still goes through the spend guardrails, so a rule can never take a
-- client over its caps. A rule acts on the same campaign at most once per cooldown (default 7 days); search terms are
-- blocked once. Rules are never deleted (removing one hides it); every check that led to something is logged.
CREATE TABLE media_rules (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id     uuid NOT NULL REFERENCES agencies(id),
  client_id     uuid NOT NULL,
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  channel       text NOT NULL DEFAULT 'any' CHECK (channel IN ('any', 'meta', 'google')),
  metric        text NOT NULL CHECK (metric IN ('spend_no_conversions', 'cost_per_conversion_above', 'cost_per_conversion_below', 'cost_per_click_above', 'search_term_no_conversions')),
  threshold     numeric(12,2) NOT NULL CHECK (threshold > 0 AND threshold <= 1000000),
  action        text NOT NULL CHECK (action IN ('pause', 'lower_budget', 'raise_budget', 'block_terms', 'flag')),
  change_pct    int CHECK (change_pct IS NULL OR change_pct BETWEEN 1 AND 100),
  mode          text NOT NULL DEFAULT 'propose' CHECK (mode IN ('act', 'propose')),
  cooldown_days int NOT NULL DEFAULT 7 CHECK (cooldown_days BETWEEN 1 AND 90),
  enabled       boolean NOT NULL DEFAULT true,
  removed       boolean NOT NULL DEFAULT false,
  last_run_at   timestamptz,
  created_by    text NOT NULL,
  updated_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id),
  CONSTRAINT budget_actions_need_pct CHECK ((action IN ('lower_budget', 'raise_budget')) = (change_pct IS NOT NULL)),
  CONSTRAINT search_terms_block CHECK ((metric = 'search_term_no_conversions') = (action = 'block_terms')),
  CONSTRAINT search_terms_are_google CHECK (metric <> 'search_term_no_conversions' OR channel = 'google'),
  CONSTRAINT scaling_raises CHECK (metric <> 'cost_per_conversion_below' OR action IN ('raise_budget', 'flag')),
  CONSTRAINT raising_is_for_winners CHECK (action <> 'raise_budget' OR metric = 'cost_per_conversion_below')
);
CREATE INDEX media_rules_client ON media_rules (client_id) WHERE NOT removed;
CREATE TRIGGER media_rules_audit AFTER INSERT OR UPDATE ON media_rules FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER media_rules_no_delete BEFORE DELETE ON media_rules FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE FUNCTION media_rules_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.agency_id, NEW.client_id, NEW.created_by, NEW.created_at) IS DISTINCT FROM (OLD.agency_id, OLD.client_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'A rule stays with its client' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.removed AND NOT NEW.removed THEN RAISE EXCEPTION 'A removed rule can’t come back; add a new one' USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER media_rules_guard BEFORE UPDATE ON media_rules FOR EACH ROW EXECUTE FUNCTION media_rules_guard();
GRANT SELECT ON media_rules TO ordix_member;
ALTER TABLE media_rules ENABLE ROW LEVEL SECURITY;
CREATE POLICY media_rules_read ON media_rules FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));

-- What each check found and did: done, proposed, waiting for approval, stopped by the guardrails, or failed.
CREATE TABLE media_rule_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  client_id   uuid NOT NULL,
  rule_id     uuid NOT NULL REFERENCES media_rules(id),
  campaign_id uuid REFERENCES paid_campaigns(id),
  outcome     text NOT NULL CHECK (outcome IN ('done', 'proposed', 'waiting_approval', 'blocked', 'failed')),
  detail      text NOT NULL CHECK (length(detail) <= 2000),
  terms       text[] NOT NULL DEFAULT '{}',
  run_by      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX media_rule_runs_client ON media_rule_runs (client_id, created_at DESC);
CREATE INDEX media_rule_runs_rule ON media_rule_runs (rule_id, campaign_id, created_at DESC);
CREATE TRIGGER media_rule_runs_no_change BEFORE UPDATE OR DELETE ON media_rule_runs FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON media_rule_runs TO ordix_member;
ALTER TABLE media_rule_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY media_rule_runs_read ON media_rule_runs FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));

-- Proposals can come from a rule too.
ALTER TABLE media_proposals DROP CONSTRAINT media_proposals_source_check,
  ADD CONSTRAINT media_proposals_source_check CHECK (source IN ('agent', 'assistant', 'rule'));
