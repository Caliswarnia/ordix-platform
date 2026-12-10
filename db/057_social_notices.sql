-- Social emails (2026-12-09): people with Social approve hear about posts waiting for them, and the person who made a
-- post hears when the scheduler couldn't publish it (failed or partly published). One email per person and client per
-- run lists every post. The guard trigger clears the "notified" time when a post newly needs a notice; the minute run
-- sets it before sending, so a notice never repeats. Members can't change these columns.
ALTER TABLE social_posts ADD COLUMN approval_notified_at timestamptz DEFAULT now(), ADD COLUMN failure_notified_at timestamptz DEFAULT now();

CREATE OR REPLACE FUNCTION social_posts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  IF OLD.status IN ('published','partly_published','publishing') AND (NEW.page_id, NEW.networks, NEW.message, NEW.link_url, NEW.image_url, NEW.first_comment)
       IS DISTINCT FROM (OLD.page_id, OLD.networks, OLD.message, OLD.link_url, OLD.image_url, OLD.first_comment) THEN
    RAISE EXCEPTION 'A published post can''t be edited here; edit it on Facebook or Instagram' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.client_id <> OLD.client_id OR NEW.agency_id <> OLD.agency_id OR NEW.created_by <> OLD.created_by THEN
    RAISE EXCEPTION 'A post stays with its client' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'waiting_approval' AND OLD.status <> 'waiting_approval' THEN NEW.approval_notified_at := NULL;
  ELSIF NEW.status <> 'waiting_approval' AND OLD.status = 'waiting_approval' THEN NEW.approval_notified_at := coalesce(NEW.approval_notified_at, now());
  END IF;
  IF NEW.status IN ('failed','partly_published') AND OLD.status = 'publishing' AND current_setting('app.actor', true) = 'system:scheduler' THEN
    NEW.failure_notified_at := NULL;
  END IF;
  RETURN NEW;
END $$;
