import { and, eq, exists, sql } from 'drizzle-orm';
import { isEnsurableInternalBotAccount } from '@kilocode/uts-contracts';
import type { UtsDb } from '../db/client';
import { revocations, subjectTombstones } from '../db/schema';

export function botAccountRevoked(tx: UtsDb, accountId: string) {
  const feed = exists(
    tx
      .select({ one: sql`1` })
      .from(revocations)
      .where(and(eq(revocations.kind, 'subject'), eq(revocations.subjectId, accountId)))
  );
  if (!isEnsurableInternalBotAccount(accountId)) return sql<boolean>`${feed}`;
  const tombstone = exists(
    tx
      .select({ subject: subjectTombstones.subject })
      .from(subjectTombstones)
      .where(eq(subjectTombstones.subject, accountId))
  );
  return sql<boolean>`${tombstone} or ${feed}`;
}
