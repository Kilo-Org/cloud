#!/usr/bin/env bash
set +x
# Runs the production migration launcher (scripts/migrate.sh) for
# .github/workflows/uts-production-migrations.yml (README "Production migrations from CI").
#
#   ci-migrate.sh status   prints `applied <name>` or `pending <name>` per migration
#   ci-migrate.sh apply    applies every pending migration in order, then prints the ledger
#
# UTS_MIGRATION_TARGET is a JSON file holding `projectRef` and `caSha256` (plus optional
# `poolerHost`), UTS_MIGRATION_CA the CA file whose digest it pins, UTS_MIGRATION_DB_PASSWORD the
# admin login's password (legacy fallback), UTS_MIGRATION_LEASE_URL the short-lived STS lease URL,
# and UTS_MIGRATION_MAIN_URL the repository whose `main` must carry these migration files. The
# script installs the target as this OS account's operator policy and builds the direct database URL
# (`postgres` on `db.<projectRef>.supabase.co`, port 5432) or, if `poolerHost` is set, the
# session-pooler URL; it never prints the password or the URL.
#
# The launcher rechecks the pending list and main's migration files under the migration lock.
# A refusal is retried once. The run succeeds only when the final status verifies all applied
# checksums and reports nothing pending.
set -euo pipefail

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

case ${1-}:$# in
  status:1 | apply:1) ;;
  *) fail 'Usage: ci-migrate.sh status | apply' ;;
esac
[[ -n ${UTS_MIGRATION_DB_PASSWORD-} || -n ${UTS_MIGRATION_LEASE_URL-} ]] ||
  fail 'Neither UTS_MIGRATION_DB_PASSWORD nor UTS_MIGRATION_LEASE_URL is set.'
if [[ $1 == apply ]]; then
  [[ -n ${UTS_MIGRATION_MAIN_URL-} ]] || fail 'UTS_MIGRATION_MAIN_URL is not set.'
fi

scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
launcher=$scripts/migrate.sh

ref=$(jq -er '.projectRef' "$UTS_MIGRATION_TARGET")
pooler=$(jq -r '.poolerHost // empty' "$UTS_MIGRATION_TARGET")
ca=$(realpath "$UTS_MIGRATION_CA")
# The launcher reads the policy from the account's passwd home, which must not be writable by
# others up to the file.
home=$(getent passwd "$(id -u)" | cut -d: -f6)
install -d -m 0700 "$home/.config/kilo"
chmod go-w "$home" "$home/.config" "$home/.config/kilo"
install -m 0600 "$UTS_MIGRATION_TARGET" "$home/.config/kilo/uts-migration-target.json"

if [[ -n ${UTS_MIGRATION_LEASE_URL-} ]]; then
  # Append the pinned Supabase Root 2021 CA to the STS-issued lease URL without exposing it in argv.
  UTS_MIGRATION_DATABASE_URL=$(jq -rn --arg ca "$ca" '
    (env.UTS_MIGRATION_LEASE_URL | split("?")[0]) +
    "?sslmode=verify-full&sslrootcert=" + ($ca | @uri)
  ')
  if [[ ${GITHUB_ACTIONS-} == true ]]; then
    printf '::add-mask::%s\n' "${UTS_MIGRATION_DATABASE_URL//%/%25}"
  fi
else
  password=$(jq -rn 'env.UTS_MIGRATION_DB_PASSWORD | @uri')
  # The runner decodes %25, %0D and %0A in a workflow command; the encoded password has no CR or LF.
  if [[ ${GITHUB_ACTIONS-} == true ]]; then printf '::add-mask::%s\n' "${password//%/%25}"; fi
  if [[ -n $pooler ]]; then
    db_user="postgres.$ref"
    db_host="$pooler"
  else
    db_user="postgres"
    db_host="db.$ref.supabase.co"
  fi
  # jq reads the password from the environment, never from its arguments.
  UTS_MIGRATION_DATABASE_URL=$(jq -rn --arg user "$db_user" --arg host "$db_host" --arg ca "$ca" \
    '"postgresql://" + $user + ":" + (env.UTS_MIGRATION_DB_PASSWORD | @uri) + "@" + $host
      + ":5432/postgres?sslmode=verify-full&sslrootcert=" + ($ca | @uri)')
fi
export UTS_MIGRATION_DATABASE_URL
unset UTS_MIGRATION_DB_PASSWORD UTS_MIGRATION_LEASE_URL password
if [[ $1 == apply ]]; then
  deadline=$(date -u -d "@$(($(date -u +%s) + 300))" +%Y-%m-%dT%H:%M:%SZ)
  apply_pending() {
    local expected
    expected=$("$launcher" --status | awk '$1 == "pending" { print $2 }' | paste -sd, -) ||
      return 1
    "$launcher" --expect="$expected" --apply --deadline="$deadline" \
      --main-url="$UTS_MIGRATION_MAIN_URL"
  }
  if ! apply_pending; then apply_pending || true; fi
fi

ledger=$("$launcher" --status)
awk '{ print $1, $2 }' <<<"$ledger"
if [[ $1 == apply ]] && grep -q '^pending ' <<<"$ledger"; then
  fail 'The migration ledger still has pending entries.'
fi
