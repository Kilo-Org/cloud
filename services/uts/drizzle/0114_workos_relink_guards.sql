SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- A WorkOS relink adds its `workos` method to a managed account only in the transaction whose relink
-- audit says it adds it for that connection and the account's own primary address. The row itself
-- names no mailbox, as Web mirrors every WorkOS method: WorkOS proves the SSO tie, not an address.
CREATE FUNCTION uts.is_current_workos_relink(p_account text, p_connection text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM uts.accounts AS target
    JOIN uts.audit_events AS event ON event.account_id = target.id AND event.created_at = now()
      AND event.txid = pg_current_xact_id() AND event.event_type = 'ai.kilo.uts.workos_relink.synced'
      AND event.event #>> '{data,attributes,workosAdded}' = 'true'
      AND event.event #>> '{data,attributes,workosConnectionId}' = p_connection
      AND event.event #>> '{data,attributes,workosEmail}' = target.primary_email
    WHERE target.id = p_account AND target.imported_at IS NOT NULL
  )
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.is_current_workos_relink(text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION uts.is_current_workos_relink(text, text) TO uts_app;
--> statement-breakpoint
-- Acquire ACCESS EXCLUSIVE on sign_in_methods, which ALTER POLICY needs, with bounded NOWAIT
-- retries so live sign-ins never queue behind this DDL.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.sign_in_methods IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER POLICY web_managed_sign_in_methods ON uts.sign_in_methods WITH CHECK (
  EXISTS (
    SELECT 1 FROM uts.accounts AS account WHERE account.id = account_id AND account.imported_at IS NULL
  ) OR (provider = 'email' AND legacy_credential_ref IS NULL AND verified_email = provider_subject
    AND uts.is_current_credential_reset(account_id, provider_subject))
  OR (provider = 'workos' AND legacy_credential_ref IS NULL AND verified_email IS NULL
    AND uts.is_current_workos_relink(account_id, workos_connection_id))
);
--> statement-breakpoint

CREATE OR REPLACE FUNCTION uts.is_current_web_invalidation_receipt(id uuid, subject text, version bigint)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM uts.subject_operations AS receipt
    WHERE receipt.operation_id = id AND receipt.target = subject AND receipt.source_version = version
      AND receipt.xmin = pg_current_xact_id()::xid
      AND (receipt.operation IN (
        'revoke', 'end_browser_sessions', 'end_device_sessions', 'revoke_api_credentials',
        'credential_removal_sync', 'credential_reset_sync', 'workos_relink_sync', 'membership_sync'
      ) OR (receipt.operation = 'email_sync' AND EXISTS (
        SELECT 1 FROM uts.unconfirmed_mailbox_receipts AS mailbox
        WHERE mailbox.operation_id = receipt.operation_id AND mailbox.subject = receipt.target
          AND mailbox.xmin = pg_current_xact_id()::xid
      )))
  )
$$;
--> statement-breakpoint

-- A relink deletes every method but its own `workos` one, and every passkey only when its audit
-- says Web deleted them, with its receipt, its subject revocation and its audit in the same
-- transaction. It may delete the `workos` method its receipt names only when its audit says it does
-- not keep it; an audit or a receipt that says nothing fails closed.
CREATE OR REPLACE FUNCTION uts.guard_authority_credential_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  authority_ref bytea;
  removed_mailbox text;
  removed_workos text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM uts.accounts WHERE id = OLD.account_id) THEN
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'passkey_credentials' THEN
    authority_ref := sha256('passkey:'::bytea || OLD.credential_id);
  ELSE
    authority_ref := coalesce(OLD.legacy_credential_ref,
      sha256(convert_to('identity:' || OLD.provider::text || ':' || OLD.provider_subject, 'UTF8')));
    IF OLD.provider = 'email' THEN
      removed_mailbox := OLD.provider_subject;
    ELSIF OLD.provider = 'workos' THEN
      removed_workos := OLD.provider_subject;
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM uts.subject_operations AS receipt
    JOIN uts.credential_removal_fences AS fence ON fence.subject = receipt.target
      AND fence.target_ref = receipt.credential_target_ref AND fence.source_version >= receipt.source_version
    JOIN uts.revocations AS feed ON feed.kind = 'subject' AND feed.subject_id = receipt.target
      AND feed.revoked_at = now()
    JOIN uts.audit_events AS event ON event.account_id = receipt.target AND event.created_at = now()
      AND event.txid = pg_current_xact_id() AND event.event_type = 'ai.kilo.uts.credential_removal.synced'
      AND event.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
    WHERE receipt.target = OLD.account_id AND receipt.operation = 'credential_removal_sync'
      AND receipt.created_at = now()
      AND (receipt.credential_target_ref = authority_ref OR fence.effective_ref = authority_ref)
  ) THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM uts.subject_operations AS receipt
    JOIN uts.revocations AS feed ON feed.kind = 'subject' AND feed.subject_id = receipt.target
      AND feed.revoked_at = now()
    JOIN uts.audit_events AS event ON event.account_id = receipt.target AND event.created_at = now()
      AND event.txid = pg_current_xact_id() AND event.event_type = 'ai.kilo.uts.credential_reset.synced'
      AND event.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
    WHERE receipt.target = OLD.account_id AND receipt.operation = 'credential_reset_sync'
      AND receipt.created_at = now()
      AND NOT (removed_mailbox IS NOT NULL
        AND coalesce(event.event #>> '{data,attributes,mailboxKept}', 'true') = 'true'
        AND (receipt.credential_target_ref IS NULL OR receipt.credential_target_ref
          = sha256(convert_to('identity:email:' || removed_mailbox, 'UTF8')))
        AND EXISTS (SELECT 1 FROM uts.accounts AS account
          WHERE account.id = OLD.account_id AND account.primary_email = removed_mailbox))
  ) THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM uts.subject_operations AS receipt
    JOIN uts.revocations AS feed ON feed.kind = 'subject' AND feed.subject_id = receipt.target
      AND feed.revoked_at = now()
    JOIN uts.audit_events AS event ON event.account_id = receipt.target AND event.created_at = now()
      AND event.txid = pg_current_xact_id() AND event.event_type = 'ai.kilo.uts.workos_relink.synced'
      AND event.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
    WHERE receipt.target = OLD.account_id AND receipt.operation = 'workos_relink_sync'
      AND receipt.created_at = now()
      AND CASE WHEN TG_TABLE_NAME = 'passkey_credentials'
        THEN coalesce(event.event #>> '{data,attributes,deletePasskeys}', 'false') = 'true'
        ELSE NOT (removed_workos IS NOT NULL
          AND coalesce(event.event #>> '{data,attributes,workosKept}', 'true') = 'true'
          AND (receipt.credential_target_ref IS NULL OR receipt.credential_target_ref
            = sha256(convert_to('identity:workos:' || removed_workos, 'UTF8'))))
      END
  ) THEN
    RETURN NULL;
  END IF;

  IF removed_mailbox IS NOT NULL AND EXISTS (
    SELECT 1 FROM uts.subject_operations AS receipt
    JOIN uts.accounts AS account ON account.id = receipt.target AND account.email_version = receipt.source_version
    WHERE receipt.target = OLD.account_id AND receipt.operation = 'email_sync' AND receipt.created_at = now()
      AND ((account.primary_email <> removed_mailbox AND EXISTS (
        SELECT 1 FROM uts.audit_events AS event
        WHERE event.account_id = account.id AND event.created_at = now() AND event.txid = pg_current_xact_id()
          AND event.event_type = 'ai.kilo.uts.primary_email.synced'
          AND event.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
      )) OR (account.primary_email = removed_mailbox AND EXISTS (
        SELECT 1 FROM uts.pending_mailbox_moves AS pending
        WHERE pending.subject = account.id AND pending.primary_email = removed_mailbox
          AND pending.source_version = receipt.source_version
      ) AND (EXISTS (
        SELECT 1 FROM uts.unconfirmed_mailbox_receipts AS mailbox
        WHERE mailbox.operation_id = receipt.operation_id AND mailbox.subject = account.id
      ) OR EXISTS (
        SELECT 1 FROM uts.authority_hold_effects AS effect JOIN uts.authority_holds AS hold USING (intent_id)
        WHERE effect.operation_id = receipt.operation_id AND effect.effect_kind = 'email'
          AND effect.settled_result IS NOT NULL AND hold.subject = account.id
      ))))
  ) THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'credential deletion requires the matching authority operation' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint

-- A relink may add only its own `workos` method, naming no mailbox and with no proof of its own: its
-- receipt names that identity and its audit says it added it for that connection and the account's
-- own primary address, in the same transaction.
CREATE OR REPLACE FUNCTION uts.check_sign_in_method_proof() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' OR NEW.legacy_credential_ref IS NOT NULL THEN
    IF (TG_OP = 'UPDATE' OR
        (NEW.provider_flow_hash IS NULL AND NEW.email_code_id IS NULL AND NEW.gate_pass_id IS NULL))
      AND EXISTS (
        SELECT 1 FROM uts.account_import_receipts AS receipt
        WHERE receipt.account_id = NEW.account_id AND receipt.provider = NEW.provider
          AND receipt.provider_subject = NEW.provider_subject AND receipt.xid = pg_current_xact_id()
      )
    THEN
      RETURN NEW;
    END IF;
  ELSIF NEW.provider = 'email' THEN
    IF NEW.provider_flow_hash IS NULL AND NEW.gate_pass_id IS NULL AND EXISTS (
      SELECT 1 FROM uts.email_codes AS c
      JOIN uts.accounts AS a ON a.id = NEW.account_id AND a.primary_email = c.email
      WHERE c.id = NEW.email_code_id AND c.purpose = 'sign_in' AND c.status = 'consumed'
        AND c.consumed_at = now() AND c.expires_at > now() AND c.xmin = pg_current_xact_id()::xid
        AND c.email = NEW.verified_email AND c.email::text = NEW.provider_subject AND a.status = 'active'
    ) THEN
      RETURN NEW;
    END IF;
    IF NEW.provider_flow_hash IS NULL AND NEW.gate_pass_id IS NULL AND NEW.email_code_id IS NULL
      AND NEW.verified_email = NEW.provider_subject AND EXISTS (
      SELECT 1 FROM uts.subject_operations AS receipt
      JOIN uts.accounts AS a ON a.id = receipt.target AND a.primary_email = NEW.provider_subject
        AND a.imported_at IS NOT NULL
      JOIN uts.audit_events AS event ON event.account_id = receipt.target AND event.created_at = now()
        AND event.txid = pg_current_xact_id() AND event.event_type = 'ai.kilo.uts.credential_reset.synced'
        AND event.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
        AND event.event #>> '{data,attributes,mailboxAdded}' = 'true'
      WHERE receipt.target = NEW.account_id AND receipt.operation = 'credential_reset_sync'
        AND receipt.created_at = now()
        AND receipt.credential_target_ref = sha256(convert_to('identity:email:' || NEW.provider_subject, 'UTF8'))
    ) THEN
      RETURN NEW;
    END IF;
  ELSIF NEW.email_code_id IS NULL AND EXISTS (
    SELECT 1 FROM uts.sign_in_flows AS f JOIN uts.accounts AS a ON a.id = NEW.account_id AND a.status = 'active'
    WHERE f.state_hash = NEW.provider_flow_hash AND f.provider = NEW.provider
      AND f.workos_connection_id IS NOT DISTINCT FROM NEW.workos_connection_id
      AND f.method_proof_hash = sha256(convert_to(jsonb_build_array(NEW.provider_subject, NEW.verified_email::text)::text, 'UTF8'))
      AND f.status = 'consumed' AND f.consumed_at = now() AND f.expires_at > now() AND f.xmin = pg_current_xact_id()::xid
      AND f.intent = 'link' AND EXISTS (
        SELECT 1 FROM uts.gate_passes AS g JOIN uts.browser_sessions AS b ON b.id = g.browser_session_id
        WHERE g.id = NEW.gate_pass_id AND g.id = f.gate_pass_id AND b.id = f.link_session_id
          AND g.account_id = a.id AND b.account_id = a.id AND g.tier = 'a' AND g.action = 'method_add'
          AND g.status = 'consumed' AND g.consumed_at = now() AND g.expires_at > now()
          AND g.xmin = pg_current_xact_id()::xid
          AND b.status = 'active' AND b.token_hash IS NOT NULL AND b.idle_expires_at > now() AND b.expires_at > now()
      )
  ) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' AND NEW.provider = 'workos' AND NEW.legacy_credential_ref IS NULL
    AND NEW.verified_email IS NULL
    AND NEW.provider_flow_hash IS NULL AND NEW.gate_pass_id IS NULL AND NEW.email_code_id IS NULL
    AND EXISTS (
      SELECT 1 FROM uts.subject_operations AS receipt
      JOIN uts.accounts AS a ON a.id = receipt.target AND a.imported_at IS NOT NULL
      JOIN uts.audit_events AS event ON event.account_id = receipt.target AND event.created_at = now()
        AND event.txid = pg_current_xact_id() AND event.event_type = 'ai.kilo.uts.workos_relink.synced'
        AND event.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
        AND event.event #>> '{data,attributes,workosAdded}' = 'true'
        AND event.event #>> '{data,attributes,workosConnectionId}' = NEW.workos_connection_id
        AND event.event #>> '{data,attributes,workosEmail}' = a.primary_email
      WHERE receipt.target = NEW.account_id AND receipt.operation = 'workos_relink_sync'
        AND receipt.created_at = now()
        AND receipt.credential_target_ref = sha256(convert_to('identity:workos:' || NEW.provider_subject, 'UTF8'))
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a sign-in method requires an exact consumed proof or a trusted import receipt'
    USING ERRCODE = '23514', CONSTRAINT = 'sign_in_method_proof';
END
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION uts.guard_account_status_operation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- A hold masks only the admission state. It does not publish an access block or move an authority fence.
  IF (NEW.status_version, NEW.revoked_before, NEW.credential_recovery_required)
      IS NOT DISTINCT FROM (OLD.status_version, OLD.revoked_before, OLD.credential_recovery_required)
    AND EXISTS (SELECT 1 FROM uts.authority_holds AS hold LEFT JOIN uts.accounts AS account ON account.id = hold.subject
      WHERE hold.subject = NEW.id AND (
        (hold.state = 'prepared' AND hold.saved_status IS NOT NULL AND account.status = 'blocked'
          AND (hold.saved_blocked_at IS NULL OR account.blocked_at = hold.saved_blocked_at)
          AND (((NEW.status, NEW.blocked_at) IS NOT DISTINCT FROM (account.status, account.blocked_at)
              AND NEW.blocked_at = coalesce(OLD.blocked_at, now()))
            OR (NEW.status, NEW.blocked_at) IS NOT DISTINCT FROM (hold.saved_status, hold.saved_blocked_at)
            OR EXISTS (
              SELECT 1 FROM uts.authority_hold_effects AS effect JOIN uts.subject_operations AS receipt USING (operation_id)
              WHERE effect.intent_id = hold.intent_id AND effect.position = hold.applied_count
                AND effect.settled_result IS NOT NULL AND receipt.target = hold.subject AND receipt.created_at = now())))
        OR (hold.state = 'prepared' AND account.id IS NULL
          AND (NEW.status, NEW.blocked_at) IS NOT DISTINCT FROM (hold.saved_status, hold.saved_blocked_at)
          AND EXISTS (SELECT 1 FROM uts.subject_tombstones AS tombstone
            JOIN uts.authority_hold_effects AS effect USING (operation_id)
            WHERE effect.intent_id = hold.intent_id AND effect.settled_result IS NOT NULL
              AND tombstone.subject = hold.subject AND tombstone.reason = 'account_deleted'
              AND tombstone.created_at = now()))
        OR (hold.state IN ('committed', 'aborted') AND hold.resolved_at = now()
          AND (NEW.status, NEW.blocked_at) IS NOT DISTINCT FROM (account.status, account.blocked_at))))
  THEN
    RETURN NULL;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM uts.subject_operations AS receipt JOIN uts.audit_events AS audit
    ON audit.account_id = receipt.target AND audit.created_at = now() AND audit.txid = pg_current_xact_id()
      AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
    WHERE receipt.target = NEW.id AND receipt.created_at = now() AND (
      NOT EXISTS (SELECT 1 FROM uts.authority_holds AS hold WHERE hold.subject = NEW.id AND hold.state = 'prepared'
        AND NOT EXISTS (SELECT 1 FROM uts.authority_hold_effects AS effect
          WHERE effect.intent_id = hold.intent_id AND effect.operation_id = receipt.operation_id
            AND effect.settled_result IS NOT NULL))
    ) AND (
      (audit.event_type = 'ai.kilo.uts.subject.status_version_advanced'
        AND receipt.source_version = NEW.status_version AND NEW.status_version > OLD.status_version
        AND (NEW.status, NEW.blocked_at, NEW.revoked_before, NEW.credential_recovery_required)
          IS NOT DISTINCT FROM (OLD.status, OLD.blocked_at, OLD.revoked_before, OLD.credential_recovery_required)
        AND ((receipt.operation = 'unblock' AND NEW.status = 'active'
            AND audit.event #>> '{data,attributes,reason}' = 'access_unblock')
          OR (receipt.operation = 'revoke' AND NEW.status = 'blocked'
            AND audit.event #>> '{data,attributes,reason}' = 'access_block')))
      OR
      (receipt.operation = 'unblock' AND audit.event_type = 'ai.kilo.uts.subject.unblocked'
        AND audit.event #>> '{data,attributes,reason}' = 'access_unblock'
        AND receipt.source_version = NEW.status_version AND NOT NEW.credential_recovery_required
        AND NEW.revoked_before IS NOT DISTINCT FROM OLD.revoked_before
        AND NEW.status = 'active' AND (OLD.status = 'active' OR (
          OLD.blocked_at <= now() - interval '60 seconds' AND EXISTS (SELECT 1 FROM uts.revocations
            WHERE kind = 'unblocked_account' AND subject_id = NEW.id AND revoked_at = now()))))
      OR (receipt.operation = 'revoke' AND audit.event_type = 'ai.kilo.uts.subject.revoked'
        AND ((audit.event #>> '{data,attributes,reason}' = 'access_block'
          AND receipt.source_version >= OLD.status_version
          AND NEW.status_version IN (OLD.status_version, receipt.source_version)
          AND ((OLD.status, OLD.blocked_at) IS NOT DISTINCT FROM (NEW.status, NEW.blocked_at)
            OR (NEW.status = 'blocked' AND NEW.blocked_at = now()
              AND EXISTS (SELECT 1 FROM uts.revocations WHERE kind = 'blocked_account'
                AND subject_id = NEW.id AND revoked_at = now())
              AND EXISTS (SELECT 1 FROM uts.revocations WHERE kind = 'subject'
                AND subject_id = NEW.id AND revoked_at = now()))))
          OR ((NEW.status, NEW.blocked_at, NEW.status_version)
            IS NOT DISTINCT FROM (OLD.status, OLD.blocked_at, OLD.status_version)
            AND audit.event #>> '{data,attributes,reason}' IN ('account_deleted', 'account_reset', 'account_recovery'))))
      OR ((receipt.operation = 'credential_removal_sync' AND audit.event_type = 'ai.kilo.uts.credential_removal.synced'
          OR receipt.operation = 'credential_reset_sync' AND audit.event_type = 'ai.kilo.uts.credential_reset.synced'
          OR receipt.operation = 'workos_relink_sync' AND audit.event_type = 'ai.kilo.uts.workos_relink.synced'
          OR receipt.operation = 'email_sync' AND audit.event_type = 'ai.kilo.uts.primary_email.sessions_revoked')
        AND NEW.status_version = OLD.status_version AND (
          (NEW.status, NEW.blocked_at, NEW.credential_recovery_required)
            IS NOT DISTINCT FROM (OLD.status, OLD.blocked_at, OLD.credential_recovery_required)
          OR (NEW.status = 'blocked' AND NEW.credential_recovery_required AND receipt.credential_recovery_required
            AND audit.event #>> '{data,attributes,recoveryRequired}' = 'true'
            AND EXISTS (SELECT 1 FROM uts.revocations WHERE kind = 'blocked_account'
              AND subject_id = NEW.id AND revoked_at = now()))))
    ) AND (NEW.revoked_before IS NOT DISTINCT FROM OLD.revoked_before OR EXISTS (
      SELECT 1 FROM uts.revocations WHERE kind = 'subject' AND subject_id = NEW.id AND revoked_at = now()
        AND revoked_before = NEW.revoked_before))
  ) THEN
    RAISE EXCEPTION 'account status or revocation fence requires its authority operation' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint

-- A committed hold whose relink left an active account with no method at all needs recovery, as an
-- email, removal or reset effect does.
CREATE OR REPLACE FUNCTION uts.guard_hold_progress() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  last_committed bigint;
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM uts.lock_subject(NEW.subject);
    SELECT max(last_version) INTO last_committed FROM uts.authority_holds
      WHERE subject = NEW.subject AND state = 'committed';
    IF NEW.state <> 'prepared' OR NEW.subject ~ '^uts_' OR NEW.last_version - NEW.predecessor_version > 64
      OR EXISTS (SELECT 1 FROM uts.accounts WHERE id = NEW.subject
        AND greatest(status_version, email_version, credential_import_version) > NEW.predecessor_version)
      OR last_committed > NEW.predecessor_version
      OR (last_committed < NEW.predecessor_version AND NOT EXISTS (
        SELECT 1 FROM uts.accounts WHERE id = NEW.subject
          AND credential_import_version = NEW.predecessor_version))
    THEN
      RAISE EXCEPTION 'invalid authority hold predecessor or initial state' USING ERRCODE = '23514';
    END IF;
  ELSIF OLD.state <> 'prepared' OR (
    NEW.state <> 'prepared' AND (NEW.resolved_at IS DISTINCT FROM now()
      OR NEW.applied_count <> OLD.applied_count
      OR NEW.saved_status IS NOT NULL OR NEW.saved_blocked_at IS NOT NULL
      OR (NEW.state = 'committed' AND NEW.applied_count <> NEW.last_version - NEW.predecessor_version)
      OR (NEW.state = 'aborted' AND NEW.applied_count <> 0)
      OR EXISTS (SELECT 1 FROM uts.accounts AS account WHERE account.id = NEW.subject
        AND (account.status, account.blocked_at) IS DISTINCT FROM (OLD.saved_status, OLD.saved_blocked_at))
      OR (NEW.state = 'committed' AND OLD.saved_status = 'active'
        AND EXISTS (SELECT 1 FROM uts.accounts WHERE id = NEW.subject AND credential_import_version IS NOT NULL)
        AND EXISTS (SELECT 1 FROM uts.authority_hold_effects WHERE intent_id = NEW.intent_id
          AND effect_kind IN ('email', 'credential-removal', 'credential-reset', 'workos-relink'))
        AND NOT EXISTS (SELECT 1 FROM uts.sign_in_methods WHERE account_id = NEW.subject
          UNION ALL SELECT 1 FROM uts.passkey_credentials WHERE account_id = NEW.subject))
    )
  ) OR (NEW.state = 'prepared' AND (
    (NEW.applied_count <> OLD.applied_count AND (NEW.applied_count <> OLD.applied_count + 1 OR NOT EXISTS (
      SELECT 1 FROM uts.authority_hold_effects WHERE intent_id = NEW.intent_id
        AND position = NEW.applied_count AND settled_result IS NOT NULL)))
    OR ((NEW.saved_status, NEW.saved_blocked_at) IS DISTINCT FROM (OLD.saved_status, OLD.saved_blocked_at)
      AND NOT EXISTS (SELECT 1 FROM uts.accounts AS account WHERE account.id = NEW.subject
        AND (account.status, account.blocked_at) IS NOT DISTINCT FROM (NEW.saved_status, NEW.saved_blocked_at)))
  )) THEN
    RAISE EXCEPTION 'invalid authority hold transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
