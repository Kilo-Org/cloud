import { and, eq, exists, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { revocations, subjectTombstones } from '../db/schema';

export function botAccountRevoked(tx: UtsDb, accountId: string) {
  const ensurable =
    /^bot-ci-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(accountId) ||
    accountId === 'bot-internal-benchmark' ||
    accountId === 'bot-internal-bouncer-watch';
  const feed = exists(
    tx
      .select({ one: sql`1` })
      .from(revocations)
      .where(and(eq(revocations.kind, 'subject'), eq(revocations.subjectId, accountId)))
  );
  if (!ensurable) return sql<boolean>`${feed}`;
  const tombstone = exists(
    tx
      .select({ subject: subjectTombstones.subject })
      .from(subjectTombstones)
      .where(eq(subjectTombstones.subject, accountId))
  );
  return sql<boolean>`${tombstone} or ${feed}`;
}
