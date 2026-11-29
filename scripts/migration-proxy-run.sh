#!/usr/bin/env bash
# The deploy workflows' db-gate: asks the migration proxy (services/migration-proxy) to apply the
# shared Postgres migrations at TARGET_SHA and waits for the run (contract §8). The job's GitHub
# OIDC token, with the proxy's audience, is its only credential; a fresh one goes with every
# request. The script prints only RunView and status fields, never a token.
#
# Env: MIGRATION_PROXY_URL, MIGRATION_PROXY_AUDIENCE, TARGET_SHA, MIGRATION_PROXY_BUDGET_SECONDS
# (the total time it may spend, a little under the job's timeout-minutes; every request's curl
# max-time is capped by what is left, and no request starts at zero), and the runner's
# ACTIONS_ID_TOKEN_REQUEST_URL / ACTIONS_ID_TOKEN_REQUEST_TOKEN (id-token: write).
set -euo pipefail

: "${MIGRATION_PROXY_URL:?MIGRATION_PROXY_URL is required}"
: "${MIGRATION_PROXY_AUDIENCE:?MIGRATION_PROXY_AUDIENCE is required}"
: "${TARGET_SHA:?TARGET_SHA is required}"
: "${MIGRATION_PROXY_BUDGET_SECONDS:?MIGRATION_PROXY_BUDGET_SECONDS is required}"
: "${ACTIONS_ID_TOKEN_REQUEST_URL:?ACTIONS_ID_TOKEN_REQUEST_URL is missing: the job needs id-token: write}"
: "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:?ACTIONS_ID_TOKEN_REQUEST_TOKEN is missing: the job needs id-token: write}"

if [[ ! $TARGET_SHA =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error::TARGET_SHA must be 40 lowercase hex characters" >&2
  exit 1
fi

if [[ ! $MIGRATION_PROXY_BUDGET_SECONDS =~ ^[1-9][0-9]{0,5}$ ]]; then
  echo "::error::MIGRATION_PROXY_BUDGET_SECONDS must be a positive number of seconds" >&2
  exit 1
fi
readonly DEADLINE=$((EPOCHSECONDS + MIGRATION_PROXY_BUDGET_SECONDS))

readonly UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
readonly BUSY_MIN_SECONDS=30
readonly DEFAULT_POLL_SECONDS=20

body_file="$(mktemp)"
trap 'rm -f "$body_file"' EXIT

# jq helpers: a printable field (control characters replaced, so a value cannot start a new log
# line or a workflow command) and a wait in seconds, bounded to 1..3600.
# shellcheck disable=SC2016 # a jq program: $default is jq's, not the shell's
readonly JQ_DEFS='
  def clean: tostring | explode | map(if . < 32 or . == 127 then 63 else . end) | implode;
  def seconds($default): if type == "number" and . >= 1 and . <= 3600 then floor else $default end;
'

# Seconds left in the job's wait budget, never negative.
remaining() {
  local left=$((DEADLINE - EPOCHSECONDS))
  if ((left < 0)); then left=0; fi
  printf '%s' "$left"
}

# Ends the job once the budget is spent: no request starts at zero, and a request its own cap cut
# short is reported as the budget, not as a transport failure.
budget_exhausted() {
  echo "::error::the job's wait budget is exhausted $1; re-run the job, or let the next deploy" \
    "pick it up" >&2
  exit 1
}

# A call's own --max-time (30 s for a token, 60 s for a proxy request), shortened to the budget
# left. The caller measures and checks that budget first, so this is always at least one second.
call_max_time() {
  local limit=$1 left=$2
  if ((left < limit)); then limit=$left; fi
  printf '%s' "$limit"
}

# A fresh OIDC token for the proxy audience. Both bearer values reach curl on stdin (-H @-), so
# neither appears in a process argument list or in the log.
oidc_token() {
  local audience token left
  left="$(remaining)"
  ((left > 0)) || budget_exhausted "before the GitHub OIDC token request"
  audience="$(jq -rn --arg a "$MIGRATION_PROXY_AUDIENCE" '$a | @uri')"
  token="$(printf 'Authorization: bearer %s\n' "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" |
    curl -q -sS --fail --connect-timeout 10 --max-time "$(call_max_time 30 "$left")" -H @- \
      "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${audience}" |
    jq -r '.value // empty')" || {
    if (( $(remaining) == 0 )); then
      budget_exhausted "while waiting for the GitHub OIDC token"
    fi
    echo "::error::could not get a GitHub OIDC token for the migration proxy" >&2
    return 1
  }
  if [[ -z $token ]]; then
    echo "::error::the GitHub OIDC token response held no token" >&2
    return 1
  fi
  printf '%s' "$token"
}

# One authenticated proxy request: the body lands in $body_file and the HTTP status in $status.
# A transport failure ends the job; the proxy keeps any run it started, and the next deploy finds
# it (busy, existing or already_applied).
proxy() {
  local method=$1 path=$2 data=${3-} token left
  left="$(remaining)"
  ((left > 0)) || budget_exhausted "before the $method $path request"
  token="$(oidc_token)" || exit 1
  # Getting the token took time too: the request starts only if the budget still allows it, and
  # its own max-time cannot outlast the budget.
  left="$(remaining)"
  ((left > 0)) || budget_exhausted "before the $method $path request"
  local args=(-q -sS -o "$body_file" -w '%{http_code}' --connect-timeout 10
    --max-time "$(call_max_time 60 "$left")" -X "$method" -H @-)
  if [[ -n $data ]]; then
    args+=(-H 'Content-Type: application/json' --data-binary "$data")
  fi
  status="$(printf 'Authorization: Bearer %s\n' "$token" |
    curl "${args[@]}" "${MIGRATION_PROXY_URL%/}${path}")" || {
    if (( $(remaining) == 0 )); then
      budget_exhausted "while waiting for the $method $path response"
    fi
    echo "::error::migration proxy request failed: $method $path" >&2
    exit 1
  }
}

# A field of the response body; a body that is not JSON (an edge error page) reads as null.
body() { jq -r "$JQ_DEFS $1" "$body_file" 2>/dev/null || jq -rn "$JQ_DEFS null | $1"; }

# One line per view: the RunView fields that say where the run is.
print_view() {
  jq -r "$JQ_DEFS"'
    "run \(.id | clean) \(.environment | clean): \(.state | clean)/\(.phase | clean)"
    + " sha=\(.sha | clean) attested=\(.attestedSha | clean)"
    + " pending=\(.pending | length) applied=\(.applied | length)"
    + (if .heartbeatAt == null then "" else " heartbeat=\(.heartbeatAt | clean)" end)
  ' <<<"$1"
}

# The final view: the applied and pending migrations and, for a failure, every failure field.
print_final() {
  jq -r "$JQ_DEFS"'
    "run \(.id | clean) \(.state | clean): created=\(.createdAt | clean)"
      + " started=\(.startedAt | clean) finished=\(.finishedAt | clean)",
    (.applied[] | "  applied \(.tag | clean) \(.hash | clean) \(.createdAt | clean)"),
    (.pending[] | "  pending \(. | clean)"),
    (.failure // empty
      | "  failure code=\(.code | clean) retryable=\(.retryable | clean)"
        + (if .reason == null then "" else " reason=\(.reason | clean)" end)
        + " sqlstate=\(.sqlstate | clean) migrationTag=\(.migrationTag | clean)",
        ((.indexes // [])[] | "  invalid index \(. | clean)"),
        ((.files // [])[] | "  file \(.path | clean) reason=\(.reason | clean) pr=\(.pr | clean)"))
  ' <<<"$1"
}

# Sleeps $1 seconds, unless the wait would pass the job's budget: then the job ends now, saying
# when to retry ($2 says what the wait was for). A run already started continues on the proxy.
wait_or_stop() {
  local seconds=$1 what=$2 retry_at at
  if ((EPOCHSECONDS + seconds > DEADLINE)); then
    retry_at=$((EPOCHSECONDS + seconds))
    at="$(date -u -d "@$retry_at" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null ||
      date -u -r "$retry_at" +%Y-%m-%dT%H:%M:%SZ)"
    echo "::error::the job's wait budget ends before $what (${seconds}s); re-run the job at or" \
      "after $at, or let the next deploy pick it up" >&2
    exit 1
  fi
  sleep "$seconds"
}

# Polls GET /v1/runs/{id} every pollAfterSeconds until the run is final; prints the final view.
wait_for_run() {
  local view=$1 id state last=''
  id="$(jq -r '.id' <<<"$view")"
  if [[ ! $id =~ $UUID_RE ]]; then
    echo "::error::the migration proxy answered a run without a valid id" >&2
    exit 1
  fi
  while :; do
    local line
    line="$(print_view "$view")"
    if [[ $line != "$last" ]]; then
      echo "$line"
      last=$line
    fi
    state="$(jq -r '.state' <<<"$view")"
    if [[ $state == succeeded || $state == failed ]]; then
      final_view=$view
      print_final "$view"
      return
    fi
    wait_or_stop "$(jq -r "$JQ_DEFS .pollAfterSeconds | seconds($DEFAULT_POLL_SECONDS)" <<<"$view")" \
      "the next poll of run $id, which continues on the proxy"
    # A 503 waits its retryAfterSeconds and reads again, without another poll interval.
    while :; do
      proxy GET "/v1/runs/$id"
      case $status in
        200)
          view="$(cat "$body_file")"
          break
          ;;
        503)
          echo "migration proxy unavailable ($(body '.reason | clean')); polling again"
          wait_or_stop "$(body ".retryAfterSeconds | seconds($DEFAULT_POLL_SECONDS)")" \
            "the next poll of run $id, which continues on the proxy"
          ;;
        *) fail_status "GET /v1/runs/$id" ;;
      esac
    done
  done
}

# A refusal that ends the job: the status and its documented fields, nothing else of the body.
fail_status() {
  local what=$1 summary
  summary="$(jq -r "$JQ_DEFS"'
    if type == "object" then
      [ "status=\(.status | clean)",
        (if .reason == null then empty else "reason=\(.reason | clean)" end),
        (if .attemptedSha == null then empty else "attemptedSha=\(.attemptedSha | clean)" end)
      ] | join(" ")
    else "" end
  ' "$body_file" 2>/dev/null || true)"
  echo "::error::migration proxy refused $what: HTTP $status $summary" >&2
  case $summary in
    *reason=sha_behind_attempted* | *reason=sha_diverged*)
      echo "A newer commit was already attempted, so this target is stale. Dispatch the deploy" \
        "again; check-deployment-changes picks the newest CI-green commit. If that attempt failed" \
        "for good, fix forward with a new commit. Never deploy the older commit by hand." >&2
      ;;
    *status=config_invalid*)
      echo "The proxy refuses its own configuration; fix services/migration-proxy/wrangler.jsonc" \
        "in a reviewed PR." >&2
      ;;
    *reason=too_many_attempts*)
      echo "This job attempt has used its runs; re-run the job: a new attempt gets a fresh cap." >&2
      ;;
  esac
  exit 1
}

# §8: the first POST plus at most one re-POST after a retryable failure. busy, rate_limited and
# 503 create no run: each waits retryAfterSeconds and re-POSTs, within the job's wait budget.
# A 429 too_many_attempts (this attempt's runs are used up) fails at once.
request_body="$(jq -cn --arg sha "$TARGET_SHA" '{sha: $sha}')"
reposted=false
while :; do
  proxy POST /v1/runs "$request_body"
  case $status in
    200 | 202)
      outcome="$(body '.status | clean')"
      view="$(jq -c '.run' "$body_file")"
      echo "migration proxy: $outcome"
      if [[ $outcome == already_applied ]]; then
        print_view "$view"
        exit 0
      fi
      final_view=''
      wait_for_run "$view"
      if [[ "$(jq -r '.state' <<<"$final_view")" == succeeded ]]; then
        exit 0
      fi
      code="$(jq -r "$JQ_DEFS"' .failure.code | clean' <<<"$final_view")"
      if [[ "$(jq -r '.failure.retryable' <<<"$final_view")" == true && $reposted == false ]]; then
        reposted=true
        echo "migration run failed with retryable $code; starting one more run"
        continue
      fi
      echo "::error::migration run failed: $code" >&2
      exit 1
      ;;
    409)
      active="$(body '.activeRunId | clean')"
      wait_seconds="$(body ".retryAfterSeconds | seconds($BUSY_MIN_SECONDS)")"
      ((wait_seconds < BUSY_MIN_SECONDS)) && wait_seconds=$BUSY_MIN_SECONDS
      echo "migration proxy busy with run $active; retrying in ${wait_seconds}s"
      wait_or_stop "$wait_seconds" "the proxy's active run $active ends"
      if [[ $active =~ $UUID_RE ]]; then
        proxy GET "/v1/runs/$active"
        if [[ $status == 200 ]]; then
          print_view "$(cat "$body_file")"
        else
          echo "could not read run $active: HTTP $status"
        fi
      fi
      ;;
    429 | 503)
      if [[ $status == 429 && "$(body '.reason | clean')" != rate_limited ]]; then
        fail_status "POST /v1/runs"
      fi
      echo "migration proxy $(body '.status | clean') ($(body '.reason | clean')); retrying"
      wait_or_stop "$(body ".retryAfterSeconds | seconds($BUSY_MIN_SECONDS)")" \
        "the proxy accepts a new run"
      ;;
    *) fail_status "POST /v1/runs" ;;
  esac
done
