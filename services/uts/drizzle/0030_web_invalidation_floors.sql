CREATE TABLE "uts"."web_invalidation_floors" (
	"subject" text PRIMARY KEY NOT NULL,
	"source_version" bigint NOT NULL,
	"operation_id" uuid NOT NULL,
	CONSTRAINT "web_invalidation_floors_version_check" CHECK ("uts"."web_invalidation_floors"."source_version" BETWEEN 0 AND 9007199254740991)
);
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
