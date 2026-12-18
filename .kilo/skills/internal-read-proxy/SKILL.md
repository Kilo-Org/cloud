---
name: internal-read-proxy
description: Use Kilo's read-only internal-read-proxy once a human has minted and configured a scoped token. Covers querying Postgres read replica (db), Axiom (axiom), Sentry (sentry), R2 (r2), Cloudflare Analytics Engine (analytics-engine), Pylon support issues (pylon), and PostHog feature flags (posthog) via scripts/kilo-read.mjs or HTTP.
---

# Internal Read Proxy

The canonical bot skill lives alongside the service documentation at
`services/internal-read-proxy/SKILL.md`. Read that file before querying `db`, `axiom`, `sentry`,
`r2`, `analytics-engine`, `pylon`, or `posthog` through `scripts/kilo-read.mjs` or
`https://internal-read-proxy.kiloapps.io`.

If no token is configured for the service you need, ask your human to mint and save one following
`services/internal-read-proxy/README.md`.
