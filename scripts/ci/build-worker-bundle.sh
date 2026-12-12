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

# Source mappings must resolve after the other job extracts the archive. Rebase their names
# to the Worker project root, as Wrangler does for a direct upload.
if [[ -f "$bundle/index.js.map" ]]; then
  node --input-type=module - "$bundle" <<'NODE'
  import { readFileSync, writeFileSync } from 'node:fs';
  import { isAbsolute, join, relative, resolve } from 'node:path';
  const bundle = process.argv[2];
  const file = join(bundle, 'index.js.map');
  const { sourceRoot = '', ...map } = JSON.parse(readFileSync(file, 'utf8'));
  map.sources = map.sources.map(source => {
    if (/^[a-z][a-z\d+.-]*:/i.test(source)) return source;
    const absolute = resolve(bundle, sourceRoot, source);
    const local = relative(bundle, absolute);
    return !isAbsolute(local) && local !== '..' && !local.startsWith('../')
      ? local
      : relative(process.cwd(), absolute);
  });
  writeFileSync(file, JSON.stringify(map));
NODE
fi

# Wrangler's outdir note contains the build time and is not part of the upload.
archive="$RUNNER_TEMP/$BUNDLE_ARCHIVE"
tar --sort=name --format=ustar --mtime=@0 --owner=0 --group=0 --mode='u=rwX,go=rX' \
  --exclude='./README.md' -C "$bundle" -cf - . | gzip -n > "$archive"
digest=$(sha256sum "$archive")
printf 'sha256=%s\n' "${digest%% *}" >> "$GITHUB_OUTPUT"
