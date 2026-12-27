SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- uts_import may flag and revoke bot keys, but only an org admin may keep them. Clear kept_at and
-- kept_by in a trigger when a previously kept key is re-flagged so the import role does not need to
-- set them. The column UPDATE grant on kept_at and kept_by remains until no deployed Worker sends
-- them in the SET list; the trigger below rejects keeps from the import role meanwhile.
CREATE OR REPLACE FUNCTION uts.guard_bot_key_keep_deadline() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF current_user = 'uts_import' OR pg_has_role(current_user, 'uts_import', 'USAGE') THEN
    RAISE EXCEPTION 'the import role cannot keep a bot key' USING ERRCODE = '42501';
  END IF;
  IF OLD.flagged_at <= now() - interval '168 hours' OR OLD.expires_at <= now()
    OR NEW.flagged_at IS DISTINCT FROM OLD.flagged_at THEN
    RAISE EXCEPTION 'a lapsed bot key cannot be kept or have its deadline reset'
      USING ERRCODE = '23514', CONSTRAINT = 'bot_key_keep_deadline';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.clear_kept_bot_key_on_reflag() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.kept_at := NULL;
  NEW.kept_by := NULL;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.clear_kept_bot_key_on_reflag() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER org_bot_keys_clear_kept_on_reflag
  BEFORE UPDATE ON uts.org_bot_keys
  FOR EACH ROW WHEN (
    OLD.status = 'kept'
    AND NEW.status = 'flagged'
    AND NEW.flagged_at = now()
    AND NEW.kept_at IS NOT DISTINCT FROM OLD.kept_at
    AND NEW.kept_by IS NOT DISTINCT FROM OLD.kept_by
  )
  EXECUTE FUNCTION uts.clear_kept_bot_key_on_reflag();
