SET LOCAL ROLE uts_owner;

-- Keep the legacy row lock without opening membership writes to the mint role.
CREATE FUNCTION uts.lock_sandbox_mint_membership(p_account_id text, p_org_id uuid)
RETURNS TABLE (status uts.membership_status, role uts.org_role)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT membership.status, membership.role
  FROM uts.org_memberships AS membership
  WHERE membership.org_id = p_org_id AND membership.account_id = p_account_id
  FOR SHARE
$$;

REVOKE ALL ON FUNCTION uts.lock_sandbox_mint_membership(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.lock_sandbox_mint_membership(text, uuid) TO uts_app;
GRANT SELECT ON uts.retired_sandbox_sessions TO uts_app;

-- Insert an immutable retirement only for the grant's own binding, or before its first issue.
CREATE FUNCTION uts.record_sandbox_retirement(p_session text, p_authorization text, p_allocation text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM uts.lock_sandbox_session(p_session);
  INSERT INTO uts.retired_sandbox_sessions (sandbox_session_id, authorization_id, allocation_id)
  SELECT p_session, p_authorization, p_allocation
  WHERE NOT EXISTS (
    SELECT 1 FROM uts.sandbox_grants AS grant_row
    WHERE grant_row.sandbox_session_id = p_session
      AND (grant_row.authorization_id <> p_authorization OR grant_row.allocation_id <> p_allocation)
  )
  ON CONFLICT (sandbox_session_id) DO NOTHING;
END
$$;

-- A retirement of an existing grant cannot commit without ending that grant.
CREATE FUNCTION uts.check_sandbox_retirement_ended() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM uts.sandbox_grants AS grant_row
    WHERE grant_row.sandbox_session_id = NEW.sandbox_session_id AND grant_row.status = 'active'
  ) THEN
    RAISE EXCEPTION 'cannot commit a retirement while its sandbox grant is active'
      USING ERRCODE = '23514', CONSTRAINT = 'sandbox_retirement_ended';
  END IF;
  RETURN NEW;
END
$$;

CREATE CONSTRAINT TRIGGER sandbox_retirement_ended
AFTER INSERT ON uts.retired_sandbox_sessions DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION uts.check_sandbox_retirement_ended();

REVOKE ALL ON FUNCTION uts.record_sandbox_retirement(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.record_sandbox_retirement(text, text, text) TO uts_app;

-- The transition must write its feed and audit row, including when invoked directly.
CREATE FUNCTION uts.end_retired_sandbox_grant(p_environment text, p_id uuid, p_ended_at timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  grant_row uts.sandbox_grants%ROWTYPE;
BEGIN
  UPDATE uts.sandbox_grants AS sandbox
  SET status = 'ended', ended_at = p_ended_at
  FROM uts.retired_sandbox_sessions AS retired
  WHERE sandbox.id = p_id AND sandbox.status = 'active'
    AND retired.sandbox_session_id = sandbox.sandbox_session_id
    AND retired.authorization_id = sandbox.authorization_id
    AND retired.allocation_id = sandbox.allocation_id
  RETURNING sandbox.* INTO grant_row;
  IF FOUND THEN
    PERFORM uts.write_system_audit_event(
      p_environment, 'ai.kilo.uts.grant.revoked', 3002, 2, grant_row.account_id,
      jsonb_build_object('grantId', grant_row.id, 'reason', 'sandbox_ended', 'org', grant_row.org_id)
    );
  END IF;
END
$$;

REVOKE ALL ON FUNCTION uts.end_retired_sandbox_grant(text, uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.end_retired_sandbox_grant(text, uuid, timestamptz) TO uts_app;
