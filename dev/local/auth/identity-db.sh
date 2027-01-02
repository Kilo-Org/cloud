#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../../services/uts"
offset="${KILO_PORT_OFFSET:-0}"
if [[ "$offset" == auto ]]; then offset=0; fi
if [[ ! "$offset" =~ ^[0-9]{1,4}$ ]] || (( 10#$offset > 5000 )); then
  echo 'KILO_PORT_OFFSET must be auto or an integer between 0 and 5000' >&2
  exit 1
fi
offset=$((10#$offset))
container=kilo-dev-identity-postgres
if (( offset > 0 )); then container="${container}-${offset}"; fi
export UTS_PG_CONTAINER="${UTS_PG_CONTAINER:-$container}"
export UTS_PG_PORT="${UTS_PG_PORT:-$((55432 + offset))}"
export UTS_PG_DATABASE="${UTS_PG_DATABASE:-uts}"
export UTS_PG_APP_A_PASSWORD="${UTS_PG_APP_A_PASSWORD:-uts-local-app}"
export UTS_PG_PAT_A_PASSWORD="${UTS_PG_PAT_A_PASSWORD:-uts-local-pat}"
export UTS_PG_READER_A_PASSWORD="${UTS_PG_READER_A_PASSWORD:-uts-local-reader}"
export UTS_PG_IMPORT_PASSWORD="${UTS_PG_IMPORT_PASSWORD:-uts-local-import}"
bash scripts/local-db.sh up >/dev/null
../../node_modules/.bin/tsx scripts/migrate-local.ts --apply
# This container is not the UTS test suite's container; its role passwords persist across restarts.
docker exec --interactive "$UTS_PG_CONTAINER" \
  psql --quiet --set ON_ERROR_STOP=1 --username postgres --dbname "$UTS_PG_DATABASE" \
    --set app_password="$UTS_PG_APP_A_PASSWORD" \
    --set pat_password="$UTS_PG_PAT_A_PASSWORD" \
    --set reader_password="$UTS_PG_READER_A_PASSWORD" \
    --set import_password="$UTS_PG_IMPORT_PASSWORD" <<'SQL'
ALTER ROLE uts_app_a PASSWORD :'app_password';
ALTER ROLE uts_import PASSWORD :'import_password';
ALTER ROLE uts_pat_a PASSWORD :'pat_password';
ALTER ROLE uts_reader_a PASSWORD :'reader_password';
INSERT INTO uts.accounts (id, primary_email)
VALUES ('dev:uts-local', 'local-developer@example.test') ON CONFLICT (id) DO NOTHING;

-- The local benchmark Worker mints its catalog tokens for this bot. Seed the account; its
-- organization membership lives in Web, which UTS reads live, so nothing is mirrored here.
INSERT INTO uts.accounts (id, primary_email)
VALUES ('bot-internal-benchmark', 'benchmark-internal-bot@kilocode.internal')
ON CONFLICT (id) DO NOTHING;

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
