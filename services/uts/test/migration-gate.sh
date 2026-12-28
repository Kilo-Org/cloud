#!/usr/bin/env bash
set -euo pipefail

source scripts/local-postgres.env

fixture=$(mktemp -d)
checkout_home=$(mktemp -d "$PWD/.uts-migration-gate.XXXXXX")
operator_home="$fixture/operator"
policy_suffix=.config/kilo/uts-migration-target.json
policy="$operator_home/$policy_suffix"
checkout_policy="$checkout_home/$policy_suffix"
name="uts-migration-gate-${fixture##*.}"
local_name="$name-local"
if [[ -n "${UTS_PG_IMAGE:-}" ]]; then
  image="$UTS_PG_IMAGE"
elif [[ -n "${UTS_PG_CONTAINER:-}" ]]; then
  image=$(docker container inspect --format '{{.Config.Image}}' "$UTS_PG_CONTAINER")
elif docker image inspect postgres:17.12 >/dev/null 2>&1; then
  image=postgres:17.12
else
  pinned_image=$(awk '/^pinned_image=/{gsub(/^pinned_image="|"/, ""); print; exit}' scripts/local-db.sh)
  if [[ -n "$pinned_image" ]] && docker image inspect "$pinned_image" >/dev/null 2>&1; then
    image="$pinned_image"
  else
    image=postgres:17.12
  fi
fi
project=abcdefghijklmnopqrst
other_project=tsrqponmlkjihgfedcba
host="db.$project.supabase.co"
other_host="db.$other_project.supabase.co"
pooler=aws-0-eu-central-1.pooler.supabase.com
other_pooler=aws-1-eu-west-1.pooler.supabase.com
pooler_user="postgres.$project"
password=$(openssl rand -hex 24)

holder=
holder_backend=
holder_fifo=
cleanup() {
  if [[ -n $holder_backend ]] && [[ $holder_backend =~ ^[0-9]+$ ]]; then
    query "SELECT pg_terminate_backend($holder_backend)" >/dev/null 2>&1 || true
  fi
  if [[ -n $holder_fifo ]]; then
    exec 9>&-
  fi
  if [[ -n $holder ]]; then
    kill "$holder" 2>/dev/null || true
    wait "$holder" 2>/dev/null || true
  fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker rm -f "$local_name" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
  rm -rf "$fixture" "$checkout_home"
}
trap cleanup EXIT
mkdir -m 700 "$operator_home" "$operator_home/.config" "${policy%/*}" \
  "$checkout_home/.config" "${checkout_policy%/*}"

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$host" \
  -addext "subjectAltName=DNS:$host,DNS:$pooler,DNS:$other_pooler" -keyout "$fixture/server.key" \
  -out "$fixture/server.crt" 2>/dev/null
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=Unrelated test CA' \
  -keyout "$fixture/unrelated.key" -out "$fixture/unrelated.crt" 2>/dev/null
chmod 600 "$fixture/server.key"
docker run --rm --pull never --network none -v "$fixture:/tls" "$image" \
  chown 999:999 /tls/server.key
docker network create --internal "$name" >/dev/null
docker run --detach --pull never --network "$name" --name "$name" \
  --env "POSTGRES_PASSWORD=$password" \
  -v "$fixture/server.key:/tls/server.key:ro" -v "$fixture/server.crt:/tls/server.crt:ro" \
  "$image" -c ssl=on -c ssl_cert_file=/tls/server.crt -c ssl_key_file=/tls/server.key >/dev/null

fixture_ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$name")
# Give the verified launcher a disposable OS-account home and local DNS mapping only in its
# mount namespace; never change the runner's real policy, accounts, or name resolution.
printf '%s %s %s %s %s\n' "$fixture_ip" "$host" "$other_host" "$pooler" "$other_pooler" >"$fixture/hosts"
printf '%s\n' 'hosts: files' 'passwd: files' >"$fixture/nsswitch.conf"
fixture_uid=$(id -u)
fixture_gid=$(id -g)

query() {
  docker exec -e "PGPASSWORD=$password" -e "PGHOST=$host" -e PGHOSTADDR=127.0.0.1 \
    -e PGSSLMODE=verify-full -e PGSSLROOTCERT=/tls/server.crt "$name" \
    psql -XAt -v ON_ERROR_STOP=1 -U postgres -d postgres -c "$1"
}
for ((attempt = 0; attempt < 50; attempt++)); do
  if docker exec "$name" pg_isready --quiet --host 127.0.0.1 --username postgres; then break; fi
  sleep 0.2
done
[[ $(query 'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()') == t ]]

write_target() {
  local digest
  digest=$(sha256sum "$2")
  jq -cn --arg ref "$1" --arg ca "${digest%% *}" --arg pooler "${4-}" \
    '{projectRef: $ref, caSha256: $ca} + if $pooler == "" then {} else {poolerHost: $pooler} end' >"$3"
  chmod 600 "$3"
}
write_target "$project" "$fixture/server.crt" "$checkout_policy"

run_gate() {
  local endpoint=$1 ca=$2
  shift 2
  printf 'uts-fixture:x:%s:%s::%s:/bin/sh\n' "$fixture_uid" "$fixture_gid" \
    "${fixture_home:-$operator_home}" >"$fixture/passwd"
  HOME="$checkout_home" XDG_CONFIG_HOME="$checkout_home/.config" \
    UTS_MIGRATION_TARGET_FILE="$checkout_policy" \
    UTS_MIGRATION_DATABASE_URL="postgres://${fixture_user:-postgres}:$password@$endpoint/postgres?sslmode=verify-full&sslrootcert=$ca" \
    sudo --preserve-env=HOME,XDG_CONFIG_HOME,UTS_MIGRATION_TARGET_FILE,UTS_MIGRATION_DATABASE_URL \
    unshare --mount --propagation private /bin/sh -eu -c '
      mount --bind "$1/hosts" /etc/hosts
      mount --bind "$1/passwd" /etc/passwd
      mount --bind "$1/nsswitch.conf" /etc/nsswitch.conf
      uid=$2 gid=$3
      shift 3
      exec setpriv --reuid "$uid" --regid "$gid" --clear-groups --no-new-privs -- "$@"
    ' uts-fixture "$fixture" "$fixture_uid" "$fixture_gid" "${fixture_launcher:-$PWD/scripts/migrate.sh}" "$@"
}

gate() {
  run_gate "$host" "$fixture/server.crt" "$@"
}

refuses() {
  local label=$1 message=$2 expected_stdout=$3
  shift 3
  if "$@" >"$fixture/stdout" 2>"$fixture/stderr"; then
    echo "Expected refusal: $label" >&2
    return 1
  fi
  diff -u "$expected_stdout" "$fixture/stdout"
  diff -u <(printf '%s\n' "$message") "$fixture/stderr"
  printf 'PASS %s\n' "$label"
}

{
  LC_ALL=C printf '%s\n' migrations/*.sql | LC_ALL=C sort | cut -d/ -f2
  jq -r '.entries[1:][] | "drizzle/\(.tag).sql"' drizzle/meta/_journal.json
} >"$fixture/names"
expected=$(paste -sd, "$fixture/names")
sed 's/^/pending /' "$fixture/names" >"$fixture/pending"
sed 's/^/applied /' "$fixture/names" >"$fixture/applied"
while IFS= read -r migration; do
  if [[ $migration == drizzle/* ]]; then
    digest=$(sha256sum "$migration")
  else
    digest=$(sha256sum "migrations/$migration")
  fi
  printf '%s|%s\n' "$migration" "${digest%% *}"
done <"$fixture/names" >"$fixture/expected-ledger"
awk -F'|' '{ print "applied " $1 " " $2 }' "$fixture/expected-ledger" >"$fixture/status-applied"
policy_error='Invalid migration arguments or database connection policy.'
tls_error='Could not establish the required database connection.'
list_error='Pending migrations do not match the expected ordered list.'

refuses 'env and checkout file cannot replace a missing operator policy' "$policy_error" /dev/null \
  gate "--expect=$expected" --apply
fixture_home="$checkout_home" refuses 'operator policy inside the checkout' "$policy_error" /dev/null \
  gate "--expect=$expected" --apply
ln -s "$checkout_policy" "$policy"
refuses 'operator policy symlink into the checkout' "$policy_error" /dev/null \
  gate "--expect=$expected" --apply
rm "$policy"

write_target "$project" "$fixture/server.crt" "$policy"
chmod g+w "$policy"
refuses 'group-writable policy' "$policy_error" /dev/null gate "--expect=$expected" --apply
chmod 600 "$policy"
chmod o+w "${policy%/*}"
refuses 'world-writable policy directory' "$policy_error" /dev/null gate "--expect=$expected" --apply
chmod o-w "${policy%/*}"
refuses 'wrong host even on the same server' "$policy_error" /dev/null \
  run_gate "$other_host" "$fixture/server.crt" "--expect=$expected" --apply
refuses 'wrong port' "$policy_error" /dev/null \
  run_gate "$host:6543" "$fixture/server.crt" "--expect=$expected" --apply
refuses 'wrong CA file digest' "$policy_error" /dev/null \
  run_gate "$host" "$fixture/unrelated.crt" "--expect=$expected" --apply
write_target "$project" "$fixture/unrelated.crt" "$policy"
refuses 'server certificate not signed by the pinned CA' "$tls_error" /dev/null \
  run_gate "$host" "$fixture/unrelated.crt" "--expect=$expected" --apply
write_target "$other_project" "$fixture/server.crt" "$policy"
refuses 'server certificate does not cover the pinned hostname' "$tls_error" /dev/null \
  run_gate "$other_host" "$fixture/server.crt" "--expect=$expected" --apply
write_target "$project" "$fixture/server.crt" "$policy"
write_target "$other_project" "$fixture/unrelated.crt" "$checkout_policy"
refuses 'status cannot apply' "$policy_error" /dev/null gate --status --apply
refuses 'apply requires an explicit expected list' "$policy_error" /dev/null gate --apply
gate --status >"$fixture/stdout"
diff -u "$fixture/pending" "$fixture/stdout"
[[ $(query "SELECT to_regnamespace('uts_migrations') IS NULL AND to_regnamespace('uts') IS NULL") == t ]]
echo 'PASS launcher status reads an empty ledger without creating it'

reversed=$(tac "$fixture/names" | paste -sd,)
refuses 'pending names in the wrong order' "$list_error" "$fixture/pending" \
  gate "--expect=$reversed" --apply
refuses 'unexpected pending migrations' "$list_error" "$fixture/pending" gate --expect= --apply

gate "--expect=$expected" >"$fixture/stdout"
diff -u "$fixture/pending" "$fixture/stdout"
[[ $(query "SELECT to_regnamespace('uts_migrations') IS NULL AND to_regnamespace('uts') IS NULL") == t ]]
echo 'PASS launcher dry run prints the ordered list without creating the ledger or applying SQL'

# First apply the real historical prefix from a release checkout ending in 0027.
prefix_dir="$fixture/prefix-release/services/uts"
mkdir -p "$prefix_dir/scripts" "$prefix_dir/migrations"
cp package.json "$prefix_dir/"
cp scripts/{connection.ts,migrate.sh,migrate.ts,migrator.ts} "$prefix_dir/scripts/"
ln -s "$PWD/node_modules" "$prefix_dir/node_modules"
awk '$0 < "0028_"' "$fixture/names" >"$fixture/prefix-names"
awk '$0 >= "0028_"' "$fixture/names" >"$fixture/suffix-names"
[[ $(tail -n 1 "$fixture/prefix-names") == 0027_* ]]
[[ $(head -n 1 "$fixture/suffix-names") == 0028_* ]]
while IFS= read -r migration; do
  cp "migrations/$migration" "$prefix_dir/migrations/"
done <"$fixture/prefix-names"
fixture_launcher="$prefix_dir/scripts/migrate.sh" gate "--expect=$(paste -sd, "$fixture/prefix-names")" --apply >"$fixture/stdout"

query 'SELECT name, checksum FROM uts_migrations.applied ORDER BY name COLLATE "C"' >"$fixture/ledger"
awk -F'|' '$1 < "0028_"' "$fixture/expected-ledger" >"$fixture/expected-prefix-ledger"
diff -u "$fixture/expected-prefix-ledger" "$fixture/ledger"
sed 's/^/pending /' "$fixture/suffix-names" >"$fixture/suffix-pending"
gate --status >"$fixture/stdout"
diff -u <(cat <(awk '$2 < "0028_"' "$fixture/status-applied") "$fixture/suffix-pending") "$fixture/stdout"
echo 'PASS launcher status reports the verified ledger through 0027 and pending migrations from 0028'

suffix=$(paste -sd, "$fixture/suffix-names")
refuses 'apply cannot skip the first pending migration' "$list_error" "$fixture/suffix-pending" \
  gate "--expect=${suffix#*,}" --apply
gate "--expect=$suffix" >"$fixture/stdout"
diff -u "$fixture/suffix-pending" "$fixture/stdout"
query 'SELECT name, checksum FROM uts_migrations.applied ORDER BY name COLLATE "C"' >"$fixture/ledger"
diff -u "$fixture/expected-prefix-ledger" "$fixture/ledger"
echo 'PASS launcher dry run leaves the existing ledger unchanged'

query 'ALTER DEFAULT PRIVILEGES FOR ROLE uts_owner GRANT EXECUTE ON FUNCTIONS TO uts_app' >/dev/null
refuses 'global owner function defaults drift before the legacy suffix' \
  'Migration did not complete. Check the ledger before retrying.' "$fixture/suffix-pending" \
  gate "--expect=$suffix" --apply
query 'SELECT name, checksum FROM uts_migrations.applied ORDER BY name COLLATE "C"' >"$fixture/ledger"
diff -u "$fixture/expected-prefix-ledger" "$fixture/ledger"
query 'ALTER DEFAULT PRIVILEGES FOR ROLE uts_owner REVOKE EXECUTE ON FUNCTIONS FROM uts_app' >/dev/null
echo 'PASS drifted global function defaults stop the whole pending legacy suffix'

query 'ALTER DEFAULT PRIVILEGES FOR ROLE uts_owner GRANT SELECT ON TABLES TO uts_app' >/dev/null
refuses 'global owner table defaults drift before the legacy suffix' \
  'Migration did not complete. Check the ledger before retrying.' "$fixture/suffix-pending" \
  gate "--expect=$suffix" --apply
query 'SELECT name, checksum FROM uts_migrations.applied ORDER BY name COLLATE "C"' >"$fixture/ledger"
diff -u "$fixture/expected-prefix-ledger" "$fixture/ledger"
query 'ALTER DEFAULT PRIVILEGES FOR ROLE uts_owner REVOKE SELECT ON TABLES FROM uts_app' >/dev/null

for schema in uts uts_read; do
  query "ALTER DEFAULT PRIVILEGES FOR ROLE uts_owner IN SCHEMA $schema GRANT EXECUTE ON FUNCTIONS TO uts_app" >/dev/null
  refuses "$schema owner function defaults drift before the legacy suffix" \
    'Migration did not complete. Check the ledger before retrying.' "$fixture/suffix-pending" \
    gate "--expect=$suffix" --apply
  query 'SELECT name, checksum FROM uts_migrations.applied ORDER BY name COLLATE "C"' >"$fixture/ledger"
  diff -u "$fixture/expected-prefix-ledger" "$fixture/ledger"
  query "ALTER DEFAULT PRIVILEGES FOR ROLE uts_owner IN SCHEMA $schema REVOKE EXECUTE ON FUNCTIONS FROM uts_app" >/dev/null
done
echo 'PASS drifted per-schema function defaults stop the whole pending legacy suffix'

# An apply bound to a window and to the freshness of main: refused with the ledger unchanged when
# the lock stays held past the deadline, when the deadline has passed, when a file it would apply
# changed on main, or when main inserted a migration before one of them. A newer migration on main
# is allowed and waits for its own run.
utc_at() {
  date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ
}
utc_in() {
  utc_at $(( $(date -u +%s) + $1 ))
}
prefix_ledger_unchanged() {
  query 'SELECT name, checksum FROM uts_migrations.applied ORDER BY name COLLATE "C"' >"$fixture/ledger"
  diff -u "$fixture/expected-prefix-ledger" "$fixture/ledger"
}
# The deadline is 8 seconds out, computed once as an epoch. The launcher gives up on the lock
# only once its clock reaches the deadline (`takeLock` in scripts/migrator.ts throws when
# `deadline - Date.now() <= 0`), so after the output checks the test asserts the launcher ended
# at or after that epoch: a launcher that refused at once could pass only if its start-up alone
# took the whole 8 seconds. The test owns the holder session: it proves the advisory lock is held
# from a second session, then closes the pipe feeding the holder as soon as the refusal is checked
# instead of waiting out a fixed sleep.
holder_lock() {
  query "SELECT CASE WHEN count(*) = 1 THEN min(pid)::text END FROM pg_locks
    WHERE locktype = 'advisory' AND granted AND objsubid = 1
      AND ((classid::bigint << 32) | objid::bigint) = 7420310551"
}
holder_fifo="$fixture/holder.fifo"
mkfifo "$holder_fifo"
exec 9<>"$holder_fifo"
docker exec --interactive "$name" psql -XAtq -U postgres -d postgres \
  <"$holder_fifo" >/dev/null 2>&1 9>&- &
holder=$!
printf 'SELECT pg_advisory_lock(7420310551);\n' >&9
for ((attempt = 0; attempt < 50; attempt++)); do
  holder_backend=$(holder_lock)
  [[ -n $holder_backend ]] && break
  sleep 0.1
done
if [[ -z $holder_backend ]]; then
  echo 'The migration lock holder did not take the advisory lock' >&2
  exit 1
fi
refusal_status=0
refusal_deadline=$(( $(date -u +%s) + 8 ))
gate "--expect=$suffix" --apply "--deadline=$(utc_at "$refusal_deadline")" \
  >"$fixture/stdout" 2>"$fixture/stderr" || refusal_status=$?
refusal_ended=$(date -u +%s)
if [[ $(holder_lock) != "$holder_backend" ]]; then
  echo 'The migration lock was not held when the launcher gave up' >&2
  exit 1
fi
if ((refusal_status == 0)); then
  echo 'Expected refusal: migration lock held past the deadline' >&2
  exit 1
fi
diff -u /dev/null "$fixture/stdout"
diff -u <(printf '%s\n' 'The migration lock was not free before the deadline; nothing was applied.') \
  "$fixture/stderr"
if (( refusal_ended < refusal_deadline )); then
  echo 'The launcher refused before its deadline instead of waiting for the lock' >&2
  exit 1
fi
printf 'PASS %s\n' 'migration lock held past the deadline'
exec 9>&-
holder_fifo=
for ((attempt = 0; attempt < 100; attempt++)); do
  if ! kill -0 "$holder" 2>/dev/null && [[ -z $(holder_lock) ]]; then break; fi
  sleep 0.05
done
if kill -0 "$holder" 2>/dev/null; then
  echo 'The migration lock holder did not exit after release' >&2
  exit 1
fi
if [[ -n $(holder_lock) ]]; then
  echo 'The migration lock was still held after release' >&2
  exit 1
fi
wait "$holder" 2>/dev/null || true
holder=
holder_backend=
prefix_ledger_unchanged
refuses 'deadline passed before the write' 'The migration window has ended; nothing was applied.' \
  "$fixture/suffix-pending" gate "--expect=$suffix" --apply "--deadline=$(utc_in -1)"
prefix_ledger_unchanged
git init -q --bare "$fixture/main.git"
git rev-parse --path-format=absolute --git-path objects >"$fixture/main.git/objects/info/alternates"
migrations_dir=services/uts/migrations
first_pending=$(head -n 1 "$fixture/suffix-names")
# A pending file whose bytes main replaced is refused, with the ledger unchanged.
changed_blob=$(printf '%s\n' '-- changed while pending' | git hash-object -w --stdin)
GIT_INDEX_FILE="$fixture/changed-index" git read-tree "$(git rev-parse HEAD^{tree})"
GIT_INDEX_FILE="$fixture/changed-index" git update-index --cacheinfo 100644,"$changed_blob","$migrations_dir/$first_pending"
changed=$(GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=fixture@example.invalid GIT_COMMITTER_NAME=fixture \
  GIT_COMMITTER_EMAIL=fixture@example.invalid git commit-tree -p HEAD -m changed \
  "$(GIT_INDEX_FILE="$fixture/changed-index" git write-tree)")
git -C "$fixture/main.git" update-ref refs/heads/main "$changed"
refuses 'main changed a pending migration' \
  'main has changed the migrations since this commit; nothing was applied.' \
  "$fixture/suffix-pending" gate "--expect=$suffix" --apply "--main-url=$fixture/main.git"
prefix_ledger_unchanged
# A migration main inserted before one this run applies would have to run first: refused.
inserted_blob=$(printf '%s\n' 'select 1;' | git hash-object -w --stdin)
GIT_INDEX_FILE="$fixture/inserted-index" git read-tree "$(git rev-parse HEAD^{tree})"
GIT_INDEX_FILE="$fixture/inserted-index" git update-index --add --cacheinfo 100644,"$inserted_blob","$migrations_dir/0037_inserted.sql"
inserted=$(GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=fixture@example.invalid GIT_COMMITTER_NAME=fixture \
  GIT_COMMITTER_EMAIL=fixture@example.invalid git commit-tree -p HEAD -m inserted \
  "$(GIT_INDEX_FILE="$fixture/inserted-index" git write-tree)")
git -C "$fixture/main.git" update-ref refs/heads/main "$inserted"
refuses 'main inserted a migration before this run applies' \
  'main has changed the migrations since this commit; nothing was applied.' \
  "$fixture/suffix-pending" gate "--expect=$suffix" --apply "--main-url=$fixture/main.git"
prefix_ledger_unchanged
refuses 'deadline without apply' "$policy_error" /dev/null gate --status "--deadline=$(utc_in 60)"
echo 'PASS a bounded apply is refused with the ledger unchanged'

# A Drizzle migration appended to main waits for its own run.
drizzle_dir=services/uts/drizzle
journal="$drizzle_dir/meta/_journal.json"
printf -v late_tag '%04d_late' "$(jq '.entries | length' drizzle/meta/_journal.json)"
late_blob=$(printf '%s\n' 'select 1;' | git hash-object -w --stdin)
late_journal=$(jq --arg tag "$late_tag" '
  .entries += [(.entries[-1] | .idx += 1 | .when += 1 | .tag = $tag)]
' drizzle/meta/_journal.json | git hash-object -w --stdin)
GIT_INDEX_FILE="$fixture/late-index" git read-tree "$(git rev-parse HEAD^{tree})"
GIT_INDEX_FILE="$fixture/late-index" git update-index --add --cacheinfo 100644,"$late_blob","$drizzle_dir/$late_tag.sql"
GIT_INDEX_FILE="$fixture/late-index" git update-index --cacheinfo 100644,"$late_journal","$journal"
late=$(GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=fixture@example.invalid GIT_COMMITTER_NAME=fixture \
  GIT_COMMITTER_EMAIL=fixture@example.invalid git commit-tree -p HEAD -m late \
  "$(GIT_INDEX_FILE="$fixture/late-index" git write-tree)")
git -C "$fixture/main.git" update-ref refs/heads/main "$late"
gate "--expect=$suffix" --apply "--deadline=$(utc_in 120)" "--main-url=$fixture/main.git" \
  >"$fixture/stdout"
diff -u <(cat "$fixture/suffix-pending" <(sed 's/^/applied /' "$fixture/suffix-names")) "$fixture/stdout"
query 'SELECT name, checksum FROM uts_migrations.applied ORDER BY name COLLATE "C"' >"$fixture/ledger"
diff -u "$fixture/expected-ledger" "$fixture/ledger"
gate --status >"$fixture/stdout"
diff -u "$fixture/status-applied" "$fixture/stdout"
echo 'PASS launcher applies the exact suffix when main appends a later Drizzle migration'

refuses 'stale list after apply' "$list_error" /dev/null gate "--expect=$expected" --apply
gate --expect= --apply >"$fixture/stdout"
diff -u /dev/null "$fixture/stdout"
echo 'PASS explicit empty pending list is a no-op'

# The provider's session pooler: the pinned pooler host on port 5432 as postgres.<projectRef>.
query "CREATE ROLE \"$pooler_user\" LOGIN SUPERUSER PASSWORD '$password'" >/dev/null
write_target "$project" "$fixture/server.crt" "$policy" "$pooler"
pooled() {
  fixture_user=$pooler_user run_gate "$pooler:5432" "$fixture/server.crt" "$@"
}
pooled --status >"$fixture/stdout"
diff -u "$fixture/status-applied" "$fixture/stdout"
pooled --expect= >"$fixture/stdout"
diff -u /dev/null "$fixture/stdout"
pooled --expect= --apply >"$fixture/stdout"
diff -u /dev/null "$fixture/stdout"
echo 'PASS session pooler login reads the ledger and applies through the pinned pooler host'
fixture_user=$pooler_user refuses 'transaction pooler port' "$policy_error" /dev/null \
  run_gate "$pooler:6543" "$fixture/server.crt" --status
fixture_user=$pooler_user refuses 'pooler without an explicit port' "$policy_error" /dev/null \
  run_gate "$pooler" "$fixture/server.crt" --status
fixture_user=$pooler_user refuses 'another pooler host' "$policy_error" /dev/null \
  run_gate "$other_pooler:5432" "$fixture/server.crt" --status
refuses 'plain postgres on the pooler' "$policy_error" /dev/null \
  run_gate "$pooler:5432" "$fixture/server.crt" --status
fixture_user=$pooler_user refuses 'pooler login on the direct host' "$policy_error" /dev/null \
  gate --status
write_target "$project" "$fixture/server.crt" "$policy"
fixture_user=$pooler_user refuses 'pooler without a pinned pooler host' "$policy_error" /dev/null \
  run_gate "$pooler:5432" "$fixture/server.crt" --status

UTS_PG_CONTAINER="$local_name" UTS_PG_PORT=0 UTS_PG_IMAGE="$image" bash scripts/local-db.sh up >/dev/null
local_address=$(docker port "$local_name" 5432/tcp)
[[ $local_address == 127.0.0.1:* ]]
local_cli() {
  UTS_PG_PORT="${local_address#*:}" UTS_MIGRATION_DATABASE_URL='ignored' \
    node --import tsx scripts/migrate-local.ts "$@"
}
local_query() {
  docker exec "$local_name" psql -XAt -v ON_ERROR_STOP=1 -U postgres -d uts -c "$1"
}
local_userinfo="${LOCAL_ADMIN_USER}:${LOCAL_ADMIN_PASSWORD}"
local_url="postgres://${local_userinfo}@$local_address/${LOCAL_ADMIN_DATABASE}"
untouched="SELECT to_regnamespace('uts_migrations') IS NULL AND to_regnamespace('uts') IS NULL"
UTS_MIGRATION_DATABASE_URL="$local_url" refuses 'production launcher refuses --local alone' \
  "$policy_error" /dev/null scripts/migrate.sh --local
[[ $(local_query "$untouched") == t ]]
echo 'PASS production refusal leaves the loopback schema and ledger untouched'

cat >"$fixture/caller-preload.cjs" <<'JS'
require('node:fs').writeFileSync(`${__filename}.ran`, 'preloaded');
JS
preload="--require=$fixture/caller-preload.cjs"
NODE_OPTIONS="$preload" /usr/local/libexec/kilo/uts-migration-node --eval ''
test -f "$fixture/caller-preload.cjs.ran"
rm "$fixture/caller-preload.cjs.ran"
NODE_OPTIONS="$preload" UTS_MIGRATION_DATABASE_URL="$local_url" \
  refuses 'production launcher requires the pinned endpoint' "$policy_error" /dev/null \
  scripts/migrate.sh --expect=
test ! -e "$fixture/caller-preload.cjs.ran"
[[ $(local_query "$untouched") == t ]]
echo 'PASS production launcher ignores caller NODE_OPTIONS'

local_cli >"$fixture/stdout"
diff -u "$fixture/pending" "$fixture/stdout"
[[ $(local_query "$untouched") == t ]]
echo 'PASS local command without --apply does not write'

local_cli --apply >"$fixture/stdout"
diff -u <(cat "$fixture/pending" "$fixture/applied") "$fixture/stdout"
local_query 'SELECT name, checksum FROM uts_migrations.applied ORDER BY name COLLATE "C"' >"$fixture/ledger"
diff -u "$fixture/expected-ledger" "$fixture/ledger"
echo 'PASS local command requires explicit apply and verifies the ledger'
