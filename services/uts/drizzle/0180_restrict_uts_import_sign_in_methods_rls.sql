SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- Do not queue an ACCESS EXCLUSIVE lock behind active sign-in traffic. Each failed attempt
-- rolls back to the exception block's savepoint before waiting, as in migration 0178.
DO $$
BEGIN
  FOR attempt IN 1..60 LOOP
    BEGIN
      LOCK TABLE uts.sign_in_methods IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  FOR attempt IN 1..60 LOOP
    BEGIN
      LOCK TABLE uts.account_import_receipts IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
ALTER POLICY sign_in_methods_use ON uts.sign_in_methods TO uts_app;
--> statement-breakpoint
ALTER POLICY sign_in_methods_authority_remove ON uts.sign_in_methods TO uts_app;
--> statement-breakpoint
CREATE POLICY sign_in_methods_import_insert ON uts.sign_in_methods AS RESTRICTIVE FOR INSERT TO uts_import
  WITH CHECK (EXISTS (
    SELECT 1 FROM uts.accounts AS account
    WHERE account.id = sign_in_methods.account_id
      AND account.imported_at IS NOT NULL
      AND account.id !~ '^(uts_|bot-(ci|internal)-)'
  ));
--> statement-breakpoint
CREATE POLICY sign_in_methods_import_update ON uts.sign_in_methods FOR UPDATE TO uts_import
  USING (EXISTS (
    SELECT 1 FROM uts.accounts AS account
    WHERE account.id = sign_in_methods.account_id
      AND account.imported_at IS NOT NULL
      AND account.id !~ '^(uts_|bot-(ci|internal)-)'
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM uts.accounts AS account
    WHERE account.id = sign_in_methods.account_id
      AND account.imported_at IS NOT NULL
      AND account.id !~ '^(uts_|bot-(ci|internal)-)'
  ));
--> statement-breakpoint
CREATE POLICY sign_in_methods_import_delete ON uts.sign_in_methods FOR DELETE TO uts_import
  USING (EXISTS (
    SELECT 1 FROM uts.accounts AS account
    WHERE account.id = sign_in_methods.account_id
      AND account.imported_at IS NOT NULL
      AND account.id !~ '^(uts_|bot-(ci|internal)-)'
  ));
--> statement-breakpoint
DROP TRIGGER sign_in_method_proof ON uts.sign_in_methods;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sign_in_method_proof
  AFTER INSERT OR UPDATE OF verified_email, workos_connection_id, legacy_credential_ref
  ON uts.sign_in_methods DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.check_sign_in_method_proof();
--> statement-breakpoint
ALTER TABLE uts.account_import_receipts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY account_import_receipts_import_select ON uts.account_import_receipts FOR SELECT TO uts_import
  USING (EXISTS (
    SELECT 1 FROM uts.sign_in_methods AS method
    JOIN uts.accounts AS account ON account.id = method.account_id
    WHERE method.account_id = account_import_receipts.account_id
      AND method.provider = account_import_receipts.provider
      AND method.provider_subject = account_import_receipts.provider_subject
      AND account.imported_at IS NOT NULL
      AND account.id !~ '^(uts_|bot-(ci|internal)-)'
  ));
--> statement-breakpoint
CREATE POLICY account_import_receipts_import_insert ON uts.account_import_receipts FOR INSERT TO uts_import
  WITH CHECK (
    xid = pg_current_xact_id()
    AND EXISTS (
      SELECT 1 FROM uts.sign_in_methods AS method
      JOIN uts.accounts AS account ON account.id = method.account_id
      WHERE method.account_id = account_import_receipts.account_id
        AND method.provider = account_import_receipts.provider
        AND method.provider_subject = account_import_receipts.provider_subject
        AND account.imported_at IS NOT NULL
        AND account.id !~ '^(uts_|bot-(ci|internal)-)'
    )
  );
--> statement-breakpoint
CREATE POLICY account_import_receipts_import_update ON uts.account_import_receipts FOR UPDATE TO uts_import
  USING (EXISTS (
    SELECT 1 FROM uts.sign_in_methods AS method
    JOIN uts.accounts AS account ON account.id = method.account_id
    WHERE method.account_id = account_import_receipts.account_id
      AND method.provider = account_import_receipts.provider
      AND method.provider_subject = account_import_receipts.provider_subject
      AND account.imported_at IS NOT NULL
      AND account.id !~ '^(uts_|bot-(ci|internal)-)'
  ))
  WITH CHECK (
    xid = pg_current_xact_id()
    AND EXISTS (
      SELECT 1 FROM uts.sign_in_methods AS method
      JOIN uts.accounts AS account ON account.id = method.account_id
      WHERE method.account_id = account_import_receipts.account_id
        AND method.provider = account_import_receipts.provider
        AND method.provider_subject = account_import_receipts.provider_subject
        AND account.imported_at IS NOT NULL
        AND account.id !~ '^(uts_|bot-(ci|internal)-)'
    )
  );
