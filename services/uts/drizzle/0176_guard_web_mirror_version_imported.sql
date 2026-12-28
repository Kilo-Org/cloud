SET LOCAL ROLE uts_owner;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.guard_web_mirror_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.imported_at IS NULL OR
    NEW.credential_import_version IS NULL OR
    (OLD.credential_import_version IS NOT NULL AND
      NEW.credential_import_version < OLD.credential_import_version) OR NOT EXISTS (
    SELECT 1 FROM uts.web_account_mirrors AS receipt
    WHERE receipt.subject = NEW.id AND receipt.source_version = NEW.credential_import_version
      AND NOT receipt.deleted AND receipt.xmin = pg_current_xact_id()::xid
  ) THEN
    RAISE EXCEPTION 'credential import version requires a current mirror receipt' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
