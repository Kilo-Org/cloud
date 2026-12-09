import type { WorkerDb } from '@kilocode/db/client';
import { organization_sso_domains, organizations } from '@kilocode/db/schema';
import {
  decideOrganizationSsoPolicy,
  type OrganizationSsoInput,
  type OrganizationSsoRow,
  type SsoAuthorityRow,
} from '@kilocode/app-shared/organizations/sso-policy';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import { and, eq, inArray, isNull, sql, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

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
 * parent, and the live authority of every domain they claim. The parent is read without a
 * `deleted_at` filter: the decision itself reports a soft-deleted parent as `deleted_parent`.
 */
async function loadOrganizationSsoInput(
  db: OrganizationSsoDb,
  organizationId: string
): Promise<OrganizationSsoInput> {
  const organizationRows: OrganizationSsoRow[] = await db
    .select({
      id: organizations.id,
      deletedAt: organizations.deleted_at,
      domains: organizationDomains(organizations.id),
      parentOrganizationId: organizations.parent_organization_id,
      parentId: parentOrganizations.id,
      parentDeletedAt: parentOrganizations.deleted_at,
      parentDomains: organizationDomains(parentOrganizations.id),
      parentParentOrganizationId: parentOrganizations.parent_organization_id,
    })
    .from(organizations)
    .leftJoin(parentOrganizations, eq(organizations.parent_organization_id, parentOrganizations.id))
    .where(eq(organizations.id, organizationId));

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

  return {
    organizationsById: new Map(
      organizationRows.map(organization => [organization.id, organization])
    ),
    authoritiesByDomain,
  };
}

/** The effective SSO policy status of one organization, from one read of its live rows. */
export async function findEffectiveOrganizationSsoStatus(
  db: OrganizationSsoDb,
  organizationId: string
): Promise<'required' | 'not_required' | 'misconfigured'> {
  // The same organization may arrive in either UUID case; the rows and the lookup are canonical.
  const canonicalOrganizationId = organizationId.toLowerCase();
  const input = await loadOrganizationSsoInput(db, canonicalOrganizationId);
  return decideOrganizationSsoPolicy(input, canonicalOrganizationId).status;
}

/**
 * Whether an interactive organization credential may act for its organization. An organization
 * without a policy, or one whose policy requires no SSO, admits every interactive credential.
 * A policy that requires SSO admits one only when its `amr` records an SSO sign-in; a
 * misconfiguration, or a token without that record, admits none.
 *
 * `tokenOrganizationId` is the organization the credential itself binds, when the receiver can
 * name one. A required policy then admits only that organization: an SSO sign-in for another
 * organization proves nothing about this one, and a personal credential that binds none cannot
 * satisfy it. Omit it on a receiver whose personal credentials carry no bound organization, such
 * as the Web membership gate, where the SSO method stands as the account's proof.
 */
export async function admitsInteractiveOrganizationCredential(
  db: OrganizationSsoDb,
  params: {
    organizationId: string;
    amr: readonly string[] | undefined;
    tokenOrganizationId?: string | null;
  }
): Promise<boolean> {
  const status = await findEffectiveOrganizationSsoStatus(db, params.organizationId);
  if (status === 'not_required') return true;
  if (status !== 'required') return false;
  if (params.amr?.includes('sso') !== true) return false;
  if (params.tokenOrganizationId === undefined) return true;
  return (
    params.tokenOrganizationId !== null &&
    params.tokenOrganizationId.toLowerCase() === params.organizationId.toLowerCase()
  );
}
