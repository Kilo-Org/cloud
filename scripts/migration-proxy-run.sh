#!/usr/bin/env bash
# The deploy workflows' db-gate: asks the migration proxy (services/migration-proxy) to apply the
# shared Postgres migrations at TARGET_SHA and waits for the run (contract §8). The job's GitHub
# OIDC token, with the proxy's audience, is its only credential, and every request gets a fresh
# one. The script prints only RunView and status fields, body values only through jq's `clean`.
#
# Every answer is decoded against its documented shape. A success answer must carry a complete run
# view for the requested run and target; a POST answer the contract does not document ends the job,
# because a replay could start a second run.
#
# Env: MIGRATION_PROXY_URL, MIGRATION_PROXY_AUDIENCE, TARGET_SHA, MIGRATION_PROXY_BUDGET_SECONDS
# (the total time it may spend), and the runner's ACTIONS_ID_TOKEN_REQUEST_URL with
# ACTIONS_ID_TOKEN_REQUEST_TOKEN (id-token: write).
set -euo pipefail

: "${MIGRATION_PROXY_URL:?MIGRATION_PROXY_URL is required}"
: "${MIGRATION_PROXY_AUDIENCE:?MIGRATION_PROXY_AUDIENCE is required}"
: "${TARGET_SHA:?TARGET_SHA is required}"
: "${MIGRATION_PROXY_ENVIRONMENT:?MIGRATION_PROXY_ENVIRONMENT is required}"
: "${MIGRATION_PROXY_BUDGET_SECONDS:?MIGRATION_PROXY_BUDGET_SECONDS is required}"
: "${ACTIONS_ID_TOKEN_REQUEST_URL:?ACTIONS_ID_TOKEN_REQUEST_URL is missing: the job needs id-token: write}"
: "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:?ACTIONS_ID_TOKEN_REQUEST_TOKEN is missing: the job needs id-token: write}"

readonly SHA_RE='^[0-9a-f]{40}$'
readonly UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
readonly BUSY_MIN_SECONDS=30
readonly DEFAULT_POLL_SECONDS=20
# A creation may spend the whole remaining budget on the cold path (the bundle and relay token, the
# OIDC token, then sequential GitHub calls); a read returns the stored run; the OIDC endpoint is
# local.
readonly TOKEN_MAX_SECONDS=30
readonly GET_MAX_SECONDS=60

if [[ ! $TARGET_SHA =~ $SHA_RE ]]; then
  echo "::error::TARGET_SHA must be 40 lowercase hex characters" >&2
  exit 1
fi

# The proxy's own environment (`services/migration-proxy/src/config.ts`): every run view must name
# it, so a run from another environment can never stand in for this one.
case $MIGRATION_PROXY_ENVIRONMENT in
  production | staging | development) ;;
  *)
    echo "::error::MIGRATION_PROXY_ENVIRONMENT must be production, staging or development" >&2
    exit 1
    ;;
esac

if [[ ! $MIGRATION_PROXY_BUDGET_SECONDS =~ ^[1-9][0-9]{0,5}$ ]]; then
  echo "::error::MIGRATION_PROXY_BUDGET_SECONDS must be a positive number of seconds" >&2
  exit 1
fi
readonly DEADLINE=$((EPOCHSECONDS + MIGRATION_PROXY_BUDGET_SECONDS))

body_file="$(mktemp)"
trap 'rm -f "$body_file"' EXIT

# clean: printable (control characters become ?, so a value cannot start a log line or a workflow
# command). text: a string with no control character, else empty — a shell substitution strips a
# trailing LF and cannot hold a NUL, so such a value must never become a documented status or id.
# retry_seconds: a documented delay (whole 1..3600). seconds: a poll interval with a default.
# shellcheck disable=SC2016 # $default is jq's, not the shell's
readonly JQ_DEFS='
  def clean: tostring | explode | map(if . < 32 or . == 127 then 63 else . end) | implode;
  def text: if type == "string" and . == clean then . else "" end;
  def retry_seconds: if type == "number" and . == floor and . >= 1 and . <= 3600 then . else empty end;
  def seconds($default): if type == "number" and . >= 1 and . <= 3600 then floor else $default end;
'

remaining() {
  local left=$((DEADLINE - EPOCHSECONDS))
  if ((left < 0)); then left=0; fi
  printf '%s' "$left"
}

budget_exhausted() {
  echo "::error::the job's wait budget is exhausted $1; re-run the job, or let the next deploy" \
    "pick it up" >&2
  exit 1
}

call_max_time() {
  local limit=$1 left=$2
  if ((left < limit)); then limit=$left; fi
  printf '%s' "$limit"
}

request_max_time() {
  if [[ $1 == GET ]] && (($2 > GET_MAX_SECONDS)); then
    printf '%s' "$GET_MAX_SECONDS"
    return
  fi
  printf '%s' "$2"
}

# A fresh OIDC token for the proxy audience. Both bearer values reach curl on stdin (-H @-), so
# neither appears in an argument list or in the log.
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

# One authenticated request: the body lands in $body_file and the HTTP status in $status. A
# transport failure ends the job; the proxy keeps any run it started for the next deploy.
proxy() {
  local method=$1 path=$2 data=${3-} token left
  left="$(remaining)"
  ((left > 0)) || budget_exhausted "before the $method $path request"
  token="$(oidc_token)" || exit 1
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
  decode_body
}

# The one decoded response body: exactly one complete JSON object, else null. A slurp makes jq read
# the whole stream before printing, so trailing bytes, an edge error page or a second document
# leave no partial output behind, and every field read below comes from this value alone.
RESPONSE=null
decode_body() {
  if ! RESPONSE="$(jq -ces 'if length == 1 and (.[0] | type) == "object" then .[0] else empty end' \
    "$body_file" 2>/dev/null)"; then
    RESPONSE=null
  fi
}

# A field of the decoded body; RESPONSE is always one object or null, so this cannot fail.
body() { jq -r "$JQ_DEFS $1" <<<"$RESPONSE"; }

print_view() {
  jq -r "$JQ_DEFS"'
    "run \(.id | clean) \(.environment | clean): \(.state | clean)/\(.phase | clean)"
    + " sha=\(.sha | clean) attested=\(.attestedSha | clean)"
    + " pending=\(.pending | length) applied=\(.applied | length)"
    + (if .heartbeatAt == null then "" else " heartbeat=\(.heartbeatAt | clean)" end)
  ' <<<"$1"
}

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

# Sleeps $1 seconds unless that would pass the budget, in which case the job ends now and says when
# to retry; a run already started continues on the proxy.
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

# The run view in $1 must be a complete RunView (services/migration-proxy/src/api.ts, the Durable
# Object's `view`) for the proxy's environment ($MIGRATION_PROXY_ENVIRONMENT): every field present
# and typed, a known state and phase, whole-string id and shas, and the terminal invariants —
# succeeded has a null failure, failed a typed one, an active run neither nor a finishedAt, and
# every final state ends in phase `done` with a finished timestamp. $2 and $3 bind the expected id
# and sha (either may be empty); $4 names the answer. Sets $run_view.
read_run_view() {
  local view=$1
  if ! jq -e --arg id "$2" --arg sha "${3-}" --arg env "$MIGRATION_PROXY_ENVIRONMENT" '
    def str: type == "string";
    def strn: type == "string" or type == "null";
    def known($set): str and (. as $v | $set | index($v) != null);
    type == "object"
    and (.id | str and test("\\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\z"))
    and (.environment | str and . == $env)
    and (.state | str and (. == "pending" or . == "running" or . == "succeeded" or . == "failed"))
    and (.phase | known(["fetching", "reviewing", "starting", "probing", "migrating", "done"]))
    and (.sha | str and test("\\A[0-9a-f]{40}\\z"))
    and (.attestedSha | str and test("\\A[0-9a-f]{40}\\z"))
    and (.github | type == "object" and (.runId | str) and (.runAttempt | str) and (.eventName | str))
    and (has("createdAt") and (.createdAt | str))
    and (has("startedAt") and (.startedAt | strn))
    and (has("finishedAt") and (.finishedAt | strn))
    and (has("heartbeatAt") and (.heartbeatAt | strn))
    and (has("pending") and (.pending | type == "array" and all(.[]; str)))
    and (has("applied") and (.applied | type == "array"
      and all(.[]; type == "object" and (.tag | str) and (.hash | str) and (.createdAt | type == "number"))))
    and (has("failure") and (.failure | type == "null" or type == "object"))
    and (has("pollAfterSeconds") and (.pollAfterSeconds | type == "number"))
    and (.state != "succeeded"
      or (.phase == "done" and (.finishedAt | str) and .failure == null))
    and (.state != "failed"
      or (.phase == "done" and (.finishedAt | str)
        and (.failure | type == "object" and (.code | str) and (.retryable | type == "boolean"))))
    and ((.state != "pending" and .state != "running")
      or (.phase != "done" and .finishedAt == null and .failure == null))
    and ($id == "" or .id == $id)
    and ($sha == "" or .sha == $sha)
  ' <<<"$view" >/dev/null 2>&1; then
    echo "::error::the migration proxy answered an invalid run view for $4: it must be a complete" \
      "RunView for $MIGRATION_PROXY_ENVIRONMENT with a known state and phase, whole-string id and" \
      "shas, and the documented terminal fields" >&2
    exit 1
  fi
  run_view=$view
}

# A documented retryAfterSeconds in $retry_wait. Returns 1 for anything else, so the caller decides
# whether that answer is a refusal (GET) or an unknown outcome (POST).
decode_wait() {
  local raw
  raw="$(body '.retryAfterSeconds | retry_seconds')"
  [[ $raw =~ ^[0-9]+$ ]] || return 1
  retry_wait=$((10#$raw))
}

# The documented status fields of the current body, cleaned; an edge error page reads as none.
summary() {
  jq -r "$JQ_DEFS"'
    if type == "object" then
      [ "status=\(.status | clean)",
        (if .reason == null then empty else "reason=\(.reason | clean)" end),
        (if .attemptedSha == null then empty else "attemptedSha=\(.attemptedSha | clean)" end)
      ] | join(" ")
    else "" end
  ' <<<"$RESPONSE"
}

# A status answer the contract does not document; only cleaned fields appear in the message.
ambiguous() {
  local detail='' fields
  fields="$(summary)"
  if [[ -n $fields ]]; then detail=" $fields"; fi
  echo "::error::migration proxy answered an undocumented $1: HTTP $status$detail; the job does" \
    "not retry, because the request's outcome is unknown" >&2
  exit 1
}

# A refusal that ends the job: the status and its documented fields, nothing else of the body.
fail_status() {
  local fields
  fields="$(summary)"
  echo "::error::migration proxy refused $1: HTTP $status $fields" >&2
  case $fields in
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

# One read of a known run: $1 id, $2 sha (empty: any), $3 poll|busy. A 200 must be that run; a
# documented 503 waits and reads again. 404 means the busy run is gone (returns 1) and is a refusal
# for the job's own run.
get_run() {
  local id=$1 sha=$2 mode=$3
  while :; do
    proxy GET "/v1/runs/$id"
    case $status in
      200)
        read_run_view "$RESPONSE" "$id" "$sha" "GET /v1/runs/$id"
        return 0
        ;;
      404)
        if [[ $mode == busy ]]; then
          echo "the proxy no longer knows run $id; requesting a new run"
          return 1
        fi
        fail_status "GET /v1/runs/$id"
        ;;
      503)
        [[ "$(body '.status | text')" == unavailable ]] || fail_status "GET /v1/runs/$id"
        case "$(body '.reason | text')" in
          sts_unavailable | github_unavailable) ;;
          *) fail_status "GET /v1/runs/$id" ;;
        esac
        decode_wait || fail_status "GET /v1/runs/$id"
        echo "migration proxy unavailable; reading run $id again in ${retry_wait}s"
        wait_or_stop "$retry_wait" "the next read of run $id"
        ;;
      *) fail_status "GET /v1/runs/$id" ;;
    esac
  done
}

# Polls the job's own run until it is final, printing each change and the final view.
wait_for_run() {
  local view=$1 id sha state last='' line poll
  id="$(jq -r '.id' <<<"$view")"
  sha="$(jq -r '.sha' <<<"$view")"
  while :; do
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
    poll="$(jq -r "$JQ_DEFS .pollAfterSeconds | seconds($DEFAULT_POLL_SECONDS)" <<<"$view" \
      2>/dev/null || echo "$DEFAULT_POLL_SECONDS")"
    wait_or_stop "$poll" "the next poll of run $id, which continues on the proxy"
    get_run "$id" "$sha" poll || exit 1
    view=$run_view
  done
}

# §8: the first POST plus at most one re-POST after a retryable failure. busy, rate_limited and a
# documented 503 create no run: each waits retryAfterSeconds and re-POSTs. A documented refusal
# fails with its own fields; any other answer is an unknown outcome and is never replayed.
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
      view="$(jq -c '.run' <<<"$RESPONSE")"
      if [[ $outcome == already_applied ]]; then
        # The newest succeeded run covers the target: its sha is the target or a newer commit that
        # includes it (contract §4), so a newer sha is valid here.
        read_run_view "$view" "" "" already_applied
        if [[ "$(jq -r '.state' <<<"$view")" != succeeded ]]; then
          echo "::error::the migration proxy answered already_applied for a run that is not a" \
            "success; only a succeeded run proves the target is applied" >&2
          exit 1
        fi
        echo "migration proxy: already_applied"
        print_view "$view"
        exit 0
      fi
      read_run_view "$view" "" "$TARGET_SHA" "$outcome"
      echo "migration proxy: $outcome"
      state="$(jq -r '.state' <<<"$view")"
      if [[ $outcome == existing && $state == succeeded ]]; then
        print_view "$view"
        print_final "$view"
        exit 0
      fi
      if [[ $outcome == existing && $state == failed ]]; then
        # The POST itself reports this attempt's run as failed, already counted against its cap.
        print_view "$view"
        print_final "$view"
        echo "::error::migration run failed: $(jq -r "$JQ_DEFS .failure.code | clean" <<<"$view")" >&2
        exit 1
      fi
      if [[ $outcome == accepted && $state != pending && $state != running ]]; then
        echo "::error::the migration proxy answered accepted with a run that is already final" >&2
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
      if [[ "$(body '.status | text')" != busy ]] ||
        [[ ! "$(body '.activeRunId | text')" =~ $UUID_RE ]]; then
        ambiguous "POST /v1/runs"
      fi
      decode_wait || ambiguous "POST /v1/runs"
      ((retry_wait < BUSY_MIN_SECONDS)) && retry_wait=$BUSY_MIN_SECONDS
      active="$(body '.activeRunId | text')"
      echo "migration proxy busy with run $active; retrying in ${retry_wait}s"
      wait_or_stop "$retry_wait" "the proxy's active run $active ends"
      if get_run "$active" "" busy; then print_view "$run_view"; fi
      ;;
    429)
      [[ "$(body '.status | text')" == limited ]] || ambiguous "POST /v1/runs"
      case "$(body '.reason | text')" in
        rate_limited)
          decode_wait || ambiguous "POST /v1/runs"
          echo "migration proxy rate limited; retrying in ${retry_wait}s"
          wait_or_stop "$retry_wait" "the proxy accepts a new run"
          ;;
        too_many_attempts) fail_status "POST /v1/runs" ;;
        *) ambiguous "POST /v1/runs" ;;
      esac
      ;;
    503)
      [[ "$(body '.status | text')" == unavailable ]] || ambiguous "POST /v1/runs"
      case "$(body '.reason | text')" in
        sts_unavailable | github_unavailable) ;;
        *) ambiguous "POST /v1/runs" ;;
      esac
      decode_wait || ambiguous "POST /v1/runs"
      echo "migration proxy unavailable; retrying in ${retry_wait}s"
      wait_or_stop "$retry_wait" "the proxy accepts a new run"
      ;;
    400 | 401 | 403 | 413 | 500) fail_status "POST /v1/runs" ;;
    *) ambiguous "POST /v1/runs" ;;
  esac
done
