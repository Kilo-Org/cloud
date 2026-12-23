import { z } from 'zod';
import type { WorkOS } from '@workos-inc/node';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { organizations, uts_web_authority_versions } from '@kilocode/db/schema';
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
  resolveSsoAuthoritySnapshotForDomain,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import {
  isWorkosNotFound,
  lookupLiveSso,
  type WorkosAuthority,
} from '@/lib/organizations/workos-authority';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { getWorkOsClient } from '@/lib/workos';

/**
 * The live organization SSO authority, read by UTS on a cold login, a grant binding or a consent
 * pick. UTS holds no SSO mirror: this route answers from the app's Postgres policy and the WorkOS
 * organization the policy names, and every answer names fixed labels only — never an address,
 * domain, organization id or token.
 */

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_SSO_RESOLVE_SCOPE, workload: 'uts', caller: 'uts' }];
const MAX_SSO_RESOLVE_BODY_BYTES = 16 * 1024;
const notFound = { outcome: 'not_found' } as const;
const retry = { outcome: 'retry' } as const;

function misconfigured(reason: UtsSsoMisconfiguredReason): UtsSsoResolveResponse {
  console.warn(JSON.stringify({ event: 'uts.sso_resolve.misconfigured', reason }));
  return { outcome: 'misconfigured', reason };
}

/**
 * The Postgres facts one answer is built from, read in ONE consistent Postgres snapshot (one
 * primary `SELECT` for domain lookups, or one `REPEATABLE READ READ ONLY` transaction for
 * organization lookups): the effective policy, the source organization's live name, and its
 * organization-stream authority version. `answered` is a verdict Postgres alone decides; the other
 * two still need the live WorkOS read, which runs after the Postgres read completes so a provider
 * call never holds a snapshot open. The version therefore fences exactly the policy snapshot,
 * never a later one.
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

/**
 * A live organization's name and organization-stream authority version, or null when its row is
 * missing or soft-deleted, read in one statement with a left join on the indexed text subject.
 */
async function liveOrganizationFacts(
  tx: DrizzleTransaction,
  id: string
): Promise<{ name: string; authorityVersion: number } | null> {
  const [row] = await tx
    .select({
      name: organizations.name,
      sourceVersion: uts_web_authority_versions.source_version,
    })
    .from(organizations)
    .leftJoin(
      uts_web_authority_versions,
      and(
        eq(uts_web_authority_versions.stream, 'organization'),
        sql`${uts_web_authority_versions.subject} = ${organizations.id}::text`
      )
    )
    .where(and(eq(organizations.id, id), isNull(organizations.deleted_at)))
    .limit(1);
  if (row === undefined) return null;
  return { name: row.name, authorityVersion: row.sourceVersion ?? 0 };
}

async function requiredSnapshot(
  tx: DrizzleTransaction,
  sourceOrganizationId: string,
  policyDomains: readonly string[]
): Promise<PolicySnapshot> {
  const facts = await liveOrganizationFacts(tx, sourceOrganizationId);
  if (facts === null)
    return { kind: 'answered', response: misconfigured('organization_not_found') };
  return {
    kind: 'required',
    sourceOrganizationId,
    policyDomains,
    orgName: facts.name,
    organizationAuthorityVersion: facts.authorityVersion,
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
  const facts = await liveOrganizationFacts(tx, organizationId);
  if (facts === null) return { kind: 'answered', response: notFound };
  return {
    kind: 'optional',
    organizationId,
    orgName: facts.name,
    organizationAuthorityVersion: facts.authorityVersion,
  };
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
  const authorityForDomain = await resolveSsoAuthoritySnapshotForDomain(domain, db);
  const snapshot: PolicySnapshot =
    authorityForDomain.status === 'not_required'
      ? { kind: 'answered', response: notFound }
      : authorityForDomain.status === 'misconfigured'
        ? { kind: 'answered', response: misconfigured(authorityForDomain.reason) }
        : {
            kind: 'required',
            sourceOrganizationId: authorityForDomain.sourceOrganizationId,
            policyDomains: [domain],
            orgName: authorityForDomain.orgName,
            organizationAuthorityVersion: authorityForDomain.organizationAuthorityVersion,
          };
  return answerSnapshot(snapshot, undefined, includeAuthorityVersion);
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

export async function POST(request: Request): Promise<Response> {
  const admission = await verifyInternalServiceCall(request, grants, retry);
  if (!admission.ok) return admission.response;
  let rawBody: unknown;
  try {
    rawBody = await readBoundedJson(request, MAX_SSO_RESOLVE_BODY_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return Response.json({ error: 'payload_too_large' }, { status: 413, headers });
    }
    throw error;
  }
  const parsed = UtsSsoResolveRequestSchema.safeParse(rawBody);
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
