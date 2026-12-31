import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { type BrowserInheritedMembership, utsScopeEntry } from '@kilocode/uts-contracts';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { orgResourceScopes, isOrgResourceScope } from '@/lib/auth/resource-delegation';
import { mintFromRequestSession } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  readResourceTokenScope,
  resourceTokenAuthFailure,
  resourceTokenMintRefusal,
  resourceTokenRefusal as refusal,
  unsupportedResourceScope,
} from '@/lib/auth/browser-resource-token-response';

const MAX_ORG_RESOURCE_TOKEN_BODY_BYTES = 4 * 1024;

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admission = await readResourceTokenScope(
    request,
    orgResourceScopes(),
    MAX_ORG_RESOURCE_TOKEN_BODY_BYTES
  );
  if (!admission.ok) return admission.response;
  return issueUtsOrganizationResourceToken(request, (await params).id, admission.scope);
}

async function issueUtsOrganizationResourceToken(
  request: NextRequest,
  organizationId: string,
  scope: string
) {
  if (!isOrgResourceScope(scope)) return unsupportedResourceScope(orgResourceScopes());

  const result = await getAuthorizedOrgContext(organizationId, undefined, {
    requestMethod: request.method,
    requestHeaders: request.headers,
    membershipOnly: true,
    includeMembershipSso: true,
  });
  if (!result.success) {
    if (result.browserSessionSsoRequired === true) return refusal('sso_required', 403);
    return resourceTokenAuthFailure(result.nextResponse);
  }

  const context = result.data;
  const { user, organization, webSessionId, membershipSso } = context;
  const role = user.role;
  const inherited = context.membershipSource === 'inherited';
  const inheritedRole = ORGANIZATION_MANAGE_ROLES.find(allowed => allowed === role);
  const inheritedMembership: BrowserInheritedMembership | undefined =
    inherited && inheritedRole !== undefined
      ? { source: 'inherited', role: inheritedRole }
      : undefined;
  const scopeSubjects = utsScopeEntry(scope)?.subjects;
  const scopeRoleDisallowed =
    scopeSubjects === undefined ||
    (scopeSubjects.kind === 'org_member' &&
      scopeSubjects.roles !== 'any' &&
      !scopeSubjects.roles.includes(role));
  if (
    (inherited && inheritedMembership === undefined) ||
    role === 'billing_manager' ||
    scopeRoleDisallowed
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

  const minted = await mintFromRequestSession({
    session: context.utsBrowserSession,
    userId: user.id,
    webSessionId,
    target:
      inheritedMembership === undefined
        ? { scope, org: organization.id }
        : { scope, org: organization.id, inheritedMembership },
    requireSessionDeadline: true,
  });
  if (minted.kind !== 'issued') return resourceTokenMintRefusal(minted, 403);

  await createAuditLog({
    organization_id: organization.id,
    action: 'organization.token.generate',
    actor_name: user.google_user_name,
    actor_email: user.google_user_email,
    actor_id: user.id,
    details: { id: 'token.resource', scope },
    message: `Resource token generated for organization ${organization.name}`,
  });

  return NextResponse.json(
    {
      token: minted.token,
      expiresAt: minted.expiresAt,
      organizationId: organization.id,
      scope,
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
