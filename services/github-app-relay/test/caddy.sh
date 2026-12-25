#!/bin/bash
set -euo pipefail

deploy=$(cd "$(dirname "$0")/../deploy" && pwd)
source "$deploy/startup.sh"
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
fetch_caddy "$dir"
[[ $("$dir/caddy" version) == "v${CADDY_VERSION} "* ]]
[[ $CADDY_VERSION =~ ^2\.([0-9]+)\.[0-9]+$ && ${BASH_REMATCH[1]} -ge 10 ]]

config="$deploy/config.json"
RELAY_PUBLIC_URL=$(jq -er '.publicOrigin' "$config")
RELAY_PUBLIC_HOST="${RELAY_PUBLIC_URL#*://}"
RELAY_PUBLIC_HOST="${RELAY_PUBLIC_HOST%%/*}"
RELAY_LOOPBACK_HOST=$(jq -er '.loopbackHost' "$config")
RELAY_PORT=$(jq -er '.loopbackPort' "$config")
if [[ "$RELAY_LOOPBACK_HOST" == *:* ]]; then
  RELAY_LOOPBACK_ADDR="[${RELAY_LOOPBACK_HOST}]:${RELAY_PORT}"
else
  RELAY_LOOPBACK_ADDR="${RELAY_LOOPBACK_HOST}:${RELAY_PORT}"
fi
export RELAY_PUBLIC_HOST RELAY_PUBLIC_URL RELAY_LOOPBACK_HOST RELAY_LOOPBACK_ADDR RELAY_PORT

"$dir/caddy" validate --config "$deploy/Caddyfile" --adapter caddyfile
adapted="$("$dir/caddy" adapt --config "$deploy/Caddyfile" --adapter caddyfile)"
printf '%s\n' "$adapted" | jq -e \
  --arg host "$RELAY_PUBLIC_HOST" --arg dial "$RELAY_LOOPBACK_ADDR" '
  [.apps.http.servers[].tls_connection_policies[]] as $tls |
  any($tls[]; .protocol_min == "tls1.3" and .curves == ["x25519mlkem768", "secp384r1"]) and
  any(.apps.tls.automation.policies[]; .key_type == "p384") and
  any(.. | objects; .["Strict-Transport-Security"] == ["max-age=63072000; includeSubDomains"]) and
  any(.. | objects; (.host? | type == "array") and (.host | index($host) != null)) and
  any(.. | objects; .handler == "reverse_proxy" and any(.upstreams[]?; .dial == $dial))
'
