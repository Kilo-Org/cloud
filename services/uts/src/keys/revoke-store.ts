import { sql } from 'drizzle-orm';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import { revocations } from '../db/schema';
import { StatementFeedEntriesSchema, type FeedEntry } from '../revocation/entries';
import type { KidRemoval } from './lifecycle';

/**
 * Records one emergency key removal (design 5.7) in the identity store: the `kid` revocation the
 * feed carries, and the audit row that names who asked, in one transaction. A failed write
 * commits nothing, so the route answers a failure rather than a silent success; the signer
 * object has already removed the key, and its `removeKid` answers the same removal again, so the
 * caller can retry safely.
 *
 * An existing live row keeps the later `feed_expires_at`: a repeated removal never shortens the
 * window in which verifiers reject the `kid`, and never moves `revoked_at`.
 */
export async function recordKidRevocation(
  tx: UtsDb,
  input: {
    environment: UtsEnvironment;
    kid: string;
    removal: KidRemoval;
    /** The STS workload that called the route; the audit actor. */
    workload: string;
  }
): Promise<FeedEntry[]> {
  const { rows } = await tx.execute(sql`
    insert into ${revocations} (kind, subject_id, feed_expires_at)
    values ('kid', ${input.kid}, ${new Date(input.removal.revokeUntil).toISOString()}::timestamptz)
    on conflict (kind, subject_id) do update
      set feed_expires_at = greatest(feed_expires_at, excluded.feed_expires_at)
    returning kind, subject_id as id, null as revoked_before,
      floor(extract(epoch from revoked_at) * 1000)::float8 as revoked_at,
      floor(extract(epoch from feed_expires_at) * 1000)::float8 as expires_at
  `);
  await writeAuditEvent(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.kid.revoked',
    classUid: 6003,
    activityId: 4,
    outcome: 'success',
    accountId: null,
    actor: { kind: 'workload', id: input.workload },
    attributes: {
      kid: input.kid,
      signer: input.removal.signer,
      revokeUntil: input.removal.revokeUntil,
      requestingWorkload: input.workload,
    },
  });
  return StatementFeedEntriesSchema.parse(rows);
}
