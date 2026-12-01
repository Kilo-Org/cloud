import { and, isNull, sql } from 'drizzle-orm';
import { kilocode_users, organizations } from '@kilocode/db';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { BACKFILL_BATCH_SIZE, type BackfillBatchResult } from '@/lib/backfills/batch';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** A statement is not started with less budget left than this. */
const MIN_STATEMENT_BUDGET_MS = 1_000;
/** The largest `statement_timeout` PostgreSQL accepts. */
const MAX_STATEMENT_TIMEOUT_MS = 2_147_483_647;
const QUERY_CANCELED = '57014';

/**
 * Runs `query` in a transaction whose `statement_timeout` is the budget left before
 * `deadlineAt`, so no statement outlives the deadline. Returns `undefined` when the budget is
 * spent or the timeout cancels the statement; a cancelled batch rolls back.
 */
async function withinBudget<T>(
  deadlineAt: number,
  query: (tx: Transaction) => Promise<T>
): Promise<T | undefined> {
  const budgetMs = Math.min(Math.floor(deadlineAt - Date.now()), MAX_STATEMENT_TIMEOUT_MS);
  if (budgetMs < MIN_STATEMENT_BUDGET_MS) return undefined;
  try {
    return await db.transaction(async tx => {
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${budgetMs}`));
      return query(tx);
    });
  } catch (error) {
    if (getPostgresErrorCode(error) === QUERY_CANCELED) return undefined;
    throw error;
  }
}

/**
 * Runs batches until one comes back short or `deadlineAt` passes. A short batch does not prove
 * completion, because rows that live traffic held were skipped, so it then checks for a missing
 * row, and reports work as remaining when there is no budget left to check.
 */
async function backfillUntilDeadline(params: {
  deadlineAt: number;
  runBatch: (tx: Transaction) => Promise<number>;
  hasMissing: (tx: Transaction) => Promise<boolean>;
}): Promise<BackfillBatchResult> {
  let processed = 0;
  for (;;) {
    const updated = await withinBudget(params.deadlineAt, params.runBatch);
    if (updated === undefined) return { processed, remaining: true };
    processed += updated;
    if (updated < BACKFILL_BATCH_SIZE) break;
  }
  const missing = await withinBudget(params.deadlineAt, params.hasMissing);
  return { processed, remaining: missing ?? true };
}

// Each batch fills null numeric ids from the column default. Ordering candidates by the numeric
// id makes PostgreSQL read them from the column's unique index, where the `IS NULL` entries sort
// together, and `= ANY(ARRAY(...))` makes the update look the locked candidates up by primary
// key. With `IN (subquery)` instead, PostgreSQL plans a hash semi-join that scans the whole table
// on every batch. `SKIP LOCKED` keeps a batch from waiting behind live traffic, and `updated_at`
// is kept so the backfill is not mistaken for a user or organization change.

const userMissing = isNull(kilocode_users.user_numeric_id);

export function backfillUserNumericIdBatch(params: {
  deadlineAt: number;
}): Promise<BackfillBatchResult> {
  return backfillUntilDeadline({
    deadlineAt: params.deadlineAt,
    runBatch: async tx => {
      const candidates = tx
        .select({ id: kilocode_users.id })
        .from(kilocode_users)
        .where(userMissing)
        .orderBy(kilocode_users.user_numeric_id)
        .limit(BACKFILL_BATCH_SIZE)
        .for('update', { skipLocked: true });
      const updated = await tx
        .update(kilocode_users)
        .set({
          user_numeric_id: sql`DEFAULT`,
          updated_at: sql`${kilocode_users.updated_at}`,
        })
        .where(and(sql`${kilocode_users.id} = ANY(ARRAY(${candidates}))`, userMissing))
        .returning({ id: kilocode_users.id });
      return updated.length;
    },
    hasMissing: async tx =>
      (
        await tx
          .select({ id: kilocode_users.id })
          .from(kilocode_users)
          .where(userMissing)
          .orderBy(kilocode_users.user_numeric_id)
          .limit(1)
      ).length > 0,
  });
}

const organizationMissing = isNull(organizations.organization_numeric_id);

export function backfillOrganizationNumericIdBatch(params: {
  deadlineAt: number;
}): Promise<BackfillBatchResult> {
  return backfillUntilDeadline({
    deadlineAt: params.deadlineAt,
    runBatch: async tx => {
      const candidates = tx
        .select({ id: organizations.id })
        .from(organizations)
        .where(organizationMissing)
        .orderBy(organizations.organization_numeric_id)
        .limit(BACKFILL_BATCH_SIZE)
        .for('update', { skipLocked: true });
      const updated = await tx
        .update(organizations)
        .set({
          organization_numeric_id: sql`DEFAULT`,
          updated_at: sql`${organizations.updated_at}`,
        })
        .where(and(sql`${organizations.id} = ANY(ARRAY(${candidates}))`, organizationMissing))
        .returning({ id: organizations.id });
      return updated.length;
    },
    hasMissing: async tx =>
      (
        await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(organizationMissing)
          .orderBy(organizations.organization_numeric_id)
          .limit(1)
      ).length > 0,
  });
}
