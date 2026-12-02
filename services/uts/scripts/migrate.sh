#!/bin/sh
set +x
set -eu

case ${UTS_MIGRATION_DATABASE_URL-} in
  ''|*'
'*)
    printf '%s\n' 'A single-line migration database URL is required.' >&2
    exit 1
    ;;
esac

case $0 in
  */*) dir=${0%/*} ;;
  *) dir=. ;;
esac

# Pass the credential on stdin so it never appears in the env command's argument list.
exec /usr/bin/env -i PATH=/usr/bin:/bin /bin/sh -c '
  IFS= read -r UTS_MIGRATION_DATABASE_URL || exit 1
  export UTS_MIGRATION_DATABASE_URL
  unset PWD OLDPWD SHLVL
  exec /usr/local/libexec/kilo/uts-migration-node "$@" </dev/null
' uts-migrate "$dir/../node_modules/tsx/dist/cli.mjs" "$dir/migrate.ts" "$@" <<EOF
$UTS_MIGRATION_DATABASE_URL
EOF
