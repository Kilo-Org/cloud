import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { tokenKidLive } from '../account/credential-reads';
import { freshPasskeySql } from '../bff/session-queries';
import type { IdentityStore, UtsDb } from '../db/client';
import { accounts, browserSessions } from '../db/schema';
import { StatementFeedEntriesSchema, type FeedEntry } from '../revocation/entries';
import type { StaffStepUpPurpose } from '../signin/passkey/step-up-purpose';
import type { OrgAuthority } from '../sso-authority/ports';
import { browserSessionLivenessSql } from '../subjects/predicates';
import { originalConnectionLive } from '../subjects/selected-sso';
import { KID_REMOVAL_RECEIPT_MS, type KidRemoval } from './lifecycle';

/**
 * The tombstone floor of an emergency key removal (design 5.7). A verifier may hold a key set for
 * `UTS_SIGNER_KEYS_HOLD_MS` (24 hours) after its read, so the feed must reject the `kid` for at
 * least that long after the removal, plus the head's 5-second future skew: the removal's own
 * `revokeUntil` (last signed token + 10 minutes) alone would let a verifier with a stale key set
 * accept the compromised key again. It counts from the signer's own `removedAt`, so a retry of the
 * same removal computes the same window and nothing moves.
 */
export const KID_REVOCATION_MIN_LIFETIME_MS = KID_REMOVAL_RECEIPT_MS;

export type StaffSession = { accountId: string; stepUpSatisfied: boolean };

/** Read a live, unrevoked staff session and whether it has a fresh, purpose-bound passkey proof. */
export async function readStaffSession(
  store: IdentityStore,
  sessionId: string,
  kid: string,
  sessionSso: OrgAuthority | null,
  expectedPurpose: StaffStepUpPurpose | null
): Promise<StaffSession | null> {
  const [row] = await store.drizzle(db =>
    db
      .select({
        accountId: browserSessions.accountId,
        ssoConnectionId: browserSessions.ssoConnectionId,
        ssoOrganizationId: browserSessions.ssoOrganizationId,
        stepUpSatisfied:
          sql<boolean>`(${freshPasskeySql(browserSessions.handleAmr, browserSessions.handleAuthTime)}
          and (${browserSessions.handleStepUpPurpose} = ${expectedPurpose}) is true) is true`.as(
            'step_up_satisfied'
          ),
      })
      .from(browserSessions)
      .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
      .where(
        and(
          eq(browserSessions.id, sessionId),
          browserSessionLivenessSql({
            status: browserSessions.status,
            idleExpiresAt: browserSessions.idleExpiresAt,
            expiresAt: browserSessions.expiresAt,
            accountId: browserSessions.accountId,
            issuedAt: browserSessions.handleIssuedAt,
          }),
          eq(accounts.status, 'active'),
          ...tokenKidLive(db, kid)
        )
      )
      .limit(1)
  );
  if (row === undefined) return null;
  // The staff session's original WorkOS connection must still be live, as on every other
  // browser-session admission; an unresolved resolution throws for the caller to retry.
  if (
    !originalConnectionLive(sessionSso, {
      connection: row.ssoConnectionId,
      organization: row.ssoOrganizationId,
    })
  )
    return null;
  return row;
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
