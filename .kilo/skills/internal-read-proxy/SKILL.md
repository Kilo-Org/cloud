---
name: internal-read-proxy
description: Gets agents started with Kilo's read-only internal-read-proxy across db, axiom, sentry, r2, and analytics-engine. Use when querying production Postgres read replica, Axiom logs, Sentry issues/events, R2 objects, or Cloudflare Analytics Engine via scripts/kilo-read.mjs or the HTTP API.
---

# Internal Read Proxy

Glossary and entrypoint for querying internal Kilo services through
`https://internal-read-proxy.kiloapps.io` (local dev: `http://127.0.0.1:8828`). Read the linked
source files for exact request/response schemas, allowlists, and limits.

## Prerequisite: Human Token Provisioning

Agents cannot mint tokens. Before querying a service:

1. Ask a human admin (with the **Read Proxy** permission) to mint a short-lived token (`1`, `7`, or
   `30` days) for that service at `https://app.kilo.ai/admin/read-proxy`.
   - Each service uses its own scoped token (`kilo_irp_<service>_...`).
   - For `r2`, specify which buckets you need so the human binds them at mint time.
2. Have the human store it with `node scripts/kilo-read.mjs login --service <service>` (writes
   `0600` to `~/.config/kilo-read/token-<service>`, or `token-<service>.local` for loopback) or
   export `KILO_READ_<SERVICE>_TOKEN` (`KILO_READ_TOKEN` also works for `db`; local loopback uses
   `KILO_READ_LOCAL_<SERVICE>_TOKEN`).
3. Never echo tokens, pass them as CLI arguments, write them into tracked files, or paste them into
   public text.

## Services & Interfaces

| Service | Env var | HTTP paths (`POST`) | CLI (`node scripts/kilo-read.mjs`) |
|---|---|---|---|
| `db` | `KILO_READ_DB_TOKEN` (`KILO_READ_TOKEN`) | `/v1/db/query`, `/v1/db/explain` | `sql`, `explain` |
| `axiom` | `KILO_READ_AXIOM_TOKEN` | `/v1/axiom/apl` | `apl` |
| `sentry` | `KILO_READ_SENTRY_TOKEN` | `/v1/sentry/projects/list`, `/v1/sentry/issues/list`, `/v1/sentry/issues/get`, `/v1/sentry/issues/events`, `/v1/sentry/events/get` | `sentry` |
| `r2` | `KILO_READ_R2_TOKEN` | `/v1/r2/list`, `/v1/r2/head`, `/v1/r2/get` | `r2` |
| `analytics-engine` | `KILO_READ_ANALYTICS_ENGINE_TOKEN` | `/v1/analytics-engine/sql` | `ae` |

Run `node scripts/kilo-read.mjs --help` for CLI flags. For raw HTTP calls, send `POST` with
`Authorization: Bearer <token>` and `Content-Type: application/json`.

## Source Map

| Area | Location |
|---|---|
| Schemas, paths, limits, error unions | `packages/sts-contracts/src/internal-read-proxy.ts` |
| R2 bucket catalog | `packages/sts-contracts/src/internal-read-proxy-r2-buckets.ts` |
| CLI | `scripts/kilo-read.mjs`, `scripts/kilo-read/` |
| Worker routing, auth, backends | `services/internal-read-proxy/src/routes.ts`, `services/internal-read-proxy/src/{db,axiom,sentry,r2,analytics-engine}/` |
| Admin UI & token router | `apps/web/src/app/admin/read-proxy/page.tsx`, `apps/web/src/routers/admin-read-proxy-router.ts` |
| Postgres read-only role & grants | `services/sts/sql/setup-internal-read-proxy.sql` |
