RESET ROLE;
--> statement-breakpoint
DO $import_role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'uts_import') THEN
    CREATE ROLE uts_import LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$import_role$;
--> statement-breakpoint
ALTER ROLE uts_import SET idle_in_transaction_session_timeout = '10s';
--> statement-breakpoint
ALTER ROLE uts_import SET statement_timeout = '5s';
--> statement-breakpoint
ALTER ROLE uts_import SET transaction_timeout = '10s';
--> statement-breakpoint
GRANT uts_import TO uts_owner WITH INHERIT TRUE, SET FALSE;
--> statement-breakpoint
SET LOCAL ROLE uts_owner;
--> statement-breakpoint
CREATE TABLE "uts"."web_account_mirrors" (
	"subject" text PRIMARY KEY NOT NULL,
	"source_version" bigint NOT NULL,
	"snapshot_hash" "bytea" NOT NULL,
	"deleted" boolean NOT NULL,
	"feed_entries" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "web_account_mirrors_subject_check" CHECK (length("uts"."web_account_mirrors"."subject") BETWEEN 1 AND 255),
	CONSTRAINT "web_account_mirrors_version_check" CHECK ("uts"."web_account_mirrors"."source_version" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "web_account_mirrors_hash_check" CHECK (octet_length("uts"."web_account_mirrors"."snapshot_hash") = 32)
);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (source_version, snapshot_hash, deleted, feed_entries)
  ON uts.web_account_mirrors TO uts_import;
--> statement-breakpoint
GRANT UPDATE (verified_email, sso_connection_id) ON uts.sign_in_methods TO uts_import;
--> statement-breakpoint
GRANT UPDATE (name) ON uts.passkey_credentials TO uts_import;
--> statement-breakpoint
CREATE POLICY sign_in_methods_mirror_insert ON uts.sign_in_methods FOR INSERT TO uts_import
  WITH CHECK (legacy_credential_ref IS NOT NULL AND EXISTS (
    SELECT 1 FROM uts.web_account_mirrors AS receipt
    JOIN uts.accounts AS account ON account.id = receipt.subject
    WHERE receipt.subject = account_id AND NOT receipt.deleted AND account.imported_at IS NOT NULL
      AND receipt.xmin = pg_current_xact_id()::xid
  ));
--> statement-breakpoint
CREATE POLICY passkey_credentials_mirror_insert ON uts.passkey_credentials FOR INSERT TO uts_import
  WITH CHECK (imported_at = now() AND EXISTS (
    SELECT 1 FROM uts.web_account_mirrors AS receipt
    JOIN uts.accounts AS account ON account.id = receipt.subject
    WHERE receipt.subject = account_id AND NOT receipt.deleted AND account.imported_at IS NOT NULL
      AND receipt.xmin = pg_current_xact_id()::xid
  ));
--> statement-breakpoint
GRANT UPDATE (credential_import_version) ON uts.accounts TO uts_import;
--> statement-breakpoint
CREATE FUNCTION uts.guard_web_mirror_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.credential_import_version IS NULL OR
    NEW.credential_import_version < OLD.credential_import_version OR NOT EXISTS (
    SELECT 1 FROM uts.web_account_mirrors AS receipt
    WHERE receipt.subject = NEW.id AND receipt.source_version = NEW.credential_import_version
      AND NOT receipt.deleted AND receipt.xmin = pg_current_xact_id()::xid
  ) THEN
    RAISE EXCEPTION 'credential import version requires a current mirror receipt' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_web_mirror_version() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER accounts_guard_web_mirror_version
BEFORE UPDATE OF credential_import_version ON uts.accounts
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_web_mirror_version();
