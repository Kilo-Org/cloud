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
#   web      apps/web
#   packages every workspace not under services/ and not apps/web,
#            apps/extension or apps/mobile
#   services every lintable workspace under services/
# Otherwise the groups leave out apps/mobile: the kilo-app CI lint job runs
# the same oxlint command whenever the app is affected. A full lint still
# covers it here, because the kilo-app CI job does not run this script.
# KILO_AFFECTED is the JSON printed by scripts/affected-workspaces.mjs.

PATH="node_modules/.bin:$PATH"

group=""
case "${1:-}" in
  --group) group="${2:?--group needs trpc, web, packages or services}" ;;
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
    web) [[ "$1" == apps/web ]] ;;
    packages) [[ "$1" != apps/web && "$1" != apps/mobile && "$1" != apps/extension && "$1" != services/* ]] ;;
    services) [[ "$1" == services/* ]] ;;
    *) echo "Unknown group: $group" >&2; exit 1 ;;
  esac
}

lint_dirs=()
mobile_lint_dirs=()
lints_extension=false
if in_group apps/web && affects apps/web; then
  lint_dirs+=(apps/web/src)
fi

# Resolve workspace directories using pnpm (handles glob expansion)
workspace_dirs=$(pnpm ls --json -r --depth -1 2>/dev/null | node -e "
  const pkgs = JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));
  for (const p of pkgs) {
    if (!p.path) continue;
    const rel = require('path').relative(process.cwd(), p.path);
    if (rel && rel !== '.') console.log(rel);
  }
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
  if [ -d "$pkg/src" ]; then
    if [[ "$pkg" == apps/mobile ]]; then
      # Local Expo modules carry app TypeScript too (module test harnesses read
      # the native sources they ship), so the mobile lint covers both trees and
      # matches `apps/mobile` package.json's own lint target.
      mobile_lint_dirs+=("$pkg/src" "$pkg/modules")
    else
      lint_dirs+=("$pkg/src")
      if [[ "$pkg" == apps/extension ]]; then
        lints_extension=true
      fi
    fi
  fi
done <<< "$workspace_dirs"

# Type-aware lint needs the declaration emit of the workspace packages these
# apps import. Without it every import resolves to an error type and the app's
# files report unsafe-any diagnostics. CI's trpc row restores or builds these
# artifacts before running this script, but a local full lint (or an install in
# CI mode, where prepare skips the tRPC build) starts without them.
ensure_trpc_declarations() {
  if [ ! -f packages/trpc/dist/index.d.ts ] || [ ! -f packages/trpc/dist/mobile.d.ts ]; then
    echo "[lint] building @kilocode/trpc declarations for type-aware lint"
    pnpm --filter @kilocode/trpc run build
  fi
}

ensure_harness_sdk_build() {
  if [ ! -f packages/harness-sdk/dist/index.js ] || [ ! -f packages/harness-sdk/dist/index.d.ts ]; then
    echo "[lint] building @kilocode/harness-sdk for type-aware lint"
    pnpm --filter @kilocode/harness-sdk run build
  fi
}

if [ "$lints_extension" = true ] || [ ${#mobile_lint_dirs[@]} -gt 0 ]; then
  ensure_trpc_declarations
fi
if [ ${#mobile_lint_dirs[@]} -gt 0 ]; then
  ensure_harness_sdk_build
fi

if [ ${#lint_dirs[@]} -gt 0 ]; then
  # The config loads the plugin, so the plugin source is linted by the same
  # pass; the config's ignorePatterns allow exactly this file through the
  # blanket **/*.js ignore.
  oxlint --config .oxlintrc.json oxlint-plugin-drizzle.js "${lint_dirs[@]}"
fi

if [ ${#mobile_lint_dirs[@]} -gt 0 ]; then
  oxlint --config apps/mobile/.oxlintrc.json "${mobile_lint_dirs[@]}"
fi
