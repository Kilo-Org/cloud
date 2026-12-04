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

GRANT INSERT (id, primary_email) ON uts.accounts TO uts_app;
GRANT INSERT (org_id, account_id, role, event_version) ON uts.org_memberships TO uts_app;

ALTER TABLE uts.accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE uts.org_memberships ENABLE ROW LEVEL SECURITY;
CREATE POLICY accounts_app_read ON uts.accounts FOR SELECT TO uts_app USING (true);
CREATE POLICY org_memberships_app_read ON uts.org_memberships FOR SELECT TO uts_app USING (true);
-- Lane G's immutable column grants permit provisioning to lock existing rows.
CREATE POLICY accounts_app_lock ON uts.accounts FOR UPDATE TO uts_app USING (true);
CREATE POLICY org_memberships_app_lock ON uts.org_memberships FOR UPDATE TO uts_app USING (true);
CREATE POLICY accounts_bot_insert ON uts.accounts FOR INSERT TO uts_app WITH CHECK (
  (id ~ '^bot-ci-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND primary_email = 'ci-bot-' || substring(id FROM 8) || '@kilocode.internal')
  OR (id = 'bot-internal-benchmark' AND primary_email = 'benchmark-internal-bot@kilocode.internal')
  OR (id = 'bot-internal-bouncer-watch' AND primary_email = 'bouncer-watch-internal-bot@kilocode.internal')
);
CREATE POLICY org_memberships_bot_insert ON uts.org_memberships FOR INSERT TO uts_app WITH CHECK (
  role = 'member' AND event_version = 0 AND (
    account_id = 'bot-ci-' || org_id::text OR (
      org_id = '9d278969-5453-4ae3-a51f-a8d2274a7b56' AND
      account_id IN ('bot-internal-benchmark', 'bot-internal-bouncer-watch')
    )
  )
);
