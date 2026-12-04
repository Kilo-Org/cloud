SET LOCAL ROLE uts_owner;

-- Restrict the tombstone probe to the bot identities the service can provision.
CREATE FUNCTION uts.ensurable_bot_tombstoned(p_account_id text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT (p_account_id ~ '^bot-ci-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    OR p_account_id IN ('bot-internal-benchmark', 'bot-internal-bouncer-watch'))
    AND EXISTS (SELECT 1 FROM uts.subject_tombstones WHERE subject = p_account_id)
$$;

REVOKE ALL ON FUNCTION uts.ensurable_bot_tombstoned(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.ensurable_bot_tombstoned(text) TO uts_app;
