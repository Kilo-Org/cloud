#!/usr/bin/env bash
set -uo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
wrapper_dir="$repo_root/services/cloud-agent-next/wrapper"
cd "$repo_root"

row="${ROW:-}"
if [ -z "$row" ]; then
  echo "::error::Cloud Agent ROW is empty" >&2
  exit 1
fi
IFS='+' read -r -a logical_parts <<< "$row"
if [ "${#logical_parts[@]}" -lt 1 ] || [ "${#logical_parts[@]}" -gt 2 ]; then
  echo "::error::Cloud Agent row must name one or two logical parts: '$row'" >&2
  exit 1
fi
family=""
for part in "${logical_parts[@]}"; do
  case "$part" in
    unit-targeted | unit-[1-8]) part_family="unit" ;;
    workers-targeted | workers-[1-9] | workers-[1-3][0-9] | workers-4[0-8]) part_family="workers" ;;
    wrapper-targeted | wrapper-process) part_family="wrapper" ;;
    wrapper-other-[1-8]) part_family="wrapper-other" ;;
    other) part_family="other" ;;
    other-pg-[1-3]) part_family="other-pg" ;;
    *)
      echo "::error::Unknown Cloud Agent logical part '$part' in row '$row'" >&2
      exit 1
      ;;
  esac
  if [ -n "$family" ] && [ "$family" != "$part_family" ]; then
    echo "::error::Cloud Agent row mixes families: '$row'" >&2
    exit 1
  fi
  family="$part_family"
done
if [ "${#logical_parts[@]}" -eq 2 ]; then
  case "$family" in
    unit | workers | wrapper-other) ;;
    *)
      echo "::error::Cloud Agent row cannot pair logical parts: '$row'" >&2
      exit 1
      ;;
  esac
  first="${logical_parts[0]}"
  second="${logical_parts[1]}"
  first_number="${first##*-}"
  second_number="${second##*-}"
  if [ "${first%-*}" != "${second%-*}" ] ||
    [ $((first_number % 2)) -ne 1 ] ||
    [ "$second_number" -ne $((first_number + 1)) ]; then
    echo "::error::Cloud Agent row pairs non-adjacent shards: '$row'" >&2
    exit 1
  fi
fi

child_pid=""
cancel_step() {
  if [ -n "${child_pid}" ]; then
    kill -TERM "${child_pid}" 2>/dev/null || true
  fi
  exit 130
}
trap cancel_step INT TERM

run_cloud_agent_child_in() {
  local workdir="$1"
  local logical="$2"
  shift 2
  (
    cd "$workdir" || exit 1
    export CLOUD_AGENT_LOGICAL_PART="${logical}"
    exec "$@"
  ) &
  child_pid=$!
  local status=0
  wait "${child_pid}" || status=$?
  child_pid=""
  return "${status}"
}

run_cloud_agent_child() {
  run_cloud_agent_child_in "$repo_root" "$@"
}

summary_header_done=0
record_part_result() {
  local logical="$1"
  local status="$2"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ] && [ "${summary_header_done}" -eq 0 ]; then
    printf '| Physical job | Logical part | Result |\n| --- | --- | --- |\n' >> "$GITHUB_STEP_SUMMARY"
    summary_header_done=1
  fi
  if [ "$status" -eq 0 ]; then
    echo "Cloud Agent logical part ${logical}: passed"
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
      printf '| cloud-agent-next (%s) | `%s` | passed |\n' "$row" "$logical" >> "$GITHUB_STEP_SUMMARY"
    fi
  else
    echo "Cloud Agent logical part ${logical}: failed (exit ${status})"
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
      printf '| cloud-agent-next (%s) | `%s` | failed (exit %s) |\n' "$row" "$logical" "$status" >> "$GITHUB_STEP_SUMMARY"
    fi
  fi
}

run_unit_part() {
  local logical="$1"
  if [ "$logical" = "unit-targeted" ]; then
    mapfile -t files < <(jq -r '.[] | select(test("^services/cloud-agent-next/(src|scripts|test/unit)/.+\\.test\\.ts$")) | sub("^services/cloud-agent-next/"; "")' <<< "${TARGETED_FILES:-[]}")
    existing=()
    missing=()
    for f in "${files[@]}"; do
      if [ -f "services/cloud-agent-next/$f" ]; then existing+=("$f"); else missing+=("$f"); fi
    done
    if [ "${#missing[@]}" -gt 0 ] && [ "${TARGETED_FROM_TEST_ONLY:-false}" = "true" ]; then
      echo "::error::detector-selected cloud-agent-next test files do not exist: ${missing[*]} (EXTRA_TEST_INPUTS or test attribution drift)"
      return 1
    fi
    if [ "${#existing[@]}" -gt 0 ]; then
      run_cloud_agent_child "$logical" pnpm --filter cloud-agent-next test "${existing[@]}"
      return $?
    fi
    return 0
  fi
  local SHARD="${logical#unit-}"
  run_cloud_agent_child "$logical" pnpm --filter cloud-agent-next test --shard="$SHARD/8"
}

run_workers_part() {
  local logical="$1"
  if [ "$logical" = "workers-targeted" ]; then
    mapfile -t files < <(jq -r '.[] | select(test("^services/cloud-agent-next/test/integration/[^/]+\\.test\\.ts$")) | sub("^services/cloud-agent-next/"; "")' <<< "${TARGETED_FILES:-[]}")
    existing=()
    for f in "${files[@]}"; do
      if [ -f "services/cloud-agent-next/$f" ]; then existing+=("$f"); fi
    done
    if [ "${#existing[@]}" -gt 0 ]; then
      run_cloud_agent_child "$logical" pnpm --filter cloud-agent-next run test:integration "${existing[@]}"
      return $?
    fi
    return 0
  fi
  local SHARD="${logical#workers-}"
  run_cloud_agent_child "$logical" pnpm --filter cloud-agent-next run test:integration --shard="$SHARD/48"
}

run_wrapper_targeted_part() {
  local logical="$1"
  mapfile -t files < <(jq -r '.[] | select(test("^services/cloud-agent-next/wrapper/src/.+\\.test\\.ts$")) | sub("^services/cloud-agent-next/wrapper/"; "./")' <<< "${TARGETED_FILES:-[]}")
  existing=()
  for f in "${files[@]}"; do
    if [ -f "$wrapper_dir/$f" ]; then existing+=("$f"); fi
  done
  if [ "${#existing[@]}" -gt 0 ]; then
    run_cloud_agent_child_in "$wrapper_dir" "$logical" bun test "${existing[@]}"
    return $?
  fi
  return 0
}

run_wrapper_process_part() {
  local logical="$1"
  run_cloud_agent_child_in "$wrapper_dir" "$logical" bun test ./src/control-plane/process.test.ts
}

run_wrapper_other_part() {
  local logical="$1"
  local SHARD="${logical#wrapper-other-}"
  local -a files
  mapfile -t files < <(cd "$wrapper_dir" && find src -name '*.test.ts' ! -name 'process.test.ts' | sort | awk -v shard="$SHARD" '(NR - 1) % 8 == shard - 1')
  if [ "${#files[@]}" -eq 0 ]; then
    echo "::error::no other wrapper tests found for shard $SHARD" >&2
    return 1
  fi
  run_cloud_agent_child_in "$wrapper_dir" "$logical" bun test "${files[@]}"
}

build_wrapper_bundles() {
  build_dir=$(mktemp -d "$RUNNER_TEMP/wrapper-build.XXXXXX")
  trap 'rm -rf "$build_dir"' EXIT

  # Keep application dependencies isolated; source-map injection needs the build-only CLI.
  tar -C services/cloud-agent-next --exclude=node_modules --exclude=dist \
    -cf - wrapper src/shared scripts/sentry-source-maps.ts | tar -C "$build_dir" -xf -
  cd "$build_dir/wrapper"
  bun install --production
  ln -sfn "$build_dir/wrapper/node_modules" "$build_dir/node_modules"
  ln -s "$GITHUB_WORKSPACE/services/cloud-agent-next/node_modules/@sentry/cli" node_modules/@sentry/cli
  bun run build.ts --install-dir "$build_dir/bin"
}

build_wrapper_bundles_child() {
  local logical="$1"
  local build_script
  build_script="$(declare -f build_wrapper_bundles)
build_wrapper_bundles"
  run_cloud_agent_child "$logical" bash -euo pipefail -c "$build_script"
}

run_other_part() {
  local logical="$1"
  run_cloud_agent_child "$logical" pnpm --filter cloud-agent-next typecheck:fake-llm || return $?
  build_wrapper_bundles_child "$logical" || return $?
  run_cloud_agent_child "$logical" pnpm --filter cloud-agent-next test:aws-runtime-bundle || return $?
  run_cloud_agent_child "$logical" pnpm --filter cloud-agent-next test:aws-templates || return $?
  run_cloud_agent_child "$logical" pnpm --filter cloud-agent-next test:checkers || return $?
  run_cloud_agent_child "$logical" pnpm --filter cloud-agent-next check:duplication || return $?
  return 0
}

run_other_pg_part() {
  local logical="$1"
  local SHARD="${logical#other-pg-}"
  run_cloud_agent_child "$logical" env NODE_ENV=development pnpm drizzle migrate || return $?
  run_cloud_agent_child "$logical" pnpm --filter cloud-agent-next test:postgres --shard="$SHARD/3"
}

run_logical_part() {
  local logical="$1"
  case "$family" in
    unit) run_unit_part "$logical" ;;
    workers) run_workers_part "$logical" ;;
    wrapper)
      case "$logical" in
        wrapper-targeted) run_wrapper_targeted_part "$logical" ;;
        wrapper-process) run_wrapper_process_part "$logical" ;;
      esac
      ;;
    wrapper-other) run_wrapper_other_part "$logical" ;;
    other) run_other_part "$logical" ;;
    other-pg) run_other_pg_part "$logical" ;;
  esac
}

failed=0
for logical in "${logical_parts[@]}"; do
  status=0
  run_logical_part "$logical" || status=$?
  record_part_result "$logical" "$status"
  if [ "$status" -ne 0 ]; then failed=1; fi
done
exit "$failed"
