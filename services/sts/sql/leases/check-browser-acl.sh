#!/usr/bin/env bash
# Proves the browser credential tables are readable only by the Web application
# role after every shared Postgres migration and the STS lease setup.
#
# The check starts from an empty database, applies every migration in journal
# order, runs the lease setup the way it is operated, and then runs the
# assertion SQL in browser-acl-matrix.sql.
#
# CI supplies the disposable server: BROWSER_ACL_POSTGRES_CONTAINER names its
# postgres container. Locally, without it, the script uses the dev compose
# postgres.
set -euo pipefail

here=$(cd -- "$(dirname -- "$0")" && pwd)
root=$(cd -- "$here/../../../.." && pwd)
migrations=$root/packages/db/src/migrations
db="browser_acl_$(date +%s)_$RANDOM"
files=/tmp/browser-acl-$db
container=${BROWSER_ACL_POSTGRES_CONTAINER:-}

unset DOCKER_HOST DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH

if [[ -z "$container" ]]; then
  container=$(docker compose -f "$root/dev/docker-compose.yml" ps -q postgres)
  if [[ -z "$container" ]]; then
    echo 'start the dev postgres first: docker compose -f dev/docker-compose.yml up -d --wait postgres' >&2
    exit 1
  fi
fi

psql() {
  docker exec -i "$container" psql -X -q -v ON_ERROR_STOP=1 -U postgres "$@"
}

cleanup() {
  psql -d postgres -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" >/dev/null 2>&1 || true
  docker exec "$container" rm -rf "$files" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker exec "$container" mkdir -p "$files"
docker cp "$here/setup.sql" "$container:$files/setup.sql"
docker cp "$here/report.sql" "$container:$files/report.sql"
docker cp "$here/browser-acl-matrix.sql" "$container:$files/check.sql"

psql -d postgres -c "CREATE DATABASE \"$db\""
# uts_reader exists in production before 0392 runs, so this exercises 0392's
# revoke branch. anon and authenticated deliberately do not exist: the report
# covers them. 0407 names them behind to_regrole, so their absence is fine.
psql -d "$db" -c 'CREATE ROLE uts_reader NOLOGIN'
psql -d "$db" -c 'CREATE ROLE browser_acl_public_probe NOLOGIN'

# One session, as drizzle migrates: a concurrent-index migration closes the open
# transaction with COMMIT, builds the index outside one, then opens the next
# with BEGIN.
{
  echo 'BEGIN;'
  for migration in "$migrations"/*.sql; do
    printf '\n-- %s\n' "$(basename "$migration")"
    cat "$migration"
    echo
  done
  echo 'COMMIT;'
} | psql -d "$db"

# The lease setup runs after the migrations, as a later operation would, so its
# grant loop sees the browser tables and must exclude them; the assertion also
# checks the loop granted the ordinary tables.
psql -d "$db" -v replica_admin_password=browser-acl-disposable-fixture-only \
  -f "$files/setup.sql" >/dev/null

psql -d "$db" -f "$files/check.sql"
