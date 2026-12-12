import { z } from 'zod';
import { and, eq, isNull } from 'drizzle-orm';
import { organizations } from '@kilocode/db/schema';
import {
  UTS_SSO_MAX_CONNECTIONS,
  UTS_SSO_MAX_VERIFIED_DOMAINS,
  UTS_SSO_RESOLVE_SCOPE,
  UtsSsoResolveRequestSchema,
  utsOrganizationDisplayName,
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
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import {
  isWorkosNotFound,
  lookupLiveSso,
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
 * The `ok` answer from a bounded live read. The connection set is already at most
 * `UTS_SSO_MAX_CONNECTIONS` (the read refuses more); a verified-domain set past the contract's
 * bound could only be represented by dropping a domain UTS routes a sign-in by, so it fails
 * closed instead.
 */
function authority(input: {
  appOrganizationId: string;
  orgName: string;
  workos: WorkosAuthority;
  enforcement: SsoEnforcement;
}): UtsSsoResolveResponse {
  const verifiedDomains = [...input.workos.verifiedDomains].sort();
  if (verifiedDomains.length > UTS_SSO_MAX_VERIFIED_DOMAINS) return misconfigured('invalid_domain');
  return {
    outcome: 'ok',
    appOrganizationId: input.appOrganizationId,
    orgName: utsOrganizationDisplayName(input.orgName, input.appOrganizationId),
    workosOrganizationId: input.workos.id,
    workosConnectionIds: input.workos.connectionIds,
    workosConnectionId:
      input.workos.connectionIds.length === 1 ? input.workos.connectionIds[0] : null,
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
  policyDomains: readonly string[],
  knownWorkosOrganizationId?: string | null
): Promise<UtsSsoResolveResponse> {
  const livePromise = lookupLiveSso(
    sourceOrganizationId,
    UTS_SSO_MAX_CONNECTIONS,
    knownWorkosOrganizationId
  ).then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error })
  );
  const orgName = await liveOrganizationName(sourceOrganizationId);
  if (orgName === null) return misconfigured('organization_not_found');
  const liveOutcome = await livePromise;
  if (!liveOutcome.ok) throw liveOutcome.error;
  const live = liveOutcome.value;
  if (live.status === 'not_found') return misconfigured('workos_organization_missing');
  if (live.status === 'too_many_connections') return misconfigured('multiple_connections');
  // A policy domain the provider has not verified would route its sign-ins to a connection that
  // does not serve them.
  if (!policyDomains.every(domain => live.authority.verifiedDomains.includes(domain)))
    return misconfigured('domain_not_workos_verified');
  return authority({
    appOrganizationId: sourceOrganizationId,
    orgName,
    workos: live.authority,
    enforcement: 'required',
  });
}

/** The organization whose policy holds `domain`, and its authority; zero WorkOS calls without one. */
async function resolveDomain(domain: string): Promise<UtsSsoResolveResponse> {
  const authorityForDomain = await resolveSsoAuthorityForDomain(domain);
  if (authorityForDomain.status === 'not_required') return notFound;
  if (authorityForDomain.status === 'misconfigured')
    return misconfigured(authorityForDomain.reason);
  return requiredAuthority(
    authorityForDomain.sourceOrganizationId,
    [domain],
    authorityForDomain.workosOrganizationId
  );
}

async function resolveOrganization(
  appOrganizationId: string,
  knownWorkosOrganizationId?: string | null
): Promise<UtsSsoResolveResponse> {
  // Postgres keys its policy map by its own lowercase UUID, and a WorkOS `externalId` is one, so
  // an uppercase request names the same organization without matching either.
  const organizationId = appOrganizationId.toLowerCase();
  const policy = await resolveEffectiveOrganizationSsoPolicy(organizationId);
  if (policy.status === 'misconfigured') return misconfigured(policy.reason);
  if (policy.status === 'required')
    return requiredAuthority(
      policy.sourceOrganizationId,
      policy.domains,
      policy.workosOrganizationId ?? knownWorkosOrganizationId
    );
  // SSO is optional here: the organization needs a live row and its own WorkOS organization, whose
  // connection a member may use, but no sign-in method is refused.
  const livePromise = lookupLiveSso(
    organizationId,
    UTS_SSO_MAX_CONNECTIONS,
    knownWorkosOrganizationId
  ).then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error })
  );
  const orgName = await liveOrganizationName(organizationId);
  if (orgName === null) return notFound;
  const liveOutcome = await livePromise;
  if (!liveOutcome.ok) throw liveOutcome.error;
  const live = liveOutcome.value;
  if (live.status === 'not_found') return notFound;
  if (live.status === 'too_many_connections') return misconfigured('multiple_connections');
  return authority({
    appOrganizationId: organizationId,
    orgName,
    workos: live.authority,
    enforcement: 'optional',
  });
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
  const resolved = await resolveOrganization(appOrganizationId.data, workosOrganizationId);
  if (resolved.outcome !== 'ok') return resolved;
  // The connection the identity provider named must be one the organization's live policy serves;
  // a connection bound elsewhere is a stale provider mapping, never a sign-in.
  if (
    resolved.workosOrganizationId !== workosOrganizationId ||
    !resolved.workosConnectionIds.includes(workosConnectionId)
  )
    return misconfigured('connection_organization_mismatch');
  // An IdP-initiated sign-in binds the identity's mail domain to the connection, which needs at
  // least one verified domain; a connection without one proves nothing about the person.
  if (resolved.verifiedDomains.length === 0) return notFound;
  return resolved;
}

async function resolve(input: UtsSsoResolveRequest): Promise<UtsSsoResolveResponse> {
  if (input.kind === 'domain') return resolveDomain(input.domain);
  if (input.kind === 'connection') return resolveConnection(input.workosConnectionId);
  return resolveOrganization(input.appOrganizationId);
}

export async function POST(request: Request): Promise<Response> {
  const admission = await verifyInternalServiceCall(request, grants, retry);
  if (!admission.ok) return admission.response;
  const parsed = UtsSsoResolveRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers });
  try {
    return Response.json(await resolve(parsed.data), { headers });
  } catch {
    return Response.json(retry, { status: 503, headers });
  }
}
