import { NextResponse } from 'next/server';
import * as z from 'zod';
import { captureException } from '@sentry/nextjs';
import {
  EMAIL_VERIFICATION_CODE_PATTERN,
  PENDING_LINK_ERROR_CODES,
  type PendingLinkErrorResponse,
  type PendingLinkVerifyResponse,
} from '@kilocode/app-shared/auth';
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { magic_link_tokens } from '@kilocode/db/schema';
import {
  commitSignInCode,
  consumeSignInCode,
  findEmailCodeChallengePurpose,
  releaseSignInCode,
  reserveSignInCode,
  SIGN_IN_CODE_MAX_ATTEMPTS,
} from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { MAGIC_LINK_TOKEN_PURPOSE } from '@kilocode/web-shared/lib/auth/email-code-policy';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { accountMailboxProofStanding } from '@/lib/user';
import { checkDomainSignInEligibility } from '@/lib/auth/email-signin-eligibility';
import { isValidCallbackPath } from '@/lib/getSignInCallbackUrl';
import {
  clearPendingLinkCookie,
  completePendingLink,
  getPendingLinkBySecret,
  readPendingLinkSecret,
} from '@/lib/auth/pending-link';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import {
  auditAuthRoute,
  authAuditRequestFromHeaders,
  type AuthAuditAttempt,
} from '@/lib/auth/auth-audit';
import { safeDbErrorLog } from '@/lib/auth/safe-db-error-log';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';

const VERIFY_PATH = '/api/auth/pending-link/verify';
const bodySchema = z.object({
  code: z.string().regex(EMAIL_VERIFICATION_CODE_PATTERN),
});
const MAX_VERIFY_BODY_BYTES = 16 * 1024;

/**
 * Best-effort reservation release failures must stay observable without
 * leaking the email, sign-in code, or challenge id that triggered them.
 */
function reportReleaseError(error: unknown, secrets: readonly string[]) {
  const { errorName, code } = safeDbErrorLog(error);
  console.error(
    JSON.stringify({
      event: 'pending_link_verify.cleanup_failed',
      route: VERIFY_PATH,
      operation: 'release_sign_in_code',
      reason: 'email_settlement_error',
      errorName,
      ...(code ? { code } : {}),
    })
  );
  captureException(sanitizeErrorForTelemetry(error, secrets), {
    tags: {
      route: VERIFY_PATH,
      operation: 'release_sign_in_code',
      reason: 'email_settlement_error',
    },
  });
}

async function attemptsLeft(challengeId: string): Promise<number | undefined> {
  const [row] = await db
    .select({ attempts: magic_link_tokens.attempts })
    .from(magic_link_tokens)
    .where(eq(magic_link_tokens.challenge_id, challengeId))
    .limit(1);
  if (!row) return undefined;
  return Math.max(0, SIGN_IN_CODE_MAX_ATTEMPTS - row.attempts);
}

export const POST = withRestTiming(VERIFY_PATH, async (request: Request) => {
  // A refusal is recorded here; the link itself is recorded by
  // recordSignInMethodChange when completePendingLink attaches it.
  const attempt: AuthAuditAttempt = { action: 'auth.sign_in_method.link', skipSuccessRow: true };
  return auditAuthRoute(authAuditRequestFromHeaders(request.headers, VERIFY_PATH), attempt, () =>
    verifyPendingLinkCode(request, attempt)
  );
});

async function verifyPendingLinkCode(
  request: Request,
  attempt: AuthAuditAttempt
): Promise<Response> {
  if (!isSameOriginSubmission(request)) {
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.invalidOrigin },
      { status: 403 }
    );
  }
  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_VERIFY_BODY_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return NextResponse.json<PendingLinkErrorResponse>(
        { error: PENDING_LINK_ERROR_CODES.payloadTooLarge },
        { status: 413 }
      );
    }
    throw error;
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.invalidRequest },
      { status: 400 }
    );
  }

  const secret = await readPendingLinkSecret();
  const row = secret ? await getPendingLinkBySecret(secret) : null;
  if (!secret || !row) {
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.expired },
      { status: 404 }
    );
  }
  attempt.userId = row.kilo_user_id;
  attempt.method = row.provider;
  if (!row.email_code_allowed) {
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.emailCodeNotAllowed },
      { status: 403 }
    );
  }

  const user = await findUserById(row.kilo_user_id);
  if (!user) {
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.expired },
      { status: 404 }
    );
  }
  attempt.email = user.google_user_email;
  if (isBlockedAccount(user)) {
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.blocked },
      { status: 403 }
    );
  }
  const mailboxResult = accountMailboxProofStanding(db, user);
  // Start the domain check alongside the mailbox gate, but settle its outcome
  // so refusal paths can return without waiting on a check they do not need
  // and a late rejection cannot go unhandled.
  const domainResult = checkDomainSignInEligibility(user.google_user_email, {
    knownExistingUser: user,
  }).then(
    value => ({ status: 'fulfilled' as const, value }),
    reason => ({ status: 'rejected' as const, reason })
  );
  if (!(await mailboxResult).verified) {
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.emailCodeNotAllowed },
      { status: 403 }
    );
  }
  const settledEligibility = await domainResult;
  if (settledEligibility.status === 'rejected') throw settledEligibility.reason;
  const eligibility = settledEligibility.value;
  if (!eligibility.ok) {
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: eligibility.errorCode },
      { status: eligibility.status }
    );
  }

  if (!row.email_code_challenge_id) {
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.codeNotRequested },
      { status: 409 }
    );
  }
  const challengeId = row.email_code_challenge_id;
  // ponytail: remove legacy 'sign_in_code' fallback in the contract PR once
  // this expand deploy is at 100% and in-flight 10-minute codes have drained.
  const linkCodePurpose =
    (await findEmailCodeChallengePurpose(user.google_user_email, challengeId, [
      MAGIC_LINK_TOKEN_PURPOSE.accountLink,
      MAGIC_LINK_TOKEN_PURPOSE.signInCode,
    ])) ?? MAGIC_LINK_TOKEN_PURPOSE.accountLink;
  const reserve = await reserveSignInCode(
    user.google_user_email,
    parsed.data.code,
    challengeId,
    linkCodePurpose
  );
  if (reserve === 'invalid') {
    return NextResponse.json<PendingLinkErrorResponse>(
      {
        error: PENDING_LINK_ERROR_CODES.invalidCode,
        attemptsLeft: await attemptsLeft(challengeId),
      },
      { status: 401 }
    );
  }
  if (reserve === 'too_many_attempts') {
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.tooManyAttempts },
      { status: 429 }
    );
  }
  if (reserve === 'in_progress') {
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.codeInProgress },
      { status: 425 }
    );
  }

  // Settle the emailed code before attaching the provider link: a code that
  // can no longer be settled (expired, superseded, or spent by a competing
  // request after the reservation) must refuse without persisting the link,
  // exactly as the sibling complete route spends its proof first.
  let settled: boolean;
  try {
    const committed = await commitSignInCode(
      user.google_user_email,
      parsed.data.code,
      challengeId,
      linkCodePurpose
    );
    settled =
      committed ||
      (await consumeSignInCode(
        user.google_user_email,
        parsed.data.code,
        challengeId,
        linkCodePurpose
      ));
  } catch (error) {
    await releaseSignInCode(
      user.google_user_email,
      parsed.data.code,
      challengeId,
      linkCodePurpose
    ).catch(releaseError =>
      reportReleaseError(releaseError, [user.google_user_email, parsed.data.code, challengeId])
    );
    throw error;
  }
  if (!settled) {
    await releaseSignInCode(user.google_user_email, parsed.data.code, challengeId, linkCodePurpose);
    return NextResponse.json<PendingLinkErrorResponse>(
      {
        error: PENDING_LINK_ERROR_CODES.invalidCode,
        attemptsLeft: await attemptsLeft(challengeId),
      },
      { status: 401 }
    );
  }

  const completed = await completePendingLink(secret, row.kilo_user_id);
  if (completed.status === 'failed') {
    // The code is already settled, so there is no reservation left to release.
    if (completed.reason === PENDING_LINK_ERROR_CODES.expired) {
      return NextResponse.json<PendingLinkErrorResponse>(
        { error: PENDING_LINK_ERROR_CODES.expired },
        { status: 404 }
      );
    }
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: completed.reason },
      { status: 403 }
    );
  }

  await clearPendingLinkCookie();
  const callbackUrl =
    row.callback_path && isValidCallbackPath(row.callback_path)
      ? `/users/after-sign-in?callbackPath=${encodeURIComponent(row.callback_path)}`
      : '/users/after-sign-in';
  return NextResponse.json<PendingLinkVerifyResponse>({
    callbackUrl,
    provider: completed.provider,
  });
}
