#!/usr/bin/env bash
set -euo pipefail

OFFSET=${KILO_PORT_OFFSET:-0}
TARGET_PORT=${PORT:-$((3000 + OFFSET))}

# Find an available port starting from TARGET_PORT (same behavior as Next.js auto-increment).
# Tries TARGET_PORT through TARGET_PORT+9, then falls back to port 0 (OS-assigned).
# Uses Node.js stdlib only — no external dependencies.
PORT=$(node -e "
  const net = require('net');
  function tryPort(port, retries) {
    return new Promise((resolve, reject) => {
      const server = net.createServer();
      server.once('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          resolve(retries > 0 ? tryPort(port + 1, retries - 1) : tryPort(0, 0));
        } else {
          reject(err);
        }
      });
      server.once('listening', () => {
        const assignedPort = server.address().port;
        server.close(() => resolve(assignedPort));
      });
      server.listen(port);
    });
  }
  tryPort(${TARGET_PORT}, 10).then(p => console.log(String(p)));
")

REPO_ROOT="$(git rev-parse --show-toplevel)"
echo "$PORT" > "$REPO_ROOT/.dev-port"
echo "Dev server starting on port $PORT (written to $REPO_ROOT/.dev-port)"

# Next.js loads .env* files from CWD. When running from apps/web/, symlink
# the repo-root env files so env vars are available without duplication.
for envfile in .env.local .env.development.local; do
  if [ -f "$REPO_ROOT/$envfile" ] && [ ! -f "$envfile" ]; then
    ln -s "$REPO_ROOT/$envfile" "$envfile"
    echo "Symlinked $REPO_ROOT/$envfile → $(pwd)/$envfile"
  fi
done

# Read a value from the local env files without sourcing them. These exports
# happen before `next dev` starts, and exported process env always beats
# Next's own .env loading — so without this passthrough, APP_URL_OVERRIDE /
# NEXTAUTH_URL set in .env.local (e.g. a LAN IP for phone testing) are
# silently shadowed by the localhost default below.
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

export PORT
# Precedence: shell env > .env files > default port. An offset worktree runs
# its own Redis, and its .env.local names that port.
REDIS_URL="${REDIS_URL:-$(read_env_value REDIS_URL)}"
export REDIS_URL="${REDIS_URL:-redis://localhost:6379}"
UPSTASH_REDIS_REST_URL="${UPSTASH_REDIS_REST_URL:-$(read_env_value UPSTASH_REDIS_REST_URL)}"
export UPSTASH_REDIS_REST_URL="${UPSTASH_REDIS_REST_URL:-http://localhost:8079}"
export UPSTASH_REDIS_REST_TOKEN="${UPSTASH_REDIS_REST_TOKEN:-example_token}"
NEXT_DEV_HOSTNAME="${NEXT_DEV_HOSTNAME:-0.0.0.0}"
# Precedence: shell env > .env files > live dev port (auto-increment aware).
APP_URL_OVERRIDE="${APP_URL_OVERRIDE:-$(read_env_value APP_URL_OVERRIDE)}"
APP_URL_OVERRIDE="${APP_URL_OVERRIDE:-http://localhost:$PORT}"
NEXTAUTH_URL="${NEXTAUTH_URL:-$(read_env_value NEXTAUTH_URL)}"
NEXTAUTH_URL="${NEXTAUTH_URL:-$APP_URL_OVERRIDE}"
factory_identity_secret="${FACTORY_IDENTITY_DEV_SECRET:-$(read_env_value FACTORY_IDENTITY_DEV_SECRET)}"
if [ -n "$factory_identity_secret" ] || [ -n "${FACTORY_WORKFLOW_DEV_HANDOFF_SECRET:-$(read_env_value FACTORY_WORKFLOW_DEV_HANDOFF_SECRET)}" ]; then
  NEXT_DEV_HOSTNAME=127.0.0.1
  # Next's separate dev trace writer otherwise persists authorization query strings.
  export NEXT_TRACE_SPAN_THRESHOLD_MS=9007199254740991
fi
if [ -n "$factory_identity_secret" ]; then
  KILO_DEV_ORIGIN="${KILO_DEV_ORIGIN:-$(read_env_value KILO_DEV_ORIGIN)}"
  if [ "$KILO_DEV_ORIGIN" != "http://localhost:$PORT" ] || [ "$KILO_DEV_ORIGIN" != "$APP_URL_OVERRIDE" ] || [ "$NEXTAUTH_URL" != "$KILO_DEV_ORIGIN" ]; then
    echo 'Factory requires an exact, available KILO_DEV_ORIGIN matching the local Web port.' >&2
    exit 1
  fi
fi
# Node reads NODE_EXTRA_CA_CERTS at startup, before Next loads .env*, so a CA
# bundle set in .env.local only reaches it through this export. Unset stays
# unset: a stray empty value would disable nothing but is not worth exporting.
NODE_EXTRA_CA_CERTS="${NODE_EXTRA_CA_CERTS:-$(read_env_value NODE_EXTRA_CA_CERTS)}"
export APP_URL_OVERRIDE
export NEXT_DEV_HOSTNAME
export NEXTAUTH_URL
if [ -n "$NODE_EXTRA_CA_CERTS" ]; then
  export NODE_EXTRA_CA_CERTS
fi
exec next dev -H "$NEXT_DEV_HOSTNAME" -p "$PORT" "$@"
