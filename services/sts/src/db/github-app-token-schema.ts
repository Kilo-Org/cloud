import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export { auditEvent, auditPrune, auditWatermark } from './audit-tables';

/**
 * `pending`: the row holds the run attempt's slot while the GitHub call runs; `minted`: GitHub
 * handed STS a token; `failed`: the mint returned no token.
 */
export type GithubAppTokenState = 'pending' | 'minted' | 'failed';

/**
 * One row per GitHub App installation-token mint STS started: never the plaintext token, the App
 * JWT or the App private key (revocation keeps only the AES-GCM sealed token). A row counts against
 * the workload's hourly limit, and its run attempt's under `maxPerRun`, by `created_at` whatever
 * its state; the alarm deletes rows past the hourly window once no sealed token remains.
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
    /**
     * The minting policy's identity digest, so narrowing `policy.identity` revokes the token. Null
     * for a row minted before this column existed, or for a failed slot; a live null digest fails
     * closed and is revoked on the next sweep.
     */
    policyIdentityDigest: text('policy_identity_digest'),
    /**
     * The AES-GCM sealed installation token (JSON `{iv, ciphertext}`) while revocation is owed;
     * null once the token expired or was confirmed revoked. Never the plaintext token.
     */
    sealedToken: text('sealed_token'),
  },
  table => [
    index('github_app_token_workload_created').on(table.workload, table.createdAt),
    index('github_app_token_run_created').on(table.runId, table.createdAt),
    index('github_app_token_created_at')
      .on(table.createdAt)
      .where(sql`${table.sealedToken} IS NULL`),
  ]
);
