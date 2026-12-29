import { kilocode_users } from '@kilocode/db';
import { normalizeEmail, normalizeEmailVariants } from '@kilocode/web-shared/lib/email-address';
import type { BackfillBatchResult } from '@/lib/backfills/batch';
import {
  backfillEmailColumnBatch,
  countMissingEmailColumn,
} from '@/lib/backfills/email-column-backfill';
import { normalizedEmailBackfillCandidates } from './email-candidates';

export async function countMissingNormalizedEmails(): Promise<number> {
  return countMissingEmailColumn(normalizedEmailBackfillCandidates);
}

export async function backfillNormalizedEmailBatch(
  deadlineAt = Number.POSITIVE_INFINITY
): Promise<BackfillBatchResult> {
  return backfillEmailColumnBatch({
    candidates: normalizedEmailBackfillCandidates,
    targetColumn: kilocode_users.normalized_email,
    deriveValue: row => {
      if (row.normalized_email === null) return normalizeEmail(row.google_user_email);
      const variants = normalizeEmailVariants(row.google_user_email);
      return variants.includes(row.normalized_email.toLowerCase())
        ? normalizeEmail(row.google_user_email)
        : normalizeEmail(row.normalized_email);
    },
    deadlineAt,
  });
}
