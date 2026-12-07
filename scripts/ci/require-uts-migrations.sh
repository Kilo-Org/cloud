#!/usr/bin/env bash
set -euo pipefail

workspace=$(realpath -e -- "$GITHUB_WORKSPACE")
physical_worker=$(realpath -m -- "$1")
selected_worker=$(realpath -ms -- "$1")
requires_receipt=false
for worker in "$physical_worker" "$selected_worker"; do
  case "$worker" in
    "$workspace"/services/uts|"$workspace"/services/uts/*|"$workspace"/services/uts-feed|"$workspace"/services/uts-feed/*)
      requires_receipt=true
      break
      ;;
  esac
done
[[ "$requires_receipt" == true ]] || exit 0

sha=$(git rev-parse --verify HEAD)
runs=$(gh api --method GET --paginate "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs" \
  -f branch=main -f event=push -f status=success -f head_sha="$sha" -F per_page=100 \
  --jq '.workflow_runs[] | select(.head_branch == "main" and .event == "push" and .conclusion == "success") |
    [.id, .run_attempt, .head_sha] | @tsv')
while IFS=$'\t' read -r run attempt head_sha; do
  [[ -n "$run" && "$head_sha" == "$sha" ]] || continue
  job=$(gh api --paginate "repos/$GITHUB_REPOSITORY/actions/runs/$run/attempts/$attempt/jobs?per_page=100" \
    --jq '.jobs[] | select(.name == "uts-migrations / migrate" and .conclusion == "success") | .head_sha')
  if [[ "$job" == "$sha" ]]; then
    printf 'Verified UTS migrations for %s in CI run %s, attempt %s\n' "$sha" "$run" "$attempt"
    exit 0
  fi
done <<< "$runs"

echo '::error::This Worker requires a successful uts-migrations / migrate job on a successful main-push CI run for the checked-out SHA.' >&2
exit 1
