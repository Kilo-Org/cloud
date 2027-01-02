import { sql, type SQL } from 'drizzle-orm';
import { kilocode_users } from '@kilocode/db';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { blockedAtBackfillCandidates } from '@/lib/backfills/blocked-at';
import { blockedUserPepperBackfillCandidates } from '@/lib/backfills/blocked-user-pepper';
import {
  emailDomainBackfillCandidates,
  legacyUnicodeNormalizedEmailCandidates,
  missingNormalizedEmailCandidates,
  normalizedEmailBackfillCandidates,
} from '@/lib/backfills/email-candidates';
import {
  BACKFILL_MANIFEST,
  MISSING_BACKFILL_JOBS,
  type MissingBackfillCounts,
  type MissingBackfillJob,
} from '@/lib/backfills/manifest';
import { safetyIdentifierBackfillCandidates } from '@/lib/backfills/safety-identifiers';

export { MISSING_BACKFILL_JOBS, type MissingBackfillCounts, type MissingBackfillJob };

// Exhaustive: adding a missing-count job to the manifest fails compilation until its predicate
// is registered here.
const missingBackfillPredicates: Record<MissingBackfillJob, SQL | undefined> = {
  'normalized-email': normalizedEmailBackfillCandidates,
  'email-domain': emailDomainBackfillCandidates,
  'blocked-at': blockedAtBackfillCandidates,
  'blocked-user-pepper': blockedUserPepperBackfillCandidates,
  'safety-identifiers': safetyIdentifierBackfillCandidates,
};

export async function countMissingUserBackfills(): Promise<MissingBackfillCounts> {
  // One round trip, but each count keeps its own WHERE predicate so the planner can use the
  // matching sparse partial index on kilocode_users instead of scanning the whole table.
  const counts = MISSING_BACKFILL_JOBS.map(job => {
    if (job === 'normalized-email') {
      return sql`((SELECT count(*)::int FROM ${kilocode_users} WHERE ${missingNormalizedEmailCandidates}) + (SELECT count(*)::int FROM ${kilocode_users} WHERE ${legacyUnicodeNormalizedEmailCandidates})) AS ${sql.raw(BACKFILL_MANIFEST[job].scheduledName)}`;
    }
    return sql`(SELECT count(*)::int FROM ${kilocode_users} WHERE ${missingBackfillPredicates[job]}) AS ${sql.raw(BACKFILL_MANIFEST[job].scheduledName)}`;
  });
  const { rows } = await readDb.execute(sql`SELECT ${sql.join(counts, sql`, `)}`);
  const row = rows[0] as Record<string, unknown> | undefined;
  const result = {} as MissingBackfillCounts;

  for (const job of MISSING_BACKFILL_JOBS) {
    result[job] = Number(row?.[BACKFILL_MANIFEST[job].scheduledName] ?? 0);
  }

  return result;
}
