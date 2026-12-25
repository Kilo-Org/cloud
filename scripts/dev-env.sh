#!/usr/bin/env bash
# Shared local development environment helpers sourced by dev startup scripts.
# Requires REPO_ROOT to be set before calling link_env_file or read_env_value.

# Link an env file into the current directory from the first candidate directory
# that has it, without overwriting an existing file or symlink in CWD.
# Usage: link_env_file <name> [candidate_dir...] (defaults to REPO_ROOT).
link_env_file() {
  local name="$1"
  shift
  local source=""
  local dir

  if [ "$#" -eq 0 ]; then
    set -- "$REPO_ROOT"
  fi

  for dir in "$@"; do
    if [ -f "$dir/$name" ]; then
      source="$dir/$name"
      break
    fi
  done

  if [ -n "$source" ] && [ ! -e "$name" ] && [ ! -L "$name" ]; then
    ln -s "$source" "$name"
    echo "Symlinked $source → $(pwd)/$name"
  fi
}

# Read a value from the local env files without sourcing them. Exported
# process env beats Next's own .env loading, so defaults only apply when
# neither the shell nor the env files set the variable.
# Search order: CWD .env.development.local, CWD .env.local, then the same two
# at the repo root. Empty values are skipped so later files can supply a value.
read_env_value() {
  local key="$1"
  local file
  local value

  for file in .env.development.local .env.local "$REPO_ROOT/.env.development.local" "$REPO_ROOT/.env.local"; do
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

# Export the shared local defaults with precedence: shell env > .env files >
# local default. The web port is supplied by the caller because each app
# discovers or receives it differently.
export_dev_env_defaults() {
  local web_port="$1"
  local dev_host="localhost"

  # An offset worktree runs its own Redis, and its .env.local names that port.
  REDIS_URL="${REDIS_URL:-$(read_env_value REDIS_URL)}"
  export REDIS_URL="${REDIS_URL:-redis://${dev_host}:6379}"
  UPSTASH_REDIS_REST_URL="${UPSTASH_REDIS_REST_URL:-$(read_env_value UPSTASH_REDIS_REST_URL)}"
  export UPSTASH_REDIS_REST_URL="${UPSTASH_REDIS_REST_URL:-http://${dev_host}:8079}"
  UPSTASH_REDIS_REST_TOKEN="${UPSTASH_REDIS_REST_TOKEN:-$(read_env_value UPSTASH_REDIS_REST_TOKEN)}"
  export UPSTASH_REDIS_REST_TOKEN="${UPSTASH_REDIS_REST_TOKEN:-example_token}"

  APP_URL_OVERRIDE="${APP_URL_OVERRIDE:-$(read_env_value APP_URL_OVERRIDE)}"
  APP_URL_OVERRIDE="${APP_URL_OVERRIDE:-http://${dev_host}:$web_port}"
  NEXTAUTH_URL="${NEXTAUTH_URL:-$(read_env_value NEXTAUTH_URL)}"
  export APP_URL_OVERRIDE
  export NEXTAUTH_URL="${NEXTAUTH_URL:-$APP_URL_OVERRIDE}"
}
