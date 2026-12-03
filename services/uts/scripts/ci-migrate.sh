#!/usr/bin/env bash
# Runs the production migration launcher (scripts/migrate.sh) for
# .github/workflows/uts-production-migrations.yml (README "Production migrations from CI").
#
#   ci-migrate.sh status               prints `applied <name>` or `pending <name>` per migration
#   ci-migrate.sh apply <NNNN_name>    applies that migration, which must be the next pending one,
#                                      then prints the ledger as status does
#
# UTS_MIGRATION_TARGET is a JSON file holding exactly `projectRef` and `caSha256`, UTS_MIGRATION_CA
# the CA file whose digest it pins, and UTS_MIGRATION_DB_PASSWORD the admin login's password. The
# script installs the target as this OS account's operator policy and builds the direct-host URL
# from it; it never prints the password or the URL. apply first removes every migration after
# <NNNN_name> from this checkout, so the launcher sees a release that ends at the approved one.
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

ref=$(jq -er '.projectRef' "$UTS_MIGRATION_TARGET")
ca=$(realpath "$UTS_MIGRATION_CA")
# The launcher reads the policy from the account's passwd home, which must not be writable by
# others up to the file.
home=$(getent passwd "$(id -u)" | cut -d: -f6)
install -d -m 0700 "$home/.config/kilo"
chmod go-w "$home" "$home/.config" "$home/.config/kilo"
install -m 0600 "$UTS_MIGRATION_TARGET" "$home/.config/kilo/uts-migration-target.json"

password=$(jq -rn 'env.UTS_MIGRATION_DB_PASSWORD | @uri')
if [[ ${GITHUB_ACTIONS-} == true ]]; then printf '::add-mask::%s\n' "$password"; fi
unset UTS_MIGRATION_DB_PASSWORD
UTS_MIGRATION_DATABASE_URL="postgresql://postgres:$password@db.$ref.supabase.co:5432/postgres?sslmode=verify-full&sslrootcert=$(jq -rn --arg path "$ca" '$path | @uri')"
export UTS_MIGRATION_DATABASE_URL
unset password

# Names only: the launcher's status line also carries each applied file's SHA-256.
print_ledger() {
  "$launcher" --status | awk '{ print $1, $2 }'
}

if [[ $1 == apply ]]; then
  [[ -f $migrations/$top.sql ]] || fail "$top is not a migration in this checkout."
  for file in "$migrations"/*.sql; do
    if [[ ${file##*/} > $top.sql ]]; then rm -- "$file"; fi
  done
  "$launcher" --expect="$top.sql" --apply
fi
print_ledger
