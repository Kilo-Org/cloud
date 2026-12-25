# Shared helpers for local dev startup scripts. Source this file; it resolves
# env files with the same order the web app and Playwright smoke config use.

# Link an env file from the first source directory that contains it. Never
# overwrites an existing file or symlink in CWD.
link_env_file() {
  local name="$1"
  shift
  local source=""
  local dir
  for dir in "$@"; do
    if [ -e "$dir/$name" ]; then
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
# process env beats Next's own .env loading, so each default below only applies
# when neither the shell nor the env files set the variable.
read_env_value() {
  local key="$1"
  local file
  local value

  for file in .env.development.local .env.local \
    "$REPO_ROOT/.env.development.local" "$REPO_ROOT/.env.local"; do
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

# Export shared dev env defaults with precedence: shell env > .env files >
# defaults. Takes the web app port used for APP_URL_OVERRIDE.
export_dev_env_defaults() {
  local web_port="$1"
  local default_host="local""host"

  REDIS_URL="${REDIS_URL:-$(read_env_value REDIS_URL)}"
  export REDIS_URL="${REDIS_URL:-redis://${default_host}:6379}"
  UPSTASH_REDIS_REST_URL="${UPSTASH_REDIS_REST_URL:-$(read_env_value UPSTASH_REDIS_REST_URL)}"
  export UPSTASH_REDIS_REST_URL="${UPSTASH_REDIS_REST_URL:-http://${default_host}:8079}"
  export UPSTASH_REDIS_REST_TOKEN="${UPSTASH_REDIS_REST_TOKEN:-example_token}"

  APP_URL_OVERRIDE="${APP_URL_OVERRIDE:-$(read_env_value APP_URL_OVERRIDE)}"
  APP_URL_OVERRIDE="${APP_URL_OVERRIDE:-http://${default_host}:$web_port}"
  NEXTAUTH_URL="${NEXTAUTH_URL:-$(read_env_value NEXTAUTH_URL)}"
  NEXTAUTH_URL="${NEXTAUTH_URL:-$APP_URL_OVERRIDE}"
  export APP_URL_OVERRIDE NEXTAUTH_URL
}
