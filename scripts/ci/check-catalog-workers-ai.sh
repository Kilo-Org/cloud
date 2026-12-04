#!/usr/bin/env bash
# Workers AI model metadata can accept a token before the inference endpoint does.
# Probe the catalog's embedding model directly, without touching Vectorize.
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
  readonly TIMEOUT_SECONDS=${CATALOG_WORKERS_AI_TEST_TIMEOUT:-60}
else
  readonly CLOUDFLARE_API_URL=https://api.cloudflare.com/client/v4
  readonly PROTOCOLS='=https'
  readonly TIMEOUT_SECONDS=60
fi

readonly URL="$CLOUDFLARE_API_URL/accounts/$CLOUDFLARE_ACCOUNT_ID/ai/run/@cf/baai/bge-base-en-v1.5"
started=$SECONDS
deadline=$((started + TIMEOUT_SECONDS))
status=000
codes=''
reported_401=false
while (( (remaining = deadline - SECONDS) > 0 )); do
  request_timeout=$(( remaining < 5 ? remaining : 5 ))
  if ! response=$(printf 'Authorization: Bearer %s\n' "$CLOUDFLARE_API_TOKEN" |
    curl -q -s --proto "$PROTOCOLS" --max-time "$request_timeout" -H @- \
      -H 'Content-Type: application/json' --data '{"text":["ready"]}' -w '\n%{http_code}' "$URL"); then
    status=000
    codes=''
    break
  fi
  status=${response##*$'\n'}
  body=${response%$'\n'*}
  if [[ $status == 200 ]] && jq -e '.success == true' <<<"$body" >/dev/null 2>&1; then
    printf 'Workers AI inference succeeded (HTTP 200, Cloudflare error codes: none, %ss elapsed)\n' "$((SECONDS - started))"
    exit 0
  fi
  codes=$(jq -csr '[.[] | .errors[]? | .code | numbers] | map(tostring) | join(",")' \
    <<<"$body" 2>/dev/null) || codes=''
  [[ $status == 401 ]] || break
  if [[ $reported_401 == false ]]; then
    printf 'Workers AI inference not ready (HTTP 401, Cloudflare error codes: %s, %ss elapsed)\n' \
      "${codes:-none}" "$((SECONDS - started))"
    reported_401=true
  fi
  (( SECONDS < deadline )) && sleep 1
done
fail "Workers AI inference did not succeed (HTTP $status, Cloudflare error codes: ${codes:-none}, $((SECONDS - started))s elapsed)"