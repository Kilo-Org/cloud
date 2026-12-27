import { and, eq, gt, sql, type SQL } from 'drizzle-orm';
import type { SECRET_CRUD_APPROVAL_ACTIONS } from '@kilocode/sts-contracts/service-names';
import type { UtsDb } from '../db/client';
import { secretCrudConfirmations, webauthnChallenges } from '../db/schema';
import { bytes, col } from './identity-settlement';
import {
  createStepUpChallengeForSession,
  liveBrowserSession,
  spendStepUpAssertion,
} from './passkey/store';
import type { OrgAuthority } from '../sso-authority/ports';
import type { PasskeyDescriptor, PasskeyUse } from './store';

/**
 * The secret-CRUD approval confirmations (STS Step 14): one row per operator decision.
 * The row is created by the UTS-origin confirmation page's start call, bound to the live
 * browser session that created it; the WebAuthn step-up ceremony's completion marks it
 * `confirmed` and stores only the confirmation code's hash. The browser-session mint
 * consumes it exactly once and takes the signed `decision_binding` from this row alone.
 */

export type SecretCrudConfirmationInput = {
  sessionTokenHash: Uint8Array;
  action: (typeof SECRET_CRUD_APPROVAL_ACTIONS)[number];
  requestId: string;
  nonce: string;
  target: string;
  challengeHash: Uint8Array;
  rpId: string;
  deviceBoundOnly?: true;
};

export type CreateConfirmationResult =
  | { outcome: 'created'; passkeys: PasskeyDescriptor[] }
  | { outcome: 'no_session' | 'no_passkey' | 'hardware_passkey_required' };

export async function createSecretCrudConfirmation(
  tx: UtsDb,
  input: SecretCrudConfirmationInput,
  sessionSso?: OrgAuthority | null
): Promise<CreateConfirmationResult> {
  const live = await liveBrowserSession(tx, input.sessionTokenHash, sessionSso);
  // Only a BFF-backed browser session can redeem a confirmation code (the mint reads the
  // session by its handle). A UTS-only session without a handle is refused as `no_session`,
  // before the challenge is written, superseding the session's pending ones, or touching it.
  if (!live || !live.hasHandle) return { outcome: 'no_session' };
  const challenge = await createStepUpChallengeForSession(tx, live, {
    challengeHash: input.challengeHash,
    rpId: input.rpId,
    ...(input.deviceBoundOnly === true ? { deviceBoundOnly: true as const } : {}),
  });
  if (challenge.outcome !== 'created') return { outcome: challenge.outcome };
  // Only the app-owned columns: `id`, `status` and `created_at` keep their defaults, and
  // no statement may name them or `consumed_at` — the app role holds INSERT on exactly
  // these eight columns (0050), and a builder insert naming the defaulted rest fails 42501.
  const c = secretCrudConfirmations;
  await tx.execute(sql`
    insert into ${c} (${col(c.accountId)}, ${col(c.browserSessionId)}, ${col(c.action)},
      ${col(c.requestId)}, ${col(c.nonce)}, ${col(c.target)}, ${col(c.challengeHash)},
      ${col(c.expiresAt)})
    select ${live.accountId}, ${live.id}, ${input.action}, ${input.requestId},
      ${input.nonce}, ${input.target}, ${bytes(input.challengeHash)}, w.expires_at
    from ${webauthnChallenges} as w
    where w.challenge_hash = ${bytes(input.challengeHash)}
  `);
  return { outcome: 'created', passkeys: challenge.passkeys };
}

/** The pending confirmation a lookup names, backed by its live canonical step-up challenge. */
function pendingConfirmationWhere(
  live: { id: string; accountId: string },
  challengeHash: Uint8Array
): SQL | undefined {
  const hash = bytes(challengeHash);
  return and(
    eq(secretCrudConfirmations.challengeHash, hash),
    eq(secretCrudConfirmations.browserSessionId, live.id),
    eq(secretCrudConfirmations.accountId, live.accountId),
    eq(secretCrudConfirmations.status, 'pending'),
    gt(secretCrudConfirmations.expiresAt, sql`now()`),
    sql`exists (
      select 1 from ${webauthnChallenges} as w
      where w.challenge_hash = ${hash}
        and w.ceremony = 'step_up'
        and w.status = 'issued'
        and w.account_id = ${live.accountId}
        and w.browser_session_id = ${live.id}
        and w.expires_at > now()
    )`
  );
}

export type CompleteConfirmationResult =
  | { outcome: 'confirmed' }
  | { outcome: 'no_session' | 'challenge_used' | 'counter_conflict' };

/**
 * Spends the confirmation's verified WebAuthn assertion and marks the confirmation confirmed,
 * storing only the confirmation code's hash. The proof stays this confirmation's own: it is not a
 * gate step-up and never moves the session handle's freshness. The redemption mint takes the
 * token's `auth_time` from the spent challenge.
 */
export async function completeSecretCrudConfirmation(
  tx: UtsDb,
  input: PasskeyUse & { sessionTokenHash: Uint8Array; codeHash: Uint8Array },
  sessionSso?: OrgAuthority | null
): Promise<CompleteConfirmationResult> {
  const live = await liveBrowserSession(tx, input.sessionTokenHash, sessionSso);
  if (!live || !live.hasHandle) return { outcome: 'no_session' };
  const pending = pendingConfirmationWhere(live, input.challengeHash);
  // Lock the pending confirmation first, so an expired or spent one never spends the challenge.
  const [held] = await tx
    .select({ id: secretCrudConfirmations.id })
    .from(secretCrudConfirmations)
    .where(pending)
    .for('update');
  if (!held) return { outcome: 'challenge_used' };
  const spent = await spendStepUpAssertion(tx, input, live);
  if (spent !== 'spent') return { outcome: spent };
  await tx
    .update(secretCrudConfirmations)
    .set({ status: 'confirmed', confirmationCodeHash: bytes(input.codeHash) })
    .where(eq(secretCrudConfirmations.id, held.id));
  return { outcome: 'confirmed' };
}

export type ReadSecretCrudConfirmationResult =
  | {
      outcome: 'ok';
      confirmation: { id: string; action: string; requestId: string; nonce: string };
    }
  | { outcome: 'no_session' }
  | { outcome: 'unknown_challenge' };

/** The pending confirmation a finish call names, for this live handled session only. */
export async function readSecretCrudConfirmation(
  tx: UtsDb,
  input: { sessionTokenHash: Uint8Array; challengeHash: Uint8Array },
  sessionSso?: OrgAuthority | null
): Promise<ReadSecretCrudConfirmationResult> {
  const live = await liveBrowserSession(tx, input.sessionTokenHash, sessionSso);
  if (!live || !live.hasHandle) return { outcome: 'no_session' };
  const [row] = await tx
    .select({
      id: secretCrudConfirmations.id,
      action: secretCrudConfirmations.action,
      requestId: secretCrudConfirmations.requestId,
      nonce: secretCrudConfirmations.nonce,
    })
    .from(secretCrudConfirmations)
    .where(pendingConfirmationWhere(live, input.challengeHash));
  return row ? { outcome: 'ok', confirmation: row } : { outcome: 'unknown_challenge' };
}
