#!/usr/bin/env bash
set -euo pipefail

here=$(cd -- "$(dirname -- "$0")" && pwd)
root=$(cd -- "$here/../../../.." && pwd)
migrations=$root/packages/db/src/migrations
image=pgvector/pgvector:pg18
db=m399_browser_acl
files=/tmp/m399-browser-acl
container=
previous_system=
unset DOCKER_HOST DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH

docker_local() { docker --host unix:///var/run/docker.sock "$@"; }
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
cleanup() {
  if [[ -n "$container" ]]; then
    docker_local rm -f "$container" >/dev/null
    container=
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

sql() {
  docker_local exec -i --user postgres "$container" env -i PATH=/usr/lib/postgresql/18/bin:/usr/bin:/bin \
    psql -X -qAt -v ON_ERROR_STOP=1 -h /var/run/postgresql -U postgres -d "$db" "$@"
}

start_cluster() {
  local order=$1 name="m399-browser-acl-$1-$(openssl rand -hex 6)" observed system ready=false
  local image_id created attempt
  image_id=$(docker_local image inspect --format '{{.Id}}' "$image")
  created=$(docker_local run -d --pull=never --name "$name" --network none \
    --tmpfs /var/lib/postgresql --env POSTGRES_HOST_AUTH_METHOD=trust \
    --env POSTGRES_USER=postgres --env POSTGRES_DB="$db" "$image_id" \
    -c "cluster_name=$name" -c listen_addresses=)
  [[ "$created" =~ ^[a-f0-9]{64}$ ]] || fail 'invalid Docker create receipt'
  container=$created
  observed=$(docker_local inspect --format '{{.Id}} {{.Name}} {{.Image}} {{.HostConfig.NetworkMode}} {{len .HostConfig.PortBindings}} {{.State.Running}}' "$container")
  [[ "$observed" == "$container /$name $image_id none 0 true" ]] || fail 'Docker identity or socket-only isolation mismatch'
  for ((attempt = 0; attempt < 50; attempt++)); do
    if [[ $(docker_local exec --user postgres "$container" cat /proc/1/comm 2>/dev/null) == postgres ]] &&
      sql -c 'SELECT 1' >/dev/null 2>&1; then
      ready=true
      break
    fi
    sleep 0.2
  done
  [[ "$ready" == true ]] || fail 'fixture Postgres did not start'
  system=$(sql -v expected_db="$db" -v expected_cluster="$name" <<'SQL'
SELECT system_identifier FROM pg_catalog.pg_control_system()
WHERE current_database() = :'expected_db'
  AND current_setting('cluster_name') = :'expected_cluster'
  AND session_user = 'postgres' AND current_user = 'postgres'
  AND current_setting('server_version_num')::int / 10000 = 18
  AND current_setting('listen_addresses') = ''
  AND inet_server_addr() IS NULL AND NOT pg_is_in_recovery()
  AND to_regclass('public.web_browser_authorities') IS NULL
  AND to_regclass('public.web_browser_continuations') IS NULL
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname IN ('kilo_lease_replica_read', 'uts_reader'));
SQL
  )
  [[ "$system" =~ ^[0-9]+$ && "$system" != "$previous_system" ]] || fail 'database identity or freshness mismatch'
  previous_system=$system
  printf 'fixture %s: container=%s db=%s system=%s, network none, socket only\n' "$order" "$container" "$db" "$system"

  docker_local exec "$container" mkdir -m 755 "$files"
  docker_local cp "$here/setup.sql" "$container:$files/setup.sql"
  docker_local cp "$here/report.sql" "$container:$files/report.sql"
  docker_local cp "$here/browser-acl-matrix.sql" "$container:$files/matrix.sql"
  docker_local cp "$migrations/0391_burly_texas_twister.sql" "$container:$files/0391.sql"
  docker_local cp "$migrations/0392_restrict_web_browser_readers.sql" "$container:$files/0392.sql"
}

setup_lease() {
  sql -v replica_admin_password=browser-acl-disposable-fixture-only -f "$files/setup.sql" >/dev/null
  sql <<'SQL'
CREATE ROLE browser_acl_fixture_lease NOLOGIN INHERIT;
GRANT kilo_lease_replica_read TO browser_acl_fixture_lease;
SQL
}

expect_denied() {
  local role=$1 relation=$2 output
  if output=$(sql -v VERBOSITY=verbose -c "SET ROLE $role" -c "SELECT * FROM public.$relation" 2>&1); then
    fail "$role unexpectedly read public.$relation"
  fi
  [[ "$output" == *"42501: permission denied for table $relation"* ]] || fail "unexpected refusal for $role/public.$relation: $output"
}

for order in setup-first migration-first; do
  start_cluster "$order"
  sql <<'SQL'
CREATE TABLE public.browser_acl_existing (marker int);
INSERT INTO public.browser_acl_existing VALUES (1);
CREATE VIEW public.browser_acl_view AS SELECT marker FROM public.browser_acl_existing;
CREATE MATERIALIZED VIEW public.browser_acl_matview AS SELECT marker FROM public.browser_acl_existing;
CREATE TABLE public.browser_acl_partitioned (marker int) PARTITION BY RANGE (marker);
CREATE FOREIGN DATA WRAPPER browser_acl_stub;
CREATE SERVER browser_acl_stub FOREIGN DATA WRAPPER browser_acl_stub;
CREATE FOREIGN TABLE public.browser_acl_foreign (marker int) SERVER browser_acl_stub;
CREATE SEQUENCE public.browser_acl_sequence;
SQL
  if [[ "$order" == setup-first ]]; then setup_lease; fi
  sql -f "$files/0391.sql"
  if [[ "$order" == setup-first ]]; then
    expect_denied browser_acl_fixture_lease web_browser_authorities
    expect_denied browser_acl_fixture_lease web_browser_continuations
  else
    for role_case in neither lease-only uts-only both; do
      has_lease=false
      has_uts=false
      if [[ "$role_case" == lease-only || "$role_case" == both ]]; then has_lease=true; fi
      if [[ "$role_case" == uts-only || "$role_case" == both ]]; then has_uts=true; fi
      sql -v has_lease="$has_lease" -v has_uts="$has_uts" -f "$files/matrix.sql" >/dev/null
      printf 'PASS optional roles: %s\n' "$role_case"
    done
  fi
  sql <<'SQL'
CREATE ROLE browser_acl_fixture_web NOLOGIN;
GRANT USAGE ON SCHEMA public TO browser_acl_fixture_web;
GRANT SELECT, UPDATE ON TABLE public.web_browser_authorities, public.web_browser_continuations TO browser_acl_fixture_web;
SQL
  sql -f "$files/0392.sql" >/dev/null
  if [[ "$order" == migration-first ]]; then setup_lease; fi
  expect_denied browser_acl_fixture_lease web_browser_authorities
  expect_denied browser_acl_fixture_lease web_browser_continuations
  sql <<'SQL'
CREATE TABLE public.browser_acl_future (marker int);
INSERT INTO public.browser_acl_future VALUES (2);
SQL
  expect_denied browser_acl_fixture_lease browser_acl_future
  [[ $(sql -c 'SET ROLE browser_acl_fixture_lease' -c 'SELECT marker FROM public.browser_acl_existing') == 1 ]] ||
    fail 'lease lost ordinary existing table access'
  [[ $(sql <<'SQL'
SELECT bool_and(has_table_privilege('browser_acl_fixture_lease', relation, 'SELECT'))
  AND NOT has_sequence_privilege('browser_acl_fixture_lease', 'public.browser_acl_sequence', 'SELECT')
FROM unnest(ARRAY[
  'public.browser_acl_view', 'public.browser_acl_matview', 'public.browser_acl_partitioned', 'public.browser_acl_foreign'
]) AS r(relation);
SQL
  ) == t ]] || fail 'setup changed eligible relation types or granted sequence access'
  sql <<'SQL'
GRANT SELECT ON TABLE public.browser_acl_future TO kilo_lease_replica_read;
SET ROLE browser_acl_fixture_web;
SELECT * FROM public.web_browser_authorities LIMIT 0;
SELECT * FROM public.web_browser_continuations LIMIT 0;
UPDATE public.web_browser_authorities SET binding_hash = binding_hash WHERE false;
UPDATE public.web_browser_continuations SET binding_hash = binding_hash WHERE false;
SQL
  [[ $(sql -c 'SET ROLE browser_acl_fixture_lease' -c 'SELECT marker FROM public.browser_acl_future') == 2 ]] ||
    fail 'explicit forward grant did not restore eligible read access'
  printf 'PASS %s: both browser tables denied, explicit Web access and eligible relation grants preserved\n' "$order"
  cleanup
done
