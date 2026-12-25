#!/usr/bin/env bash
# Plans infra/self-serve and lists the resources that the plan creates. Step outputs: `plan_dir`,
# `digest` of the list (empty when there is nothing to create) and `sha256` of the saved plan.
# With APPROVED_DIGEST set, it stops unless the list is the approved one.
set -euo pipefail
unset ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL
root=infra/self-serve
plan_dir="$(mktemp -d "${RUNNER_TEMP:?RUNNER_TEMP is required}/infra-plan-XXXXXX")"
echo "plan_dir=$plan_dir" >> "$GITHUB_OUTPUT"
code=0
node infra/scripts/plan-report.mjs plan --root "$root" --plan-dir "$plan_dir" || code=$?
[ "$code" -eq 0 ] || [ "$code" -eq 2 ] || exit "$code"
list="$(node infra/scripts/check-plan-no-destroy.mjs "$plan_dir/tfplan.json" --create-only --root "$root")"
digest=''
if [ -n "$list" ]; then digest="$(sha256sum <<< "$list" | cut -d ' ' -f 1)"; fi
if [ "${APPROVED_DIGEST-$digest}" != "$digest" ]; then
  echo '::error::The list changed after the approval. Start a new run.'
  exit 1
fi
if [ -z "$list" ]; then
  list='Nothing to create: the state records every request. Cloudflare was not checked.'
fi
printf '### Self-serve requests\n\n    %s\n' "${list//$'\n'/$'\n'    }" | tee -a "$GITHUB_STEP_SUMMARY"
sha256="$(sha256sum "$plan_dir/tfplan" | cut -d ' ' -f 1)"
printf 'digest=%s\nsha256=%s\n' "$digest" "$sha256" >> "$GITHUB_OUTPUT"
