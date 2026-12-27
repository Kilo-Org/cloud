import type { WorkerDb } from '@kilocode/db/client';
import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/db/schema-types';
import {
  admitsInteractiveOrganizationCredentialFromRow,
  organizationSsoDomainsSql,
} from '@kilocode/worker-utils/organization-sso';
import {
  organizationMembershipJoinCondition,
  parentOrganizationMembershipJoinCondition,
  parentOrganizationMembershipsTable,
  parentOrganizationsTable,
  resolveEffectiveOrganizationRole,
} from '@kilocode/worker-utils/organization-membership';
import { isBlockedAccount } from '@kilocode/worker-utils/account-access';
import { isKiloUserCredentialPepperCurrent } from '@kilocode/worker-utils/kilo-token-pepper';
import { and, eq, isNull } from 'drizzle-orm';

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

type AttributionIdentityRow = {
  blockedAt: string | null;
  blockedReason: string | null;
  apiTokenPepper: string | null;
  organizationRole: OrganizationRole | null;
  inheritedOrganizationRole: OrganizationRole | null;
  organizationDeletedAt: string | null;
};

type AttributionIdentityWithSsoRow = AttributionIdentityRow & {
  id: string | null;
  domains: string[];
  parentOrganizationId: string | null;
  parentId: string | null;
  parentDeletedAt: string | null;
  parentDomains: string[];
  parentParentOrganizationId: string | null;
  workosOrganizationId: string | null;
  parentWorkosOrganizationId: string | null;
};

async function loadIdentityRow(
  db: IdentityDb,
  claims: AttributionIdentityClaims
): Promise<AttributionIdentityRow | undefined> {
  const [row] = await db
    .select({
      blockedAt: kilocode_users.blocked_at,
      blockedReason: kilocode_users.blocked_reason,
      apiTokenPepper: kilocode_users.api_token_pepper,
      organizationRole: organization_memberships.role,
      inheritedOrganizationRole: parentOrganizationMembershipsTable.role,
      organizationDeletedAt: organizations.deleted_at,
    })
    .from(kilocode_users)
    .leftJoin(organizations, eq(organizations.id, claims.organizationId))
    .leftJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        kiloUserId: kilocode_users.id,
        organizationIdColumn: organizations.id,
      })
    )
    .leftJoin(
      parentOrganizationsTable,
      eq(parentOrganizationsTable.id, organizations.parent_organization_id)
    )
    .leftJoin(
      parentOrganizationMembershipsTable,
      and(
        parentOrganizationMembershipJoinCondition(kilocode_users.id),
        isNull(parentOrganizationsTable.deleted_at)
      )
    )
    .where(eq(kilocode_users.id, claims.kiloUserId))
    .limit(1);
  return row;
}

async function loadIdentityWithSsoRow(
  db: IdentityDb,
  claims: AttributionIdentityClaims
): Promise<AttributionIdentityWithSsoRow | undefined> {
  const [row] = await db
    .select({
      blockedAt: kilocode_users.blocked_at,
      blockedReason: kilocode_users.blocked_reason,
      apiTokenPepper: kilocode_users.api_token_pepper,
      organizationRole: organization_memberships.role,
      inheritedOrganizationRole: parentOrganizationMembershipsTable.role,
      organizationDeletedAt: organizations.deleted_at,
      id: organizations.id,
      domains: organizationSsoDomainsSql(organizations.id),
      parentOrganizationId: organizations.parent_organization_id,
      parentId: parentOrganizationsTable.id,
      parentDeletedAt: parentOrganizationsTable.deleted_at,
      parentDomains: organizationSsoDomainsSql(parentOrganizationsTable.id),
      parentParentOrganizationId: parentOrganizationsTable.parent_organization_id,
      workosOrganizationId: organizations.external_org_id,
      parentWorkosOrganizationId: parentOrganizationsTable.external_org_id,
    })
    .from(kilocode_users)
    .leftJoin(organizations, eq(organizations.id, claims.organizationId))
    .leftJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        kiloUserId: kilocode_users.id,
        organizationIdColumn: organizations.id,
      })
    )
    .leftJoin(
      parentOrganizationsTable,
      eq(organizations.parent_organization_id, parentOrganizationsTable.id)
    )
    .leftJoin(
      parentOrganizationMembershipsTable,
      and(
        parentOrganizationMembershipJoinCondition(kilocode_users.id),
        isNull(parentOrganizationsTable.deleted_at)
      )
    )
    .where(eq(kilocode_users.id, claims.kiloUserId))
    .limit(1);
  return row;
}

function evaluateIdentityRow(
  row: AttributionIdentityRow,
  claims: AttributionIdentityClaims
): { refusal: AttributionIdentityRefusal } | { organizationRole: OrganizationRole } {
  if (isBlockedAccount(row)) {
    return { refusal: 'identity_blocked' };
  }
  if (
    claims.credential === 'legacy' &&
    !isKiloUserCredentialPepperCurrent(claims, row.apiTokenPepper)
  ) {
    return { refusal: 'credential_stale' };
  }
  const organizationRole = resolveEffectiveOrganizationRole(
    row.organizationRole,
    row.inheritedOrganizationRole
  );
  if (organizationRole === null || row.organizationDeletedAt !== null) {
    return { refusal: 'membership_missing' };
  }
  return { organizationRole };
}

/**
 * Resolves whether the claimed identity may act for the claimed organization, and the role its
 * membership holds. An identity is refused when the account row is gone, when the account is
 * blocked (`blocked_at` or `blocked_reason`, the same rule as runtime authorizations), when a
 * legacy token's pepper claim is not the account's current pepper, or when it holds no membership
 * row for a live organization.
 *
 * A UTS token names no role: the scope registry limits the mint to owners and members, and this
 * rule repeats that limit against the live membership, so a member who moved to a role the routes
 * do not serve stops acting without waiting for the token to expire.
 */
export async function findAttributionIdentityVerdict(
  db: IdentityDb,
  claims: AttributionIdentityClaims
): Promise<AttributionIdentityVerdict> {
  // An interactive user token answers to the organization's live SSO policy; a workload token
  // keeps its grant-based admission.
  const interactive = claims.credential === 'uts' && claims.interactive;
  const row = interactive
    ? await loadIdentityWithSsoRow(db, claims)
    : await loadIdentityRow(db, claims);
  if (!row) return { admitted: false, refusal: 'identity_missing' };
  const evaluated = evaluateIdentityRow(row, claims);
  if ('refusal' in evaluated) return { admitted: false, refusal: evaluated.refusal };

  if (claims.credential === 'uts') {
    if (claims.interactive) {
      const ssoRow = row as AttributionIdentityWithSsoRow;
      if (ssoRow.id === null) {
        return { admitted: false, refusal: 'membership_missing' };
      }
      const admittedBySso = await admitsInteractiveOrganizationCredentialFromRow(db, {
        organizationId: ssoRow.id,
        organization: {
          id: ssoRow.id,
          deletedAt: ssoRow.organizationDeletedAt,
          domains: ssoRow.domains,
          parentOrganizationId: ssoRow.parentOrganizationId,
          parentId: ssoRow.parentId,
          parentDeletedAt: ssoRow.parentDeletedAt,
          parentDomains: ssoRow.parentDomains,
          parentParentOrganizationId: ssoRow.parentParentOrganizationId,
          workosOrganizationId: ssoRow.workosOrganizationId,
          parentWorkosOrganizationId: ssoRow.parentWorkosOrganizationId,
        },
        amr: claims.amr,
        ...(claims.tokenOrganizationId !== undefined && {
          tokenOrganizationId: claims.tokenOrganizationId,
        }),
        ...(claims.ssoOrganizationId !== undefined && {
          ssoOrganizationId: claims.ssoOrganizationId,
        }),
      });
      if (!admittedBySso) return { admitted: false, refusal: 'sso_required' };
    }
    if (!isAttributionOrganizationRole(evaluated.organizationRole)) {
      return { admitted: false, refusal: 'role_not_allowed' };
    }
  }
  return { admitted: true, organizationRole: evaluated.organizationRole };
}
