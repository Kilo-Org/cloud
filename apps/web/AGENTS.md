# AGENTS.md

## UI Work

When editing or reviewing UI files in `apps/web` — React components, pages, layouts, or styles (`.tsx`/`.css`) — load the `kilo-design-cloud` skill, synced from `Kilo-Org/kilo-design` into `.agents/skills/`. Never load it for non-UI work.

For `apps/web`, that skill replaces the root `DESIGN.md`. Its `src/tokens.cloud.ts` references are upstream design artifacts tracked by VVV-130, not files expected in this repository; until adoption lands, use the current Cloud semantic tokens and components.

## Web Environment Variables

When a shared web secret needs to be added or rotated, add or rotate it in Infisical under the service's workload folder and grant the STS workload read. See [DEVELOPMENT.md](../../DEVELOPMENT.md#b-add-or-rotate-a-production-secret). Non-secret environment variables belong in `config/env/vercel.yaml` (reconciled by `.github/workflows/reconcile-env-vars.yml` via `@kilocode/env-config`) and [ENVIRONMENT.md](../../ENVIRONMENT.md), not set ad hoc on the Vercel project.

## Webhook events bucket

`R2_WEBHOOK_EVENTS_BUCKET_NAME` holds the `{ payload, headers }` of GitHub and
GitLab `webhook_events_v2` rows at `YYYY/MM/DD/<id>.json` (UTC `created_at`).

- Its R2 lifecycle rule must delete objects 30 days after upload, matching
  `WEBHOOK_EVENTS_RETENTION_DAYS`; change both together. The rule is Cloudflare
  configuration, not code.
- Code never deletes these objects, including on release and user deletion.
- Until the bucket and its access key are configured, rows store the payload
  and headers instead. Readers check the row first and handle `NoSuchKey`.

## Organization model access

Organizations accepting new models inherit the catalog minus `model_deny_list`.
Omit redundant `model_allow_list` copies so catalog changes require no settings
writes. `[]` denies all. Pin current access when enabling `disable_new_models`.
Pinned approvals survive temporary catalog gaps. Derive current denials from
the pin and retain off-catalog denials for switches back to inheritance.
Provider and group policies still apply.

## Client Server State

For React client-side server state, use the existing tRPC and React Query stack rather than custom fetch or cache state.

## Stripe Subscription Schedules

When `subscriptionSchedules.create()` uses `from_subscription`, do not set `metadata` in the create call. Set custom metadata in a subsequent `subscriptionSchedules.update()` call and test both calls.

## Public report caching

**Do not add a Redis cache to the public reports** (`src/lib/public-report.ts`,
`src/lib/public-reports/`, `src/lib/leaderboard-window-usage.ts`) without an
explicit request.

- They are already cached at the Vercel edge (`s-maxage`) and in process
  (`createCachedFetch`). The leaderboard window rows have their own in-process
  cache. Each instance querying the read replica again on a miss is acceptable.
- Sharing the leaderboard window in Redis (#22294) was reverted: every instance
  downloaded a value of over 1 MB on each refresh, which raised Redis bandwidth
  without making the routes noticeably faster.
- The provider race's weekly Redis cache (#17689) was reverted too. It keeps
  finished weeks in process.

If a report is too slow, measure it in production first, then improve its query.

## Database-Backed APIs

For database-backed API work, consult `packages/db/AGENTS.md` for shared PostgreSQL data-contract requirements.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
