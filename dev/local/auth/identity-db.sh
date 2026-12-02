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
ALTER ROLE uts_pat_a PASSWORD 'uts-local-pat';
ALTER ROLE uts_reader_a PASSWORD 'uts-local-reader';
INSERT INTO uts.accounts (id, primary_email)
VALUES ('dev:uts-local', 'local-developer@example.test') ON CONFLICT (id) DO NOTHING;
SQL
