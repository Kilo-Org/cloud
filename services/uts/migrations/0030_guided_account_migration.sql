SET LOCAL ROLE uts_owner;

-- An empty new-account id allows only an exact existing method. This is decided inside the
-- settlement statement, reached by OAuth, WorkOS, and both email proofs, after the tier-A link
-- branch. The old path remains unchanged for callers that supply a new-account id.
ALTER FUNCTION uts.settle_new_method(text, uts.sign_in_provider, text, text, boolean, uuid, text)
  RENAME TO settle_legacy_new_method;

CREATE FUNCTION uts.settle_new_method(
  p_environment text,
  p_provider uts.sign_in_provider,
  p_subject text,
  p_email text,
  p_email_proven boolean,
  p_sso_connection_id uuid,
  p_new_account_id text,
  OUT outcome text,
  OUT settled_account text,
  OUT account_created boolean,
  OUT method_linked boolean
)
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_new_account_id = '' THEN
    outcome := 'migration_required';
    account_created := false;
    method_linked := false;
    RETURN;
  END IF;
  SELECT legacy.outcome, legacy.settled_account, legacy.account_created, legacy.method_linked
  INTO outcome, settled_account, account_created, method_linked
  FROM uts.settle_legacy_new_method(
    p_environment, p_provider, p_subject, p_email, p_email_proven, p_sso_connection_id,
    p_new_account_id
  ) AS legacy;
END
$$;

CREATE TABLE uts.guided_provider_attempts (
  environment text NOT NULL,
  intent_id uuid NOT NULL,
  provider uts.sign_in_provider NOT NULL CHECK (provider IN (
    'anaconda', 'anthropic', 'apple', 'gitlab', 'linkedin', 'openai', 'workos'
  )),
  registration text NOT NULL,
  launch_hash bytea NOT NULL UNIQUE,
  state_hash bytea UNIQUE,
  binder_hash bytea,
  expires_at timestamptz NOT NULL,
  callback_started_at timestamptz,
  settled_at timestamptz,
  subject text,
  issuer text,
  verified_email text,
  app_organization_id uuid,
  workos_organization_id text,
  workos_connection_id text,
  sso_verified_domain text,
  completion_hash bytea,
  claimed_at timestamptz,
  PRIMARY KEY (environment, intent_id),
  CHECK (
    (provider = 'workos' AND num_nulls(app_organization_id, workos_organization_id, workos_connection_id) = 0)
    OR (provider <> 'workos' AND num_nonnulls(app_organization_id, workos_organization_id, workos_connection_id) = 0)
  )
);

CREATE INDEX guided_provider_attempts_expiry_idx ON uts.guided_provider_attempts (expires_at);

CREATE TABLE uts.guided_signin_continuations (
  environment text NOT NULL,
  binder_hash bytea PRIMARY KEY,
  return_to text NOT NULL CHECK (length(return_to) <= 4096),
  expires_at timestamptz NOT NULL
);

CREATE INDEX guided_signin_continuations_expiry_idx ON uts.guided_signin_continuations (expires_at);

CREATE FUNCTION uts.save_guided_signin_continuation(p_environment text, p_hash bytea, p_return_to text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  INSERT INTO uts.guided_signin_continuations (environment, binder_hash, return_to, expires_at)
  VALUES (p_environment, p_hash, p_return_to, now() + interval '10 minutes');
$$;

CREATE FUNCTION uts.take_guided_signin_continuation(p_environment text, p_hash bytea)
RETURNS TABLE (return_to text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  DELETE FROM uts.guided_signin_continuations AS continuation
  WHERE continuation.environment = p_environment AND continuation.binder_hash = p_hash
    AND continuation.expires_at > now()
  RETURNING continuation.return_to;
$$;

CREATE FUNCTION uts.guided_sso_connection(
  p_app_org uuid, p_workos_org text, p_domain text
) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN count(*) = 1 THEN min(connection.workos_connection_id)
    FILTER (WHERE connection.workos_organization_id = p_workos_org) END
  FROM uts.sso_connections AS connection
  JOIN uts.org_sso_policies AS policy ON policy.org_id = connection.org_id
  WHERE connection.org_id = p_app_org AND connection.status = 'active'
    AND policy.enforcement IN ('required', 'optional')
    AND EXISTS (
      SELECT 1 FROM uts.sso_domains AS domain
      WHERE domain.org_id = connection.org_id AND domain.status = 'verified'
        AND (p_domain IS NULL OR domain.domain = p_domain)
    );
$$;

CREATE FUNCTION uts.begin_guided_provider_attempt(
  p_environment text, p_intent_id uuid, p_provider uts.sign_in_provider, p_registration text,
  p_launch_hash bytea, p_expires_at timestamptz,
  p_app_org uuid, p_workos_org text
) RETURNS TABLE (created boolean, workos_connection_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  WITH authority AS MATERIALIZED (
    SELECT uts.guided_sso_connection(p_app_org, p_workos_org, NULL) AS connection
  ), inserted AS (
    INSERT INTO uts.guided_provider_attempts (
      environment, intent_id, provider, registration, launch_hash, expires_at,
      app_organization_id, workos_organization_id, workos_connection_id
    )
    SELECT p_environment, p_intent_id, p_provider, p_registration, p_launch_hash, p_expires_at,
      p_app_org, p_workos_org, authority.connection
    FROM authority
    WHERE p_expires_at > now() AND p_expires_at <= now() + interval '10 minutes'
      AND (p_provider <> 'workos' OR authority.connection IS NOT NULL)
    ON CONFLICT (environment, intent_id) DO NOTHING
    RETURNING true, guided_provider_attempts.workos_connection_id
  )
  SELECT EXISTS (SELECT FROM inserted), (SELECT inserted.workos_connection_id FROM inserted);
$$;

CREATE FUNCTION uts.launch_guided_provider_attempt(
  p_environment text, p_launch_hash bytea, p_state_hash bytea, p_binder_hash bytea
) RETURNS TABLE (provider uts.sign_in_provider, registration text, workos_connection_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE uts.guided_provider_attempts AS attempt
  SET state_hash = p_state_hash, binder_hash = p_binder_hash
  WHERE attempt.environment = p_environment AND attempt.launch_hash = p_launch_hash
    AND attempt.state_hash IS NULL AND attempt.expires_at > now()
    AND (attempt.provider <> 'workos' OR attempt.workos_connection_id = uts.guided_sso_connection(
      attempt.app_organization_id, attempt.workos_organization_id, NULL
    ))
  RETURNING attempt.provider, attempt.registration, attempt.workos_connection_id;
$$;

CREATE FUNCTION uts.take_guided_provider_callback(
  p_environment text, p_provider uts.sign_in_provider, p_registration text,
  p_state_hash bytea, p_binder_hash bytea
) RETURNS TABLE (intent_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE uts.guided_provider_attempts AS attempt SET callback_started_at = now()
  WHERE attempt.environment = p_environment AND attempt.provider = p_provider
    AND attempt.registration = p_registration AND attempt.state_hash = p_state_hash
    AND attempt.binder_hash = p_binder_hash AND attempt.callback_started_at IS NULL
    AND attempt.expires_at > now()
  RETURNING attempt.intent_id;
$$;

CREATE FUNCTION uts.settle_guided_provider_callback(
  p_environment text, p_intent_id uuid, p_subject text, p_issuer text, p_email text,
  p_workos_org text, p_connection text, p_completion_hash bytea
) RETURNS TABLE (settled boolean)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  WITH accepted AS MATERIALIZED (
    SELECT attempt.intent_id, attempt.provider,
      CASE WHEN p_issuer IS NULL THEN NULL
        WHEN attempt.provider <> 'workos' THEN p_subject
        WHEN p_workos_org = attempt.workos_organization_id AND p_connection = attempt.workos_connection_id
          AND p_email IS NOT NULL AND p_connection = uts.guided_sso_connection(
            attempt.app_organization_id, p_workos_org, split_part(p_email, '@', 2)
          ) THEN p_subject
      END AS subject
    FROM uts.guided_provider_attempts AS attempt
    WHERE attempt.environment = p_environment AND attempt.intent_id = p_intent_id
  ), updated AS (
    UPDATE uts.guided_provider_attempts AS attempt
    SET settled_at = now(), subject = accepted.subject, completion_hash = p_completion_hash,
      issuer = CASE WHEN accepted.subject IS NOT NULL THEN p_issuer END,
      verified_email = CASE WHEN accepted.subject IS NOT NULL AND accepted.provider <> 'workos' THEN p_email END,
      sso_verified_domain = CASE WHEN accepted.subject IS NOT NULL AND accepted.provider = 'workos'
        THEN split_part(p_email, '@', 2) END
    FROM accepted
    WHERE attempt.environment = p_environment AND attempt.intent_id = accepted.intent_id
      AND attempt.callback_started_at IS NOT NULL AND attempt.settled_at IS NULL
      AND attempt.expires_at > now()
      AND octet_length(p_completion_hash) = 32
    RETURNING true
  )
  SELECT EXISTS (SELECT FROM updated);
$$;

CREATE FUNCTION uts.claim_guided_provider_attempt(p_environment text, p_intent_id uuid, p_completion_hash bytea)
RETURNS TABLE (
  status text, provider uts.sign_in_provider, registration text, subject text, issuer text,
  verified_email text, observed_at timestamptz, workos_connection_id text, workos_organization_id text
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  attempt uts.guided_provider_attempts%ROWTYPE;
BEGIN
  SELECT * INTO attempt FROM uts.guided_provider_attempts AS stored
  WHERE stored.environment = p_environment AND stored.intent_id = p_intent_id
  FOR UPDATE;
  IF NOT FOUND OR attempt.expires_at <= now() OR attempt.claimed_at IS NOT NULL THEN
    status := 'invalid_receipt';
  ELSIF attempt.settled_at IS NULL THEN
    status := 'pending';
  ELSIF attempt.completion_hash IS DISTINCT FROM p_completion_hash OR p_completion_hash IS NULL THEN
    status := 'invalid_receipt';
  ELSE
    UPDATE uts.guided_provider_attempts AS stored
    SET claimed_at = now(), subject = NULL, issuer = NULL, verified_email = NULL,
      sso_verified_domain = NULL, completion_hash = NULL
    WHERE stored.environment = p_environment AND stored.intent_id = p_intent_id;
    IF attempt.subject IS NULL OR (attempt.provider = 'workos' AND attempt.workos_connection_id IS DISTINCT FROM
      uts.guided_sso_connection(attempt.app_organization_id, attempt.workos_organization_id, attempt.sso_verified_domain)
    ) THEN
      status := 'denied';
    ELSE
      status := 'verified';
      provider := attempt.provider;
      registration := attempt.registration;
      subject := attempt.subject;
      issuer := attempt.issuer;
      verified_email := attempt.verified_email;
      observed_at := attempt.settled_at;
      workos_connection_id := attempt.workos_connection_id;
      workos_organization_id := attempt.workos_organization_id;
    END IF;
  END IF;
  RETURN NEXT;
END
$$;

CREATE FUNCTION uts.maintain_guided_attempts() RETURNS TABLE (kind text, deleted integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM uts.guided_provider_attempts AS attempt
  WHERE (attempt.environment, attempt.intent_id) IN (
    SELECT stale.environment, stale.intent_id FROM uts.guided_provider_attempts AS stale
    WHERE stale.expires_at <= now() ORDER BY stale.expires_at LIMIT 5000
  );
  kind := 'guided_provider_attempts';
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN NEXT;

  DELETE FROM uts.guided_signin_continuations AS continuation
  WHERE continuation.binder_hash IN (
    SELECT stale.binder_hash FROM uts.guided_signin_continuations AS stale
    WHERE stale.expires_at <= now() ORDER BY stale.expires_at LIMIT 5000
  );
  kind := 'guided_signin_continuations';
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN NEXT;
END
$$;

GRANT EXECUTE ON FUNCTION
  uts.begin_guided_provider_attempt(text, uuid, uts.sign_in_provider, text, bytea, timestamptz, uuid, text),
  uts.launch_guided_provider_attempt(text, bytea, bytea, bytea),
  uts.take_guided_provider_callback(text, uts.sign_in_provider, text, bytea, bytea),
  uts.settle_guided_provider_callback(text, uuid, text, text, text, text, text, bytea),
  uts.claim_guided_provider_attempt(text, uuid, bytea),
  uts.save_guided_signin_continuation(text, bytea, text),
  uts.take_guided_signin_continuation(text, bytea),
  uts.maintain_guided_attempts()
TO uts_app;
