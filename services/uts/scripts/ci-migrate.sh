#!/usr/bin/env bash
set +x
# Runs the production migration launcher (scripts/migrate.sh) for
# .github/workflows/uts-production-migrations.yml (README "Production migrations from CI").
#
#   ci-migrate.sh status   prints `applied <name>` or `pending <name>` per migration
#   ci-migrate.sh apply    applies every pending migration in order, then prints the ledger
#
# UTS_MIGRATION_TARGET is a JSON file holding exactly `projectRef`, `caSha256` and `poolerHost`,
# UTS_MIGRATION_CA the CA file whose digest it pins, UTS_MIGRATION_LEASE_URL the short-lived
# session-pooler URL that STS issued for this run, and UTS_MIGRATION_MAIN_URL the repository whose
# `main` must carry these migration files. The script installs the target as this OS account's
# operator policy and appends the pinned CA to the lease URL; it never prints the URL.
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
[[ -n ${UTS_MIGRATION_LEASE_URL-} ]] || fail 'UTS_MIGRATION_LEASE_URL is not set.'
if [[ $1 == apply ]]; then
  [[ -n ${UTS_MIGRATION_MAIN_URL-} ]] || fail 'UTS_MIGRATION_MAIN_URL is not set.'
fi

scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
launcher=$scripts/migrate.sh

ca=$(realpath "$UTS_MIGRATION_CA")
# The launcher reads the policy from the account's passwd home, which must not be writable by
# others up to the file.
home=$(getent passwd "$(id -u)" | cut -d: -f6)
install -d -m 0700 "$home/.config/kilo"
chmod go-w "$home" "$home/.config" "$home/.config/kilo"
install -m 0600 "$UTS_MIGRATION_TARGET" "$home/.config/kilo/uts-migration-target.json"

# Append the pinned Supabase Root 2021 CA to the STS-issued lease URL without exposing it in argv.
UTS_MIGRATION_DATABASE_URL=$(jq -rn --arg ca "$ca" '
  (env.UTS_MIGRATION_LEASE_URL | split("?")[0]) +
  "?sslmode=verify-full&sslrootcert=" + ($ca | @uri)
')
if [[ ${GITHUB_ACTIONS-} == true ]]; then
  printf '::add-mask::%s\n' "${UTS_MIGRATION_DATABASE_URL//%/%25}"
fi
export UTS_MIGRATION_DATABASE_URL
unset UTS_MIGRATION_LEASE_URL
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
