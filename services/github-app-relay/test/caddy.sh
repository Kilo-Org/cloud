#!/bin/bash
set -euo pipefail

deploy=$(cd "$(dirname "$0")/../deploy" && pwd)
source "$deploy/startup.sh"
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
fetch_caddy "$dir"
[[ $("$dir/caddy" version) == "v${CADDY_VERSION} "* ]]
[[ $CADDY_VERSION =~ ^2\.([0-9]+)\.[0-9]+$ && ${BASH_REMATCH[1]} -ge 10 ]]

"$dir/caddy" validate --config "$deploy/Caddyfile" --adapter caddyfile
"$dir/caddy" adapt --config "$deploy/Caddyfile" --adapter caddyfile | jq -e '
  [.apps.http.servers[].tls_connection_policies[]] as $tls |
  any($tls[]; .protocol_min == "tls1.3" and .curves == ["x25519mlkem768", "secp384r1"]) and
  any(.apps.tls.automation.policies[]; .key_type == "p384") and
  any(.. | objects; .["Strict-Transport-Security"] == ["max-age=63072000; includeSubDomains"])
'
