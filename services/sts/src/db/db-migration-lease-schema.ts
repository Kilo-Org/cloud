import type { DbMigrationLeaseTarget } from '@kilocode/sts-contracts';
import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { DbMigrationLeaseDropCause } from '../audit/events';

export { auditEvent, auditPrune, auditWatermark } from './audit-tables';

/**
 * `pending`: a lease creation holds its slot while Postgres runs `create_lease`; `active`: the
 * ephemeral login was handed to the caller; `dropped`: Postgres confirmed the login is dropped (or
 * already gone); `failed`: creation handed nothing to the caller (if a login may exist, `dropCause`
 * is set so the alarm drops it); `unconfirmed`: the alarm stopped retrying a drop 24 hours past
 * expiry and a person must inspect `pg_roles`.
 */
export type DbMigrationLeaseState = 'pending' | 'active' | 'dropped' | 'failed' | 'unconfirmed';

/**
 * One row per CI database migration lease STS started: never a password, verifier, or connection
 * URL. An issued lease (or an unexpired in-flight `pending` creation) counts against its
 * workload's hourly limit and its GitHub run attempt's per-run limit by `created_at`; `failed`
 * attempts (and expired `pending` rows) do not count toward issued limits and are instead bounded
 * by separate per-run and hourly failure caps (`failure_limit`). Active limits count unexpired
 * `pending` and `active` rows. The alarm drops active leases past `expires_at`, retries owed drops,
 * and deletes rows a day after they ended.
 */
export const dbMigrationLease = sqliteTable(
  'db_migration_lease',
  {
    slot: integer('slot').primaryKey({ autoIncrement: true }),
    leaseId: text('lease_id').notNull().unique(),
    workload: text('workload').notNull(),
    /** The caller's audit fields (`DbMigrationLeaseAuditCaller` as JSON), for alarm events. */
    caller: text('caller').notNull(),
    runId: text('run_id').notNull(),
    runAttempt: text('run_attempt'),
    target: text('target').$type<DbMigrationLeaseTarget>().notNull(),
    roleName: text('role_name').notNull(),
    state: text('state').$type<DbMigrationLeaseState>().notNull(),
    createdAt: integer('created_at').notNull(),
    /** `pending`: when the creation budget ends; `active`: the role's `VALID UNTIL`. */
    expiresAt: integer('expires_at').notNull(),
    /** When the lease was dropped, marked unconfirmed, or failed without creating a role. */
    endedAt: integer('ended_at'),
    /** Set while a drop is owed (caller revoke, expiry, or aborted hand-over). */
    dropCause: text('drop_cause').$type<DbMigrationLeaseDropCause>(),
    /** Earliest epoch milliseconds when the alarm may retry an owed drop. */
    dropRetryAt: integer('drop_retry_at'),
    /** Failed drop attempts so far; each doubles the backoff up to the cap. */
    dropAttempts: integer('drop_attempts').notNull().default(0),
    /** True once a `drop_failed` audit event was written for this lease's owed drop. */
    dropFailureAudited: integer('drop_failure_audited', { mode: 'boolean' })
      .notNull()
      .default(false),
    /**
     * JSON audit details (`result`, `caller`, `cause`) of a drop Postgres confirmed whose audit
     * row could not commit; cleared atomically with the row state when the audit row commits.
     */
    pendingDrop: text('pending_drop'),
  },
  table => [
    index('db_migration_lease_workload_created').on(table.workload, table.createdAt),
    index('db_migration_lease_run_created').on(table.workload, table.runId, table.createdAt),
    index('db_migration_lease_state_expires').on(table.state, table.expiresAt, table.dropCause),
    index('db_migration_lease_drop_retry')
      .on(table.dropRetryAt, table.slot)
      .where(sql`${table.dropCause} IS NOT NULL`),
    index('db_migration_lease_pending_drop_retry')
      .on(table.dropRetryAt, table.slot)
      .where(sql`${table.pendingDrop} IS NOT NULL`),
    index('db_migration_lease_prune')
      .on(table.endedAt, table.leaseId)
      .where(sql`${table.dropCause} IS NULL AND ${table.endedAt} IS NOT NULL`),
  ]
);
