#!/usr/bin/env bash
set +x
# Runs the production migration launcher (scripts/migrate.sh) for
# .github/workflows/uts-production-migrations.yml (README "Production migrations from CI").
#
#   ci-migrate.sh status   prints `applied <name>` or `pending <name>` per migration
#   ci-migrate.sh apply    applies every pending migration in order, then prints the ledger
#
# UTS_MIGRATION_TARGET is a JSON file holding exactly `projectRef`, `caSha256` and `poolerHost`,
# UTS_MIGRATION_CA the CA file whose digest it pins, and UTS_MIGRATION_DB_PASSWORD the admin
# login's password. The script installs the target as this OS account's operator policy and builds
# the session-pooler URL (`postgres.<projectRef>` on `poolerHost`, port 5432) from it; it never
# prints the password or the URL.
#
# apply reads the pending list from the launcher first, then applies exactly that ordered list.
# The launcher takes the migration lock before it rechecks the list, waiting at most five minutes,
# and refuses without writing when the list changed; a concurrent run that applied part of the
# list is handled by reading the pending list once more.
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

scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
launcher=$scripts/migrate.sh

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
  "$launcher" --expect="$expected" --apply --deadline="$deadline"
}

if [[ $1 == apply ]]; then
  # Bounds the wait for the migration lock, well inside the job's fifteen minutes.
  deadline=$(date -u -d "@$(($(date -u +%s) + 300))" +%Y-%m-%dT%H:%M:%SZ)
  if ! apply; then
    # A concurrent run may have applied part or all of the list; try once more with what is
    # pending then, and accept only a ledger with nothing pending.
    if ! apply; then
      remaining=$(pending_names)
      [[ -z $remaining ]] || exit 1
    fi
  fi
fi
"$launcher" --status | awk '{ print $1, $2 }'
