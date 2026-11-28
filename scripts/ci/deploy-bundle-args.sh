#!/usr/bin/env bash
# The `wrangler deploy` arguments the upload uses, for the bundle gate
# (scripts/deploy-bundle.mjs). One definition for every deploy job, so the gate
# hashes exactly what the upload sends: the environment flag, the
# runtime-generated config when the preparation step wrote one, and
# cloud-agent-next's prebuilt entry. `--upload-source-maps` is left out: it
# adds only source maps, which do not change the deployed modules and which
# the gate does not hash.
set -euo pipefail

worker="${1:?usage: deploy-bundle-args.sh <worker> <environment>}"
environment="${2:?usage: deploy-bundle-args.sh <worker> <environment>}"

args="deploy"
if [ "$environment" != production ]; then
  args="$args --env $environment"
fi
if [ -f "$worker/wrangler.runtime-generated.json" ]; then
  args="$args --config wrangler.runtime-generated.json"
fi
if [ "$worker" = services/cloud-agent-next ]; then
  args="$args dist/worker/index.js --no-bundle"
fi
printf '%s' "$args"
