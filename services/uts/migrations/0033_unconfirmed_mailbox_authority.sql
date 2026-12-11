SET LOCAL ROLE uts_owner;

-- A moved primary mailbox is an account fact, not an enrolled credential. Keep the exact
-- pending address and version even when the mailbox move beats the first import.
CREATE TABLE uts.pending_mailbox_moves (
  subject uts.account_id PRIMARY KEY,
  primary_email uts.email NOT NULL,
  source_version bigint NOT NULL CHECK (source_version BETWEEN 0 AND 9007199254740991)
);
CREATE INDEX pending_mailbox_moves_email_idx ON uts.pending_mailbox_moves (primary_email);

CREATE TABLE uts.unconfirmed_mailbox_receipts (
  operation_id uuid PRIMARY KEY,
  subject uts.account_id NOT NULL,
  effect_digest uts.sha256 NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('applied', 'already_applied', 'no_subject', 'refused')),
  mailbox_action text CHECK (mailbox_action IN ('confirm_with_existing_method', 'assisted_recovery')),
  expires_at timestamptz NOT NULL
);
CREATE INDEX unconfirmed_mailbox_receipts_subject_idx ON uts.unconfirmed_mailbox_receipts (subject);
CREATE INDEX unconfirmed_mailbox_receipts_expiry_idx ON uts.unconfirmed_mailbox_receipts (expires_at);

CREATE FUNCTION uts.clear_deleted_pending_mailbox_move() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM uts.pending_mailbox_moves WHERE subject = NEW.subject;
  DELETE FROM uts.unconfirmed_mailbox_receipts WHERE subject = NEW.subject;
  RETURN NULL;
END
$$;
CREATE TRIGGER subject_tombstones_clear_pending_mailbox_move
AFTER INSERT ON uts.subject_tombstones FOR EACH ROW WHEN (NEW.reason = 'account_deleted')
EXECUTE FUNCTION uts.clear_deleted_pending_mailbox_move();

ALTER FUNCTION uts.maintain_subject_operation_rows() RENAME TO maintain_ordinary_subject_operation_rows;
REVOKE EXECUTE ON FUNCTION uts.maintain_ordinary_subject_operation_rows() FROM uts_app;
CREATE FUNCTION uts.maintain_subject_operation_rows()
RETURNS TABLE (kind text, deleted integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN QUERY SELECT * FROM uts.maintain_ordinary_subject_operation_rows();
  DELETE FROM uts.unconfirmed_mailbox_receipts AS receipt WHERE receipt.operation_id IN (
    SELECT stale.operation_id FROM uts.unconfirmed_mailbox_receipts AS stale
    WHERE stale.expires_at < now() ORDER BY stale.expires_at LIMIT 5000
  );
  kind := 'unconfirmed_mailbox_receipts';
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN NEXT;
END
$$;
GRANT EXECUTE ON FUNCTION uts.maintain_subject_operation_rows() TO uts_app;

ALTER FUNCTION uts.settle_new_method(text, uts.sign_in_provider, text, text, boolean, uuid, text)
  RENAME TO settle_new_method_before_mailbox_confirmation;
CREATE FUNCTION uts.settle_new_method(
  p_environment text, p_provider uts.sign_in_provider, p_subject text, p_email text,
  p_email_proven boolean, p_sso_connection_id uuid, p_new_account_id text,
  OUT outcome text, OUT settled_account text, OUT account_created boolean, OUT method_linked boolean
) LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_email IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('uts.primary_email:' || p_email, 0));
    IF EXISTS (SELECT 1 FROM uts.pending_mailbox_moves AS pending WHERE pending.primary_email = p_email) THEN
      outcome := 'link_required';
      account_created := false;
      method_linked := false;
      RETURN;
    END IF;
  END IF;
  SELECT result.outcome, result.settled_account, result.account_created, result.method_linked
    INTO outcome, settled_account, account_created, method_linked
  FROM uts.settle_new_method_before_mailbox_confirmation(p_environment, p_provider, p_subject,
    p_email, p_email_proven, p_sso_connection_id, p_new_account_id) AS result;
END
$$;

ALTER FUNCTION uts.import_account_unheld(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint)
  RENAME TO import_account_before_mailbox_confirmation;
REVOKE EXECUTE ON FUNCTION uts.import_account_before_mailbox_confirmation(text, text, text, text, uts.account_status, jsonb, jsonb, jsonb, text, bigint) FROM uts_app;
CREATE FUNCTION uts.import_account_unheld(
  p_environment text, p_workload text, p_app_user_id text, p_primary_email text,
  p_status uts.account_status, p_identities jsonb, p_sso_authority jsonb, p_passkeys jsonb,
  p_rp_id text, p_source_version bigint
) RETURNS TABLE (outcome text, error text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  pending record;
BEGIN
  PERFORM uts.lock_subject(p_app_user_id);
  PERFORM pg_advisory_xact_lock_shared(uts.sso_domain_lock_key(split_part(p_primary_email, '@', 2)));
  PERFORM pg_advisory_xact_lock(hashtextextended('uts.primary_email:' || p_primary_email, 0));
  IF NOT EXISTS (
    SELECT 1 FROM uts.subject_tombstones AS tombstone WHERE tombstone.subject = p_app_user_id AND tombstone.reason = 'account_deleted'
  ) THEN
    IF EXISTS (
      SELECT 1 FROM uts.pending_mailbox_moves AS other WHERE other.primary_email = p_primary_email AND other.subject <> p_app_user_id
    ) THEN
      RETURN QUERY SELECT 'refused'::text, 'email_taken'::text;
      RETURN;
    END IF;
    SELECT * INTO pending FROM uts.pending_mailbox_moves WHERE subject = p_app_user_id;
    IF FOUND THEN
      IF pending.source_version > p_source_version OR pending.primary_email <> p_primary_email THEN
        RETURN QUERY SELECT 'refused'::text, 'stale'::text;
        RETURN;
      END IF;
      IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_identities) AS method WHERE method ->> 'provider' = 'email')
        OR (jsonb_array_length(p_identities) = 0 AND jsonb_array_length(p_passkeys) = 0)
      THEN
        RETURN QUERY SELECT 'refused'::text, 'credential_recovery_required'::text;
        RETURN;
      END IF;
    END IF;
  END IF;
  RETURN QUERY SELECT * FROM uts.import_account_before_mailbox_confirmation(p_environment, p_workload,
    p_app_user_id, p_primary_email, p_status, p_identities, p_sso_authority, p_passkeys, p_rp_id, p_source_version);
END
$$;


CREATE FUNCTION uts.sync_unconfirmed_mailbox_move_unheld(
  p_environment text, p_operation_id uuid, p_subject text, p_primary_email text,
  p_actor text, p_workload text, p_source_version bigint, p_revoke_email_access boolean
) RETURNS TABLE (outcome text, error text, feed_entries jsonb, mailbox_action text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  settled record;
  actual_email text;
  actual_version bigint;
  guards_current_mailbox boolean;
  removed_destination_method boolean;
  recovery_required boolean;
  email_amr constant uts.auth_method[] := ARRAY['email_link', 'email_code']::uts.auth_method[];
  ended integer := 0;
  ended_grants integer := 0;
  ended_families integer := 0;
  denied_codes integer := 0;
  removed_codes integer := 0;
  item record;
BEGIN
  SELECT account.primary_email, account.email_version INTO actual_email, actual_version
  FROM uts.accounts AS account WHERE account.id = p_subject;
  IF actual_version > p_source_version OR EXISTS (
    SELECT 1 FROM uts.pending_mailbox_moves AS current_move WHERE current_move.subject = p_subject
      AND current_move.source_version >= p_source_version
  ) OR (actual_version IS NULL AND EXISTS (
    SELECT 1 FROM uts.subject_tombstones AS tombstone WHERE tombstone.subject = p_subject
      AND tombstone.operation = 'email_sync' AND tombstone.source_version > p_source_version
  ) AND NOT EXISTS (
    SELECT 1 FROM uts.subject_tombstones AS tombstone WHERE tombstone.subject = p_subject
      AND tombstone.reason = 'account_deleted'
  )) THEN
    RETURN QUERY SELECT 'already_applied'::text, NULL::text, '[]'::jsonb, NULL::text;
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM uts.accounts AS account WHERE account.primary_email = p_primary_email AND account.id <> p_subject
  ) OR EXISTS (
    SELECT 1 FROM uts.sign_in_methods AS method
    WHERE method.provider = 'email' AND method.provider_subject = p_primary_email AND method.account_id <> p_subject
  ) THEN
    RETURN QUERY SELECT 'retry_later'::text, 'email_taken'::text, '[]'::jsonb, NULL::text;
    RETURN;
  END IF;
  SELECT * INTO settled FROM uts.sync_primary_email_unheld(p_environment, p_operation_id, p_subject,
    p_primary_email, p_actor, p_workload, p_source_version, p_revoke_email_access);
  outcome := settled.outcome;
  error := settled.error;
  feed_entries := settled.feed_entries;
  guards_current_mailbox := outcome = 'applied'
    OR (outcome = 'already_applied' AND actual_email IS NOT DISTINCT FROM p_primary_email)
    OR (outcome = 'refused' AND error = 'credential_recovery_required');
  IF guards_current_mailbox THEN
    -- Sync holds the account row through this transaction, including a same-address acknowledgement.
    DELETE FROM uts.sign_in_methods AS method
    WHERE method.account_id = p_subject AND method.provider = 'email' AND method.provider_subject = p_primary_email;
    removed_destination_method := FOUND;
    IF outcome <> 'refused' THEN
      recovery_required := NOT uts.has_usable_sign_in_method(p_subject, p_primary_email);
      IF recovery_required THEN
        PERFORM uts.revoke_everything_of(p_subject, 'scim_mailbox_move', interval '70 minutes');
        PERFORM uts.contain_credential_recovery(p_subject);
        outcome := 'refused';
        error := 'credential_recovery_required';
      ELSIF removed_destination_method THEN
        -- Apply the same email-auth revocation contract as the ordinary move in 0029.
        WITH revoked AS (
          UPDATE uts.browser_sessions AS session
          SET status = 'revoked', revoked_at = now(), revoke_reason = 'scim_mailbox_move'
          WHERE session.account_id = p_subject AND session.status = 'active' AND session.amr && email_amr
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
          WHERE credential.account_id = p_subject AND credential.status = 'active' AND session.amr && email_amr
          ORDER BY credential.parent_grant_id NULLS FIRST, credential.id
        LOOP
          IF uts.end_grant('first_party', item.id, 'scim_mailbox_move') IS NOT NULL THEN
            ended_grants := ended_grants + 1;
          END IF;
        END LOOP;
        UPDATE uts.device_sessions AS session
        SET status = 'revoked', revoked_at = now(), revoke_reason = 'scim_mailbox_move'
        WHERE session.account_id = p_subject AND session.status = 'active' AND session.amr && email_amr;
        FOR item IN
          SELECT family.id FROM uts.third_party_grant_families AS family
          WHERE family.account_id = p_subject AND family.status = 'active' AND family.amr && email_amr
        LOOP
          IF uts.end_grant('third_party', item.id, 'scim_mailbox_move') IS NOT NULL THEN
            ended_families := ended_families + 1;
          END IF;
        END LOOP;
        UPDATE uts.device_codes AS code
        SET status = 'denied', denied_at = now(), approved_at = NULL, gate_pass_id = NULL,
          auth_time = NULL, amr = NULL
        WHERE code.account_id = p_subject AND code.status = 'approved' AND code.amr && email_amr;
        GET DIAGNOSTICS denied_codes = ROW_COUNT;
        DELETE FROM uts.authorization_codes AS code
        WHERE code.account_id = p_subject AND code.status = 'issued' AND code.amr && email_amr;
        GET DIAGNOSTICS removed_codes = ROW_COUNT;
      END IF;
      IF recovery_required OR removed_destination_method THEN
        feed_entries := uts.feed_entries_of_statement();
        UPDATE uts.subject_operations AS operation SET feed_entries = sync_unconfirmed_mailbox_move_unheld.feed_entries,
          credential_recovery_required = recovery_required WHERE operation.operation_id = p_operation_id;
        PERFORM uts.write_workload_audit_event(p_environment, 'ai.kilo.uts.primary_email.sessions_revoked',
          3002, 2, p_subject, p_workload, jsonb_build_object('operationId', p_operation_id,
            'endedEmailSessions', ended, 'endedEmailDeviceGrants', ended_grants,
            'endedEmailThirdPartyFamilies', ended_families, 'deniedEmailDeviceCodes', denied_codes,
            'removedEmailAuthorizationCodes', removed_codes, 'recoveryRequired', recovery_required));
      END IF;
    END IF;
  END IF;
  IF guards_current_mailbox OR (outcome = 'no_subject' AND NOT EXISTS (
    SELECT 1 FROM uts.subject_tombstones AS tombstone
    WHERE tombstone.subject = p_subject AND tombstone.reason = 'account_deleted'
  )) THEN
    INSERT INTO uts.pending_mailbox_moves AS pending (subject, primary_email, source_version)
    VALUES (p_subject, p_primary_email, p_source_version)
    ON CONFLICT (subject) DO UPDATE SET primary_email = EXCLUDED.primary_email, source_version = EXCLUDED.source_version
    WHERE pending.source_version < EXCLUDED.source_version;
    mailbox_action := CASE WHEN outcome = 'refused' THEN 'assisted_recovery'
      WHEN guards_current_mailbox THEN 'confirm_with_existing_method' END;
  END IF;
  RETURN NEXT;
END
$$;

CREATE OR REPLACE FUNCTION uts.apply_authority_hold_effect(
  p_environment text, p_workload text, p_kind text, p_body jsonb, p_revoke_email_access boolean DEFAULT false
) RETURNS TABLE (outcome text, error text, retry_after_seconds integer, feed_entries jsonb)
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  subject_value text := p_body ->> 'subject';
  op uuid := (p_body ->> 'operation_id')::uuid;
  version_value bigint := (p_body ->> 'source_version')::bigint;
  actor text := p_body ->> 'actor';
  primary_address text;
  requested_address text;
  email_lock text;
  membership_org uuid;
  membership_role uts.org_role;
  unconfirmed boolean := p_kind = 'email' AND coalesce(p_body #>> '{move,kind}' = 'unconfirmed', false);
  mailbox_action_value text;
  held uts.authority_holds%ROWTYPE;
  planned uts.authority_hold_effects%ROWTYPE;
  result record;
BEGIN
  PERFORM uts.lock_subject(subject_value);
  SELECT * INTO planned FROM uts.authority_hold_effects AS effect WHERE effect.operation_id = op;
  IF FOUND THEN
    SELECT * INTO held FROM uts.authority_holds AS hold WHERE hold.intent_id = planned.intent_id;
    IF held.subject <> subject_value OR p_workload <> 'web'
      OR planned.effect_digest IS DISTINCT FROM uts.authority_effect_digest(p_kind, p_body)
      OR held.state = 'aborted'
    THEN
      RAISE EXCEPTION 'effect does not match a prepared authority batch' USING ERRCODE = '22023';
    END IF;
    IF planned.settled_result IS NOT NULL THEN
      outcome := CASE WHEN planned.settled_result ->> 'outcome' = 'applied' THEN 'already_applied'
        ELSE planned.settled_result ->> 'outcome' END;
      error := planned.settled_result ->> 'error';
      feed_entries := coalesce(planned.settled_result -> 'feed_entries', '[]');
      RETURN NEXT;
      RETURN;
    END IF;
    IF held.state <> 'prepared' OR planned.position <> held.applied_count + 1 THEN
      RAISE EXCEPTION 'authority batch effect not due' USING ERRCODE = '40001';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM uts.authority_holds AS hold WHERE hold.subject = subject_value AND hold.state = 'prepared')
    OR (p_workload = 'web' AND EXISTS (
      SELECT 1 FROM uts.authority_holds AS hold WHERE hold.subject = subject_value AND hold.state = 'committed'
    ))
  THEN
    RAISE EXCEPTION 'effect must belong to a prepared authority batch' USING ERRCODE = '40001';
  END IF;

  -- Take policy and address locks before any restore or email write, in the same order as sign-in.
  IF (p_kind = 'credential-removal' AND planned.intent_id IS NOT NULL)
    OR (p_kind = 'email' AND (unconfirmed OR uts.repeated_operation(op, 'email_sync', subject_value) IS NULL)) THEN
    SELECT account.primary_email INTO primary_address FROM uts.accounts AS account WHERE account.id = subject_value;
    IF p_kind = 'credential-removal' THEN
      PERFORM pg_advisory_xact_lock_shared(uts.sso_domain_lock_key(split_part(primary_address, '@', 2)));
    ELSE
      requested_address := p_body ->> 'primary_email';
      IF unconfirmed THEN
        PERFORM pg_advisory_xact_lock_shared(uts.sso_domain_lock_key(split_part(requested_address, '@', 2)));
      END IF;
    END IF;
    FOR email_lock IN
      SELECT DISTINCT address FROM unnest(ARRAY[primary_address, requested_address]) AS item(address)
      WHERE address IS NOT NULL ORDER BY address
    LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended('uts.primary_email:' || email_lock, 0));
    END LOOP;
    IF p_kind = 'email' AND EXISTS (
      SELECT 1 FROM uts.pending_mailbox_moves AS pending
      WHERE pending.primary_email = requested_address AND pending.subject <> subject_value
    ) THEN
      RETURN QUERY SELECT 'retry_later'::text, 'email_taken'::text, NULL::integer, '[]'::jsonb;
      RETURN;
    END IF;
  END IF;
  IF planned.intent_id IS NOT NULL THEN
    PERFORM uts.restore_held_account(subject_value, held.intent_id);
  END IF;

  CASE p_kind
    WHEN 'email' THEN
      IF planned.intent_id IS NOT NULL AND p_revoke_email_access IS NOT TRUE THEN
        RAISE EXCEPTION 'held email revocation is paused' USING ERRCODE = '40001';
      END IF;
      IF unconfirmed THEN
        SELECT * INTO result FROM uts.sync_unconfirmed_mailbox_move_unheld(p_environment, op, subject_value,
          p_body ->> 'primary_email', actor, p_workload, version_value, p_revoke_email_access);
        mailbox_action_value := result.mailbox_action;
      ELSE
        SELECT * INTO result FROM uts.sync_primary_email_unheld(p_environment, op, subject_value,
          p_body ->> 'primary_email', actor, p_workload, version_value, p_revoke_email_access);
        IF result.outcome = 'applied' AND EXISTS (
          SELECT 1 FROM uts.accounts AS account WHERE account.id = subject_value
            AND account.primary_email = requested_address AND account.email_version = version_value
        ) THEN
          DELETE FROM uts.pending_mailbox_moves AS pending WHERE pending.subject = subject_value
            AND pending.primary_email = primary_address AND pending.source_version < version_value;
        -- A receipt alone is not enough: terminally deleted subjects record one without a tombstone.
        ELSIF result.outcome = 'no_subject' AND EXISTS (
          SELECT 1 FROM uts.subject_tombstones AS tombstone
          WHERE tombstone.operation_id = op AND tombstone.subject = subject_value
            AND tombstone.operation = 'email_sync' AND tombstone.source_version = version_value
        ) AND NOT EXISTS (
          SELECT 1 FROM uts.subject_tombstones AS tombstone WHERE tombstone.subject = subject_value
            AND tombstone.operation_id <> op AND (tombstone.reason = 'account_deleted'
              OR (tombstone.operation = 'email_sync' AND tombstone.source_version >= version_value))
        ) THEN
          DELETE FROM uts.pending_mailbox_moves AS pending WHERE pending.subject = subject_value
            AND pending.primary_email <> requested_address AND pending.source_version < version_value;
        END IF;
      END IF;
      outcome := result.outcome;
      error := result.error;
      feed_entries := result.feed_entries;
    WHEN 'membership' THEN
      membership_org := (p_body ->> 'app_organization_id')::uuid;
      membership_role := (p_body ->> 'role')::uts.org_role;
      IF planned.intent_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM uts.org_memberships AS membership
        WHERE membership.org_id = membership_org AND membership.account_id = subject_value
          AND membership.event_version >= version_value
      ) THEN
        RAISE EXCEPTION 'held membership version is stale' USING ERRCODE = '40001';
      END IF;
      SELECT * INTO result FROM uts.sync_org_membership_unheld(p_environment, op, subject_value,
        membership_org, membership_role, actor, p_workload, version_value);
      IF planned.intent_id IS NOT NULL AND result.outcome <> 'no_subject' AND NOT EXISTS (
        SELECT 1 FROM uts.org_memberships AS membership
        WHERE membership.org_id = membership_org AND membership.account_id = subject_value
          AND membership.event_version = version_value
          AND ((membership_role IS NULL AND membership.status = 'removed') OR
            (membership_role IS NOT NULL AND membership.role = membership_role AND membership.status = 'active'))
      ) THEN
        RAISE EXCEPTION 'held membership did not settle at its exact version' USING ERRCODE = '40001';
      END IF;
      outcome := result.outcome;
      feed_entries := result.feed_entries;
    WHEN 'credential-removal' THEN
      SELECT * INTO result FROM uts.sync_credential_removal_unheld(p_environment, op, subject_value,
        p_body -> 'credential', actor, p_workload, version_value);
      outcome := result.outcome;
      error := result.error;
      feed_entries := result.feed_entries;
    ELSE
      SELECT * INTO result FROM uts.apply_subject_operation_unheld(p_environment, op,
        replace(p_kind, '-', '_')::uts.subject_operation, subject_value, p_body ->> 'reason', actor, p_workload, version_value);
      outcome := result.outcome;
      error := result.error;
      feed_entries := result.feed_entries;
      retry_after_seconds := result.retry_after_seconds;
  END CASE;
  feed_entries := coalesce(feed_entries, '[]');

  IF planned.intent_id IS NOT NULL THEN
    PERFORM uts.mask_held_account(subject_value, planned.intent_id);
    -- In these cases the exact negative fact was persisted, including the credential
    -- recovery refusal. A membership receipt for a missing account proves no such fact.
    IF outcome IN ('applied', 'already_applied') OR (outcome = 'no_subject' AND p_kind <> 'membership')
      OR (outcome = 'refused' AND error IN ('credential_recovery_required', 'account_deleted'))
    THEN
      UPDATE uts.authority_hold_effects AS effect SET settled_result = jsonb_build_object(
        'outcome', outcome, 'error', error, 'feed_entries', feed_entries,
        'mailbox_action', mailbox_action_value) WHERE effect.operation_id = op;
      UPDATE uts.authority_holds AS hold SET applied_count = planned.position WHERE hold.intent_id = planned.intent_id;
    END IF;
  ELSIF unconfirmed AND (outcome IN ('applied', 'already_applied', 'no_subject')
    OR (outcome = 'refused' AND error = 'credential_recovery_required')) AND NOT EXISTS (
    SELECT 1 FROM uts.subject_tombstones AS tombstone
    WHERE tombstone.subject = subject_value AND tombstone.reason = 'account_deleted'
  ) THEN
    IF NOT EXISTS (SELECT 1 FROM uts.subject_operations AS operation WHERE operation.operation_id = op) THEN
      PERFORM uts.record_operation(op, 'email_sync', subject_value, version_value, feed_entries);
    END IF;
    INSERT INTO uts.unconfirmed_mailbox_receipts (operation_id, subject, effect_digest, outcome, mailbox_action, expires_at)
    SELECT op, subject_value, uts.authority_effect_digest(p_kind, p_body), outcome, mailbox_action_value, operation.expires_at
    FROM uts.subject_operations AS operation WHERE operation.operation_id = op;
  END IF;
  RETURN NEXT;
END
$$;

-- Only this Web authority entry point carries the explicit unconfirmed move into its exact hold digest.
CREATE FUNCTION uts.sync_unconfirmed_mailbox_move(
  p_environment text, p_operation_id uuid, p_subject text, p_primary_email text,
  p_actor text, p_workload text, p_source_version bigint, p_revoke_email_access boolean
) RETURNS TABLE (outcome text, error text, feed_entries jsonb, mailbox_action text, mailbox_move text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  body jsonb := jsonb_build_object('operation_id', p_operation_id, 'subject', p_subject,
    'primary_email', p_primary_email, 'actor', p_actor, 'source_version', p_source_version,
    'move', jsonb_build_object('kind', 'unconfirmed'));
  digest_value bytea := uts.authority_effect_digest('email', body);
  receipt uts.unconfirmed_mailbox_receipts%ROWTYPE;
  held_result jsonb;
BEGIN
  PERFORM uts.require_inputs('uts.sync_unconfirmed_mailbox_move',
    p_workload = 'web' AND p_operation_id IS NOT NULL AND p_subject IS NOT NULL AND p_subject !~ '^uts_');
  PERFORM uts.lock_subject(p_subject);
  SELECT * INTO receipt FROM uts.unconfirmed_mailbox_receipts AS stored WHERE stored.operation_id = p_operation_id;
  IF FOUND THEN
    IF receipt.subject <> p_subject OR receipt.effect_digest IS DISTINCT FROM digest_value THEN
      RAISE EXCEPTION 'operation id does not name this unconfirmed mailbox move' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY SELECT CASE receipt.outcome WHEN 'applied' THEN 'already_applied' ELSE receipt.outcome END,
      CASE WHEN receipt.outcome = 'refused' THEN 'credential_recovery_required' END,
      coalesce(uts.repeated_operation(p_operation_id, 'email_sync', p_subject), '[]'),
      receipt.mailbox_action, 'unconfirmed'::text;
    RETURN;
  END IF;
  SELECT effect.settled_result INTO held_result
  FROM uts.authority_hold_effects AS effect
  JOIN uts.authority_holds AS hold ON hold.intent_id = effect.intent_id
  WHERE effect.operation_id = p_operation_id AND effect.effect_digest = digest_value
    AND hold.subject = p_subject AND hold.state <> 'aborted';
  IF p_revoke_email_access IS NOT TRUE AND held_result IS NULL THEN
    RAISE EXCEPTION 'unconfirmed mailbox moves are paused' USING ERRCODE = '40001';
  END IF;
  IF held_result IS NULL AND EXISTS (
    SELECT 1 FROM uts.subject_operations AS operation WHERE operation.operation_id = p_operation_id
  ) THEN
    RAISE EXCEPTION 'operation id does not name this unconfirmed mailbox move' USING ERRCODE = '22023';
  END IF;
  SELECT effect.outcome, effect.error, effect.feed_entries INTO outcome, error, feed_entries
  FROM uts.apply_authority_hold_effect(p_environment, p_workload, 'email',
    body, p_revoke_email_access) AS effect;
  SELECT effect.settled_result ->> 'mailbox_action' INTO mailbox_action
  FROM uts.authority_hold_effects AS effect WHERE effect.operation_id = p_operation_id;
  IF NOT FOUND THEN
    SELECT stored.mailbox_action INTO mailbox_action
    FROM uts.unconfirmed_mailbox_receipts AS stored WHERE stored.operation_id = p_operation_id;
  END IF;
  IF outcome IN ('applied', 'already_applied', 'no_subject') OR
    (outcome = 'refused' AND error = 'credential_recovery_required') THEN
    mailbox_move := 'unconfirmed';
  END IF;
  RETURN NEXT;
END
$$;
GRANT EXECUTE ON FUNCTION uts.sync_unconfirmed_mailbox_move(text, uuid, text, text, text, text, bigint, boolean) TO uts_app;
