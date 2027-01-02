#!/usr/bin/env bash
# Local identity-store Postgres for development and tests.
#
#   scripts/local-db.sh up     start the container, create the admin login and the `uts` database
#   scripts/local-db.sh down   remove the container
#
# The image is pinned to Postgres 17.12, the release that the Supabase identity-store project runs
# (Supabase Postgres 17). The admin login mirrors Supabase's `postgres` login: CREATEROLE and
# CREATEDB but not SUPERUSER, so the migrations prove they need no superuser. Every password here
# is a synthetic local value.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=local-postgres.env
source "$script_dir/local-postgres.env"

container="${UTS_PG_CONTAINER:-uts-store-postgres}"
port="${UTS_PG_PORT:-$DEFAULT_UTS_PG_PORT}"
admin_database="${UTS_PG_DATABASE:-$LOCAL_ADMIN_DATABASE}"
admin_user="${UTS_ADMIN_USER:-$LOCAL_ADMIN_USER}"
admin_login="${UTS_ADMIN_PASSWORD:-$LOCAL_ADMIN_PASSWORD}"
superuser_password="${UTS_PG_SUPERUSER_PASSWORD:-uts-local-superuser}"
default_image="postgres:17.12"
# OCI index digest for postgres:17.12, used by the CI service container.
pinned_image="postgres@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9"
image="${UTS_PG_IMAGE:-$default_image}"

case "${1:-}" in
  up)
    identifier='^[A-Za-z_][A-Za-z0-9_]*$'
    if [[ ! $admin_user =~ $identifier || ! $admin_database =~ $identifier ]]; then
      echo 'UTS_ADMIN_USER and UTS_PG_DATABASE must be valid local identifiers' >&2
      exit 1
    fi
    if docker container inspect "$container" >/dev/null 2>&1; then
      running_image="$(docker container inspect --format '{{.Config.Image}}' "$container")"
      if [[ "$running_image" != "$default_image" && "$running_image" != "$pinned_image" && "$running_image" != "$image" ]]; then
        echo "$container runs $running_image, not $default_image (or $pinned_image); run '$0 down' first" >&2
        exit 1
      fi
    else
      POSTGRES_PASSWORD="$superuser_password" docker run --detach --name "$container" \
        --label "kilo.isolated.instance=${KILO_ISOLATED_INSTANCE:-none}" \
        --publish "${LOCAL_ADMIN_HOST}:${port}:5432" \
        --env POSTGRES_PASSWORD \
        "$image" -c max_connections=200 >/dev/null
    fi
    docker start "$container" >/dev/null
    # The image's first-boot server listens only on its socket, so wait for TCP.
    until docker exec "$container" pg_isready --quiet --host "$LOCAL_ADMIN_HOST" --username postgres; do
      sleep 0.5
    done
    UTS_ADMIN_PASSWORD="$admin_login" docker exec --interactive --env UTS_ADMIN_PASSWORD "$container" \
      psql --quiet --set ON_ERROR_STOP=1 --host "$LOCAL_ADMIN_HOST" --username postgres \
        --set admin_user="$admin_user" \
        --set admin_database="$admin_database" <<'SQL'
\getenv admin_login UTS_ADMIN_PASSWORD
SELECT format('CREATE ROLE %I LOGIN CREATEROLE CREATEDB PASSWORD %L', :'admin_user', :'admin_login')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'admin_user')
\gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'admin_database', :'admin_user')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'admin_database')
\gexec
SQL
    ;;
  down)
    docker rm --force "$container" >/dev/null
    ;;
  *)
    echo "usage: $0 up|down" >&2
    exit 2
    ;;
esac
