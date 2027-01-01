import { NextResponse } from 'next/server';
import {
  createSignInCode,
  deleteSignInCode,
} from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { sendSignInCodeEmail } from '@kilocode/web-shared/lib/email';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import * as z from 'zod';
import {
  checkEmailSignInEligibility,
  isSendBudgetRefused,
} from '@/lib/auth/email-signin-eligibility';
import { countAdmissionCondition } from '@/lib/auth/native-admission';
import {
  evaluateNativeAdmission,
  nativeAdmissionRefusalResponse,
} from '@/lib/auth/native-admission-gate';
import { callerAddressFromHeaders } from '@/lib/auth/caller-address';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import { captureException } from '@sentry/nextjs';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';

const requestSchema = z.object({
  email: z.string().email(),
  admission: z.unknown().optional(),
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
 * The response diverges only where the client must act on the outcome: 413
 * PAYLOAD_TOO_LARGE when the request body exceeds the 64 KiB bound, 400
 * INVALID_REQUEST when the body carries no valid email, 429 when the address
 * or the caller is rate limited, 403 ADMISSION_REQUIRED when a supplied
 * admission proof is malformed or refused, 503 ADMISSION_UNAVAILABLE when
 * admission verification or its decode budget is unavailable, 403 with
 * ssoOrganizationId (or 503 when the domain's SSO is misconfigured) when the
 * domain requires SSO, and 500 EMAIL_DELIVERY_FAILED for an eligible address
 * whose email cannot be sent.
 */
export const POST = withRestTiming('/api/auth/native/otp', async (request: Request) => {
  const startTime = Date.now();

  let body: unknown;
  try {
    body = await readBoundedJson(request, 64 * 1024);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return NextResponse.json({ error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
  }
  const validation = requestSchema.safeParse(body);

  if (!validation.success) {
    await enforceResponseFloor(startTime);
    return NextResponse.json({ success: false, error: 'INVALID_REQUEST' }, { status: 400 });
  }

  const { email, admission } = validation.data;

  // The per-address / per-caller firewall budget runs first, before any
  // admission proof is decoded, so an unauthenticated flood cannot burn Play
  // Integrity decode quota (or Apple attestation work) ahead of the rate
  // limit. Admission still runs strictly before eligibility (SSO-domain and
  // account lookup), code issuance, and mail. `sendBudgetAlreadyChecked`
  // stops eligibility from spending the same firewall allowance twice.
  if (await isSendBudgetRefused(email, request)) {
    await enforceResponseFloor(startTime);
    return NextResponse.json({ success: false, error: 'SIGNUP-RATE-LIMITED' }, { status: 429 });
  }

  // Permanent proofless-client support on OTP issuance (e.g. GrapheneOS /
  // non-Play-Integrity Android): clients that send no `admission` proceed,
  // while clients that send one are gated on it. A malformed or refused proof
  // is a refusal, a provider or decode-budget fault is retryable
  // unavailability, and a present-invalid proof never falls back to proofless.
  const admissionEvaluation = await evaluateNativeAdmission(
    { admission },
    { allowAbsent: true, callerAddress: callerAddressFromHeaders(request.headers) }
  );
  if (admissionEvaluation.kind === 'refused') {
    await enforceResponseFloor(startTime);
    return nativeAdmissionRefusalResponse({
      errorCode: admissionEvaluation.errorCode,
      includeSuccess: true,
    });
  }
  if (admissionEvaluation.kind === 'rate_limited') {
    await enforceResponseFloor(startTime);
    return NextResponse.json(
      { success: false, error: 'SIGNUP-RATE-LIMITED' },
      {
        status: 429,
        headers: { 'Retry-After': String(admissionEvaluation.retryAfterSeconds) },
      }
    );
  }
  if (
    admissionEvaluation.kind === 'budget_exhausted' ||
    admissionEvaluation.kind === 'unavailable'
  ) {
    await enforceResponseFloor(startTime);
    return NextResponse.json({ success: false, error: 'ADMISSION_UNAVAILABLE' }, { status: 503 });
  }
  if (admissionEvaluation.kind === 'absent') {
    countAdmissionCondition('native_otp_without_admission');
  }

  const eligibility = await checkEmailSignInEligibility(email, request, {
    sendBudgetAlreadyChecked: true,
  });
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
  let sent = false;
  try {
    const result = await sendSignInCodeEmail(codeEmail, code);
    sent = result.sent;
  } catch (error) {
    captureException(sanitizeErrorForTelemetry(error, [codeEmail, code]), {
      tags: { route: '/api/auth/native/otp', operation: 'send_sign_in_code_email' },
    });
  }
  if (!sent) {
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
