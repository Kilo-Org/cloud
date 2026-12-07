#!/usr/bin/env bash
#
# Issues or revokes a short-lived Postgres migration login from Kilo STS using this job's GitHub
# OIDC token.
#
# Tokens, passwords, and connection URLs never appear in argv or logs: curl reads its Authorization
# header from stdin, jq reads responses from files in a mode 0700 temp directory deleted on exit,
# and both the full connectionUrl and its password segment are masked with ::add-mask:: before
# writing to GITHUB_OUTPUT. Nothing is written to GITHUB_ENV.
set -euo pipefail
umask 077
export LC_ALL=C

readonly MAX_BODY_BYTES=65536
readonly MAX_ATTEMPTS=3
readonly MAX_RETRY_WAIT_SECONDS=60
readonly DEFAULT_RETRY_WAIT_SECONDS=5

fail() {
  local unsafe='[^A-Za-z0-9 ._:;/()=,-]'
  local message=${1//$unsafe/?}
  printf '::error title=sts-db-lease::%s\n' "${message:0:300}"
  exit 1
}

warn() {
  local unsafe='[^A-Za-z0-9 ._:;/()=,-]'
  local message=${1//$unsafe/?}
  printf '::warning title=sts-db-lease::%s\n' "${message:0:300}"
}

unconfirmed_revoke() {
  if [[ $fail_on_unconfirmed_revoke == true ]]; then
    fail "$1"
  fi
  warn "$1"
  exit 0
}

for tool in cat curl date jq mktemp rm sleep; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed on the runner"
done

mode=${INPUT_MODE:-issue}
target=${INPUT_TARGET:-}
lease_id=${INPUT_LEASE_ID:-}
ttl_seconds=${INPUT_TTL_SECONDS:-}
statement_timeout_ms=${INPUT_STATEMENT_TIMEOUT_MS:-}
sts_url=${INPUT_STS_URL:-https://sts.kiloapps.io}
fail_on_unconfirmed_revoke=${INPUT_FAIL_ON_UNCONFIRMED_REVOKE:-false}
max_total_seconds=${INPUT_MAX_TOTAL_SECONDS:-}

case $fail_on_unconfirmed_revoke in
  true | false) ;;
  *) fail "input fail-on-unconfirmed-revoke must be true or false" ;;
esac

# An optional wall-clock budget lets a revoke step stay inside the job's reserved time. Empty keeps
# the existing unbounded (3 attempts, sleeps up to 60s) behavior for migration workflows.
if [[ -n $max_total_seconds ]]; then
  if [[ ! $max_total_seconds =~ ^[0-9]{1,3}$ ]]; then
    fail "input max-total-seconds must be an integer"
  fi
  if ((10#$max_total_seconds < 15 || 10#$max_total_seconds > 300)); then
    fail "input max-total-seconds must be between 15 and 300"
  fi
fi

case $mode in
  issue | revoke) ;;
  *) fail "input mode must be issue or revoke" ;;
esac

case $sts_url in
  https://sts.kiloapps.io | https://sts-staging.kiloapps.io) ;;
  *) fail "input sts-url must be https://sts.kiloapps.io or https://sts-staging.kiloapps.io" ;;
esac

if [[ $mode == issue ]]; then
  case $target in
    app | uts)
      role_prefix=kilo_mig_
      [[ -z $statement_timeout_ms ]] ||
        fail "input statement-timeout-ms is not accepted for a migration target"
      ;;
    app-readonly)
      role_prefix=kilo_ro_
      ;;
    app-dml)
      role_prefix=kilo_op_
      ;;
    *) fail "input target must be app, uts, app-readonly or app-dml" ;;
  esac
  if [[ -n $ttl_seconds && ! $ttl_seconds =~ ^[0-9]{1,5}$ ]]; then
    fail "input ttl-seconds must be a positive integer"
  fi
  if [[ -n $statement_timeout_ms ]]; then
    if [[ ! $statement_timeout_ms =~ ^[0-9]{1,7}$ ]]; then
      fail "input statement-timeout-ms must be an integer"
    fi
    if ((10#$statement_timeout_ms < 5000 || 10#$statement_timeout_ms > 1800000)); then
      fail "input statement-timeout-ms must be between 5000 and 1800000"
    fi
  fi
  [[ -n ${GITHUB_OUTPUT-} && -f $GITHUB_OUTPUT ]] ||
    fail "GITHUB_OUTPUT is not set; run this action in a GitHub Actions job"
else
  if [[ -z $lease_id ]]; then
    echo "sts-db-lease: no lease-id supplied; nothing to revoke."
    exit 0
  fi
  [[ $lease_id =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] ||
    fail "input lease-id is not a valid UUID"
fi

[[ -n ${ACTIONS_ID_TOKEN_REQUEST_URL-} && -n ${ACTIONS_ID_TOKEN_REQUEST_TOKEN-} ]] ||
  fail "no GitHub OIDC token available; the job needs permissions: id-token: write"
[[ $ACTIONS_ID_TOKEN_REQUEST_URL =~ ^https://[^[:space:]\"\\]+$ ]] ||
  fail "ACTIONS_ID_TOKEN_REQUEST_URL is not an https URL"
[[ $ACTIONS_ID_TOKEN_REQUEST_TOKEN =~ ^[A-Za-z0-9._-]+$ ]] ||
  fail "ACTIONS_ID_TOKEN_REQUEST_TOKEN has an unexpected format"

temp_root=${RUNNER_TEMP:-${TMPDIR:-/tmp}}
tmp=$(mktemp -d "$temp_root/sts-db-lease.XXXXXX") || fail "could not create a temporary directory"
cleanup() {
  rm -rf -- "$tmp"
}
trap cleanup EXIT

curl_options=(--silent --proto '=https' --max-filesize "$MAX_BODY_BYTES" --write-out '%{http_code}')

retryable_curl_exit() {
  case $1 in
    7 | 16 | 28 | 35 | 52 | 55 | 56 | 92) return 0 ;;
    *) return 1 ;;
  esac
}

audience=${sts_url//:/%3A}
audience=${audience//\//%2F}
separator='?'
[[ $ACTIONS_ID_TOKEN_REQUEST_URL == *\?* ]] && separator='&'
oidc_url="$ACTIONS_ID_TOKEN_REQUEST_URL${separator}audience=$audience"

# Wall-clock budget for every OIDC/STS call and retry sleep, when the caller sets one.
budget_enabled=false
deadline_epoch=0
if [[ -n $max_total_seconds ]]; then
  budget_enabled=true
  deadline_epoch=$(( $(date +%s) + 10#$max_total_seconds ))
fi
remaining_budget() {
  echo $((deadline_epoch - $(date +%s)))
}

request_oidc_token() {
  local max_time=${1:-30}
  local status curl_exit=0
  rm -f -- "$tmp/oidc.json"
  status=$(
    printf 'header = "Authorization: Bearer %s"\nurl = "%s"\n' \
      "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$oidc_url" |
      curl -q --config - "${curl_options[@]}" --max-time "$max_time" --output "$tmp/oidc.json" 2>/dev/null
  ) || curl_exit=$?
  if ((curl_exit != 0)); then
    retryable_curl_exit "$curl_exit" ||
      fail "GitHub OIDC token request failed (curl exit $curl_exit)"
    problem="GitHub OIDC token request failed (curl exit $curl_exit)"
    return 1
  fi
  if [[ $status =~ ^5[0-9][0-9]$ ]]; then
    problem="GitHub OIDC token request returned HTTP $status"
    return 1
  fi
  [[ $status == 200 ]] || fail "GitHub OIDC token request returned HTTP ${status:0:3}"
  jq -s -r '
    if length == 1 and (.[0] | type == "object" and (.value | type) == "string"
      and (.value | test("^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$")))
    then "::add-mask::" + .[0].value
    else error
    end
  ' "$tmp/oidc.json" 2>/dev/null || fail "GitHub OIDC response holds no token"
}

refusal_detail() {
  jq -s -r '
    if length == 1 and (.[0] | type == "object")
    then .[0] | [.status, .reason, .error] | map(select(type == "string" and test("^[a-z_]{1,64}$"))) | join(" ")
    else empty
    end
  ' "$tmp/response.json" 2>/dev/null || true
}

refusal_reason() {
  jq -s -r '
    if length == 1 and (.[0] | type == "object" and (.reason | type) == "string" and (.reason | test("^[a-z_]{1,64}$")))
    then .[0].reason
    else empty
    end
  ' "$tmp/response.json" 2>/dev/null || true
}

raw_retry_after_from_response() {
  jq -s -r '
    if length == 1 and (.[0] | type == "object" and (.retryAfterSeconds | type) == "number")
    then .[0].retryAfterSeconds | floor
    else empty
    end
  ' "$tmp/response.json" 2>/dev/null || true
}

# A successful answer must be exactly one JSON document: a multi-object stream could hide a
# refusal or a second answer behind the object the script reads.
single_json_object() {
  jq -s -e 'length == 1 and (.[0] | type == "object")' "$tmp/response.json" >/dev/null 2>&1
}

# A revoke is confirmed only by this lease's own `revoked` answer, never by a bare HTTP 200.
revoke_confirmed() {
  jq -s -e --arg expected_lease_id "$lease_id" '
    length == 1 and
    (.[0] | type == "object" and .status == "revoked" and .leaseId == $expected_lease_id)
  ' "$tmp/response.json" >/dev/null 2>&1
}

retry_wait_from_response() {
  local retry_after
  retry_after=$(raw_retry_after_from_response)
  if [[ $retry_after =~ ^[0-9]+$ ]] && ((retry_after >= 1)); then
    if ((retry_after > MAX_RETRY_WAIT_SECONDS)); then
      echo "$MAX_RETRY_WAIT_SECONDS"
    else
      echo "$retry_after"
    fi
  else
    echo "$DEFAULT_RETRY_WAIT_SECONDS"
  fi
}

if [[ $mode == issue ]]; then
  endpoint="$sts_url/v1/ci/db-migration-lease"
  if [[ -n $ttl_seconds && -n $statement_timeout_ms ]]; then
    jq -n --arg target "$target" --argjson ttl "$ttl_seconds" \
      --argjson timeout "$((10#$statement_timeout_ms))" \
      '{ target: $target, ttlSeconds: $ttl, statementTimeoutMs: $timeout }' >"$tmp/request.json"
  elif [[ -n $ttl_seconds ]]; then
    jq -n --arg target "$target" --argjson ttl "$ttl_seconds" \
      '{ target: $target, ttlSeconds: $ttl }' >"$tmp/request.json"
  elif [[ -n $statement_timeout_ms ]]; then
    jq -n --arg target "$target" --argjson timeout "$((10#$statement_timeout_ms))" \
      '{ target: $target, statementTimeoutMs: $timeout }' >"$tmp/request.json"
  else
    jq -n --arg target "$target" '{ target: $target }' >"$tmp/request.json"
  fi
else
  endpoint="$sts_url/v1/ci/db-migration-lease/revoke"
  jq -n --arg leaseId "$lease_id" '{ leaseId: $leaseId }' >"$tmp/request.json"
fi

attempt=1
budget_exhausted=false
while :; do
  problem=""
  wait_seconds=$DEFAULT_RETRY_WAIT_SECONDS
  oidc_max_time=30
  sts_max_time=30
  if [[ $budget_enabled == true ]]; then
    remaining=$(remaining_budget)
    if ((remaining <= 0)); then
      problem="the ${max_total_seconds}s step budget is exhausted"
      budget_exhausted=true
      break
    fi
    # Cap each call so a slow endpoint cannot consume the whole budget in one attempt.
    oidc_max_time=$((remaining < 15 ? remaining : 15))
  fi
  if request_oidc_token "$oidc_max_time"; then
    if [[ $budget_enabled == true ]]; then
      # The OIDC call may have consumed most of the budget: never start STS with no time left.
      remaining=$(remaining_budget)
      if ((remaining <= 0)); then
        problem="the ${max_total_seconds}s step budget is exhausted"
        budget_exhausted=true
        break
      fi
      sts_max_time=$((remaining < 15 ? remaining : 15))
    fi
    rm -f -- "$tmp/response.json"
    jq -r '"header = \"Authorization: Bearer " + .value + "\""' "$tmp/oidc.json" >"$tmp/curl.cfg"
    printf 'header = "Content-Type: application/json"\nurl = "%s"\n' "$endpoint" >>"$tmp/curl.cfg"
    curl_exit=0
    status=$(
      curl -q --config "$tmp/curl.cfg" "${curl_options[@]}" \
        --max-time "$sts_max_time" --request POST --data-binary "@$tmp/request.json" \
        --output "$tmp/response.json" 2>/dev/null
    ) || curl_exit=$?
    rm -f -- "$tmp/curl.cfg" "$tmp/oidc.json"

    if ((curl_exit != 0)); then
      if [[ $mode == issue ]]; then
        # Never retry an ambiguous issue transport error automatically if a role may exist?
        # Transient connect/TLS failures before sending or 503s may retry; cap at MAX_ATTEMPTS.
        if retryable_curl_exit "$curl_exit"; then
          problem="STS request failed (curl exit $curl_exit)"
        else
          fail "STS request failed (curl exit $curl_exit)"
        fi
      else
        if retryable_curl_exit "$curl_exit"; then
          problem="STS revoke request failed (curl exit $curl_exit)"
        else
          unconfirmed_revoke "STS revoke request failed (curl exit $curl_exit); expiry alarm will drop the role"
        fi
      fi
    elif [[ $status == 200 ]]; then
      if [[ $mode == revoke ]]; then
        if ! single_json_object || ! revoke_confirmed; then
          unconfirmed_revoke "STS revoke answer did not confirm lease ${lease_id:0:8}; expiry alarm will drop the role"
        fi
      elif ! single_json_object; then
        fail "STS returned a DB migration lease response that is not one JSON object"
      fi
      break
    elif [[ $status == 429 ]]; then
      detail=$(refusal_detail)
      reason=$(refusal_reason)
      raw_retry_after=$(raw_retry_after_from_response)
      if [[ $mode == issue ]] && { [[ $reason == run_limit || $reason == failure_limit ]] || { [[ $reason == rate_limited && $raw_retry_after =~ ^[0-9]+$ ]] && ((raw_retry_after > MAX_RETRY_WAIT_SECONDS)); }; }; then
        fail "STS refused DB migration lease with HTTP 429${detail:+ ($detail)}${raw_retry_after:+ (retryAfterSeconds=$raw_retry_after)}"
      fi
      problem="STS returned HTTP 429${detail:+ ($detail)}${raw_retry_after:+ (retryAfterSeconds=$raw_retry_after)}"
      wait_seconds=$(retry_wait_from_response)
    elif [[ $status == 408 || $status == 503 || $status =~ ^5[0-9][0-9]$ ]]; then
      # 408 is STS's `request_timeout`: the body never finished, so nothing ran and a retry is safe.
      detail=$(refusal_detail)
      problem="STS returned HTTP $status${detail:+ ($detail)}"
      wait_seconds=$(retry_wait_from_response)
    else
      detail=$(refusal_detail)
      if [[ $mode == revoke ]]; then
        unconfirmed_revoke "STS revoke returned HTTP ${status:0:3}${detail:+ ($detail)}; expiry alarm will drop the role"
      fi
      fail "STS refused DB migration lease with HTTP ${status:0:3}${detail:+ ($detail)}"
    fi
  fi

  if ((attempt >= MAX_ATTEMPTS)); then
    if [[ $mode == revoke ]]; then
      unconfirmed_revoke "STS revoke failed after $MAX_ATTEMPTS attempts ($problem); expiry alarm will drop the role"
    fi
    fail "STS DB migration lease failed after $MAX_ATTEMPTS attempts ($problem)"
  fi
  if [[ $budget_enabled == true ]]; then
    remaining=$(remaining_budget)
    cap=$((remaining - 5))
    if ((cap <= 0)); then
      problem="the ${max_total_seconds}s step budget is exhausted"
      budget_exhausted=true
      break
    fi
    if ((wait_seconds > 20)); then
      wait_seconds=20
    fi
    if ((wait_seconds > cap)); then
      wait_seconds=$cap
    fi
  fi
  attempt=$((attempt + 1))
  sleep "$wait_seconds"
done

if [[ $budget_exhausted == true ]]; then
  if [[ $mode == revoke ]]; then
    unconfirmed_revoke "STS revoke stopped ($problem); expiry alarm will drop the role"
  fi
  fail "STS DB migration lease stopped ($problem)"
fi

if [[ $mode == revoke ]]; then
  echo "sts-db-lease: revoked lease $lease_id."
  exit 0
fi

# Validate issue response and mask both the full connectionUrl and its password before output. The
# answer must be one object, for the requested target, and carry the lease's own fields: a UUID the
# revoke path accepts, a single-line ISO-8601 expiry (GITHUB_OUTPUT takes one line), and a
# connection URL with a non-empty password to mask.
operator=false
[[ $target == app-readonly || $target == app-dml ]] && operator=true
jq -s -e --arg expected_target "$target" --arg expected_prefix "$role_prefix" \
  --arg expected_timeout "$statement_timeout_ms" --arg operator "$operator" '
  length == 1 and
  (.[0] as $lease |
    ($lease | type == "object" and
      .status == "ok" and
      .target == $expected_target and
      (.leaseId | type == "string" and test("\\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\\z")) and
      (.roleName | type == "string" and startswith($expected_prefix) and test("\\Akilo_(mig|ro|op)_[0-9]{1,20}_[a-z0-9]{12}\\z")) and
      (.connectionUrl | type == "string" and test("\\Apostgresql://[^:@/\\s]+:[^@/\\s]+@[^\\s]+\\z")) and
      (.connectionUrl | capture("\\Apostgresql://(?<user>[^:@/]+):") | .user == $lease.roleName) and
      (($operator == "true" and
          (.statementTimeoutMs | type == "number" and . == floor and . >= 5000 and . <= 1800000) and
          (($expected_timeout | length) == 0 or .statementTimeoutMs <= ($expected_timeout | tonumber)))
        or ($operator == "false" and (has("statementTimeoutMs") | not))) and
      (.ttlSeconds | type == "number" and . == floor) and
      (.expiresAt | type == "string" and test("\\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z\\z"))))
' "$tmp/response.json" >/dev/null 2>&1 || fail "STS returned an unexpected DB migration lease payload"

# Mask the connection URL and its password segment (escaping % for GitHub workflow commands).
jq -r '
  def esc: gsub("%"; "%25") | gsub("\r"; "%0D") | gsub("\n"; "%0A");
  .connectionUrl as $url |
  ($url | capture("^postgresql://[^:@/]+:(?<pw>[^@/]+)@").pw) as $pw |
  "::add-mask::" + ($url | esc),
  "::add-mask::" + ($pw | esc)
' "$tmp/response.json"

{
  jq -r '"DATABASE_URL=" + .connectionUrl' "$tmp/response.json"
  jq -r '"LEASE_ID=" + .leaseId' "$tmp/response.json"
  jq -r '"ROLE_NAME=" + .roleName' "$tmp/response.json"
  jq -r '"EXPIRES_AT=" + .expiresAt' "$tmp/response.json"
  jq -r '"TTL_SECONDS=" + (.ttlSeconds | tostring)' "$tmp/response.json"
  jq -r 'if has("statementTimeoutMs") then "STATEMENT_TIMEOUT_MS=" + (.statementTimeoutMs | tostring) else "STATEMENT_TIMEOUT_MS=" end' "$tmp/response.json"
} >>"$GITHUB_OUTPUT"

role_name=$(jq -r '.roleName' "$tmp/response.json")
expires_at=$(jq -r '.expiresAt' "$tmp/response.json")
echo "sts-db-lease: issued role $role_name (expires $expires_at)."
