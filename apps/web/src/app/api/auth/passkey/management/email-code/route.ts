import { NextResponse } from 'next/server';
import * as z from 'zod';

import { PASSKEY_MANAGEMENT_ERROR_CODES } from '@kilocode/app-shared/auth';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import {
  createSignInCode,
  deleteSignInCode,
} from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { MAGIC_LINK_TOKEN_PURPOSE } from '@kilocode/web-shared/lib/auth/email-code-policy';
import { sendSignInCodeEmail } from '@kilocode/web-shared/lib/email';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import {
  checkDomainSignInEligibility,
  isSendBudgetRefused,
} from '@/lib/auth/email-signin-eligibility';
import {
  persistVerifiedNativeAdmission,
  verifyNativeAdmissionOrRefuse,
} from '@/lib/auth/native-admission-gate';
import { callerAddressFromHeaders } from '@/lib/auth/caller-address';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { admitPasskeyManagementCaller } from '@/lib/auth/passkey-management';

const EMAIL_CODE_PATH = '/api/auth/passkey/management/email-code';

const requestSchema = z.object({
  admission: z.unknown().optional(),
});

/**
 * Issue a purpose-bound `passkey_management` 6-digit email verification code
 * for the authenticated native mobile session's own account.
 *
 * Requiring the caller's native bearer and device admission proof keeps
 * unauthenticated callers from triggering or overwriting passkey-management
 * codes, and storing the code with purpose `passkey_management` prevents it
 * from being redeemed at `/api/auth/native/token`, account deletion, or
 * OAuth account linking.
 */
export const POST = withRestTiming(EMAIL_CODE_PATH, async (request: Request) => {
  const caller = await admitPasskeyManagementCaller(request, EMAIL_CODE_PATH);
  if (!caller.ok) return caller.response;
  const { user } = caller;

  let body: unknown;
  try {
    body = await readBoundedJson(request, 64 * 1024);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return NextResponse.json(
      { error: PASSKEY_MANAGEMENT_ERROR_CODES.payloadTooLarge },
      { status: 413 }
    );
  }
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: PASSKEY_MANAGEMENT_ERROR_CODES.invalidRequest },
      { status: 400 }
    );
  }

  if (await isSendBudgetRefused(user.google_user_email, request)) {
    return NextResponse.json(
      { error: PASSKEY_MANAGEMENT_ERROR_CODES.rateLimited },
      { status: 429 }
    );
  }

  const admission = await verifyNativeAdmissionOrRefuse(parsed.data, {
    recovery: true,
    callerAddress: callerAddressFromHeaders(request.headers),
  });
  if (!admission.ok) return admission.response;
  const persisted = await persistVerifiedNativeAdmission(user.id, admission.verification);
  if (!persisted.ok) return persisted.response;

  const eligibility = await checkDomainSignInEligibility(user.google_user_email);
  if (!eligibility.ok) {
    return NextResponse.json(
      {
        error: eligibility.errorCode,
        ...(eligibility.ssoOrganizationId
          ? { ssoOrganizationId: eligibility.ssoOrganizationId }
          : {}),
      },
      { status: eligibility.status }
    );
  }

  const codeEmail = getDeliveredEmailAddress(user.google_user_email);
  const { code, challengeId } = await createSignInCode(codeEmail, {
    purpose: MAGIC_LINK_TOKEN_PURPOSE.passkeyManagement,
  });
  const result = await sendSignInCodeEmail(codeEmail, code);
  if (!result.sent) {
    await deleteSignInCode(codeEmail, code, MAGIC_LINK_TOKEN_PURPOSE.passkeyManagement);
    return NextResponse.json(
      { error: PASSKEY_MANAGEMENT_ERROR_CODES.emailDeliveryFailed },
      { status: 500 }
    );
  }

  return NextResponse.json(
    { success: true, challengeId },
    { status: 200, headers: { 'Cache-Control': 'no-store' } }
  );
});
