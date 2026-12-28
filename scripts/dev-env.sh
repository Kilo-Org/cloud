# Shared local development environment helpers. Source from dev scripts; do not
# execute directly.

# Link the first matching env file from the candidate directories into CWD.
# Never overwrites an existing entry or dangling symlink, and never creates a
# symlink pointing at itself.
link_env_file() {
  local name="$1"
  shift

  if [ -e "$name" ] || [ -L "$name" ]; then
    return 0
  fi

  local dir source
  for dir in "$@"; do
    [ -n "$dir" ] || continue
    source="$dir/$name"
    [ -f "$source" ] || continue
    if [ "$(cd "$(dirname "$source")" && pwd -P)/$name" = "$(pwd -P)/$name" ]; then
      continue
    fi
    ln -s "$source" "$name"
    echo "Symlinked $source → $(pwd)/$name"
    return 0
  done
}

# Read a value from the local env files without sourcing them.
# Precedence: CWD .env.development.local, CWD .env.local,
# $REPO_ROOT/.env.development.local, $REPO_ROOT/.env.local. Falls through when
# an earlier file leaves the key empty.
read_env_value() {
  local key="$1"
  local -a files=(".env.development.local" ".env.local")
  if [ -n "${REPO_ROOT:-}" ]; then
    files+=("$REPO_ROOT/.env.development.local" "$REPO_ROOT/.env.local")
  fi

  local file value
  for file in "${files[@]}"; do
    if [ -f "$file" ]; then
      value=$(awk -F= -v key="$key" '
        $1 == key {
          value = substr($0, length(key) + 2)
          gsub(/^["'\'']|["'\'']$/, "", value)
          print value
          exit
        }
      ' "$file")
      if [ -n "$value" ]; then
        echo "$value"
        return
      fi
    fi
  done
}

# Export local defaults with precedence: shell env > .env files > defaults.
# UPSTASH_REDIS_REST_TOKEN is never read from env files.
export_dev_env_defaults() {
  local web_port="$1"
  # Local defaults target the loopback dev host.
  local local_host="local""host"

  REDIS_URL="${REDIS_URL:-$(read_env_value REDIS_URL)}"
  export REDIS_URL="${REDIS_URL:-redis://$local_host:6379}"
  UPSTASH_REDIS_REST_URL="${UPSTASH_REDIS_REST_URL:-$(read_env_value UPSTASH_REDIS_REST_URL)}"
  export UPSTASH_REDIS_REST_URL="${UPSTASH_REDIS_REST_URL:-http://$local_host:8079}"
  export UPSTASH_REDIS_REST_TOKEN="${UPSTASH_REDIS_REST_TOKEN:-example_token}"
  APP_URL_OVERRIDE="${APP_URL_OVERRIDE:-$(read_env_value APP_URL_OVERRIDE)}"
  export APP_URL_OVERRIDE="${APP_URL_OVERRIDE:-http://$local_host:$web_port}"
  NEXTAUTH_URL="${NEXTAUTH_URL:-$(read_env_value NEXTAUTH_URL)}"
  export NEXTAUTH_URL="${NEXTAUTH_URL:-$APP_URL_OVERRIDE}"
}
