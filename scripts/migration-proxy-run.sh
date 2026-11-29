#!/usr/bin/env bash
# The deploy workflows' db-gate: asks the migration proxy (services/migration-proxy) to apply the
# shared Postgres migrations at TARGET_SHA and waits for the run (contract §8). The job's GitHub
# OIDC token, with the proxy's audience, is its only credential; a fresh one goes with every
# request. The script prints only RunView and status fields, never a token.
#
# Every answer is checked against the documented shape. A success answer must carry a RunView whose
# id, state, sha, attestedSha (and failure, when final) are present and of the documented shape; a
# run the job polls must stay the same run and the same target. A POST answer the contract does not
# document is not retried: the proxy may have started a run, so a replay could start a second one.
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

readonly SHA_RE='^[0-9a-f]{40}$'
readonly UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
readonly BUSY_MIN_SECONDS=30
readonly DEFAULT_POLL_SECONDS=20

# Per-request caps (contract §8 and the cost note in §9): a creation may wait for a cold GitHub App
# installation token and then up to four sequential compare calls (30 s each), and keeps 30 s for
# the Worker and relay; a status read only returns the stored run; the OIDC token endpoint answers
# locally. Every cap is clipped to the budget left.
readonly TOKEN_MAX_SECONDS=30
readonly POST_MAX_SECONDS=180
readonly GET_MAX_SECONDS=60

if [[ ! $TARGET_SHA =~ $SHA_RE ]]; then
  echo "::error::TARGET_SHA must be 40 lowercase hex characters" >&2
  exit 1
fi

if [[ ! $MIGRATION_PROXY_BUDGET_SECONDS =~ ^[1-9][0-9]{0,5}$ ]]; then
  echo "::error::MIGRATION_PROXY_BUDGET_SECONDS must be a positive number of seconds" >&2
  exit 1
fi
readonly DEADLINE=$((EPOCHSECONDS + MIGRATION_PROXY_BUDGET_SECONDS))

body_file="$(mktemp)"
trap 'rm -f "$body_file"' EXIT

# jq helpers: a printable field (control characters replaced, so a value cannot start a new log
# line or a workflow command), a string field (non-strings read as empty, so a shape check cannot
# pass on a number or an object), a documented wait (a whole number of seconds 1..3600, else
# empty), and a per-view poll interval bounded to 1..3600 with a default.
# shellcheck disable=SC2016 # a jq program: $default is jq's, not the shell's
readonly JQ_DEFS='
  def clean: tostring | explode | map(if . < 32 or . == 127 then 63 else . end) | implode;
  def text: if type == "string" then . else "" end;
  def retry_seconds: if type == "number" and . == floor and . >= 1 and . <= 3600 then . else empty end;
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

# A call's own --max-time, shortened to the budget left. The caller measures and checks that budget
# first, so this is always at least one second.
call_max_time() {
  local limit=$1 left=$2
  if ((left < limit)); then limit=$left; fi
  printf '%s' "$limit"
}

request_max_time() {
  local method=$1 left=$2
  case $method in
    POST) call_max_time "$POST_MAX_SECONDS" "$left" ;;
    GET) call_max_time "$GET_MAX_SECONDS" "$left" ;;
    *)
      echo "::error::unsupported migration proxy method $method" >&2
      exit 1
      ;;
  esac
}

# A fresh OIDC token for the proxy audience. Both bearer values reach curl on stdin (-H @-), so
# neither appears in a process argument list or in the log.
oidc_token() {
  local audience token left
  left="$(remaining)"
  ((left > 0)) || budget_exhausted "before the GitHub OIDC token request"
  audience="$(jq -rn --arg a "$MIGRATION_PROXY_AUDIENCE" '$a | @uri')"
  token="$(printf 'Authorization: bearer %s\n' "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" |
    curl -q -sS --fail --connect-timeout 10 --max-time "$(call_max_time $TOKEN_MAX_SECONDS "$left")" \
      -H @- "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${audience}" |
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
    --max-time "$(request_max_time "$method" "$left")" -X "$method" -H @-)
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

# Why $1 is not a valid RunView (empty: valid). Everything the gate reads must be present and of
# the documented shape, so an answer that omits or reshapes a field cannot stand in for a success.
# The failure object is required only once the run is final.
view_problem() {
  local view=$1 id state sha attested failure_type code_type retryable_type
  id="$(jq -r '.id | if type == "string" then . else "" end' <<<"$view" 2>/dev/null || true)"
  [[ $id =~ $UUID_RE ]] || {
    echo "no valid run id"
    return
  }
  state="$(jq -r '.state | if type == "string" then . else "" end' <<<"$view" 2>/dev/null || true)"
  case $state in
    pending | running | succeeded | failed) ;;
    *)
      echo "unknown state '$state'"
      return
      ;;
  esac
  sha="$(jq -r '.sha | if type == "string" then . else "" end' <<<"$view" 2>/dev/null || true)"
  [[ $sha =~ $SHA_RE ]] || {
    echo "no valid sha"
    return
  }
  attested="$(jq -r '.attestedSha | if type == "string" then . else "" end' <<<"$view" 2>/dev/null || true)"
  [[ $attested =~ $SHA_RE ]] || {
    echo "no valid attestedSha"
    return
  }
  if [[ $state == failed ]]; then
    failure_type="$(jq -r '.failure | type' <<<"$view" 2>/dev/null || true)"
    code_type="$(jq -r '.failure.code | type' <<<"$view" 2>/dev/null || true)"
    retryable_type="$(jq -r '.failure.retryable | type' <<<"$view" 2>/dev/null || true)"
    if [[ $failure_type != object || $code_type != string || $retryable_type != boolean ]]; then
      echo "no valid failure"
      return
    fi
  fi
}

# Requires the RunView in $1 to be valid and, when given, to be the requested run ($3) at the
# requested sha ($4). Sets $checked_view. A view that fails any check ends the job: it never proves
# that a run succeeded.
require_view() {
  local view=$1 what=$2 expected_id=${3-} expected_sha=${4-} problem id sha
  problem="$(view_problem "$view")"
  if [[ -z $problem ]]; then
    id="$(jq -r '.id' <<<"$view")"
    sha="$(jq -r '.sha' <<<"$view")"
    if [[ -n $expected_id && $id != "$expected_id" ]]; then
      problem="run $id is not the requested $expected_id"
    elif [[ -n $expected_sha && $sha != "$expected_sha" ]]; then
      problem="sha $sha is not the requested $expected_sha"
    fi
  fi
  if [[ -n $problem ]]; then
    echo "::error::the migration proxy answered an invalid run for $what ($problem)" >&2
    exit 1
  fi
  checked_view=$view
}

# A documented retryAfterSeconds on the current body. Anything else ends the job: without a real
# delay the only options would be a busy loop or a guess.
retry_after_seconds() {
  local what=$1 raw
  raw="$(body '.retryAfterSeconds | retry_seconds')"
  if [[ ! $raw =~ ^[0-9]+$ ]]; then
    ambiguous "$what without a valid retryAfterSeconds"
  fi
  printf '%s' "$((10#$raw))"
}

# A status answer the contract does not document. For a creation the outcome is unknown: the proxy
# may already have started a run, so a replay could start a second one. The job stops.
ambiguous() {
  local what=$1 summary
  summary="$(jq -r "$JQ_DEFS"'
    if type == "object" then
      [ "status=\(.status | clean)",
        (if .reason == null then empty else "reason=\(.reason | clean)" end)
      ] | join(" ")
    else "" end
  ' "$body_file" 2>/dev/null || true)"
  echo "::error::migration proxy answered an undocumented $what: HTTP $status $summary" \
    "(the request's outcome is unknown, so the job does not retry)" >&2
  exit 1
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

# One informational read of the run holding the proxy (contract §4: any run of the environment is
# readable). 404 means that run has ended and its view is gone, so the caller re-POSTs; a
# documented 503 waits and reads again; a refusal ends the job. The read never stands in for the
# job's own run and never ends the job as a success.
read_busy_run() {
  local id=$1 reason
  while :; do
    proxy GET "/v1/runs/$id"
    case $status in
      200)
        require_view "$(cat "$body_file")" "GET /v1/runs/$id" "$id" ""
        print_view "$checked_view"
        return
        ;;
      404)
        echo "the proxy no longer knows run $id; requesting a new run"
        return
        ;;
      503)
        reason="$(body '.reason | text')"
        if [[ "$(body '.status | text')" != unavailable ]] ||
          [[ $reason != sts_unavailable && $reason != github_unavailable ]]; then
          fail_status "GET /v1/runs/$id"
        fi
        wait_or_stop "$(retry_after_seconds "GET /v1/runs/$id 503 $reason")" \
          "the next read of run $id"
        ;;
      *) fail_status "GET /v1/runs/$id" ;;
    esac
  done
}

# Polls GET /v1/runs/{id} every pollAfterSeconds until the run is final; prints the final view.
# Every read must return the same run at the same sha the creation answered; a different or
# malformed view ends the job rather than being read as a result.
wait_for_run() {
  local view=$1 id sha state last=''
  id="$(jq -r '.id' <<<"$view")"
  sha="$(jq -r '.sha' <<<"$view")"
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
          require_view "$(cat "$body_file")" "GET /v1/runs/$id" "$id" "$sha"
          view=$checked_view
          break
          ;;
        503)
          local reason
          reason="$(body '.reason | text')"
          if [[ "$(body '.status | text')" != unavailable ]] ||
            [[ $reason != sts_unavailable && $reason != github_unavailable ]]; then
            fail_status "GET /v1/runs/$id"
          fi
          echo "migration proxy unavailable ($reason); polling again"
          wait_or_stop "$(retry_after_seconds "GET /v1/runs/$id 503 $reason")" \
            "the next poll of run $id, which continues on the proxy"
          ;;
        *) fail_status "GET /v1/runs/$id" ;;
      esac
    done
  done
}

# §8: the first POST plus at most one re-POST after a retryable failure. busy, rate_limited and a
# documented 503 create no run: each waits retryAfterSeconds and re-POSTs, within the job's wait
# budget. Any other answer is either a documented refusal or an unknown outcome, and neither is
# replayed. A 429 too_many_attempts (this attempt's runs are used up) fails at once.
request_body="$(jq -cn --arg sha "$TARGET_SHA" '{sha: $sha}')"
reposted=false
while :; do
  proxy POST /v1/runs "$request_body"
  case $status in
    200 | 202)
      outcome="$(body '.status | text')"
      if [[ $status == 202 && $outcome != accepted ]] ||
        [[ $status == 200 && $outcome != existing && $outcome != already_applied ]]; then
        ambiguous "POST /v1/runs"
      fi
      view="$(jq -c '.run' "$body_file" 2>/dev/null || echo null)"
      if [[ $outcome == already_applied ]]; then
        # The newest succeeded run already covers the target: its sha is the target or a newer
        # commit that includes it (contract §4), so a newer sha is valid here.
        require_view "$view" already_applied "" ""
        state="$(jq -r '.state' <<<"$view")"
        if [[ $state != succeeded ]]; then
          echo "::error::the migration proxy answered already_applied for a run in state $state;" \
            "only a succeeded run proves the target is applied" >&2
          exit 1
        fi
        echo "migration proxy: already_applied"
        print_view "$view"
        exit 0
      fi
      # accepted and existing both describe this attempt's run for TARGET_SHA.
      require_view "$view" "$outcome" "" "$TARGET_SHA"
      echo "migration proxy: $outcome"
      state="$(jq -r '.state' <<<"$view")"
      if [[ $outcome == existing && $state == succeeded ]]; then
        print_view "$view"
        print_final "$view"
        exit 0
      fi
      if [[ $outcome == existing && $state == failed ]]; then
        # The POST itself reports the existing run as failed: it is not retried, because the proxy
        # already counted this attempt's runs.
        print_view "$view"
        print_final "$view"
        echo "::error::migration run failed: $(jq -r "$JQ_DEFS .failure.code | clean" <<<"$view")" >&2
        exit 1
      fi
      if [[ $outcome == accepted && $state != pending && $state != running ]]; then
        echo "::error::the migration proxy answered accepted with a run in state $state;" \
          "a newly created run is pending or running" >&2
        exit 1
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
      if [[ "$(body '.status | text')" != busy ]]; then
        ambiguous "POST /v1/runs"
      fi
      active="$(body '.activeRunId | text')"
      if [[ ! $active =~ $UUID_RE ]]; then
        ambiguous "POST /v1/runs 409 busy without a valid activeRunId"
      fi
      wait_seconds="$(retry_after_seconds "POST /v1/runs 409 busy")"
      ((wait_seconds < BUSY_MIN_SECONDS)) && wait_seconds=$BUSY_MIN_SECONDS
      echo "migration proxy busy with run $active; retrying in ${wait_seconds}s"
      wait_or_stop "$wait_seconds" "the proxy's active run $active ends"
      read_busy_run "$active"
      ;;
    429)
      if [[ "$(body '.status | text')" != limited ]]; then
        ambiguous "POST /v1/runs"
      fi
      reason="$(body '.reason | text')"
      case $reason in
        rate_limited)
          wait_seconds="$(retry_after_seconds "POST /v1/runs 429 rate_limited")"
          echo "migration proxy limited (rate_limited); retrying in ${wait_seconds}s"
          wait_or_stop "$wait_seconds" "the proxy accepts a new run"
          ;;
        too_many_attempts) fail_status "POST /v1/runs" ;;
        *) ambiguous "POST /v1/runs 429 with reason '$reason'" ;;
      esac
      ;;
    503)
      if [[ "$(body '.status | text')" != unavailable ]]; then
        ambiguous "POST /v1/runs"
      fi
      reason="$(body '.reason | text')"
      case $reason in
        sts_unavailable | github_unavailable) ;;
        *) ambiguous "POST /v1/runs 503 with reason '$reason'" ;;
      esac
      wait_seconds="$(retry_after_seconds "POST /v1/runs 503 $reason")"
      echo "migration proxy unavailable ($reason); retrying in ${wait_seconds}s"
      wait_or_stop "$wait_seconds" "the proxy accepts a new run"
      ;;
    *)
      echo "this is not a documented answer, so the POST's outcome is unknown: the job does not" \
        "retry, because a replay could start a second run" >&2
      fail_status "POST /v1/runs"
      ;;
  esac
done
