import {
  legacyCredentialIssuanceRefusal,
  retiredLegacyCredentialIssuanceResponse,
} from '@/lib/auth/legacy-credential-issuance';
import { NextResponse } from 'next/server';
import {
  approveDeviceAuthRequest,
  DEVICE_AUTH_REFUSAL_CODES,
  DeviceAuthRefusalError,
  LegacyDeviceApprovalRetiredError,
  refusalCopyFor,
  type ApprovedDeviceAuthRequest,
  type DeviceAuthRefusalCode,
} from '@/lib/device-auth/device-auth';
import {
  recognisedClientLabel,
  scheduleSecurityNotice,
  securityNoticeRequestFromHeaders,
} from '@/lib/security-notices';
import type { DeviceSignInRequester } from '@kilocode/web-shared/lib/email';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import * as z from 'zod';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import {
  auditAuthRoute,
  authAuditRequestFromHeaders,
  isAuthAuditLockout,
  type AuthAuditAttempt,
} from '@/lib/auth/auth-audit';
import { checkFirewallRateLimit, firewallRateLimitRefusal } from '@/lib/auth/firewall-rate-limit';
import crypto from 'node:crypto';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { EMAIL_VERIFICATION_CODE_PATTERN } from '@kilocode/app-shared/auth';

const DEVICE_AUTH_APPROVE_RATE_LIMIT_ID = 'device-auth-deny';

const TokensSchema = z.object({
  code: z.string().min(1).max(512),
  /**
   * The client the approval page showed and the approver confirmed. Required
   * for a request that names a requesting client, ignored otherwise.
   */
  confirmed_client_id: z.string().min(1).optional(),
  /**
   * The approver's choice for a request carrying a pending account link:
   * true attaches it on consumption, false approves without attaching.
   * Required when the request carries a live pending link.
   */
  add_pending_link: z.boolean().optional(),
  /**
   * The code emailed for adding the pending link, and its challenge. Required
   * to add a pending link to an existing account.
   */
  pending_link_code: z.string().regex(EMAIL_VERIFICATION_CODE_PATTERN).optional(),
  pending_link_challenge_id: z.uuid().optional(),
});

/** The HTTP status each approval refusal answers with. A refusal missing here is a bug, not a 500. */
const APPROVAL_REFUSAL_STATUS: Partial<Record<DeviceAuthRefusalCode, number>> = {
  [DEVICE_AUTH_REFUSAL_CODES.requestNotFound]: 404,
  [DEVICE_AUTH_REFUSAL_CODES.requestExpired]: 410,
  [DEVICE_AUTH_REFUSAL_CODES.requestNotPending]: 409,
  [DEVICE_AUTH_REFUSAL_CODES.approverUnavailable]: 403,
  [DEVICE_AUTH_REFUSAL_CODES.clientConfirmationMismatch]: 409,
  [DEVICE_AUTH_REFUSAL_CODES.pendingLinkChoiceRequired]: 409,
  [DEVICE_AUTH_REFUSAL_CODES.pendingLinkCodeInvalid]: 400,
  [DEVICE_AUTH_REFUSAL_CODES.pendingLinkCodeLocked]: 429,
  [DEVICE_AUTH_REFUSAL_CODES.pendingLinkReauthRequired]: 403,
};

/**
 * How the approval notice names the device that asked to sign in. A
 * requesting client name is chosen by the requesting device itself, before
 * anyone signs in, so the email and the push show it only quoted and
 * attributed to that device ("named itself …"), cut short and with any quote
 * mark inside it replaced. Without one, the notice shows a recognised client
 * kind or a parsed browser label from the stored user agent, never the raw
 * header.
 */
function requesterFor(request: ApprovedDeviceAuthRequest): DeviceSignInRequester {
  if (request.requestingClientName) {
    return { kind: 'self_named', name: request.requestingClientName };
  }
  const label = recognisedClientLabel(request.userAgent);
  return label === null ? { kind: 'unidentified' } : { kind: 'recognised', label };
}

export const POST = withRestTiming('/api/device-auth/tokens', async (request: Request) => {
  const attempt: AuthAuditAttempt = { action: 'auth.device_auth.approve' };
  return auditAuthRoute(
    authAuditRequestFromHeaders(request.headers, '/api/device-auth/tokens'),
    attempt,
    () => approve(request, attempt)
  );
});

async function approve(request: Request, attempt: AuthAuditAttempt): Promise<Response> {
  const refusal = legacyCredentialIssuanceRefusal();
  if (refusal) return refusal;

  const origin = request.headers.get('origin');
  if (origin !== new URL(APP_URL).origin) {
    attempt.failureReason = 'invalid_origin';
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
  }

  const session = await getUserFromSessionForCredentialIssuance();
  const { user, authFailedResponse } = session;

  if (authFailedResponse) {
    return authFailedResponse;
  }
  attempt.userId = user.id;

  // The same firewall rule the viewer-deny path counts, keyed on a digest of
  // the approver: a held session cannot spend unbounded approval attempts.
  // The shared helper strips credential headers before the firewall call and
  // fails closed when the limiter cannot answer.
  const approveLimit = await checkFirewallRateLimit(DEVICE_AUTH_APPROVE_RATE_LIMIT_ID, {
    source: 'device_auth_approve',
    request,
    rateLimitKey: crypto
      .createHmac('sha256', await readNextAuthSecret())
      .update(user.id)
      .digest('base64url'),
    unavailableOnThrow: true,
  });
  const approveRefusal = firewallRateLimitRefusal(approveLimit);
  if (approveRefusal) {
    attempt.failureReason = approveLimit === 'limited' ? 'rate_limited' : 'rate_limit_unavailable';
    return approveRefusal;
  }

  let body: unknown;
  try {
    body = await readBoundedJson(request, 8 * 1024);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    attempt.failureReason = 'payload_too_large';
    return NextResponse.json({ error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
  }
  const validation = TokensSchema.safeParse(body);
  if (!validation.success) {
    attempt.failureReason = 'invalid_request';
    return NextResponse.json(
      { error: 'Invalid request body', details: validation.error.issues },
      { status: 400 }
    );
  }

  const {
    code,
    confirmed_client_id: confirmedClientId,
    add_pending_link: addPendingLink,
    pending_link_code: pendingLinkCode,
    pending_link_challenge_id: pendingLinkChallengeId,
  } = validation.data;

  let approved: ApprovedDeviceAuthRequest;
  try {
    approved = await approveDeviceAuthRequest(code, user.id, {
      ...(confirmedClientId ? { confirmedClientId } : {}),
      ...(addPendingLink !== undefined ? { addPendingLink } : {}),
      ...(addPendingLink
        ? {
            pendingLinkProof: {
              email: user.google_user_email,
              webSessionId: session.webSessionId,
              ...(pendingLinkCode ? { code: pendingLinkCode } : {}),
              ...(pendingLinkChallengeId ? { challengeId: pendingLinkChallengeId } : {}),
            },
          }
        : {}),
    });
    attempt.metadata = { deviceAuthRequestId: approved.id };
  } catch (error) {
    if (error instanceof LegacyDeviceApprovalRetiredError) {
      return retiredLegacyCredentialIssuanceResponse();
    }
    if (error instanceof DeviceAuthRefusalError) {
      if (error.requestId) attempt.metadata = { deviceAuthRequestId: error.requestId };
      if (isAuthAuditLockout(error)) attempt.lockout = true;
      const status = APPROVAL_REFUSAL_STATUS[error.code];
      if (status !== undefined) {
        return NextResponse.json(
          { error: error.code, message: refusalCopyFor(error.code) },
          { status }
        );
      }
    }
    throw error;
  }

  await scheduleSecurityNotice(
    user,
    {
      type: 'device_sign_in_approved',
      deviceAuthRequestId: approved.id,
      requester: requesterFor(approved),
      requestIp: approved.ipAddress,
    },
    securityNoticeRequestFromHeaders(request.headers)
  );

  return NextResponse.json({ success: true });
}
