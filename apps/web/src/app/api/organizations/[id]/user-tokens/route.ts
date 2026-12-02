import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import type { BrowserInheritedMembership } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';
import { generateOrganizationApiToken } from '@/lib/auth/kilo-token-signing';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import {
  canIssueLegacyOrganizationToken,
  orgResourceScopes,
  createDelegatedResourceToken,
  isDelegableResource,
  isOrgResourceScope,
  isPagesResource,
  TypedResourceDelegationError,
} from '@/lib/auth/resource-delegation';
import { mintBrowserResourceToken } from '@/lib/auth/browser-resource-token';
import {
  resourceTokenRefusal as refusal,
  withResourceTokenRetryAfter,
} from '@/lib/auth/browser-resource-token-response';
import { isResourceTokenIssuanceEnabled } from '@kilocode/web-shared/lib/config.server';

const UtsOrgResourceTokenBodySchema = z.strictObject({
  scope: z.string().min(1).max(128),
});

function isSameOriginRequest(request: NextRequest): boolean {
  const origin = request.headers.get('origin');
  return origin !== null && origin === request.nextUrl.origin;
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (process.env.ORG_RESOURCE_TOKEN_ISSUER === 'uts') {
    if (!isSameOriginRequest(request)) return refusal('invalid_origin', 403);
    if (request.headers.has('authorization')) return refusal('bearer_not_supported', 403);
    return issueUtsOrganizationResourceToken(request, (await params).id);
  }

  const organizationId = (await params).id;

  // Issuing a credential is never a platform-admin or support operation: the
  // token carries the caller's own organization role, so only real (direct or
  // inherited) membership may issue one. Any member role is sufficient here.
  const result = await getAuthorizedOrgContext(organizationId, undefined, {
    requestMethod: request.method,
    membershipOnly: true,
  });

  if (!result.success) return result.nextResponse;

  const { user, organization } = result.data;

  const body: unknown = await request.json().catch(() => undefined);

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

async function issueUtsOrganizationResourceToken(request: NextRequest, organizationId: string) {
  const body: unknown = await request.json().catch(() => undefined);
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

  const result = await getAuthorizedOrgContext(organizationId, undefined, {
    requestMethod: request.method,
    requestHeaders: request.headers,
    membershipOnly: true,
    includeMembershipSso: true,
  });
  if (!result.success) {
    if (result.browserSessionSsoRequired === true) return refusal('sso_required', 403);
    if (result.nextResponse.status === 401) return refusal('uts_session_stale', 401);
    return withResourceTokenRetryAfter(result.nextResponse);
  }

  const context = result.data;
  const { user, organization, webSessionId, membershipSso } = context;
  const role = user.role;
  const inherited = context.membershipSource === 'inherited';
  const inheritedMembership: BrowserInheritedMembership | undefined =
    inherited && (role === 'owner' || role === 'admin') ? { source: 'inherited', role } : undefined;
  if (
    (inherited && inheritedMembership === undefined) ||
    role === 'billing_manager' ||
    (scope.startsWith('ai-attribution:') && role === 'admin')
  ) {
    return NextResponse.json(
      { error: 'Organization role cannot issue this resource token' },
      { status: 403 }
    );
  }

  if (webSessionId === undefined || context.browserSessionFamily !== 'uts') {
    return refusal('uts_session_stale', 401);
  }
  if (membershipSso === undefined || membershipSso.status === 'misconfigured') {
    return refusal('sso_policy_unavailable', 503);
  }
  if (
    membershipSso.status === 'required' &&
    context.browserSessionSsoOrganization !== membershipSso.workosOrganizationId
  ) {
    return refusal('sso_required', 403);
  }

  const minted = await mintBrowserResourceToken({
    user,
    webSessionId,
    scope,
    org: organization.id,
    cookieHeader: request.headers.get('cookie'),
    ...(inheritedMembership === undefined ? {} : { inheritedMembership }),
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
