import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export { auditEvent, auditPrune, auditWatermark } from './audit-tables';

/**
 * `pending`: the row holds the run attempt's slot while the GitHub call runs; `minted`: GitHub
 * handed STS a token; `failed`: the mint returned no token.
 */
export type GithubAppTokenState = 'pending' | 'minted' | 'failed';

/**
 * One row per GitHub App installation-token mint STS started: never the token, the App JWT or the
 * App private key. A row counts against the workload's hourly limit, and its run attempt's under
 * `maxPerRun`, by `created_at` whatever its state; the alarm deletes rows past the hourly window.
 */
export const githubAppToken = sqliteTable(
  'github_app_token',
  {
    slot: integer('slot').primaryKey({ autoIncrement: true }),
    workload: text('workload').notNull(),
    /** The GitHub run the mint belongs to; null for a Vercel deployment, which names no run. */
    runId: text('run_id'),
    runAttempt: text('run_attempt'),
    /** The policy's installation name, then the repositories and permissions as JSON. */
    installation: text('installation').notNull(),
    repositories: text('repositories').notNull(),
    permissions: text('permissions').notNull(),
    state: text('state').$type<GithubAppTokenState>().notNull(),
    createdAt: integer('created_at').notNull(),
    /** `pending`: the mint budget's end; `minted`: GitHub's expiry. */
    expiresAt: integer('expires_at').notNull(),
  },
  table => [
    index('github_app_token_workload_created').on(table.workload, table.createdAt),
    index('github_app_token_run_created').on(table.runId, table.createdAt),
  ]
);
