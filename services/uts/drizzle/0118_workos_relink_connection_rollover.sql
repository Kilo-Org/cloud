SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- A relink can retire the receipt's WorkOS subject on a superseded connection only if the
-- same-transaction audit names both connections and the replacement remains on the same account.
-- An actual replacement must meet that proof even when another receipt authorizes a deletion.
CREATE OR REPLACE FUNCTION uts.guard_authority_credential_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  authority_ref bytea;
  removed_mailbox text;
  removed_workos text;
  removed_workos_connection text;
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
      removed_workos_connection := OLD.workos_connection_id;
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
        ELSE (NOT (removed_workos IS NOT NULL
          AND (coalesce(event.event #>> '{data,attributes,workosKept}', 'true') = 'true'
            OR event.event #>> '{data,attributes,workosAdded}' IS NOT DISTINCT FROM 'true'
            OR event.event #> '{data,attributes,workosReplacedConnectionId}' IS NOT NULL)
          AND (receipt.credential_target_ref IS NULL OR receipt.credential_target_ref
            = sha256(convert_to('identity:workos:' || removed_workos, 'UTF8'))))
          AND NOT EXISTS (
            SELECT 1 FROM uts.sign_in_methods AS replacement
            WHERE replacement.account_id = OLD.account_id AND replacement.provider = 'workos'
              AND replacement.provider_subject = removed_workos
              AND replacement.xmin = pg_current_xact_id()::xid))
          OR (receipt.credential_target_ref = sha256(convert_to('identity:workos:' || removed_workos, 'UTF8'))
            AND event.event #>> '{data,attributes,workosKept}' = 'true'
            AND event.event #>> '{data,attributes,workosAdded}' = 'true'
            AND event.event #>> '{data,attributes,workosReplacedConnectionId}' = removed_workos_connection
            AND EXISTS (
              SELECT 1 FROM uts.sign_in_methods AS replacement
              WHERE replacement.account_id = OLD.account_id AND replacement.provider = 'workos'
                AND replacement.provider_subject = removed_workos
                AND replacement.workos_connection_id <> removed_workos_connection
                AND replacement.workos_connection_id = event.event #>> '{data,attributes,workosConnectionId}'
                AND replacement.xmin = pg_current_xact_id()::xid))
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
