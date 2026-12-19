import type { WorkerDb } from '@kilocode/db/client';
import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/db/schema-types';
import { isKiloUserCredentialPepperCurrent } from '@kilocode/worker-utils/kilo-token-pepper';
import {
  admitsInteractiveOrganizationCredentialFromRow,
  organizationDomains,
  organizationLiveDomainAuthorities,
  organizationSsoParentTable,
  type SsoAuthorityRow,
} from '@kilocode/worker-utils/organization-sso';
import { and, eq, sql } from 'drizzle-orm';

// Account rules for a signed organization claim: the claim names an identity and an
// organization, and both must still hold before the claim authorizes a write.

type IdentityDb = Pick<WorkerDb, 'select'>;

export type AttributionIdentityRefusal =
  | 'identity_missing'
  | 'identity_blocked'
  | 'credential_stale'
  | 'membership_missing'
  | 'sso_required'
  | 'role_not_allowed';

/**
 * The claims the account rule reads, by the credential that carried them. A legacy Kilo JWT
 * carries the account's pepper claim, which the stored pepper must still match; a UTS access token
 * carries none, because the verifier that admitted it already refused a revoked session or key.
 */
export type AttributionIdentityClaims =
  | {
      credential: 'legacy';
      kiloUserId: string;
      organizationId: string;
      /** The token's `apiTokenPepper` claim; `undefined` when the token carries none. */
      apiTokenPepper: string | null | undefined;
    }
  | {
      credential: 'uts';
      kiloUserId: string;
      organizationId: string;
      amr: readonly string[] | undefined;
      interactive: boolean;
      tokenOrganizationId: string | undefined;
      ssoOrganizationId: string | undefined;
    };

/** The organization roles an attribution token may act in, as the legacy claim schema names them. */
export type AttributionOrganizationRole = Extract<OrganizationRole, 'owner' | 'member'>;

export type AttributionIdentityVerdict =
  /** The identity may act; `organizationRole` is the live membership role. */
  | { admitted: true; organizationRole: OrganizationRole }
  | { admitted: false; refusal: AttributionIdentityRefusal };

function isAttributionOrganizationRole(
  role: OrganizationRole
): role is AttributionOrganizationRole {
  return role === 'owner' || role === 'member';
}

type IdentityRow = {
  blockedAt: string | null;
  blockedReason: string | null;
  apiTokenPepper: string | null;
  organizationId: string | null;
  organizationDeletedAt: string | null;
  organizationRole: OrganizationRole | null;
};

type InteractiveIdentityRow = IdentityRow & {
  organizationDomains: string[];
  parentOrganizationId: string | null;
  parentId: string | null;
  parentDeletedAt: string | null;
  parentDomains: string[];
  parentParentOrganizationId: string | null;
  workosOrganizationId: string | null;
  parentWorkosOrganizationId: string | null;
  organizationAuthorities: SsoAuthorityRow[];
};

const identityColumns = {
  blockedAt: kilocode_users.blocked_at,
  blockedReason: kilocode_users.blocked_reason,
  apiTokenPepper: kilocode_users.api_token_pepper,
  organizationId: organizations.id,
  organizationDeletedAt: organizations.deleted_at,
  organizationRole: organization_memberships.role,
} as const;

function verdictFromRow(
  row: IdentityRow | undefined,
  claims: AttributionIdentityClaims,
  interactiveRow?: InteractiveIdentityRow
): AttributionIdentityVerdict {
  if (!row) return { admitted: false, refusal: 'identity_missing' };
  if (row.blockedAt !== null || row.blockedReason !== null) {
    return { admitted: false, refusal: 'identity_blocked' };
  }
  if (
    claims.credential === 'legacy' &&
    !isKiloUserCredentialPepperCurrent(claims, row.apiTokenPepper)
  ) {
    return { admitted: false, refusal: 'credential_stale' };
  }

  // A missing membership row, a missing organization and a soft-deleted organization are all
  // the same refusal; the live organization row is what makes a membership usable.
  if (
    row.organizationRole === null ||
    row.organizationId === null ||
    row.organizationDeletedAt !== null
  ) {
    return { admitted: false, refusal: 'membership_missing' };
  }
  // An interactive user token answers to the organization's live SSO policy; a workload token
  // keeps its grant-based admission.
  if (claims.credential === 'uts' && claims.interactive) {
    if (interactiveRow === undefined) throw new Error('interactive identity row was not loaded');
    const admitted = admitsInteractiveOrganizationCredentialFromRow(
      {
        id: row.organizationId,
        deletedAt: row.organizationDeletedAt,
        domains: interactiveRow.organizationDomains,
        parentOrganizationId: interactiveRow.parentOrganizationId,
        parentId: interactiveRow.parentId,
        parentDeletedAt: interactiveRow.parentDeletedAt,
        parentDomains: interactiveRow.parentDomains,
        parentParentOrganizationId: interactiveRow.parentParentOrganizationId,
        workosOrganizationId: interactiveRow.workosOrganizationId,
        parentWorkosOrganizationId: interactiveRow.parentWorkosOrganizationId,
        authorities: interactiveRow.organizationAuthorities,
      },
      {
        amr: claims.amr,
        ...(claims.tokenOrganizationId !== undefined && {
          tokenOrganizationId: claims.tokenOrganizationId,
        }),
        ...(claims.ssoOrganizationId !== undefined && {
          ssoOrganizationId: claims.ssoOrganizationId,
        }),
      }
    );
    if (!admitted) return { admitted: false, refusal: 'sso_required' };
  }
  if (claims.credential === 'uts' && !isAttributionOrganizationRole(row.organizationRole)) {
    return { admitted: false, refusal: 'role_not_allowed' };
  }

  return { admitted: true, organizationRole: row.organizationRole };
}

/**
 * Resolves whether the claimed identity may act for the claimed organization, and the role its
 * membership holds. An identity is refused when the account row is gone, when the account is
 * blocked (`blocked_at` or `blocked_reason`, the same rule as runtime authorizations), when a
 * legacy token's pepper claim is not the account's current pepper, when it holds no membership
 * row for a live organization, or when an interactive UTS token's organization SSO policy does
 * not admit it.
 *
 * A UTS token names no role: the scope registry limits the mint to owners and members, and this
 * rule repeats that limit against the live membership, so a member who moved to a role the routes
 * do not serve stops acting without waiting for the token to expire.
 *
 * The account, membership, live organization and (for interactive UTS) SSO rows are all read in
 * one SELECT, so a request holds one database connection under the Worker's single-connection
 * pool. Legacy and workload tokens omit the parent-organization join and SSO domain subqueries.
 */
export async function findAttributionIdentityVerdict(
  db: IdentityDb,
  claims: AttributionIdentityClaims
): Promise<AttributionIdentityVerdict> {
  const canonicalOrganizationId = claims.organizationId.toLowerCase();
  const whereAccount = eq(kilocode_users.id, claims.kiloUserId);
  const membershipJoin =
    and(
      eq(organization_memberships.organization_id, canonicalOrganizationId),
      eq(organization_memberships.kilo_user_id, kilocode_users.id)
    ) ?? sql`false`;
  const organizationJoin = eq(organizations.id, canonicalOrganizationId);

  if (claims.credential === 'uts' && claims.interactive) {
    const [row] = await db
      .select({
        ...identityColumns,
        organizationDomains: organizationDomains(organizations.id),
        parentOrganizationId: organizations.parent_organization_id,
        parentId: organizationSsoParentTable.id,
        parentDeletedAt: organizationSsoParentTable.deleted_at,
        parentDomains: organizationDomains(organizationSsoParentTable.id),
        parentParentOrganizationId: organizationSsoParentTable.parent_organization_id,
        workosOrganizationId: organizations.external_org_id,
        parentWorkosOrganizationId: organizationSsoParentTable.external_org_id,
        organizationAuthorities: organizationLiveDomainAuthorities(
          organizations.id,
          organizationSsoParentTable.id
        ),
      })
      .from(kilocode_users)
      .leftJoin(organization_memberships, membershipJoin)
      .leftJoin(organizations, organizationJoin)
      .leftJoin(
        organizationSsoParentTable,
        eq(organizations.parent_organization_id, organizationSsoParentTable.id)
      )
      .where(whereAccount)
      .limit(1);
    return verdictFromRow(row, claims, row);
  }

  const [row] = await db
    .select(identityColumns)
    .from(kilocode_users)
    .leftJoin(organization_memberships, membershipJoin)
    .leftJoin(organizations, organizationJoin)
    .where(whereAccount)
    .limit(1);
  return verdictFromRow(row, claims);
}
