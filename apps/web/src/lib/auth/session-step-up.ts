import 'server-only';

import { randomUUID } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/server';
import { decodeClientDataJSON, isoBase64URL } from '@simplewebauthn/server/helpers';
import {
  kilocode_users,
  passkey_credentials,
  session_step_up_challenges,
  session_step_up_proofs,
  type SessionStepUpProof,
} from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type {
  PrivilegedActionClass,
  StepUpOperationBinding,
} from '@kilocode/web-shared/lib/admin/privileged-access';
import { hashStepUpBinding, hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { stepUpOperationFromBinding } from '@kilocode/web-shared/lib/admin/step-up-binding';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import {
  STEP_UP_CHALLENGE_TTL_MS,
  stepUpPolicyFor,
  type StepUpProofPurpose,
} from '@kilocode/web-shared/lib/admin/step-up-policy';
import { isWebSessionCurrent } from '@kilocode/web-shared/lib/web-session-revocation';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { captureException } from '@sentry/nextjs';
import { redactUtsCanaryActor } from '@kilocode/web-shared/lib/admin/admin-access-log';
import { recordAdminAction } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { runAfterResponse } from '@/lib/after-response';
import {
  PASSKEY_STEP_UP_ERROR_CODES,
  type StepUpVerificationErrorCode,
} from '@kilocode/web-shared/lib/auth/passkey-step-up-error-codes';
import {
  advancePasskeyCounter,
  getWebRelyingParty,
  presentedUserHandleMatchesUser,
} from '@/lib/auth/passkey';

export type StepUpErrorCode = StepUpVerificationErrorCode;

export class StepUpVerificationError extends Error {
  readonly code: StepUpErrorCode;

  constructor(code: StepUpErrorCode) {
    super(code);
    this.name = 'StepUpVerificationError';
    this.code = code;
  }
}

export type StepUpOptionsResult = {
  challengeId: string;
  options: PublicKeyCredentialRequestOptionsJSON;
};

type ChallengePurpose = StepUpProofPurpose;

/**
 * Mint UV-required authentication options for the actor's own passkeys and
 * store the challenge bound to this browser session. The challenge is the only
 * authority to mint a proof; the client never supplies it.
 *
 * A session-class challenge binds nothing else. An operation-class challenge
 * binds the one operation it was minted for, so the client cannot complete it
 * for a different action, target or route.
 */
export async function createStepUpOptions(params: {
  userId: string;
  webSessionId: string | null | undefined;
  actionClass: PrivilegedActionClass;
  binding?: StepUpOperationBinding | null;
}): Promise<StepUpOptionsResult> {
  if (!params.webSessionId) {
    throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.sessionUnbound);
  }

  const policy = stepUpPolicyFor(params.actionClass);
  const actionBindingHash = resolveActionBindingHash(params.actionClass, params.binding);
  const { rpId } = getWebRelyingParty();

  const credentials = await db
    .select({
      credential_id: passkey_credentials.credential_id,
      transports: passkey_credentials.transports,
    })
    .from(passkey_credentials)
    .where(eq(passkey_credentials.kilo_user_id, params.userId));

  if (credentials.length === 0) {
    throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.notEnrolled);
  }

  const options = await generateAuthenticationOptions({
    rpID: rpId,
    allowCredentials: credentials.map(credential => ({
      id: credential.credential_id,
      transports: credential.transports ?? undefined,
    })),
    userVerification: 'required',
  });

  const challengeId = randomUUID();
  await db.insert(session_step_up_challenges).values({
    id: challengeId,
    challenge: options.challenge,
    kilo_user_id: params.userId,
    session_id_hash: hashWebSessionId(params.webSessionId),
    purpose: policy.purpose,
    action_binding_hash: actionBindingHash,
    expires_at: new Date(Date.now() + STEP_UP_CHALLENGE_TTL_MS).toISOString(),
  });

  return { challengeId, options };
}

/**
 * The stored binding of a challenge or a proof, or null for a session-class
 * flow. An operation-class flow with no binding, or a binding for another
 * action class, is refused: a proof must never be minted unbound for an
 * operation class.
 */
export function resolveActionBindingHash(
  actionClass: PrivilegedActionClass,
  binding: StepUpOperationBinding | null | undefined
): string | null {
  const policy = stepUpPolicyFor(actionClass);
  if (policy.purpose === 'session') {
    if (binding) throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.invalidBinding);
    return null;
  }
  if (!binding || binding.actionClass !== actionClass) {
    throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.invalidBinding);
  }
  return hashStepUpBinding(actionClass, stepUpOperationFromBinding(binding).operation);
}

/**
 * Consume the challenge atomically. Exactly one caller can win the
 * `UPDATE ... WHERE consumed_at IS NULL AND expires_at > NOW()`; a challenge
 * minted for another session or user matches no row and is reported as
 * expired so it cannot be used as an oracle.
 */
async function consumeChallenge(params: {
  challengeId: string;
  userId: string;
  sessionIdHash: string;
  purpose: ChallengePurpose;
  actionBindingHash: string | null;
}): Promise<{ challenge: string }> {
  const bindingMatch =
    params.actionBindingHash === null
      ? isNull(session_step_up_challenges.action_binding_hash)
      : eq(session_step_up_challenges.action_binding_hash, params.actionBindingHash);

  const [consumed] = await db
    .update(session_step_up_challenges)
    .set({ consumed_at: sql`NOW()` })
    .where(
      and(
        eq(session_step_up_challenges.id, params.challengeId),
        eq(session_step_up_challenges.kilo_user_id, params.userId),
        eq(session_step_up_challenges.session_id_hash, params.sessionIdHash),
        eq(session_step_up_challenges.purpose, params.purpose),
        bindingMatch,
        isNull(session_step_up_challenges.consumed_at),
        sql`${session_step_up_challenges.expires_at} > NOW()`
      )
    )
    .returning({
      challenge: session_step_up_challenges.challenge,
    });

  if (consumed) {
    return { challenge: consumed.challenge };
  }

  const [existing] = await db
    .select({
      consumed_at: session_step_up_challenges.consumed_at,
      action_binding_hash: session_step_up_challenges.action_binding_hash,
    })
    .from(session_step_up_challenges)
    .where(
      and(
        eq(session_step_up_challenges.id, params.challengeId),
        eq(session_step_up_challenges.kilo_user_id, params.userId),
        eq(session_step_up_challenges.session_id_hash, params.sessionIdHash),
        eq(session_step_up_challenges.purpose, params.purpose)
      )
    )
    .limit(1);

  if (existing && existing.action_binding_hash !== params.actionBindingHash) {
    // The challenge is real but it names a different operation. Reporting it as
    // a binding mismatch keeps a replayed challenge from acting as an oracle
    // for what the admin verified earlier.
    throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.invalidBinding);
  }
  if (existing?.consumed_at) {
    throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.challengeAlreadyUsed);
  }
  throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.challengeExpired);
}

function readPresentedChallenge(response: {
  response?: { clientDataJSON?: unknown };
}): string | null {
  if (typeof response.response?.clientDataJSON !== 'string') return null;
  try {
    return decodeClientDataJSON(response.response.clientDataJSON).challenge;
  } catch {
    return null;
  }
}

async function loadCurrentAdmin(
  tx: DrizzleTransaction,
  userId: string,
  webSessionPepper: string | null | undefined
) {
  // Lock the account row in shared mode first (matching account → credential lock order) so a
  // concurrent demotion, block, or pepper rotation cannot commit ahead of proof issuance.
  const [currentUser] = await tx
    .select({
      id: kilocode_users.id,
      is_admin: kilocode_users.is_admin,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
      web_session_pepper: kilocode_users.web_session_pepper,
      google_user_email: kilocode_users.google_user_email,
      google_user_name: kilocode_users.google_user_name,
      is_super_admin: kilocode_users.is_super_admin,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .for('share')
    .limit(1);

  if (
    !currentUser ||
    isBlockedAccount(currentUser) ||
    !currentUser.is_admin ||
    !isWebSessionCurrent(webSessionPepper, currentUser)
  ) {
    throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.sessionChanged);
  }

  return currentUser;
}

/**
 * Verify a step-up assertion against the single-use challenge stored for this
 * session and mint a proof. UV is mandatory: a user-presence-only assertion is
 * refused even if the signature is valid.
 */
export async function verifyStepUp(params: {
  userId: string;
  webSessionId: string | null | undefined;
  webSessionPepper: string | null | undefined;
  challengeId: string;
  response: AuthenticationResponseJSON;
  actionClass: PrivilegedActionClass;
  binding?: StepUpOperationBinding | null;
}): Promise<SessionStepUpProof> {
  if (!params.webSessionId) {
    throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.sessionUnbound);
  }

  const credentialId: unknown = params.response.id;
  if (typeof credentialId !== 'string' || credentialId.length === 0) {
    throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
  }

  const policy = stepUpPolicyFor(params.actionClass);
  const actionBindingHash = resolveActionBindingHash(params.actionClass, params.binding);
  const sessionIdHash = hashWebSessionId(params.webSessionId);
  const { rpId, expectedOrigin } = getWebRelyingParty();

  const [consumed, credentials] = await Promise.allSettled([
    consumeChallenge({
      challengeId: params.challengeId,
      userId: params.userId,
      sessionIdHash,
      purpose: policy.purpose,
      actionBindingHash,
    }),
    db
      .select()
      .from(passkey_credentials)
      .where(
        and(
          eq(passkey_credentials.credential_id, credentialId),
          eq(passkey_credentials.kilo_user_id, params.userId)
        )
      )
      .limit(1),
  ]);
  if (consumed.status === 'rejected') throw consumed.reason;
  const { challenge } = consumed.value;

  const presentedChallenge = readPresentedChallenge(params.response);
  if (presentedChallenge !== null && presentedChallenge !== challenge) {
    throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.wrongChallenge);
  }

  if (credentials.status === 'rejected') throw credentials.reason;
  const [credential] = credentials.value;

  if (!credential) {
    throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.unknownCredential);
  }

  const presentedUserHandle = (params.response.response as { userHandle?: unknown } | undefined)
    ?.userHandle;
  if (!presentedUserHandleMatchesUser(presentedUserHandle, params.userId)) {
    throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
  }

  let newCounter: number;
  try {
    const verification = await verifyAuthenticationResponse({
      response: params.response,
      expectedChallenge: challenge,
      expectedOrigin,
      expectedRPID: rpId,
      credential: {
        id: credential.credential_id,
        publicKey: isoBase64URL.toBuffer(credential.public_key),
        counter: credential.sign_count,
        transports: credential.transports ?? undefined,
      },
      requireUserVerification: true,
    });
    if (!verification.verified || verification.authenticationInfo.userVerified !== true) {
      throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
    }
    newCounter = verification.authenticationInfo.newCounter;
  } catch (error) {
    if (error instanceof StepUpVerificationError) throw error;
    throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
  }

  if (credential.sign_count !== 0 && newCounter <= credential.sign_count) {
    // The counter only moves forward; a lower or equal value is a replayed
    // assertion from a cloned authenticator.
    throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
  }

  const { admin, proof, expiresAt } = await db.transaction(async tx => {
    const admin = await loadCurrentAdmin(tx, params.userId, params.webSessionPepper);
    const verifiedAt = new Date();
    const expiresAt = new Date(verifiedAt.getTime() + policy.maxAgeMs).toISOString();
    if (!(await advancePasskeyCounter(credential, newCounter, tx))) {
      throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
    }

    // Take the proof snapshot after advancing the counter: the counter can wait for another
    // verification, whose proof this one then has to supersede.
    const superseded = tx.$with('superseded').as(
      tx
        .update(session_step_up_proofs)
        .set({ revoked_at: verifiedAt.toISOString(), revoked_reason: 'superseded' })
        .where(
          and(
            eq(session_step_up_proofs.kilo_user_id, params.userId),
            eq(session_step_up_proofs.session_id_hash, sessionIdHash),
            eq(session_step_up_proofs.purpose, 'session'),
            isNull(session_step_up_proofs.revoked_at)
          )
        )
        .returning({ id: session_step_up_proofs.id })
    );
    const issuer = policy.purpose === 'session' ? tx.with(superseded) : tx;
    const [inserted] = await issuer
      .insert(session_step_up_proofs)
      .values({
        kilo_user_id: params.userId,
        session_id_hash: sessionIdHash,
        method: 'webauthn_uv',
        passkey_credential_id: credential.id,
        purpose: policy.purpose,
        action_binding_hash: actionBindingHash,
        verified_at: verifiedAt.toISOString(),
        expires_at: expiresAt,
      })
      .returning();

    if (!inserted) {
      throw new StepUpVerificationError(PASSKEY_STEP_UP_ERROR_CODES.verificationFailed);
    }
    return { admin, proof: inserted, expiresAt };
  });

  logExceptInTest(
    JSON.stringify({
      event: 'admin_step_up',
      outcome: 'verified',
      kiloUserId: params.userId,
      method: 'webauthn_uv',
      purpose: policy.purpose,
      expiresAt,
    })
  );

  // The proof is already durable. An audit write failure is reported, but
  // must not turn a successful verification into an error the client retries
  // against an already-consumed challenge.
  await runAfterResponse(
    async () => {
      await recordAdminAction(
        {
          user: {
            id: admin.id,
            google_user_email: admin.google_user_email,
            google_user_name: admin.google_user_name,
            is_super_admin: admin.is_super_admin,
          },
          authViaToken: false,
          credential: 'session',
          trpcPath: '/api/auth/step-up',
          redactActor: redactUtsCanaryActor(params.binding?.route),
        },
        {
          action: 'admin.step_up.verified',
          target: { type: 'user', id: params.userId },
          message:
            policy.purpose === 'operation'
              ? 'Verified a passkey for one privileged operation'
              : 'Verified MFA for a privileged session',
          metadata: {
            purpose: policy.purpose,
            ...(params.binding
              ? {
                  actionClass: params.binding.actionClass,
                  operation: params.binding.route,
                  method: params.binding.method,
                  targetKind: params.binding.targetKind,
                  targetId: params.binding.targetId,
                }
              : {}),
          },
        }
      );
    },
    error => captureException(error, { tags: { source: 'admin_step_up_audit' } })
  );

  return proof;
}
