import { UTS_SIGNER_KEYS_HOLD_MS } from '@kilocode/uts-contracts';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { and, eq, notExists, sql } from 'drizzle-orm';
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
 * Records one emergency key removal (design 5.7) through `uts.revoke_signing_key` (0048), the
 * `uts_owner`-owned definer routine that inserts or extends the `kid` entry and writes the audit
 * row naming the approving operator and staff session in one statement. The write is idempotent:
 * a repeat inside the existing window changes nothing and still returns the live row, and the
 * expiry is floored at `KID_REVOCATION_MIN_LIFETIME_MS` after `removedAt`.
 *
 * This must run on the operator connection (`IDENTITY_STORE_OPERATOR`, logins
 * `uts_kid_revoker_a`/`_b` inheriting the `uts_kid_revoker` capability role — never `uts_owner`,
 * which is NOLOGIN). That role holds EXECUTE on this one routine and no table privilege at all;
 * every other role, the app login included, is refused with SQLSTATE 42501, and 0028's
 * `revocations_guard_operator_key` trigger still refuses every direct `kid` write. The route
 * fails closed while the operator binding is unprovisioned instead of falling back.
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
    input.removal.removedAt + KID_REVOCATION_MIN_LIFETIME_MS
  );
  const { rows } = await tx.execute(sql`
    select kind, id, revoked_before, revoked_at, expires_at
    from uts.revoke_signing_key(
      ${input.environment},
      ${input.kid},
      ${new Date(expiresAt).toISOString()}::timestamptz,
      ${input.accountId},
      ${input.removal.signer},
      ${input.removal.revokeUntil}::double precision,
      ${input.sessionId}
    )
  `);
  return StatementFeedEntriesSchema.parse(rows);
}
