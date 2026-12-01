-- Web owns the pre-cutover credential set. Remember exact negative facts even when import has
-- not happened yet. Never infer provenance on rows imported before this migration.
SET LOCAL ROLE uts_owner;

ALTER TYPE uts.subject_operation ADD VALUE 'credential_removal_sync';
ALTER TABLE uts.accounts
  ADD COLUMN credential_import_version bigint CHECK (credential_import_version BETWEEN 0 AND 9007199254740991),
  ADD COLUMN credential_recovery_required boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT credential_recovery_stays_blocked CHECK (NOT credential_recovery_required OR status = 'blocked');
ALTER TABLE uts.sign_in_methods ADD COLUMN legacy_credential_ref uts.sha256;
ALTER TABLE uts.subject_operations
  ADD COLUMN credential_target_ref uts.sha256,
  ADD COLUMN credential_recovery_required boolean NOT NULL DEFAULT false;

CREATE TABLE uts.credential_removal_fences (
  subject uts.account_id NOT NULL,
  target_ref uts.sha256 NOT NULL,
  effective_ref uts.sha256,
  source_version bigint NOT NULL CHECK (source_version BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (subject, target_ref)
);

CREATE FUNCTION uts.identity_credential_ref(p_provider uts.sign_in_provider, p_subject text)
RETURNS bytea LANGUAGE sql IMMUTABLE STRICT
SET search_path = pg_catalog, pg_temp
RETURN sha256(convert_to('identity:' || p_provider::text || ':' || p_subject, 'UTF8'));

CREATE FUNCTION uts.passkey_credential_ref(p_id bytea)
RETURNS bytea LANGUAGE sql IMMUTABLE STRICT
SET search_path = pg_catalog, pg_temp
RETURN sha256('passkey:'::bytea || p_id);

-- Serializes policy sync and import for the exact address domain, including policy changes
-- to already verified domains that need no new domain row.
CREATE FUNCTION uts.sso_domain_lock_key(p_domain text) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
RETURN hashtextextended('uts.sso_domain:' || p_domain, 0);

ALTER FUNCTION uts.sync_sso_organization(text, uuid, uuid, text, text[], text[], uts.sso_enforcement, text, text, bigint)
  RENAME TO sync_sso_organization_rows;
REVOKE EXECUTE ON FUNCTION uts.sync_sso_organization_rows(text, uuid, uuid, text, text[], text[], uts.sso_enforcement, text, text, bigint)
  FROM uts_app;

CREATE FUNCTION uts.sync_sso_organization(
  p_environment text, p_operation_id uuid, p_org_id uuid, p_workos_organization_id text,
  p_workos_connection_ids text[], p_domains text[], p_enforcement uts.sso_enforcement,
  p_actor text, p_workload text, p_source_version bigint
) RETURNS TABLE (outcome text, error text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  held_domain text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('uts.organization:' || p_org_id::text, 0));
  FOR held_domain IN
    SELECT domain FROM unnest(p_domains) AS incoming(domain)
    UNION
    SELECT domain.domain FROM uts.sso_domains AS domain
    WHERE domain.org_id = p_org_id AND domain.status = 'verified'
    ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(uts.sso_domain_lock_key(held_domain));
  END LOOP;
  RETURN QUERY SELECT * FROM uts.sync_sso_organization_rows(p_environment, p_operation_id,
    p_org_id, p_workos_organization_id, p_workos_connection_ids, p_domains, p_enforcement,
    p_actor, p_workload, p_source_version);
END
$$;

-- Keep the original import private. The wrapper runs under the same subject lock, so only
-- a snapshot that actually creates the account can stamp its immutable credential provenance.
ALTER FUNCTION uts.import_account(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint)
  RENAME TO import_account_rows;
REVOKE EXECUTE ON FUNCTION uts.import_account_rows(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint)
  FROM uts_app;

CREATE FUNCTION uts.import_account(
  p_environment text, p_workload text, p_app_user_id text, p_primary_email text,
  p_status uts.account_status, p_identities jsonb, p_sso_authority jsonb, p_passkeys jsonb,
  p_rp_id text, p_source_version bigint
) RETURNS TABLE (outcome text, error text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  required_org uuid;
  exists_already boolean;
  deleted boolean;
BEGIN
  PERFORM uts.require_inputs('uts.import_account',
    num_nulls(p_environment, p_workload, p_app_user_id, p_primary_email, p_status,
      p_identities, p_passkeys, p_rp_id, p_source_version) = 0);
  PERFORM uts.lock_subject(p_app_user_id);
  SELECT EXISTS (SELECT 1 FROM uts.accounts AS account WHERE account.id = p_app_user_id)
    INTO exists_already;
  SELECT EXISTS (
    SELECT 1 FROM uts.subject_tombstones AS tombstone
    WHERE tombstone.subject = p_app_user_id AND tombstone.reason = 'account_deleted'
  ) INTO deleted;
  IF exists_already THEN
    -- An ordinary replay is still a no-op. A transformed identity is a claim that the
    -- exact new key belongs to this same account; a different import winner proves nothing.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_identities) AS identity
      WHERE identity ? 'legacy_provider_subject' AND NOT EXISTS (
        SELECT 1 FROM uts.sign_in_methods AS method
        WHERE method.account_id = p_app_user_id
          AND method.provider = (identity ->> 'provider')::uts.sign_in_provider
          AND method.provider_subject = identity ->> 'provider_subject'
          AND method.legacy_credential_ref = uts.identity_credential_ref(
            method.provider, identity ->> 'legacy_provider_subject'
          )
      )
    ) THEN
      RETURN QUERY SELECT 'refused'::text, 'stale'::text;
      RETURN;
    END IF;
  ELSIF NOT deleted AND EXISTS (
    SELECT 1 FROM uts.credential_removal_fences AS fence
    WHERE fence.subject = p_app_user_id AND (
      fence.source_version > p_source_version OR
      (jsonb_array_length(p_identities) = 0 AND jsonb_array_length(p_passkeys) = 0) OR (
        fence.source_version = p_source_version AND (
          EXISTS (
            SELECT 1 FROM jsonb_array_elements(p_identities) AS identity
            WHERE fence.target_ref = uts.identity_credential_ref(
              (identity ->> 'provider')::uts.sign_in_provider,
              coalesce(identity ->> 'legacy_provider_subject', identity ->> 'provider_subject')
            )
          ) OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(p_passkeys) AS passkey
            WHERE fence.target_ref = uts.passkey_credential_ref(uts.base64url_decode(passkey ->> 'credential_id'))
          )
        )
      )
    )
  ) THEN
    RETURN QUERY SELECT 'refused'::text, 'stale'::text;
    RETURN;
  END IF;
  IF NOT exists_already AND NOT deleted THEN
    PERFORM pg_advisory_xact_lock_shared(uts.sso_domain_lock_key(split_part(p_primary_email, '@', 2)));
    SELECT domain.org_id INTO required_org
    FROM uts.sso_domains AS domain
    JOIN uts.org_sso_policies AS policy ON policy.org_id = domain.org_id
    WHERE domain.domain = split_part(p_primary_email, '@', 2) AND domain.status = 'verified'
      AND policy.enforcement = 'required';
    IF required_org IS NOT NULL AND (
      (p_sso_authority ->> 'app_organization_id')::uuid IS DISTINCT FROM required_org
      OR NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_identities) AS identity
        WHERE identity ->> 'provider' = 'workos'
          AND identity ->> 'workos_connection_id' = p_sso_authority ->> 'workos_connection_id'
      )
    ) THEN
      RETURN QUERY SELECT 'refused'::text, 'sso_authority_mismatch'::text;
      RETURN;
    END IF;
  END IF;

  SELECT result.outcome, result.error INTO outcome, error
  FROM uts.import_account_rows(p_environment, p_workload, p_app_user_id, p_primary_email,
    p_status, p_identities, p_sso_authority, p_passkeys, p_rp_id, p_source_version) AS result;
  IF outcome = 'imported' THEN
    UPDATE uts.accounts SET credential_import_version = p_source_version WHERE id = p_app_user_id;
    UPDATE uts.sign_in_methods AS method
    SET legacy_credential_ref = uts.identity_credential_ref(method.provider,
      coalesce(identity ->> 'legacy_provider_subject', identity ->> 'provider_subject'))
    FROM jsonb_array_elements(p_identities) AS identity
    WHERE method.account_id = p_app_user_id
      AND method.provider = (identity ->> 'provider')::uts.sign_in_provider
      AND method.provider_subject = identity ->> 'provider_subject';
  END IF;
  RETURN NEXT;
END
$$;

-- A removed OAuth or email key cannot silently reattach to the original account via mailbox
-- matching. Explicit Tier A linking is separate. The same address lock fences implicit links
-- against a removal committing on the account. Unknown-subject routing across accounts remains
-- the responsibility of migration admission, not this account-scoped fence.
ALTER FUNCTION uts.settle_new_method(text, uts.sign_in_provider, text, text, boolean, uuid, text)
  RENAME TO settle_new_method_without_removal_fence;

CREATE FUNCTION uts.settle_new_method(
  p_environment text, p_provider uts.sign_in_provider, p_subject text, p_email text,
  p_email_proven boolean, p_sso_connection_id uuid, p_new_account_id text,
  OUT outcome text, OUT settled_account text, OUT account_created boolean, OUT method_linked boolean
) LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  subject_ref bytea := uts.identity_credential_ref(p_provider, p_subject);
BEGIN
  IF p_email IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('uts.primary_email:' || p_email, 0));
    IF EXISTS (
      SELECT 1 FROM uts.accounts AS account JOIN uts.credential_removal_fences AS fence ON fence.subject = account.id
      WHERE account.primary_email = p_email AND subject_ref IN (fence.target_ref, fence.effective_ref)
    ) THEN
      outcome := 'link_required';
      account_created := false;
      method_linked := false;
      RETURN;
    END IF;
  END IF;
  SELECT result.outcome, result.settled_account, result.account_created, result.method_linked
    INTO outcome, settled_account, account_created, method_linked
  FROM uts.settle_new_method_without_removal_fence(p_environment, p_provider, p_subject,
    p_email, p_email_proven, p_sso_connection_id, p_new_account_id) AS result;
END
$$;

CREATE FUNCTION uts.sync_credential_removal(
  p_environment text, p_operation_id uuid, p_subject text, p_credential jsonb,
  p_actor text, p_workload text, p_source_version bigint
) RETURNS TABLE (outcome text, error text, feed_entries jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  provider uts.sign_in_provider;
  identity_subject text;
  credential_id_bytes bytea;
  target_ref_value bytea;
  effective_ref_value bytea;
  notice_method text;
  event_id uuid;
  holder record;
  receipt record;
  removed boolean := false;
  quarantine boolean := false;
BEGIN
  PERFORM uts.require_inputs('uts.sync_credential_removal',
    num_nulls(p_environment, p_operation_id, p_subject, p_credential, p_actor, p_workload, p_source_version) = 0
      AND length(p_subject) BETWEEN 1 AND 255 AND p_subject !~ '^uts_'
      AND p_workload = 'web' AND p_source_version BETWEEN 0 AND 9007199254740991);
  CASE p_credential ->> 'kind'
    WHEN 'identity' THEN
      provider := (p_credential ->> 'provider')::uts.sign_in_provider;
      identity_subject := p_credential ->> 'provider_subject';
      PERFORM uts.require_inputs('uts.sync_credential_removal',
        provider IS NOT NULL AND identity_subject IS NOT NULL AND length(identity_subject) BETWEEN 1 AND 512);
      target_ref_value := uts.identity_credential_ref(provider, identity_subject);
      notice_method := provider::text;
    WHEN 'passkey' THEN
      credential_id_bytes := uts.base64url_decode(p_credential ->> 'credential_id');
      PERFORM uts.require_inputs('uts.sync_credential_removal',
        credential_id_bytes IS NOT NULL AND octet_length(credential_id_bytes) BETWEEN 16 AND 1023);
      target_ref_value := uts.passkey_credential_ref(credential_id_bytes);
      notice_method := 'passkey';
    ELSE RAISE EXCEPTION 'unknown credential kind' USING ERRCODE = '22023';
  END CASE;

  PERFORM uts.lock_subject(p_subject);
  SELECT * INTO receipt FROM uts.subject_operations AS stored WHERE stored.operation_id = p_operation_id;
  IF FOUND THEN
    IF receipt.operation <> 'credential_removal_sync' OR receipt.target <> p_subject
      OR receipt.source_version <> p_source_version OR receipt.credential_target_ref IS DISTINCT FROM target_ref_value
    THEN
      RAISE EXCEPTION 'operation id names another operation' USING ERRCODE = '22023';
    END IF;
    outcome := CASE WHEN receipt.credential_recovery_required THEN 'refused' ELSE 'already_applied' END;
    error := CASE WHEN receipt.credential_recovery_required THEN 'credential_recovery_required' END;
    feed_entries := receipt.feed_entries;
    RETURN NEXT;
    RETURN;
  END IF;
  feed_entries := '[]';

  SELECT account.imported_at, account.primary_email, account.credential_import_version,
    account.credential_recovery_required INTO holder
  FROM uts.accounts AS account WHERE account.id = p_subject;
  IF NOT FOUND THEN
    outcome := 'no_subject';
    IF EXISTS (
      SELECT 1 FROM uts.subject_tombstones AS tombstone
      WHERE tombstone.subject = p_subject AND tombstone.reason = 'account_deleted'
    ) THEN
      PERFORM uts.record_operation(p_operation_id, 'credential_removal_sync', p_subject, p_source_version, '[]');
      UPDATE uts.subject_operations SET credential_target_ref = target_ref_value WHERE operation_id = p_operation_id;
      RETURN NEXT;
      RETURN;
    END IF;
  ELSE
    -- Lock order matches import: subject, then primary email. Take the row lock before revoking
    -- or evaluating the remaining methods; no Web email sync can run under this subject lock.
    PERFORM pg_advisory_xact_lock(hashtextextended('uts.primary_email:' || holder.primary_email, 0));
    PERFORM 1 FROM uts.accounts AS account WHERE account.id = p_subject FOR UPDATE;
    outcome := 'already_applied';
    IF holder.imported_at IS NOT NULL AND holder.credential_import_version IS NULL THEN
      -- An old import has no reliable identity provenance or snapshot version. Do not guess
      -- from gate_pass_id, timestamps, a matching email, or an unrelated live credential.
      quarantine := NOT holder.credential_recovery_required;
    ELSIF holder.credential_import_version <= p_source_version THEN
      IF provider IS NULL THEN
        DELETE FROM uts.passkey_credentials AS key
        WHERE key.account_id = p_subject AND key.credential_id = credential_id_bytes AND key.imported_at IS NOT NULL;
        removed := FOUND;
      ELSE
        DELETE FROM uts.sign_in_methods AS method
        WHERE method.account_id = p_subject AND method.legacy_credential_ref = target_ref_value
        RETURNING uts.identity_credential_ref(method.provider, method.provider_subject) INTO effective_ref_value;
        removed := FOUND;
      END IF;
      IF removed THEN
        -- A non-SSO method or passkey does not count while company sign-in is mandatory.
        quarantine := NOT holder.credential_recovery_required AND NOT EXISTS (
          SELECT 1 FROM uts.sign_in_methods AS method
          LEFT JOIN uts.sso_connections AS connection ON connection.id = method.sso_connection_id
          WHERE method.account_id = p_subject AND (
            (method.provider <> 'workos' AND NOT uts.sso_required_for(holder.primary_email)) OR (
              method.provider = 'workos' AND connection.status = 'active' AND EXISTS (
                SELECT 1 FROM uts.sso_domains AS domain
                WHERE domain.org_id = connection.org_id AND domain.status = 'verified'
                  AND domain.domain = split_part(coalesce(method.verified_email, holder.primary_email), '@', 2)
              )
            )
          )
        ) AND (uts.sso_required_for(holder.primary_email) OR NOT EXISTS (
          SELECT 1 FROM uts.passkey_credentials AS key WHERE key.account_id = p_subject
        ));
      END IF;
    END IF;
  END IF;

  INSERT INTO uts.credential_removal_fences AS fence (subject, target_ref, effective_ref, source_version)
  VALUES (p_subject, target_ref_value, effective_ref_value, p_source_version)
  ON CONFLICT (subject, target_ref) DO UPDATE SET
    source_version = greatest(fence.source_version, EXCLUDED.source_version),
    effective_ref = coalesce(EXCLUDED.effective_ref, fence.effective_ref);

  IF removed OR quarantine THEN
    PERFORM uts.revoke_everything_of(p_subject, 'credential_change', interval '70 minutes');
    outcome := 'applied';
  END IF;
  IF quarantine THEN
    UPDATE uts.accounts SET status = 'blocked', blocked_at = coalesce(blocked_at, now()),
      credential_recovery_required = true, updated_at = now() WHERE id = p_subject;
    PERFORM uts.block_in_feed(p_subject, interval '70 minutes');
  END IF;
  IF coalesce(holder.credential_recovery_required, false) OR quarantine THEN
    outcome := 'refused';
    error := 'credential_recovery_required';
  END IF;
  IF removed OR quarantine OR outcome = 'no_subject' THEN
    event_id := uts.write_workload_audit_event(
      p_environment, 'ai.kilo.uts.credential_removal.synced', 3001, 99, p_subject, p_workload,
      jsonb_build_object('operationId', p_operation_id, 'requestedBy', p_actor,
        'sourceVersion', p_source_version, 'method', notice_method,
        'removed', removed, 'recoveryRequired', quarantine)
    );
  END IF;
  IF removed THEN
    INSERT INTO uts.notices (account_id, kind, details, audit_event_id)
    VALUES (p_subject, 'sign_in_method_changed', jsonb_build_object('method', notice_method, 'change', 'removed'), event_id);
  END IF;
  feed_entries := uts.feed_entries_of_statement();
  PERFORM uts.record_operation(p_operation_id, 'credential_removal_sync', p_subject, p_source_version, feed_entries);
  UPDATE uts.subject_operations SET credential_target_ref = target_ref_value,
    credential_recovery_required = outcome = 'refused' WHERE operation_id = p_operation_id;
  RETURN NEXT;
END
$$;

-- The normal access-unblock operation does not attest a replacement credential. Keep the
-- separate recovery stop in force. Terminal deletion clears per-credential fences, but not the
-- existing deletion tombstone or the short-lived operation receipts.
ALTER FUNCTION uts.apply_subject_operation(text, uuid, uts.subject_operation, text, text, text, text, bigint)
  RENAME TO apply_subject_operation_rows;
REVOKE EXECUTE ON FUNCTION uts.apply_subject_operation_rows(text, uuid, uts.subject_operation, text, text, text, text, bigint)
  FROM uts_app;

CREATE FUNCTION uts.apply_subject_operation(
  p_environment text, p_operation_id uuid, p_operation uts.subject_operation, p_subject text,
  p_reason text, p_actor text, p_workload text, p_source_version bigint
) RETURNS TABLE (outcome text, error text, retry_after_seconds integer, feed_entries jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_operation = 'unblock' AND p_reason = 'access_unblock' THEN
    PERFORM uts.lock_subject(p_subject);
    IF EXISTS (SELECT 1 FROM uts.accounts WHERE id = p_subject AND credential_recovery_required) THEN
      RETURN QUERY SELECT 'refused'::text, 'credential_recovery_required'::text, NULL::integer, '[]'::jsonb;
      RETURN;
    END IF;
  END IF;
  RETURN QUERY SELECT * FROM uts.apply_subject_operation_rows(p_environment, p_operation_id, p_operation,
    p_subject, p_reason, p_actor, p_workload, p_source_version);
  IF p_operation = 'revoke' AND p_reason = 'account_deleted' THEN
    DELETE FROM uts.credential_removal_fences WHERE subject = p_subject;
  END IF;
END
$$;

GRANT EXECUTE ON FUNCTION
  uts.import_account(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint),
  uts.sync_credential_removal(text, uuid, text, jsonb, text, text, bigint),
  uts.sync_sso_organization(text, uuid, uuid, text, text[], text[], uts.sso_enforcement, text, text, bigint),
  uts.apply_subject_operation(text, uuid, uts.subject_operation, text, text, text, text, bigint)
TO uts_app;
