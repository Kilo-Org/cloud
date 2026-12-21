SET LOCAL ROLE uts_owner;

-- The return path of a live guided continuation whose resume the Web app already prepared. The
-- Web app reads it to find the one `kilo-web` authorization the move interrupted.
CREATE FUNCTION uts.read_guided_signin_return(p_environment text, p_flow_id uuid)
RETURNS TABLE (return_to text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT continuation.return_to
  FROM uts.guided_signin_continuations AS continuation
  WHERE continuation.environment = p_environment AND continuation.flow_id = p_flow_id
    AND continuation.expires_at > now()
    AND EXISTS (
      SELECT 1 FROM uts.guided_resume_grants AS held
      WHERE held.environment = p_environment AND held.flow_id = continuation.flow_id
    );
$$;

GRANT EXECUTE ON FUNCTION uts.read_guided_signin_return(text, uuid) TO uts_app;
