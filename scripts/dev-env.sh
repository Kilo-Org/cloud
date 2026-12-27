#!/usr/bin/env bash
# Shared local dev environment helpers sourced by scripts/dev.sh and
# apps/ai-gateway/scripts/dev.sh. Callers must set REPO_ROOT first.

# Link an env file into the current working directory (Next.js reads .env*
# files from CWD). Candidate sources are tried in order; an existing file or
# symlink at the destination is never overwritten.
link_env_file() {
  local name="$1"
  shift
  if [ "$#" -eq 0 ]; then
    set -- "$REPO_ROOT/$name"
  fi
  local source=""
  local candidate
  for candidate in "$@"; do
    if [ -e "$candidate" ]; then
      source="$candidate"
      break
    fi
  done
  if [ -n "$source" ] && [ ! -e "$name" ] && [ ! -L "$name" ]; then
    ln -s "$source" "$name"
    echo "Symlinked $source → $(pwd)/$name"
  fi
}

# Read a value from the local env files without sourcing them. These exports
# happen before `next dev` starts, and exported process env always beats
# Next's own .env loading — so without this passthrough, APP_URL_OVERRIDE /
# NEXTAUTH_URL set in .env.local (e.g. a LAN IP for phone testing) are
# silently shadowed by the default below.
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

# Export shared dev defaults with precedence: shell env > local env files >
# default. The optional argument is the default web app URL.
export_dev_env_defaults() {
  local loopback_host="localhost"
  local default_app_url="${1:-http://${loopback_host}:${PORT:-3000}}"

  REDIS_URL="${REDIS_URL:-$(read_env_value REDIS_URL)}"
  export REDIS_URL="${REDIS_URL:-redis://${loopback_host}:6379}"
  UPSTASH_REDIS_REST_URL="${UPSTASH_REDIS_REST_URL:-$(read_env_value UPSTASH_REDIS_REST_URL)}"
  export UPSTASH_REDIS_REST_URL="${UPSTASH_REDIS_REST_URL:-http://${loopback_host}:8079}"
  UPSTASH_REDIS_REST_TOKEN="${UPSTASH_REDIS_REST_TOKEN:-$(read_env_value UPSTASH_REDIS_REST_TOKEN)}"
  export UPSTASH_REDIS_REST_TOKEN="${UPSTASH_REDIS_REST_TOKEN:-example_token}"
  APP_URL_OVERRIDE="${APP_URL_OVERRIDE:-$(read_env_value APP_URL_OVERRIDE)}"
  export APP_URL_OVERRIDE="${APP_URL_OVERRIDE:-$default_app_url}"
  NEXTAUTH_URL="${NEXTAUTH_URL:-$(read_env_value NEXTAUTH_URL)}"
  export NEXTAUTH_URL="${NEXTAUTH_URL:-$APP_URL_OVERRIDE}"
}
