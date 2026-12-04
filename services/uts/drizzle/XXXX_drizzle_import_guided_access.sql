SET LOCAL ROLE uts_owner;

GRANT SELECT (environment, intent_id, provider, registration, launch_hash, workos_connection_id,
  workos_organization_id, app_organization_id, state_hash, flow_id, binder_hash, expires_at,
  callback_started_at, settled_at, completion_hash, subject, issuer, verified_email, sso_verified_domain,
  claimed_at),
  INSERT (environment, intent_id, provider, registration, launch_hash, expires_at,
    app_organization_id, workos_organization_id, workos_connection_id, flow_id,
    import_account_id, import_web_flow_id, import_legacy_provider_subject),
  UPDATE (state_hash, binder_hash, callback_started_at, settled_at, completion_hash, subject,
    issuer, verified_email, sso_verified_domain, claimed_at)
  ON uts.guided_provider_attempts TO uts_app;
GRANT SELECT (environment, flow_id, binder_hash, expires_at, return_to),
  INSERT (environment, flow_id, binder_hash, expires_at, return_to)
  ON uts.guided_signin_continuations TO uts_app;
GRANT SELECT (environment, intent_id, flow_id, account_id, resume_hash),
  INSERT (environment, intent_id, flow_id, account_id, resume_hash), UPDATE (resume_hash)
  ON uts.guided_resume_grants TO uts_app;

CREATE FUNCTION uts.guard_guided_resume_hash() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.resume_hash IS DISTINCT FROM OLD.resume_hash THEN
    RAISE EXCEPTION 'guided resume binding cannot be changed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION uts.guard_guided_resume_hash() FROM PUBLIC;
CREATE TRIGGER guided_resume_hash_immutable
BEFORE UPDATE OF resume_hash ON uts.guided_resume_grants
FOR EACH ROW EXECUTE FUNCTION uts.guard_guided_resume_hash();

CREATE FUNCTION uts.guard_guided_attempt_callback_progress() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (OLD.state_hash IS NOT NULL AND
      (NEW.state_hash IS DISTINCT FROM OLD.state_hash OR NEW.binder_hash IS DISTINCT FROM OLD.binder_hash))
    OR (OLD.callback_started_at IS NOT NULL AND NEW.callback_started_at IS DISTINCT FROM OLD.callback_started_at)
    OR (NEW.state_hash IS NULL) <> (NEW.binder_hash IS NULL)
    OR (NEW.callback_started_at IS NOT NULL AND NEW.state_hash IS NULL)
    OR (OLD.settled_at IS NOT NULL AND
      ROW(NEW.settled_at, NEW.completion_hash, NEW.subject, NEW.issuer, NEW.verified_email, NEW.sso_verified_domain)
      IS DISTINCT FROM
      ROW(OLD.settled_at, OLD.completion_hash, OLD.subject, OLD.issuer, OLD.verified_email, OLD.sso_verified_domain))
    OR (OLD.claimed_at IS NOT NULL AND NEW.claimed_at IS DISTINCT FROM OLD.claimed_at)
    OR (NEW.settled_at IS NOT NULL AND
      (NEW.callback_started_at IS NULL OR octet_length(NEW.completion_hash) IS DISTINCT FROM 32))
    OR (NEW.claimed_at IS NOT NULL AND (NEW.settled_at IS NULL OR NEW.subject IS NULL)) THEN
    RAISE EXCEPTION 'guided callback state cannot be reopened' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION uts.guard_guided_attempt_callback_progress() FROM PUBLIC;
CREATE TRIGGER guided_attempt_callback_progress
BEFORE UPDATE OF state_hash, binder_hash, callback_started_at, settled_at, completion_hash, subject,
  issuer, verified_email, sso_verified_domain, claimed_at ON uts.guided_provider_attempts
FOR EACH ROW EXECUTE FUNCTION uts.guard_guided_attempt_callback_progress();

GRANT SELECT (environment, fresh_until, generation), INSERT (environment, fresh_until),
  UPDATE (fresh_until, generation) ON uts.web_authority_readiness TO uts_app;
GRANT SELECT (event_id, account_id, primary_email, occurred_at) ON uts.app_account_events TO uts_app;

CREATE FUNCTION uts.guard_web_authority_readiness_progress() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.generation = 0 AND NEW.fresh_until = '-infinity' THEN RETURN NEW; END IF;
  ELSIF NEW.generation > OLD.generation AND isfinite(NEW.fresh_until)
    AND NEW.fresh_until <= clock_timestamp() + interval '15250 milliseconds' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'authority readiness generation or cutoff is invalid' USING ERRCODE = '23514';
END
$$;
REVOKE ALL ON FUNCTION uts.guard_web_authority_readiness_progress() FROM PUBLIC;
CREATE TRIGGER web_authority_readiness_progress
BEFORE INSERT OR UPDATE ON uts.web_authority_readiness
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_web_authority_readiness_progress();
