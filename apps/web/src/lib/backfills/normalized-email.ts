import { kilocode_users } from '@kilocode/db';
import { normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import type { BackfillBatchResult } from '@/lib/backfills/batch';
import {
  backfillEmailColumnBatch,
  countMissingEmailColumn,
} from '@/lib/backfills/email-column-backfill';
import {
  legacyUnicodeNormalizedEmailCandidates,
  missingNormalizedEmailCandidates,
} from './email-candidates';

export async function countMissingNormalizedEmails(): Promise<number> {
  const [missing, legacy] = await Promise.all([
    countMissingEmailColumn(missingNormalizedEmailCandidates),
    countMissingEmailColumn(legacyUnicodeNormalizedEmailCandidates),
  ]);
  return missing + legacy;
}

export async function backfillNormalizedEmailBatch(
  deadlineAt = Number.POSITIVE_INFINITY
): Promise<BackfillBatchResult> {
  return backfillEmailColumnBatch({
    candidates: [missingNormalizedEmailCandidates, legacyUnicodeNormalizedEmailCandidates],
    targetColumn: kilocode_users.normalized_email,
    deriveValue: normalizeEmail,
    deriveExistingValue: normalizeEmail,
    deadlineAt,
  });
}
