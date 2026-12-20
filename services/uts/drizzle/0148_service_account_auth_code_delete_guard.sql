SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- As in 0121, plus delegated service-account authorization codes: an issued delegated code names
-- its approving human in `account_id` and the organization service account in `service_account_id`,
-- so revoking or removing the service account may delete it when the same transaction revokes that
-- service account (subject revocation) or records its membership removal (`membership_sync` audit
-- for the service account and organization). Every other path is unchanged, and so are the
-- definer, the search path, the deferred trigger and the grants.
CREATE OR REPLACE FUNCTION uts.guard_authorization_code_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.expires_at < now() - interval '1 hour' OR (OLD.status = 'issued' AND (
    EXISTS (SELECT 1 FROM uts.revocations
      WHERE kind = 'subject' AND subject_id = OLD.account_id AND revoked_at = now())
    OR (OLD.service_account_id IS NOT NULL AND (
      EXISTS (SELECT 1 FROM uts.revocations
        WHERE kind = 'subject' AND subject_id = OLD.service_account_id AND revoked_at = now())
      OR EXISTS (
        SELECT 1 FROM uts.audit_events AS audit
        JOIN uts.subject_operations AS receipt
          ON receipt.target = audit.account_id
          AND receipt.created_at = now()
          AND receipt.operation = 'membership_sync'
          AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
        WHERE audit.account_id = OLD.service_account_id
          AND audit.created_at = now()
          AND audit.txid = pg_current_xact_id()
          AND audit.event_type = 'ai.kilo.uts.org_member.removed'
          AND audit.event #>> '{data,attributes,org}' = OLD.org_id::text
      )
    ))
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
--> statement-breakpoint
RESET ROLE;
