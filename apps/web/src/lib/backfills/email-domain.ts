import { kilocode_users } from '@kilocode/db';
import { extractEmailDomain } from '@/lib/email-domain';
import type { BackfillBatchResult } from '@/lib/backfills/batch';
import {
  backfillEmailColumnBatch,
  countMissingEmailColumn,
} from '@/lib/backfills/email-column-backfill';
import { emailDomainBackfillCandidates } from './email-candidates';

export async function countMissingEmailDomains(): Promise<number> {
  return countMissingEmailColumn(emailDomainBackfillCandidates);
}

export async function backfillEmailDomainBatch(
  deadlineAt = Number.POSITIVE_INFINITY
): Promise<BackfillBatchResult> {
  return backfillEmailColumnBatch({
    candidates: emailDomainBackfillCandidates,
    targetColumn: kilocode_users.email_domain,
    deriveValue: row => extractEmailDomain(row.google_user_email),
    deadlineAt,
  });
}
