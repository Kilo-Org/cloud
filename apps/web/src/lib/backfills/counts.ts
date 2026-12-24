import { sql } from 'drizzle-orm';
import { kilocode_users } from '@kilocode/db';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { blockedAtBackfillCandidates } from '@/lib/backfills/blocked-at';
import { blockedUserPepperBackfillCandidates } from '@/lib/backfills/blocked-user-pepper';
import {
  emailDomainBackfillCandidates,
  normalizedEmailBackfillCandidates,
} from '@/lib/backfills/email-candidates';
import { safetyIdentifierBackfillCandidates } from '@/lib/backfills/safety-identifiers';

export const MISSING_BACKFILL_JOBS = [
  'normalized-email',
  'email-domain',
  'blocked-at',
  'blocked-user-pepper',
  'safety-identifiers',
] as const;

export type MissingBackfillJob = (typeof MISSING_BACKFILL_JOBS)[number];

export type MissingBackfillCounts = Record<MissingBackfillJob, number>;

export async function countMissingUserBackfills(): Promise<MissingBackfillCounts> {
  const [result] = await db
    .select({
      normalizedEmail:
        sql<number>`count(*) filter (where ${normalizedEmailBackfillCandidates})`.mapWith(Number),
      emailDomain: sql<number>`count(*) filter (where ${emailDomainBackfillCandidates})`.mapWith(
        Number
      ),
      blockedAt: sql<number>`count(*) filter (where ${blockedAtBackfillCandidates})`.mapWith(
        Number
      ),
      blockedUserPepper:
        sql<number>`count(*) filter (where ${blockedUserPepperBackfillCandidates})`.mapWith(Number),
      safetyIdentifiers:
        sql<number>`count(*) filter (where ${safetyIdentifierBackfillCandidates})`.mapWith(Number),
    })
    .from(kilocode_users);

  return {
    'normalized-email': result?.normalizedEmail ?? 0,
    'email-domain': result?.emailDomain ?? 0,
    'blocked-at': result?.blockedAt ?? 0,
    'blocked-user-pepper': result?.blockedUserPepper ?? 0,
    'safety-identifiers': result?.safetyIdentifiers ?? 0,
  };
}
