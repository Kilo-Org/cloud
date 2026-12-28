#!/usr/bin/env bash
set -euo pipefail

# The ai-gateway app serves a slice of the web app's routes, so it runs with the
# web app's environment. PORT is left alone: the dev session exports it for the
# web app.
REPO_ROOT="$(git rev-parse --show-toplevel)"
WEB_DIR="$REPO_ROOT/apps/web"
OFFSET=${KILO_PORT_OFFSET:-0}
AI_GATEWAY_BASE_PORT="$(cd "$REPO_ROOT" && node --input-type=module -e 'import { LOCAL_AI_GATEWAY_BASE_PORT } from "./apps/web/ai-gateway-rewrites.mjs"; process.stdout.write(String(LOCAL_AI_GATEWAY_BASE_PORT));')"
AI_GATEWAY_PORT=${AI_GATEWAY_PORT:-$((AI_GATEWAY_BASE_PORT + OFFSET))}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../../../scripts/dev-env.sh"

# Next.js loads .env* files from CWD. Link the files the web app reads: its
# committed .env, plus the local files from apps/web or, failing that, the repo
# root (the same fallback scripts/dev.sh applies for the web app).
for envfile in .env .env.local .env.development.local; do
  link_env_file "$envfile" "$WEB_DIR" "$REPO_ROOT"
done

# Links in responses, such as sign-in and billing URLs, must point at the web
# app rather than at this app. dev:start passes AI_GATEWAY_WEB_PORT because it
# starts this app before the web app writes .dev-port.
WEB_PORT=${AI_GATEWAY_WEB_PORT:-$(cat "$REPO_ROOT/.dev-port" 2>/dev/null || echo $((3000 + OFFSET)))}
export_dev_env_defaults "$WEB_PORT"

if [ "${STS_LOCAL_WORKLOAD:-}" = ai-gateway ]; then
  decision_key_file="$(cd "$REPO_ROOT" && node --import tsx --input-type=module -e \
    'import { localRoutingDecisionSecretFile } from "./dev/local/auth/state.ts"; process.stdout.write(localRoutingDecisionSecretFile());')"
  export AUTO_ROUTING_DECISION_SECRET
  AUTO_ROUTING_DECISION_SECRET="$(< "$decision_key_file")"
fi

echo "ai-gateway dev server starting on port $AI_GATEWAY_PORT"
exec next dev -H "${NEXT_DEV_HOSTNAME:-0.0.0.0}" -p "$AI_GATEWAY_PORT" "$@"
