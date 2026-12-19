#!/usr/bin/env bash
set -euo pipefail

here=$(cd -- "$(dirname -- "$0")" && pwd)
root=$(cd -- "$here/../../../.." && pwd)
migrations=packages/db/src/migrations
upgrade_tag=0392_restrict_web_browser_readers
tags=$(jq -er --arg upgrade "$upgrade_tag" '
  [.entries[].tag] as $tags
  | if ($tags | map(select(. == $upgrade)) | length) != 1
    then error("upgrade anchor \($upgrade) must occur exactly once in the journal")
    else $tags[] end
' "$root/$migrations/meta/_journal.json")

unset DOCKER_HOST DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH
docker_local() { docker --host unix:///var/run/docker.sock "$@"; }

check() (
  local container attempt ready=false acl_dir=/browser-acl
  container=$(docker_local run -d --rm --network none --tmpfs /var/lib/postgresql \
    --env POSTGRES_HOST_AUTH_METHOD=trust \
    --mount "type=bind,source=$root/$migrations,target=/migrations,readonly" \
    --mount "type=bind,source=$here,target=$acl_dir,readonly" \
    pgvector/pgvector:pg18)
  trap 'docker_local stop "$container" >/dev/null' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  # The image initially opens only a Unix socket for its temporary init server.
  # Wait for the final server, reachable solely inside the network namespace.
  for ((attempt = 0; attempt < 50; attempt++)); do
    if docker_local exec "$container" pg_isready -q -h 127.0.0.1 -U postgres; then
      ready=true
      break
    fi
    sleep 0.2
  done
  if [[ "$ready" != true ]]; then
    docker_local logs "$container" >&2
    return 1
  fi

  sql() {
    docker_local exec -i "$container" psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"
  }

  echo "Browser ACL: applying $(wc -l <<< "$tags" | tr -d ' ') journal migrations"
  sql <<'SQL'
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE ROLE uts_reader NOLOGIN;
CREATE ROLE browser_acl_public_probe NOLOGIN;
SQL

  # Keep the migrations in one session: concurrent-index migrations close the
  # open transaction and reopen it after the index build, as in Drizzle.
  {
    echo 'BEGIN;'
    while IFS= read -r tag; do
      if [[ "$tag" == "$upgrade_tag" ]]; then
        printf '\\i %s/browser-acl-upgrade.sql\n' "$acl_dir"
      fi
      if [[ "$tag" == 0391_burly_texas_twister ]]; then
        echo 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES TO anon, authenticated, service_role;'
      fi
      if [[ "$tag" == 0458_web_session_signout_attempts || "$tag" == 0476_drop_usage_metadata_token_limit_and_prompt_length || "$tag" == 0477_web_session_revocation_and_play_budget ]]; then
        echo 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES TO anon, authenticated, service_role;'
      fi
      if [[ "$tag" == *_uts_guided_subject_reservations ]]; then
        echo 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES TO anon, authenticated, service_role;'
        echo 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;'
      fi
      printf '\\i /migrations/%s.sql\n' "$tag"
      if [[ "$tag" == 0391_burly_texas_twister ]]; then
        echo 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;'
      fi
      if [[ "$tag" == 0458_web_session_signout_attempts || "$tag" == 0476_drop_usage_metadata_token_limit_and_prompt_length || "$tag" == 0477_web_session_revocation_and_play_budget ]]; then
        echo 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;'
      fi
      if [[ "$tag" == *_uts_guided_subject_write_fence ]]; then
        echo 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;'
        echo 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated, service_role;'
      fi
      if [[ "$tag" == "$upgrade_tag" ]]; then
        echo 'DO $$ BEGIN PERFORM pg_temp.assert_browser_acl_upgrade(false); END $$;'
        echo 'DROP TABLE public.browser_acl_upgrade_control;'
        printf '\\echo PASS 0392 upgrade: seeded grants removed, unrelated access retained\n'
      fi
    done <<< "$tags"
    echo 'COMMIT;'
  } | sql

  sql -f "$acl_dir/browser-acl-matrix.sql"
)

check
