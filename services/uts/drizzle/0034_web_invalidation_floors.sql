CREATE TABLE "uts"."web_invalidation_floors" (
	"subject" text PRIMARY KEY NOT NULL,
	"source_version" bigint NOT NULL,
	"operation_id" uuid NOT NULL,
	CONSTRAINT "web_invalidation_floors_version_check" CHECK ("uts"."web_invalidation_floors"."source_version" BETWEEN 0 AND 9007199254740991)
);
--> statement-breakpoint
ALTER TABLE "uts"."revocations" ADD CONSTRAINT "revocations_not_in_future" CHECK ("uts"."revocations"."revoked_at" <= now());
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE(source_version, operation_id) ON uts.web_invalidation_floors TO uts_app;
--> statement-breakpoint
GRANT SELECT ON uts.web_invalidation_floors TO uts_import;
--> statement-breakpoint
GRANT UPDATE(revoked_at) ON uts.revocations TO uts_app, uts_import;
--> statement-breakpoint
GRANT UPDATE(legacy_credential_ref) ON uts.sign_in_methods TO uts_import;
--> statement-breakpoint
GRANT SELECT(imported_at) ON uts.accounts TO uts_app;
--> statement-breakpoint
CREATE FUNCTION uts.is_current_web_invalidation_receipt(id uuid, subject text, version bigint)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM uts.subject_operations AS receipt
    WHERE receipt.operation_id = id AND receipt.target = subject AND receipt.source_version = version
      AND receipt.xmin = pg_current_xact_id()::xid
      AND (receipt.operation IN (
        'revoke', 'end_browser_sessions', 'end_device_sessions', 'revoke_api_credentials',
        'credential_removal_sync', 'membership_sync'
      ) OR (receipt.operation = 'email_sync' AND EXISTS (
        SELECT 1 FROM uts.unconfirmed_mailbox_receipts AS mailbox
        WHERE mailbox.operation_id = receipt.operation_id AND mailbox.subject = receipt.target
          AND mailbox.xmin = pg_current_xact_id()::xid
      )))
  )
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.is_current_web_invalidation_receipt(uuid, text, bigint) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION uts.is_current_web_invalidation_receipt(uuid, text, bigint) TO uts_app;
--> statement-breakpoint
CREATE FUNCTION uts.guard_web_invalidation_floor() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.source_version < OLD.source_version THEN
      RAISE EXCEPTION 'Web invalidation floor cannot decrease' USING ERRCODE = '23514';
    END IF;
    IF NEW.source_version = OLD.source_version AND NEW.operation_id = OLD.operation_id
      AND NEW.subject = OLD.subject THEN
      RETURN NEW;
    END IF;
  END IF;
  IF NOT uts.is_current_web_invalidation_receipt(NEW.operation_id, NEW.subject, NEW.source_version) THEN
    RAISE EXCEPTION 'Web invalidation floor requires a current invalidation receipt' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_web_invalidation_floor() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER web_invalidation_floor_guard
BEFORE INSERT OR UPDATE ON uts.web_invalidation_floors
FOR EACH ROW EXECUTE FUNCTION uts.guard_web_invalidation_floor();
--> statement-breakpoint
CREATE FUNCTION uts.guard_revoked_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.revoked_at < OLD.revoked_at THEN
    RAISE EXCEPTION 'revocation publication time cannot decrease' USING ERRCODE = '40001';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_revoked_at() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER revocations_guard_revoked_at
BEFORE UPDATE OF revoked_at ON uts.revocations
FOR EACH ROW EXECUTE FUNCTION uts.guard_revoked_at();
--> statement-breakpoint
CREATE POLICY web_managed_sign_in_methods ON uts.sign_in_methods
AS RESTRICTIVE FOR INSERT TO uts_app WITH CHECK (EXISTS (
  SELECT 1 FROM uts.accounts AS account WHERE account.id = account_id AND account.imported_at IS NULL
));
--> statement-breakpoint
CREATE POLICY web_managed_passkeys ON uts.passkey_credentials
AS RESTRICTIVE FOR INSERT TO uts_app WITH CHECK (EXISTS (
  SELECT 1 FROM uts.accounts AS account WHERE account.id = account_id AND account.imported_at IS NULL
));
--> statement-breakpoint
ALTER POLICY sign_in_methods_authority_remove ON uts.sign_in_methods USING (
  provider = 'email' OR legacy_credential_ref IS NOT NULL OR EXISTS (
    SELECT 1 FROM uts.accounts AS account WHERE account.id = account_id AND account.imported_at IS NOT NULL
  )
);
--> statement-breakpoint
ALTER POLICY passkey_credentials_authority_remove ON uts.passkey_credentials USING (
  imported_at IS NOT NULL OR EXISTS (
    SELECT 1 FROM uts.accounts AS account WHERE account.id = account_id AND account.imported_at IS NOT NULL
  )
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.guard_authority_credential_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  authority_ref bytea;
  removed_mailbox text;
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
          AND effect_kind IN ('email', 'credential-removal'))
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
