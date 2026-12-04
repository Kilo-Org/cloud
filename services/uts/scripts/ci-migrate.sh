#!/usr/bin/env bash
set +x
# Runs the production migration launcher (scripts/migrate.sh) for
# .github/workflows/uts-production-migrations.yml (README "Production migrations from CI").
#
#   ci-migrate.sh status         prints `applied <name>` or `pending <name>` per migration
#   ci-migrate.sh apply          applies the ordered pending manifest (automatic CI)
#   ci-migrate.sh apply <name>   applies exactly the next pending file (manual window)
#
# UTS_MIGRATION_TARGET is a JSON file holding exactly `projectRef`, `caSha256` and `poolerHost`,
# UTS_MIGRATION_CA the CA file whose digest it pins, and UTS_MIGRATION_DB_PASSWORD the admin
# login's password. The script installs the target as this OS account's operator policy and builds
# the session-pooler URL (`postgres.<projectRef>` on `poolerHost`, port 5432) from it; it never
# prints the password or the URL.
#
# A named apply still requires the dispatch window and exact main SHA. Automatic applies have
# a five-minute lock deadline and check that main preserves this checkout's migration prefix.
# Both verify under the migration lock and read back the same checksum ledger after applying.
set -euo pipefail
export LC_ALL=C

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

top=''
case ${1-}:$# in
  status:1 | apply:1) ;;
  apply:2) top="${2%.sql}.sql" ;;
  *) fail 'Usage: ci-migrate.sh status | apply [name]' ;;
esac
[[ -n ${UTS_MIGRATION_DB_PASSWORD-} ]] || fail 'UTS_MIGRATION_DB_PASSWORD is not set.'
if [[ $1 == apply && -z ${UTS_MIGRATION_MAIN_URL-} ]]; then
  fail 'UTS_MIGRATION_MAIN_URL is not set.'
fi

scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
launcher=$scripts/migrate.sh

utc_seconds() {
  [[ $1 =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?Z$ ]] && date -u -d "$1" +%s
}

if [[ -n ${top-} ]]; then
  [[ ${UTS_MIGRATION_RUN_ATTEMPT-} == 1 ]] ||
    fail 'apply runs only on the first attempt of a run; dispatch again inside a new window.'
  end=$(utc_seconds "${UTS_MIGRATION_WINDOW_END-}") ||
    fail 'Give window_end as a UTC time, YYYY-MM-DDTHH:MMZ.'
  start=$(utc_seconds "${UTS_MIGRATION_DISPATCHED_AT-}") || fail 'The dispatch time is unknown.'
  ((end > start && end - start <= 1200)) ||
    fail 'window_end must be at most 20 minutes after the dispatch.'
  (($(date -u +%s) < end)) || fail 'The migration window has ended; dispatch again inside a new window.'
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

result=0
if [[ -n ${top-} ]]; then
  "$launcher" --expect="$top" --through="$top" --apply --deadline="$UTS_MIGRATION_WINDOW_END" \
    --main-url="$UTS_MIGRATION_MAIN_URL" || result=$?
elif [[ $1 == apply ]]; then
  deadline=$(date -u -d "@$(($(date -u +%s) + 300))" +%Y-%m-%dT%H:%M:%SZ)
  apply_pending() {
    local expected
    expected=$("$launcher" --status | awk '$1 == "pending" { print $2 }' | paste -sd, -) ||
      return 1
    "$launcher" --expect="$expected" --apply --deadline="$deadline" \
      --main-url="$UTS_MIGRATION_MAIN_URL" --main-files
  }
  if ! apply_pending; then apply_pending || true; fi
fi

# Status verifies every applied checksum and checks the same ordered manifest as apply.
ledger=$("$launcher" --status)
if [[ $1 == apply && -z ${top-} ]] && grep -q '^pending ' <<<"$ledger"; then
  result=1
fi
awk '{ print $1, $2 }' <<<"$ledger"
exit "$result"
