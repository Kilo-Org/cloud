#!/usr/bin/env bash
# The account token can be active before the Workers AI endpoint recognizes it.
# Probe model metadata, not inference or Vectorize; this job never modifies provider data here.
set -euo pipefail

fail() {
  printf '::error::%s\n' "$1"
  exit 1
}

[[ -n ${CLOUDFLARE_API_TOKEN:-} ]] || fail 'CLOUDFLARE_API_TOKEN is not set'
[[ ${CLOUDFLARE_ACCOUNT_ID:-} =~ ^[0-9a-f]{32}$ ]] || fail 'CLOUDFLARE_ACCOUNT_ID is not an account id'

if [[ ${CATALOG_WORKERS_AI_TEST:-} == 1 ]]; then
  [[ ${GITHUB_ACTIONS:-} != true ]] || fail 'CATALOG_WORKERS_AI_TEST is for local tests only'
  [[ -n ${CLOUDFLARE_API_URL:-} ]] || fail 'CATALOG_WORKERS_AI_TEST needs CLOUDFLARE_API_URL'
  readonly PROTOCOLS='=http,https'
  readonly TIMEOUT_SECONDS=${CATALOG_WORKERS_AI_TEST_TIMEOUT:-30}
else
  readonly CLOUDFLARE_API_URL=https://api.cloudflare.com/client/v4
  readonly PROTOCOLS='=https'
  readonly TIMEOUT_SECONDS=30
fi

readonly URL="$CLOUDFLARE_API_URL/accounts/$CLOUDFLARE_ACCOUNT_ID/ai/models/search?per_page=1"
started=$SECONDS
deadline=$((started + TIMEOUT_SECONDS))
status=000
codes=''
while (( (remaining = deadline - SECONDS) > 0 )); do
  request_timeout=$(( remaining < 5 ? remaining : 5 ))
  if response=$(printf 'Authorization: Bearer %s\n' "$CLOUDFLARE_API_TOKEN" |
    curl -q -s --proto "$PROTOCOLS" --max-time "$request_timeout" -H @- -w '\n%{http_code}' "$URL"); then
    status=${response##*$'\n'}
    if [[ $status == 200 ]]; then
      printf 'Workers AI authentication succeeded (HTTP %s, %ss elapsed)\n' "$status" "$((SECONDS - started))"
      exit 0
    fi
    codes=$(printf '%s' "${response%$'\n'*}" | jq -csr '
      [.[] | .errors[]? | .code | numbers] | map(tostring) | join(",")' 2>/dev/null) || codes=''
  else
    status=000
    codes=''
  fi
  (( SECONDS < deadline )) && sleep 1
done
fail "Workers AI authentication did not succeed (HTTP $status, Cloudflare error codes: ${codes:-none}, $((SECONDS - started))s elapsed)"