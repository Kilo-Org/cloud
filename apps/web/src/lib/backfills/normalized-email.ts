import { kilocode_users } from '@kilocode/db';
import { and, asc, gt, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import {
  BACKFILL_BATCH_SIZE,
  BACKFILL_BATCHES_PER_REQUEST,
  type BackfillBatchResult,
} from '@/lib/backfills/batch';
import {
  backfillEmailColumnBatch,
  countMissingEmailColumn,
} from '@/lib/backfills/email-column-backfill';
import {
  missingNormalizedEmailCandidates,
  nonCanonicalNormalizedEmailCandidates,
  normalizedEmailBackfillCandidates,
} from './email-candidates';

export async function countMissingNormalizedEmails(): Promise<number> {
  return countMissingEmailColumn(normalizedEmailBackfillCandidates);
}

async function backfillCanonicalNormalizedEmailDomains(): Promise<BackfillBatchResult> {
  let totalProcessed = 0;
  let reachedEnd = false;
  let lastId: string | null = null;

  for (let i = 0; i < BACKFILL_BATCHES_PER_REQUEST; i++) {
    const rows = await db
      .select({ id: kilocode_users.id, normalized_email: kilocode_users.normalized_email })
      .from(kilocode_users)
      .where(
        lastId === null
          ? nonCanonicalNormalizedEmailCandidates
          : and(nonCanonicalNormalizedEmailCandidates, gt(kilocode_users.id, lastId))
      )
      .orderBy(asc(kilocode_users.id))
      .limit(BACKFILL_BATCH_SIZE);

    if (rows.length === 0) {
      reachedEnd = true;
      break;
    }

    lastId = rows[rows.length - 1]?.id ?? lastId;

    const updates = rows.flatMap(row => {
      if (row.normalized_email === null) return [];
      const value = normalizeEmail(row.normalized_email);
      return value === row.normalized_email
        ? []
        : [{ id: row.id, source: row.normalized_email, value }];
    });

    if (updates.length > 0) {
      // Matching the stored value that was read skips rows a soft delete anonymized after the select.
      await db.execute(sql`
        UPDATE ${kilocode_users}
        SET ${sql.identifier(kilocode_users.normalized_email.name)} = email_updates.value
        FROM (VALUES ${sql.join(
          updates.map(u => sql`(${u.id}, ${u.source}, ${u.value})`),
          sql`, `
        )}) AS email_updates(id, source, value)
        WHERE ${kilocode_users.id} = email_updates.id
          AND ${kilocode_users.normalized_email} = email_updates.source
          AND ${nonCanonicalNormalizedEmailCandidates}
      `);

      totalProcessed += updates.length;
    }

    if (rows.length < BACKFILL_BATCH_SIZE) {
      reachedEnd = true;
      break;
    }
  }

  return { processed: totalProcessed, remaining: !reachedEnd };
}

export async function backfillNormalizedEmailBatch(): Promise<BackfillBatchResult> {
  const canonical = await backfillCanonicalNormalizedEmailDomains();
  const missing = await backfillEmailColumnBatch({
    candidates: missingNormalizedEmailCandidates,
    targetColumn: kilocode_users.normalized_email,
    deriveValue: normalizeEmail,
  });
  return {
    processed: canonical.processed + missing.processed,
    remaining: canonical.remaining || missing.remaining,
  };
}
