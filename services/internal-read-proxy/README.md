# Internal Read Proxy

Self-serve, read-only proxy for querying internal Kilo services with short-lived, per-service
tokens.

- **Production URL:** `https://internal-read-proxy.kiloapps.io`
- **Local dev URL:** `http://127.0.0.1:8828` (override the CLI target with `KILO_READ_ORIGIN` or `--origin`)
- **Bot instructions:** Once you have minted and saved a token below, point your agent at the sibling skill [`SKILL.md`](./SKILL.md).

## Prerequisites

- A Kilo admin account with the **Read Proxy** permission.
- A registered passkey (used for admin step-up when viewing, minting, or revoking tokens).

## 1. Mint a token

1. Open `https://app.kilo.ai/admin/read-proxy` and complete the passkey check.
2. Select one target service (`db`, `axiom`, `sentry`, `r2`, `analytics-engine`, `billing`, `pylon`, or `posthog`), give the token
   a descriptive name, and pick a TTL (`1`, `7`, or `30` days).
   - For `r2`, select the specific bucket(s) the token may read; bucket scope is fixed at mint time.
3. Click **Mint Token** (completing the passkey check if prompted) and copy the token
   (`kilo_irp_<service>_...`). It is shown once.
   - Each admin can hold up to **2 active tokens per service**.

## 2. Save the token locally

For yourself or an agent running on this machine, save the token with `0600` permissions:

```sh
node scripts/kilo-read.mjs login [--service <service>]
```

`login` auto-detects the service from the pasted token's `kilo_irp_<service>_...` prefix
(`--service <service>` is optional; when given, it must match the token prefix). `login` prompts
without echo (or reads from stdin) and writes `~/.config/kilo-read/token-<service>`
(`$XDG_CONFIG_HOME/kilo-read/token-<service>`). For loopback origins, the filename includes a
canonical origin suffix: `token-<service>.local-<origin>`, where `<origin>` is the canonical
hostname with characters outside `[A-Za-z0-9.-]` replaced by `-`, followed by `-<port>` when an
explicit port is present (for example, `token-db.local-127.0.0.1-8828` for `http://127.0.0.1:8828`).

Alternatively, export the service environment variable (see table below; local loopback origins use
`KILO_READ_LOCAL_<SERVICE>_TOKEN`, or `KILO_READ_LOCAL_TOKEN` for `db`). Never commit tokens or pass
them as CLI flags.

## 3. Query services

| Service | Env var | CLI commands (`node scripts/kilo-read.mjs`) | HTTP paths (`POST`) |
|---|---|---|---|
| `db` | `KILO_READ_DB_TOKEN` (`KILO_READ_TOKEN`) | `sql`, `explain` | `/v1/db/query`, `/v1/db/explain` |
| `axiom` | `KILO_READ_AXIOM_TOKEN` | `apl` | `/v1/axiom/apl` |
| `sentry` | `KILO_READ_SENTRY_TOKEN` | `sentry` | `/v1/sentry/projects/list`, `/v1/sentry/issues/list`, `/v1/sentry/issues/get`, `/v1/sentry/issues/events`, `/v1/sentry/events/get`, `/v1/sentry/releases/get`, `/v1/sentry/stats/get` |
| `r2` | `KILO_READ_R2_TOKEN` | `r2` | `/v1/r2/list`, `/v1/r2/head`, `/v1/r2/get` |
| `analytics-engine` | `KILO_READ_ANALYTICS_ENGINE_TOKEN` | `ae` | `/v1/analytics-engine/sql` |
| `billing` | `KILO_READ_BILLING_TOKEN` | — | `/v1/billing/cloudflare/usage`, `/v1/billing/vercel/charges`, `/v1/billing/aws/cost`, `/v1/billing/axiom/ingest` |
| `pylon` | `KILO_READ_PYLON_TOKEN` | `pylon` | `/v1/pylon/issues/search`, `/v1/pylon/issues/get`, `/v1/pylon/issues/messages` |
| `posthog` | `KILO_READ_POSTHOG_TOKEN` | `posthog` | `/v1/posthog/flags/list`, `/v1/posthog/flags/get`, `/v1/posthog/flags/status`, `/v1/posthog/flags/dependents`, `/v1/posthog/flags/scheduled-changes` |
| `perf-profile` (workload-only) | — | — | `/v1/cloudflare/pprof`, `/v1/traces/waterfall` |

`perf-profile` is workload-only: it is never available to minted staff tokens and accepts only STS
workload access tokens.

`posthog` reads feature-flag metadata from one server-pinned PostHog project. Responses are
privacy-projected: property filter values, payload values, creator data, and status reasons never
leave the Worker. The `kwf-scanner` and `kwf-fixer-launcher` workloads can also call these routes
with an STS access token (`internal-read-proxy:posthog.read`).

Examples (run `node scripts/kilo-read.mjs --help` for all flags):

```sh
node scripts/kilo-read.mjs sql "SELECT count(*) FROM kilocode_users"
node scripts/kilo-read.mjs apl "['kilo-audit'] | summarize count()" --since 1h
node scripts/kilo-read.mjs sentry projects
node scripts/kilo-read.mjs r2 ls cloud-agent-runtime --limit 10
node scripts/kilo-read.mjs ae "SHOW TABLES"
node scripts/kilo-read.mjs pylon search --days 7
node scripts/kilo-read.mjs pylon get <issue-id>
node scripts/kilo-read.mjs posthog flags --active STALE
```

Pylon answers are support-issue projections: requester, assignee, account, team, email, link, and
attachment fields are dropped, and free text is HTML-stripped with emails, credentials, payment
identifiers, amounts, and phone numbers redacted.

For raw HTTP requests, send `POST` with `Authorization: Bearer <token>` and
`Content-Type: application/json`.

## 4. Revoke tokens

Revoke any active token from its row at `https://app.kilo.ai/admin/read-proxy`. Revocation, admin
demotion, or account block invalidates tokens immediately.

## Source Map

Read the source directly for exact request/response schemas, allowlists, rate limits, and error
codes:

| Area | Location |
|---|---|
| Bot skill (post-setup usage) | `services/internal-read-proxy/SKILL.md` |
| API contracts, paths, allowlists, and limits | `packages/sts-contracts/src/internal-read-proxy.ts`, `packages/sts-contracts/src/internal-read-proxy-{axiom,billing,sentry,r2,analytics-engine,pylon,posthog,perf-profile}.ts` |
| R2 bucket catalog | `packages/sts-contracts/src/internal-read-proxy-r2-buckets.ts` |
| CLI entrypoint and per-service commands | `scripts/kilo-read.mjs`, `scripts/kilo-read/` |
| Worker routing, auth, and service backends | `services/internal-read-proxy/src/routes.ts`, `services/internal-read-proxy/src/{db,axiom,billing,sentry,r2,analytics-engine,pylon,posthog,perf-profile}/` |
| Admin UI and token management router | `apps/web/src/app/admin/read-proxy/page.tsx`, `apps/web/src/routers/admin-read-proxy-router.ts` |
| Postgres read-only role and table grants | `services/sts/sql/setup-internal-read-proxy.sql` |
