SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT SELECT ON uts.retired_sandbox_sessions TO uts_app;
--> statement-breakpoint

GRANT INSERT (sandbox_session_id, authorization_id, allocation_id) ON uts.retired_sandbox_sessions TO uts_app;
--> statement-breakpoint
REVOKE DELETE, UPDATE ON uts.sandbox_grants FROM uts_app;
--> statement-breakpoint
GRANT UPDATE (status, ended_at) ON uts.sandbox_grants TO uts_app;
--> statement-breakpoint
ALTER FUNCTION uts.feed_ended_sandbox_grant() SECURITY DEFINER;
--> statement-breakpoint

-- A retirement cannot take the session key of a differently bound grant.
CREATE FUNCTION uts.check_sandbox_retirement_binding() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM uts.lock_sandbox_session(NEW.sandbox_session_id);
  IF EXISTS (
    SELECT 1 FROM uts.sandbox_grants AS grant_row
    WHERE grant_row.sandbox_session_id = NEW.sandbox_session_id
      AND (grant_row.authorization_id, grant_row.allocation_id)
        IS DISTINCT FROM (NEW.authorization_id, NEW.allocation_id)
  ) THEN
    RAISE EXCEPTION 'sandbox retirement does not match the grant binding'
      USING ERRCODE = '23514', CONSTRAINT = 'sandbox_retirement_binding';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_sandbox_retirement_binding() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER sandbox_retirement_binding
BEFORE INSERT ON uts.retired_sandbox_sessions
FOR EACH ROW EXECUTE FUNCTION uts.check_sandbox_retirement_binding();
--> statement-breakpoint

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
--> statement-breakpoint

CREATE CONSTRAINT TRIGGER sandbox_retirement_ended
AFTER INSERT ON uts.retired_sandbox_sessions DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION uts.check_sandbox_retirement_ended();
--> statement-breakpoint

REVOKE ALL ON FUNCTION uts.check_sandbox_retirement_ended() FROM PUBLIC;
--> statement-breakpoint

-- Only an audited retirement can end a grant by direct app-role update.
CREATE FUNCTION uts.check_sandbox_end_audited() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.audit_events AS audit
    WHERE audit.created_at = now() AND audit.txid = pg_current_xact_id()
      AND audit.shard = ANY(ARRAY[0, 1, 2, 3, 4, 5, 6, 7]::smallint[])
      AND audit.account_id = NEW.account_id
      AND ((audit.event_type = 'ai.kilo.uts.grant.revoked'
        AND audit.event #>> '{data,attributes,grantId}' = NEW.id::text
        AND audit.event #>> '{data,attributes,reason}' = 'sandbox_ended')
        OR audit.event_type = 'ai.kilo.uts.subject.revoked')
  ) THEN
    RAISE EXCEPTION 'sandbox end must write its audit event'
      USING ERRCODE = '23514', CONSTRAINT = 'sandbox_end_audited';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_sandbox_end_audited() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sandbox_end_audited
AFTER UPDATE OF status ON uts.sandbox_grants DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status = 'ended' AND current_user <> 'uts_owner')
EXECUTE FUNCTION uts.check_sandbox_end_audited();
--> statement-breakpoint

CREATE FUNCTION uts.check_sandbox_end_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status <> 'active' OR NEW.status <> 'ended' OR NOT (
    EXISTS (SELECT 1 FROM uts.retired_sandbox_sessions AS retired
      WHERE (retired.sandbox_session_id, retired.authorization_id, retired.allocation_id)
        = (NEW.sandbox_session_id, NEW.authorization_id, NEW.allocation_id))
    OR EXISTS (SELECT 1 FROM uts.revocations
      WHERE kind = 'subject' AND subject_id = NEW.account_id AND revoked_at = now())
  ) THEN
    RAISE EXCEPTION 'sandbox grants may only transition from active to retired'
      USING ERRCODE = '23514', CONSTRAINT = 'sandbox_end_transition';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_sandbox_end_transition() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER sandbox_end_transition
BEFORE UPDATE OF status, ended_at ON uts.sandbox_grants
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND NEW IS DISTINCT FROM OLD)
EXECUTE FUNCTION uts.check_sandbox_end_transition();
--> statement-breakpoint

-- Legacy issue and direct inserts share the retirement lock.
CREATE FUNCTION uts.check_sandbox_issue_not_retired() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM uts.lock_sandbox_session(NEW.sandbox_session_id);
  IF EXISTS (SELECT 1 FROM uts.retired_sandbox_sessions WHERE sandbox_session_id = NEW.sandbox_session_id) THEN
    RAISE EXCEPTION 'sandbox session is already retired'
      USING ERRCODE = '23514', CONSTRAINT = 'sandbox_issue_not_retired';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_sandbox_issue_not_retired() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER sandbox_issue_not_retired
BEFORE INSERT ON uts.sandbox_grants
FOR EACH ROW EXECUTE FUNCTION uts.check_sandbox_issue_not_retired();
