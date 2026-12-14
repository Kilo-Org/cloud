import { and, eq, gt, isNotNull, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { browserSessions, secretCrudConfirmations } from '../db/schema';
import { bytes, col } from './identity-settlement';
import { liveBrowserSession, spendStepUpAssertion } from './passkey/store';
import type { OrgAuthority } from '../sso-authority/ports';
import type { PasskeyUse } from './store';

/**
 * The secret-CRUD approval confirmations (STS Step 14): one row per operator decision.
 * The row is created by the UTS-origin confirmation page's start call, bound to the live
 * browser session that created it; the WebAuthn step-up ceremony's completion marks it
 * `confirmed` and stores only the confirmation code's hash. The browser-session mint
 * consumes it exactly once and takes the signed `decision_binding` from this row alone.
 */

export type SecretCrudConfirmationInput = {
  sessionTokenHash: Uint8Array;
  action: 'secret_crud_approve' | 'secret_crud_reject';
  requestId: string;
  nonce: string;
  target: string;
  challengeHash: Uint8Array;
};

export type CreateConfirmationResult = { outcome: 'created' } | { outcome: 'no_session' };

/**
 * Only a BFF-backed browser session can redeem a confirmation code (the mint reads the
 * session by its handle). A UTS-only session without a handle is therefore refused as
 * `no_session` at both ends of the ceremony, before the challenge is spent.
 */
async function sessionHasHandle(tx: UtsDb, sessionId: string): Promise<boolean> {
  const [row] = await tx
    .select({ handleHash: browserSessions.handleHash })
    .from(browserSessions)
    .where(and(eq(browserSessions.id, sessionId), isNotNull(browserSessions.handleHash)));
  return row !== undefined;
}

export async function createSecretCrudConfirmation(
  tx: UtsDb,
  input: SecretCrudConfirmationInput,
  sessionSso?: OrgAuthority | null
): Promise<CreateConfirmationResult> {
  const live = await liveBrowserSession(tx, input.sessionTokenHash, sessionSso);
  if (!live) return { outcome: 'no_session' };
  if (!(await sessionHasHandle(tx, live.id))) return { outcome: 'no_session' };
  // Only the app-owned columns: `id`, `status` and `created_at` keep their defaults, and
  // no statement may name them or `consumed_at` — the app role holds INSERT on exactly
  // these eight columns (0050), and a builder insert naming the defaulted rest fails 42501.
  const c = secretCrudConfirmations;
  await tx.execute(sql`
    insert into ${c} (${col(c.accountId)}, ${col(c.browserSessionId)}, ${col(c.action)},
      ${col(c.requestId)}, ${col(c.nonce)}, ${col(c.target)}, ${col(c.challengeHash)},
      ${col(c.expiresAt)})
    values (${live.accountId}, ${live.id}, ${input.action}, ${input.requestId},
      ${input.nonce}, ${input.target}, ${bytes(input.challengeHash)},
      now() + interval '5 minutes')
  `);
  return { outcome: 'created' };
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
  if (!live) return { outcome: 'no_session' };
  if (!(await sessionHasHandle(tx, live.id))) return { outcome: 'no_session' };
  const pending = and(
    eq(secretCrudConfirmations.challengeHash, bytes(input.challengeHash)),
    eq(secretCrudConfirmations.browserSessionId, live.id),
    eq(secretCrudConfirmations.accountId, live.accountId),
    eq(secretCrudConfirmations.status, 'pending'),
    gt(secretCrudConfirmations.expiresAt, sql`now()`)
  );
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
  if (!live || !(await sessionHasHandle(tx, live.id))) return { outcome: 'no_session' };
  const [row] = await tx
    .select({
      id: secretCrudConfirmations.id,
      action: secretCrudConfirmations.action,
      requestId: secretCrudConfirmations.requestId,
      nonce: secretCrudConfirmations.nonce,
    })
    .from(secretCrudConfirmations)
    .where(
      and(
        eq(secretCrudConfirmations.challengeHash, bytes(input.challengeHash)),
        eq(secretCrudConfirmations.browserSessionId, live.id),
        eq(secretCrudConfirmations.status, 'pending'),
        gt(secretCrudConfirmations.expiresAt, sql`now()`)
      )
    );
  return row ? { outcome: 'ok', confirmation: row } : { outcome: 'unknown_challenge' };
}
