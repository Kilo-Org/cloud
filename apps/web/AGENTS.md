# AGENTS.md

## UI Work

When editing or reviewing UI files in `apps/web` — React components, pages, layouts, or styles (`.tsx`/`.css`) — load the `kilo-design-cloud` skill, synced from `Kilo-Org/kilo-design` into `.agents/skills/`. Never load it for non-UI work.

For `apps/web`, that skill replaces the root `DESIGN.md`. Its `src/tokens.cloud.ts` references are upstream design artifacts tracked by VVV-130, not files expected in this repository; until adoption lands, use the current Cloud semantic tokens and components.

## Web Environment Variables

When a shared web environment variable needs to be added or rotated across tracked dotenv files and Vercel deployments, tell the user to run `pnpm web:env set <VARIABLE>`. To fill a new Vercel project from an existing one, tell the user to run `pnpm web:env copy`. Agents must not run either command, even with `--dry-run`, because they read or prompt for secret values and write to external systems. This rule also applies to work under `scripts/web-env/`. See [DEVELOPMENT.md](../../DEVELOPMENT.md) for the user-run workflow.

Read migrated runtime secrets through `readServerSecret` or `readOptionalServerSecret` (`packages/web-shared/src/lib/server-secret.ts`) inside a request, not at module load. `SECRETS_SOURCE` (see [ENVIRONMENT.md](../../ENVIRONMENT.md)) defaults to `env`; a Vercel function using `sts` presents its identity from the request. Add a migrated name to `server-secret-names.ts` and the `web` STS policy before switching sources.

The primary and three regional replica database URLs are read on first pool use under `sts`. Worker pooler logins remain on the separate `/db-switch` path. `DATA_EXPORT_POSTGRES_URL` is listed for Web but has no runtime caller; leave it ungranted until one exists. NextAuth signing and OAuth provider secrets remain on their existing paths until the auth migration.

## Client Server State

For React client-side server state, use the existing tRPC and React Query stack rather than custom fetch or cache state.

## Stripe Subscription Schedules

When `subscriptionSchedules.create()` uses `from_subscription`, do not set `metadata` in the create call. Set custom metadata in a subsequent `subscriptionSchedules.update()` call and test both calls.

## Database-Backed APIs

For database-backed API work, consult `packages/db/AGENTS.md` for shared PostgreSQL data-contract requirements.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
