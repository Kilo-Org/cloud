import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import type { User } from '@kilocode/db/schema';
import { z } from 'zod';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';
import { generateOrganizationApiToken } from '@/lib/auth/kilo-token-signing';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import {
  ORG_RESOURCE_SCOPES,
  canIssueLegacyOrganizationToken,
  orgResourceScopes,
  createDelegatedResourceToken,
  isDelegableResource,
  isOrgResourceScope,
  isPagesResource,
  TypedResourceDelegationError,
} from '@/lib/auth/resource-delegation';
import { mintBrowserResourceToken } from '@/lib/auth/browser-resource-token';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isResourceTokenIssuanceEnabled } from '@kilocode/web-shared/lib/config.server';

const UtsOrgResourceTokenBodySchema = z.strictObject({
  scope: z.string().min(1).max(128),
});

const DEFAULT_RETRY_AFTER_SECONDS = 5;

/** The personal route's guard: a cookie-authenticated mint is same-origin only. */
function isSameOriginRequest(request: NextRequest): boolean {
  const origin = request.headers.get('origin');
  return origin !== null && origin === request.nextUrl.origin;
}

function refusal(error: string, status: 400 | 401 | 403 | 503, retryAfterSeconds: number | null = null) {
  return NextResponse.json(
    { error },
    {
      status,
      ...(status === 503
        ? { headers: { 'Retry-After': String(retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS) } }
        : {}),
    }
  );
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const organizationId = (await params).id;
  const utsIssuer = process.env.ORG_RESOURCE_TOKEN_ISSUER === 'uts';

  // The switched arm is browser-session only: a cross-origin or bearer request is refused
  // before authentication or body parsing.
  if (utsIssuer) {
    if (!isSameOriginRequest(request)) return refusal('invalid_origin', 403);
    if (request.headers.has('authorization')) return refusal('bearer_not_supported', 403);
  }

  // Issuing a credential is never a platform-admin or support operation: the
  // token carries the caller's own organization role, so only real (direct or
  // inherited) membership may issue one. Any member role is sufficient here.
  const result = await getAuthorizedOrgContext(organizationId, undefined, {
    requestMethod: request.method,
    membershipOnly: true,
  });

  if (!result.success) {
    // A UTS session that Web auth already rejects is a re-authentication signal, not a generic 401.
    if (utsIssuer && result.nextResponse.status === 401) {
      return refusal('uts_session_stale', 401);
    }
    if (result.nextResponse.status === 503) {
      result.nextResponse.headers.set('Retry-After', String(DEFAULT_RETRY_AFTER_SECONDS));
    }
    return result.nextResponse;
  }

  const { user, organization } = result.data;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = undefined;
  }

  // `ORG_RESOURCE_TOKEN_ISSUER=uts` selects the exact-scope mint (G4-07a) and closes the unscoped
  // legacy organization mint (G4-07c); every other value keeps the legacy arms byte-identical.
  if (utsIssuer) {
    return issueUtsOrganizationResourceToken(request, body, {
      user,
      organization,
      webSessionId: result.data.webSessionId,
    });
  }

  const resource =
    body && typeof body === 'object' ? (body as { resource?: unknown }).resource : undefined;
  if (resource !== undefined && !isDelegableResource(resource)) {
    return NextResponse.json({ error: 'Unsupported resource' }, { status: 400 });
  }
  if (resource !== undefined && isPagesResource(resource)) {
    return NextResponse.json(
      { error: 'Organization credentials cannot mint Pages tokens' },
      { status: 403 }
    );
  }
  if (resource !== undefined) {
    if (!isResourceTokenIssuanceEnabled('delegated-resource')) {
      return NextResponse.json(
        { error: 'Shared resource token migration is unavailable' },
        { status: 503 }
      );
    }
    if (user.role === 'billing_manager' || (resource === 'attribution' && user.role === 'admin')) {
      return NextResponse.json(
        { error: 'Organization role cannot issue this resource token' },
        { status: 403 }
      );
    }
    const organizationRole = user.role;
    try {
      const delegated = await createDelegatedResourceToken(user, resource, {
        headers: request.headers,
        organizationRole,
        organizationId,
      });
      await createAuditLog({
        organization_id: organizationId,
        action: 'organization.token.generate',
        actor_name: user.google_user_name,
        actor_email: user.google_user_email,
        actor_id: user.id,
        details: { id: 'token.resource' },
        message: `Resource token generated for organization ${organization.name}`,
      });
      return NextResponse.json({
        token: delegated.token,
        expiresAt: delegated.expiresAt,
        organizationId,
      });
    } catch (error) {
      if (error instanceof TypedResourceDelegationError) {
        return NextResponse.json({ error: error.message }, { status: error.status });
      }
      throw error;
    }
  }

  if (!(await canIssueLegacyOrganizationToken(request.headers, user))) {
    return NextResponse.json(
      { error: 'This credential cannot issue a legacy organization token' },
      { status: 403 }
    );
  }

  const { token, expiresAt } = await generateOrganizationApiToken(user, organizationId, user.role);

  // Log the token generation for audit purposes
  await createAuditLog({
    organization_id: organizationId,
    action: 'organization.token.generate',
    actor_name: user.google_user_name,
    actor_email: user.google_user_email,
    actor_id: user.id,
    details: { id: 'token.user' },
    message: `User token generated for organization ${organization.name}`,
  });

  return NextResponse.json({
    token,
    expiresAt,
    organizationId,
  });
}

/**
 * The switched arm: one exact organization scope per call, from the live browser session. An
 * unscoped request (no `scope`, or the retired `resource` body) is refused with the list, so an
 * old client fails loudly instead of receiving a broad credential.
 */
async function issueUtsOrganizationResourceToken(
  request: NextRequest,
  body: unknown,
  context: {
    user: User & { role: string };
    organization: { id: string; name: string };
    webSessionId: string | undefined;
  }
) {
  const parsed = UtsOrgResourceTokenBodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'scope_required', scopes: orgResourceScopes() },
      { status: 400 }
    );
  }
  const scope = parsed.data.scope;
  if (!isOrgResourceScope(scope)) {
    return NextResponse.json(
      { error: 'unsupported_scope', scopes: orgResourceScopes() },
      { status: 400 }
    );
  }
  const { user, organization, webSessionId } = context;
  if (
    user.role === 'billing_manager' ||
    (scope.startsWith('ai-attribution:') && user.role === 'admin')
  ) {
    return NextResponse.json(
      { error: 'Organization role cannot issue this resource token' },
      { status: 403 }
    );
  }

  const ssoPolicy = await resolveEffectiveOrganizationSsoPolicy(organization.id);
  const minted = await mintBrowserResourceToken({
    user,
    webSessionId,
    scope,
    org: organization.id,
    requireSso: ssoPolicy.status === 'required',
    cookieHeader: request.headers.get('cookie'),
  });
  if (minted.kind === 'refused') {
    if (minted.reason === 'no_session') return refusal('uts_session_stale', 401);
    if (minted.reason === 'unavailable') {
      return refusal(minted.error, 503, minted.retryAfterSeconds);
    }
    return refusal(minted.error, 403);
  }

  await createAuditLog({
    organization_id: organization.id,
    action: 'organization.token.generate',
    actor_name: user.google_user_name,
    actor_email: user.google_user_email,
    actor_id: user.id,
    details: { id: 'token.resource', scope },
    message: `Resource token generated for organization ${organization.name}`,
  });

  return NextResponse.json({
    token: minted.token,
    expiresAt: minted.expiresAt,
    organizationId: organization.id,
    scope,
  });
}
