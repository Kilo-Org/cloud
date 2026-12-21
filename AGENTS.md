# Repository Guide

## Repository Overview

Monorepo for Kilo Code cloud platform. Use pnpm; required version is in root
`package.json`'s `packageManager` field. Before changing a subtree, check for a
nearer `AGENTS.md` and follow its scoped invariants.

| Path | Description |
|---|---|
| `apps/web/` | Next.js web application deployed to Vercel |
| `apps/ai-gateway/` | Next.js app for the AI gateway API routes, deployed to Vercel as `kilocode-ai-gateway` |
| `apps/ai-gateway-secure-proxy/` | Minimal Next.js relay for custom LLM requests, deployed to Vercel as `kilocode-ai-gateway-secure-proxy` |
| `apps/mobile/` | React Native mobile application |
| `apps/extension/` | WXT browser extension |
| `services/` | Cloudflare Worker and supporting services |
| `packages/` | Shared libraries, including database, tRPC, and Worker utilities |
| `dev/` | Local development tooling, Docker Compose, environment sync, and seed data |
| `scripts/` | CI and one-off repository scripts |
| `.specs/` | Domain business-rule specs |
| `.agents/skills/` | Third-party skills managed with the `npx skills` command |
| `.kilo/` | Repository-owned commands, agents, and skills |

## Common Locations

| Need | Location |
|---|---|
| Root scripts and dependency entry point | `package.json` |
| PostgreSQL schema | `packages/db/src/schema.ts` |
| PostgreSQL migrations | `packages/db/src/migrations/` |
| Shared PostgreSQL contracts and migration invariants | `packages/db/AGENTS.md` |
| Durable Object SQLite conventions | `durable-objects` skill, `docs/do-sqlite-drizzle.md`, and owning service `AGENTS.md` |
| Web tRPC routers | `apps/web/src/routers/` |
| Local environment values | Root `.env.local` |
| Environment variable catalog | `ENVIRONMENT.md` |
| Local setup and service management | `DEVELOPMENT.md` and `dev/` |

Consumers of raw `@kilocode/db` values must consult `packages/db/AGENTS.md` for
data-contract caveats, even when changed code is outside `packages/db`.

## Standard Commands

| Command | Purpose |
|---|---|
| `pnpm format` | Format supported files |
| `pnpm typecheck` | Run repository TypeScript checks |
| `pnpm lint` | Run repository lint checks |
| `pnpm test` | Run the web suite and the repository script suites; not every package suite |
| `pnpm validate` | Run the shared chain: typecheck, lint, test, and the dependency-cycle check |
| `pnpm --filter web validate` | Run the same chain, plus the changed-file formatting check before `test` |
| `pnpm web:dependency-cycle-check` | Run the dependency-cycle check over `apps/web` only |

The root `package.json` `scripts` block lists what each aggregate command runs;
`typecheck` and `lint` hand off to `scripts/typecheck-all.sh` and
`scripts/lint-all.sh`. `scripts/validate.mjs` owns the `validate` step list for
both manifests, so `node scripts/validate.mjs --list` prints the steps and
whether each one runs in the current directory. Package-level scripts are in the
relevant `package.json`.
Read root and relevant package manifests before running repository JavaScript or
package scripts. Load `repository-verification` to select narrow checks and
prepare test dependencies.

## Markdown Tables

Use `---`, `:---`, `---:`, or `:---:` in separator cells without spaces.
Use at most one space on each side of a content cell.
To fix padding in one file, run `pnpm check:md-table-padding --fix path/to/file.md`.

## Guidance Map

| Task | Source |
|---|---|
| Path-specific invariants | Nearest relevant nested `AGENTS.md` |
| TypeScript implementation or review | `code-quality` skill |
| Verification or pre-commit checks | `repository-verification` skill |
| Local services, ports, and fake login | `local-development` skill |
| Cloud Agent sandbox setup, memory cap, and fake-LLM sessions | `cloud-agent-sandbox` skill and `.kilo/cloud-agent-setup.sh` |
| Shared web environment changes | `apps/web/AGENTS.md` and `DEVELOPMENT.md` |
| Gateway callers, model selection, request forwarding, latency and billing (including shared helpers outside the gateway) | [Gateway policies](packages/web-shared/AGENTS.md#gateway-policy-changes) |
| PostgreSQL schema or migration work | `packages/db/AGENTS.md` and `database-migrations` skill |
| Service, Durable Object, or Worker code | `services/AGENTS.md`, nearest owning service's `AGENTS.md`, and relevant Durable Objects or Workers skills |
| Third-party OAuth 2.1 and external AI Gateway docs | [External OAuth documentation](#external-oauth-documentation) |
| Domain language and ownership | `CONTEXT.md`, when its scope applies |
| Business requirements | Relevant `.specs/*.md`, indexed by `specs` skill |
| UI and product design | `DESIGN.md`, relevant app `AGENTS.md`; for `apps/web`, the `kilo-design-cloud` skill synced from `Kilo-Org/kilo-design` |
| Contribution and PR workflow | `CONTRIBUTING.md` and relevant Git or PR skill |

## Vercel Function Regions

Use the deployed function regions below for database and Redis latency analysis.
Check the project's region list before changing them or `isUSRegion` in
`packages/web-shared/src/lib/drizzle.ts`.

| Vercel project | Function regions |
|---|---|
| `kilocode-app` | Frankfurt (`fra1`) |
| `kilocode-ai-gateway` | Frankfurt (`fra1`) and San Francisco (`sfo1`) |
| `kilocode-ai-gateway-secure-proxy` | San Francisco (`sfo1`) |

Use `VERCEL_REGION` at runtime or `executionRegion` / `proxy.lambdaRegion` in
Vercel Log Drains. `proxy.region` identifies an edge hop. `x-vercel-id` can
include several hops across rewrites; neither its first token nor an unqualified
`region` establishes where the function ran. Model inference regions are a
separate routing policy.

## Spending guardrails

Treat positive-balance checks and member spending limits as best-effort guardrails,
not hard caps. Ordinary paid requests can start with any positive effective balance.
The check does not reserve the request's final cost. A single request, concurrent
requests, delayed accounting or replica lag can push spend past the balance or a
limit. Some products also apply their own admission thresholds.

Teams and Enterprise owners and admins can enable daily and monthly member limits
independently per member. The smaller remaining allowance applies. Periods start
at midnight UTC each day and on the first of each month. Pausing enforcement
preserves limits and counters. A top-up cannot restore an exhausted allowance.

When the organization opts in, only BYOK models marked for cost tracking in the
BYOK model list count toward these limits. Provider quotes and estimates based on
configured rates can differ from invoices. Missing costs do not count. Keep BYOK
estimates separate from Kilo credit debits; a tracked BYOK request needs remaining
member allowance, not a positive Kilo balance. See `packages/web-shared/AGENTS.md`.

## Failure UX

When changing failure handling — especially in the Cloud Agent control plane — optimize the
user's experience, not only correctness:

- Do not fail a turn on a transient or single-observation condition. Retry within a bound.
- When progress is impossible, fail fast with a correct, specific reason. Do not make the user
  wait for a long timeout to learn something the system already knows.
- Never leave a session hanging silently. Surface the known error and release the session.
- Resume promptly when the condition clears, for example when the user answers a question.

A change that stops spurious failures but lengthens the wait for a genuine failure is only half a
fix. State both effects in the change's verification.

## Security Baseline

- **Infisical is the sole source of truth for all secrets.** Store every production and shared secret in Infisical Cloud EU (project `kilo`) and deliver it through STS (`services/sts/policy/<workload>.yaml`) or an Infisical Secret Sync (`/sync/cf-<worker>-prod`). Never provision secrets directly with `wrangler secret put`, `vercel env add`, or manual dashboard edits.
- **This repository is the sole source of truth for all non-secret environment variables.** Declare non-secret configuration in `config/env/` (`targets.yaml`, `vercel.yaml`, `workers.yaml`, `github.yaml`, `eas.yaml`, `local.yaml`), validated by `@kilocode/env-config` (`.github/workflows/validate-env-vars.yml`) and reconciled to remote platforms by `.github/workflows/reconcile-env-vars.yml` (with Worker `wrangler.jsonc` `vars` kept in parity with `config/env/workers.yaml`). Never set non-secret env vars ad hoc in dashboards or CLIs.
- Never log tokens, credentials, API keys, authentication headers, cookies, or webhook secrets. Use `redactSensitiveHeaders` when headers must be retained or logged. Do not enable `sendDefaultPii` or `attachRpcInput` in Sentry.

## External OAuth Documentation

- The canonical third-party OAuth 2.1 guide lives in `Kilo-Org/kilocode` at `packages/kilo-docs/pages/gateway/oauth.md` (published at `https://kilo.ai/docs/gateway/oauth`, advertised via RFC 8414 `service_documentation` and RFC 9728 `resource_documentation`). Update it when changing external OAuth flows, discovery metadata, CIMD validation, third-party scopes, token/refresh contracts, CORS, `WWW-Authenticate`, `X-KiloCode-OrganizationId`, or `/api/v1/profile`.

## Kilobot Review Remarks

When addressing a Kilobot review remark:

1. Verify that the remark is valid. If unsure, attempt to reproduce it with an E2E or unit test.
2. If valid, fix it and commit the change. Prefer small commits in general.
3. Reply in the review thread, then resolve the thread.
4. Push the commits.
