import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import * as z from 'zod';

import { captureException, captureMessage } from '@sentry/nextjs';
import {
  PASSKEY_MANAGEMENT_ERROR_CODES,
  passkeyManagementOperationSchema,
} from '@kilocode/app-shared/auth';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import {
  commitSignInCode,
  releaseSignInCode,
  reserveSignInCodeForPurposes,
} from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import {
  MAGIC_LINK_TOKEN_PURPOSE,
  type EmailCodePurpose,
} from '@kilocode/web-shared/lib/auth/email-code-policy';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db/schema';
import { findUserBySignInCodeEmail } from '@/lib/user';
import { consumeSignInTicket, readSignInTicket } from '@/lib/auth/passkey';
import { checkDomainSignInEligibility } from '@/lib/auth/email-signin-eligibility';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import {
  persistVerifiedNativeAdmission,
  verifyNativeAdmissionOrRefuse,
} from '@/lib/auth/native-admission-gate';
import { callerAddressFromHeaders } from '@/lib/auth/caller-address';
import { passkeyManagementRateLimitRefusal } from '@/lib/auth/passkey-management-rate-limit';
import { safeDbErrorLog } from '@/lib/auth/safe-db-error-log';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';
import {
  admitPasskeyManagementCaller,
  mintPasskeyManagementAuthorization,
} from '@/lib/auth/passkey-management';

const AUTHORIZE_PATH = '/api/auth/passkey/management/authorize';
const MAX_AUTHORIZE_BODY_BYTES = 64 * 1024;

const operationSchema = passkeyManagementOperationSchema;

/**
 * Best-effort reservation release failures must stay observable without
 * leaking the email, sign-in code, or challenge id that triggered them.
 */
function reportReleaseError(error: unknown, secrets: readonly string[]) {
  const { errorName, code } = safeDbErrorLog(error);
  console.error(
    JSON.stringify({
      event: 'passkey_management_authorize.cleanup_failed',
      route: AUTHORIZE_PATH,
      operation: 'release_sign_in_code',
      reason: 'email_settlement_error',
      errorName,
      ...(code ? { code } : {}),
    })
  );
  captureException(sanitizeErrorForTelemetry(error, secrets), {
    tags: {
      route: AUTHORIZE_PATH,
      operation: 'release_sign_in_code',
      reason: 'email_settlement_error',
    },
  });
}

/**
 * The primary proof behind one management grant. Both proofs are existing
 * native sign-in factors: a passkey assertion ticket minted by the passkey
 * ceremony, or an email sign-in code. Neither mints a session here; the code
 * or ticket is redeemed exactly once and only into a grant.
 */
const requestSchema = z.discriminatedUnion('proof', [
  z.object({
    proof: z.literal('email'),
    operation: operationSchema,
    email: z.string().email(),
    code: z.string().min(1).max(64),
    challengeId: z.string().uuid(),
    admission: z.unknown().optional(),
  }),
  z.object({
    proof: z.literal('passkey'),
    operation: operationSchema,
    ticket: z.string().min(1).max(512),
    admission: z.unknown().optional(),
  }),
]);

/**
 * Mint a short-lived, single-use grant that lets one native app session add,
 * rename, or remove a passkey.
 *
 * The caller's bearer must be a live native app session (not an ordinary API
 * key, a CLI device-auth session, or any delegated credential), and the body
 * must carry a fresh primary proof that resolves to the same account. The
 * response is the grant only: this route never issues an access token, refresh
 * token, or device session.
 *
 * Error contract: 400 invalid request, 401 for a rejected bearer,
 * 401 INVALID_CODE / INVALID_TICKET for a refused primary proof (retry with a
 * new one), 403 PASSKEY_MANAGEMENT_DEVICE_UNSUPPORTED for a credential that
 * may never manage passkeys, 403 ADMISSION_REQUIRED for a missing or refused
 * device proof, 403/503 from the account's SSO/domain eligibility, 425
 * CODE_IN_PROGRESS, 429 TOO_MANY_ATTEMPTS, 429 RATE_LIMITED or 503
 * RATE_LIMIT_UNAVAILABLE from the per-account limit, and 500 INTERNAL_ERROR
 * for a provider fault that is worth retrying.
 */
export const POST = withRestTiming(AUTHORIZE_PATH, async (request: Request) => {
  const caller = await admitPasskeyManagementCaller(request, AUTHORIZE_PATH);
  if (!caller.ok) return caller.response;
  const { user, binding } = caller;

  let rawBody: unknown;
  try {
    rawBody = await readBoundedJson(request, MAX_AUTHORIZE_BODY_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return NextResponse.json(
        { error: PASSKEY_MANAGEMENT_ERROR_CODES.payloadTooLarge },
        { status: 413 }
      );
    }
    throw error;
  }
  const parsed = requestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: PASSKEY_MANAGEMENT_ERROR_CODES.invalidRequest },
      { status: 400 }
    );
  }
  const data = parsed.data;

  const limitRefusal = await passkeyManagementRateLimitRefusal(user.id);
  if (limitRefusal) return limitRefusal;

  // The device proof is verified before any code, ticket, or grant is touched,
  // so a refused device leaves no side effect behind.
  const admission = await verifyNativeAdmissionOrRefuse(data, {
    recovery: true,
    callerAddress: callerAddressFromHeaders(request.headers),
  });
  if (!admission.ok) return admission.response;
  const persisted = await persistVerifiedNativeAdmission(user.id, admission.verification);
  if (!persisted.ok) return persisted.response;

  // The proof must resolve to the account the bearer names. The passkey ticket
  // is read here and redeemed only once the request is going to succeed: a
  // redemption is irreversible and the token exchange redeeming the same
  // ticket would match no row, so spending it on a refusal or a provider fault
  // would destroy the client's only proof.
  if (data.proof === 'passkey') {
    const ticket = await readSignInTicket(data.ticket);
    if (!ticket || ticket.kilo_user_id !== user.id) {
      return NextResponse.json(
        { error: PASSKEY_MANAGEMENT_ERROR_CODES.invalidTicket },
        { status: 401 }
      );
    }
  } else {
    // The account is resolved from the address the code was delivered to. A
    // code for another account is refused without reserving (and so without
    // spending an attempt on) that account's code.
    const codeUser = await findUserBySignInCodeEmail(data.email);
    if (!codeUser || codeUser.id !== user.id) {
      return NextResponse.json(
        { error: PASSKEY_MANAGEMENT_ERROR_CODES.invalidCode },
        { status: 401 }
      );
    }
  }

  // Identity is confirmed, so a refused domain is answered for this account
  // only. The grant is as sensitive as a sign-in, so it follows the same rule.
  const eligibility = await checkDomainSignInEligibility(user.google_user_email);
  if (!eligibility.ok) {
    return NextResponse.json(
      {
        error: eligibility.errorCode,
        ...(eligibility.ssoOrganizationId
          ? { ssoOrganizationId: eligibility.ssoOrganizationId }
          : {}),
      },
      { status: eligibility.status }
    );
  }

  let emailCodePurpose: EmailCodePurpose = MAGIC_LINK_TOKEN_PURPOSE.passkeyManagement;

  if (data.proof === 'email') {
    // ponytail: remove legacy 'sign_in_code' fallback once a new store-released
    // mobile version strictly above pre-fix 1.0.18 builds (e.g. >= 1.0.19) is
    // enforced by app_min_versions and passkey_management_legacy_sign_in_code_fallback
    // drains to 0; contract to strictly ['passkey_management'].
    const reserved = await reserveSignInCodeForPurposes(data.email, data.code, data.challengeId, [
      MAGIC_LINK_TOKEN_PURPOSE.passkeyManagement,
      MAGIC_LINK_TOKEN_PURPOSE.signInCode,
    ]);
    emailCodePurpose = reserved.purpose;
    if (emailCodePurpose === MAGIC_LINK_TOKEN_PURPOSE.signInCode) {
      captureMessage('passkey_management_legacy_sign_in_code_fallback: 1');
    }
    if (reserved.result === 'invalid') {
      return NextResponse.json(
        { error: PASSKEY_MANAGEMENT_ERROR_CODES.invalidCode },
        { status: 401 }
      );
    }
    if (reserved.result === 'too_many_attempts') {
      return NextResponse.json(
        { error: PASSKEY_MANAGEMENT_ERROR_CODES.tooManyAttempts },
        { status: 429 }
      );
    }
    if (reserved.result === 'in_progress') {
      return NextResponse.json(
        { error: PASSKEY_MANAGEMENT_ERROR_CODES.codeInProgress },
        { status: 425 }
      );
    }
  }

  try {
    // Redeem the proof and mint the grant atomically: a lost redemption or a
    // failed grant insert leaves the proof unconsumed and no grant behind.
    const minted = await db.transaction(async tx => {
      let webSessionPepper: string | null;
      if (data.proof === 'email') {
        // Account recovery and erasure lock kilocode_users FOR UPDATE before
        // deleting magic_link_tokens, so this transaction must lock the account
        // before the sign-in-code row to keep the same lock order and avoid a
        // deadlock (40P01) with a concurrent recovery.
        const [account] = await tx
          .select({
            id: kilocode_users.id,
            web_session_pepper: kilocode_users.web_session_pepper,
          })
          .from(kilocode_users)
          .for('update')
          .where(eq(kilocode_users.id, user.id))
          .limit(1);
        if (!account) return undefined;
        webSessionPepper = account.web_session_pepper;
        const committed = await commitSignInCode(
          data.email,
          data.code,
          data.challengeId,
          emailCodePurpose,
          tx
        );
        if (!committed) return undefined;
      } else {
        const redeemed = await consumeSignInTicket(data.ticket, tx);
        if (!redeemed || redeemed.kilo_user_id !== user.id) return undefined;
        webSessionPepper = redeemed.webSessionPepperAtConsume;
      }
      return mintPasskeyManagementAuthorization({
        userId: user.id,
        binding,
        operation: data.operation,
        webSessionPepper,
        fromDb: tx,
      });
    });

    if (!minted) {
      return NextResponse.json(
        {
          error:
            data.proof === 'email'
              ? PASSKEY_MANAGEMENT_ERROR_CODES.invalidCode
              : PASSKEY_MANAGEMENT_ERROR_CODES.invalidTicket,
        },
        { status: 401 }
      );
    }

    return NextResponse.json(
      {
        authorization: minted.token,
        operation: minted.operation,
        expiresIn: minted.expiresIn,
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    // The settlement transaction rolled back, so the only side effect left is
    // the email-code reservation made before it. Release it so a failed
    // settlement never costs the user an attempt.
    if (data.proof === 'email') {
      await releaseSignInCode(data.email, data.code, data.challengeId, emailCodePurpose).catch(
        releaseError => reportReleaseError(releaseError, [data.email, data.code, data.challengeId])
      );
    }
    throw error;
  }
});
