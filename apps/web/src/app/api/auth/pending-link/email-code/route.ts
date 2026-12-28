import { NextResponse } from 'next/server';
import {
  PENDING_LINK_ERROR_CODES,
  type PendingLinkEmailCodeResponse,
  type PendingLinkErrorResponse,
} from '@kilocode/app-shared/auth';
import { deleteSignInCode } from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { MAGIC_LINK_TOKEN_PURPOSE } from '@kilocode/web-shared/lib/auth/email-code-policy';
import { sendAccountLinkCodeEmail } from '@kilocode/web-shared/lib/email';
import { AUTH_PROVIDER_DISPLAY_NAMES } from '@kilocode/web-shared/lib/auth/constants';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { accountMailboxProofStanding } from '@/lib/user';
import {
  checkDomainSignInEligibility,
  isSendBudgetRefused,
} from '@/lib/auth/email-signin-eligibility';
import {
  getPendingLinkBySecret,
  issuePendingLinkEmailCode,
  readPendingLinkSecret,
  releaseEmailCodeSend,
} from '@/lib/auth/pending-link';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';

export const POST = withRestTiming(
  '/api/auth/pending-link/email-code',
  async (request: Request) => {
    if (!isSameOriginSubmission(request)) {
      return NextResponse.json<PendingLinkErrorResponse>(
        { error: PENDING_LINK_ERROR_CODES.invalidOrigin },
        { status: 403 }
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

    if (await isSendBudgetRefused(user.google_user_email, request)) {
      return NextResponse.json<PendingLinkErrorResponse>(
        {
          error: PENDING_LINK_ERROR_CODES.rateLimited,
          message: 'Too many codes requested. Try again later.',
        },
        { status: 429 }
      );
    }

    const settledDomain = await domainResult;
    if (settledDomain.status === 'rejected') throw settledDomain.reason;
    if (!settledDomain.value.ok) {
      return NextResponse.json<PendingLinkErrorResponse>(
        { error: settledDomain.value.errorCode },
        { status: settledDomain.value.status }
      );
    }

    const issued = await issuePendingLinkEmailCode(secret, user.google_user_email);
    if (issued.status === 'expired') {
      return NextResponse.json<PendingLinkErrorResponse>(
        { error: PENDING_LINK_ERROR_CODES.expired },
        { status: 404 }
      );
    }
    if (issued.status === 'too_many_codes') {
      return NextResponse.json<PendingLinkErrorResponse>(
        {
          error: PENDING_LINK_ERROR_CODES.tooManyCodes,
          message: 'No more codes can be sent for this request.',
        },
        { status: 429 }
      );
    }

    const { code } = issued;
    const result = await sendAccountLinkCodeEmail(
      user.google_user_email,
      code,
      AUTH_PROVIDER_DISPLAY_NAMES[row.provider]
    );
    if (!result.sent) {
      await releaseEmailCodeSend(secret);
      await deleteSignInCode(user.google_user_email, code, MAGIC_LINK_TOKEN_PURPOSE.accountLink);
      return NextResponse.json<PendingLinkErrorResponse>(
        {
          error: PENDING_LINK_ERROR_CODES.emailDeliveryFailed,
          message: 'The code could not be sent. Try again.',
        },
        { status: 502 }
      );
    }
    return NextResponse.json<PendingLinkEmailCodeResponse>({ sent: true });
  }
);
