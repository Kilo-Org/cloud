SET LOCAL ROLE uts_owner;

CREATE TABLE uts.web_authority_readiness (
  environment text PRIMARY KEY CHECK (environment IN ('development', 'staging', 'production')),
  fresh_until timestamptz NOT NULL
);
REVOKE ALL ON TABLE uts.web_authority_readiness FROM uts_app;

CREATE FUNCTION uts.bulk_import_ready(p_environment text, p_heartbeat boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_heartbeat THEN
    INSERT INTO uts.web_authority_readiness AS ready (environment, fresh_until)
    VALUES (p_environment, clock_timestamp() + interval '150 seconds')
    ON CONFLICT (environment) DO UPDATE
    SET fresh_until = greatest(ready.fresh_until, EXCLUDED.fresh_until);
    RETURN true;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM uts.web_authority_readiness AS ready
    WHERE ready.environment = p_environment AND ready.fresh_until > clock_timestamp()
  );
END
$$;

CREATE FUNCTION uts.import_bulk_account(
  p_environment text, p_workload text, p_app_user_id text, p_primary_email text,
  p_status uts.account_status, p_identities jsonb, p_sso_authority jsonb, p_passkeys jsonb,
  p_rp_id text, p_source_version bigint, p_additional_providers text[]
) RETURNS TABLE (outcome text, error text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  primary_domain text := split_part(p_primary_email, '@', 2);
BEGIN
  PERFORM uts.require_inputs('uts.import_bulk_account',
    num_nulls(p_environment, p_workload, p_app_user_id, p_primary_email, p_status,
      p_identities, p_passkeys, p_rp_id, p_source_version, p_additional_providers) = 0
    AND p_workload = 'web' AND jsonb_typeof(p_identities) = 'array'
    AND p_additional_providers <@ ARRAY['apple','openai','anaconda','anthropic','linkedin','workos']::text[]);
  PERFORM uts.lock_subject(p_app_user_id);
  IF NOT uts.bulk_import_ready(p_environment, false) THEN
    RETURN QUERY SELECT 'not_ready'::text, NULL::text;
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_identities) AS method
    WHERE (method ->> 'provider') IS NULL OR NOT ((method ->> 'provider') = ANY (
      ARRAY['google','github','gitlab','discord','email']::text[] || p_additional_providers
    ))
  ) THEN
    RETURN QUERY SELECT 'refused'::text, 'unsupported_provider'::text;
    RETURN;
  END IF;
  IF p_sso_authority IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_identities) AS method
    WHERE method ->> 'provider' = 'workos'
      AND method ->> 'workos_connection_id' = p_sso_authority ->> 'workos_connection_id'
  ) THEN
    RETURN QUERY SELECT 'refused'::text, 'sso_authority_mismatch'::text;
    RETURN;
  END IF;
  -- Take the same locks as the canonical importer before checking live readiness again.
  PERFORM pg_advisory_xact_lock_shared(uts.sso_domain_lock_key(primary_domain));
  PERFORM pg_advisory_xact_lock(hashtextextended('uts.primary_email:' || p_primary_email, 0));
  IF NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_identities) AS method
    WHERE method ->> 'verified_email' = p_primary_email
  ) THEN
    IF p_sso_authority IS NULL THEN
      RETURN QUERY SELECT 'refused'::text, 'unverified_primary_email'::text;
      RETURN;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM uts.sso_connections AS connection
      JOIN uts.sso_domains AS domain ON domain.org_id = connection.org_id
      WHERE connection.status = 'active' AND domain.status = 'verified'
        AND domain.domain = primary_domain
        AND connection.org_id = (p_sso_authority ->> 'app_organization_id')::uuid
        AND connection.workos_organization_id = p_sso_authority ->> 'workos_organization_id'
        AND connection.workos_connection_id = p_sso_authority ->> 'workos_connection_id'
    ) THEN
      RETURN QUERY SELECT 'refused'::text, 'sso_authority_mismatch'::text;
      RETURN;
    END IF;
  END IF;
  IF NOT uts.bulk_import_ready(p_environment, false) THEN
    RETURN QUERY SELECT 'not_ready'::text, NULL::text;
    RETURN;
  END IF;
  BEGIN
    -- The importer can still wait on a unique key after taking its advisory locks. Keep all
    -- its writes in a subtransaction until the final heartbeat check succeeds.
    SELECT result.outcome, result.error INTO STRICT outcome, error
    FROM uts.import_account_guarded(p_environment, p_workload, p_app_user_id, p_primary_email,
      p_status, p_identities, p_sso_authority, p_passkeys, p_rp_id, p_source_version) AS result;
    IF outcome = 'imported' AND NOT uts.bulk_import_ready(p_environment, false) THEN
      RAISE EXCEPTION 'Web authority readiness expired during import' USING ERRCODE = 'PBR01';
    END IF;
  EXCEPTION WHEN SQLSTATE 'PBR01' THEN
    outcome := 'not_ready';
    error := NULL;
  END;
  RETURN NEXT;
END
$$;

GRANT EXECUTE ON FUNCTION
  uts.bulk_import_ready(text, boolean),
  uts.import_bulk_account(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint, text[])
TO uts_app;
