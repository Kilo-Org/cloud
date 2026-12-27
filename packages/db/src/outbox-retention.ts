import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';

// ----- default policy ------------------------------------------------------

/** Default attempt cap shared by PostgreSQL retry outboxes. */
export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 8;

/** Default stale `sending` claim window shared by PostgreSQL retry outboxes. */
export const DEFAULT_OUTBOX_STALE_SENDING_WINDOW_MS = 5 * 60 * 1000;

/** Default retry backoff constants shared by PostgreSQL retry outboxes. */
export const DEFAULT_OUTBOX_INITIAL_RETRY_BACKOFF_MS = 60 * 1000;
export const DEFAULT_OUTBOX_MAX_RETRY_BACKOFF_MS = 60 * 60 * 1000;

/** Default maximum terminal rows deleted per status in one retention pass. */
export const DEFAULT_OUTBOX_PURGE_LIMIT = 5000;

// ----- shared shapes -------------------------------------------------------

/** The claim token a sender holds after a claim: the row id plus its `claimed_at`. */
export type OutboxClaim = { id: string; claimedAt: string };

export type OutboxRetryPolicy = {
  maxAttempts?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
};

export type OutboxRetryOutcome<TRow extends { status: string }> =
  | { outcome: 'retried'; row: TRow }
  | { outcome: 'failed'; row: TRow };

type FencedOutboxTable = PgTable & {
  id: AnyPgColumn;
  status: AnyPgColumn;
  claimed_at: AnyPgColumn;
};

type RetryableOutboxTable = FencedOutboxTable & {
  attempts: AnyPgColumn;
  next_attempt_at: AnyPgColumn;
  last_error: AnyPgColumn;
};

type TerminalOutboxTable = PgTable & {
  id: AnyPgColumn;
  status: AnyPgColumn;
  created_at: AnyPgColumn;
  delivered_at: AnyPgColumn;
};

type TerminalOutboxPurgeDatabase<TTable extends TerminalOutboxTable> = {
  delete(table: TTable): {
    where(condition: SQL): PromiseLike<{ rowCount: number | null }>;
  };
};

// ----- claim fences and stale windows --------------------------------------

/**
 * The fence shared by claim-fenced row statements: the row, still `sending`, still on the claim
 * token that `claimedAt` names. A late statement from a sender whose claim was reclaimed matches
 * nothing, so it changes no row.
 */
export function outboxClaimFence(table: FencedOutboxTable, claim: OutboxClaim): SQL | undefined {
  return and(
    eq(table.id, claim.id),
    eq(table.status, 'sending'),
    eq(table.claimed_at, claim.claimedAt)
  );
}

/**
 * Matches `sending` claims older than `windowMs` on the database clock that wrote `claimed_at`, so
 * reclaim never depends on a drain host's clock.
 */
export function staleSendingClaimSql(claimedAt: AnyPgColumn, windowMs: number): SQL {
  return sql`${claimedAt} <= now() - (${windowMs} * interval '1 millisecond')`;
}

// ----- retry and terminal update sets --------------------------------------

/** The claim-fenced retry transition: increment attempts, then back off or fail terminally. */
export function outboxRetrySet(
  table: RetryableOutboxTable,
  policy: OutboxRetryPolicy = {},
  lastError: string | null | SQL = null
) {
  const maxAttempts = policy.maxAttempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS;
  const initialBackoffMs = policy.initialBackoffMs ?? DEFAULT_OUTBOX_INITIAL_RETRY_BACKOFF_MS;
  const maxBackoffMs = policy.maxBackoffMs ?? DEFAULT_OUTBOX_MAX_RETRY_BACKOFF_MS;
  return {
    attempts: sql`${table.attempts} + 1`,
    status: sql`case when ${table.attempts} + 1 >= ${maxAttempts} then 'failed' else 'pending' end`,
    next_attempt_at: sql`case
      when ${table.attempts} + 1 >= ${maxAttempts} then null
      else now() + (least(${initialBackoffMs} * pow(2.0, ${table.attempts}::float8), ${maxBackoffMs}) * interval '1 millisecond')
    end`,
    claimed_at: null,
    last_error: lastError,
  };
}

/** The delivered mark: clear the claim and retry clock and stamp `delivered_at`. */
export function outboxDeliveredSet() {
  return {
    status: 'delivered' as const,
    delivered_at: sql`now()`,
    next_attempt_at: null,
    claimed_at: null,
  };
}

/** The forced terminal failure mark: increment attempts and clear the claim and retry clock. */
export function outboxFailedSet(
  table: RetryableOutboxTable,
  lastError: string | null | SQL = null
) {
  return {
    status: 'failed' as const,
    attempts: sql`${table.attempts} + 1`,
    next_attempt_at: null,
    claimed_at: null,
    last_error: lastError,
  };
}

/** Classifies a retry result from the status the update persisted, so outcome matches the row. */
export function outboxRetryOutcome<TRow extends { status: string }>(
  row: TRow
): OutboxRetryOutcome<TRow> {
  return { outcome: row.status === 'failed' ? 'failed' : 'retried', row };
}

// ----- terminal purge ------------------------------------------------------

/**
 * Deletes up to `limit` terminal rows of one `status` older than `retentionDays`, oldest first,
 * and returns how many were deleted. Status predicates stay literal so PostgreSQL can match each
 * table's partial retention indexes under prepared plans.
 */
export async function purgeTerminalOutboxRows<TTable extends TerminalOutboxTable>(
  database: TerminalOutboxPurgeDatabase<TTable>,
  params: {
    table: TTable;
    status: 'delivered' | 'failed';
    retentionDays: number;
    limit: number;
  }
): Promise<number> {
  const { table, status, retentionDays, limit } = params;
  const timestamp = status === 'delivered' ? table.delivered_at : table.created_at;
  const statusPredicate =
    status === 'delivered' ? sql`${table.status} = 'delivered'` : sql`${table.status} = 'failed'`;
  const deleted = await database.delete(table).where(sql`${table.id} IN (
      SELECT ${table.id}
      FROM ${table}
      WHERE ${statusPredicate}
        AND ${timestamp} < now() - make_interval(days => ${retentionDays})
      ORDER BY ${timestamp} ASC
      LIMIT ${limit}
    )`);
  return deleted.rowCount ?? 0;
}

/**
 * Purges both terminal statuses in one retention pass. `failedFirst` preserves tables where an
 * older superseded failed row must not transiently outlive its delivered retry.
 */
export async function purgeTerminalOutboxPair<TTable extends TerminalOutboxTable>(
  database: TerminalOutboxPurgeDatabase<TTable>,
  params: {
    table: TTable;
    deliveredRetentionDays: number;
    failedRetentionDays: number;
    limit: number;
    failedFirst?: boolean;
  }
): Promise<{ deliveredPurged: number; failedPurged: number }> {
  const { table, deliveredRetentionDays, failedRetentionDays, limit, failedFirst } = params;
  if (failedFirst) {
    const failedPurged = await purgeTerminalOutboxRows(database, {
      table,
      status: 'failed',
      retentionDays: failedRetentionDays,
      limit,
    });
    const deliveredPurged = await purgeTerminalOutboxRows(database, {
      table,
      status: 'delivered',
      retentionDays: deliveredRetentionDays,
      limit,
    });
    return { deliveredPurged, failedPurged };
  }
  const deliveredPurged = await purgeTerminalOutboxRows(database, {
    table,
    status: 'delivered',
    retentionDays: deliveredRetentionDays,
    limit,
  });
  const failedPurged = await purgeTerminalOutboxRows(database, {
    table,
    status: 'failed',
    retentionDays: failedRetentionDays,
    limit,
  });
  return { deliveredPurged, failedPurged };
}
