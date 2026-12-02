SET LOCAL ROLE uts_owner;

-- Each relation's change is its own migrator transaction, ordered the way a
-- fresh prepare takes them (readiness in 0043, subject_operations in 0044,
-- authority_hold_effects in 0045). This file changes subject_tombstones and
-- then validates the effect bound; neither keeps the effects lock while the
-- other relation's lock is held.
CREATE FUNCTION uts.clear_deleted_web_import_admission() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM uts.web_authority_import_admissions WHERE subject = NEW.subject;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION uts.clear_deleted_web_import_admission() FROM PUBLIC, uts_app;

CREATE TRIGGER subject_tombstones_clear_web_import_admission
AFTER INSERT ON uts.subject_tombstones FOR EACH ROW WHEN (NEW.reason = 'account_deleted')
EXECUTE FUNCTION uts.clear_deleted_web_import_admission();

-- Validate the widened effect bound in a later statement, so no prepare and no
-- earlier migration waits behind the effects exclusive lock.
ALTER TABLE uts.authority_hold_effects VALIDATE CONSTRAINT authority_hold_effects_position_check;
