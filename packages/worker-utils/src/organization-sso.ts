import type { WorkerDb } from '@kilocode/db/client';
import {
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import {
  admitsSsoPolicy,
  decideOrganizationSsoPolicy,
  interactiveSsoProof,
  type EffectiveOrganizationSsoPolicy,
  type OrganizationSsoRow,
  type SsoAuthorityRow,
  type SsoProof,
} from '@kilocode/app-shared/organizations/sso-policy';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import { and, eq, inArray, isNull, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  organizationMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationMembershipJoinCondition,
  parentOrganizationsTable,
  parentOrganizationMembershipsTable,
} from './organization-membership';

export type { SsoAuthorityRow };

type OrganizationSsoDb = Pick<WorkerDb, 'select'>;

export const organizationSsoParentTable = alias(
  organizations,
  'worker_sso_policy_parent_organizations'
);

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

export function organizationDomains(organizationId: SQLWrapper) {
  return sql<
    string[]
  >`COALESCE((SELECT array_agg(${organization_sso_domains.domain} ORDER BY ${organization_sso_domains.domain}) FROM ${organization_sso_domains} WHERE ${organization_sso_domains.organization_id} = ${organizationId}), '{}'::text[])`;
}

/**
 * The live domain authorities of every domain claimed by the given organizations, as one JSON
 * array selected alongside the organization rows. A soft-deleted organization claims nothing.
 */
export function organizationLiveDomainAuthorities(
  ...organizationIds: SQLWrapper[]
): SQL<SsoAuthorityRow[]> {
  const ids = sql.join(organizationIds, sql`, `);
  return sql<SsoAuthorityRow[]>`COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'id', authority.id,
      'domain', live_domain.domain,
      'matchedDomain', lower(btrim(live_domain.domain)),
      'parentOrganizationId', authority.parent_organization_id,
      'workosOrganizationId', authority.external_org_id
    ) ORDER BY live_domain.domain)
    FROM ${organization_sso_domains} live_domain
    INNER JOIN ${organizations} authority ON authority.id = live_domain.organization_id
    WHERE authority.deleted_at IS NULL
      AND lower(btrim(live_domain.domain)) IN (
        SELECT lower(btrim(claimed.domain))
        FROM ${organization_sso_domains} claimed
        WHERE claimed.organization_id IN (${ids})
      )
  ), '[]'::jsonb)`;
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
      parentId: organizationSsoParentTable.id,
      parentDeletedAt: organizationSsoParentTable.deleted_at,
      parentDomains: organizationDomains(organizationSsoParentTable.id),
      parentParentOrganizationId: organizationSsoParentTable.parent_organization_id,
      workosOrganizationId: organizations.external_org_id,
      parentWorkosOrganizationId: organizationSsoParentTable.external_org_id,
    })
    .from(organizations)
    .leftJoin(
      organizationSsoParentTable,
      eq(organizations.parent_organization_id, organizationSsoParentTable.id)
    )
    .where(eq(organizations.id, organizationId));
}

/** The organization/parent SSO fields and live domain authorities a single row read returns. */
export type OrganizationSsoPolicyRow = OrganizationSsoRow & {
  authorities: readonly SsoAuthorityRow[];
};

function groupAuthoritiesByDomain(
  authorities: readonly SsoAuthorityRow[]
): Map<string, SsoAuthorityRow[]> {
  const authoritiesByDomain = new Map<string, SsoAuthorityRow[]>();
  for (const authority of authorities) {
    const matches = authoritiesByDomain.get(authority.matchedDomain) ?? [];
    matches.push(authority);
    authoritiesByDomain.set(authority.matchedDomain, matches);
  }
  return authoritiesByDomain;
}

/** The effective SSO policy of one organization, from its row and live authorities alone. */
function effectivePolicyForRow(row: OrganizationSsoPolicyRow): EffectiveOrganizationSsoPolicy {
  const { authorities, ...organization } = row;
  return decideOrganizationSsoPolicy(
    {
      organizationsById: new Map([[organization.id, organization]]),
      authoritiesByDomain: groupAuthoritiesByDomain(authorities),
    },
    organization.id
  );
}

/**
 * Whether an interactive organization credential may act, decided from a row already read in the
 * request. Delegates to the same policy decision and admission rules as
 * {@link admitsInteractiveOrganizationCredential}.
 */
export function admitsInteractiveOrganizationCredentialFromRow(
  row: OrganizationSsoPolicyRow,
  params: {
    amr: readonly string[] | undefined;
    tokenOrganizationId?: string | null;
    ssoOrganizationId?: string;
  }
): boolean {
  return admitsSsoPolicy(
    effectivePolicyForRow(row),
    interactiveSsoProof({
      amr: params.amr,
      tokenOrganizationId: params.tokenOrganizationId,
      workosOrganizationId: params.ssoOrganizationId,
    })
  );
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

  const authoritiesByDomain = groupAuthoritiesByDomain(
    await loadLiveDomainAuthorities(db, [...normalizedDomains])
  );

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
  return admitsSsoPolicy(
    policy,
    interactiveSsoProof({
      amr: params.amr,
      tokenOrganizationId: params.tokenOrganizationId,
      workosOrganizationId: params.ssoOrganizationId,
    })
  );
}

/** Whether a credential may act for the organization at all. */
export type OrganizationCredentialAccess = 'not_member' | 'admitted' | 'sso_required';

/** Whether an interactive credential may act for the organization at all. */
export type InteractiveOrganizationAccess = OrganizationCredentialAccess;

/**
 * Whether any UTS credential (interactive bearer or personal access token) that names
 * `organizationId` may act for it: the account must hold a direct membership or an inherited
 * parent membership, and the organization's live SSO policy must admit the credential's `SsoProof`.
 * Membership and the target/parent SSO rows arrive in one Postgres query; the membership answer
 * refuses before any domain-authority read.
 */
export async function readOrganizationCredentialAccess(
  db: OrganizationSsoDb,
  params: {
    kiloUserId: string;
    organizationId: string;
    proof: SsoProof;
  }
): Promise<OrganizationCredentialAccess> {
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
  return admitsSsoPolicy(policy, params.proof) ? 'admitted' : 'sso_required';
}

/**
 * Whether an interactive credential that names `organizationId` may act for it. Delegates to
 * {@link readOrganizationCredentialAccess} with {@link interactiveSsoProof}.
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
  return readOrganizationCredentialAccess(db, {
    kiloUserId: params.kiloUserId,
    organizationId: params.organizationId,
    proof: interactiveSsoProof({
      amr: params.amr,
      tokenOrganizationId: params.tokenOrganizationId,
      workosOrganizationId: params.ssoOrganizationId,
    }),
  });
}
