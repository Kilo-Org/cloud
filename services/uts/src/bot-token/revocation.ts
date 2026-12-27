import { and, eq, exists, sql, type SQL } from 'drizzle-orm';
import { isEnsurableInternalBotAccount } from '@kilocode/uts-contracts';
import type { UtsDb } from '../db/client';
import { accounts, revocations } from '../db/schema';
import { serviceAccountRevokingTombstone } from '../subjects/service-account';

/**
 * Whether a bot account stands revoked. A subject revocation feed row normally expires and
 * is pruned after 70 minutes, while `account_deleted` retains its revocation/block data for
 * 24 hours. A subject-wide reset/recovery keeps `accounts.status = 'active'`, so the durable
 * `accounts.revoked_before` cut-off is part of every bot class's check: without it minting
 * and provisioning resume once the feed row is gone. Ensurable/recreatable internal bot
 * accounts also check the revoking `subject_tombstones` predicate, because account deletion
 * removes the `accounts` row and re-provisioning must never recreate or re-mint a deleted
 * bot. Non-revoking tombstones are ignored, and a strictly newer `unblock` supersedes an
 * `access_block` tombstone without undoing a deletion or reset.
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
  const tombstone = serviceAccountRevokingTombstone(accountId);
  return sql<boolean>`${tombstone} or ${feed} or ${revokedBefore}`;
}
