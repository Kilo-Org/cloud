SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Allow uts_import to consume pending/exhausted sign-in email codes on mirror revocations
-- and mailbox moves so revocations never silently skip live codes.
GRANT SELECT (id, email, purpose, status), UPDATE (status, consumed_at) ON uts.email_codes TO uts_import;
--> statement-breakpoint
-- Allow uts_import to clear kept_at and kept_by when re-flagging a previously kept org bot key.
GRANT UPDATE (kept_at, kept_by) ON uts.org_bot_keys TO uts_import;
--> statement-breakpoint
-- Keep flagged_at immutable on already-flagged keys (preventing 7-day deadline extension),
-- while allowing a previously kept key to be re-flagged with a fresh flagged_at = now() when
-- its creator is later removed, blocked, or deleted.
DROP TRIGGER org_bot_keys_flag_time_fixed ON uts.org_bot_keys;
--> statement-breakpoint
CREATE TRIGGER org_bot_keys_flag_time_fixed
  BEFORE UPDATE ON uts.org_bot_keys
  FOR EACH ROW WHEN (
    OLD.flagged_at IS NOT NULL
    AND NEW.flagged_at IS DISTINCT FROM OLD.flagged_at
    AND NOT (
      OLD.status = 'kept'
      AND NEW.status = 'flagged'
      AND NEW.flagged_at = now()
      AND NEW.kept_at IS NULL
      AND NEW.kept_by IS NULL
    )
  )
  EXECUTE FUNCTION uts.refuse_reopening('flagged_at');
--> statement-breakpoint

-- Allow re-flagging a previously kept org bot key when its creator is later removed, blocked,
-- or deleted, while requiring kept_at and kept_by to be cleared to satisfy the table CHECK.
CREATE OR REPLACE FUNCTION uts.check_credential_lifecycle_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  credential_kind text := CASE TG_TABLE_NAME WHEN 'personal_access_tokens' THEN 'pat' ELSE 'bot_key' END;
  id_field text := CASE credential_kind WHEN 'pat' THEN 'patId' ELSE 'botKeyId' END;
  verb text;
  stored_event record;
BEGIN
  IF TG_OP = 'UPDATE'
    AND TG_TABLE_NAME IN ('personal_access_tokens', 'org_bot_keys')
    AND OLD.status = NEW.status
    AND OLD.status::text IN ('active', 'kept', 'flagged')
    AND NEW.last_used_at IS NOT NULL
    AND isfinite(NEW.last_used_at)
    AND NEW.last_used_at >= OLD.created_at
    AND (OLD.last_used_at IS NULL OR NEW.last_used_at > OLD.last_used_at)
    AND NEW.last_used_at <= now()
    AND (to_jsonb(NEW) - 'last_used_at') = (to_jsonb(OLD) - 'last_used_at') THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'INSERT' THEN
    verb := 'created';
  ELSIF OLD.status <> 'revoked' AND NEW.status = 'revoked' AND NEW.revoked_at = now() THEN
    verb := 'revoked';
  ELSIF credential_kind = 'bot_key' THEN
    IF OLD.status IN ('active', 'kept') AND NEW.status = 'flagged' AND NEW.flagged_at = now()
      AND NEW.kept_at IS NULL AND NEW.kept_by IS NULL THEN
      verb := 'flagged';
    ELSIF OLD.status = 'flagged' AND NEW.status = 'kept' AND NEW.kept_at = now() THEN
      verb := 'kept';
    END IF;
  END IF;

  IF verb IS NULL THEN
    RAISE EXCEPTION 'invalid credential lifecycle change' USING ERRCODE = '23514';
  END IF;

  SELECT event.event_id, event.account_id INTO stored_event FROM uts.audit_events AS event
  WHERE event.created_at = now() AND event.txid = pg_current_xact_id()
    AND event.shard = ANY (ARRAY[0,1,2,3,4,5,6,7]::smallint[])
    AND ((event.event_type = 'ai.kilo.uts.' || credential_kind || '.' || verb
      AND event.event #>> ARRAY['data', 'attributes', id_field] = NEW.id::text)
      OR (credential_kind = 'pat' AND verb = 'revoked' AND event.account_id = (to_jsonb(NEW) ->> 'account_id')
        AND event.event_type IN ('ai.kilo.uts.subject.revoked', 'ai.kilo.uts.api_credentials.revoked')))
    AND (verb <> 'kept' OR event.account_id = (to_jsonb(NEW) ->> 'kept_by'))
    AND event.event #>> '{data,outcome}' = 'success';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'credential lifecycle change needs an audit event' USING ERRCODE = '23514';
  END IF;

  IF verb = 'created' AND NOT EXISTS (
    SELECT 1 FROM uts.notices AS notice
    WHERE notice.audit_event_id = stored_event.event_id AND notice.kind = 'credential_created'
      AND notice.account_id = stored_event.account_id AND notice.created_at = now()
      AND notice.details ->> id_field = NEW.id::text
  ) THEN
    RAISE EXCEPTION 'credential creation needs a notice' USING ERRCODE = '23514';
  END IF;
  IF verb = 'revoked' AND NOT EXISTS (
    SELECT 1 FROM uts.revocations AS entry
    WHERE entry.kind = credential_kind::uts.revocation_kind AND entry.subject_id = NEW.id::text
      AND entry.feed_expires_at >= NEW.revoked_at + interval '15 minutes'
  ) THEN
    RAISE EXCEPTION 'credential revocation needs a feed entry' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint

-- As in 0073, also allow a mailbox move into an SSO-required domain (`email_sync` with
-- `removedNonSsoAuthorizationCodes > 0` in the same transaction's `primary_email.sessions_revoked`
-- audit) to delete issued non-SSO / foreign-SSO / unbound-SSO authorization codes.
CREATE OR REPLACE FUNCTION uts.guard_authorization_code_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.expires_at < now() - interval '1 hour' OR (OLD.status = 'issued' AND (
    EXISTS (SELECT 1 FROM uts.revocations
      WHERE kind = 'subject' AND subject_id = OLD.account_id AND revoked_at = now())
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
  )) OR (OLD.status = 'issued' AND OLD.client_kind = 'first_party' AND OLD.client_id <> 'kilo-web' AND EXISTS (
    SELECT 1 FROM uts.subject_operations AS receipt
    JOIN uts.audit_events AS audit ON audit.account_id = receipt.target AND audit.created_at = now()
      AND audit.txid = pg_current_xact_id() AND audit.event_type = 'ai.kilo.uts.device_sessions.ended'
      AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
      AND audit.event #>> '{data,attributes,reason}' = 'apple_consent_revoked'
    WHERE receipt.target = OLD.account_id AND receipt.operation = 'end_device_sessions' AND receipt.created_at = now()
  )) THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'OAuth row remains live or within its replay window' USING ERRCODE = '23514';
END
$$;
