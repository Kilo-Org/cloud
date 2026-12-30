import { captureException } from '@sentry/nextjs';
import { PENDING_LINK_FAILURES } from '@kilocode/app-shared/auth';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import { linkAccountToExistingUser } from '@/lib/user';
import { authorizeSignInMethodChange } from '@/lib/auth/sign-in-method-change';
import { webAuthProviderId } from '@/lib/auth/uts-signin-identity';
import { settleMirror } from '@/lib/auth/uts-signin-settle';
import { planLinkImport } from '@/lib/auth/uts-signup-import';
import {
  UTS_SIGN_IN_LINK_PATH,
  UTS_SIGN_IN_LINK_SCOPE,
  UtsSignInLinkRequestSchema,
  parseUtsProviderObservedAt,
  type UtsEnvironment,
  type UtsSignInLinkResponse,
} from '@kilocode/uts-contracts';
import { isEmailBlacklisted } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { webAccountCopyEnabled } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import { createUtsImportContinuityReader } from '@kilocode/web-shared/lib/uts-bff/account-import-provider-registration';
import { WebAuthorityHoldUnavailable } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_SIGN_IN_LINK_SCOPE, workload: 'uts', caller: 'uts' }];
const MAX_SIGN_IN_LINK_BODY_BYTES = 32 * 1024;
const SAFE_ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

function errorDetails(error: unknown): {
  name: string;
  status?: number;
  code?: string;
} {
  const record =
    error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : undefined;
  const rawName =
    error instanceof Error
      ? error.name
      : typeof record?.name === 'string'
        ? record.name
        : typeof error;
  const details: { name: string; status?: number; code?: string } = {
    name: SAFE_ERROR_CODE.test(rawName) ? rawName : 'Error',
  };
  if (typeof record?.status === 'number' && Number.isInteger(record.status)) {
    details.status = record.status;
  }
  const cause =
    record?.cause !== null && typeof record?.cause === 'object'
      ? (record.cause as Record<string, unknown>)
      : undefined;
  const rawCode =
    typeof record?.code === 'string'
      ? record.code
      : typeof cause?.code === 'string'
        ? cause.code
        : undefined;
  if (rawCode !== undefined && SAFE_ERROR_CODE.test(rawCode)) {
    details.code = rawCode;
  }
  return details;
}

function json(body: UtsSignInLinkResponse, status = 200): Response {
  return Response.json(body, { status, headers });
}

/**
 * Attaches an OAuth sign-in method UTS authenticated (after Tier A `method_add` gate verification)
 * to an existing Web-managed account, then settles the UTS account mirror so UTS holds the updated
 * `sign_in_methods` copy before redirecting the user back to `/connected-accounts`.
 */
export async function POST(request: Request): Promise<Response> {
  const admission = await verifyInternalServiceCall(request, grants, { outcome: 'retry' });
  if (!admission.ok) return admission.response;

  let rawBody: unknown;
  try {
    rawBody = await readBoundedJson(request, MAX_SIGN_IN_LINK_BODY_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return Response.json({ error: 'payload_too_large' }, { status: 413, headers });
    }
    throw error;
  }
  const parsed = UtsSignInLinkRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return Response.json({ error: 'invalid_request' }, { status: 400, headers });
  }
  if (!webAccountCopyEnabled()) {
    return new Response(null, { status: 404, headers });
  }
  try {
    return await executeLink(parsed.data, admission.deployment.environment);
  } catch (error) {
    captureException(error, {
      tags: { operation: 'uts_sign_in_link', provider: parsed.data.provider },
    });
    return json({ outcome: 'retry' }, 503);
  }
}

async function executeLink(
  input: ReturnType<typeof UtsSignInLinkRequestSchema.parse>,
  environment: UtsEnvironment
): Promise<Response> {
  const webProvider = webAuthProviderId(input.provider);
  const observedAt = parseUtsProviderObservedAt(input.observedAt);

  // Planning is read-only and depends only on the validated request input, parsed observedAt, and
  // deployment environment. Start it before the preflight DB gates so import planning overlaps
  // them, matching the sibling create route. Keep early planning failures handled until the
  // earlier fail-closed gates have answered; awaiting the original promise preserves precedence.
  let readContinuity: ReturnType<typeof createUtsImportContinuityReader> | undefined;
  let planPromise: ReturnType<typeof planLinkImport> | undefined;
  if (observedAt !== null) {
    readContinuity = createUtsImportContinuityReader();
    planPromise = planLinkImport(
      {
        provider: input.provider,
        subject: input.subject,
        email: input.email,
        emailVerified: input.emailVerified,
        clientId: input.clientId,
        hostedDomain: input.hostedDomain,
        observedAt,
        environment,
      },
      { readContinuity }
    );
    void planPromise.catch(() => undefined);
  }

  const user = await findUserById(input.accountId);
  if (!user) return json({ outcome: 'refused', reason: 'account_not_found' });
  if (isBlockedAccount(user)) return json({ outcome: 'refused', reason: 'account_blocked' });

  const { refusal: policyRefusal, ssoAuthority } = await authorizeSignInMethodChange({
    user,
    change: 'link',
    provider: webProvider,
  });
  if (policyRefusal !== null) return json({ outcome: 'sso_required' });

  if (
    (await isEmailBlacklisted(user.google_user_email)) ||
    (input.email !== null && (await isEmailBlacklisted(input.email)))
  ) {
    return json({ outcome: 'refused', reason: 'email_blacklisted' });
  }

  if (observedAt === null || planPromise === undefined || readContinuity === undefined) {
    return json({ outcome: 'refused', reason: 'proof_unavailable' });
  }

  // Gate importability (proof parsing, Anaconda mailbox verification, continuity qualification,
  // and identity-contract validity) before writing to Postgres so a link never wedges the account's
  // UTS mirror snapshot into `unsupported_snapshot`.
  const plan = await planPromise;
  if (!plan.importable) {
    return plan.retry
      ? json({ outcome: 'retry' })
      : json({ outcome: 'refused', reason: plan.reason });
  }

  // Never store an unproven provider address or substitute the account's primary address into
  // `user_auth_provider.email`: downstream readers treat certain rows' email as mailbox-verified.
  const storedEmail = plan.verifiedEmail ?? '';
  const fallbackName = storedEmail ? (storedEmail.split('@')[0] ?? '') : '';
  let result;
  try {
    result = await linkAccountToExistingUser(
      user.id,
      {
        provider: webProvider,
        provider_account_id: plan.providerAccountId,
        google_user_email: storedEmail,
        google_user_name: input.name ?? fallbackName,
        google_user_image_url: input.imageUrl ?? '',
        hosted_domain: plan.hostedDomain,
        display_name: input.name ?? null,
      },
      undefined,
      {
        utsImportProof: plan.proof,
        auditRequest: { route: UTS_SIGN_IN_LINK_PATH, ip: input.clientIp ?? null },
        noticeRequest: {
          actor: 'owner',
          occurredAt: new Date(),
          ip: input.clientIp ?? null,
          location: null,
          device: null,
        },
        ssoAuthority,
        existingUser: user,
      }
    );
  } catch (error) {
    if (error instanceof WebAuthorityHoldUnavailable) {
      return json({ outcome: 'retry' });
    }
    throw error;
  }

  if (!result.success) {
    switch (result.error) {
      case PENDING_LINK_FAILURES.accountAlreadyLinked:
        return json({ outcome: 'method_in_use' });
      case PENDING_LINK_FAILURES.providerAlreadyLinked:
        return json({ outcome: 'provider_already_linked' });
      case 'SIGNUP-UNAVAILABLE':
        return json({ outcome: 'retry' });
      default:
        return json({ outcome: 'refused', reason: result.error });
    }
  }

  let settled;
  try {
    settled = await settleMirror({
      subject: user.id,
      sso: false,
      expected: { provider: input.provider, subject: plan.bareSubject },
      readContinuity,
      ...(plan.continuityRegistrations === undefined
        ? {}
        : { continuityRegistrations: plan.continuityRegistrations }),
    });
  } catch (error) {
    const details = errorDetails(error);
    captureException(new Error('UTS sign-in link mirror settlement failed'), {
      tags: { operation: 'uts_sign_in_link', provider: input.provider, stage: 'settle_mirror' },
      extra: { error: details },
    });
    console.warn(
      JSON.stringify({
        event: 'uts.sign_in_link.settle_error',
        provider: input.provider,
        error: details,
      })
    );
    return json({ outcome: 'retry' });
  }

  if (settled.outcome === 'ready') {
    return json({ outcome: 'linked' });
  }
  if (settled.outcome === 'retry') {
    return json({ outcome: 'retry' });
  }
  if (settled.outcome === 'refused') {
    captureException(new Error(`UTS sign-in link mirror settlement refused: ${settled.reason}`), {
      tags: { operation: 'uts_sign_in_link', provider: input.provider },
      extra: { reason: settled.reason },
    });
    return json({ outcome: 'refused', reason: settled.reason });
  }
  return json({ outcome: 'retry' });
}
