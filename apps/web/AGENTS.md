# AGENTS.md

## UI Work

When editing or reviewing UI files in `apps/web` — React components, pages, layouts, or styles (`.tsx`/`.css`) — load the `kilo-design-cloud` skill, synced from `Kilo-Org/kilo-design` into `.agents/skills/`. Never load it for non-UI work.

For `apps/web`, that skill replaces the root `DESIGN.md`. Its `src/tokens.cloud.ts` references are upstream design artifacts tracked by VVV-130, not files expected in this repository; until adoption lands, use the current Cloud semantic tokens and components.

## Web Environment Variables

When a shared web environment variable needs to be added or rotated, add or rotate the secret in Infisical under the service's workload folder and grant the STS workload read. See [DEVELOPMENT.md](../../DEVELOPMENT.md#b-add-or-rotate-a-production-secret). Non-secret configuration may still be set on the Vercel project.

## Webhook events bucket

The webhook events R2 bucket (`R2_WEBHOOK_EVENTS_BUCKET_NAME`) holds the
`{ payload, headers }` of GitHub and GitLab `webhook_events_v2` rows, keyed
`YYYY/MM/DD/<id>.json` by the row's UTC `created_at`. It must have an R2 object
lifecycle rule that deletes objects 60 days after upload. The rule is bucket
configuration in Cloudflare, not repository code, so a deploy does not create
or change it.

- Code never deletes these objects: not on `releaseWebhookEvent`, not on user
  deletion, and not in the `cleanup-webhook-events` cron, which only drops
  partitions. The lifecycle rule is the only deletion, so a deleted user's
  payloads stay in the bucket for up to 60 days after upload.
- `WEBHOOK_EVENTS_RETENTION_DAYS` matches the rule; change both together.
- Until the bucket name and its access key are configured, rows store the
  payload and headers instead, with a warning per event. Readers must check
  the row before R2.
- Readers must handle a missing object (`NoSuchKey`): uploads are best effort
  and objects expire.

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
