import { and, eq, gt, isNotNull, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { browserSessions, secretCrudConfirmations } from '../db/schema';
import { bytes, col } from './identity-settlement';
import { liveBrowserSession } from './passkey/store';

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
 * session by its handle), and completion writes the handle columns under the
 * `browser_sessions_handle_shape` CHECK (all four handle columns null, or none). A
 * UTS-only session without a handle is therefore refused as `no_session` at both ends
 * of the ceremony instead of failing the constraint with a 500 after the challenge is
 * spent.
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
  input: SecretCrudConfirmationInput
): Promise<CreateConfirmationResult> {
  const live = await liveBrowserSession(tx, input.sessionTokenHash);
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
  | { outcome: 'no_session' | 'unknown_challenge' | 'challenge_used' };

/**
 * Marks the confirmation whose WebAuthn challenge just verified as confirmed, stores the
 * confirmation code's hash, and folds the fresh passkey proof into the session handle
 * (`handleAuthTime`/`handleAmr`, as the code exchange folds a completed step-up) so the
 * redemption mint sees the same freshness the ceremony just proved.
 */
export async function completeSecretCrudConfirmation(
  tx: UtsDb,
  input: { sessionTokenHash: Uint8Array; challengeHash: Uint8Array; codeHash: Uint8Array }
): Promise<CompleteConfirmationResult> {
  const live = await liveBrowserSession(tx, input.sessionTokenHash);
  if (!live) return { outcome: 'no_session' };
  if (!(await sessionHasHandle(tx, live.id))) return { outcome: 'no_session' };
  const [row] = await tx
    .update(secretCrudConfirmations)
    .set({ status: 'confirmed', confirmationCodeHash: bytes(input.codeHash) })
    .where(
      and(
        eq(secretCrudConfirmations.challengeHash, bytes(input.challengeHash)),
        eq(secretCrudConfirmations.browserSessionId, live.id),
        eq(secretCrudConfirmations.accountId, live.accountId),
        eq(secretCrudConfirmations.status, 'pending'),
        gt(secretCrudConfirmations.expiresAt, sql`now()`)
      )
    )
    .returning({ id: secretCrudConfirmations.id });
  if (!row) return { outcome: 'challenge_used' };
  await tx
    .update(browserSessions)
    .set({
      handleAuthTime: sql`now()`,
      handleAmr: sql`case when coalesce(${browserSessions.handleAmr}, ARRAY[]::uts.auth_method[]) @> ARRAY['passkey']::uts.auth_method[]
        then ${browserSessions.handleAmr}
        else coalesce(${browserSessions.handleAmr}, ARRAY[]::uts.auth_method[]) || ARRAY['passkey']::uts.auth_method[] end`,
    })
    .where(and(eq(browserSessions.id, live.id), isNotNull(browserSessions.handleHash)));
  return { outcome: 'confirmed' };
}

/** The pending confirmation a finish call names, for this session only. */
export async function readSecretCrudConfirmation(
  tx: UtsDb,
  input: { sessionTokenHash: Uint8Array; challengeHash: Uint8Array }
): Promise<{ id: string; action: string; requestId: string; nonce: string } | null> {
  const live = await liveBrowserSession(tx, input.sessionTokenHash);
  if (!live) return null;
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
  return row ?? null;
}
