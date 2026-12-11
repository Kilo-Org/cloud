import type { WorkerDb } from '@kilocode/db/client';
import {
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import {
  decideOrganizationSsoPolicy,
  type EffectiveOrganizationSsoPolicy,
  type OrganizationSsoRow,
  type SsoAuthorityRow,
} from '@kilocode/app-shared/organizations/sso-policy';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import { and, eq, inArray, isNull, sql, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  organizationMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationMembershipJoinCondition,
  parentOrganizationsTable,
  parentOrganizationMembershipsTable,
} from './organization-membership';

type OrganizationSsoDb = Pick<WorkerDb, 'select'>;

const parentOrganizations = alias(organizations, 'worker_sso_policy_parent_organizations');

/**
 * The live organization claims for each of the given normalized domains, as the shared policy
 * decision reads them. A soft-deleted organization claims nothing.
 */
async function loadLiveDomainAuthorities(
  db: OrganizationSsoDb,
  domains: readonly string[]
): Promise<SsoAuthorityRow[]> {
  if (domains.length === 0) return [];

  return db
    .select({
      id: organizations.id,
      domain: organization_sso_domains.domain,
      matchedDomain: sql<string>`lower(${organization_sso_domains.domain})`,
      parentOrganizationId: organizations.parent_organization_id,
      workosOrganizationId: organizations.external_org_id,
    })
    .from(organization_sso_domains)
    .innerJoin(organizations, eq(organizations.id, organization_sso_domains.organization_id))
    .where(
      and(inArray(organization_sso_domains.domain, [...domains]), isNull(organizations.deleted_at))
    );
}

function organizationDomains(organizationId: SQLWrapper) {
  return sql<
    string[]
  >`COALESCE((SELECT array_agg(${organization_sso_domains.domain} ORDER BY ${organization_sso_domains.domain}) FROM ${organization_sso_domains} WHERE ${organization_sso_domains.organization_id} = ${organizationId}), '{}'::text[])`;
}

/**
 * The rows the shared policy decision reads for one organization: the organization and its
 * parent. The parent is read without a `deleted_at` filter: the decision itself reports a
 * soft-deleted parent as `deleted_parent`.
 */
async function loadOrganizationSsoRows(
  db: OrganizationSsoDb,
  organizationId: string
): Promise<OrganizationSsoRow[]> {
  return db
    .select({
      id: organizations.id,
      deletedAt: organizations.deleted_at,
      domains: organizationDomains(organizations.id),
      parentOrganizationId: organizations.parent_organization_id,
      parentId: parentOrganizations.id,
      parentDeletedAt: parentOrganizations.deleted_at,
      parentDomains: organizationDomains(parentOrganizations.id),
      parentParentOrganizationId: parentOrganizations.parent_organization_id,
      workosOrganizationId: organizations.external_org_id,
      parentWorkosOrganizationId: parentOrganizations.external_org_id,
    })
    .from(organizations)
    .leftJoin(parentOrganizations, eq(organizations.parent_organization_id, parentOrganizations.id))
    .where(eq(organizations.id, organizationId));
}

/**
 * The effective SSO policy decided from rows already read in this request, plus the live
 * authority of every domain those rows claim.
 */
async function effectivePolicyForRows(
  db: OrganizationSsoDb,
  organizationRows: readonly OrganizationSsoRow[],
  organizationId: string
): Promise<EffectiveOrganizationSsoPolicy> {
  const normalizedDomains = new Set<string>();
  for (const organization of organizationRows) {
    for (const rawDomain of [...organization.domains, ...organization.parentDomains]) {
      const domain = normalizeSsoDomain(rawDomain);
      if (domain) normalizedDomains.add(domain);
    }
  }

  const authoritiesByDomain = new Map<string, SsoAuthorityRow[]>();
  for (const authority of await loadLiveDomainAuthorities(db, [...normalizedDomains])) {
    const matches = authoritiesByDomain.get(authority.matchedDomain) ?? [];
    matches.push(authority);
    authoritiesByDomain.set(authority.matchedDomain, matches);
  }

  return decideOrganizationSsoPolicy(
    {
      organizationsById: new Map(
        organizationRows.map(organization => [organization.id, organization])
      ),
      authoritiesByDomain,
    },
    organizationId
  );
}

/** The effective SSO policy status of one organization, from one read of its live rows. */
export async function findEffectiveOrganizationSsoStatus(
  db: OrganizationSsoDb,
  organizationId: string
): Promise<'required' | 'not_required' | 'misconfigured'> {
  // The same organization may arrive in either UUID case; the rows and the lookup are canonical.
  const canonicalOrganizationId = organizationId.toLowerCase();
  const rows = await loadOrganizationSsoRows(db, canonicalOrganizationId);
  return (await effectivePolicyForRows(db, rows, canonicalOrganizationId)).status;
}

/**
 * Whether an interactive organization credential may act for its organization. An organization
 * without a policy, or one whose policy requires no SSO, admits every interactive credential.
 * A policy that requires SSO admits one only when its `amr` records an SSO sign-in; a
 * misconfiguration, or a token without that record, admits none.
 *
 * `tokenOrganizationId` is the organization the credential itself binds, when the receiver can
 * name one. A required policy then admits the organization itself or, under a policy inherited
 * from a direct parent, the parent the policy comes from: a session signed through either proves
 * the method this organization asks for. A personal credential that binds none cannot name one,
 * and one bound elsewhere proves nothing about this organization. Omit it on a receiver whose
 * personal credentials carry no bound organization, such as the Web membership gate, where the
 * SSO method stands as the account's proof.
 *
 * `ssoOrganizationId` is the WorkOS organization the credential signed through, when its token
 * carries one. A required policy admits it only when it names the policy source's own WorkOS
 * organization, so a session signed for one payer never stands as another's proof. A credential
 * minted before that provenance was recorded omits it and keeps the `amr`-only admission.
 */
export async function admitsInteractiveOrganizationCredential(
  db: OrganizationSsoDb,
  params: {
    organizationId: string;
    amr: readonly string[] | undefined;
    tokenOrganizationId?: string | null;
    ssoOrganizationId?: string;
  }
): Promise<boolean> {
  const canonicalOrganizationId = params.organizationId.toLowerCase();
  const policy = await effectivePolicyForRows(
    db,
    await loadOrganizationSsoRows(db, canonicalOrganizationId),
    canonicalOrganizationId
  );
  return admitsInteractiveOrganizationPolicy(policy, params);
}

/** Whether an interactive credential may act for the organization at all. */
export type InteractiveOrganizationAccess = 'not_member' | 'admitted' | 'sso_required';

/**
 * Whether an interactive credential that names `organizationId` may act for it: the account must
 * hold a direct membership or an inherited parent membership, and the organization's live SSO
 * policy must admit the credential. Membership and the target/parent SSO rows arrive in one
 * Postgres query; the membership answer refuses before any domain-authority read.
 */
export async function readInteractiveOrganizationAccess(
  db: OrganizationSsoDb,
  params: {
    kiloUserId: string;
    organizationId: string;
    amr: readonly string[] | undefined;
    tokenOrganizationId?: string | null;
    ssoOrganizationId?: string;
  }
): Promise<InteractiveOrganizationAccess> {
  const canonicalOrganizationId = params.organizationId.toLowerCase();
  const [row] = await db
    .select({
      id: organizations.id,
      deletedAt: organizations.deleted_at,
      domains: organizationDomains(organizations.id),
      parentOrganizationId: organizations.parent_organization_id,
      parentId: parentOrganizationsTable.id,
      parentDeletedAt: parentOrganizationsTable.deleted_at,
      parentDomains: organizationDomains(parentOrganizationsTable.id),
      parentParentOrganizationId: parentOrganizationsTable.parent_organization_id,
      workosOrganizationId: organizations.external_org_id,
      parentWorkosOrganizationId: parentOrganizationsTable.external_org_id,
      directMember: sql<boolean>`${organization_memberships.id} IS NOT NULL`,
      inheritedMember: sql<boolean>`${parentOrganizationMembershipsTable.id} IS NOT NULL`,
    })
    .from(organizations)
    .leftJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        kiloUserId: params.kiloUserId,
        organizationIdColumn: organizations.id,
      })
    )
    .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .leftJoin(
      parentOrganizationMembershipsTable,
      parentOrganizationMembershipJoinCondition(params.kiloUserId)
    )
    .where(eq(organizations.id, canonicalOrganizationId))
    .limit(1);
  if (row === undefined) return 'not_member';
  const { directMember, inheritedMember, ...organizationRow } = row;
  // A soft-deleted organization admits nobody, exactly as the membership read treats it.
  if (organizationRow.deletedAt !== null || (!directMember && !inheritedMember)) {
    return 'not_member';
  }
  const policy = await effectivePolicyForRows(db, [organizationRow], canonicalOrganizationId);
  return admitsInteractiveOrganizationPolicy(policy, params) ? 'admitted' : 'sso_required';
}

/**
 * The admission rule over one already-resolved policy, for a receiver that reads several
 * organizations' policies in one batch.
 */
export function admitsInteractiveOrganizationPolicy(
  policy: EffectiveOrganizationSsoPolicy,
  params: {
    amr: readonly string[] | undefined;
    tokenOrganizationId?: string | null;
    /**
     * The WorkOS organization the credential signed through (`sso_org`). A credential that names
     * one proves this policy only when it names the effective source's own; a credential minted
     * before provenance was recorded omits it and keeps the `amr`-only admission.
     */
    ssoOrganizationId?: string;
  }
): boolean {
  if (policy.status === 'not_required') return true;
  if (policy.status !== 'required') return false;
  if (params.amr?.includes('sso') !== true) return false;
  // A token that names the WorkOS organization it signed through must name the one this policy's
  // source binds: a session signed for another payer is not this organization's proof, however
  // it reached the receiver.
  if (
    params.ssoOrganizationId !== undefined &&
    params.ssoOrganizationId !== policy.workosOrganizationId
  ) {
    return false;
  }
  if (params.tokenOrganizationId === undefined) return true;
  if (params.tokenOrganizationId === null) return false;
  // An inherited policy makes the parent the organization a credential bound through it signs, so
  // a session for either the child or the policy's source organization is the proof this
  // organization's policy asks for.
  const boundOrganizationId = params.tokenOrganizationId.toLowerCase();
  return (
    boundOrganizationId === policy.organizationId.toLowerCase() ||
    boundOrganizationId === policy.sourceOrganizationId.toLowerCase()
  );
}
