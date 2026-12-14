import { NextResponse } from 'next/server';
import crypto from 'node:crypto';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { consumeDeviceAuthByDeviceCode } from '@/lib/device-auth/device-auth';
import { withCredentialIssuanceReceipt } from '@/lib/auth/credential-issuance-receipts';
import { checkFirewallRateLimit, firewallRateLimitRefusal } from '@/lib/auth/firewall-rate-limit';
import { callerAddressFromHeaders } from '@/lib/auth/caller-address';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import * as z from 'zod';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import {
  auditAuthRoute,
  authAuditRequestFromHeaders,
  type AuthAuditAttempt,
} from '@/lib/auth/auth-audit';

const TokenBodySchema = z.object({
  deviceCode: z.string().min(1).max(512),
  supportsRefresh: z.boolean().optional(),
});

const DEVICE_AUTH_POLL_RATE_LIMIT_ID = 'device-auth-deny';

/** The poll secret never becomes a rate-limit key in the clear. */
async function pollRateLimitKey(request: Request, deviceCode: string): Promise<string> {
  const digest = crypto
    .createHmac('sha256', await readNextAuthSecret())
    .update(deviceCode)
    .digest('base64url');
  return `${callerAddressFromHeaders(request.headers)}:${digest}`;
}

export const POST = withRestTiming('/api/device-auth/token', async (request: Request) => {
  // A poll that redeems or is refused is a redemption attempt; a pending poll
  // records nothing.
  const attempt: AuthAuditAttempt = { action: 'auth.device_auth.redeem', method: 'device_code' };
  return auditAuthRoute(
    authAuditRequestFromHeaders(request.headers, '/api/device-auth/token'),
    attempt,
    () => redeem(request, attempt)
  );
});

async function redeem(request: Request, attempt: AuthAuditAttempt): Promise<Response> {
  // No legacy-issuance retirement here: retirement stops new approvals, but a
  // device code approved before it stays redeemable.
  let body: unknown;
  try {
    body = await readBoundedJson(request, 8 * 1024);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    attempt.failureReason = 'payload_too_large';
    return NextResponse.json({ error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
  }
  if (body === undefined) {
    attempt.failureReason = 'invalid_json';
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const validation = TokenBodySchema.safeParse(body);
  if (!validation.success) {
    attempt.failureReason = 'invalid_request';
    return NextResponse.json(
      { error: 'Invalid request body', details: validation.error.issues },
      { status: 400 }
    );
  }

  const { deviceCode, supportsRefresh } = validation.data;

  // The same firewall rule the deny/cancel paths count, keyed on the caller
  // address and a digest of the poll secret. The shared helper strips
  // credential headers before the firewall call and fails closed when the
  // limiter cannot answer, so an unanswered poll never reaches the lookup.
  const pollLimit = await checkFirewallRateLimit(DEVICE_AUTH_POLL_RATE_LIMIT_ID, {
    source: 'device_auth_token_poll',
    request,
    rateLimitKey: await pollRateLimitKey(request, deviceCode),
    unavailableOnThrow: true,
  });
  const rateLimitRefusal = firewallRateLimitRefusal(pollLimit);
  if (rateLimitRefusal) {
    attempt.failureReason = pollLimit === 'limited' ? 'rate_limited' : 'rate_limit_unavailable';
    return rateLimitRefusal;
  }

  const result = await consumeDeviceAuthByDeviceCode(deviceCode, { supportsRefresh });
  attempt.userId = result.userId ?? null;
  if (result.requestId) attempt.metadata = { deviceAuthRequestId: result.requestId };

  switch (result.status) {
    case 'pending':
      attempt.skipSuccessRow = true;
      return NextResponse.json({ status: 'pending' }, { status: 202 });

    case 'approved':
      // The redemption consumed the row and minted the returned credentials before this response
      // exists, so a receipt here can only describe a completed issuance.
      return withCredentialIssuanceReceipt(
        NextResponse.json(
          {
            status: 'approved',
            token: result.token,
            ...(result.refreshToken ? { refreshToken: result.refreshToken } : {}),
            ...(result.expiresIn ? { expiresIn: result.expiresIn } : {}),
            userId: result.userId,
            userEmail: result.userEmail,
            ...(result.pendingLink ? { pendingLink: result.pendingLink } : {}),
          },
          { status: 200, headers: { 'Cache-Control': 'no-store' } }
        ),
        { route: 'device_auth_token', returnedRefresh: result.refreshToken !== undefined }
      );

    case 'denied':
      attempt.failureReason = 'denied';
      return NextResponse.json({ status: 'denied' }, { status: 403 });

    case 'expired':
    case 'consumed':
      attempt.failureReason = result.status;
      return NextResponse.json({ status: 'expired' }, { status: 410 });

    default:
      attempt.failureReason = 'unknown_status';
      return NextResponse.json({ error: 'Unknown status' }, { status: 500 });
  }
}
