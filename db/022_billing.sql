-- Billing for agencies through Stripe: a monthly subscription priced per active client. Agencies that existed before
-- billing (Ordix's own and the owner's affiliated agencies) are free ("comped"); new agencies get a 14-day trial.
-- When billing lapses the agency becomes read-only: nothing is deleted, people can still sign in, look and export,
-- and stop things (pause campaigns, unschedule posts, disconnect accounts), but nothing new runs or publishes.
-- Billing is enforced only while the server has Stripe set up (billing_config.enforced).

CREATE TABLE billing_config (
  singleton  boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enforced   boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO billing_config DEFAULT VALUES;

CREATE TABLE agency_billing (
  agency_id              uuid PRIMARY KEY REFERENCES agencies(id),
  plan                   text NOT NULL DEFAULT 'subscription' CHECK (plan IN ('comped', 'subscription')),
  comp_reason            text,
  trial_ends_at          timestamptz,
  stripe_customer        text UNIQUE CHECK (stripe_customer IS NULL OR stripe_customer ~ '^cus_[A-Za-z0-9]+$'),
  stripe_subscription    text UNIQUE CHECK (stripe_subscription IS NULL OR stripe_subscription ~ '^sub_[A-Za-z0-9]+$'),
  stripe_item            text CHECK (stripe_item IS NULL OR stripe_item ~ '^si_[A-Za-z0-9]+$'),
  status                 text NOT NULL DEFAULT 'none'
                         CHECK (status IN ('none', 'trialing', 'active', 'past_due', 'unpaid', 'canceled', 'incomplete', 'incomplete_expired', 'paused')),
  quantity               int CHECK (quantity IS NULL OR quantity >= 0),
  current_period_end     timestamptz,
  cancel_at_period_end   boolean NOT NULL DEFAULT false,
  grace_until            timestamptz,
  last_event_at          timestamptz,
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT comp_has_reason CHECK (plan <> 'comped' OR btrim(coalesce(comp_reason, '')) <> '')
);
CREATE TRIGGER agency_billing_audit AFTER INSERT OR UPDATE OR DELETE ON agency_billing
  FOR EACH ROW EXECUTE FUNCTION audit_row_change('agency_id', 'agency_id');
CREATE TRIGGER agency_billing_no_delete BEFORE DELETE ON agency_billing FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Agencies already here when billing arrived are the owner's own: free.
INSERT INTO agency_billing (agency_id, plan, comp_reason)
  SELECT id, 'comped', 'Existing agency when billing started' FROM agencies;

-- Every new agency starts a 14-day trial (no card needed).
CREATE FUNCTION agency_billing_start() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO agency_billing (agency_id, trial_ends_at) VALUES (NEW.id, now() + interval '14 days') ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER agencies_billing_start AFTER INSERT ON agencies FOR EACH ROW EXECUTE FUNCTION agency_billing_start();

-- Stripe events already handled (Stripe retries and may send an event twice).
CREATE TABLE stripe_events (
  id          text PRIMARY KEY CHECK (id ~ '^evt_[A-Za-z0-9]+$'),
  type        text NOT NULL,
  agency_id   uuid REFERENCES agencies(id),
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER stripe_events_no_change BEFORE UPDATE OR DELETE ON stripe_events FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- comped | trial | active | grace (a payment failed; 7 days to fix it) | lapsed
CREATE FUNCTION agency_billing_standing(p_agency uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN b.agency_id IS NULL OR b.plan = 'comped' THEN 'comped'
    WHEN b.status IN ('active', 'trialing') THEN CASE WHEN b.status = 'trialing' THEN 'trial' ELSE 'active' END
    WHEN b.status = 'past_due' AND coalesce(b.grace_until, now() + interval '1 second') > now() THEN 'grace'
    WHEN b.status IN ('none', 'incomplete') AND b.trial_ends_at > now() THEN 'trial'
    ELSE 'lapsed' END
  FROM (SELECT p_agency AS id) x LEFT JOIN agency_billing b ON b.agency_id = x.id;
$$;

-- Whether new work may run for this agency (always, while billing isn't enforced).
CREATE FUNCTION agency_may_act(p_agency uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT NOT coalesce((SELECT enforced FROM billing_config), false) OR agency_billing_standing(p_agency) <> 'lapsed';
$$;
GRANT EXECUTE ON FUNCTION agency_billing_standing(uuid), agency_may_act(uuid) TO ordix_member;

-- The owner sees their agency's billing; the Stripe ids are read by the app as the database owner.
GRANT SELECT (agency_id, plan, trial_ends_at, status, quantity, current_period_end, cancel_at_period_end, grace_until, updated_at) ON agency_billing TO ordix_member;
ALTER TABLE agency_billing ENABLE ROW LEVEL SECURITY;
CREATE POLICY agency_billing_owner ON agency_billing FOR SELECT TO ordix_member
  USING (agency_id = current_agency_id() AND coalesce((current_membership()).is_owner, false));
