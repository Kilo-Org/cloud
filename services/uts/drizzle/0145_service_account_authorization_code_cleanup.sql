SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- As in 0121, plus delegated service-account cleanup: an issued authorization code may be deleted
-- when the same transaction revokes its delegated service account (`service_account_id`), or when
-- the service account's organization membership removal names the code's organization in its
-- operation receipt and `ai.kilo.uts.org_member.removed` audit. Every other path is unchanged, and
-- so are the definer, the search path, the deferred trigger and the grants.
CREATE OR REPLACE FUNCTION uts.guard_authorization_code_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.expires_at < now() - interval '1 hour' OR (OLD.status = 'issued' AND (
    EXISTS (SELECT 1 FROM uts.revocations
      WHERE kind = 'subject'
        AND (subject_id = OLD.account_id
          OR (OLD.service_account_id IS NOT NULL AND subject_id = OLD.service_account_id))
        AND revoked_at = now())
    OR EXISTS (
      SELECT 1 FROM uts.subject_operations AS receipt
      JOIN uts.accounts AS account ON account.id = receipt.target AND account.email_version = receipt.source_version
      JOIN uts.audit_events AS audit ON audit.account_id = receipt.target AND audit.created_at = now()
        AND audit.txid = pg_current_xact_id() AND audit.event_type = 'ai.kilo.uts.primary_email.sessions_revoked'
        AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
      WHERE receipt.target = OLD.account_id AND receipt.operation = 'email_sync' AND receipt.created_at = now()
        AND (
          OLD.amr && ARRAY['email_link', 'email_code']::uts.auth_method[]
          OR (
            (audit.event -> 'data' -> 'attributes' ? 'removedNonSsoAuthorizationCodes')
            AND (audit.event #>> '{data,attributes,removedNonSsoAuthorizationCodes}') ~ '^[1-9][0-9]*$'
          )
        )
        AND (EXISTS (SELECT 1 FROM uts.audit_events AS mailbox
          WHERE mailbox.account_id = receipt.target AND mailbox.created_at = now() AND mailbox.txid = pg_current_xact_id()
            AND mailbox.event_type = 'ai.kilo.uts.primary_email.synced'
            AND mailbox.event #>> '{data,attributes,operationId}' = receipt.operation_id::text)
          OR (EXISTS (SELECT 1 FROM uts.pending_mailbox_moves AS pending WHERE pending.subject = account.id
            AND pending.primary_email = account.primary_email AND pending.source_version = receipt.source_version)
            AND (EXISTS (SELECT 1 FROM uts.unconfirmed_mailbox_receipts AS mailbox
              WHERE mailbox.operation_id = receipt.operation_id AND mailbox.subject = receipt.target)
              OR EXISTS (SELECT 1 FROM uts.authority_hold_effects AS effect JOIN uts.authority_holds AS hold USING (intent_id)
                WHERE effect.operation_id = receipt.operation_id AND effect.effect_kind = 'email'
                  AND effect.settled_result IS NOT NULL AND hold.subject = receipt.target))))
    )
  )) OR (OLD.status = 'issued' AND OLD.service_account_id IS NOT NULL AND OLD.org_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM uts.subject_operations AS receipt
    JOIN uts.audit_events AS audit ON audit.account_id = receipt.target AND audit.created_at = now()
      AND audit.txid = pg_current_xact_id() AND audit.event_type = 'ai.kilo.uts.org_member.removed'
      AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
      AND lower(audit.event #>> '{data,attributes,org}') = OLD.org_id::text
    WHERE receipt.target = OLD.service_account_id AND receipt.operation = 'membership_sync'
      AND receipt.created_at = now()
  )) OR (OLD.status = 'issued' AND OLD.client_kind = 'first_party' AND OLD.client_id <> 'kilo-web' AND (
    EXISTS (
      SELECT 1 FROM uts.subject_operations AS receipt
      JOIN uts.audit_events AS audit ON audit.account_id = receipt.target AND audit.created_at = now()
        AND audit.txid = pg_current_xact_id() AND audit.event_type = 'ai.kilo.uts.device_sessions.ended'
        AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
        AND audit.event #>> '{data,attributes,reason}' IN ('apple_consent_revoked', 'ssf_signal')
      WHERE receipt.target = OLD.account_id AND receipt.operation = 'end_device_sessions' AND receipt.created_at = now()
    )
    OR EXISTS (
      SELECT 1 FROM uts.audit_events AS audit
      WHERE audit.account_id = OLD.account_id AND audit.created_at = now()
        AND audit.txid = pg_current_xact_id()
        AND audit.event_type = 'ai.kilo.uts.backchannel_logout.applied'
        AND (
          audit.event #>> '{data,attributes,scope}' = 'user'
          OR (
            audit.event #>> '{data,attributes,scope}' = 'session'
            AND OLD.browser_session_id IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM uts.browser_sessions AS bs
              WHERE bs.id = OLD.browser_session_id
                AND bs.account_id = OLD.account_id
                AND bs.status = 'revoked'
                AND bs.revoked_at = now()
                AND bs.revoke_reason = 'session_ended'
            )
          )
        )
    )
  )) THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'OAuth row remains live or within its replay window' USING ERRCODE = '23514';
END
$$;
