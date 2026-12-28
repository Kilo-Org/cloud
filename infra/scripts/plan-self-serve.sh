#!/usr/bin/env bash
# Plan creations or D1 settings. Step outputs: `plan_dir`,
# `digest` of the list (empty when there is nothing to create) and `sha256` of the saved plan.
# With APPROVED_DIGEST set, it stops unless the list is the approved one.
set -euo pipefail
unset ACTIONS_ID_TOKEN_REQUEST_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL
root=infra/self-serve
guard=--create-only
if [[ ${ACTION:-create} == settings ]]; then
  root=infra
  guard=--settings-only
  if [[ ${SETTINGS_ENABLED:-} != true ]]; then
    echo '::error::D1 settings are off until the infrastructure owner approves using the creation token for changes.'
    exit 1
  fi
  if [[ ${GITHUB_RUN_ATTEMPT:-} != 1 ]]; then
    echo '::error::Do not retry a settings run; start a new run.'
    exit 1
  fi
  if [[ ${1:-} == check || ${1:-} == apply ]]; then
    token=${CLOUDFLARE_API_TOKEN:-}
    unset CLOUDFLARE_API_TOKEN
    if ! git fetch -q --no-tags --depth=1 origin refs/heads/main ||
       ! git diff --quiet "$GITHUB_SHA" FETCH_HEAD -- infra/ scripts/ci/ .nvmrc \
         .github/actions/require-deploy-gate/ .github/workflows/infra-self-serve-apply.yml \
         services/sts/policy/ci-cloud-self-serve-create.yaml; then
      echo '::error::main has newer infrastructure changes, start a new run'
      exit 1
    fi
    if [[ $1 == check ]]; then exit 0; fi
    : "${PLAN_DIR:?}" "${PLAN_SHA256:?}"
    recover() {
      echo '::error::Cancel waiting settings runs. Run infra-apply.yml with root infra and mode apply to repair state without Cloudflare writes. If state already matches the declaration but Cloudflare differs, have an operator set the declared value in Cloudflare.'
      exit 1
    }
    live() {
      CHECK_LIVE=$1 CLOUDFLARE_API_TOKEN=${token:?} node infra/scripts/check-plan-no-destroy.mjs "$PLAN_DIR/tfplan.json" "$guard" --root "$root"
    }
    live before || recover
    if ! echo "$PLAN_SHA256  $PLAN_DIR/tfplan" | sha256sum --check --status; then
      echo '::error::The checked plan changed; start a new run.'
      exit 1
    fi
    CLOUDFLARE_API_TOKEN=$token CLOUDFLARE_V5_RETRIES=0 TF_CLI_ARGS_apply=-lock-timeout=0s \
      node infra/scripts/plan-report.mjs apply --root "$root" --plan-dir "$PLAN_DIR" >/dev/null ||
      { echo '::error::D1 apply not confirmed.'; recover; }
    live after || recover
    TF_CLI_ARGS_plan=-refresh=false node infra/scripts/plan-report.mjs plan --root "$root" --plan-dir "$PLAN_DIR" >/dev/null ||
      { echo '::error::The verification plan is not clean.'; recover; }
    exit 0
  fi
elif [[ ${ACTION:-create} != create ]]; then
  echo '::error::Choose create or settings.'; exit 1
fi
plan_dir="$(mktemp -d "${RUNNER_TEMP:?RUNNER_TEMP is required}/infra-plan-XXXXXX")"
echo "plan_dir=$plan_dir" >> "$GITHUB_OUTPUT"
code=0
node infra/scripts/plan-report.mjs plan --root "$root" --plan-dir "$plan_dir" >"$plan_dir/report" || code=$?
if [[ $guard == --create-only ]]; then cat "$plan_dir/report"; fi
if [[ $code != 0 && $code != 2 ]]; then
  echo '::error::Cannot plan changes. Check the declarations and state access.'
  exit "$code"
fi
list="$(node infra/scripts/check-plan-no-destroy.mjs "$plan_dir/tfplan.json" "$guard" --root "$root")"
digest=''
if [[ -n "$list" && $guard == --settings-only ]]; then
  digest="$({ echo "$GITHUB_SHA:$GITHUB_RUN_ID:$root"; jq -cS '.resource_changes[] | select(.change.actions == ["update"])' "$plan_dir/tfplan.json"; } | sha256sum | cut -d ' ' -f 1)"
elif [[ -n "$list" ]]; then
  digest="$(sha256sum <<< "$list" | cut -d ' ' -f 1)"
fi
if [ "${APPROVED_DIGEST-$digest}" != "$digest" ]; then
  echo '::error::The list changed after the approval. Start a new run.'
  exit 1
fi
if [ -z "$list" ]; then
  list='Nothing to create: the state records every request. Cloudflare was not checked.'
  if [[ $guard == --settings-only ]]; then list='No D1 settings differ from state. Cloudflare was not checked.'; fi
fi
printf '### Self-serve requests\n\n    %s\n' "${list//$'\n'/$'\n'    }" | tee -a "$GITHUB_STEP_SUMMARY"
if [[ $guard == --settings-only ]]; then sha256=$(<"$plan_dir/sha256")
else sha256="$(sha256sum "$plan_dir/tfplan" | cut -d ' ' -f 1)"; fi
printf 'digest=%s\nsha256=%s\n' "$digest" "$sha256" >> "$GITHUB_OUTPUT"
