SET LOCAL ROLE uts_owner;

-- A moved primary mailbox is an account fact, not an enrolled credential. Keep the exact
-- pending address and version even when the mailbox move beats the first import.
CREATE TABLE uts.pending_mailbox_moves (
  subject uts.account_id PRIMARY KEY,
  primary_email uts.email NOT NULL,
  source_version bigint NOT NULL CHECK (source_version BETWEEN 0 AND 9007199254740991)
);
CREATE INDEX pending_mailbox_moves_email_idx ON uts.pending_mailbox_moves (primary_email);
ALTER TABLE uts.subject_operations ADD COLUMN mailbox_action text
  CHECK (mailbox_action IN ('confirm_with_existing_method', 'assisted_recovery'));
ALTER TABLE uts.subject_operations ADD COLUMN mailbox_move_digest uts.sha256;

-- Import consumes its ordinary membership fences. The exact no-subject receipt must still
-- survive, independently of import and of the seven-day general operation replay window.
CREATE TABLE uts.absent_membership_receipts (
  operation_id uuid PRIMARY KEY,
  subject uts.account_id NOT NULL,
  effect_digest uts.sha256 NOT NULL
);
CREATE INDEX absent_membership_receipts_subject_idx ON uts.absent_membership_receipts (subject);

CREATE FUNCTION uts.clear_deleted_authority_receipts() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM uts.pending_mailbox_moves WHERE subject = NEW.subject;
  DELETE FROM uts.absent_membership_receipts WHERE subject = NEW.subject;
  RETURN NULL;
END
$$;
CREATE TRIGGER subject_tombstones_clear_pending_authority
AFTER INSERT ON uts.subject_tombstones FOR EACH ROW WHEN (NEW.reason = 'account_deleted')
EXECUTE FUNCTION uts.clear_deleted_authority_receipts();

CREATE OR REPLACE FUNCTION uts.subject_reason_allowed(p_operation uts.subject_operation, p_reason text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
RETURN CASE p_operation
  WHEN 'revoke' THEN p_reason IN ('access_block', 'account_recovery', 'account_reset', 'account_deleted')
  WHEN 'unblock' THEN p_reason IN ('access_unblock')
  WHEN 'end_browser_sessions' THEN p_reason IN ('staff_signout', 'workos_relink', 'scim_mailbox_move', 'apple_consent_revoked')
  WHEN 'end_device_sessions' THEN p_reason IN ('apple_consent_revoked', 'scim_mailbox_move')
  WHEN 'revoke_api_credentials' THEN p_reason IN ('staff_api_reset')
  ELSE p_reason IS NULL
END;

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

ALTER FUNCTION uts.sync_primary_email_unheld(text, uuid, text, text, text, text, bigint, boolean)
  RENAME TO sync_primary_email_before_mailbox_confirmation;
REVOKE EXECUTE ON FUNCTION uts.sync_primary_email_before_mailbox_confirmation(text, uuid, text, text, text, text, bigint, boolean) FROM uts_app;
CREATE FUNCTION uts.sync_primary_email_unheld(
  p_environment text, p_operation_id uuid, p_subject text, p_primary_email text,
  p_actor text, p_workload text, p_source_version bigint, p_revoke_email_access boolean
) RETURNS TABLE (outcome text, error text, feed_entries jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  settled record;
  previous_email text;
  recorded_action text;
  email_lock text;
  repeated_feed jsonb;
BEGIN
  PERFORM uts.lock_subject(p_subject);
  repeated_feed := uts.repeated_operation(p_operation_id, 'email_sync', p_subject);
  IF repeated_feed IS NOT NULL THEN
    RETURN QUERY SELECT result.outcome, result.error, result.feed_entries
    FROM uts.sync_primary_email_before_mailbox_confirmation(p_environment, p_operation_id, p_subject,
      p_primary_email, p_actor, p_workload, p_source_version, p_revoke_email_access) AS result;
    RETURN;
  END IF;
  IF p_revoke_email_access THEN
    SELECT account.primary_email INTO previous_email FROM uts.accounts AS account WHERE account.id = p_subject;
    -- Same order as the underlying email move: subject, addresses, account.
    FOR email_lock IN
      SELECT DISTINCT address FROM unnest(ARRAY[previous_email, p_primary_email]) AS item(address)
      WHERE address IS NOT NULL ORDER BY address
    LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended('uts.primary_email:' || email_lock, 0));
    END LOOP;
  END IF;
  IF p_revoke_email_access AND EXISTS (
    SELECT 1 FROM uts.pending_mailbox_moves AS current_move WHERE current_move.subject = p_subject
      AND current_move.source_version >= p_source_version
  ) THEN
    -- An older address must not overwrite the identity-store primary or its pending proof target.
    RETURN QUERY SELECT 'already_applied'::text, NULL::text, '[]'::jsonb;
    RETURN;
  END IF;
  IF p_revoke_email_access AND EXISTS (
    SELECT 1 FROM uts.pending_mailbox_moves AS other WHERE other.primary_email = p_primary_email AND other.subject <> p_subject
  ) THEN
    RETURN QUERY SELECT 'retry_later'::text, 'email_taken'::text, '[]'::jsonb;
    RETURN;
  END IF;
  SELECT * INTO settled FROM uts.sync_primary_email_before_mailbox_confirmation(p_environment, p_operation_id, p_subject,
    p_primary_email, p_actor, p_workload, p_source_version, p_revoke_email_access);
  outcome := settled.outcome;
  error := settled.error;
  feed_entries := settled.feed_entries;
  SELECT operation.mailbox_action INTO recorded_action FROM uts.subject_operations AS operation WHERE operation.operation_id = p_operation_id;
  IF p_revoke_email_access AND recorded_action IS NULL AND (
    (outcome = 'applied' AND previous_email IS DISTINCT FROM p_primary_email)
    OR (outcome = 'refused' AND error = 'credential_recovery_required' AND previous_email IS DISTINCT FROM p_primary_email)
    OR (outcome = 'no_subject' AND NOT EXISTS (
      SELECT 1 FROM uts.subject_tombstones AS tombstone WHERE tombstone.subject = p_subject AND tombstone.reason = 'account_deleted'
    ))
  ) THEN
    INSERT INTO uts.pending_mailbox_moves AS pending (subject, primary_email, source_version)
    VALUES (p_subject, p_primary_email, p_source_version)
    ON CONFLICT (subject) DO UPDATE SET primary_email = EXCLUDED.primary_email, source_version = EXCLUDED.source_version
    WHERE pending.source_version < EXCLUDED.source_version;
    recorded_action := CASE outcome WHEN 'applied' THEN 'confirm_with_existing_method' WHEN 'refused' THEN 'assisted_recovery' END;
    UPDATE uts.subject_operations AS operation SET mailbox_action = recorded_action
    WHERE operation.operation_id = p_operation_id;
  END IF;
  RETURN NEXT;
END
$$;

ALTER FUNCTION uts.sync_org_membership_unheld(text, uuid, text, uuid, uts.org_role, text, text, bigint)
  RENAME TO sync_org_membership_before_absence_receipt;
REVOKE EXECUTE ON FUNCTION uts.sync_org_membership_before_absence_receipt(text, uuid, text, uuid, uts.org_role, text, text, bigint) FROM uts_app;
CREATE FUNCTION uts.sync_org_membership_unheld(
  p_environment text, p_operation_id uuid, p_subject text, p_org_id uuid,
  p_role uts.org_role, p_actor text, p_workload text, p_source_version bigint
) RETURNS TABLE (outcome text, feed_entries jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  absent uts.absent_membership_receipts%ROWTYPE;
  digest_value bytea;
BEGIN
  PERFORM uts.require_inputs('uts.sync_org_membership',
    num_nulls(p_environment, p_operation_id, p_subject, p_org_id, p_actor, p_workload, p_source_version) = 0);
  PERFORM uts.lock_subject(p_subject);
  digest_value := sha256(convert_to(jsonb_build_array(p_subject, p_org_id, p_role, p_actor, p_source_version)::text, 'UTF8'));
  SELECT * INTO absent FROM uts.absent_membership_receipts AS receipt WHERE receipt.operation_id = p_operation_id;
  IF FOUND THEN
    IF absent.subject <> p_subject OR absent.effect_digest <> digest_value THEN
      RAISE EXCEPTION 'operation id names a different membership event' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY SELECT 'no_subject'::text, '[]'::jsonb;
    RETURN;
  END IF;
  SELECT result.outcome, result.feed_entries INTO outcome, feed_entries
  FROM uts.sync_org_membership_before_absence_receipt(p_environment, p_operation_id, p_subject, p_org_id,
    p_role, p_actor, p_workload, p_source_version) AS result;
  IF outcome = 'no_subject' AND NOT EXISTS (
    SELECT 1 FROM uts.subject_tombstones AS tombstone WHERE tombstone.subject = p_subject AND tombstone.reason = 'account_deleted'
  ) THEN
    INSERT INTO uts.absent_membership_receipts (operation_id, subject, effect_digest)
    VALUES (p_operation_id, p_subject, digest_value);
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
  receipt uts.subject_operations%ROWTYPE;
  held_replay boolean;
BEGIN
  PERFORM uts.require_inputs('uts.sync_unconfirmed_mailbox_move',
    p_workload = 'web' AND p_operation_id IS NOT NULL AND p_subject IS NOT NULL AND p_subject !~ '^uts_');
  PERFORM uts.lock_subject(p_subject);
  SELECT * INTO receipt FROM uts.subject_operations AS operation WHERE operation.operation_id = p_operation_id;
  SELECT EXISTS (
    SELECT 1 FROM uts.authority_hold_effects AS effect
    JOIN uts.authority_holds AS hold ON hold.intent_id = effect.intent_id
    WHERE effect.operation_id = p_operation_id AND effect.effect_digest = digest_value
      AND hold.subject = p_subject AND hold.state <> 'aborted' AND effect.settled_result IS NOT NULL
  ) INTO held_replay;
  IF p_revoke_email_access IS NOT TRUE AND receipt.mailbox_move_digest IS DISTINCT FROM digest_value
    AND NOT held_replay THEN
    RAISE EXCEPTION 'unconfirmed mailbox moves are paused' USING ERRCODE = '40001';
  END IF;
  IF receipt.operation_id IS NOT NULL AND receipt.mailbox_move_digest IS DISTINCT FROM digest_value THEN
    RAISE EXCEPTION 'operation id does not name this unconfirmed mailbox move' USING ERRCODE = '22023';
  END IF;
  SELECT effect.outcome, effect.error, effect.feed_entries INTO outcome, error, feed_entries
  FROM uts.apply_authority_hold_effect(p_environment, p_workload, 'email',
    body, p_revoke_email_access) AS effect;
  SELECT operation.mailbox_action INTO mailbox_action FROM uts.subject_operations AS operation
  WHERE operation.operation_id = p_operation_id AND operation.target = p_subject;
  IF outcome IN ('applied', 'already_applied', 'no_subject') OR
    (outcome = 'refused' AND error = 'credential_recovery_required') THEN
    mailbox_move := 'unconfirmed';
    IF receipt.operation_id IS NULL AND NOT held_replay THEN
      IF NOT EXISTS (SELECT 1 FROM uts.subject_operations AS operation WHERE operation.operation_id = p_operation_id) THEN
        PERFORM uts.record_operation(p_operation_id, 'email_sync', p_subject, p_source_version, feed_entries);
      END IF;
      UPDATE uts.subject_operations AS operation SET mailbox_move_digest = digest_value
      WHERE operation.operation_id = p_operation_id AND operation.operation = 'email_sync'
        AND operation.target = p_subject AND operation.source_version = p_source_version
        AND operation.mailbox_move_digest IS NULL;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'operation id does not name this unconfirmed mailbox move' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;
  RETURN NEXT;
END
$$;
GRANT EXECUTE ON FUNCTION uts.sync_unconfirmed_mailbox_move(text, uuid, text, text, text, text, bigint, boolean) TO uts_app;
