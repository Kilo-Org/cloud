#!/usr/bin/env bash
set -euo pipefail

# Only the trusted workflow graph can bind this value to the selector's output.
# On 2026-12-29 both nested workflows on GitHub Actions saw the top-level caller's
# ref, revision, run ID and attempt. They accepted the reusable issuer's output
# on attempt 1 before a deliberate failure. Re-running only the failed job kept
# that output but advanced the attempt to 2, so the validator rejected it.
# Re-running all jobs issued a fresh admission that passed on attempt 3.
refuse() {
  echo '::error::Missing, mismatched or unauthorized release admission. Check the caller, gate mode and release attempt.' >&2
  exit 1
}

if [[ "$CI_DEPLOY_GATE" != enforce ||
      "$GITHUB_REPOSITORY" != Kilo-Org/cloud || "$GITHUB_REF" != refs/heads/main ||
      ! "$GITHUB_WORKFLOW_SHA" =~ ^[0-9a-f]{40}$ || "$GITHUB_WORKFLOW_SHA" != "$GITHUB_SHA" ||
      ! "$GITHUB_RUN_ID" =~ ^[1-9][0-9]*$ || ! "$GITHUB_RUN_ATTEMPT" =~ ^[1-9][0-9]*$ ||
      ! "$INPUT_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  refuse
fi

# Match the top-level caller, not the file that contains a reusable job.
# Production issues only in its baseline-aware selector, never in the action.
schedule=false
case "$GITHUB_WORKFLOW_REF" in
  Kilo-Org/cloud/.github/workflows/deploy-production.yml@refs/heads/main) issuer=''; schedule=true ;;
  Kilo-Org/cloud/.github/workflows/redeploy-web.yml@refs/heads/main) issuer=verify-main ;;
  Kilo-Org/cloud/.github/workflows/deploy-ai-gateway-secure-proxy.yml@refs/heads/main) issuer=verify-main ;;
  Kilo-Org/cloud/.github/workflows/deploy-workers.yml@refs/heads/main) issuer=admit-manual ;;
  Kilo-Org/cloud/.github/workflows/deploy-github-egress.yml@refs/heads/main) issuer=build ;;
  Kilo-Org/cloud/.github/workflows/kilo-app-release.yml@refs/heads/main) issuer=check-changes; schedule=true ;;
  Kilo-Org/cloud/.github/workflows/extension-store-release.yml@refs/heads/main) issuer=build-artifacts ;;
  Kilo-Org/cloud/.github/workflows/infra-apply.yml@refs/heads/main) issuer=apply ;;
  Kilo-Org/cloud/.github/workflows/infra-self-serve-apply.yml@refs/heads/main) issuer=create ;;
  *) refuse ;;
esac
[[ "$GITHUB_EVENT_NAME" == workflow_dispatch ||
   ( "$schedule" == true && "$GITHUB_EVENT_NAME" == schedule ) ]] || refuse

tuple="v1:$GITHUB_WORKFLOW_SHA:$GITHUB_RUN_ID:$GITHUB_RUN_ATTEMPT:$INPUT_SHA"
case "${1-production}" in
  production) [[ -z "$issuer" ]] || refuse ;;
  validate) ;;
  issue)
    [[ -n "$issuer" && "$GITHUB_JOB" == "$issuer" && -z "$ADMISSION" && -z "$BOUND_SHA" ]] || refuse
    printf '%s\n' "$tuple"
    exit 0
    ;;
  *) refuse ;;
esac
[[ "$INPUT_SHA" == "$BOUND_SHA" && "$ADMISSION" == "$tuple" ]] || refuse
