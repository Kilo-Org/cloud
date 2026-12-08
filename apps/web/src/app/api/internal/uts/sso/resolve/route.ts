import { z } from 'zod';
import { and, eq, isNull } from 'drizzle-orm';
import { organizations } from '@kilocode/db/schema';
import {
  UTS_SSO_MAX_CONNECTIONS,
  UTS_SSO_MAX_VERIFIED_DOMAINS,
  UTS_SSO_RESOLVE_SCOPE,
  UtsSsoResolveRequestSchema,
  type SsoEnforcement,
  type UtsSsoMisconfiguredReason,
  type UtsSsoResolveRequest,
  type UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  resolveEffectiveOrganizationSsoPolicy,
  resolveSsoAuthorityForDomain,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';
import {
  isWorkosNotFound,
  lookupSso,
  type WorkosAuthority,
} from '@/lib/organizations/workos-authority';
import { getWorkOsClient } from '@/lib/workos';

/**
 * The live organization SSO authority, read by UTS on a cold login, a grant binding or a consent
 * pick. UTS holds no SSO mirror: this route answers from the app's Postgres policy and the WorkOS
 * organization the policy names, and every answer names fixed labels only — never an address,
 * domain, organization id or token.
 */

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_SSO_RESOLVE_SCOPE, workload: 'uts', caller: 'uts' }];
const notFound = { outcome: 'not_found' } as const;
const retry = { outcome: 'retry' } as const;

function misconfigured(reason: UtsSsoMisconfiguredReason): UtsSsoResolveResponse {
  console.warn(JSON.stringify({ event: 'uts.sso_resolve.misconfigured', reason }));
  return { outcome: 'misconfigured', reason };
}

/** The name of a live organization, or null when its row is missing or soft-deleted. */
async function liveOrganizationName(id: string): Promise<string | null> {
  const row = await db.query.organizations.findFirst({
    where: and(eq(organizations.id, id), isNull(organizations.deleted_at)),
    columns: { name: true },
  });
  return row?.name ?? null;
}

/**
 * The `ok` answer, or the reason the contract cannot carry it: a provider state above the
 * contract's bounds could only be represented by dropping a connection or a domain UTS routes a
 * sign-in by, so it fails closed instead.
 */
function authority(input: {
  appOrganizationId: string;
  orgName: string;
  workos: WorkosAuthority;
  enforcement: SsoEnforcement;
}): UtsSsoResolveResponse {
  const connectionIds = [...input.workos.connectionIds].sort();
  const verifiedDomains = [...input.workos.verifiedDomains].sort();
  if (connectionIds.length > UTS_SSO_MAX_CONNECTIONS) return misconfigured('multiple_connections');
  if (verifiedDomains.length > UTS_SSO_MAX_VERIFIED_DOMAINS) return misconfigured('invalid_domain');
  return {
    outcome: 'ok',
    appOrganizationId: input.appOrganizationId,
    orgName: input.orgName,
    workosOrganizationId: input.workos.id,
    workosConnectionIds: connectionIds,
    workosConnectionId: connectionIds.length === 1 ? connectionIds[0] : null,
    verifiedDomains,
    enforcement: input.enforcement,
  };
}

/**
 * The authority an SSO policy that requires SSO names. `sourceOrganizationId` holds the policy:
 * the organization itself, or the parent a child organization inherits it from.
 */
async function requiredAuthority(
  sourceOrganizationId: string,
  policyDomains: readonly string[]
): Promise<UtsSsoResolveResponse> {
  const orgName = await liveOrganizationName(sourceOrganizationId);
  if (orgName === null) return misconfigured('organization_not_found');
  const workos = await lookupSso(sourceOrganizationId);
  if (workos === null) return misconfigured('workos_organization_missing');
  // A policy domain the provider has not verified would route its sign-ins to a connection that
  // does not serve them.
  if (!policyDomains.every(domain => workos.verifiedDomains.includes(domain)))
    return misconfigured('domain_not_workos_verified');
  return authority({
    appOrganizationId: sourceOrganizationId,
    orgName,
    workos,
    enforcement: 'required',
  });
}

/** The organization whose policy holds `domain`, and its authority; zero WorkOS calls without one. */
async function resolveDomain(domain: string): Promise<UtsSsoResolveResponse> {
  const authorityForDomain = await resolveSsoAuthorityForDomain(domain);
  if (authorityForDomain.status === 'not_required') return notFound;
  if (authorityForDomain.status === 'misconfigured')
    return misconfigured(authorityForDomain.reason);
  return requiredAuthority(authorityForDomain.sourceOrganizationId, [domain]);
}

async function resolveOrganization(appOrganizationId: string): Promise<UtsSsoResolveResponse> {
  const policy = await resolveEffectiveOrganizationSsoPolicy(appOrganizationId);
  if (policy.status === 'misconfigured') return misconfigured(policy.reason);
  if (policy.status === 'required')
    return requiredAuthority(policy.sourceOrganizationId, policy.domains);
  // SSO is optional here: the organization needs a live row and its own WorkOS organization, whose
  // connection a member may use, but no sign-in method is refused.
  const orgName = await liveOrganizationName(appOrganizationId);
  if (orgName === null) return notFound;
  const workos = await lookupSso(appOrganizationId);
  if (workos === null) return notFound;
  return authority({ appOrganizationId, orgName, workos, enforcement: 'optional' });
}

/**
 * The app organization a WorkOS connection belongs to: the connection's active state and the
 * `externalId` of the organization it is bound to. A connection that is inactive, unbound, bound
 * to an organization this app does not map, or not one the organization's policy serves answers
 * `not_found` (or `connection_organization_mismatch` while the policy still requires SSO).
 */
async function resolveConnection(workosConnectionId: string): Promise<UtsSsoResolveResponse> {
  const workos = await getWorkOsClient();
  const connection = await workos.sso.getConnection(workosConnectionId).catch((error: unknown) => {
    if (isWorkosNotFound(error)) return null;
    throw error;
  });
  if (connection === null || connection.state !== 'active') return notFound;
  const workosOrganizationId = connection.organizationId;
  if (!workosOrganizationId) return notFound;
  const organization = await workos.organizations
    .getOrganization(workosOrganizationId)
    .catch((error: unknown) => {
      if (isWorkosNotFound(error)) return null;
      throw error;
    });
  if (organization === null) return notFound;
  const appOrganizationId = z.uuid().safeParse(organization.externalId);
  if (!appOrganizationId.success) return notFound;
  const resolved = await resolveOrganization(appOrganizationId.data);
  if (resolved.outcome !== 'ok') return resolved;
  // The connection the identity provider named must be one the organization's live policy serves;
  // a connection bound elsewhere is a stale provider mapping, never a sign-in.
  if (
    resolved.workosOrganizationId !== workosOrganizationId ||
    !resolved.workosConnectionIds.includes(workosConnectionId)
  )
    return misconfigured('connection_organization_mismatch');
  return resolved;
}

async function resolve(input: UtsSsoResolveRequest): Promise<UtsSsoResolveResponse> {
  if (input.kind === 'domain') return resolveDomain(input.domain);
  if (input.kind === 'connection') return resolveConnection(input.workosConnectionId);
  return resolveOrganization(input.appOrganizationId);
}

export async function POST(request: Request): Promise<Response> {
  const deployment = await webStsDeployment();
  if (!deployment) return Response.json({ outcome: 'retry' }, { status: 503, headers });
  const auth = await verifyServiceToken(
    request,
    deployment,
    grants,
    `${deployment.origin}/.well-known/oauth-protected-resource/api/internal`
  );
  if (!auth.ok) return auth.response;
  const parsed = UtsSsoResolveRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers });
  try {
    return Response.json(await resolve(parsed.data), { headers });
  } catch {
    return Response.json(retry, { status: 503, headers });
  }
}
