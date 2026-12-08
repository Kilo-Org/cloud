import { UTS_SIGNER_KEYS_HOLD_MS } from '@kilocode/uts-contracts';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { and, eq, gt, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import type { IdentityStore, UtsDb } from '../db/client';
import { browserSessions, revocations } from '../db/schema';
import { StatementFeedEntriesSchema, type FeedEntry } from '../revocation/entries';
import type { KidRemoval } from './lifecycle';

/**
 * The tombstone floor of an emergency key removal (design 5.7). A verifier may hold a key set for
 * `UTS_SIGNER_KEYS_HOLD_MS` (24 hours) after its read, so the feed must reject the `kid` for at
 * least that long after the removal, plus the head's 5-second future skew: the removal's own
 * `revokeUntil` (last signed token + 10 minutes) alone would let a verifier with a stale key set
 * accept the compromised key again. The trade is that the tombstone names the `kid` for a day; a
 * `kid` is public.
 */
export const KID_REVOCATION_MIN_LIFETIME_MS = UTS_SIGNER_KEYS_HOLD_MS + 5_000;

/** A live browser session's step-up, as the removal route needs it. */
export type StaffStepUp = { accountId: string; fresh: boolean };

/**
 * The approving operator's browser session: active, unexpired, and signed in with a passkey
 * within the last 10 minutes (design 5.7, 5.14). The mint enforced the same freshness when it
 * issued the token; this reads it again so a token replayed later cannot remove a key on a stale
 * step-up. `null` when no such session exists.
 */
export async function readStaffStepUp(
  store: IdentityStore,
  sessionId: string
): Promise<StaffStepUp | null> {
  const [row] = await store.drizzle(db =>
    db
      .select({
        accountId: browserSessions.accountId,
        authTime: browserSessions.handleAuthTime,
        amr: browserSessions.handleAmr,
      })
      .from(browserSessions)
      .where(
        and(
          eq(browserSessions.id, sessionId),
          eq(browserSessions.status, 'active'),
          gt(browserSessions.expiresAt, sql`now()`),
          gt(browserSessions.idleExpiresAt, sql`now()`)
        )
      )
      .limit(1)
  );
  if (row === undefined) return null;
  const fresh =
    (row.amr ?? []).includes('passkey') &&
    row.authTime !== null &&
    Date.now() - Date.parse(row.authTime) <= 10 * 60_000;
  return { accountId: row.accountId, fresh };
}

/**
 * Records one emergency key removal (design 5.7) in the identity store: the `kid` revocation the
 * feed carries and the audit row that names the approving operator, in one transaction. A failed
 * write commits nothing, so the route answers a failure rather than a silent success; the signer
 * object has already removed the key, and its `removeKid` answers the same removal again, so the
 * caller can retry safely.
 *
 * The write is idempotent. A repeat inside the existing window changes nothing (`WHERE ... <`),
 * and the caller still gets the live row back to republish it; an existing row only ever moves
 * its `feed_expires_at` later, never its `revoked_at`. The expiry is floored at
 * `KID_REVOCATION_MIN_LIFETIME_MS` so a verifier holding a stale key set cannot accept the key
 * again.
 */
export async function recordKidRevocation(
  tx: UtsDb,
  input: {
    environment: UtsEnvironment;
    kid: string;
    removal: KidRemoval;
    /** The approving staff account: the audit row's subject and actor. */
    accountId: string;
    /** The live browser session that proved that account's step-up. */
    sessionId: string;
  }
): Promise<FeedEntry[]> {
  const expiresAt = Math.max(
    input.removal.revokeUntil,
    Date.now() + KID_REVOCATION_MIN_LIFETIME_MS
  );
  const columns = sql`kind, subject_id as id, null as revoked_before,
    floor(extract(epoch from revoked_at) * 1000)::float8 as revoked_at,
    floor(extract(epoch from feed_expires_at) * 1000)::float8 as expires_at`;
  const written = await tx.execute(sql`
    insert into ${revocations} (kind, subject_id, feed_expires_at)
    values ('kid', ${input.kid}, ${new Date(expiresAt).toISOString()}::timestamptz)
    on conflict (kind, subject_id) do update
      set feed_expires_at = excluded.feed_expires_at
      where ${revocations}.feed_expires_at < excluded.feed_expires_at
    returning ${columns}
  `);
  const rows =
    written.rows.length > 0
      ? written.rows
      : (
          await tx.execute(sql`
            select ${columns} from ${revocations}
            where kind = 'kid' and subject_id = ${input.kid}
          `)
        ).rows;
  await writeAuditEvent(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.kid.revoked',
    classUid: 6003,
    activityId: 4,
    outcome: 'success',
    accountId: input.accountId,
    attributes: {
      kid: input.kid,
      signer: input.removal.signer,
      revokeUntil: input.removal.revokeUntil,
      requestingWorkload: 'web',
      staffSessionId: input.sessionId,
    },
  });
  return StatementFeedEntriesSchema.parse(rows);
}
