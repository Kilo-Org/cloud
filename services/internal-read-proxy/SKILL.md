---
name: internal-read-proxy
description: Use Kilo's read-only internal-read-proxy once a human has minted and configured a scoped token. Covers querying Postgres read replica (db), Axiom (axiom), Sentry (sentry), R2 (r2), Cloudflare Analytics Engine (analytics-engine), Pylon support issues (pylon), and PostHog feature flags (posthog) via scripts/kilo-read.mjs or HTTP.
---

# Internal Read Proxy (Bot Skill)

Use this skill to run read-only queries against Kilo internal services through
`https://internal-read-proxy.kiloapps.io` (local dev: `http://127.0.0.1:8828`, selected via
`KILO_READ_ORIGIN` or `--origin`) **after** a human has minted and saved a token for the target
service (see [`README.md`](./README.md)).

## Before You Run

- **Credentials are already loaded by the CLI.** `node scripts/kilo-read.mjs` automatically reads
  the service's env var (`KILO_READ_<SERVICE>_TOKEN`, or `KILO_READ_TOKEN` for `db`; loopback uses
  `KILO_READ_LOCAL_<SERVICE>_TOKEN` / `KILO_READ_LOCAL_TOKEN`) or the `0600` file saved by the human
  at `~/.config/kilo-read/token-<service>` (`$XDG_CONFIG_HOME/kilo-read/token-<service>`, or
  `token-<service>.local` for loopback).
- **If a token is missing, expired, or returns `401`:** Stop and ask the human to mint and save a
  token for that service per `services/internal-read-proxy/README.md`
  (`node scripts/kilo-read.mjs login` auto-detects the service from the token prefix;
  `--service <service>` is optional). For `r2`, name the exact bucket(s) you need so the human can
  bind them at mint time. Never attempt to mint tokens yourself.
- **Credential hygiene:** Never read, print, log, commit, or pass token values as CLI arguments.

## Services & Interfaces

| Service | CLI (`node scripts/kilo-read.mjs`) | HTTP paths (`POST`) |
|---|---|---|
| `db` | `sql`, `explain` | `/v1/db/query`, `/v1/db/explain` |
| `axiom` | `apl` | `/v1/axiom/apl` |
| `sentry` | `sentry` | `/v1/sentry/projects/list`, `/v1/sentry/issues/list`, `/v1/sentry/issues/get`, `/v1/sentry/issues/events`, `/v1/sentry/events/get`, `/v1/sentry/releases/get` |
| `r2` | `r2` | `/v1/r2/list`, `/v1/r2/head`, `/v1/r2/get` |
| `analytics-engine` | `ae` | `/v1/analytics-engine/sql` |
| `pylon` | `pylon` | `/v1/pylon/issues/search`, `/v1/pylon/issues/get`, `/v1/pylon/issues/messages` |
| `posthog` | `posthog` | `/v1/posthog/flags/list`, `/v1/posthog/flags/get`, `/v1/posthog/flags/status`, `/v1/posthog/flags/dependents`, `/v1/posthog/flags/scheduled-changes` |

## Common CLI Invocations

Prefer `--json` for `sql`, `apl`, `sentry`, `ae`, `pylon`, and `posthog` when parsing output programmatically (`explain`
and `r2` already print JSON and accept `--json`). Run `node scripts/kilo-read.mjs --help` for all flags.

```sh
# Postgres read replica (parameterized queries supported via --param)
node scripts/kilo-read.mjs explain "SELECT id FROM kilocode_users WHERE id = \$1" --param "<id>"
node scripts/kilo-read.mjs sql "SELECT id FROM kilocode_users LIMIT 10" --json

# Axiom APL (--since 1h|24h|7d or --start ISO --end ISO)
node scripts/kilo-read.mjs apl "['kilo-audit'] | summarize count()" --since 1h --json

# Sentry (read-only issues and events)
node scripts/kilo-read.mjs sentry projects --json
node scripts/kilo-read.mjs sentry issues --project <project> --query "is:unresolved" --limit 20 --json
node scripts/kilo-read.mjs sentry issue <id|short-id> --json
node scripts/kilo-read.mjs sentry events <issue-id> --limit 10 --json
node scripts/kilo-read.mjs sentry event <event-id> --project <project> --json

# R2 (buckets must be bound to the token at mint time)
node scripts/kilo-read.mjs r2 ls <bucket> --prefix <prefix> --limit 20
node scripts/kilo-read.mjs r2 head <bucket> <key>
node scripts/kilo-read.mjs r2 get <bucket> <key> --offset 0 --length 4096

# Cloudflare Analytics Engine SQL
node scripts/kilo-read.mjs ae "SHOW TABLES" --json

# Pylon support issues (redacted projections; windows up to 35 days, paged by --cursor)
node scripts/kilo-read.mjs pylon search --days 30 --time-field updated_at --limit 100 --json
node scripts/kilo-read.mjs pylon get <issue-id> --json
node scripts/kilo-read.mjs pylon messages <issue-id> --limit 50 --json

# PostHog feature flags (read-only, privacy-projected metadata of one pinned project)
node scripts/kilo-read.mjs posthog flags --active STALE --limit 50 --offset 0 --json
node scripts/kilo-read.mjs posthog flag <flag-id> --json
node scripts/kilo-read.mjs posthog status <flag-id> --json
node scripts/kilo-read.mjs posthog dependents <flag-id> --json
node scripts/kilo-read.mjs posthog scheduled-changes <flag-id> --json
```

For raw HTTP requests instead of the CLI, send `POST` to `https://internal-read-proxy.kiloapps.io<path>`
with `Authorization: Bearer <token>` and `Content-Type: application/json`.

## Source Map

Read the source directly for exact request/response schemas, bucket allowlists, row/byte limits, and
error codes:

| Area | Location |
|---|---|
| Human setup & token provisioning | `services/internal-read-proxy/README.md` |
| Schemas, paths, allowlists, limits, error unions | `packages/sts-contracts/src/internal-read-proxy.ts`, `packages/sts-contracts/src/internal-read-proxy-{axiom,sentry,r2,analytics-engine,pylon,posthog}.ts` |
| R2 bucket catalog | `packages/sts-contracts/src/internal-read-proxy-r2-buckets.ts` |
| CLI implementation | `scripts/kilo-read.mjs`, `scripts/kilo-read/` |
| Worker routing, auth, and backends | `services/internal-read-proxy/src/routes.ts`, `services/internal-read-proxy/src/{db,axiom,sentry,r2,analytics-engine,pylon,posthog}/` |
| Postgres read-only role and table grants | `services/sts/sql/setup-internal-read-proxy.sql` |
