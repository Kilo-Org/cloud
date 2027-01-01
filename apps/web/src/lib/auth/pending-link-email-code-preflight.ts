import 'server-only';
import { NextResponse } from 'next/server';
import { PENDING_LINK_ERROR_CODES, type PendingLinkErrorResponse } from '@kilocode/app-shared/auth';
import type { PendingAuthLink, User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { accountMailboxProofStanding } from '@/lib/user';
import { checkDomainSignInEligibility } from '@/lib/auth/email-signin-eligibility';
import { getPendingLinkBySecret, readPendingLinkSecret } from '@/lib/auth/pending-link';
import type { AuthAuditAttempt } from '@/lib/auth/auth-audit';

export type PendingLinkEmailCodePreflightResult =
  | { ok: true; secret: string; row: PendingAuthLink; user: User }
  | { ok: false; response: Response };

export async function preflightPendingLinkEmailCode(options?: {
  attempt?: AuthAuditAttempt;
  beforeDomainEligibility?: (user: User) => Promise<Response | null>;
}): Promise<PendingLinkEmailCodePreflightResult> {
  const attempt = options?.attempt;
  const secret = await readPendingLinkSecret();
  const row = secret ? await getPendingLinkBySecret(secret) : null;
  if (!secret || !row) {
    return {
      ok: false,
      response: NextResponse.json<PendingLinkErrorResponse>(
        { error: PENDING_LINK_ERROR_CODES.expired },
        { status: 404 }
      ),
    };
  }
  if (attempt) {
    attempt.userId = row.kilo_user_id;
    attempt.method = row.provider;
  }
  if (!row.email_code_allowed) {
    return {
      ok: false,
      response: NextResponse.json<PendingLinkErrorResponse>(
        { error: PENDING_LINK_ERROR_CODES.emailCodeNotAllowed },
        { status: 403 }
      ),
    };
  }

  const user = await findUserById(row.kilo_user_id);
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json<PendingLinkErrorResponse>(
        { error: PENDING_LINK_ERROR_CODES.expired },
        { status: 404 }
      ),
    };
  }
  if (attempt) {
    attempt.email = user.google_user_email;
  }
  if (isBlockedAccount(user)) {
    return {
      ok: false,
      response: NextResponse.json<PendingLinkErrorResponse>(
        { error: PENDING_LINK_ERROR_CODES.blocked },
        { status: 403 }
      ),
    };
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
    return {
      ok: false,
      response: NextResponse.json<PendingLinkErrorResponse>(
        { error: PENDING_LINK_ERROR_CODES.emailCodeNotAllowed },
        { status: 403 }
      ),
    };
  }
  if (options?.beforeDomainEligibility) {
    const earlyResponse = await options.beforeDomainEligibility(user);
    if (earlyResponse) return { ok: false, response: earlyResponse };
  }
  const settledEligibility = await domainResult;
  if (settledEligibility.status === 'rejected') throw settledEligibility.reason;
  const eligibility = settledEligibility.value;
  if (!eligibility.ok) {
    return {
      ok: false,
      response: NextResponse.json<PendingLinkErrorResponse>(
        { error: eligibility.errorCode },
        { status: eligibility.status }
      ),
    };
  }

  return { ok: true, secret, row, user };
}
