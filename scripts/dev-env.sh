#!/usr/bin/env bash
# Shared local-dev env helpers sourced by scripts/dev.sh and
# apps/ai-gateway/scripts/dev.sh. Callers must set REPO_ROOT first.

# Link the first existing regular env file across candidate directories without
# overwriting an existing symlink or file in the current directory.
link_env_file() {
  local name="$1"
  shift
  local dir source=""
  for dir in "$@"; do
    if [ -f "$dir/$name" ]; then
      source="$dir/$name"
      break
    fi
  done
  if [ -n "$source" ] && [ ! -e "$name" ]; then
    ln -s "$source" "$name"
    echo "Symlinked $source → $(pwd)/$name"
  fi
}

# Read a value from the local env files without sourcing them. Exported process
# env beats Next's own .env loading, so each default below only applies when
# neither the shell nor the env files set the variable.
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

# Export shared local defaults with shell env > env files > defaults precedence.
export_dev_env_defaults() {
  local default_web_port="$1"
  local loopback_host="localhost"
  # An offset worktree runs its own Redis, and its .env.local names that port.
  REDIS_URL="${REDIS_URL:-$(read_env_value REDIS_URL)}"
  export REDIS_URL="${REDIS_URL:-redis://$loopback_host:6379}"
  UPSTASH_REDIS_REST_URL="${UPSTASH_REDIS_REST_URL:-$(read_env_value UPSTASH_REDIS_REST_URL)}"
  export UPSTASH_REDIS_REST_URL="${UPSTASH_REDIS_REST_URL:-http://$loopback_host:8079}"
  export UPSTASH_REDIS_REST_TOKEN="${UPSTASH_REDIS_REST_TOKEN:-example_token}"
  # Precedence: shell env > .env files > live dev port (auto-increment aware).
  APP_URL_OVERRIDE="${APP_URL_OVERRIDE:-$(read_env_value APP_URL_OVERRIDE)}"
  APP_URL_OVERRIDE="${APP_URL_OVERRIDE:-http://$loopback_host:$default_web_port}"
  NEXTAUTH_URL="${NEXTAUTH_URL:-$(read_env_value NEXTAUTH_URL)}"
  NEXTAUTH_URL="${NEXTAUTH_URL:-$APP_URL_OVERRIDE}"
  export APP_URL_OVERRIDE NEXTAUTH_URL
}
