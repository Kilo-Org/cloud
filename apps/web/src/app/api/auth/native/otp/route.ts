import { NextResponse } from 'next/server';
import { captureMessage } from '@sentry/nextjs';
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
import {
  ADMISSION_REQUIRED,
  classifyAdmissionPayload,
  countAdmissionCondition,
  KeyCollisionError,
  PlayIntegrityDecodeBudgetExhaustedError,
  reportAttestedKeyCollision,
  rollAdmissionWindowIfNeeded,
  verifyAdmissionAsync,
} from '@/lib/auth/native-admission';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';

const requestSchema = z.object({
  email: z.string().email(),
  admission: z.unknown().optional(),
});

type OtpAdmissionCheck =
  | { kind: 'absent' }
  | { kind: 'present-valid' }
  | { kind: 'present-invalid' }
  | { kind: 'present-unavailable'; retryAfterSeconds?: number };

/**
 * Zero-downtime expand for device-proof admission on OTP issuance: shipped
 * clients that send no `admission` keep the legacy flow, but a client that
 * sends one is gated on it. It mirrors `verifyNativeAdmissionOrRefuse`
 * semantics — a malformed or refused proof is a refusal, a provider fault is
 * retryable unavailability, and a present-invalid proof never falls back to
 * the proofless path.
 */
async function checkOtpAdmission(admission: unknown): Promise<OtpAdmissionCheck> {
  if (admission === undefined) return { kind: 'absent' };

  rollAdmissionWindowIfNeeded(Date.now());
  const classified = classifyAdmissionPayload(admission);
  if (!classified.ok) {
    if (classified.reason === 'payload_oversized') {
      countAdmissionCondition('native_admission_oversized');
    }
    countAdmissionCondition('native_admission_missing');
    return { kind: 'present-invalid' };
  }

  try {
    const verified = await verifyAdmissionAsync(classified.payload, {
      budgetTier: 'unauthenticated',
    });
    if (!verified.ok) {
      countAdmissionCondition('native_admission_refused');
      return { kind: 'present-invalid' };
    }
    return { kind: 'present-valid' };
  } catch (error) {
    if (error instanceof KeyCollisionError) {
      reportAttestedKeyCollision();
      return { kind: 'present-invalid' };
    }
    if (error instanceof PlayIntegrityDecodeBudgetExhaustedError) {
      return { kind: 'present-unavailable', retryAfterSeconds: error.retryAfterSeconds };
    }
    captureMessage('native_admission_unavailable');
    return { kind: 'present-unavailable' };
  }
}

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

  const admissionCheck = await checkOtpAdmission(admission);
  if (admissionCheck.kind === 'present-invalid') {
    await enforceResponseFloor(startTime);
    return NextResponse.json({ success: false, error: ADMISSION_REQUIRED }, { status: 403 });
  }
  if (admissionCheck.kind === 'present-unavailable') {
    await enforceResponseFloor(startTime);
    return NextResponse.json(
      { success: false, error: 'ADMISSION_UNAVAILABLE' },
      {
        status: 503,
        ...(admissionCheck.retryAfterSeconds !== undefined
          ? { headers: { 'Retry-After': String(admissionCheck.retryAfterSeconds) } }
          : {}),
      }
    );
  }
  if (admissionCheck.kind === 'absent') {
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
