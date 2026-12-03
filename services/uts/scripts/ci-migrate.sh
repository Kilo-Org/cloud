#!/usr/bin/env bash
set +x
# Runs the production migration launcher (scripts/migrate.sh) for
# .github/workflows/uts-production-migrations.yml (README "Production migrations from CI").
#
#   ci-migrate.sh status               prints `applied <name>` or `pending <name>` per migration
#   ci-migrate.sh apply <NNNN_name>    applies that migration, which must be the next pending one,
#                                      then prints the ledger as status does
#
# UTS_MIGRATION_TARGET is a JSON file holding exactly `projectRef`, `caSha256` and `poolerHost`,
# UTS_MIGRATION_CA the CA file whose digest it pins, and UTS_MIGRATION_DB_PASSWORD the admin
# login's password. The script installs the target as this OS account's operator policy and builds
# the session-pooler URL (`postgres.<projectRef>` on `poolerHost`, port 5432) from it; it never
# prints the password or the URL.
#
# apply runs only on a run's first attempt (UTS_MIGRATION_RUN_ATTEMPT), before
# UTS_MIGRATION_WINDOW_END (UTC, `YYYY-MM-DDTHH:MM[:SS]Z`, at most 20 minutes after
# UTS_MIGRATION_DISPATCHED_AT), and only while `main` at UTS_MIGRATION_MAIN_URL is still this
# checkout's commit. The script checks both first; the launcher waits for the migration lock only
# until the window ends and checks both again under the lock, right before it writes. It moves
# every migration after <NNNN_name> out of the checkout while the launcher applies, so the launcher
# sees a release that ends at the approved one, and puts them back before printing the ledger.
set -euo pipefail
export LC_ALL=C

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

case ${1-}:$# in
  status:1) ;;
  apply:2)
    top=${2%.sql}
    [[ $top =~ ^[0-9]{4}_[a-z0-9_]+$ ]] || fail 'Name the migration to apply as NNNN_name.'
    ;;
  *) fail 'Usage: ci-migrate.sh status | apply <NNNN_name>' ;;
esac
[[ -n ${UTS_MIGRATION_DB_PASSWORD-} ]] || fail 'UTS_MIGRATION_DB_PASSWORD is not set.'

scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
launcher=$scripts/migrate.sh
migrations=$(cd "$scripts/../migrations" && pwd -P)

utc_seconds() {
  [[ $1 =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?Z$ ]] && date -u -d "$1" +%s
}

if [[ $1 == apply ]]; then
  [[ ${UTS_MIGRATION_RUN_ATTEMPT-} == 1 ]] ||
    fail 'apply runs only on the first attempt of a run; dispatch again inside a new window.'
  end=$(utc_seconds "${UTS_MIGRATION_WINDOW_END-}") ||
    fail 'Give window_end as a UTC time, YYYY-MM-DDTHH:MMZ.'
  start=$(utc_seconds "${UTS_MIGRATION_DISPATCHED_AT-}") || fail 'The dispatch time is unknown.'
  ((end > start && end - start <= 1200)) ||
    fail 'window_end must be at most 20 minutes after the dispatch.'
  (($(date -u +%s) < end)) || fail 'The migration window has ended; dispatch again inside a new window.'
  [[ -f $migrations/$top.sql ]] || fail "$top is not a migration in this checkout."
  main=$(git ls-remote "$UTS_MIGRATION_MAIN_URL" refs/heads/main | cut -f1)
  [[ -n $main && $main == "$(git -C "$scripts" rev-parse HEAD)" ]] ||
    fail 'main has moved since this dispatch; dispatch again from the current main.'
fi

ref=$(jq -er '.projectRef' "$UTS_MIGRATION_TARGET")
pooler=$(jq -er '.poolerHost' "$UTS_MIGRATION_TARGET")
ca=$(realpath "$UTS_MIGRATION_CA")
# The launcher reads the policy from the account's passwd home, which must not be writable by
# others up to the file.
home=$(getent passwd "$(id -u)" | cut -d: -f6)
install -d -m 0700 "$home/.config/kilo"
chmod go-w "$home" "$home/.config" "$home/.config/kilo"
install -m 0600 "$UTS_MIGRATION_TARGET" "$home/.config/kilo/uts-migration-target.json"

password=$(jq -rn 'env.UTS_MIGRATION_DB_PASSWORD | @uri')
# The runner decodes %25, %0D and %0A in a workflow command; the encoded password has no CR or LF.
if [[ ${GITHUB_ACTIONS-} == true ]]; then printf '::add-mask::%s\n' "${password//%/%25}"; fi
# jq reads the password from the environment, never from its arguments.
UTS_MIGRATION_DATABASE_URL=$(jq -rn --arg user "postgres.$ref" --arg host "$pooler" --arg ca "$ca" \
  '"postgresql://" + $user + ":" + (env.UTS_MIGRATION_DB_PASSWORD | @uri) + "@" + $host
    + ":5432/postgres?sslmode=verify-full&sslrootcert=" + ($ca | @uri)')
export UTS_MIGRATION_DATABASE_URL
unset UTS_MIGRATION_DB_PASSWORD password

# Names only: the launcher's status line also carries each applied file's SHA-256.
print_ledger() {
  "$launcher" --status | awk '{ print $1, $2 }'
}

result=0
if [[ $1 == apply ]]; then
  held=$(mktemp -d)
  for file in "$migrations"/*.sql; do
    if [[ ${file##*/} > $top.sql ]]; then mv -- "$file" "$held/"; fi
  done
  "$launcher" --expect="$top.sql" --apply --deadline="$UTS_MIGRATION_WINDOW_END" \
    --main-url="$UTS_MIGRATION_MAIN_URL" || result=$?
  find "$held" -name '*.sql' -exec mv -t "$migrations" -- {} +
  rmdir "$held"
fi
print_ledger
exit "$result"
