import { and, asc, count, gt, sql, type SQL } from 'drizzle-orm';
import { kilocode_users } from '@kilocode/db';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  BACKFILL_BATCH_SIZE,
  BACKFILL_BATCHES_PER_REQUEST,
  type BackfillBatchResult,
} from '@/lib/backfills/batch';

type EmailColumnBackfillOptions = {
  candidates: SQL | readonly (SQL | undefined)[] | undefined;
  targetColumn: typeof kilocode_users.normalized_email | typeof kilocode_users.email_domain;
  deriveValue: (email: string) => string | null;
  // Rewrites a filled target value in place, e.g. to canonicalize stored domains.
  deriveExistingValue?: (value: string) => string | null;
  deadlineAt?: number;
};

export async function countMissingEmailColumn(candidates: SQL | undefined): Promise<number> {
  const [result] = await db.select({ count: count() }).from(kilocode_users).where(candidates);
  return result?.count ?? 0;
}

export async function backfillEmailColumnBatch({
  candidates,
  targetColumn,
  deriveValue,
  deriveExistingValue,
  deadlineAt = Number.POSITIVE_INFINITY,
}: EmailColumnBackfillOptions): Promise<BackfillBatchResult> {
  // Each candidate set is queried separately so every set can use its own sparse index
  // instead of OR-ing unrelated predicates into a table scan.
  const candidateSets: (SQL | undefined)[] = Array.isArray(candidates)
    ? [...candidates]
    : [candidates];
  let totalProcessed = 0;
  let reachedEnd = false;
  let candidateIndex = 0;
  let lastId: string | undefined;

  for (let i = 0; i < BACKFILL_BATCHES_PER_REQUEST;) {
    if (Date.now() >= deadlineAt) break;
    if (candidateIndex >= candidateSets.length) {
      reachedEnd = true;
      break;
    }

    const candidates = candidateSets[candidateIndex];
    const rows = await db
      .select({
        id: kilocode_users.id,
        google_user_email: kilocode_users.google_user_email,
        target_value: targetColumn,
      })
      .from(kilocode_users)
      .where(lastId === undefined ? candidates : and(candidates, gt(kilocode_users.id, lastId)))
      .orderBy(asc(kilocode_users.id))
      .limit(BACKFILL_BATCH_SIZE);
    i += 1;

    if (rows.length === 0) {
      candidateIndex += 1;
      lastId = undefined;
      continue;
    }

    if (Date.now() >= deadlineAt) break;

    lastId = rows[rows.length - 1]?.id;

    const updates = rows.flatMap(row => {
      const value =
        row.target_value !== null && deriveExistingValue
          ? deriveExistingValue(row.target_value)
          : deriveValue(row.google_user_email);
      return value === null || value === row.target_value
        ? []
        : [{ id: row.id, google_user_email: row.google_user_email, value }];
    });

    if (updates.length > 0) {
      // Matching the email that was read skips rows a soft delete anonymized after the select.
      await db.execute(sql`
        UPDATE ${kilocode_users}
        SET ${sql.identifier(targetColumn.name)} = email_updates.value
        FROM (VALUES ${sql.join(
          updates.map(u => sql`(${u.id}, ${u.google_user_email}, ${u.value})`),
          sql`, `
        )}) AS email_updates(id, google_user_email, value)
        WHERE ${kilocode_users.id} = email_updates.id
          AND ${kilocode_users.google_user_email} = email_updates.google_user_email
          AND ${candidates}
      `);

      totalProcessed += updates.length;
    }

    if (rows.length < BACKFILL_BATCH_SIZE) {
      candidateIndex += 1;
      lastId = undefined;
    }
  }

  if (candidateIndex >= candidateSets.length) reachedEnd = true;
  return { processed: totalProcessed, remaining: !reachedEnd };
}
