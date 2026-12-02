SET LOCAL ROLE uts_owner;

ALTER TABLE uts.guided_provider_attempts
  ADD COLUMN import_account_id uts.account_id,
  ADD COLUMN import_web_flow_id uuid,
  ADD COLUMN import_legacy_provider_subject text,
  ADD CONSTRAINT guided_import_binding_complete CHECK (
    num_nulls(import_account_id, import_web_flow_id, import_legacy_provider_subject) IN (0, 3)
  );

CREATE FUNCTION uts.begin_bound_guided_provider_attempt(
  p_environment text, p_intent_id uuid, p_provider uts.sign_in_provider, p_registration text,
  p_launch_hash bytea, p_expires_at timestamptz, p_app_org uuid, p_workos_org text, p_flow_id uuid,
  p_account_id uts.account_id, p_web_flow_id uuid, p_legacy_provider_subject text
) RETURNS TABLE (created boolean, workos_connection_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM uts.require_inputs('uts.begin_bound_guided_provider_attempt',
    num_nulls(p_account_id, p_web_flow_id, p_legacy_provider_subject) = 0
    AND p_account_id NOT LIKE 'uts\_%' ESCAPE '\'
    AND char_length(p_legacy_provider_subject) BETWEEN 1 AND 512);

  SELECT result.created, result.workos_connection_id INTO STRICT created, workos_connection_id
  FROM uts.begin_guided_provider_attempt(p_environment, p_intent_id, p_provider, p_registration,
    p_launch_hash, p_expires_at, p_app_org, p_workos_org, p_flow_id) AS result;
  IF created THEN
    UPDATE uts.guided_provider_attempts AS attempt
    SET import_account_id = p_account_id, import_web_flow_id = p_web_flow_id,
      import_legacy_provider_subject = p_legacy_provider_subject
    WHERE attempt.environment = p_environment AND attempt.intent_id = p_intent_id;
  END IF;
  RETURN NEXT;
END
$$;

CREATE FUNCTION uts.import_bound_guided_account(
  p_environment text, p_workload text, p_app_user_id text, p_primary_email text,
  p_status uts.account_status, p_identities jsonb, p_sso_authority jsonb, p_passkeys jsonb,
  p_rp_id text, p_source_version bigint, p_enforce_sso_policy boolean,
  p_additional_providers text[], p_replay_mode text, p_evidence jsonb
) RETURNS TABLE (outcome text, error text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  web_flow_id uuid := (p_evidence ->> 'web_flow_id')::uuid;
  refs jsonb := p_evidence -> 'attempts';
  ref record;
  attempt uts.guided_provider_attempts%ROWTYPE;
  earliest_expiry timestamptz := 'infinity';
  primary_domain text := split_part(p_primary_email, '@', 2);
BEGIN
  PERFORM uts.require_inputs('uts.import_bound_guided_account',
    coalesce(p_workload = 'web' AND web_flow_id IS NOT NULL
      AND p_replay_mode IN ('exact_active_import', 'exact_active_mailbox'), false)
    AND CASE WHEN jsonb_typeof(refs) = 'array' AND jsonb_typeof(p_identities) = 'array' THEN
      jsonb_array_length(refs) BETWEEN 1 AND 32 AND jsonb_array_length(p_identities) <= 32
    ELSE false END);
  PERFORM uts.lock_subject(p_app_user_id);
  IF p_additional_providers IS NOT NULL AND NOT uts.bulk_import_ready(p_environment, false) THEN
    RETURN QUERY SELECT 'not_ready'::text, NULL::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_to_recordset(refs) AS proof(intent_id uuid, provider text, legacy_provider_subject text)
    GROUP BY proof.intent_id HAVING count(*) > 1
  ) OR EXISTS (
    SELECT 1 FROM jsonb_to_recordset(refs) AS proof(provider text, legacy_provider_subject text)
    GROUP BY proof.provider, proof.legacy_provider_subject HAVING count(*) > 1
  ) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_identities) AS identity
    WHERE identity ? 'legacy_provider_subject' AND NOT identity ? 'continuity' AND NOT EXISTS (
      SELECT 1 FROM jsonb_to_recordset(refs) AS proof(provider text, legacy_provider_subject text)
      WHERE proof.provider = identity ->> 'provider'
        AND proof.legacy_provider_subject = identity ->> 'legacy_provider_subject'
    )
  ) THEN
    RETURN QUERY SELECT 'refused'::text, 'provider_continuity_mismatch'::text;
    RETURN;
  END IF;

  -- Hold both the domain policy and the attempt through the canonical import, expiry check and
  -- replay check. A claim is not interchangeable across accounts, browser flows, or old aliases.
  PERFORM pg_advisory_xact_lock_shared(uts.sso_domain_lock_key(primary_domain));
  FOR ref IN
    SELECT proof.*, identity ->> 'provider_subject' AS subject,
      identity ->> 'verified_email' AS verified_email,
      identity ->> 'workos_connection_id' AS workos_connection_id
    FROM jsonb_to_recordset(refs) AS proof(
      intent_id uuid, provider text, legacy_provider_subject text, registration text, issuer text
    )
    LEFT JOIN LATERAL (
      SELECT value AS identity FROM jsonb_array_elements(p_identities)
      WHERE value ->> 'provider' = proof.provider
        AND value ->> 'legacy_provider_subject' = proof.legacy_provider_subject
    ) AS matched ON true
    ORDER BY proof.intent_id
  LOOP
    SELECT stored.* INTO attempt
    FROM uts.guided_provider_attempts AS stored
    WHERE stored.environment = p_environment AND stored.intent_id = ref.intent_id
    FOR SHARE OF stored;
    IF NOT FOUND OR ref.subject IS NULL OR ref.verified_email IS NOT NULL
      OR attempt.claimed_at IS NULL OR attempt.settled_at IS NULL
      OR attempt.expires_at <= clock_timestamp()
      OR attempt.import_account_id IS DISTINCT FROM p_app_user_id
      OR attempt.import_web_flow_id IS DISTINCT FROM web_flow_id
      OR attempt.import_legacy_provider_subject IS DISTINCT FROM ref.legacy_provider_subject
      OR attempt.provider::text IS DISTINCT FROM ref.provider
      OR attempt.registration IS DISTINCT FROM ref.registration
      OR attempt.issuer IS DISTINCT FROM ref.issuer
      OR attempt.subject IS DISTINCT FROM ref.subject THEN
      RETURN QUERY SELECT 'refused'::text, 'provider_continuity_mismatch'::text;
      RETURN;
    END IF;
    IF attempt.provider = 'workos' AND (
      attempt.app_organization_id IS DISTINCT FROM (p_sso_authority ->> 'app_organization_id')::uuid
      OR attempt.workos_organization_id IS DISTINCT FROM p_sso_authority ->> 'workos_organization_id'
      OR attempt.workos_connection_id IS DISTINCT FROM p_sso_authority ->> 'workos_connection_id'
      OR attempt.workos_connection_id IS DISTINCT FROM ref.workos_connection_id
      OR attempt.sso_verified_domain IS DISTINCT FROM primary_domain
      OR attempt.workos_connection_id IS DISTINCT FROM uts.guided_sso_connection(
        attempt.app_organization_id, attempt.workos_organization_id, primary_domain
      )
    ) THEN
      RETURN QUERY SELECT 'refused'::text, 'sso_authority_mismatch'::text;
      RETURN;
    END IF;
    earliest_expiry := least(earliest_expiry, attempt.expires_at);
  END LOOP;

  BEGIN
    SELECT result.outcome, result.error INTO STRICT outcome, error
    FROM uts.import_account_attested(p_environment, p_workload, p_app_user_id, p_primary_email,
      p_status, p_identities, p_sso_authority, p_passkeys, p_rp_id, p_source_version,
      p_enforce_sso_policy, p_additional_providers, p_replay_mode) AS result;
    IF outcome IN ('imported', 'imported_mailbox', 'replayed_exact', 'replayed_mailbox') THEN
      -- Losing the HTTP response leaves the same binding reusable until its original expiry,
      -- but a replay is not proof of a replacement that is no longer on the account.
      IF EXISTS (
        SELECT 1 FROM jsonb_to_recordset(refs) AS proof(intent_id uuid, legacy_provider_subject text)
        JOIN uts.guided_provider_attempts AS stored
          ON stored.environment = p_environment AND stored.intent_id = proof.intent_id
        WHERE NOT EXISTS (
          SELECT 1 FROM uts.sign_in_methods AS method
          WHERE method.account_id = p_app_user_id AND method.provider = stored.provider
            AND method.provider_subject = stored.subject
            AND method.legacy_credential_ref = uts.identity_credential_ref(
              stored.provider, proof.legacy_provider_subject
            )
        )
      ) THEN
        RAISE EXCEPTION 'Guided import would not attest the exact replacement' USING ERRCODE = 'PBR03';
      END IF;
      IF earliest_expiry <= clock_timestamp() THEN
        RAISE EXCEPTION 'Guided attempt expired during import' USING ERRCODE = 'PBR03';
      END IF;
    END IF;
  EXCEPTION WHEN SQLSTATE 'PBR03' THEN
    outcome := 'refused';
    error := 'provider_continuity_mismatch';
  END;
  RETURN NEXT;
END
$$;

CREATE OR REPLACE FUNCTION uts.maintain_guided_attempts() RETURNS TABLE (kind text, deleted integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- A bound import holds shared locks on its attempts through commit. Skip those rows before deleting.
  WITH stale AS MATERIALIZED (
    SELECT candidate.environment, candidate.intent_id FROM uts.guided_provider_attempts AS candidate
    WHERE candidate.expires_at <= now()
    ORDER BY candidate.expires_at, candidate.environment, candidate.intent_id
    LIMIT 5000
    FOR UPDATE OF candidate SKIP LOCKED
  )
  DELETE FROM uts.guided_provider_attempts AS attempt USING stale
  WHERE attempt.environment = stale.environment AND attempt.intent_id = stale.intent_id;
  kind := 'guided_provider_attempts';
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN NEXT;

  DELETE FROM uts.guided_signin_continuations AS continuation
  WHERE continuation.flow_id IN (
    SELECT stale.flow_id FROM uts.guided_signin_continuations AS stale
    WHERE stale.expires_at <= now() ORDER BY stale.expires_at LIMIT 5000
  );
  kind := 'guided_signin_continuations';
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN NEXT;
END
$$;

GRANT EXECUTE ON FUNCTION
  uts.begin_bound_guided_provider_attempt(text, uuid, uts.sign_in_provider, text, bytea, timestamptz, uuid, text, uuid, uts.account_id, uuid, text),
  uts.import_bound_guided_account(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint, boolean, text[], text, jsonb)
TO uts_app;
