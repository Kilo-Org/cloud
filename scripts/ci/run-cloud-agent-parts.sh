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
parallel_child_pids=()
current_logical=""
other_run_dir=""
other_check_names=()
other_check_logs=()
other_check_statuses=()
other_cancel_output_printed=0
in_launch_loop=0
pending_signal=""
cancel_caught=""
cancel_exit_code=""
cleanup_other_run_dir() {
  if [ "${BASHPID:-$$}" = "$$" ] && [ -n "${other_run_dir:-}" ]; then
    rm -rf "${other_run_dir}"
    other_run_dir=""
  fi
}
abort_other_launch() {
  local pid
  for pid in "${parallel_child_pids[@]}"; do
    kill -TERM -- -"${pid}" 2>/dev/null || kill -TERM "${pid}" 2>/dev/null || true
  done
  for pid in "${parallel_child_pids[@]}"; do
    wait "${pid}" 2>/dev/null || true
  done
  parallel_child_pids=()
  cleanup_other_run_dir
}
signal_exit_code() {
  case "$1" in
    SIGINT) printf '130' ;;
    SIGTERM) printf '143' ;;
    SIGHUP) printf '129' ;;
    *) printf '1' ;;
  esac
}
print_other_checks_before_cleanup() {
  if [ "${other_cancel_output_printed}" -eq 1 ] || [ "${#other_check_names[@]}" -eq 0 ]; then
    return 0
  fi
  other_cancel_output_printed=1
  echo "Cloud Agent other checks captured output:"
  local index
  for index in "${!other_check_names[@]}"; do
    printf -- '----- begin %s output -----\n' "${other_check_names[$index]}"
    local log_path="${other_check_logs[$index]:-}"
    if [ -n "${log_path}" ] && [ -s "${log_path}" ]; then
      cat "${log_path}"
      printf '\n'
    else
      printf '(no output)\n'
    fi
    printf -- '----- end %s output -----\n' "${other_check_names[$index]}"
  done
  echo "Cloud Agent other checks still running:"
  local running=0
  for index in "${!other_check_names[@]}"; do
    if [ -z "${other_check_statuses[$index]:-}" ]; then
      printf -- '- %s\n' "${other_check_names[$index]}"
      running=1
    fi
  done
  if [ "${running}" -eq 0 ]; then
    echo '(none)'
  fi
}
cancel_step() {
  local signal="$1"
  local code="${2:-}"
  if [ -z "${code}" ]; then
    code="$(signal_exit_code "${signal}")"
  fi
  if [ "${in_launch_loop:-0}" -eq 1 ]; then
    pending_signal="${pending_signal:-${signal}}"
    return 0
  fi
  local pid
  if [ -n "${cancel_caught}" ]; then
    # A second signal during the wait does not replace the first signal's
    # status; terminate any still-active parallel checks cleanly before the
    # log directory is deleted.
    for pid in "${parallel_child_pids[@]}"; do
      kill -KILL -- -"${pid}" 2>/dev/null || kill -KILL "${pid}" 2>/dev/null || true
    done
    for pid in "${parallel_child_pids[@]}"; do
      wait "${pid}" 2>/dev/null || true
    done
    parallel_child_pids=()
    cleanup_other_run_dir
    exit "${cancel_exit_code}"
  fi
  cancel_caught=1
  cancel_exit_code="$code"
  # Terminate active children before any diagnostic output so a repeated signal
  # cannot skip stopping them.
  if [ -n "${child_pid}" ]; then
    # Background commands can inherit SIGINT ignored, so terminate the whole
    # child process group with SIGTERM (test runners terminate on TERM and the
    # runner itself escalates to TERM). setsid makes the child the group leader.
    kill -TERM -- -"${child_pid}" 2>/dev/null || kill -TERM "${child_pid}" 2>/dev/null || true
  fi
  for pid in "${parallel_child_pids[@]}"; do
    kill -TERM -- -"${pid}" 2>/dev/null || kill -TERM "${pid}" 2>/dev/null || true
  done
  if [ -n "${current_logical}" ]; then
    record_part_cancelled "${current_logical}" "${signal}"
    current_logical=""
  fi
  print_other_checks_before_cleanup
  if [ -n "${child_pid}" ]; then
    wait "${child_pid}" 2>/dev/null || true
    child_pid=""
  fi
  for pid in "${parallel_child_pids[@]}"; do
    wait "${pid}" 2>/dev/null || true
  done
  parallel_child_pids=()
  cleanup_other_run_dir
  exit "$code"
}
trap 'cancel_step SIGINT 130' INT
trap 'cancel_step SIGTERM 143' TERM
trap 'cancel_step SIGHUP 129' HUP
trap 'cleanup_other_run_dir' EXIT

spawned_child_pid=""
spawn_cloud_agent_child_in() {
  local workdir="$1"
  local logical="$2"
  local log_file="$3"
  local scratch_dir="$4"
  shift 4
  (
    if [ -n "${log_file}" ]; then
      exec >"${log_file}" 2>&1
    fi
    cd "${workdir}" || exit 1
    export CLOUD_AGENT_LOGICAL_PART="${logical}"
    if [ -n "${scratch_dir}" ]; then
      export TMPDIR="${scratch_dir}"
    fi
    if command -v setsid >/dev/null 2>&1; then
      exec setsid "$@"
    fi
    exec "$@"
  ) &
  spawned_child_pid=$!
}

run_cloud_agent_child_in() {
  local workdir="$1"
  local logical="$2"
  shift 2
  spawn_cloud_agent_child_in "${workdir}" "${logical}" "" "" "$@"
  child_pid="${spawned_child_pid}"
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
  run_cloud_agent_child "$logical" pnpm --filter cloud-agent-next run test:integration --shard="$SHARD/${CLOUD_AGENT_WORKERS_SHARD_COUNT:-64}"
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
  RUNNER_TEMP="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
  build_dir=$(mktemp -d "$RUNNER_TEMP/wrapper-build.XXXXXX")
  cleanup_build_dir() {
    if [ -n "${build_dir:-}" ]; then
      rm -rf "${build_dir}"
    fi
  }
  trap cleanup_build_dir EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP

  # Keep application dependencies isolated; source-map injection needs the build-only CLI.
  # Preserve the repository layout so shared modules can re-export the standalone SDK
  # contracts they depend on without copying definitions into the wrapper tree.
  mkdir -p "$build_dir/services/cloud-agent-next" "$build_dir/packages/sandbox-sdk"
  tar -C services/cloud-agent-next --exclude=node_modules --exclude=dist \
    -cf - wrapper src/shared scripts/sentry-source-maps.ts | \
    tar -C "$build_dir/services/cloud-agent-next" -xf -
  tar -C packages/sandbox-sdk --exclude=node_modules --exclude=dist \
    -cf - src/terminal-protocol.ts | tar -C "$build_dir/packages/sandbox-sdk" -xf -
  cd "$build_dir/services/cloud-agent-next/wrapper"
  bun install --production
  ln -sfn "$build_dir/services/cloud-agent-next/wrapper/node_modules" "$build_dir/node_modules"
  local sentry_cli_source="$repo_root/services/cloud-agent-next/node_modules/@sentry/cli"
  if [ ! -e "$sentry_cli_source" ] && [ -n "${GITHUB_WORKSPACE:-}" ]; then
    local workspace_sentry_cli="$GITHUB_WORKSPACE/services/cloud-agent-next/node_modules/@sentry/cli"
    if [ -e "$workspace_sentry_cli" ]; then
      sentry_cli_source="$workspace_sentry_cli"
    fi
  fi
  if [ ! -e "$sentry_cli_source" ]; then
    echo "::error::build_wrapper_bundles could not find @sentry/cli in the repository or GITHUB_WORKSPACE" >&2
    return 1
  fi
  ln -s "$sentry_cli_source" node_modules/@sentry/cli
  bun run build.ts --install-dir "$build_dir/bin"
}

now_ms() {
  if ((BASH_VERSINFO[0] >= 5)) && [ -n "${EPOCHREALTIME:-}" ]; then
    local value="${EPOCHREALTIME}"
    local seconds="${value%%[.,]*}"
    local fraction="${value#*[.,]}"
    fraction="${fraction}000"
    printf '%s' "$((10#${seconds} * 1000 + 10#${fraction:0:3}))"
    return 0
  fi
  node -p 'Date.now()'
}

format_duration_ms() {
  local elapsed_ms="$1"
  if [ "${elapsed_ms}" -lt 0 ]; then
    elapsed_ms=0
  fi
  printf '%d.%02ds' "$((elapsed_ms / 1000))" "$(((elapsed_ms % 1000) / 10))"
}

run_other_part() {
  local logical="$1"
  other_run_dir=""
  pending_signal=""
  in_launch_loop=0
  other_cancel_output_printed=0
  if ! other_run_dir=$(mktemp -d "${TMPDIR:-/tmp}/cloud-agent-other-XXXXXX"); then
    echo "::error::Cloud Agent other could not create a temporary directory" >&2
    other_run_dir=""
    return 1
  fi
  local logs_dir="${other_run_dir}/logs"
  local tmp_root="${other_run_dir}/tmp"
  if ! mkdir -p "${logs_dir}" "${tmp_root}"; then
    echo "::error::Cloud Agent other could not prepare temporary directories" >&2
    cleanup_other_run_dir
    return 1
  fi

  other_check_names=(
    'typecheck:fake-llm'
    'build-wrapper-bundles'
    'test:aws-runtime-bundle'
    'test:aws-templates'
    'test:checkers'
    'check:duplication'
  )
  other_check_logs=()
  other_check_statuses=()
  local index
  for index in "${!other_check_names[@]}"; do
    other_check_statuses[$index]="pending"
  done
  local -a check_pids=()
  local -a check_starts=()
  local -a check_ends=()

  local build_script
  build_script="repo_root=$(printf '%q' "$repo_root")
$(declare -f build_wrapper_bundles)
build_wrapper_bundles"

  start_other_check() {
    local index="$1"
    shift
    if [ -n "${pending_signal}" ]; then
      in_launch_loop=0
      local deferred_signal="${pending_signal}"
      pending_signal=""
      cancel_step "${deferred_signal}"
    fi
    local log_path="${logs_dir}/${other_check_names[$index]}.log"
    local scratch_path="${tmp_root}/${index}"
    if ! mkdir -p "${scratch_path}"; then
      echo "::error::Cloud Agent other could not create scratch directory '${scratch_path}' for ${other_check_names[$index]}" >&2
      return 1
    fi
    other_check_logs[$index]="${log_path}"
    other_check_statuses[$index]=""
    check_starts[$index]="$(now_ms)"
    spawn_cloud_agent_child_in "${repo_root}" "${logical}" "${log_path}" "${scratch_path}" "$@"
    check_pids[$index]="${spawned_child_pid}"
    parallel_child_pids+=("${spawned_child_pid}")
    if [ -n "${pending_signal}" ]; then
      in_launch_loop=0
      local deferred_signal="${pending_signal}"
      pending_signal=""
      cancel_step "${deferred_signal}"
    fi
  }

  in_launch_loop=1
  if ! start_other_check 0 pnpm --filter cloud-agent-next typecheck:fake-llm || \
    ! start_other_check 1 bash -euo pipefail -c "${build_script}" || \
    ! start_other_check 2 pnpm --filter cloud-agent-next test:aws-runtime-bundle || \
    ! start_other_check 3 pnpm --filter cloud-agent-next test:aws-templates || \
    ! start_other_check 4 pnpm --filter cloud-agent-next test:checkers || \
    ! start_other_check 5 pnpm --filter cloud-agent-next check:duplication; then
    in_launch_loop=0
    abort_other_launch
    return 1
  fi
  in_launch_loop=0
  if [ -n "${pending_signal}" ]; then
    local deferred_signal="${pending_signal}"
    pending_signal=""
    cancel_step "${deferred_signal}"
  fi

  local i
  if ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1))); then
    local -a pending=("${check_pids[@]}")
    parallel_child_pids=("${pending[@]}")
    while [ "${#pending[@]}" -gt 0 ]; do
      local finished_pid=""
      local finished_status=0
      wait -n -p finished_pid "${pending[@]}" || finished_status=$?
      local match_index=-1
      for i in "${!check_pids[@]}"; do
        if [ "${check_pids[$i]}" = "${finished_pid}" ] && [ -z "${other_check_statuses[$i]}" ]; then
          match_index="$i"
          break
        fi
      done
      if [ "${match_index}" -lt 0 ]; then
        echo "::error::Cloud Agent other could not match completed child '${finished_pid:-unknown}'" >&2
        wait "${pending[@]}" 2>/dev/null || true
        parallel_child_pids=()
        cleanup_other_run_dir
        return 1
      fi
      other_check_statuses[$match_index]="${finished_status}"
      check_ends[$match_index]="$(now_ms)"
      local -a next_pending=()
      local pid
      for pid in "${pending[@]}"; do
        if [ "${pid}" != "${finished_pid}" ]; then
          next_pending+=("${pid}")
        fi
      done
      pending=("${next_pending[@]}")
      parallel_child_pids=("${pending[@]}")
    done
  else
    for i in "${!parallel_child_pids[@]}"; do
      local fallback_status=0
      wait "${parallel_child_pids[$i]}" || fallback_status=$?
      other_check_statuses[$i]="${fallback_status}"
      check_ends[$i]="$(now_ms)"
    done
    parallel_child_pids=()
  fi

  local overall_status=0
  for i in "${!other_check_names[@]}"; do
    local name="${other_check_names[$i]}"
    local status="${other_check_statuses[$i]}"
    local elapsed_ms=$((check_ends[i] - check_starts[i]))
    if [ "${elapsed_ms}" -lt 0 ]; then
      elapsed_ms=0
    fi
    local duration
    duration="$(format_duration_ms "${elapsed_ms}")"
    if [ "${status}" -eq 0 ]; then
      echo "Cloud Agent other check ${name}: passed in ${duration}"
    else
      echo "Cloud Agent other check ${name}: failed (exit ${status}) in ${duration}"
      if [ "${overall_status}" -eq 0 ]; then
        overall_status="${status}"
      fi
    fi
    printf -- '----- begin %s output -----\n' "${name}"
    if [ -n "${other_check_logs[$i]:-}" ] && [ -s "${other_check_logs[$i]}" ]; then
      cat "${other_check_logs[$i]}"
      printf '\n'
    else
      printf '(no output)\n'
    fi
    printf -- '----- end %s output -----\n' "${name}"
  done

  if [ "${overall_status}" -ne 0 ]; then
    for i in "${!other_check_names[@]}"; do
      if [ "${other_check_statuses[$i]}" -ne 0 ]; then
        printf '::error::Cloud Agent other check %s failed (exit %s)\n' \
          "${other_check_names[$i]}" "${other_check_statuses[$i]}" >&2
      fi
    done
  fi

  cleanup_other_run_dir
  return "${overall_status}"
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
  trap 'lane_cancel_requested=(SIGHUP 129)' HUP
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
  trap 'outer_cancel SIGHUP 129' HUP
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
