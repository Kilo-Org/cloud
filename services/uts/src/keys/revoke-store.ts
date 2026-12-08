import { UTS_SIGNER_KEYS_HOLD_MS } from '@kilocode/uts-contracts';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { and, eq, notExists, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import { subjectNotRevoked } from '../bff/session-queries';
import type { IdentityStore, UtsDb } from '../db/client';
import { accounts, browserSessions, revocations } from '../db/schema';
import { StatementFeedEntriesSchema, type FeedEntry } from '../revocation/entries';
import type { KidRemoval } from './lifecycle';

/**
 * The tombstone floor of an emergency key removal (design 5.7). A verifier may hold a key set for
 * `UTS_SIGNER_KEYS_HOLD_MS` (24 hours) after its read, so the feed must reject the `kid` for at
 * least that long after the removal, plus the head's 5-second future skew: the removal's own
 * `revokeUntil` (last signed token + 10 minutes) alone would let a verifier with a stale key set
 * accept the compromised key again. It counts from the signer's own `removedAt`, so a retry of the
 * same removal computes the same window and nothing moves.
 */
export const KID_REVOCATION_MIN_LIFETIME_MS = UTS_SIGNER_KEYS_HOLD_MS + 5_000;

/** A live browser session's step-up, as the removal route needs it. */
export type StaffStepUp = { accountId: string };

/**
 * The approving operator's browser session, read like `liveWebSession`: by its id, active and
 * unexpired, its account active and not revoked since the handle was issued, signed in with a
 * passkey within the last 10 minutes (design 5.7, 5.14). The key that signed the operator's own
 * token must not be revoked either: a compromised signing key cannot authorize removing another.
 * `null` when no session satisfies every check.
 */
export async function readStaffStepUp(
  store: IdentityStore,
  sessionId: string,
  kid: string
): Promise<StaffStepUp | null> {
  const [row] = await store.drizzle(db =>
    db
      .select({ accountId: browserSessions.accountId })
      .from(browserSessions)
      .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
      .where(
        and(
          eq(browserSessions.id, sessionId),
          eq(browserSessions.status, 'active'),
          sql`${browserSessions.idleExpiresAt} > now()`,
          sql`${browserSessions.expiresAt} > now()`,
          eq(accounts.status, 'active'),
          sql`${browserSessions.handleAmr} @> array['passkey']::uts.auth_method[]`,
          sql`${browserSessions.handleAuthTime} > now() - interval '10 minutes'`,
          subjectNotRevoked(db, browserSessions.accountId, browserSessions.handleIssuedAt),
          notExists(
            db
              .select({ id: revocations.id })
              .from(revocations)
              .where(and(eq(revocations.kind, 'kid'), eq(revocations.subjectId, kid)))
          )
        )
      )
      .limit(1)
  );
  return row === undefined ? null : { accountId: row.accountId };
}

/**
 * Records one emergency key removal (design 5.7): inserts or extends the `kid` revocation entry
 * and writes the audit row that names the approving operator and staff session, in the caller's
 * one transaction. The write is idempotent: a repeat inside the existing window changes nothing
 * and still returns the live row, and the expiry is floored at `KID_REVOCATION_MIN_LIFETIME_MS`
 * after `removedAt`.
 *
 * This must run on the operator connection (`IDENTITY_STORE_OPERATOR`, login `uts_owner`): the
 * trigger `uts.revocations_guard_operator_key` (0028) refuses every `kid` write from any other
 * role with SQLSTATE 42501, the app login included — deliberately, because `uts_app` can write
 * `browser_sessions` and must never be able to manufacture its own operator evidence. There is
 * no definer-routine shortcut around that guard; the route fails closed while the operator
 * binding is unprovisioned instead.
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
  if (input.accountId.length < 1 || input.accountId.length > 255) {
    throw new Error('an operator account is required');
  }
  const expiresAt = Math.max(
    input.removal.revokeUntil,
    input.removal.removedAt + KID_REVOCATION_MIN_LIFETIME_MS
  );
  // A repeat inside the window changes nothing; the select below still returns the live row.
  await tx.execute(sql`
    INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
    VALUES ('kid', ${input.kid}, ${new Date(expiresAt).toISOString()}::timestamptz)
    ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO UPDATE
      SET feed_expires_at = excluded.feed_expires_at
      WHERE uts.revocations.feed_expires_at < excluded.feed_expires_at
  `);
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
  const { rows } = await tx.execute(sql`
    SELECT 'kid'::text AS kind,
           subject_id AS id,
           revoked_before,
           floor(extract(epoch FROM revoked_at) * 1000)::double precision AS revoked_at,
           floor(extract(epoch FROM feed_expires_at) * 1000)::double precision AS expires_at
      FROM uts.revocations
     WHERE kind = 'kid' AND subject_id = ${input.kid}
  `);
  return StatementFeedEntriesSchema.parse(rows);
}
