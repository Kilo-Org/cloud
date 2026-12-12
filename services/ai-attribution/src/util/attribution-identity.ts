import type { WorkerDb } from '@kilocode/db/client';
import { kilocode_users } from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/db/schema-types';
import { findOrganizationMemberRole } from '@kilocode/worker-utils/account-access';
import { admitsInteractiveOrganizationCredential } from '@kilocode/worker-utils/organization-sso';
import { isKiloUserCredentialPepperCurrent } from '@kilocode/worker-utils/kilo-token-pepper';
import { eq } from 'drizzle-orm';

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
  const [account] = await db
    .select({
      blockedAt: kilocode_users.blocked_at,
      blockedReason: kilocode_users.blocked_reason,
      apiTokenPepper: kilocode_users.api_token_pepper,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, claims.kiloUserId))
    .limit(1);

  if (!account) return { admitted: false, refusal: 'identity_missing' };
  if (account.blockedAt !== null || account.blockedReason !== null) {
    return { admitted: false, refusal: 'identity_blocked' };
  }
  if (
    claims.credential === 'legacy' &&
    !isKiloUserCredentialPepperCurrent(claims, account.apiTokenPepper)
  ) {
    return { admitted: false, refusal: 'credential_stale' };
  }

  const organizationRole = await findOrganizationMemberRole(
    db,
    claims.organizationId,
    claims.kiloUserId
  );
  if (organizationRole === null) return { admitted: false, refusal: 'membership_missing' };
  // An interactive user token answers to the organization's live SSO policy; a workload token
  // keeps its grant-based admission.
  if (
    claims.credential === 'uts' &&
    claims.interactive &&
    !(await admitsInteractiveOrganizationCredential(db, {
      organizationId: claims.organizationId,
      amr: claims.amr,
      ...(claims.tokenOrganizationId !== undefined && {
        tokenOrganizationId: claims.tokenOrganizationId,
      }),
      ...(claims.ssoOrganizationId !== undefined && {
        ssoOrganizationId: claims.ssoOrganizationId,
      }),
    }))
  ) {
    return { admitted: false, refusal: 'sso_required' };
  }
  if (claims.credential === 'uts' && !isAttributionOrganizationRole(organizationRole)) {
    return { admitted: false, refusal: 'role_not_allowed' };
  }

  return { admitted: true, organizationRole };
}
