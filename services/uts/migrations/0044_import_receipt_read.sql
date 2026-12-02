SET LOCAL ROLE uts_owner;

-- A read-only receipt for operator reconciliation. It names no credential and writes nothing.
CREATE FUNCTION uts.read_enrolled_bulk_import(p_environment text, p_subject text)
RETURNS TABLE (subject text, epoch uuid, source_version bigint, snapshot_digest text, applied boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT admission.subject::text, admission.epoch, admission.source_version,
    encode(admission.snapshot_digest, 'hex'), admission.applied
  FROM uts.web_authority_import_admissions AS admission
  WHERE admission.environment = p_environment AND admission.subject = p_subject
$$;

REVOKE ALL ON FUNCTION uts.read_enrolled_bulk_import(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.read_enrolled_bulk_import(text, text) TO uts_app;
