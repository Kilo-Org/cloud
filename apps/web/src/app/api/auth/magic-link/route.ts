import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { createMagicLinkToken } from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { sendMagicLinkEmail } from '@kilocode/web-shared/lib/email';
import { verifyTurnstileJWT, type TurnstileJwtPayload } from '@/lib/auth/verify-turnstile-jwt';
import * as z from 'zod';
import { checkEmailSignInEligibility } from '@/lib/auth/email-signin-eligibility';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';
import {
  clearTurnstileCookie,
  rotateTurnstileJwtCookie,
  useSecureTurnstileCookies,
} from '@/lib/auth/turnstile-cookie';
import type { TurnstileAction } from '@/lib/auth/turnstile-verification';
import { isValidCallbackPath } from '@/lib/getSignInCallbackUrl';
import { safeReturnPath } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

const MAX_CALLBACK_URL_LENGTH = 2048;

const requestSchema = z.object({
  email: z.string().email(),
  callbackUrl: z
    .string()
    .max(MAX_CALLBACK_URL_LENGTH)
    .refine(value => safeReturnPath(value) !== null && isValidCallbackPath(value), {
      message: 'Invalid callbackUrl',
    })
    .optional(),
});

/**
 * API route to request a magic link.
 * Validates Turnstile token, creates a magic link token, and sends email.
 *
 * For NEW users (signup), enforces:
 * - Email must be lowercase
 * - Email cannot contain a + character
 *
 * For EXISTING users (sign-in), these restrictions are NOT enforced.
 */
export async function POST(request: NextRequest) {
  if (!isSameOriginSubmission(request)) {
    return NextResponse.json({ error: 'INVALID_ORIGIN' }, { status: 403 });
  }

  const body: unknown = await request.json().catch(() => undefined);
  const validation = requestSchema.safeParse(body);

  if (!validation.success) {
    return NextResponse.json({ success: false, error: 'Invalid request data' }, { status: 400 });
  }

  const { email, callbackUrl } = validation.data;
  const turnstileResult = await verifyTurnstileJWT('magic-link', 'magic-link');
  if (!turnstileResult.success) {
    return turnstileResult.response;
  }
  const consumedToken: TurnstileJwtPayload = turnstileResult.token;
  const secureCookies = useSecureTurnstileCookies();
  const finish = async (
    response: NextResponse,
    nextAction?: TurnstileAction
  ): Promise<NextResponse> => {
    if (nextAction !== undefined) {
      await rotateTurnstileJwtCookie(response, consumedToken, nextAction, secureCookies);
    } else {
      clearTurnstileCookie(response, secureCookies);
    }
    return response;
  };

  try {
    const eligibility = await checkEmailSignInEligibility(email, request);
    if (eligibility.ok) {
      const magicLink = await createMagicLinkToken(email);
      const result = await sendMagicLinkEmail(magicLink, callbackUrl);
      if (!result.sent) {
        return await finish(
          NextResponse.json(
            { success: false, error: 'An internal error occurred. Please try again later.' },
            { status: 500 }
          )
        );
      }
    } else if (
      eligibility.errorCode !== 'INVALID_EMAIL' &&
      eligibility.errorCode !== 'BLOCKED' &&
      eligibility.errorCode !== 'EMAIL-SIGNUP-DISABLED'
    ) {
      const ssoOrganizationId =
        typeof eligibility.body.ssoOrganizationId === 'string'
          ? eligibility.body.ssoOrganizationId
          : undefined;
      return await finish(
        NextResponse.json(eligibility.body, { status: eligibility.status }),
        eligibility.errorCode === 'SSO_ERROR' && ssoOrganizationId !== undefined
          ? 'oauth'
          : undefined
      );
    }

    return await finish(
      NextResponse.json({
        success: true,
        message: 'Magic link sent to your email',
      })
    );
  } catch (error) {
    sentryLogger('magic-link', 'error')('Magic link request failed', error);
    const response = NextResponse.json(
      { success: false, error: 'An internal error occurred. Please try again later.' },
      { status: 500 }
    );
    clearTurnstileCookie(response, secureCookies);
    return response;
  }
}
