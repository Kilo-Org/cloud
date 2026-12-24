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
  // One round trip, but each count keeps its own WHERE predicate so the planner can use the
  // matching sparse partial index on kilocode_users instead of scanning the whole table.
  const { rows } = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM ${kilocode_users} WHERE ${normalizedEmailBackfillCandidates}) AS normalized_email,
      (SELECT count(*)::int FROM ${kilocode_users} WHERE ${emailDomainBackfillCandidates}) AS email_domain,
      (SELECT count(*)::int FROM ${kilocode_users} WHERE ${blockedAtBackfillCandidates}) AS blocked_at,
      (SELECT count(*)::int FROM ${kilocode_users} WHERE ${blockedUserPepperBackfillCandidates}) AS blocked_user_pepper,
      (SELECT count(*)::int FROM ${kilocode_users} WHERE ${safetyIdentifierBackfillCandidates}) AS safety_identifiers
  `);
  const row = rows[0];

  return {
    'normalized-email': Number(row?.normalized_email ?? 0),
    'email-domain': Number(row?.email_domain ?? 0),
    'blocked-at': Number(row?.blocked_at ?? 0),
    'blocked-user-pepper': Number(row?.blocked_user_pepper ?? 0),
    'safety-identifiers': Number(row?.safety_identifiers ?? 0),
  };
}
