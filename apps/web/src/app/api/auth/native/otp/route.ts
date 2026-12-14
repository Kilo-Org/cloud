import { NextResponse } from 'next/server';
import {
  createSignInCode,
  deleteSignInCode,
} from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { sendSignInCodeEmail } from '@kilocode/web-shared/lib/email';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import * as z from 'zod';
import { checkEmailSignInEligibility } from '@/lib/auth/email-signin-eligibility';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';

const requestSchema = z.object({
  email: z.string().email(),
});

/**
 * Minimum response time for enumeration resistance.
 * Measured eligible median 21.4 ms, maximum 53.0 ms; 250 ms leaves room for
 * slower production databases while keeping latency invisible to a user typing.
 */
const RESPONSE_FLOOR_MS = 250;

async function enforceResponseFloor(startTime: number): Promise<void> {
  const elapsed = Date.now() - startTime;
  if (elapsed < RESPONSE_FLOOR_MS) {
    await new Promise(resolve => setTimeout(resolve, RESPONSE_FLOOR_MS - elapsed));
  }
}

/**
 * API route to request an email sign-in code for native mobile sign-in.
 * Validates eligibility, issues a 6-digit code, and emails it.
 *
 * Enumeration resistance: an address rejected by the signup email rules or by
 * the domain blacklist gets the same 200 { success: true, challengeId } as an
 * eligible one. It stores a nonredeemable challenge, so verification applies
 * the same attempt limit. The code step offers other sign-in methods
 * beside the resend action. EMAIL-SIGNUP-DISABLED still delivers the code so
 * the exchange can return the sign-up step-up to shipped apps.
 *
 * The response diverges only where the client must act on the outcome: 400
 * INVALID_REQUEST when the body carries no valid email, 429 when the address
 * or the caller is rate limited, 403 with ssoOrganizationId (or 503 when the
 * domain's SSO is misconfigured) when the domain requires SSO, and 500
 * EMAIL_DELIVERY_FAILED for an eligible address whose email cannot be sent.
 */
export const POST = withRestTiming('/api/auth/native/otp', async (request: Request) => {
  const startTime = Date.now();

  let body: unknown;
  try {
    body = await readBoundedJson(request, 8 * 1024);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return NextResponse.json({ error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
  }
  const validation = requestSchema.safeParse(body);

  if (!validation.success) {
    await enforceResponseFloor(startTime);
    return NextResponse.json({ success: false, error: 'INVALID_REQUEST' }, { status: 400 });
  }

  const { email } = validation.data;

  const eligibility = await checkEmailSignInEligibility(email, request);
  // Deliver the code so the response does not reveal account existence; the
  // token exchange refuses the signup with a step-up shipped apps can render.
  if (!eligibility.ok && eligibility.errorCode !== 'EMAIL-SIGNUP-DISABLED') {
    if (eligibility.errorCode === 'INVALID_EMAIL' || eligibility.errorCode === 'BLOCKED') {
      const { challengeId } = await createSignInCode(getDeliveredEmailAddress(email), {
        decoy: true,
      });
      await enforceResponseFloor(startTime);
      return NextResponse.json({ success: true, challengeId });
    }
    await enforceResponseFloor(startTime);
    return NextResponse.json(
      {
        success: false,
        error: eligibility.errorCode,
        ...(typeof eligibility.body.ssoOrganizationId === 'string'
          ? { ssoOrganizationId: eligibility.body.ssoOrganizationId }
          : {}),
      },
      { status: eligibility.status }
    );
  }

  // The code is bound to the address it is delivered to, so both use the same
  // trimmed, lowercased string; a plus suffix or Gmail dots stay part of it.
  const codeEmail = getDeliveredEmailAddress(email);
  const { code, challengeId } = await createSignInCode(codeEmail);
  const result = await sendSignInCodeEmail(codeEmail, code);
  if (!result.sent) {
    await deleteSignInCode(codeEmail, code);
    await enforceResponseFloor(startTime);
    return NextResponse.json(
      {
        success: false,
        error: 'EMAIL_DELIVERY_FAILED',
      },
      { status: 500 }
    );
  }

  await enforceResponseFloor(startTime);
  return NextResponse.json({ success: true, challengeId });
});
