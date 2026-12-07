#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../../services/uts"
export UTS_PG_CONTAINER=kilo-dev-identity-postgres UTS_PG_PORT=55432
bash scripts/local-db.sh up >/dev/null
../../node_modules/.bin/tsx scripts/migrate-local.ts --apply
# This container is not the UTS test suite's container; its role passwords persist across restarts.
docker exec --interactive "$UTS_PG_CONTAINER" \
  psql --quiet --set ON_ERROR_STOP=1 --username postgres --dbname uts <<'SQL'
ALTER ROLE uts_app_a PASSWORD 'uts-local-app';
ALTER ROLE uts_import PASSWORD 'uts-local-import';
ALTER ROLE uts_pat_a PASSWORD 'uts-local-pat';
ALTER ROLE uts_reader_a PASSWORD 'uts-local-reader';
INSERT INTO uts.accounts (id, primary_email)
VALUES ('dev:uts-local', 'local-developer@example.test') ON CONFLICT (id) DO NOTHING;

-- The local benchmark Worker mints its catalog tokens for this bot. Seed the account and
-- its membership in the org named by UTS BOT_TOKEN_POLICIES idempotently.
INSERT INTO uts.accounts (id, primary_email)
VALUES ('bot-internal-benchmark', 'benchmark-internal-bot@kilocode.internal')
ON CONFLICT (id) DO NOTHING;
INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
VALUES (
  '9d278969-5453-4ae3-a51f-a8d2274a7b56',
  'bot-internal-benchmark',
  'member',
  0
)
ON CONFLICT (org_id, account_id) DO NOTHING;

CREATE SCHEMA IF NOT EXISTS kilo_dev_fixture;
REVOKE ALL ON SCHEMA kilo_dev_fixture FROM PUBLIC;
GRANT USAGE ON SCHEMA kilo_dev_fixture TO uts_app_a;
CREATE OR REPLACE FUNCTION kilo_dev_fixture.active_account_matches(account_id text, email text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT $2 ~* '@([a-z0-9-]+\.)*example\.(com|test)$' AND EXISTS (
    SELECT 1 FROM uts.account_of_email($2) AS account
    WHERE account.id = $1 AND account.status = 'active'
  );
$$;
REVOKE ALL ON FUNCTION kilo_dev_fixture.active_account_matches(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kilo_dev_fixture.active_account_matches(text, text) TO uts_app_a;
SQL
