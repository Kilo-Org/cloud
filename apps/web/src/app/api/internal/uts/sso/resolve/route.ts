import { z } from 'zod';
import type { WorkOS } from '@workos-inc/node';
import { and, eq, isNull } from 'drizzle-orm';
import { organizations } from '@kilocode/db/schema';
import {
  UTS_AUTHORITY_VERSION_HEADER,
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
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  resolveEffectiveOrganizationSsoPolicy,
  resolveSsoAuthorityForDomain,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { readAuthoritySourceVersion } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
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

/**
 * The Postgres facts one answer is built from, read in ONE `REPEATABLE READ` snapshot: the
 * effective policy, the source organization's live name, and its organization-stream authority
 * version. `answered` is a verdict Postgres alone decides; the other two still need the live
 * WorkOS read, which runs after the transaction commits so a provider call never holds a
 * snapshot open. The version therefore fences exactly the policy snapshot, never a later one.
 */
type PolicySnapshot =
  | { kind: 'answered'; response: UtsSsoResolveResponse }
  | {
      kind: 'required';
      sourceOrganizationId: string;
      policyDomains: readonly string[];
      orgName: string;
      organizationAuthorityVersion: number;
    }
  | {
      kind: 'optional';
      organizationId: string;
      orgName: string;
      organizationAuthorityVersion: number;
    };

/** The name of a live organization, or null when its row is missing or soft-deleted. */
async function liveOrganizationName(tx: DrizzleTransaction, id: string): Promise<string | null> {
  const [row] = await tx
    .select({ name: organizations.name })
    .from(organizations)
    .where(and(eq(organizations.id, id), isNull(organizations.deleted_at)))
    .limit(1);
  return row?.name ?? null;
}

async function requiredSnapshot(
  tx: DrizzleTransaction,
  sourceOrganizationId: string,
  policyDomains: readonly string[]
): Promise<PolicySnapshot> {
  const orgName = await liveOrganizationName(tx, sourceOrganizationId);
  if (orgName === null)
    return { kind: 'answered', response: misconfigured('organization_not_found') };
  return {
    kind: 'required',
    sourceOrganizationId,
    policyDomains,
    orgName,
    organizationAuthorityVersion: await readAuthoritySourceVersion(
      tx,
      'organization',
      sourceOrganizationId
    ),
  };
}

async function organizationSnapshot(
  tx: DrizzleTransaction,
  organizationId: string
): Promise<PolicySnapshot> {
  const policy = await resolveEffectiveOrganizationSsoPolicy(organizationId, tx);
  if (policy.status === 'misconfigured')
    return { kind: 'answered', response: misconfigured(policy.reason) };
  if (policy.status === 'required')
    return requiredSnapshot(tx, policy.sourceOrganizationId, policy.domains);
  // SSO is optional here: the organization needs a live row and its own WorkOS organization, whose
  // connection a member may use, but no sign-in method is refused.
  const orgName = await liveOrganizationName(tx, organizationId);
  if (orgName === null) return { kind: 'answered', response: notFound };
  return {
    kind: 'optional',
    organizationId,
    orgName,
    organizationAuthorityVersion: await readAuthoritySourceVersion(
      tx,
      'organization',
      organizationId
    ),
  };
}

async function domainSnapshot(tx: DrizzleTransaction, domain: string): Promise<PolicySnapshot> {
  const authorityForDomain = await resolveSsoAuthorityForDomain(domain, tx);
  if (authorityForDomain.status === 'not_required') return { kind: 'answered', response: notFound };
  if (authorityForDomain.status === 'misconfigured')
    return { kind: 'answered', response: misconfigured(authorityForDomain.reason) };
  return requiredSnapshot(tx, authorityForDomain.sourceOrganizationId, [domain]);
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
  organizationAuthorityVersion: number;
  includeAuthorityVersion: boolean;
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
    // Zero-downtime opt-in: the field is omitted entirely unless the caller asked for it, so
    // an un-updated `strictObject` UTS Worker keeps receiving the exact legacy answer.
    ...(input.includeAuthorityVersion
      ? { organization_authority_version: input.organizationAuthorityVersion }
      : {}),
  };
}

/** The live WorkOS half of an answer, read outside the Postgres snapshot that produced it. */
async function answerSnapshot(
  snapshot: PolicySnapshot,
  workos?: WorkOS,
  includeAuthorityVersion = false
): Promise<UtsSsoResolveResponse> {
  if (snapshot.kind === 'answered') return snapshot.response;
  if (snapshot.kind === 'required') {
    const live = await lookupLiveSso(
      snapshot.sourceOrganizationId,
      UTS_SSO_MAX_CONNECTIONS,
      workos
    );
    if (live.status === 'not_found') return misconfigured('workos_organization_missing');
    if (live.status === 'too_many_connections') return misconfigured('multiple_connections');
    // A policy domain the provider has not verified would route its sign-ins to a connection that
    // does not serve them.
    if (!snapshot.policyDomains.every(domain => live.authority.verifiedDomains.includes(domain)))
      return misconfigured('domain_not_workos_verified');
    return authority({
      appOrganizationId: snapshot.sourceOrganizationId,
      orgName: snapshot.orgName,
      workos: live.authority,
      enforcement: 'required',
      organizationAuthorityVersion: snapshot.organizationAuthorityVersion,
      includeAuthorityVersion,
    });
  }
  const live = await lookupLiveSso(snapshot.organizationId, UTS_SSO_MAX_CONNECTIONS, workos);
  if (live.status === 'not_found') return notFound;
  if (live.status === 'too_many_connections') return misconfigured('multiple_connections');
  return authority({
    appOrganizationId: snapshot.organizationId,
    orgName: snapshot.orgName,
    workos: live.authority,
    enforcement: 'optional',
    organizationAuthorityVersion: snapshot.organizationAuthorityVersion,
    includeAuthorityVersion,
  });
}

/** The organization whose policy holds `domain`, and its authority; zero WorkOS calls without one. */
async function resolveDomain(
  domain: string,
  includeAuthorityVersion = false
): Promise<UtsSsoResolveResponse> {
  return answerSnapshot(
    await db.transaction(tx => domainSnapshot(tx, domain), {
      isolationLevel: 'repeatable read',
      accessMode: 'read only',
    }),
    undefined,
    includeAuthorityVersion
  );
}

async function resolveOrganization(
  appOrganizationId: string,
  workos?: WorkOS,
  includeAuthorityVersion = false
): Promise<UtsSsoResolveResponse> {
  // Postgres keys its policy map by its own lowercase UUID, and a WorkOS `externalId` is one, so
  // an uppercase request names the same organization without matching either.
  const organizationId = appOrganizationId.toLowerCase();
  return answerSnapshot(
    await db.transaction(tx => organizationSnapshot(tx, organizationId), {
      isolationLevel: 'repeatable read',
      accessMode: 'read only',
    }),
    workos,
    includeAuthorityVersion
  );
}

/**
 * The app organization a WorkOS connection belongs to: the connection's active state and the
 * `externalId` of the organization it is bound to. A connection that is inactive, unbound, bound
 * to an organization this app does not map, or not one the organization's policy serves answers
 * `not_found` (or `connection_organization_mismatch` while the policy still requires SSO).
 */
async function resolveConnection(
  workosConnectionId: string,
  includeAuthorityVersion = false
): Promise<UtsSsoResolveResponse> {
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
  // The reverse lookup still has to agree with getOrganization(id): reusing that response would
  // accept a stale mapping after the external ID moves to a different provider organization.
  const resolved = await resolveOrganization(
    appOrganizationId.data,
    workos,
    includeAuthorityVersion
  );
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

async function resolve(
  input: UtsSsoResolveRequest,
  includeAuthorityVersion = false
): Promise<UtsSsoResolveResponse> {
  if (input.kind === 'domain') return resolveDomain(input.domain, includeAuthorityVersion);
  if (input.kind === 'connection')
    return resolveConnection(input.workosConnectionId, includeAuthorityVersion);
  return resolveOrganization(input.appOrganizationId, undefined, includeAuthorityVersion);
}

function errorDetails(error: unknown): {
  name: string;
  message: string;
  status?: number;
  code?: string;
} {
  const record =
    error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : undefined;
  const details: { name: string; message: string; status?: number; code?: string } = {
    name:
      error instanceof Error
        ? error.name
        : typeof record?.name === 'string'
          ? record.name
          : typeof error,
    message:
      error instanceof Error
        ? error.message
        : typeof record?.message === 'string'
          ? record.message
          : typeof error === 'string'
            ? error
            : 'Unknown error',
  };
  if (typeof record?.status === 'number') details.status = record.status;
  if (typeof record?.code === 'string') details.code = record.code;
  return details;
}

export async function POST(request: Request): Promise<Response> {
  const admission = await verifyInternalServiceCall(request, grants, retry);
  if (!admission.ok) return admission.response;
  const parsed = UtsSsoResolveRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers });
  // Zero-downtime opt-in: only a caller that understands the new field asks for it.
  const includeAuthorityVersion = request.headers.get(UTS_AUTHORITY_VERSION_HEADER) === '1';
  try {
    return Response.json(await resolve(parsed.data, includeAuthorityVersion), { headers });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'uts.sso_resolve.error',
        kind: parsed.data.kind,
        error: errorDetails(error),
      })
    );
    return Response.json(retry, { status: 503, headers });
  }
}
