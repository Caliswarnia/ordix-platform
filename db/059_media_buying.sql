-- Media buying (owner request 2026-12-09): spend guardrails per client and the AI media buyer's proposal queue.
--
-- Guardrails are hard limits checked in the app before any launch, resume or budget change reaches the ad platform
-- (nobody can go over them, approvers included; an approver changes the guardrail itself):
--   daily_cap         the client's total daily budget across running campaigns (active, paused-to-resume, waiting)
--   monthly_cap       the same total as a monthly run rate (daily total x 30.4)
--   max_increase_pct  how far one change may raise a campaign's daily budget
--   alert_pct         the share of a cap at which the screen and the agent warn
-- One row per client, changed in place (audited), never deleted; no row means no caps (only the per-campaign limits).
--
-- Proposals come from the AI media buyer (or Ask Ordix). They are suggestions only: nothing reaches the ad platform
-- until a person applies one, and applying runs through the same checks, approvals and guardrails as doing it by hand.
-- A proposal not acted on within 72 hours expires. Proposals are never deleted.
CREATE TABLE spend_guardrails (
  client_id        uuid PRIMARY KEY,
  agency_id        uuid NOT NULL REFERENCES agencies(id),
  daily_cap        numeric(12,2) CHECK (daily_cap IS NULL OR (daily_cap >= 1 AND daily_cap <= 1000000)),
  monthly_cap      numeric(14,2) CHECK (monthly_cap IS NULL OR (monthly_cap >= 1 AND monthly_cap <= 30000000)),
  max_increase_pct int NOT NULL DEFAULT 50 CHECK (max_increase_pct BETWEEN 1 AND 1000),
  alert_pct        int NOT NULL DEFAULT 80 CHECK (alert_pct BETWEEN 10 AND 100),
  updated_by       text NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE TRIGGER spend_guardrails_audit AFTER INSERT OR UPDATE ON spend_guardrails FOR EACH ROW EXECUTE FUNCTION audit_row_change('client_id', 'agency_id');
CREATE TRIGGER spend_guardrails_no_delete BEFORE DELETE ON spend_guardrails FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON spend_guardrails TO ordix_member;
ALTER TABLE spend_guardrails ENABLE ROW LEVEL SECURITY;
CREATE POLICY spend_guardrails_read ON spend_guardrails FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));

CREATE TABLE media_proposals (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id    uuid NOT NULL REFERENCES agencies(id),
  client_id    uuid NOT NULL,
  campaign_id  uuid REFERENCES paid_campaigns(id),
  kind         text NOT NULL CHECK (kind IN ('pause', 'resume', 'budget', 'keywords', 'note')),
  budget       numeric(12,2) CHECK (budget IS NULL OR (budget >= 1 AND budget <= 100000)),
  keywords     text[] NOT NULL DEFAULT '{}',
  title        text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  rationale    text NOT NULL DEFAULT '' CHECK (length(rationale) <= 4000),
  impact       text NOT NULL DEFAULT '' CHECK (length(impact) <= 1000),
  source       text NOT NULL CHECK (source IN ('agent', 'assistant')),
  status       text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'applied', 'waiting_approval', 'dismissed', 'expired', 'failed')),
  error        text,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL DEFAULT now() + interval '72 hours',
  decided_by   text,
  decided_at   timestamptz,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id),
  CONSTRAINT campaign_actions_name_one CHECK ((kind IN ('pause', 'resume', 'budget')) = (campaign_id IS NOT NULL)),
  CONSTRAINT budget_needs_amount CHECK ((kind = 'budget') = (budget IS NOT NULL)),
  CONSTRAINT keywords_need_list CHECK (kind <> 'keywords' OR cardinality(keywords) BETWEEN 1 AND 50)
);
CREATE INDEX media_proposals_client ON media_proposals (client_id, created_at DESC);
CREATE TRIGGER media_proposals_audit AFTER INSERT OR UPDATE ON media_proposals FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER media_proposals_no_delete BEFORE DELETE ON media_proposals FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Only the decision changes after a proposal is made.
CREATE FUNCTION media_proposals_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.agency_id, NEW.client_id, NEW.campaign_id, NEW.kind, NEW.budget, NEW.keywords, NEW.title, NEW.rationale, NEW.impact, NEW.source, NEW.created_by, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM (OLD.agency_id, OLD.client_id, OLD.campaign_id, OLD.kind, OLD.budget, OLD.keywords, OLD.title, OLD.rationale, OLD.impact, OLD.source, OLD.created_by, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'A proposal can only be applied, dismissed or expired' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('applied', 'dismissed', 'expired') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'This proposal is already %', OLD.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER media_proposals_guard BEFORE UPDATE ON media_proposals FOR EACH ROW EXECUTE FUNCTION media_proposals_guard();

GRANT SELECT ON media_proposals TO ordix_member;
ALTER TABLE media_proposals ENABLE ROW LEVEL SECURITY;
CREATE POLICY media_proposals_read ON media_proposals FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));

-- Each media buyer run (for the daily limit and token use; the model's own text is kept only as proposals).
CREATE TABLE media_agent_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id     uuid NOT NULL REFERENCES agencies(id),
  client_id     uuid NOT NULL,
  run_by        text NOT NULL,
  model         text NOT NULL,
  summary       text NOT NULL DEFAULT '' CHECK (length(summary) <= 4000),
  proposals     int NOT NULL DEFAULT 0,
  input_tokens  int NOT NULL DEFAULT 0,
  output_tokens int NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id)
);
CREATE INDEX media_agent_runs_client ON media_agent_runs (client_id, created_at DESC);
CREATE TRIGGER media_agent_runs_no_change BEFORE UPDATE OR DELETE ON media_agent_runs FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON media_agent_runs TO ordix_member;
ALTER TABLE media_agent_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY media_agent_runs_read ON media_agent_runs FOR SELECT TO ordix_member USING (can_reach_client(client_id) AND current_can('ads', 'view'));
