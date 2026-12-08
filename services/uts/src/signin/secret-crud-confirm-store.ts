import { and, eq, gt, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { browserSessions, secretCrudConfirmations } from '../db/schema';
import { bytes } from './identity-settlement';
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

export async function createSecretCrudConfirmation(
  tx: UtsDb,
  input: SecretCrudConfirmationInput
): Promise<CreateConfirmationResult> {
  const live = await liveBrowserSession(tx, input.sessionTokenHash);
  if (!live) return { outcome: 'no_session' };
  await tx.insert(secretCrudConfirmations).values({
    accountId: live.accountId,
    browserSessionId: live.id,
    action: input.action,
    requestId: input.requestId,
    nonce: input.nonce,
    target: input.target,
    challengeHash: bytes(input.challengeHash),
    expiresAt: sql`now() + interval '5 minutes'`,
  });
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
    .where(eq(browserSessions.id, live.id));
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
