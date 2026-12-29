#!/usr/bin/env bash
set -euo pipefail

level=$1
fail() {
  echo "::error::$level: $1" >&2
  exit 1
}

proof=Kilo-Org/cloud/.github/workflows/deploy-nested-proof.yml@refs/heads/main
head=$(git rev-parse HEAD)
fixture=$(git rev-parse HEAD^1)
[[ "$GITHUB_REPOSITORY" == Kilo-Org/cloud && "$GITHUB_REF" == refs/heads/main &&
   "$GITHUB_EVENT_NAME" == workflow_dispatch && "$GITHUB_WORKFLOW_REF" == "$proof" &&
   "$head" == "$GITHUB_WORKFLOW_SHA" && "$head" == "$GITHUB_SHA" &&
   "$OBSERVED" == "$GITHUB_WORKFLOW_REF:$GITHUB_WORKFLOW_SHA:$GITHUB_RUN_ID:$GITHUB_RUN_ATTEMPT" ]] ||
  fail 'Caller context or trusted HEAD differs from the dispatch'
printf '%s ref=%s revision=%s run=%s attempt=%s HEAD=%s fixture=%s\n' \
  "$level" "$GITHUB_WORKFLOW_REF" "$GITHUB_WORKFLOW_SHA" "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT" "$head" "$fixture"

if [[ "$level" == A ]]; then
  {
    echo "caller_ref=$GITHUB_WORKFLOW_REF"
    echo "fixture_sha=$fixture"
    echo "admission=v1:$GITHUB_WORKFLOW_SHA:$GITHUB_RUN_ID:$GITHUB_RUN_ATTEMPT:$fixture"
  } >> "$GITHUB_OUTPUT"
  exit 0
fi

[[ "$CALLER_REF" == "$GITHUB_WORKFLOW_REF" ]] || fail 'Caller differs from A'
validator=.github/actions/require-deploy-gate/validate-release.sh
export CI_DEPLOY_GATE=enforce BOUND_SHA="$fixture"
# The production validator must reject the proof's real origin. Substitute only
# its fixed production origin in the isolated positive control, never in the caller.
origin=GITHUB_WORKFLOW_REF=Kilo-Org/cloud/.github/workflows/deploy-production.yml@refs/heads/main
refuse() {
  local result status=0
  result=$(env "$@" bash "$validator" 2>&1) || status=$?
  [[ "$status" == 1 && "$result" == '::error::Missing or mismatched production admission.'* ]] ||
    fail 'Expected an explicit refusal from the release validator'
}
refuse
if [[ "$GITHUB_RUN_ATTEMPT" == 2 ]]; then
  # Only an intact attempt-one tuple that fails under attempt two proves inheritance.
  env "$origin" GITHUB_RUN_ATTEMPT=1 bash "$validator"
  refuse "$origin"
  echo "$level PASS: inherited attempt 1 accepted only for attempt 1; refused for attempt 2"
else
  env "$origin" bash "$validator"
  refuse "$origin" ADMISSION=
  refuse "$origin" GITHUB_RUN_ID="${GITHUB_RUN_ID}0"
  refuse "$origin" GITHUB_RUN_ATTEMPT="${GITHUB_RUN_ATTEMPT}0"
  refuse "$origin" GITHUB_WORKFLOW_SHA="$fixture" GITHUB_SHA="$fixture"
  refuse "$origin" BOUND_SHA="$head" INPUT_SHA="$head"
  echo "$level PASS: fresh attempt; actual proof origin and all mismatches refused"
fi
