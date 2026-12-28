#!/usr/bin/env bash
# Gets a Cloudflare deploy token from STS for this GitHub Actions job, or revokes it. The token
# lasts the policy's ttlSeconds, at most 1 hour (services/sts/README.md, "Cloudflare deploy
# tokens"). It never prints a token: `mint` masks the token in the job log before anything else
# touches it and hands it on only as the step output `token`, after Cloudflare verifies it active.
#
#   sts-deploy-token.sh mint          writes the step outputs `token_id`, then `token`
#   sts-deploy-token.sh revoke <id>   revokes the token with that id
#
# STS_ENVIRONMENT names the STS that holds the job's policy: `production`
# (https://sts.kilo-sts.dev). It is both the OIDC audience and the host every request goes to.
#
# Each call exchanges a fresh GitHub OIDC token (the job needs `permissions: id-token: write`).
# STS_DEPLOY_SCRIPT names the one Worker this job deploys; the mint body then carries
# `{"script":"<name>"}`, so STS mints a token scoped to that Worker (its policy maps the name to a
# script tag) instead of the account-wide `Workers Scripts Write`. A policy that maps `scriptTags`
# requires it: without it the mint answers `denied` `script_not_allowed` and makes no token. A job
# of a policy that maps no tags (or sets `allowAllScripts: true`) leaves it unset.
# By default mint is one attempt, except that a rate-limited refusal (the hourly run-attempt cap)
# with a retry time of at most 300 s (or STS_DEPLOY_TOKEN_RATE_LIMIT_RETRY_SECONDS, 0..420 s, on
# jobs with explicit headroom) is waited out once and retried once. Ambiguous 503 unavailable mint
# answers are never retried because a creation may have reached Cloudflare. Revoke retries a
# transient 503 unavailable refusal (at most 60 s) up to twice because revoke is idempotent. The
# runtime publisher uses STS_DEPLOY_TOKEN_WAIT_FOR_ACTIVE_SLOT=1 to wait for a confirmed
# active-slot refusal to clear. Needs bash, curl and jq.
#
# Requests go over HTTPS. Only local tests can point STS and Cloudflare at the same HTTP stub;
# the script refuses test mode inside GitHub Actions. The OIDC audience never changes.
set -euo pipefail

case ${STS_ENVIRONMENT:-} in
  production) readonly AUDIENCE=https://sts.kilo-sts.dev ;;
  *)
    printf '::error::STS_ENVIRONMENT must be production\n'
    exit 1
    ;;
esac
readonly MINT_PATH=/v1/ci/cloudflare-deploy-token
readonly REVOKE_PATH=/v1/ci/cloudflare-deploy-token/revoke
# Kilo STS mints in this Cloudflare account (services/sts/wrangler.jsonc).
readonly VERIFY_PATH=/accounts/e115e769bcdd4c3d66af59d3332cb394/tokens/verify
# Cloudflare's token id, for bash. The jq patterns end in \z: their $ also matches before a
# final newline.
readonly TOKEN_ID_PATTERN='^[0-9a-f]{32}$'
readonly TOKEN_ID_JQ='^[0-9a-f]{32}\z'
# One line of printable ASCII: a newline would end the mask early and inject a step output.
readonly TOKEN_JQ='^[!-~]+\z'
readonly ACTIVE_SLOT_WAIT_SECONDS=600
readonly ACTIVE_SLOT_POLL_SECONDS=30
# The hourly run-attempt cap frees a slot when enough earlier creations leave the trailing hour.
# A refusal within this retry time is waited out once; STS's own answer stays the source of truth.
readonly MAX_RATE_LIMIT_RETRY_AFTER_SECONDS=420
readonly RATE_LIMIT_RETRY_MARGIN_SECONDS=5
readonly UNAVAILABLE_RETRY_AFTER_SECONDS=60
readonly UNAVAILABLE_RETRY_MARGIN_SECONDS=2
readonly UNAVAILABLE_REVOKE_MAX_RETRIES=2
readonly OIDC_TIMEOUT_SECONDS=30
readonly OIDC_MAX_ATTEMPTS=3
readonly STS_POST_TIMEOUT_SECONDS=60
readonly MINT_ATTEMPT_SECONDS=$((OIDC_TIMEOUT_SECONDS + STS_POST_TIMEOUT_SECONDS))

fail() {
  printf '::error::%s\n' "$1"
  exit 1
}

usage() {
  fail "Usage: sts-deploy-token.sh mint | revoke <token id>"
}

if [[ -n ${STS_DEPLOY_TOKEN_RATE_LIMIT_RETRY_SECONDS+x} ]]; then
  if [[ ! $STS_DEPLOY_TOKEN_RATE_LIMIT_RETRY_SECONDS =~ ^(0|[1-9][0-9]{0,2})$ ]] ||
    (( STS_DEPLOY_TOKEN_RATE_LIMIT_RETRY_SECONDS > MAX_RATE_LIMIT_RETRY_AFTER_SECONDS )); then
    fail "STS_DEPLOY_TOKEN_RATE_LIMIT_RETRY_SECONDS must be an integer in 0..$MAX_RATE_LIMIT_RETRY_AFTER_SECONDS"
  fi
  readonly RATE_LIMIT_RETRY_AFTER_SECONDS=$STS_DEPLOY_TOKEN_RATE_LIMIT_RETRY_SECONDS
else
  readonly RATE_LIMIT_RETRY_AFTER_SECONDS=300
fi

readonly DEFAULT_VERIFY_TIMEOUT_SECONDS=90
if [[ ${STS_DEPLOY_TOKEN_TEST:-} == 1 ]]; then
  [[ ${GITHUB_ACTIONS:-} != true ]] || fail "STS_DEPLOY_TOKEN_TEST is for local tests only"
  [[ -n ${STS_URL:-} ]] || fail "STS_DEPLOY_TOKEN_TEST needs STS_URL"
  readonly CLOUDFLARE_API_URL=$STS_URL
  readonly VERIFY_TIMEOUT_SECONDS=${STS_DEPLOY_TOKEN_TEST_VERIFY_TIMEOUT:-$DEFAULT_VERIFY_TIMEOUT_SECONDS}
  readonly PROTOCOLS='=http,https'
else
  STS_URL=$AUDIENCE
  readonly CLOUDFLARE_API_URL=https://api.cloudflare.com/client/v4
  readonly VERIFY_TIMEOUT_SECONDS=$DEFAULT_VERIFY_TIMEOUT_SECONDS
  readonly PROTOCOLS='=https'
fi
readonly STS_URL

# The mint body: a scoped per-Worker mint when the job names one, otherwise the unscoped `{}`.
readonly SCRIPT_PATTERN='^[a-z0-9][a-z0-9_-]{0,62}$'
if [[ -n ${STS_DEPLOY_SCRIPT:-} ]]; then
  [[ $STS_DEPLOY_SCRIPT =~ $SCRIPT_PATTERN ]] ||
    fail "STS_DEPLOY_SCRIPT must be a Worker name matching $SCRIPT_PATTERN"
  MINT_BODY=$(jq -cn --arg script "$STS_DEPLOY_SCRIPT" '{script: $script}')
  readonly MINT_BODY
else
  readonly MINT_BODY='{}'
fi

# Prints stdin as one compact JSON value, or `null` unless it is exactly one JSON value. jq reads a
# stream, so two concatenated objects would each pass every check and print two values.
single_json() {
  jq -cs 'if length == 1 then .[0] else null end' 2>/dev/null || printf 'null'
}

retryable_oidc_curl_exit() {
  case $1 in
    6 | 7 | 16 | 18 | 28 | 35 | 52 | 55 | 56 | 92) return 0 ;;
    *) return 1 ;;
  esac
}

# Sets OIDC to a fresh GitHub OIDC token for the STS audience and masks it: anyone who reads it
# can ask STS for a deploy token until it expires. Retries transient 429/5xx/transport failures up
# to OIDC_MAX_ATTEMPTS times and fails fast on deterministic 4xx refusals (e.g. 401/403).
fetch_oidc() {
  if [[ -z ${ACTIONS_ID_TOKEN_REQUEST_URL:-} || -z ${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-} ]]; then
    fail "No GitHub OIDC token: the job needs permissions: id-token: write"
  fi
  local attempt=1 raw="" status="" answer="" curl_rc=0 retry_base=2
  local oidc_deadline=$((SECONDS + $1))
  if [[ ${STS_DEPLOY_TOKEN_TEST:-} == 1 && -n ${STS_DEPLOY_TOKEN_TEST_OIDC_RETRY_DELAY:-} ]]; then
    retry_base=$STS_DEPLOY_TOKEN_TEST_OIDC_RETRY_DELAY
  fi
  while :; do
    curl_rc=0
    status=""
    local remaining=$((oidc_deadline - SECONDS))
    (( remaining > 0 )) || fail "GitHub did not issue an OIDC token"
    # Pass the bearer via stdin and ignore any runner curl config.
    raw=$(printf 'Authorization: Bearer %s\n' "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" |
      curl -q -sS --proto "$PROTOCOLS" --connect-timeout 10 --max-time "$remaining" -H @- -G \
        --data-urlencode "audience=$AUDIENCE" -w '\n%{http_code}' "$ACTIONS_ID_TOKEN_REQUEST_URL") || curl_rc=$?
    if (( curl_rc == 0 )); then
      status=${raw##*$'\n'}
      answer=${raw%$'\n'*}
      if [[ $status =~ ^2[0-9][0-9]$ ]]; then
        break
      fi
      if [[ $status != 429 && ! $status =~ ^5[0-9][0-9]$ ]]; then
        fail "GitHub did not issue an OIDC token"
      fi
    elif ! retryable_oidc_curl_exit "$curl_rc"; then
      fail "GitHub did not issue an OIDC token"
    fi
    if (( attempt >= OIDC_MAX_ATTEMPTS )); then
      fail "GitHub did not issue an OIDC token"
    fi
    local wait_seconds=$((retry_base * attempt))
    remaining=$((oidc_deadline - SECONDS))
    if (( remaining <= wait_seconds )); then
      fail "GitHub did not issue an OIDC token"
    fi
    printf '::warning::GitHub OIDC token request failed (attempt %d of %d, status=%s, curl=%d); retrying in %ds\n' \
      "$attempt" "$OIDC_MAX_ATTEMPTS" "${status:-none}" "$curl_rc" "$wait_seconds" >&2
    (( wait_seconds > 0 )) && sleep "$wait_seconds"
    attempt=$((attempt + 1))
  done
  answer=$(printf '%s' "$answer" | single_json)
  OIDC=$(printf '%s' "$answer" | jq -r --arg pattern "$TOKEN_JQ" \
    '.value | select(type == "string" and test($pattern))' 2>/dev/null) || OIDC=""
  [[ -n $OIDC && $OIDC != *$'\n'* ]] || fail "GitHub answered without an OIDC token"
  printf '::add-mask::%s\n' "$OIDC"
}

# POSTs the JSON body $2 to the STS path $1 with a fresh OIDC token. Sets HTTP_STATUS and BODY.
sts_post() {
  local deadline=${3:-} oidc_timeout=$OIDC_TIMEOUT_SECONDS post_timeout=$STS_POST_TIMEOUT_SECONDS
  if [[ -n $deadline ]]; then
    oidc_timeout=$(time_left "$deadline" "$oidc_timeout")
  fi
  fetch_oidc "$oidc_timeout"
  if [[ -n $deadline ]]; then
    post_timeout=$(time_left "$deadline" "$post_timeout")
  fi
  local response
  response=$(printf 'Authorization: Bearer %s\n' "$OIDC" |
    curl -q -sS --proto "$PROTOCOLS" --connect-timeout 10 --max-time "$post_timeout" -H @- \
      -H 'content-type: application/json' --data "$2" -w '\n%{http_code}' "$STS_URL$1") ||
    fail "STS is unreachable (curl exit $?)"
  HTTP_STATUS=${response##*$'\n'}
  BODY=$(printf '%s' "${response%$'\n'*}" | single_json)
}

# Fails with $1 and STS's status, reason and retry time. Never prints the body: an answer of the
# wrong shape can still hold a token.
refuse() {
  local detail
  detail=$(printf '%s' "$BODY" | jq -r '
    def word: select(type == "string" and test("^[a-z_]{1,40}\\z"));
    select(type == "object" and .status != "ok" and .status != "revoked")
    | [(.status | word), (.reason | word), (.retryAfterSeconds | numbers | "retry after \(.) s")]
    | select(length > 0)
    | join(", ")' 2>/dev/null) || detail=""
  fail "$1 (HTTP $HTTP_STATUS: ${detail:-malformed answer})"
}

wait_for_active_token() {
  local token=$1 token_id=$2 deadline=$((SECONDS + VERIFY_TIMEOUT_SECONDS))
  local remaining request_timeout response status=unreachable elapsed delay
  while (( (remaining = deadline - SECONDS) > 0 )); do
    request_timeout=$(( remaining < 5 ? remaining : 5 ))
    if response=$(printf 'Authorization: Bearer %s\n' "$token" |
      curl -q -s --proto "$PROTOCOLS" --max-time "$request_timeout" -H @- \
        -w '\n%{http_code}' "$CLOUDFLARE_API_URL$VERIFY_PATH"); then
      status=${response##*$'\n'}
      if [[ $status == 200 ]] && printf '%s' "${response%$'\n'*}" | single_json |
        jq -e --arg id "$token_id" \
          '.success == true and .result.id == $id and .result.status == "active"' >/dev/null 2>&1; then
        return
      fi
    else
      status=unreachable
    fi
    remaining=$((deadline - SECONDS))
    (( remaining > 0 )) || break
    elapsed=$((VERIFY_TIMEOUT_SECONDS - remaining))
    delay=$(( elapsed < 30 ? 1 : elapsed < 45 ? 2 : 5 ))
    sleep "$(( remaining < delay ? remaining : delay ))"
  done
  fail "Cloudflare did not verify deploy token $token_id as active within ${VERIFY_TIMEOUT_SECONDS}s (last HTTP status: $status)"
}

time_left() {
  local remaining=$(( $1 - SECONDS )) limit=$2
  (( remaining > 0 )) || fail 'STS deploy token wait deadline reached'
  printf '%s' "$((remaining < limit ? remaining : limit))"
}

mint_with_active_slot_wait() {
  if [[ ${STS_DEPLOY_TOKEN_WAIT_FOR_ACTIVE_SLOT:-} != 1 ]]; then
    sts_post "$MINT_PATH" "$MINT_BODY"
    return
  fi
  local deadline=$((SECONDS + ACTIVE_SLOT_WAIT_SECONDS))
  while (( deadline - SECONDS >= MINT_ATTEMPT_SECONDS )); do
    sts_post "$MINT_PATH" "$MINT_BODY" "$deadline"
    if [[ $HTTP_STATUS != 429 ]] || ! jq -e '
      type == "object" and .status == "limited" and .reason == "too_many_active"
      and .tokenId == null and .token == null
      and (.retryAfterSeconds | type == "number" and . > 0 and floor == .)
    ' <<<"$BODY" >/dev/null; then
      return
    fi
    if (( deadline - SECONDS < ACTIVE_SLOT_POLL_SECONDS + MINT_ATTEMPT_SECONDS )); then
      return
    fi
    # Retry-After is the holder's expiry and does not account for an earlier revoke.
    printf 'STS deploy token slot is busy; checking again in %s s\n' "$ACTIVE_SLOT_POLL_SECONDS"
    sleep "$ACTIVE_SLOT_POLL_SECONDS"
  done
}

is_retryable_unavailable() {
  [[ $HTTP_STATUS == 503 ]] && jq -e --argjson limit "$UNAVAILABLE_RETRY_AFTER_SECONDS" '
    type == "object" and .status == "unavailable"
    and .tokenId == null and .token == null
    and (.retryAfterSeconds | type == "number" and . > 0 and floor == . and . <= $limit)
  ' <<<"$BODY" >/dev/null
}

# A rate-limited refusal names when enough earlier run attempts leave the trailing hour. Waits that
# time out once, with a margin, then mints once more through the normal path: a second refusal is
# final. Longer retry times and every other refusal fail at once, unchanged.
retry_rate_limited_mint() {
  if [[ $HTTP_STATUS != 429 ]] || ! jq -e --argjson limit "$RATE_LIMIT_RETRY_AFTER_SECONDS" '
    type == "object" and .status == "limited" and .reason == "rate_limited"
    and .tokenId == null and .token == null
    and (.retryAfterSeconds | type == "number" and . > 0 and floor == . and . <= $limit)
  ' <<<"$BODY" >/dev/null; then
    return 0
  fi
  local wait_seconds
  wait_seconds=$(printf '%s' "$BODY" |
    jq -r --argjson margin "$RATE_LIMIT_RETRY_MARGIN_SECONDS" '.retryAfterSeconds + $margin')
  printf 'STS deploy token rate is limited; waiting %s s, then retrying once\n' "$wait_seconds"
  sleep "$wait_seconds"
  mint_with_active_slot_wait
}

mint() {
  [[ -n ${GITHUB_OUTPUT:-} ]] || fail "GITHUB_OUTPUT is not set"
  mint_with_active_slot_wait
  retry_rate_limited_mint
  local token token_id
  # Any one-line token is masked first, whatever the rest of the answer: a minted token whose id
  # is unusable cannot be revoked and stays valid until STS deletes it at its expiry.
  token=$(printf '%s' "$BODY" | jq -r --arg pattern "$TOKEN_JQ" \
    '.token | select(type == "string" and test($pattern))' 2>/dev/null) || token=""
  # A value with a newline is refused unmasked: masking it would cover only its first line.
  if [[ $token == *$'\n'* ]]; then
    token=""
  elif [[ -n $token ]]; then
    printf '::add-mask::%s\n' "$token"
  fi
  token_id=$(printf '%s' "$BODY" | jq -r --arg id "$TOKEN_ID_JQ" \
    'select(.status == "ok").tokenId | select(type == "string" and test($id))' 2>/dev/null) || token_id=""
  if [[ $HTTP_STATUS != 200 || ! $token_id =~ $TOKEN_ID_PATTERN ]]; then
    refuse "STS issued no deploy token"
  fi
  # Keep the id available to revoke even if the bearer is unusable or cannot be verified.
  printf 'token_id=%s\n' "$token_id" >>"$GITHUB_OUTPUT"
  [[ -n $token ]] || refuse "STS issued no deploy token"
  wait_for_active_token "$token" "$token_id"
  printf 'token=%s\n' "$token" >>"$GITHUB_OUTPUT"
  printf 'STS issued deploy token %s\n' "$token_id"
}

revoke() {
  local token_id=$1
  [[ $token_id =~ $TOKEN_ID_PATTERN ]] || fail "Not a deploy token id; nothing was sent"
  local attempt=0 wait_seconds
  while true; do
    sts_post "$REVOKE_PATH" "{\"tokenId\":\"$token_id\"}"
    if ! is_retryable_unavailable || (( attempt >= UNAVAILABLE_REVOKE_MAX_RETRIES )); then
      break
    fi
    attempt=$((attempt + 1))
    wait_seconds=$(printf '%s' "$BODY" |
      jq -r --argjson margin "$UNAVAILABLE_RETRY_MARGIN_SECONDS" '.retryAfterSeconds + $margin')
    printf 'STS deploy token revoke is unavailable; waiting %s s, then retrying (%s/%s)\n' \
      "$wait_seconds" "$attempt" "$UNAVAILABLE_REVOKE_MAX_RETRIES"
    sleep "$wait_seconds"
  done
  if [[ $HTTP_STATUS != 200 ]] || ! printf '%s' "$BODY" | jq -e --arg id "$token_id" \
    '.status == "revoked" and .tokenId == $id' >/dev/null 2>&1; then
    refuse "STS did not revoke deploy token $token_id"
  fi
  printf 'STS revoked deploy token %s\n' "$token_id"
}

case ${1:-} in
  mint)
    [[ $# -eq 1 ]] || usage
    mint
    ;;
  revoke)
    [[ $# -eq 2 ]] || usage
    revoke "$2"
    ;;
  *) usage ;;
esac
