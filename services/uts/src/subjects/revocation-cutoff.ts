import { UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS } from '@kilocode/uts-contracts';
import { eq, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { accounts, revocations } from '../db/schema';

const now = sql`now()`;

const SUBJECT_REVOCATION_MARGIN_MINUTES = 10;

/** Standard subject revocation retention, derived from the bot-token max lifetime. */
export const SUBJECT_REVOCATION_KEEP_MINUTES =
  Math.ceil(UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS / 60) + SUBJECT_REVOCATION_MARGIN_MINUTES;

/** Retention for deleted-account revocations and blocks: 24 hours. */
export const DELETED_ACCOUNT_REVOCATION_KEEP_MINUTES = 24 * 60;

/**
 * Advances a subject's revocation cutoff, keeps its feed entry alive for the given retention
 * window, and mirrors the returned cutoff onto the account row in the same transaction.
 */
export async function writeSubjectRevocationCutoff(
  tx: UtsDb,
  subject: string,
  keepMinutes: number
): Promise<string> {
  const r = revocations;
  // The deferred account fence guard compares every accounts update of this transaction with the
  // final subject row, so a second revocation in the same transaction keeps the first cutoff.
  const {
    rows: [{ cutoff }],
  } = await tx.execute<{ cutoff: string }>(sql`
    INSERT INTO ${r} (kind, subject_id, revoked_before, feed_expires_at)
    VALUES ('subject', ${subject}, clock_timestamp(), now() + make_interval(mins => ${keepMinutes}))
    ON CONFLICT (kind, subject_id) DO UPDATE SET
      revoked_before = CASE WHEN ${r.revokedAt} = now() THEN ${r.revokedBefore}
        ELSE greatest(${r.revokedBefore}, excluded.revoked_before) END,
      revoked_at = now(),
      feed_expires_at = greatest(${r.feedExpiresAt}, excluded.feed_expires_at)
    RETURNING revoked_before::text AS cutoff
  `);
  if (cutoff === undefined) throw new Error('subject revocation upsert returned no cutoff');
  await tx
    .update(accounts)
    .set({ revokedBefore: cutoff, updatedAt: now })
    .where(eq(accounts.id, subject));
  return cutoff;
}
