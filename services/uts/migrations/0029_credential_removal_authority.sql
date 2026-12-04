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
  legacy_class text CHECK (legacy_class IN ('passkey', 'sso')),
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

CREATE FUNCTION uts.has_qualifying_sso_method(p_connection_id uuid, p_email text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM uts.sso_connections AS connection
    JOIN uts.sso_domains AS domain ON domain.org_id = connection.org_id
    WHERE connection.id = p_connection_id AND connection.status = 'active' AND domain.status = 'verified'
      AND domain.domain = split_part(p_email, '@', 2)
  )
$$;

CREATE FUNCTION uts.import_account(
  p_environment text, p_workload text, p_app_user_id text, p_primary_email text,
  p_status uts.account_status, p_identities jsonb, p_sso_authority jsonb, p_passkeys jsonb,
  p_rp_id text, p_source_version bigint
) RETURNS TABLE (outcome text, error text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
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
      fence.source_version > p_source_version OR (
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
  IF NOT exists_already AND NOT deleted AND EXISTS (
    SELECT 1 FROM uts.credential_removal_fences AS fence
    WHERE fence.subject = p_app_user_id AND (
      (jsonb_array_length(p_identities) = 0 AND jsonb_array_length(p_passkeys) = 0)
      OR (fence.legacy_class = 'passkey' AND jsonb_array_length(p_passkeys) = 0)
      OR (fence.legacy_class = 'sso' AND (
        jsonb_array_length(p_passkeys) = 0 OR uts.sso_required_for(p_primary_email)
      ) AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_identities) AS identity
        JOIN uts.sso_connections AS connection ON connection.workos_connection_id = identity ->> 'workos_connection_id'
        WHERE identity ->> 'provider' = 'workos'
          AND uts.has_qualifying_sso_method(connection.id, coalesce(identity ->> 'verified_email', p_primary_email))
      ))
    )
  ) THEN
    outcome := 'refused';
    error := CASE WHEN EXISTS (
      SELECT 1 FROM uts.subject_tombstones AS tombstone
      WHERE tombstone.subject = p_app_user_id AND tombstone.source_version > p_source_version
    ) THEN 'stale' ELSE 'credential_recovery_required' END;
    RETURN NEXT;
    RETURN;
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

-- The guarded importer and organization sync use the same exact-domain lock. The caller
-- holds the subject lock through the import; callers cannot opt out of the guard in the body.
CREATE FUNCTION uts.import_sso_authority_matches(p_primary_email text, p_identities jsonb, p_sso_authority jsonb)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  required_org uuid;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(uts.sso_domain_lock_key(split_part(p_primary_email, '@', 2)));
  SELECT domain.org_id INTO required_org
  FROM uts.sso_domains AS domain
  JOIN uts.org_sso_policies AS policy ON policy.org_id = domain.org_id
  WHERE domain.domain = split_part(p_primary_email, '@', 2) AND domain.status = 'verified'
    AND policy.enforcement = 'required';
  RETURN required_org IS NULL OR (
    (p_sso_authority ->> 'app_organization_id')::uuid IS NOT DISTINCT FROM required_org AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_identities) AS identity
      WHERE identity ->> 'provider' = 'workos'
        AND identity ->> 'workos_connection_id' = p_sso_authority ->> 'workos_connection_id'
    )
  );
END
$$;

CREATE FUNCTION uts.import_account_guarded(
  p_environment text, p_workload text, p_app_user_id text, p_primary_email text,
  p_status uts.account_status, p_identities jsonb, p_sso_authority jsonb, p_passkeys jsonb,
  p_rp_id text, p_source_version bigint
) RETURNS TABLE (outcome text, error text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM uts.lock_subject(p_app_user_id);
  IF NOT EXISTS (SELECT 1 FROM uts.accounts AS account WHERE account.id = p_app_user_id)
    AND NOT EXISTS (
      SELECT 1 FROM uts.subject_tombstones AS tombstone
      WHERE tombstone.subject = p_app_user_id AND tombstone.reason = 'account_deleted'
    ) AND NOT uts.import_sso_authority_matches(p_primary_email, p_identities, p_sso_authority)
  THEN
    RETURN QUERY SELECT 'refused'::text, 'sso_authority_mismatch'::text;
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM uts.import_account(p_environment, p_workload, p_app_user_id,
    p_primary_email, p_status, p_identities, p_sso_authority, p_passkeys, p_rp_id, p_source_version);
END
$$;

-- Known callbacks keep the same account row lock as credential removal through session insert.
-- After a wait the method must still be the exact row observed, not a replacement or a fallback.
CREATE OR REPLACE FUNCTION uts.sign_in_with_method(
  p_environment text, p_provider uts.sign_in_provider, p_subject text, p_email text,
  p_email_proven boolean, p_sso_connection_id uuid, p_method uts.auth_method,
  p_session_token_hash bytea, p_user_agent text, p_client_ip inet, p_asn integer, p_country text,
  p_city text, p_new_account_id text,
  OUT outcome text, OUT session_id uuid, OUT session_account text,
  OUT account_created boolean, OUT method_linked boolean
) LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  located record;
  known record;
  settled record;
  attributes jsonb := jsonb_build_object('method', p_method, 'provider', p_provider);
BEGIN
  account_created := false;
  method_linked := false;
  SELECT method.id, method.account_id INTO located
  FROM uts.sign_in_methods AS method
  WHERE method.provider = p_provider AND method.provider_subject = p_subject;
  IF FOUND THEN
    PERFORM 1 FROM uts.accounts AS account WHERE account.id = located.account_id FOR NO KEY UPDATE;
    SELECT method.last_used_at, account.status, account.primary_email INTO known
    FROM uts.sign_in_methods AS method JOIN uts.accounts AS account ON account.id = method.account_id
    WHERE method.id = located.id AND method.account_id = located.account_id
      AND method.provider = p_provider AND method.provider_subject = p_subject;
    IF NOT FOUND THEN
      outcome := 'link_required';
      RETURN;
    END IF;
    IF known.status <> 'active' THEN
      PERFORM uts.audit_account_refusal(p_environment, located.account_id,
        'ai.kilo.uts.sign_in.denied', 3002, 1, attributes, 'account_blocked');
      outcome := 'account_blocked';
      RETURN;
    END IF;
    IF p_provider <> 'workos' AND uts.sso_required_for(known.primary_email) THEN
      PERFORM uts.audit_account_refusal(p_environment, located.account_id,
        'ai.kilo.uts.sign_in.denied', 3002, 1, attributes, 'sso_required');
      outcome := 'sso_required';
      RETURN;
    END IF;
    IF known.last_used_at IS NULL OR known.last_used_at < now() - interval '1 hour' THEN
      UPDATE uts.sign_in_methods AS method SET last_used_at = now() WHERE method.id = located.id;
    END IF;
    session_account := located.account_id;
  ELSE
    SELECT * INTO settled FROM uts.settle_new_method(p_environment, p_provider, p_subject,
      p_email, p_email_proven, p_sso_connection_id, p_new_account_id);
    IF settled.outcome <> 'ok' THEN
      outcome := settled.outcome;
      RETURN;
    END IF;
    session_account := settled.settled_account;
    account_created := settled.account_created;
    method_linked := settled.method_linked;
  END IF;
  session_id := uts.open_browser_session(p_environment, session_account, p_session_token_hash, p_method,
    jsonb_build_object('provider', p_provider, 'accountCreated', account_created, 'methodLinked', method_linked),
    p_user_agent, p_client_ip, p_asn, p_country, p_city);
  outcome := 'signed_in';
END
$$;

-- Sign-in and step-up take the same account-before-passkey order as removal. A passkey
-- that disappeared while waiting cannot update its counter or authorize a session.
CREATE OR REPLACE FUNCTION uts.use_passkey(
  p_passkey_id uuid, p_account_id text, p_previous_count bigint,
  p_new_count bigint, p_backed_up boolean
) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  owner_account text;
  updated_account text;
BEGIN
  SELECT passkey.account_id INTO owner_account FROM uts.passkey_credentials AS passkey
  WHERE passkey.id = p_passkey_id AND (p_account_id IS NULL OR passkey.account_id = p_account_id);
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM uts.accounts AS account WHERE account.id = owner_account FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE uts.passkey_credentials AS passkey
  SET sign_count = p_new_count, backed_up = p_backed_up AND passkey.backup_eligible, last_used_at = now()
  WHERE passkey.id = p_passkey_id AND passkey.account_id = owner_account AND passkey.sign_count = p_previous_count
  RETURNING passkey.account_id INTO updated_account;
  RETURN updated_account;
END
$$;

CREATE FUNCTION uts.has_usable_sign_in_method(p_subject text, p_email text) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  requires_sso boolean := uts.sso_required_for(p_email);
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM uts.sign_in_methods AS method
    LEFT JOIN uts.sso_connections AS connection ON connection.id = method.sso_connection_id
    WHERE method.account_id = p_subject AND (
      (method.provider <> 'workos' AND NOT requires_sso) OR (
        method.provider = 'workos' AND connection.status = 'active' AND EXISTS (
          SELECT 1 FROM uts.sso_domains AS domain
          WHERE domain.org_id = connection.org_id AND domain.status = 'verified'
            AND domain.domain = split_part(coalesce(method.verified_email, p_email), '@', 2)
        )
      )
    )
  ) OR (NOT requires_sso AND EXISTS (
    SELECT 1 FROM uts.passkey_credentials AS key WHERE key.account_id = p_subject
  ));
END
$$;

CREATE FUNCTION uts.contain_credential_recovery(p_subject text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE uts.accounts SET status = 'blocked', blocked_at = coalesce(blocked_at, now()),
    credential_recovery_required = true, updated_at = now() WHERE id = p_subject;
  PERFORM uts.block_in_feed(p_subject, interval '70 minutes');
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
  strongest_class_lost text;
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
    PERFORM pg_advisory_xact_lock_shared(uts.sso_domain_lock_key(split_part(holder.primary_email, '@', 2)));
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
    END IF;
    IF holder.credential_import_version IS NOT NULL THEN
      -- The snapshot can already omit the exact old key if it followed the Web unlink.
      -- A newer import protects its keys from deletion, not a weaker proof class from containment.
      IF notice_method = 'passkey' AND NOT EXISTS (
        SELECT 1 FROM uts.passkey_credentials AS key WHERE key.account_id = p_subject
      ) THEN
        strongest_class_lost := 'passkey';
      ELSIF notice_method = 'workos' AND (
        uts.sso_required_for(holder.primary_email) OR NOT EXISTS (
          SELECT 1 FROM uts.passkey_credentials AS key WHERE key.account_id = p_subject
        )
      ) AND NOT EXISTS (
        SELECT 1 FROM uts.sign_in_methods AS method WHERE method.account_id = p_subject AND method.provider = 'workos'
          AND uts.has_qualifying_sso_method(method.sso_connection_id, coalesce(method.verified_email, holder.primary_email))
      ) THEN
        strongest_class_lost := 'sso';
      END IF;
      quarantine := NOT holder.credential_recovery_required AND (
        strongest_class_lost IS NOT NULL OR NOT uts.has_usable_sign_in_method(p_subject, holder.primary_email)
      );
    END IF;
  END IF;

  INSERT INTO uts.credential_removal_fences AS fence (subject, target_ref, effective_ref, source_version, legacy_class)
  VALUES (p_subject, target_ref_value, effective_ref_value, p_source_version,
    CASE WHEN outcome = 'no_subject' THEN CASE notice_method WHEN 'passkey' THEN 'passkey' WHEN 'workos' THEN 'sso' END END)
  ON CONFLICT (subject, target_ref) DO UPDATE SET
    source_version = greatest(fence.source_version, EXCLUDED.source_version),
    effective_ref = coalesce(EXCLUDED.effective_ref, fence.effective_ref),
    legacy_class = coalesce(fence.legacy_class, EXCLUDED.legacy_class);

  IF removed OR quarantine THEN
    PERFORM uts.revoke_everything_of(p_subject, 'credential_change', interval '70 minutes');
    outcome := 'applied';
  END IF;
  IF quarantine THEN
    PERFORM uts.contain_credential_recovery(p_subject);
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
        'removed', removed, 'recoveryRequired', quarantine, 'strongestClassLost', strongest_class_lost,
        'downgradeAssurance', 'not_attested')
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

-- A primary-email move retires old email methods. Revoke the sessions that used them in the
-- same transaction, even if an exact credential-removal event arrives later and finds no row.
ALTER FUNCTION uts.sync_primary_email(text, uuid, text, text, text, text, bigint)
  RENAME TO sync_primary_email_rows;
REVOKE EXECUTE ON FUNCTION uts.sync_primary_email_rows(text, uuid, text, text, text, text, bigint) FROM uts_app;

CREATE FUNCTION uts.sync_primary_email(
  p_environment text, p_operation_id uuid, p_subject text, p_primary_email text,
  p_actor text, p_workload text, p_source_version bigint, p_revoke_email_access boolean DEFAULT false
) RETURNS TABLE (outcome text, error text, feed_entries jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  old_email text;
  receipt_feed_entries jsonb;
  email_lock text;
  removes_method boolean;
  recovery_required boolean;
  ended integer;
  ended_grants integer := 0;
  ended_families integer := 0;
  denied_codes integer := 0;
  removed_codes integer := 0;
  item record;
BEGIN
  PERFORM uts.require_inputs('uts.sync_primary_email',
    num_nulls(p_environment, p_operation_id, p_subject, p_primary_email, p_actor, p_workload, p_source_version) = 0);
  PERFORM uts.lock_subject(p_subject);
  feed_entries := uts.repeated_operation(p_operation_id, 'email_sync', p_subject);
  IF feed_entries IS NOT NULL THEN
    SELECT stored.credential_recovery_required INTO recovery_required
    FROM uts.subject_operations AS stored WHERE stored.operation_id = p_operation_id;
    outcome := CASE WHEN recovery_required THEN 'refused' ELSE 'already_applied' END;
    error := CASE WHEN recovery_required THEN 'credential_recovery_required' END;
    RETURN NEXT;
    RETURN;
  END IF;
  -- A committed operation retains its receipt across a flag change. The flag only gates
  -- the effects of a new operation, never publication of a revocation that already committed.
  IF p_revoke_email_access IS NOT TRUE THEN
    RETURN QUERY SELECT result.outcome, result.error, '[]'::jsonb
    FROM uts.sync_primary_email_rows(p_environment, p_operation_id, p_subject, p_primary_email,
      p_actor, p_workload, p_source_version) AS result;
    RETURN;
  END IF;
  feed_entries := '[]';
  SELECT account.primary_email INTO old_email FROM uts.accounts AS account WHERE account.id = p_subject;
  IF old_email IS NOT NULL AND old_email <> p_primary_email THEN
    -- Lock both addresses before the account, in a common order for concurrent moves, and
    -- before looking for an old email method that implicit sign-in settlement could add.
    FOR email_lock IN SELECT email FROM unnest(ARRAY[old_email, p_primary_email]) AS item(email) ORDER BY email LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended('uts.primary_email:' || email_lock, 0));
    END LOOP;
    PERFORM 1 FROM uts.accounts AS account WHERE account.id = p_subject FOR UPDATE;
    SELECT EXISTS (
      SELECT 1 FROM uts.sign_in_methods AS method WHERE method.account_id = p_subject
        AND method.provider = 'email' AND method.provider_subject <> p_primary_email
    ) INTO removes_method;
  END IF;
  SELECT result.outcome, result.error INTO outcome, error
  FROM uts.sync_primary_email_rows(p_environment, p_operation_id, p_subject, p_primary_email,
    p_actor, p_workload, p_source_version) AS result;
  IF outcome = 'applied' AND removes_method THEN
    recovery_required := NOT uts.has_usable_sign_in_method(p_subject, p_primary_email);
    IF recovery_required THEN
      PERFORM uts.revoke_everything_of(p_subject, 'scim_mailbox_move', interval '70 minutes');
      PERFORM uts.contain_credential_recovery(p_subject);
      outcome := 'refused';
      error := 'credential_recovery_required';
    ELSE
      WITH revoked AS (
        UPDATE uts.browser_sessions AS session
        SET status = 'revoked', revoked_at = now(), revoke_reason = 'scim_mailbox_move'
        WHERE session.account_id = p_subject AND session.status = 'active'
          AND session.amr && ARRAY['email_link', 'email_code']::uts.auth_method[]
        RETURNING session.id
      ), fed AS (
        INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
        SELECT 'session', revoked.id::text, now() + interval '20 minutes' FROM revoked
        ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING
      )
      SELECT count(*)::integer INTO ended FROM revoked;
      FOR item IN
        SELECT credential.id FROM uts.refresh_grants AS credential
        JOIN uts.device_sessions AS session ON session.id = credential.device_session_id
        WHERE credential.account_id = p_subject AND credential.status = 'active'
          AND session.amr && ARRAY['email_link', 'email_code']::uts.auth_method[]
        ORDER BY credential.parent_grant_id NULLS FIRST, credential.id
      LOOP
        IF uts.end_grant('first_party', item.id, 'scim_mailbox_move') IS NOT NULL THEN
          ended_grants := ended_grants + 1;
        END IF;
      END LOOP;
      UPDATE uts.device_sessions AS session
      SET status = 'revoked', revoked_at = now(), revoke_reason = 'scim_mailbox_move'
      WHERE session.account_id = p_subject AND session.status = 'active'
        AND session.amr && ARRAY['email_link', 'email_code']::uts.auth_method[];
      FOR item IN
        SELECT family.id FROM uts.third_party_grant_families AS family
        WHERE family.account_id = p_subject AND family.status = 'active'
          AND family.amr && ARRAY['email_link', 'email_code']::uts.auth_method[]
      LOOP
        IF uts.end_grant('third_party', item.id, 'scim_mailbox_move') IS NOT NULL THEN
          ended_families := ended_families + 1;
        END IF;
      END LOOP;
      UPDATE uts.device_codes AS code
      SET status = 'denied', denied_at = now(), approved_at = NULL, gate_pass_id = NULL,
        auth_time = NULL, amr = NULL
      WHERE code.account_id = p_subject AND code.status = 'approved'
        AND code.amr && ARRAY['email_link', 'email_code']::uts.auth_method[];
      GET DIAGNOSTICS denied_codes = ROW_COUNT;
      DELETE FROM uts.authorization_codes AS code
      WHERE code.account_id = p_subject AND code.status = 'issued'
        AND code.amr && ARRAY['email_link', 'email_code']::uts.auth_method[];
      GET DIAGNOSTICS removed_codes = ROW_COUNT;
    END IF;
    receipt_feed_entries := uts.feed_entries_of_statement();
    feed_entries := receipt_feed_entries;
    UPDATE uts.subject_operations AS stored SET feed_entries = receipt_feed_entries,
      credential_recovery_required = recovery_required WHERE stored.operation_id = p_operation_id;
    PERFORM uts.write_workload_audit_event(p_environment, 'ai.kilo.uts.primary_email.sessions_revoked',
      3002, 2, p_subject, p_workload, jsonb_build_object('operationId', p_operation_id,
        'endedEmailSessions', ended, 'endedEmailDeviceGrants', ended_grants,
        'endedEmailThirdPartyFamilies', ended_families, 'deniedEmailDeviceCodes', denied_codes,
        'removedEmailAuthorizationCodes', removed_codes,
        'recoveryRequired', recovery_required));
  END IF;
  RETURN NEXT;
END
$$;

GRANT EXECUTE ON FUNCTION
  uts.import_account(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint),
  uts.import_account_guarded(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint),
  uts.sync_primary_email(text, uuid, text, text, text, text, bigint, boolean),
  uts.sync_credential_removal(text, uuid, text, jsonb, text, text, bigint),
  uts.sync_sso_organization(text, uuid, uuid, text, text[], text[], uts.sso_enforcement, text, text, bigint),
  uts.apply_subject_operation(text, uuid, uts.subject_operation, text, text, text, text, bigint)
TO uts_app;

-- The approval transaction follows the account → browser session → device code order.
-- Do not let an already-observed old email browser session approve a device after the
-- mailbox move's revocation sweep. Pending device codes have no subject until approval.
ALTER FUNCTION uts.decide_device_code(text, bytea, bytea, inet, boolean, boolean)
  RENAME TO decide_device_code_rows;
REVOKE EXECUTE ON FUNCTION uts.decide_device_code_rows(text, bytea, bytea, inet, boolean, boolean)
  FROM uts_app;

CREATE FUNCTION uts.decide_device_code(
  p_environment text, p_user_code_hash bytea, p_session_token_hash bytea,
  p_client_ip inet, p_typed boolean, p_approve boolean
) RETURNS TABLE (outcome text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  initially_live record;
  last_revocation uts.revoke_reason;
BEGIN
  PERFORM uts.require_inputs('uts.decide_device_code',
    num_nulls(p_environment, p_user_code_hash, p_session_token_hash, p_typed, p_approve) = 0);
  SELECT * INTO initially_live FROM uts.live_browser_session(p_session_token_hash);
  IF FOUND THEN
    PERFORM 1 FROM uts.accounts AS account WHERE account.id = initially_live.account_id FOR NO KEY UPDATE;
    SELECT session.revoke_reason INTO last_revocation
    FROM uts.browser_sessions AS session WHERE session.id = initially_live.id FOR NO KEY UPDATE;
    IF NOT EXISTS (SELECT 1 FROM uts.live_browser_session(p_session_token_hash) AS live
      WHERE live.id = initially_live.id AND live.account_id = initially_live.account_id) THEN
      IF p_approve AND last_revocation = 'scim_mailbox_move'
        AND initially_live.amr && ARRAY['email_link', 'email_code']::uts.auth_method[] THEN
        UPDATE uts.device_codes AS code
        SET status = 'denied', account_id = initially_live.account_id, denied_at = now()
        WHERE code.user_code_hash = p_user_code_hash AND code.status = 'pending' AND code.expires_at > now();
      END IF;
      RETURN QUERY SELECT 'no_session'::text;
      RETURN;
    END IF;
  END IF;
  RETURN QUERY SELECT result.outcome FROM uts.decide_device_code_rows(p_environment, p_user_code_hash,
    p_session_token_hash, p_client_ip, p_typed, p_approve) AS result;
END
$$;

GRANT EXECUTE ON FUNCTION uts.decide_device_code(text, bytea, bytea, inet, boolean, boolean) TO uts_app;
