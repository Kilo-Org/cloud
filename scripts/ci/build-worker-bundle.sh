#!/usr/bin/env bash
set -euo pipefail

predeploy=$(jq -r '.scripts.predeploy // empty' package.json)
if [[ -n "$predeploy" ]]; then
  pnpm run predeploy
fi

args=()
if [[ "$TARGET_ENVIRONMENT" != production ]]; then
  args+=(--env "$TARGET_ENVIRONMENT")
fi
bundle=$(mktemp -d "$RUNNER_TEMP/wrangler-out.XXXXXX")
./node_modules/.bin/wrangler deploy --config wrangler.jsonc --dry-run --outdir "$bundle" "${args[@]}"

# Wrangler's note contains the build time and its map contains runner-local paths; neither is uploaded by deploy.
archive="$RUNNER_TEMP/$BUNDLE_ARCHIVE"
tar --sort=name --format=ustar --mtime=@0 --owner=0 --group=0 --mode=0644 \
  --exclude='./README.md' --exclude='./index.js.map' -C "$bundle" -cf - . | gzip -n > "$archive"
digest=$(sha256sum "$archive")
printf 'sha256=%s\n' "${digest%% *}" >> "$GITHUB_OUTPUT"
