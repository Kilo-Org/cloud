-- The notifications Worker's positive liveness read for mobile delivery registrations
-- (`POST /internal/grants/live`, scope `uts:grants.live.read`).
--
-- * `uts.live_mobile_grants` takes exact (account, grant) pairs and returns the pairs whose
--   `kilo-mobile` refresh grant is live now: grant, device session and account active, and before
--   both the idle and the absolute expiry. It never lists an account's grants: a pair whose grant
--   belongs to another account, another client or no row at all is simply absent.
-- * It reads the primary, so a committed logout is never reported live. It writes nothing.
-- * At most 200 pairs per call (the route refuses more); a caller treats pairs it could not ask
--   about as not live.

SET LOCAL ROLE uts_owner;

CREATE FUNCTION uts.live_mobile_grants(p_account_ids text[], p_grant_ids uuid[])
RETURNS TABLE (account_id text, grant_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM uts.require_inputs('uts.live_mobile_grants',
    p_account_ids IS NOT NULL AND p_grant_ids IS NOT NULL
    AND cardinality(p_account_ids) = cardinality(p_grant_ids)
    AND cardinality(p_grant_ids) <= 200
    AND array_position(p_account_ids, NULL) IS NULL
    AND array_position(p_grant_ids, NULL) IS NULL);
  RETURN QUERY
    SELECT DISTINCT grant_row.account_id::text, grant_row.id
    FROM unnest(p_account_ids, p_grant_ids) AS pair (account_id, grant_id)
    JOIN uts.refresh_grants AS grant_row
      ON grant_row.id = pair.grant_id AND grant_row.account_id = pair.account_id
    JOIN uts.device_sessions AS session ON session.id = grant_row.device_session_id
    JOIN uts.accounts AS account ON account.id = grant_row.account_id
    WHERE grant_row.client_id = 'kilo-mobile'
      AND grant_row.status = 'active'
      AND session.status = 'active'
      AND account.status = 'active'
      AND grant_row.idle_expires_at > now()
      AND grant_row.expires_at > now();
END
$$;

GRANT EXECUTE ON FUNCTION uts.live_mobile_grants(text[], uuid[]) TO uts_app;
