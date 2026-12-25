import { NextResponse } from 'next/server';
import * as z from 'zod';

import { PASSKEY_MANAGEMENT_OPERATIONS } from '@kilocode/app-shared/auth';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';

import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import {
  persistVerifiedNativeAdmission,
  verifyNativeAdmissionOrRefuse,
} from '@/lib/auth/native-admission-gate';
import { callerAddressFromHeaders } from '@/lib/auth/caller-address';
import { passkeyManagementRateLimitRefusal } from '@/lib/auth/passkey-management-rate-limit';
import {
  admitPasskeyManagementCaller,
  createPasskeyManagementSsoRequest,
} from '@/lib/auth/passkey-management';
import { buildPasskeyApprovalUrl } from '@/lib/auth/passkey-management-approval';

const START_PATH = '/api/auth/passkey/management/sso/start';
const MAX_START_BODY_BYTES = 64 * 1024;

const requestSchema = z.object({
  operation: z.enum(PASSKEY_MANAGEMENT_OPERATIONS),
  admission: z.unknown().optional(),
});

/**
 * Start the browser half of an SSO primary proof for a passkey change.
 *
 * This exists for accounts whose domain requires SSO and that have no passkey
 * to assert, so the email and passkey proofs cannot serve them. It mints no
 * authority: it creates a `pending` request and returns the URL to open. The
 * grant appears only after the browser proves a fresh SSO sign-in for this
 * account and the app collects it.
 *
 * The caller's bearer must be a live device session, and the device proof is
 * verified here rather than on every poll: this is the only leg that writes.
 */
export const POST = withRestTiming(START_PATH, async (request: Request) => {
  const caller = await admitPasskeyManagementCaller(request, START_PATH);
  if (!caller.ok) return caller.response;
  const { user, binding } = caller;

  let rawBody: unknown;
  try {
    rawBody = await readBoundedJson(request, MAX_START_BODY_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return NextResponse.json({ error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
    }
    throw error;
  }
  const parsed = requestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 });
  }

  const limitRefusal = await passkeyManagementRateLimitRefusal(user.id);
  if (limitRefusal) return limitRefusal;

  const admission = await verifyNativeAdmissionOrRefuse(parsed.data, {
    recovery: true,
    callerAddress: callerAddressFromHeaders(request.headers),
  });
  if (!admission.ok) return admission.response;
  const persisted = await persistVerifiedNativeAdmission(user.id, admission.verification);
  if (!persisted.ok) return persisted.response;

  // SSO is a proof only for accounts that must sign in through it. Everyone
  // else proves this change with the email code or a passkey assertion.
  const domain = getLowerDomainFromEmail(user.google_user_email);
  const authority = domain
    ? await resolveSsoAuthorityForDomain(domain)
    : ({ status: 'not_required' } as const);
  if (authority.status === 'misconfigured') {
    return NextResponse.json({ error: 'SSO_ERROR' }, { status: 503 });
  }
  if (authority.status !== 'required') {
    return NextResponse.json({ error: 'SSO_NOT_REQUIRED' }, { status: 403 });
  }

  const pending = await createPasskeyManagementSsoRequest({
    userId: user.id,
    binding,
    operation: parsed.data.operation,
    ssoOrganizationId: authority.sourceOrganizationId,
  });

  const approvalUrl = buildPasskeyApprovalUrl(NEXTAUTH_URL, pending.requestId);

  return NextResponse.json(
    {
      requestId: pending.requestId,
      approvalUrl,
      expiresIn: pending.expiresIn,
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
});
