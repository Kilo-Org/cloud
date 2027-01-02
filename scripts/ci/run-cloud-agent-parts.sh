#!/usr/bin/env bash
set -uo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
wrapper_dir="$repo_root/services/cloud-agent-next/wrapper"
cd "$repo_root"

row="${ROW:-}"
if ! node "$repo_root/scripts/ci/cloud-agent-plan.mjs" --validate-row "$row" >/dev/null; then
  echo "::error::Refusing to run invalid Cloud Agent row '$row'" >&2
  exit 1
fi
IFS='|' read -r -a lane_rows <<< "$row"
logical_parts=()
for lane_row in "${lane_rows[@]}"; do
  IFS='+' read -r -a lane_parts <<< "$lane_row"
  logical_parts+=("${lane_parts[@]}")
done
family=""
case "${logical_parts[0]}" in
  unit-*) family="unit" ;;
  workers-*) family="workers" ;;
  wrapper-targeted | wrapper-process) family="wrapper" ;;
  wrapper-other-*) family="wrapper-other" ;;
  other) family="other" ;;
  other-pg-*) family="other-pg" ;;
  *)
    echo "::error::Unknown Cloud Agent logical part '${logical_parts[0]}' in row '$row'" >&2
    exit 1
    ;;
esac

child_pid=""
current_logical=""
cancel_caught=""
cancel_exit_code=""
cancel_step() {
  local signal="$1"
  local code="$2"
  if [ -n "${cancel_caught}" ]; then
    # A second signal during the wait does not replace the first signal's
    # status; the cancelled result was already recorded below.
    exit "${cancel_exit_code}"
  fi
  cancel_caught=1
  cancel_exit_code="$code"
  if [ -n "${current_logical}" ]; then
    record_part_cancelled "${current_logical}" "${signal}"
    current_logical=""
  fi
  if [ -n "${child_pid}" ]; then
    # Background commands can inherit SIGINT ignored, so terminate the whole
    # child process group with SIGTERM (test runners terminate on TERM and the
    # runner itself escalates to TERM). setsid makes the child the group leader.
    kill -TERM -- -"${child_pid}" 2>/dev/null || kill -TERM "${child_pid}" 2>/dev/null || true
    wait "${child_pid}" 2>/dev/null || true
    child_pid=""
  fi
  exit "$code"
}
trap 'cancel_step SIGINT 130' INT
trap 'cancel_step SIGTERM 143' TERM

run_cloud_agent_child_in() {
  local workdir="$1"
  local logical="$2"
  shift 2
  (
    cd "$workdir" || exit 1
    export CLOUD_AGENT_LOGICAL_PART="${logical}"
    if command -v setsid >/dev/null 2>&1; then
      exec setsid "$@"
    fi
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
ensure_summary_header() {
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ] && [ "${summary_header_done}" -eq 0 ]; then
    printf '| Physical job | Logical part | Result |\n| --- | --- | --- |\n' >> "$GITHUB_STEP_SUMMARY"
    summary_header_done=1
  fi
}
row_display() {
  local display="${CLOUD_AGENT_ROW_DISPLAY:-$row}"
  printf '%s' "${display//|/\\|}"
}
record_part_cancelled() {
  local logical="$1"
  local signal="$2"
  ensure_summary_header
  echo "Cloud Agent logical part ${logical}: cancelled (${signal})"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    printf '| cloud-agent-next (%s) | `%s` | cancelled (%s) |\n' "$(row_display)" "$logical" "$signal" >> "$GITHUB_STEP_SUMMARY"
  fi
}
record_part_result() {
  local logical="$1"
  local status="$2"
  ensure_summary_header
  if [ "$status" -eq 0 ]; then
    echo "Cloud Agent logical part ${logical}: passed"
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
      printf '| cloud-agent-next (%s) | `%s` | passed |\n' "$(row_display)" "$logical" >> "$GITHUB_STEP_SUMMARY"
    fi
  else
    echo "Cloud Agent logical part ${logical}: failed (exit ${status})"
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
      printf '| cloud-agent-next (%s) | `%s` | failed (exit %s) |\n' "$(row_display)" "$logical" "$status" >> "$GITHUB_STEP_SUMMARY"
    fi
  fi
}

run_unit_part() {
  local logical="$1"
  if [ "$logical" = "unit-targeted" ]; then
    mapfile -t files < <(jq -r '.[] | select(test("^services/cloud-agent-next/(src|scripts|test/unit)/.+\\.test\\.ts$")) | sub("^services/cloud-agent-next/"; "")' <<< "${TARGETED_FILES:-[]}")
    existing=()
    missing=()
    checkers=false
    for f in "${files[@]}"; do
      if [ ! -f "services/cloud-agent-next/$f" ]; then
        missing+=("$f")
      elif [ "$f" = "scripts/check-duplication.test.ts" ]; then
        checkers=true
      else
        existing+=("$f")
      fi
    done
    if [ "${#missing[@]}" -gt 0 ] && [ "${TARGETED_FROM_TEST_ONLY:-false}" = "true" ]; then
      echo "::error::detector-selected cloud-agent-next test files do not exist: ${missing[*]} (EXTRA_TEST_INPUTS or test attribution drift)"
      return 1
    fi
    if [ "${#existing[@]}" -gt 0 ]; then
      run_cloud_agent_child "$logical" pnpm --filter cloud-agent-next test "${existing[@]}" || return $?
    fi
    if [ "$checkers" = "true" ]; then
      run_cloud_agent_child "$logical" pnpm --filter cloud-agent-next test:checkers || return $?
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
  run_cloud_agent_child "$logical" pnpm --filter cloud-agent-next run test:integration --shard="$SHARD/64"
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

run_wrapper_other_file() {
  local wrapper_dir="$1"
  local pool_root="$2"
  local index="$3"
  local file="$4"
  local file_tmp
  file_tmp=$(mktemp -d "$pool_root/tmp-$index-XXXXXX") || return 1
  (
    cd "$wrapper_dir" || exit 1
    TMPDIR="$file_tmp" bun test "$file"
  ) >"$pool_root/$index.log" 2>&1
  local status=$?
  rm -rf "$file_tmp"
  return "$status"
}

run_wrapper_other_worker() {
  local wrapper_dir="$1"
  local pool_root="$2"
  local worker="$3"
  local failed=0
  local index file
  while IFS=$'\t' read -r index file; do
    if [ -z "$index" ]; then continue; fi
    if ! run_wrapper_other_file "$wrapper_dir" "$pool_root" "$index" "$file"; then
      failed=1
    fi
  done < "$pool_root/worker-$worker.list"
  return "$failed"
}

wrapper_other_pool() {
  local wrapper_dir="$1"
  shift
  local -a files=("$@")
  local pool_root
  pool_root=$(mktemp -d "${RUNNER_TEMP:-/tmp}/wrapper-other-pool-XXXXXX") || return 1
  local -a worker_pids=()
  cleanup() { rm -rf "$pool_root"; }
  stop() {
    local code="$2"
    local pid
    trap - EXIT INT TERM
    for pid in "${worker_pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
    for pid in "${worker_pids[@]}"; do wait "$pid" 2>/dev/null || true; done
    cleanup
    exit "$code"
  }
  trap cleanup EXIT
  trap 'stop INT 130' INT
  trap 'stop TERM 143' TERM
  local workers=4
  if [ "$workers" -gt "${#files[@]}" ]; then workers="${#files[@]}"; fi
  local worker
  for ((worker = 1; worker <= workers; worker += 1)); do
    : > "$pool_root/worker-$worker.list"
  done
  local index
  for index in "${!files[@]}"; do
    printf '%s\t%s\t%s\n' "$(wc -c < "$wrapper_dir/${files[$index]}")" "$index" "${files[$index]}"
  done | sort -t $'\t' -k1,1nr -k2,2n | awk -F '\t' -v w="$workers" -v dir="$pool_root" '
    {
      best = 1
      for (j = 2; j <= w; j += 1) if (load[j] < load[best]) best = j
      load[best] += $1
      print $2 "\t" $3 >> (dir "/worker-" best ".list")
    }
  '
  local failed=0
  for ((worker = 1; worker <= workers; worker += 1)); do
    run_wrapper_other_worker "$wrapper_dir" "$pool_root" "$worker" &
    worker_pids+=($!)
  done
  local pid
  for pid in "${worker_pids[@]}"; do
    if ! wait "$pid"; then failed=1; fi
  done
  worker_pids=()
  for index in "${!files[@]}"; do
    if [ -s "$pool_root/$index.log" ]; then cat "$pool_root/$index.log"; fi
  done
  trap - EXIT INT TERM
  cleanup
  return "$failed"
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
  # Each wrapper test file gets its own TMPDIR so tests that snapshot
  # os.tmpdir() never see a sibling file's temporary entries, bounded to four
  # concurrent processes with buffered per-file output.
  local pool_script
  pool_script="$(declare -f run_wrapper_other_file run_wrapper_other_worker wrapper_other_pool)
wrapper_other_pool \"\$@\""
  run_cloud_agent_child_in "$wrapper_dir" "$logical" bash -c "$pool_script" wrapper_other "$wrapper_dir" "${files[@]}"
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

# Laned execution: a worker row with two lanes on a warm runner runs each
# lane as its own sequential invocation of this script (same per-part
# results, same cancellation handling inside the lane), concurrently. The
# outer process only owns both lane groups, the merged summary and the
# completeness check: exactly one terminal result per logical part.
if [ "${#lane_rows[@]}" -eq 2 ] && [ "${CLOUD_AGENT_LANES_ACTIVE:-false}" = "true" ]; then
  lane_pids=()
  lane_summaries=()
  lane_cancel_code=""
  # Merge whatever lane results exist and record every part that has none.
  # Runs on the cancellation path, including a second signal that arrives
  # while the first cancellation is still waiting for lanes to stop.
  outer_merge_summaries() {
    local signal="$1"
    ensure_summary_header
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
      for lane_summary in "${lane_summaries[@]}"; do
        grep '^| cloud-agent-next' "$lane_summary" >> "$GITHUB_STEP_SUMMARY" || true
      done
    fi
    recorded=$(sed -n 's/| cloud-agent-next ([^)]*) | .\(workers-[0-9][0-9]*\).*/\1/p' "${lane_summaries[@]}" 2>/dev/null < /dev/null | sort)
    for logical in "${logical_parts[@]}"; do
      if ! grep -qx "$logical" <<< "$recorded"; then
        record_part_cancelled "$logical" "$signal"
      fi
    done
  }
  outer_cancel() {
    local signal="$1"
    local code="$2"
    if [ -n "$lane_cancel_code" ]; then
      outer_merge_summaries "$signal"
      exit "$lane_cancel_code"
    fi
    lane_cancel_code="$code"
    for pid in "${lane_pids[@]}"; do
      kill -TERM -- -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    done
    for pid in "${lane_pids[@]}"; do wait "$pid" 2>/dev/null || true; done
    outer_merge_summaries "$signal"
    exit "$code"
  }
  # A signal during launch must not act before every lane pid and summary is
  # registered, or it can miss a detached lane; record it and act below.
  lane_cancel_requested=()
  trap 'lane_cancel_requested=(SIGINT 130)' INT
  trap 'lane_cancel_requested=(SIGTERM 143)' TERM
  lane_index=0
  for lane_row in "${lane_rows[@]}"; do
    lane_tmp="${RUNNER_TEMP:-/tmp}/cloud-agent-lane-$$-${lane_index}"
    mkdir -p "$lane_tmp"
    lane_summary="${RUNNER_TEMP:-/tmp}/cloud-agent-lane-$$-${lane_index}.summary"
    : > "$lane_summary"
    lane_summaries+=("$lane_summary")
    if command -v setsid >/dev/null 2>&1; then
      ROW="$lane_row" CLOUD_AGENT_LANES_ACTIVE=false \
        CLOUD_AGENT_VITE_CACHE_SUFFIX="-lane-${lane_index}" CLOUD_AGENT_ROW_DISPLAY="$row" \
        TMPDIR="$lane_tmp" GITHUB_STEP_SUMMARY="$lane_summary" \
        setsid bash "$repo_root/scripts/ci/run-cloud-agent-parts.sh" &
    else
      ROW="$lane_row" CLOUD_AGENT_LANES_ACTIVE=false \
        CLOUD_AGENT_VITE_CACHE_SUFFIX="-lane-${lane_index}" CLOUD_AGENT_ROW_DISPLAY="$row" \
        TMPDIR="$lane_tmp" GITHUB_STEP_SUMMARY="$lane_summary" \
        bash "$repo_root/scripts/ci/run-cloud-agent-parts.sh" &
    fi
    lane_pids+=($!)
    lane_index=$((lane_index + 1))
  done
  trap 'outer_cancel SIGINT 130' INT
  trap 'outer_cancel SIGTERM 143' TERM
  if [ "${#lane_cancel_requested[@]}" -gt 0 ]; then outer_cancel "${lane_cancel_requested[@]}"; fi
  lane_failed=0
  for pid in "${lane_pids[@]}"; do
    wait "$pid" || lane_failed=1
  done
  ensure_summary_header
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    for lane_summary in "${lane_summaries[@]}"; do
      grep '^| cloud-agent-next' "$lane_summary" >> "$GITHUB_STEP_SUMMARY" || true
    done
  fi
  for lane_summary in "${lane_summaries[@]}"; do cat "$lane_summary"; done
  recorded=$(sed -n 's/| cloud-agent-next ([^)]*) | .\(workers-[0-9][0-9]*\).*/\1/p' "${lane_summaries[@]}" 2>/dev/null < /dev/null | sort)
  expected=$(printf '%s\n' "${logical_parts[@]}" | sort)
  if [ "$recorded" != "$expected" ]; then
    echo "::error::laned Cloud Agent row '$row' is missing terminal results (recorded: $(printf '%s' "$recorded" | tr '\n' ' '))" >&2
    lane_failed=1
  fi
  exit "$lane_failed"
fi

failed=0
for logical in "${logical_parts[@]}"; do
  current_logical="$logical"
  status=0
  run_logical_part "$logical" || status=$?
  current_logical=""
  record_part_result "$logical" "$status"
  if [ "$status" -ne 0 ]; then failed=1; fi
done
exit "$failed"
