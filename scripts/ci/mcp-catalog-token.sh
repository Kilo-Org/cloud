#!/usr/bin/env bash
set +x
set -euo pipefail

readonly sts=https://sts.kiloapps.io
readonly jwt='\A[A-Za-z0-9_-]+(?:[.][A-Za-z0-9_-]+){2}\z'

fail() {
  printf '::error::%s\n' "$1" >&2
  exit 1
}

post() {
  local url=$1 payload=$2 credential=$3 peer=$4 response status
  response=$(printf 'Authorization: Bearer %s\n' "$credential" |
    curl -q -s --proto '=https' --connect-timeout 10 --max-time 60 --max-filesize 32768 -H @- \
      -H 'content-type: application/json' --data "$payload" -w '\n%{http_code}' "$url") ||
    fail "$peer is unreachable"
  status=${response##*$'\n'}
  [[ $status == 200 ]] || fail "$peer returned HTTP $status"
  printf '%s' "${response%$'\n'*}"
}

# Actions comparisons fold case. Match the raw selector here before any credential is sent.
shopt -u nocasematch
case ${MCP_CATALOG_MINT_AUTH:-} in
  service-token)
    [[ -n ${ACTIONS_ID_TOKEN_REQUEST_URL:-} && -n ${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-} ]] ||
      fail 'The catalog mint needs GitHub OIDC'
    oidc_response=$(printf 'Authorization: Bearer %s\n' "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" |
      curl -q -s --fail --proto '=https' --connect-timeout 10 --max-time 30 --max-filesize 32768 -H @- -G \
        --data-urlencode "audience=$sts" "$ACTIONS_ID_TOKEN_REQUEST_URL") ||
      fail 'GitHub did not issue an OIDC token'
    oidc=$(jq -ers --arg jwt "$jwt" '
      select(length == 1) | .[0].value | select(type == "string" and test($jwt))
    ' <<<"$oidc_response" 2>/dev/null) || fail 'Invalid GitHub OIDC response'
    printf '::add-mask::%s\n' "$oidc"

    response=$(post "$sts/v1/token" '{"tokens":[{"audience":"web","scope":"web:mcp-catalog-token.mint"}]}' "$oidc" STS)
    bearer=$(jq -ers --arg jwt "$jwt" '
      select(length == 1) | .[0] | select(.status == "ok" and (.tokens | type == "array" and length == 1))
      | .tokens[0] | select(.status == "issued" and .audience == "web" and .scope == "web:mcp-catalog-token.mint")
      | .token | select(type == "string" and test($jwt))
    ' <<<"$response" 2>/dev/null) || fail 'STS did not issue the catalog mint scope'
    printf '::add-mask::%s\n' "$bearer"
    ;;
  legacy)
    bearer=${MCP_CATALOG_TOKEN_SECRET:-}
    [[ -n $bearer && $bearer != *$'\r'* && $bearer != *$'\n'* ]] ||
      fail 'The legacy catalog mint key is missing or invalid'
    ;;
  *) fail 'MCP_CATALOG_MINT_AUTH must be service-token or legacy' ;;
esac

response=$(post https://app.kilo.ai/api/internal/mcp-catalog/token '{}' "$bearer" 'Web catalog mint')
fields=$(jq -ers --arg jwt "$jwt" '
  select(length == 1) | .[0]
  | select(.token | type == "string" and test($jwt))
  | select(.organizationId | type == "string" and test("\\A[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\\z"))
  | [.token, .organizationId] | @tsv
' <<<"$response" 2>/dev/null) || fail 'Invalid Web catalog mint response'
IFS=$'\t' read -r token organization_id <<<"$fields"
printf '::add-mask::%s\n' "$token"
printf 'token=%s\norganization_id=%s\n' "$token" "$organization_id" >> "$GITHUB_OUTPUT"
