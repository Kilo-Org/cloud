SET LOCAL ROLE uts_owner;

-- Only answer the CI bot tombstone probe; don't grant access to the tombstone ledger.
CREATE FUNCTION uts.ci_bot_tombstoned(p_account_id text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_account_id ~ '^bot-ci-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND EXISTS (SELECT 1 FROM uts.subject_tombstones WHERE subject = p_account_id)
$$;

REVOKE ALL ON FUNCTION uts.ci_bot_tombstoned(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.ci_bot_tombstoned(text) TO uts_app;
