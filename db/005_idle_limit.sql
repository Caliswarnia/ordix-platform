-- Owner decision 2026-12-03: sessions end after 2 hours idle (was 30 minutes). The 12-hour limit,
-- sign-in turned off, and workspace checks are unchanged.
CREATE OR REPLACE FUNCTION session_for(p_token_sha256 text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  ss sessions%ROWTYPE;
  s  person_sign_in%ROWTYPE;
  p  people%ROWTYPE;
  ws jsonb;
  cur jsonb;
BEGIN
  SELECT * INTO ss FROM sessions WHERE token_sha256 = p_token_sha256 AND ended_at IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO s FROM person_sign_in WHERE person_id = ss.person_id;
  IF NOT s.enabled OR now() > ss.expires_at OR now() > ss.last_seen_at + interval '2 hours' THEN
    UPDATE sessions SET ended_at = now() WHERE id = ss.id;
    RETURN NULL;
  END IF;
  SELECT * INTO p FROM people WHERE id = ss.person_id;
  ws := person_workspaces(p.id);
  SELECT w INTO cur FROM jsonb_array_elements(ws) w WHERE (w ->> 'membershipId')::uuid = ss.membership_id;
  UPDATE sessions SET last_seen_at = now(), membership_id = CASE WHEN cur IS NULL THEN NULL ELSE membership_id END WHERE id = ss.id;
  RETURN jsonb_build_object('personId', p.id, 'email', p.email, 'fullName', p.full_name,
    'mustChangePassword', s.must_change_password, 'workspaces', ws, 'workspace', cur);
END $$;
