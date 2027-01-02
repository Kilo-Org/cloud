import { NextResponse } from 'next/server';
import * as z from 'zod';
import {
  PENDING_LINK_ERROR_CODES,
  type PendingLinkCompleteResponse,
  type PendingLinkErrorResponse,
} from '@kilocode/app-shared/auth';
import { captureException } from '@sentry/nextjs';
import type { PendingAuthLink, User } from '@kilocode/db/schema';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { browserProblemResponse } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isValidCallbackPath } from '@/lib/getSignInCallbackUrl';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import {
  clearPendingLinkCookie,
  completePendingLink,
  getPendingLinkBySecret,
  isPendingLinkLive,
  pendingLinkPageUrl,
  readPendingLinkSecret,
} from '@/lib/auth/pending-link';
import { authorizeSignInMethodChange } from '@/lib/auth/sign-in-method-change';
import { consumeSignInMethodChangeCode } from '@/lib/auth/sign-in-method-change-email-code';
import {
  SIGN_IN_METHOD_CHANGE_CODE_LENGTH,
  SIGN_IN_METHOD_CHANGE_REFUSAL_CODES,
  type SignInMethodChangeRefusal,
} from '@/lib/auth/sign-in-method-change-codes';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import {
  auditAuthRoute,
  authAuditRequestFromHeaders,
  type AuthAuditAttempt,
} from '@/lib/auth/auth-audit';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';

const codeProofSchema = z.object({
  code: z.string().regex(new RegExp(`^\\d{${SIGN_IN_METHOD_CHANGE_CODE_LENGTH}}$`)),
  challengeId: z.uuid(),
});
const MAX_COMPLETE_BODY_BYTES = 16 * 1024;

function refused(refusal: SignInMethodChangeRefusal, status: number): NextResponse {
  return NextResponse.json<PendingLinkErrorResponse>(
    { error: SIGN_IN_METHOD_CHANGE_REFUSAL_CODES[refusal] },
    { status }
  );
}

/**
 * An existing-account link adds a sign-in method to the signed-in account, so,
 * like a link started from Connected accounts, it needs the code emailed to the
 * account's primary address for that change, bound to this browser session. A
 * session cookie alone does not prove the mailbox, and the identity being added
 * may have an email claim that its provider never verified. An explicit link
 * spent its code when it started, so it needs none here.
 *
 * Returns the refusal, or null once the code is spent. The account checks run
 * first, so a refused request does not spend the code.
 */
async function refuseUnprovenExistingAccountLink(
  request: Request,
  row: PendingAuthLink,
  sessionUser: User,
  webSessionId: string | undefined,
  attempt: AuthAuditAttempt
): Promise<NextResponse | null> {
  if (!webSessionId) return refused('sessionReauthRequired', 403);

  let rawBody: unknown;
  try {
    rawBody = await readBoundedJson(request, MAX_COMPLETE_BODY_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return NextResponse.json<PendingLinkErrorResponse>(
        { error: PENDING_LINK_ERROR_CODES.payloadTooLarge },
        { status: 413 }
      );
    }
    throw error;
  }
  const proof = codeProofSchema.safeParse(rawBody);
  if (!proof.success) return refused('codeInvalid', 400);
  const result = await consumeSignInMethodChangeCode(
    {
      userId: sessionUser.id,
      email: sessionUser.google_user_email,
      change: 'link',
      provider: row.provider,
      webSessionId,
    },
    proof.data.code,
    proof.data.challengeId
  );
  if (result === 'invalid') return refused('codeInvalid', 400);
  if (result === 'locked_now') attempt.lockout = true;
  if (result === 'locked' || result === 'locked_now') return refused('codeLocked', 429);
  return null;
}

/**
 * Redirect to a path on whatever origin the browser actually uses.
 *
 * Deliberately not `NextResponse.redirect(new URL(path, request.url))`: the dev
 * server binds 0.0.0.0, so `request.url` reports that origin even when the
 * browser is on localhost, and the cross-origin hop drops the session cookie.
 * A relative Location resolves against the current origin.
 */
function redirectTo(path: string): NextResponse {
  return new NextResponse(null, {
    status: 307,
    headers: { Location: path, 'Cache-Control': 'no-store' },
  });
}

/** The destination after a confirmed attach. */
function redirectTargetFor(kind: string, provider: string, callbackPath: string | null): string {
  if (kind === 'explicit_link') {
    return `/connected-accounts?linked=${provider}`;
  }
  if (callbackPath && isValidCallbackPath(callbackPath)) {
    return `/users/after-sign-in?callbackPath=${encodeURIComponent(callbackPath)}`;
  }
  return '/users/after-sign-in';
}

export const GET = withRestTiming('/api/auth/pending-link/complete', async () => {
  const secret = await readPendingLinkSecret();
  if (!secret) {
    await clearPendingLinkCookie();
    return redirectTo(`${pendingLinkPageUrl}?error=${PENDING_LINK_ERROR_CODES.expired}`);
  }
  const [row, session] = await Promise.all([
    getPendingLinkBySecret(secret),
    getUserFromSessionForCredentialIssuance(),
  ]);
  if (!row) {
    await clearPendingLinkCookie();
    return redirectTo(`${pendingLinkPageUrl}?error=${PENDING_LINK_ERROR_CODES.expired}`);
  }
  // A session that could not be checked is not a missing one: the retryable 503 keeps the
  // pending link and its cookie for the retry.
  if (session.sessionCheckUnavailable) {
    return browserProblemResponse({
      status: 503,
      retryAfterSeconds: session.sessionCheckUnavailable.retryAfterSeconds,
      title: 'Sign-in could not be checked',
      message: 'Nothing changed and this link is kept. Try again in a moment.',
      tone: 'warning',
      primaryAction: { kind: 'link', label: 'Try again', href: '/api/auth/pending-link/complete' },
    });
  }
  const sessionUser = session.user;
  if (!sessionUser) {
    return redirectTo(`${pendingLinkPageUrl}?error=${PENDING_LINK_ERROR_CODES.sessionRequired}`);
  }
  if (sessionUser.id !== row.kilo_user_id) {
    return redirectTo(`${pendingLinkPageUrl}?error=${PENDING_LINK_ERROR_CODES.wrongAccount}`);
  }
  return redirectTo(`${pendingLinkPageUrl}?confirm=1`);
});

export const POST = withRestTiming('/api/auth/pending-link/complete', async (request: Request) => {
  // A refusal is recorded here; the link itself is recorded by
  // recordSignInMethodChange when completePendingLink attaches it.
  const attempt: AuthAuditAttempt = { action: 'auth.sign_in_method.link' };
  return auditAuthRoute(
    authAuditRequestFromHeaders(request.headers, '/api/auth/pending-link/complete'),
    attempt,
    () => attachPendingLink(request, attempt)
  );
});

async function attachPendingLink(request: Request, attempt: AuthAuditAttempt): Promise<Response> {
  if (!isSameOriginSubmission(request)) {
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.invalidOrigin },
      { status: 403 }
    );
  }

  const secret = await readPendingLinkSecret();
  if (!secret) {
    await clearPendingLinkCookie();
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.expired },
      { status: 404 }
    );
  }
  const [row, session] = await Promise.all([
    getPendingLinkBySecret(secret),
    getUserFromSessionForCredentialIssuance(),
  ]);
  if (!row) {
    await clearPendingLinkCookie();
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.expired },
      { status: 404 }
    );
  }
  attempt.userId = row.kilo_user_id;
  attempt.method = row.provider;

  const sessionUser = session.user;
  // A refusal row hashes the email of the account the link names; the session
  // already holds it when it is that account. A failed read leaves the hash
  // out; the refusal is answered unchanged.
  if (sessionUser?.id === row.kilo_user_id) {
    attempt.email = sessionUser.google_user_email;
  } else {
    try {
      attempt.email = (await findUserById(row.kilo_user_id))?.google_user_email ?? null;
    } catch (error) {
      captureException(error, { tags: { operation: 'pending_link_audit_email' } });
    }
  }
  if (session.sessionCheckUnavailable) {
    attempt.failureReason = 'session_check_unavailable';
    return session.authFailedResponse;
  }
  if (!sessionUser) {
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.sessionRequired },
      { status: 401 }
    );
  }

  if (sessionUser.id !== row.kilo_user_id) {
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: PENDING_LINK_ERROR_CODES.wrongAccount },
      { status: 403 }
    );
  }
  const { refusal: policyRefusal, ssoAuthority } = await authorizeSignInMethodChange({
    user: sessionUser,
    change: 'link',
    provider: row.provider,
  });
  if (policyRefusal) return refused(policyRefusal, 403);

  if (row.kind === 'existing_account') {
    const refusal = await refuseUnprovenExistingAccountLink(
      request,
      row,
      sessionUser,
      session.webSessionId,
      attempt
    );
    if (refusal) return refusal;
  }

  const completed = await completePendingLink(secret, sessionUser.id, ssoAuthority);
  if (completed.status === 'failed') {
    if (
      completed.reason === PENDING_LINK_ERROR_CODES.expired &&
      !(await isPendingLinkLive(secret))
    ) {
      await clearPendingLinkCookie();
    }
    return NextResponse.json<PendingLinkErrorResponse>(
      { error: completed.reason },
      { status: completed.reason === PENDING_LINK_ERROR_CODES.expired ? 404 : 403 }
    );
  }

  await clearPendingLinkCookie();
  attempt.skipSuccessRow = true;
  return NextResponse.json<PendingLinkCompleteResponse>({
    redirectTo: redirectTargetFor(row.kind, completed.provider, row.callback_path),
  });
}
