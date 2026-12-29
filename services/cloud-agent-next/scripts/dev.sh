#!/bin/sh
# Run Wrangler with the Docker endpoint and ARM egress image configured.

set -eu

probe_docker_architecture() {
  if [ -n "${DOCKER_SOCKET:-}" ]; then
    case "$DOCKER_SOCKET" in
      unix://*) probe_docker_host="$DOCKER_SOCKET" ;;
      *) probe_docker_host="unix://$DOCKER_SOCKET" ;;
    esac
    DOCKER_HOST="$probe_docker_host" docker info --format '{{.Architecture}}'
    return
  fi

  docker info --format '{{.Architecture}}'
}

if [ -z "${MINIFLARE_CONTAINER_EGRESS_IMAGE:-}" ]; then
  docker_arch="$(probe_docker_architecture 2>/dev/null || true)"
  case "$docker_arch" in
    aarch64 | arm64)
      # Work around wrangler/miniflare launching the amd64 proxy-everything
      # image on arm64 Docker engines, which exits with:
      # "setsockoptint: protocol not available".
      export MINIFLARE_CONTAINER_EGRESS_IMAGE="cloudflare/proxy-everything:3cb1195@sha256:78c7910f4575a511d928d7824b1cbcaec6b7c4bf4dbb3fafaeeae3104030e73c"
      ;;
  esac
fi

if [ -n "${DOCKER_SOCKET:-}" ]; then
  case "$DOCKER_SOCKET" in
    unix://*) export DOCKER_HOST="$DOCKER_SOCKET" ;;
    *) export DOCKER_HOST="unix://$DOCKER_SOCKET" ;;
  esac
fi

script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
service_dir="$(CDPATH= cd -- "$script_dir/.." && pwd)"
has_config=0
has_environment=0
has_persist=0
expect_environment=0
expect_persist=0
environment=dev
state_root=""
for arg in "$@"; do
  if [ "$expect_environment" = 1 ]; then
    environment="$arg"
    expect_environment=0
    continue
  fi
  if [ "$expect_persist" = 1 ]; then
    case "$arg" in
      -*)
        printf '%s\n' '--persist-to requires a value.' >&2
        exit 1
        ;;
    esac
    state_root="$arg"
    expect_persist=0
    continue
  fi
  case "$arg" in
    --env | -e) has_environment=1; expect_environment=1 ;;
    --env=*) has_environment=1; environment="${arg#--env=}" ;;
    --persist-to) has_persist=1; expect_persist=1 ;;
    --persist-to=*) has_persist=1; state_root="${arg#--persist-to=}" ;;
  esac
  case "$arg" in --config | --config=* | -c | -c*) has_config=1 ;; esac
done
if [ "$expect_environment" = 1 ] || [ "$environment" != dev ]; then
  printf '%s\n' 'Local runtime publication requires the dev environment.' >&2
  exit 1
fi
if [ "$expect_persist" = 1 ] || { [ "$has_persist" = 1 ] && [ -z "$state_root" ]; }; then
  printf '%s\n' '--persist-to requires a value.' >&2
  exit 1
fi
append_persist=0
if [ "$has_persist" = 0 ]; then
  state_root="$service_dir/.wrangler/state"
  append_persist=1
fi
case "$state_root" in
  /*) ;;
  *) state_root="$service_dir/$state_root" ;;
esac
if [ "$has_environment" = 0 ]; then
  set -- "$@" --env dev
fi
if [ "$has_config" = 0 ] && [ -f "$service_dir/wrangler.kilo2-local.json" ]; then
  node -e 'const config = require(process.argv[1]); if (!config.env?.dev?.vars?.RUNTIME_KILO2_ORG_IDS) { console.error("Obsolete baked Kilo v2 configuration. Run node scripts/prepare-kilo2-local.mjs <organization-uuid> to select the downloaded runtime, or remove wrangler.kilo2-local.json for v1."); process.exit(1); }' "$service_dir/wrangler.kilo2-local.json"
  set -- "$@" --config "$service_dir/wrangler.kilo2-local.json"
fi
if [ -n "${RUNTIME_LOCAL_BUNDLE:-}" ]; then
  pnpm exec tsx "$script_dir/runtime-local-bundle.ts" import --bundle "$RUNTIME_LOCAL_BUNDLE" --state-root "$state_root"
  vars_file="$state_root/runtime-local-vars.json"
else
  if [ "$append_persist" = 1 ]; then
    pnpm exec tsx "$script_dir/publish-runtime.ts" --local
    vars_file="$service_dir/.wrangler/runtime-local-vars.json"
  else
    pnpm exec tsx "$script_dir/publish-runtime.ts" --local --state-root "$state_root"
    if [ "$state_root" = "$service_dir/.wrangler/state" ]; then
      vars_file="$service_dir/.wrangler/runtime-local-vars.json"
    else
      vars_file="$state_root/runtime-local-vars.json"
    fi
  fi
fi
runtime_descriptor="$(node -p "require('$vars_file').RUNTIME_RELEASE_DESCRIPTOR")"
kilo2_descriptor="$(node -p "require('$vars_file').RUNTIME_RELEASE_DESCRIPTOR_KILO2 ?? ''")"
if [ "$append_persist" = 1 ]; then
  set -- "$@" --persist-to "$service_dir/.wrangler/state"
fi
set -- "$@" \
  --var RUNTIME_STARTUP_MODE:downloaded \
  --var NATIVE_RUNTIME_IMAGE:runtime-free \
  --var "RUNTIME_RELEASE_DESCRIPTOR:$runtime_descriptor"
if [ -n "$kilo2_descriptor" ]; then
  set -- "$@" --var "RUNTIME_RELEASE_DESCRIPTOR_KILO2:$kilo2_descriptor"
fi
exec wrangler dev "$@"
