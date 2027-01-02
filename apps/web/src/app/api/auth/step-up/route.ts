import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import * as z from 'zod';

import type { PasskeyOptionsEnvelope } from '@kilocode/app-shared/auth';

import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { checkFirewallRateLimit, firewallRateLimitRefusal } from '@/lib/auth/firewall-rate-limit';
import { authenticationResponseSchema } from '@/lib/auth/passkey-response';
import { getWebRelyingParty } from '@/lib/auth/passkey';
import {
  createStepUpOptions,
  StepUpVerificationError,
  verifyStepUp,
} from '@/lib/auth/session-step-up';
import { getUserFromSessionForStepUp } from '@kilocode/web-shared/lib/user/server';
import { PRIVILEGED_ACTION_CLASSES } from '@kilocode/web-shared/lib/admin/privileged-access';
import { stepUpOperationSchema } from '@kilocode/web-shared/lib/admin/step-up-binding';
import { reportStepUpFailure } from '@kilocode/web-shared/lib/admin/step-up-observation';
import { adminNetworkRefusalFor } from '@kilocode/web-shared/lib/admin/admin-network';
import { PASSKEY_STEP_UP_ERROR_CODES } from '@kilocode/web-shared/lib/auth/passkey-step-up-error-codes';

/**
 * Firewall rate-limit rule ids, created in the Vercel project. Until a rule
 * exists, `checkFirewallRateLimit` reports it and returns `unavailable`; the
 * route fails closed with 503 RATE_LIMIT_UNAVAILABLE.
 */
const STEP_UP_OPTIONS_RATE_LIMIT_ID = 'admin-step-up-options';
const STEP_UP_VERIFY_RATE_LIMIT_ID = 'admin-step-up-verify';
const MAX_STEP_UP_BODY_BYTES = 64 * 1024;

const requestSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('options'),
    actionClass: z.enum(PRIVILEGED_ACTION_CLASSES).optional(),
    binding: stepUpOperationSchema.nullish(),
  }),
  z.object({
    action: z.literal('verify'),
    challengeId: z.uuid(),
    response: authenticationResponseSchema,
    actionClass: z.enum(PRIVILEGED_ACTION_CLASSES).optional(),
    binding: stepUpOperationSchema.nullish(),
  }),
]);

function rateLimitKey(action: 'options' | 'verify', userId: string): string {
  return `admin-step-up-${action}:${userId}`;
}

/**
 * Session-bound MFA step-up for browser sessions.
 *
 * Security boundaries:
 * - Any `Authorization` header is refused: a bearer credential has no browser
 *   session to bind a proof to.
 * - The request must carry the exact web Origin. A native app or another site
 *   cannot complete a step-up even with a stolen session cookie.
 * - The caller must be a platform admin with a `webSessionId` claim minted at
 *   sign-in; a legacy session is told to sign in again.
 *
 * Error contract: 400 invalid request, 401 `{ error }` with a stable
 * `StepUpVerificationError` code (including `SESSION_UNBOUND`), 403 missing or
 * foreign Origin, 403 `ADMIN_NETWORK_DENIED` (off the corporate network,
 * retryable) or `ADMIN_NETWORK_NOT_CONFIGURED` (no usable allowlist, or not
 * running on Vercel), 429 rate limited, 503 rate limiter unavailable.
 */
export async function POST(request: NextRequest) {
  if (request.headers.has('authorization')) {
    return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
  }

  const { expectedOrigin } = getWebRelyingParty();
  if (request.headers.get('origin') !== expectedOrigin) {
    return NextResponse.json({ error: 'INVALID_ORIGIN' }, { status: 403 });
  }

  const { user, authFailedResponse, adminNetworkDenial, webSessionId, webSessionPepper } =
    await getUserFromSessionForStepUp();
  if (adminNetworkDenial) {
    return NextResponse.json(
      { error: adminNetworkRefusalFor(adminNetworkDenial).code },
      { status: 403 }
    );
  }
  if (authFailedResponse) {
    return authFailedResponse;
  }
  if (!user) {
    return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
  }
  if (!webSessionId) {
    return NextResponse.json(
      { error: PASSKEY_STEP_UP_ERROR_CODES.sessionUnbound },
      { status: 401 }
    );
  }

  let body: unknown;
  try {
    body = await readBoundedJson(request, MAX_STEP_UP_BODY_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return NextResponse.json({ error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
    }
    throw error;
  }
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 });
  }

  const action = parsed.data.action;
  const limit = await checkFirewallRateLimit(
    action === 'options' ? STEP_UP_OPTIONS_RATE_LIMIT_ID : STEP_UP_VERIFY_RATE_LIMIT_ID,
    {
      source: `admin_step_up_${action}`,
      request,
      rateLimitKey: rateLimitKey(action, user.id),
    }
  );
  const refusal = firewallRateLimitRefusal(limit);
  if (refusal) return refusal;

  try {
    // The dialog echoes the class and operation a refusal named. With neither,
    // the request is the plain session step-up that refreshes the dialog status.
    const actionClass = parsed.data.actionClass ?? 'platform_read';
    const binding = parsed.data.binding ?? null;

    if (parsed.data.action === 'options') {
      const { challengeId, options } = await createStepUpOptions({
        userId: user.id,
        webSessionId,
        actionClass,
        binding,
      });
      return NextResponse.json({
        challengeId,
        options,
      } satisfies PasskeyOptionsEnvelope<typeof options>);
    }

    const proof = await verifyStepUp({
      userId: user.id,
      webSessionId,
      webSessionPepper,
      challengeId: parsed.data.challengeId,
      response: parsed.data.response,
      actionClass,
      binding,
    });
    return NextResponse.json({ verified: true, expiresAt: proof.expires_at });
  } catch (error) {
    if (error instanceof StepUpVerificationError) {
      return NextResponse.json({ error: error.code }, { status: 401 });
    }
    // Drizzle errors carry statement parameters, including session hashes and
    // challenges. Report only the error shape and return an opaque failure.
    reportStepUpFailure('admin_step_up_route', error);
    return NextResponse.json({ error: 'STEP_UP_UNAVAILABLE' }, { status: 503 });
  }
}
