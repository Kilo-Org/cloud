import { and, eq, exists, sql, type SQL } from 'drizzle-orm';
import { isEnsurableInternalBotAccount } from '@kilocode/uts-contracts';
import type { UtsDb } from '../db/client';
import { accounts, revocations, subjectTombstones } from '../db/schema';

/**
 * Whether a bot account stands revoked. The subject feed row expires and is pruned after
 * 70 minutes, and a subject-wide reset/recovery keeps `accounts.status = 'active'`, so the
 * durable `accounts.revoked_before` cut-off is part of every bot class's check: without it
 * minting and provisioning resume once the feed row is gone.
 */
export function botAccountRevoked(tx: UtsDb, accountId: string, cutOff?: SQL) {
  const feed = exists(
    tx
      .select({ one: sql`1` })
      .from(revocations)
      .where(and(eq(revocations.kind, 'subject'), eq(revocations.subjectId, accountId)))
  );
  const revokedBefore =
    cutOff ??
    exists(
      tx
        .select({ one: sql`1` })
        .from(accounts)
        .where(and(eq(accounts.id, accountId), sql`${accounts.revokedBefore} is not null`))
    );
  if (!isEnsurableInternalBotAccount(accountId)) return sql<boolean>`${feed} or ${revokedBefore}`;
  const tombstone = exists(
    tx
      .select({ subject: subjectTombstones.subject })
      .from(subjectTombstones)
      .where(eq(subjectTombstones.subject, accountId))
  );
  return sql<boolean>`${tombstone} or ${feed} or ${revokedBefore}`;
}
