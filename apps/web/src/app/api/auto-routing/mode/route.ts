import {
  AutoRoutingModeSchema,
  AutoRoutingModeResponseSchema,
  type AutoRoutingModeOwnerQuery,
} from '@kilocode/auto-routing-contracts';
import { admitsSsoPolicy, NO_SSO_PROOF } from '@kilocode/app-shared/organizations/sso-policy';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { TRPCError } from '@trpc/server';
import { NextResponse, type NextRequest } from 'next/server';
import * as z from 'zod';
import {
  getAutoRoutingMode,
  updateAutoRoutingMode,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  KILO_API_UTS_SCOPES,
  type KiloApiUtsScope,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
  organizationRestAccessContext,
  StaffRequestRefusal,
} from '@kilocode/web-shared/routers/organizations/utils';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import {
  addAdminAuditMetadata,
  adminActionContextFromHeaders,
  runElevatedOrganizationWrite,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import type { User } from '@kilocode/db/schema';

const MAX_MODE_BODY_BYTES = 4 * 1024;

function workerResultResponse(result: { status: number; body: unknown }): NextResponse {
  if (result.status >= 400) {
    return NextResponse.json(result.body, { status: result.status });
  }
  return NextResponse.json(AutoRoutingModeResponseSchema.parse(result.body), {
    status: result.status,
  });
}

function trpcErrorResponse(error: unknown): NextResponse | null {
  if (!(error instanceof TRPCError)) return null;
  if (error.cause instanceof StaffRequestRefusal) return error.cause.response;
  const status =
    error.code === 'UNAUTHORIZED'
      ? 401
      : error.code === 'FORBIDDEN'
        ? 403
        : error.code === 'NOT_FOUND'
          ? 404
          : error.code === 'SERVICE_UNAVAILABLE'
            ? 503
            : 500;
  return NextResponse.json({ error: error.message }, { status });
}

async function resolveOwner(
  request: NextRequest,
  utsScope: KiloApiUtsScope,
  roles?: Parameters<typeof ensureOrganizationAccess>[2]
): Promise<{ owner: AutoRoutingModeOwnerQuery; user: User } | { response: NextResponse }> {
  const organizationId = request.nextUrl.searchParams.get('organizationId');
  const auth = await getUserFromAuth({
    adminOnly: false,
    uts: { scope: utsScope, ...(organizationId !== null && { organizationId }) },
  });
  // The UTS gate's answer keeps its status and challenge; a 503 must not become a 401. Trusted
  // shared code marks a genuinely anonymous, UTS-ready 401 the same way: the caller learns where
  // to get a token instead of reading a bare sign-in error. A selected UTS browser session's final
  // refusal (`utsBrowserRefusal`) also goes out unchanged: its 503 and `Retry-After` when it could
  // not be checked, its 401 when the session ended.
  if (
    auth.authFailedResponse &&
    (auth.utsRefusal ||
      auth.utsDiscoveryChallenge === true ||
      auth.utsBrowserRefusal === true ||
      auth.sessionCheckUnavailable !== undefined)
  ) {
    return { response: auth.authFailedResponse };
  }
  if (!auth.user || auth.authFailedResponse) {
    return { response: NextResponse.json({ error: 'Authentication required' }, { status: 401 }) };
  }
  const { user } = auth;

  if (organizationId === null) {
    try {
      // An organization-bound credential acts only in its organization; an omitted target must
      // not fall through to the caller's personal auto-routing mode.
      assertSignedOrganizationScope(auth, null);
    } catch (error) {
      const response = trpcErrorResponse(error);
      if (response) return { response };
      throw error;
    }
    return { owner: { ownerType: 'user', ownerId: user.id }, user };
  }
  // A UTS caller's organization is the one the gate bound to its token; the URL may spell the
  // same UUID in another case. A UTS request whose trusted organization is absent or malformed
  // fails closed here, before any Worker read or write, never falling back to the raw URL value.
  // Legacy requests keep the raw URL value exactly as before.
  const trustedOrganizationId =
    auth.userBearerFamily === 'uts' ? auth.organizationId : organizationId;
  if (
    trustedOrganizationId === undefined ||
    trustedOrganizationId === null ||
    !z.uuid().safeParse(trustedOrganizationId).success
  ) {
    return { response: NextResponse.json({ error: 'Invalid organization ID' }, { status: 400 }) };
  }

  try {
    // Staff without a membership pass only the shared staff guard, with this
    // request's real credential, method and headers.
    const access = organizationRestAccessContext(auth, {
      headers: request.headers,
      method: request.method,
    });
    await ensureOrganizationAccess(access, trustedOrganizationId, roles);
    // Legacy human Kilo API bearer tokens carry neither browser SSO provenance nor a UTS
    // interactive grant, so ensureOrganizationAccess returns before evaluating the
    // organization's live SSO policy. Enforce it here, after membership and credential-tenant
    // checks have passed.
    const isLegacyHumanBearer =
      access.browserSso === undefined &&
      auth.userBearerFamily !== 'uts' &&
      (auth.credential === undefined || auth.credential === 'human_bearer') &&
      !auth.user.is_bot &&
      auth.botId === undefined &&
      auth.cloudAgentAuthority === undefined &&
      !auth.internalApiUse;
    if (isLegacyHumanBearer) {
      let policy: Awaited<ReturnType<typeof resolveEffectiveOrganizationSsoPolicy>>;
      try {
        policy = await resolveEffectiveOrganizationSsoPolicy(trustedOrganizationId.toLowerCase());
      } catch {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Organization SSO policy is unavailable',
        });
      }
      if (!admitsSsoPolicy(policy, NO_SSO_PROOF)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'This organization requires SSO sign-in',
        });
      }
    }
  } catch (error) {
    const response = trpcErrorResponse(error);
    if (response) return { response };
    throw error;
  }
  return { owner: { ownerType: 'org', ownerId: trustedOrganizationId }, user };
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const resolved = await resolveOwner(request, KILO_API_UTS_SCOPES.autoRoutingRead);
  if ('response' in resolved) return resolved.response;

  return workerResultResponse(await getAutoRoutingMode(resolved.owner));
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
  const resolved = await resolveOwner(
    request,
    KILO_API_UTS_SCOPES.autoRoutingWrite,
    ORGANIZATION_BILLING_ROLES
  );
  if ('response' in resolved) return resolved.response;
  const { owner, user } = resolved;
  if (owner.ownerType === 'user') return setMode(request, owner);
  return runElevatedOrganizationWrite(
    adminActionContextFromHeaders(user, request.headers),
    {
      organizationId: owner.ownerId,
      requiredRoles: ORGANIZATION_BILLING_ROLES,
      action: 'organization.auto_routing_mode.set',
      message: 'Set the auto-routing mode',
    },
    () => setMode(request, owner)
  );
}

async function setMode(
  request: NextRequest,
  owner: AutoRoutingModeOwnerQuery
): Promise<NextResponse> {
  if (owner.ownerType === 'org') {
    try {
      await requireActiveSubscriptionOrTrial(owner.ownerId);
    } catch (error) {
      const response = trpcErrorResponse(error);
      if (response) return response;
      throw error;
    }
  }

  let rawBody: unknown;
  try {
    rawBody = await readBoundedJson(request, MAX_MODE_BODY_BYTES);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  }
  if (rawBody === undefined) {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = AutoRoutingModeSchema.nullable().safeParse(
    rawBody && typeof rawBody === 'object' && 'mode' in rawBody ? rawBody.mode : undefined
  );
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid routing mode' }, { status: 400 });
  }

  addAdminAuditMetadata({ mode: parsed.data });
  return workerResultResponse(await updateAutoRoutingMode({ ...owner, mode: parsed.data }));
}
