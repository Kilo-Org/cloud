# Firefox Source Review

This source archive is rooted at the monorepo root so pnpm catalog versions resolve.

To rebuild the Firefox package:

```bash
pnpm install --frozen-lockfile --filter kilo-extension... --ignore-scripts
pnpm --filter kilo-extension --config.verify-deps-before-run=false build:firefox
```

See `SOURCE_BUILD.md` at the archive root for full prerequisites, the build output path (`apps/extension/.output/firefox-mv3/`), zip packaging, and `VITE_POSTHOG_API_KEY` reproducibility details.
