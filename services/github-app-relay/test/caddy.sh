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
config_values="$(
  node - "$config" <<'NODE'
const fs = require('node:fs');
const net = require('node:net');
const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const url = new URL(config.publicOrigin);
if (
  (url.protocol !== 'https:' && url.protocol !== 'http:') ||
  url.username !== '' ||
  url.password !== '' ||
  url.search !== '' ||
  url.hash !== '' ||
  (url.pathname !== '/' && url.pathname !== '')
) {
  console.error(`Invalid publicOrigin: ${config.publicOrigin}`);
  process.exit(1);
}
const host = config.loopbackHost;
const family = typeof host === 'string' ? net.isIP(host) : 0;
const loopback =
  family === 4
    ? host.startsWith('127.')
    : family === 6
      ? new URL(`http://[${host}]`).hostname === '[::1]'
      : false;
if (!loopback) {
  console.error(`Invalid loopbackHost: ${host}`);
  process.exit(1);
}
const dialHost = family === 6 ? `[${host}]` : host;
console.log(url.origin);
console.log(url.host);
console.log(host);
console.log(`${dialHost}:${config.loopbackPort}`);
console.log(config.loopbackPort);
NODE
)"
{
  IFS= read -r RELAY_PUBLIC_URL
  IFS= read -r RELAY_PUBLIC_HOST
  IFS= read -r RELAY_LOOPBACK_HOST
  IFS= read -r RELAY_LOOPBACK_ADDR
  IFS= read -r RELAY_PORT
} <<< "$config_values"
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
