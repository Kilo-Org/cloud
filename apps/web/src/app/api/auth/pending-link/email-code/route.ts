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
import { isSendBudgetRefused } from '@/lib/auth/email-signin-eligibility';
import { issuePendingLinkEmailCode, releaseEmailCodeSend } from '@/lib/auth/pending-link';
import { preflightPendingLinkEmailCode } from '@/lib/auth/pending-link-email-code-preflight';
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
    const preflight = await preflightPendingLinkEmailCode({
      beforeDomainEligibility: async user => {
        if (await isSendBudgetRefused(user.google_user_email, request)) {
          return NextResponse.json<PendingLinkErrorResponse>(
            {
              error: PENDING_LINK_ERROR_CODES.rateLimited,
              message: 'Too many codes requested. Try again later.',
            },
            { status: 429 }
          );
        }
        return null;
      },
    });
    if (!preflight.ok) return preflight.response;
    const { secret, row, user } = preflight;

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
