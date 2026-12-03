#!/usr/bin/env bash
set +x
# Runs the production migration launcher (scripts/migrate.sh) for
# .github/workflows/uts-production-migrations.yml (README "Production migrations from CI").
#
#   ci-migrate.sh status   prints `applied <name>` or `pending <name>` per migration
#   ci-migrate.sh apply    applies every pending migration in order, then prints the ledger
#
# UTS_MIGRATION_TARGET is a JSON file holding exactly `projectRef`, `caSha256` and `poolerHost`,
# UTS_MIGRATION_CA the CA file whose digest it pins, UTS_MIGRATION_DB_PASSWORD the admin login's
# password, and UTS_MIGRATION_MAIN_URL the repository whose `main` must carry these migration
# files. The script installs the target as this OS account's operator policy and builds the
# session-pooler URL (`postgres.<projectRef>` on `poolerHost`, port 5432) from it; it never prints
# the password or the URL.
#
# apply reads the pending list from the launcher first, then applies exactly that ordered list.
# The launcher takes the migration lock before it rechecks the list and fetches `main`, waiting at
# most five minutes, and refuses without writing when the list changed, a file it would apply
# changed on `main`, or `main` added a migration that sorts before one of them. A refusal is
# retried once; the final ledger check, not the launcher's exit, decides the run: it succeeds only
# when nothing is pending and every applied checksum is this checkout's.
set -euo pipefail

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

case ${1-}:$# in
  status:1 | apply:1) ;;
  *) fail 'Usage: ci-migrate.sh status | apply' ;;
esac
[[ -n ${UTS_MIGRATION_DB_PASSWORD-} ]] || fail 'UTS_MIGRATION_DB_PASSWORD is not set.'
if [[ $1 == apply ]]; then
  [[ -n ${UTS_MIGRATION_MAIN_URL-} ]] || fail 'UTS_MIGRATION_MAIN_URL is not set.'
fi

scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
launcher=$scripts/migrate.sh
migrations=$(cd "$scripts/../migrations" && pwd -P)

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
pending_names() {
  "$launcher" --status | awk '$1 == "pending" { print $2 }' | paste -sd, -
}

deadline=''
apply() {
  local expected
  expected=$(pending_names)
  "$launcher" --expect="$expected" --apply --deadline="$deadline" \
    --main-url="$UTS_MIGRATION_MAIN_URL"
}

# The final ledger must be this checkout's: no pending file, and every applied checksum is the
# SHA-256 of the file here. A concurrent run that applied other bytes fails this check.
verify_final() {
  local out state name checksum digest
  out=$("$launcher" --status) || return 1
  while read -r state name checksum; do
    case $state in
      pending) return 1 ;;
      applied)
        [[ -f $migrations/$name ]] || return 1
        digest=$(sha256sum "$migrations/$name" | cut -d' ' -f1) || return 1
        [[ $digest == "$checksum" ]] || return 1
        ;;
    esac
  done <<<"$out"
}

if [[ $1 == apply ]]; then
  # Bounds the wait for the migration lock, well inside the job's fifteen minutes.
  deadline=$(date -u -d "@$(($(date -u +%s) + 300))" +%Y-%m-%dT%H:%M:%SZ)
  if ! apply; then apply || true; fi
  verify_final || exit 1
fi
"$launcher" --status | awk '{ print $1, $2 }'
