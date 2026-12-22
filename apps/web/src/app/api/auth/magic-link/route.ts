import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { createMagicLinkToken } from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { sendMagicLinkEmail } from '@kilocode/web-shared/lib/email';
import { verifyTurnstileJWT } from '@/lib/auth/verify-turnstile-jwt';
import * as z from 'zod';
import { checkEmailSignInEligibility } from '@/lib/auth/email-signin-eligibility';
import { isSameOriginSubmission } from '@/lib/auth/same-origin';
import { isValidCallbackPath } from '@/lib/getSignInCallbackUrl';
import { safeReturnPath } from '@kilocode/web-shared/lib/uts-bff/browser-session';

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
  const turnstileResult = await verifyTurnstileJWT('magic-link', 'auth');
  if (!turnstileResult.success) {
    return turnstileResult.response;
  }

  const eligibility = await checkEmailSignInEligibility(email, request);
  if (eligibility.ok) {
    const magicLink = await createMagicLinkToken(email);
    const result = await sendMagicLinkEmail(magicLink, callbackUrl);
    if (!result.sent) {
      return NextResponse.json(
        { success: false, error: 'An internal error occurred. Please try again later.' },
        { status: 500 }
      );
    }
  } else if (
    eligibility.errorCode !== 'INVALID_EMAIL' &&
    eligibility.errorCode !== 'BLOCKED' &&
    eligibility.errorCode !== 'EMAIL-SIGNUP-DISABLED'
  ) {
    return NextResponse.json(eligibility.body, { status: eligibility.status });
  }

  return NextResponse.json({
    success: true,
    message: 'Magic link sent to your email',
  });
}
