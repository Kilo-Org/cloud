# Internal Read Proxy

Read-only proxy for Kilo internal services, intended for developers and agents using short-lived,
per-service bearer tokens.

Base URL: `https://internal-read-proxy.kiloapps.io` (local dev: `http://127.0.0.1:8828`).

## Getting Started

1. **Have a human mint a token.** Agents cannot mint tokens. Ask an admin with the **Read Proxy**
   permission to mint a per-service token (`1`, `7`, or `30` days) at
   `https://app.kilo.ai/admin/read-proxy`. For `r2`, the human selects the allowed buckets at mint
   time.
2. **Load the token.** Have the human run `node scripts/kilo-read.mjs login --service <service>`
   (saves `0600` under `~/.config/kilo-read/token-<service>`, or `token-<service>.local` for
   loopback) or set `KILO_READ_<SERVICE>_TOKEN` in the environment (`KILO_READ_TOKEN` also serves
   `db`; loopback uses `KILO_READ_LOCAL_<SERVICE>_TOKEN`). Never print tokens, pass them as CLI
   flags, or commit them.
3. **Query via CLI or HTTP.** Run `node scripts/kilo-read.mjs --help` for CLI flags, or send
   authenticated `POST` requests with `Authorization: Bearer <token>` and `Content-Type: application/json`.

## Services

| Service | Token prefix | Env var | HTTP paths (`POST`) | CLI (`scripts/kilo-read.mjs`) |
|---|---|---|---|---|
| `db` | `kilo_irp_db_` | `KILO_READ_DB_TOKEN` (`KILO_READ_TOKEN`) | `/v1/db/query`, `/v1/db/explain` | `sql`, `explain` |
| `axiom` | `kilo_irp_axiom_` | `KILO_READ_AXIOM_TOKEN` | `/v1/axiom/apl` | `apl` |
| `sentry` | `kilo_irp_sentry_` | `KILO_READ_SENTRY_TOKEN` | `/v1/sentry/projects/list`, `/v1/sentry/issues/list`, `/v1/sentry/issues/get`, `/v1/sentry/issues/events`, `/v1/sentry/events/get` | `sentry` |
| `r2` | `kilo_irp_r2_` | `KILO_READ_R2_TOKEN` | `/v1/r2/list`, `/v1/r2/head`, `/v1/r2/get` | `r2` |
| `analytics-engine` | `kilo_irp_analytics-engine_` | `KILO_READ_ANALYTICS_ENGINE_TOKEN` | `/v1/analytics-engine/sql` | `ae` |

## Source Map

Read the source directly for schemas, allowlists, limits, error codes, and implementation details:

| Area | Location |
|---|---|
| API contracts, request/response schemas, limits, paths | `packages/sts-contracts/src/internal-read-proxy.ts` |
| R2 bucket catalog and binding schema | `packages/sts-contracts/src/internal-read-proxy-r2-buckets.ts` |
| CLI entrypoint and per-service subcommands | `scripts/kilo-read.mjs`, `scripts/kilo-read/` |
| Worker entry, route table, auth, ledger, audit | `services/internal-read-proxy/src/{index,routes,auth,token-ledger,audit-do}.ts` |
| Service backends | `services/internal-read-proxy/src/{db,axiom,sentry,r2,analytics-engine}/` |
| Admin mint/revoke UI and tRPC router | `apps/web/src/app/admin/read-proxy/page.tsx`, `apps/web/src/routers/admin-read-proxy-router.ts` |
| Postgres read-only role and table grants | `services/sts/sql/setup-internal-read-proxy.sql` |
