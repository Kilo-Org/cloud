#!/usr/bin/env bash
set -euo pipefail

# Lint all workspace packages. Each workspace with a src/ dir gets linted.
# apps/mobile uses its own oxlint config; everything else shares the root config.
#
# Usage:
#   scripts/lint-all.sh                  # every workspace
#   scripts/lint-all.sh --group <name>   # CI: one group of KILO_AFFECTED
#
# Groups split the work across parallel CI jobs. The trpc group runs on every
# full lint, which `selectAffected` reports whenever a change has no base, hits
# a GLOBAL path, hits an input only lint reads (the lint config and its plugins)
# or the group script itself, moves root or unscoped dependencies, or holds a
# file it cannot attribute to any workspace. The merge queue is one
# of those runs and has no extension trigger, so the group keeps the
# extension's gate there. On every other pull request that affects the
# extension, its own workflow lints it with a stricter, type-aware config for
# the same selection.
#   trpc     apps/extension, which lints against the built tRPC types, and
#            apps/mobile when every workspace is linted
#   web      apps/web (local convenience; CI splits it into web-1 and web-2)
#   web-1    apps/web/src top-level entries other than app, components and
#            routers, including any new top-level entry (fail closed)
#   web-2    apps/web/src/app, apps/web/src/components and apps/web/src/routers
#   packages every workspace not under services/ and not apps/web,
#            apps/extension or apps/mobile
#   services-1 lintable workspaces under services/ sorting before services/h (C locale)
#   services-2 lintable workspaces under services/ sorting at or after services/h (C locale)
#   services   every lintable workspace under services/ (local convenience)
# Otherwise the groups leave out apps/mobile: the kilo-app CI lint job runs
# the same oxlint command whenever the app is affected. A full lint still
# covers it here, because the kilo-app CI job does not run this script.
# KILO_AFFECTED is the JSON printed by scripts/affected-workspaces.mjs.

export LC_ALL=C
PATH="node_modules/.bin:$PATH"

script_dir=$(cd "$(dirname "$0")" && pwd)
group=""
case "${1:-}" in
  --group) group="${2:?--group needs trpc, web, web-1, web-2, packages, services-1, services-2 or services}" ;;
  "") ;;
  *) echo "Unknown option: $1" >&2; exit 1 ;;
esac

full=true
affected='{}'
if [ -n "$group" ]; then
  affected="${KILO_AFFECTED:?KILO_AFFECTED is required with --group}"
  full=$(jq -r '.full or (.full_checks | index("lint") != null)' <<< "$affected")
fi
affects() {
  [ "$full" = true ] || jq -e --arg dir "$1" '.dirs | index($dir)' <<< "$affected" > /dev/null
}
in_group() {
  case "$group" in
    "") return 0 ;;
    trpc) [[ "$1" == apps/extension ]] || { [ "$full" = true ] && [[ "$1" == apps/mobile ]]; } ;;
    web|web-1|web-2) [[ "$1" == apps/web ]] ;;
    packages) [[ "$1" != apps/web && "$1" != apps/mobile && "$1" != apps/extension && "$1" != services/* ]] ;;
    services) [[ "$1" == services/* ]] ;;
    services-1) [[ "$1" == services/* && "$1" < services/h ]] ;;
    services-2) [[ "$1" == services/* && ! "$1" < services/h ]] ;;
    *) echo "Unknown group: $group" >&2; exit 1 ;;
  esac
}

lint_dirs=()
mobile_lint_dirs=()

# Resolve workspace directories directly from pnpm-workspace.yaml, the same
# discovery the affected-workspaces detector uses. No pnpm subprocess, so a
# workspace glob expands consistently across every consumer.
workspace_dirs=$(DETECTOR="$script_dir/affected-workspaces.mjs" node --input-type=module -e "
  const { workspaceDirs } = await import(process.env.DETECTOR);
  for (const dir of workspaceDirs()) console.log(dir);
")

while IFS= read -r pkg; do
  [ -z "$pkg" ] && continue
  # Machine-image packages join workspace for dependency resolution, not lint scope.
  case "$pkg" in
    services/kiloclaw/controller | services/kiloclaw/plugins/*)
      continue
      ;;
  esac
  in_group "$pkg" || continue
  affects "$pkg" || continue
  if [ "$pkg" = apps/web ] && { [ "$group" = web-1 ] || [ "$group" = web-2 ]; }; then
    # Split apps/web/src by top-level entry. web-2 owns an explicit allowlist;
    # web-1 owns every other entry (including dot-prefixed ones), so a new
    # top-level entry is always linted.
    for entry in "$pkg"/src/* "$pkg"/src/.[!.]* "$pkg"/src/..?*; do
      [ -e "$entry" ] || continue
      base=${entry##*/}
      case "$group:$base" in
        web-2:app|web-2:components|web-2:routers) lint_dirs+=("$entry") ;;
        web-2:*) ;;
        web-1:app|web-1:components|web-1:routers) ;;
        web-1:*) lint_dirs+=("$entry") ;;
      esac
    done
  elif [ -d "$pkg/src" ]; then
    if [[ "$pkg" == apps/mobile ]]; then
      # Local Expo modules carry app TypeScript too (module test harnesses read
      # the native sources they ship), so the mobile lint covers both trees and
      # matches `apps/mobile` package.json's own lint target.
      mobile_lint_dirs+=("$pkg/src" "$pkg/modules")
    else
      lint_dirs+=("$pkg/src")
    fi
  fi
done <<< "$workspace_dirs"

if [ ${#lint_dirs[@]} -gt 0 ]; then
  # The config loads the plugin, so the plugin source is linted by the same
  # pass; the config's ignorePatterns allow exactly this file through the
  # blanket **/*.js ignore.
  if [ -z "$group" ] && [ ${#lint_dirs[@]} -gt 20 ]; then
    # A single type-aware pass across every workspace needs more memory than
    # local machines and spot runners have. Split the full run into broad
    # buckets, matching how CI groups the lint, so each tsrs-lint process stays
    # within its memory budget.
    web_lint_dirs=()
    service_lint_dirs=()
    package_lint_dirs=()
    app_lint_dirs=()
    for dir in "${lint_dirs[@]}"; do
      case "$dir" in
        apps/web/src) web_lint_dirs+=("$dir") ;;
        services/*) service_lint_dirs+=("$dir") ;;
        packages/*) package_lint_dirs+=("$dir") ;;
        *) app_lint_dirs+=("$dir") ;;
      esac
    done
    run_lint_bucket() {
      [ "$#" -gt 0 ] || return 0
      oxlint --config .oxlintrc.json oxlint-plugin-drizzle.js "$@"
    }
    run_lint_bucket "${web_lint_dirs[@]}"
    run_lint_bucket "${service_lint_dirs[@]}"
    run_lint_bucket "${package_lint_dirs[@]}"
    run_lint_bucket "${app_lint_dirs[@]}"
  else
    oxlint --config .oxlintrc.json oxlint-plugin-drizzle.js "${lint_dirs[@]}"
  fi
fi

if [ ${#mobile_lint_dirs[@]} -gt 0 ]; then
  node scripts/ci/kwf-oxlint-parallel.mjs --config apps/mobile/.oxlintrc.json "${mobile_lint_dirs[@]}"
fi
