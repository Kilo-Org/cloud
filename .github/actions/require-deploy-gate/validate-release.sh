#!/usr/bin/env bash
set -euo pipefail

# Only the fixed production DAG can bind this value to the selector's output.
# On 2026-12-29 both nested workflows on GitHub Actions saw the top-level caller's
# ref, revision, run ID and attempt. They accepted the reusable issuer's output
# on attempt 1 before a deliberate failure. Re-running only the failed job kept
# that output but advanced the attempt to 2, so the validator rejected it.
# Re-running all jobs issued a fresh admission that passed on attempt 3.
if [[ "$CI_DEPLOY_GATE" != enforce ||
      "$GITHUB_REPOSITORY" != Kilo-Org/cloud || "$GITHUB_REF" != refs/heads/main ||
      "$GITHUB_WORKFLOW_REF" != Kilo-Org/cloud/.github/workflows/deploy-production.yml@refs/heads/main ||
      ( "$GITHUB_EVENT_NAME" != schedule && "$GITHUB_EVENT_NAME" != workflow_dispatch ) ||
      ! "$GITHUB_WORKFLOW_SHA" =~ ^[0-9a-f]{40}$ || "$GITHUB_WORKFLOW_SHA" != "$GITHUB_SHA" ||
      ! "$GITHUB_RUN_ID" =~ ^[1-9][0-9]*$ || ! "$GITHUB_RUN_ATTEMPT" =~ ^[1-9][0-9]*$ ||
      ! "$INPUT_SHA" =~ ^[0-9a-f]{40}$ || "$INPUT_SHA" != "$BOUND_SHA" ||
      "$ADMISSION" != "v1:$GITHUB_WORKFLOW_SHA:$GITHUB_RUN_ID:$GITHUB_RUN_ATTEMPT:$INPUT_SHA" ]]; then
  echo '::error::Missing or mismatched production admission. Re-run all jobs to admit this release attempt.' >&2
  exit 1
fi
