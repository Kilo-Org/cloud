SET LOCAL ROLE uts_owner;

-- The account import carries at most the measured maximum (18) passkeys. Replace both attested
-- importers so an exact import of that maximum is admitted whole; the guard above the cap stays,
-- and an over-cap snapshot still refuses before any write.

CREATE OR REPLACE FUNCTION uts.import_account_attested(
  p_environment text, p_workload text, p_app_user_id text, p_primary_email text,
  p_status uts.account_status, p_identities jsonb, p_sso_authority jsonb, p_passkeys jsonb,
  p_rp_id text, p_source_version bigint, p_enforce_sso_policy boolean,
  p_additional_providers text[], p_replay_mode text
) RETURNS TABLE (outcome text, error text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  mailbox boolean := p_replay_mode = 'exact_active_mailbox';
  current_account record;
  requested_fingerprint bytea;
BEGIN
  PERFORM uts.require_inputs('uts.import_account_attested',
    coalesce(p_workload = 'web' AND p_enforce_sso_policy IS NOT NULL
      AND p_replay_mode IN ('exact_active_import', 'exact_active_mailbox'), false)
    AND CASE WHEN jsonb_typeof(p_identities) = 'array' AND jsonb_typeof(p_passkeys) = 'array' THEN
      jsonb_array_length(p_identities) <= 32 AND jsonb_array_length(p_passkeys) <= 18 AND (
        (mailbox AND jsonb_array_length(p_passkeys) > 0) OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(p_identities) AS identity
          WHERE CASE WHEN mailbox THEN identity ->> 'provider' NOT IN ('email', 'workos')
            ELSE identity ? 'legacy_provider_subject' END
        )
      )
    ELSE false END);
  PERFORM uts.lock_subject(p_app_user_id);

  IF mailbox THEN
    -- The mailbox attestation stands in for a provider mailbox proof; a snapshot that itself
    -- claims a mailbox sign-in method must never reach the importer or mint the marker.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_identities) AS identity WHERE identity ->> 'provider' = 'email'
    ) THEN
      RETURN QUERY SELECT 'refused'::text, 'unverified_primary_email'::text;
      RETURN;
    END IF;
    requested_fingerprint := sha256(convert_to('guided-mailbox-import:' || p_app_user_id || ':' || p_primary_email, 'UTF8'));
    IF p_sso_authority IS NOT NULL OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_identities) AS identity WHERE identity ->> 'provider' = 'workos'
    ) OR NOT uts.import_sso_authority_matches(p_primary_email, p_identities, NULL) THEN
      RETURN QUERY SELECT 'refused'::text, 'sso_authority_mismatch'::text;
      RETURN;
    END IF;
    IF p_status <> 'active' OR EXISTS (
      SELECT 1 FROM uts.pending_mailbox_moves AS pending WHERE pending.subject = p_app_user_id
    ) THEN
      RETURN QUERY SELECT 'refused'::text, 'stale'::text;
      RETURN;
    END IF;
  END IF;

  BEGIN
    IF p_additional_providers IS NOT NULL THEN
      SELECT result.outcome, result.error INTO STRICT outcome, error
      FROM uts.import_bulk_account(p_environment, p_workload, p_app_user_id,
        p_primary_email, p_status, p_identities, p_sso_authority, p_passkeys, p_rp_id,
        p_source_version, p_additional_providers) AS result;
      -- This exact refusal is after the bulk provider checks and advisory locks. Supply the
      -- fresh Web code proof instead of a provider mailbox, without synthesizing a credential.
      IF mailbox AND outcome = 'refused' AND error = 'unverified_primary_email' THEN
        IF NOT uts.bulk_import_ready(p_environment, false) THEN
          RETURN QUERY SELECT 'not_ready'::text, NULL::text;
          RETURN;
        END IF;
        SELECT result.outcome, result.error INTO STRICT outcome, error
        FROM uts.import_account_guarded(p_environment, p_workload, p_app_user_id,
          p_primary_email, p_status, p_identities, p_sso_authority, p_passkeys, p_rp_id, p_source_version) AS result;
      END IF;
    ELSIF p_enforce_sso_policy OR mailbox THEN
      SELECT result.outcome, result.error INTO STRICT outcome, error
      FROM uts.import_account_guarded(p_environment, p_workload, p_app_user_id,
        p_primary_email, p_status, p_identities, p_sso_authority, p_passkeys, p_rp_id, p_source_version) AS result;
    ELSE
      SELECT result.outcome, result.error INTO STRICT outcome, error
      FROM uts.import_account(p_environment, p_workload, p_app_user_id,
        p_primary_email, p_status, p_identities, p_sso_authority, p_passkeys, p_rp_id, p_source_version) AS result;
    END IF;
    IF p_additional_providers IS NOT NULL AND outcome IN ('imported', 'already_imported')
      AND NOT uts.bulk_import_ready(p_environment, false) THEN
      RAISE EXCEPTION 'Web authority readiness expired during guided import' USING ERRCODE = 'PBR01';
    END IF;
    IF mailbox AND outcome = 'imported' THEN
      INSERT INTO uts.guided_mailbox_import_proofs (account_id, mailbox_fingerprint, email_version)
      SELECT account.id, requested_fingerprint, account.email_version FROM uts.accounts AS account
      WHERE account.id = p_app_user_id AND account.status = 'active' AND account.imported_at IS NOT NULL
        AND account.primary_email = p_primary_email;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Guided mailbox account not active' USING ERRCODE = 'PBR02';
      END IF;
      outcome := 'imported_mailbox';
    END IF;
  EXCEPTION
    WHEN SQLSTATE 'PBR01' THEN
      outcome := 'not_ready';
      error := NULL;
    WHEN SQLSTATE 'PBR02' THEN
      outcome := 'refused';
      error := 'stale';
  END;

  IF outcome <> 'already_imported' THEN
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT account.primary_email, account.email_version INTO current_account
  FROM uts.accounts AS account
  WHERE account.id = p_app_user_id AND account.status = 'active' AND account.imported_at IS NOT NULL
  FOR UPDATE OF account;
  IF NOT FOUND OR p_status <> 'active' THEN
    RETURN QUERY SELECT 'refused'::text, 'stale'::text;
    RETURN;
  END IF;
  -- The row lock can wait behind a holder that never took the subject lock, so bulk
  -- freshness observed before the wait no longer proves the authority is live now.
  IF p_additional_providers IS NOT NULL AND NOT uts.bulk_import_ready(p_environment, false) THEN
    RETURN QUERY SELECT 'not_ready'::text, NULL::text;
    RETURN;
  END IF;
  IF p_source_version < current_account.email_version THEN
    RETURN QUERY SELECT 'refused'::text, 'stale'::text;
    RETURN;
  END IF;

  IF mailbox THEN
    IF current_account.primary_email <> p_primary_email OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_identities) AS identity
      WHERE NOT EXISTS (
        SELECT 1 FROM uts.sign_in_methods AS method
        WHERE method.account_id = p_app_user_id
          AND method.provider = (identity ->> 'provider')::uts.sign_in_provider
          AND method.provider_subject = identity ->> 'provider_subject'
          AND method.legacy_credential_ref = uts.identity_credential_ref(method.provider,
            coalesce(identity ->> 'legacy_provider_subject', identity ->> 'provider_subject'))
      )
    ) OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_passkeys) AS passkey
      WHERE NOT EXISTS (
        SELECT 1 FROM uts.passkey_credentials AS credential
        WHERE credential.account_id = p_app_user_id AND credential.imported_at IS NOT NULL
          AND credential.credential_id = uts.base64url_decode(passkey ->> 'credential_id')
          AND credential.public_key = uts.base64url_decode(passkey ->> 'public_key')
          AND credential.user_handle = uts.base64url_decode(passkey ->> 'user_handle')
          AND credential.rp_id = p_rp_id
      )
    ) THEN
      RETURN QUERY SELECT 'refused'::text, 'stale'::text;
      RETURN;
    END IF;
    IF EXISTS (
      SELECT 1 FROM uts.credential_removal_fences AS fence
      WHERE fence.subject = p_app_user_id AND fence.source_version >= current_account.email_version
        AND uts.identity_credential_ref('email', p_primary_email) IN (fence.target_ref, fence.effective_ref)
    ) THEN
      RETURN QUERY SELECT 'refused'::text, 'unverified_primary_email'::text;
      RETURN;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM uts.guided_mailbox_import_proofs AS proof
      WHERE proof.account_id = p_app_user_id AND proof.email_version = current_account.email_version
        AND proof.mailbox_fingerprint = requested_fingerprint
    ) AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_identities) AS identity
      JOIN uts.sign_in_methods AS method ON method.provider = (identity ->> 'provider')::uts.sign_in_provider
        AND method.provider_subject = identity ->> 'provider_subject'
      WHERE method.account_id = p_app_user_id AND method.verified_email = p_primary_email
    ) THEN
      RETURN QUERY SELECT 'refused'::text, 'unverified_primary_email'::text;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'replayed_mailbox'::text, NULL::text;
    RETURN;
  END IF;

  -- The importer already locked the requested domain. Locking a different current domain
  -- here could deadlock against the sorted exclusive domain locks of an SSO policy sync,
  -- so a cross-domain snapshot attests nothing instead of taking a second domain lock.
  IF split_part(current_account.primary_email, '@', 2) <> split_part(p_primary_email, '@', 2) THEN
    RETURN QUERY SELECT 'refused'::text, 'stale'::text;
    RETURN;
  END IF;

  IF NOT uts.import_sso_authority_matches(current_account.primary_email, p_identities, p_sso_authority)
    OR (p_sso_authority IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_identities) AS identity WHERE identity ->> 'provider' = 'workos'
    )) OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_identities) AS identity
      WHERE identity ->> 'provider' = 'workos' AND NOT EXISTS (
        SELECT 1 FROM uts.sign_in_methods AS method
        JOIN uts.sso_connections AS connection ON connection.id = method.sso_connection_id
        JOIN uts.org_memberships AS membership
          ON membership.org_id = connection.org_id AND membership.account_id = method.account_id
        WHERE method.account_id = p_app_user_id AND method.provider = 'workos'
          AND method.provider_subject = identity ->> 'provider_subject'
          AND membership.status = 'active'
          AND connection.org_id = (p_sso_authority ->> 'app_organization_id')::uuid
          AND connection.workos_connection_id = p_sso_authority ->> 'workos_connection_id'
          AND connection.workos_connection_id = identity ->> 'workos_connection_id'
          AND connection.workos_connection_id = uts.guided_sso_connection(connection.org_id,
            p_sso_authority ->> 'workos_organization_id', split_part(current_account.primary_email, '@', 2))
      )
    ) THEN
    RETURN QUERY SELECT 'refused'::text, 'sso_authority_mismatch'::text;
    RETURN;
  END IF;

  RETURN QUERY SELECT 'replayed_exact'::text, NULL::text;
END
$$;

GRANT EXECUTE ON FUNCTION
  uts.import_account_attested(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint, boolean, text[], text)
TO uts_app;

CREATE OR REPLACE FUNCTION uts.import_portable_account_attested(
  p_environment text, p_workload text, p_app_user_id text, p_primary_email text,
  p_status uts.account_status, p_identities jsonb, p_sso_authority jsonb, p_passkeys jsonb,
  p_rp_id text, p_source_version bigint, p_additional_providers text[]
) RETURNS TABLE (outcome text, error text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  current_account record;
BEGIN
  PERFORM uts.require_inputs('uts.import_portable_account_attested',
    coalesce(p_workload = 'web' AND p_status = 'active', false)
    AND CASE WHEN jsonb_typeof(p_identities) = 'array' AND jsonb_typeof(p_passkeys) = 'array' THEN
      jsonb_array_length(p_identities) BETWEEN 1 AND 32 AND jsonb_array_length(p_passkeys) <= 18
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_identities) AS identity WHERE identity ? 'legacy_provider_subject'
      )
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_identities) AS identity
        WHERE identity ->> 'verified_email' = p_primary_email
      )
    ELSE false END);
  PERFORM uts.lock_subject(p_app_user_id);
  BEGIN
    IF p_additional_providers IS NULL THEN
      SELECT result.outcome, result.error INTO STRICT outcome, error
      FROM uts.import_account_guarded(p_environment, p_workload, p_app_user_id, p_primary_email,
        p_status, p_identities, p_sso_authority, p_passkeys, p_rp_id, p_source_version) AS result;
    ELSE
      SELECT result.outcome, result.error INTO STRICT outcome, error
      FROM uts.import_bulk_account(p_environment, p_workload, p_app_user_id, p_primary_email,
        p_status, p_identities, p_sso_authority, p_passkeys, p_rp_id, p_source_version, p_additional_providers) AS result;
      IF outcome = 'imported' AND NOT uts.bulk_import_ready(p_environment, false) THEN
        RAISE EXCEPTION 'Web authority readiness expired during portable import' USING ERRCODE = 'PBR01';
      END IF;
    END IF;
    IF outcome = 'imported' AND NOT EXISTS (
      SELECT 1 FROM uts.accounts AS account WHERE account.id = p_app_user_id
        AND account.status = 'active' AND account.imported_at IS NOT NULL
        AND account.primary_email = p_primary_email
    ) THEN
      RAISE EXCEPTION 'Portable account is not active' USING ERRCODE = 'PBR02';
    END IF;
  EXCEPTION
    WHEN SQLSTATE 'PBR01' THEN
      outcome := 'not_ready';
      error := NULL;
    WHEN SQLSTATE 'PBR02' THEN
      outcome := 'refused';
      error := 'stale';
  END;
  IF outcome <> 'already_imported' THEN
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT account.email_version, account.status_version INTO current_account
  FROM uts.accounts AS account
  WHERE account.id = p_app_user_id AND account.status = 'active' AND account.imported_at IS NOT NULL
    AND account.primary_email = p_primary_email
  FOR UPDATE OF account;
  IF NOT FOUND OR p_source_version < greatest(current_account.email_version, current_account.status_version)
    OR EXISTS (SELECT 1 FROM uts.pending_mailbox_moves WHERE subject = p_app_user_id)
  THEN
    RETURN QUERY SELECT 'refused'::text, 'stale'::text;
    RETURN;
  END IF;
  IF p_additional_providers IS NOT NULL AND NOT uts.bulk_import_ready(p_environment, false) THEN
    RETURN QUERY SELECT 'not_ready'::text, NULL::text;
    RETURN;
  END IF;
  IF NOT uts.import_sso_authority_matches(p_primary_email, p_identities, p_sso_authority)
    OR (p_sso_authority IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_identities) AS identity WHERE identity ->> 'provider' = 'workos'
    )) OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_identities) AS identity
      WHERE identity ->> 'provider' = 'workos' AND NOT EXISTS (
        SELECT 1 FROM uts.sign_in_methods AS method
        JOIN uts.sso_connections AS connection ON connection.id = method.sso_connection_id
        JOIN uts.org_memberships AS membership
          ON membership.org_id = connection.org_id AND membership.account_id = method.account_id
        WHERE method.account_id = p_app_user_id AND method.provider = 'workos'
          AND method.provider_subject = identity ->> 'provider_subject'
          AND membership.status = 'active'
          AND membership.role = (p_sso_authority ->> 'role')::uts.org_role
          AND connection.org_id = (p_sso_authority ->> 'app_organization_id')::uuid
          AND connection.workos_connection_id = identity ->> 'workos_connection_id'
          AND connection.workos_connection_id = p_sso_authority ->> 'workos_connection_id'
          AND connection.workos_connection_id = uts.guided_sso_connection(connection.org_id,
            p_sso_authority ->> 'workos_organization_id', split_part(p_primary_email, '@', 2))
      )
    ) THEN
    RETURN QUERY SELECT 'refused'::text, 'sso_authority_mismatch'::text;
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_identities) AS identity WHERE NOT EXISTS (
      SELECT 1 FROM uts.sign_in_methods AS method
      WHERE method.account_id = p_app_user_id
        AND method.provider = (identity ->> 'provider')::uts.sign_in_provider
        AND method.provider_subject = identity ->> 'provider_subject'
        AND method.verified_email IS NOT DISTINCT FROM identity ->> 'verified_email'
        AND method.legacy_credential_ref = uts.identity_credential_ref(method.provider, identity ->> 'provider_subject')
    )
  ) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_passkeys) AS passkey WHERE NOT EXISTS (
      SELECT 1 FROM uts.passkey_credentials AS credential
      WHERE credential.account_id = p_app_user_id AND credential.imported_at IS NOT NULL
        AND credential.credential_id = uts.base64url_decode(passkey ->> 'credential_id')
        AND credential.public_key = uts.base64url_decode(passkey ->> 'public_key')
        AND credential.user_handle = uts.base64url_decode(passkey ->> 'user_handle')
        AND credential.rp_id = p_rp_id
    )
  ) THEN
    RETURN QUERY SELECT 'refused'::text, 'stale'::text;
    RETURN;
  END IF;
  RETURN QUERY SELECT 'replayed_exact'::text, NULL::text;
END
$$;

REVOKE ALL ON FUNCTION uts.import_portable_account_attested(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.import_portable_account_attested(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint, text[]) TO uts_app;
