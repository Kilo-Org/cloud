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
import {
  hasPunycodeLabel,
  normalizeSsoDomain,
  ssoDomainLookupCandidates,
  ssoDomainStoredMatchesCandidates,
} from '@kilocode/app-shared/organizations/sso-domain';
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
  const normalizedDomains = [
    ...new Set(domains.map(domain => normalizeSsoDomain(domain) ?? domain)),
  ];
  const lookupSets = normalizedDomains.map(domain => ({
    domain,
    candidates: ssoDomainLookupCandidates(domain),
  }));
  const lookupDomains = new Set<string>();
  for (const { candidates } of lookupSets) {
    for (const candidate of candidates) lookupDomains.add(candidate);
  }
  if (lookupDomains.size === 0) return [];

  const lookupValues = [...lookupDomains];
  const rows = await db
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
      and(
        // Legacy rows may hold a lowercase compatibility form (for example
        // fullwidth letters) that NFKC folds to the same canonical domain.
        sql`${organization_sso_domains.domain} = lower(${organization_sso_domains.domain})`,
        inArray(
          sql<string>`lower(normalize(${organization_sso_domains.domain}, NFKC))`,
          lookupValues
        ),
        isNull(organizations.deleted_at)
      )
    );
  const authorities: SsoAuthorityRow[] = [];
  for (const row of rows) {
    let matched = false;
    for (const { domain, candidates } of lookupSets) {
      if (!ssoDomainStoredMatchesCandidates(candidates, row.domain)) continue;
      matched = true;
      authorities.push({ ...row, matchedDomain: domain });
    }
    if (!matched) {
      authorities.push({
        ...row,
        // Legacy stored U-label rows bucket under the canonical A-label their callers normalize to.
        matchedDomain: normalizeSsoDomain(row.domain) ?? row.matchedDomain,
      });
    }
  }
  return authorities;
}

export function organizationSsoDomainsSql(organizationId: SQLWrapper) {
  return sql<
    string[]
  >`COALESCE((SELECT array_agg(${organization_sso_domains.domain} ORDER BY ${organization_sso_domains.domain}) FROM ${organization_sso_domains} WHERE ${organization_sso_domains.organization_id} = ${organizationId}), '{}'::text[])`;
}

/**
 * The live authorities of every domain claimed by the organization or its direct
 * parent, aggregated in the same query as the organization row. The requested
 * domains drive the read and also match lowercase legacy rows whose NFKC form is
 * equal, so the authority scan is skipped when the organization has no claimed
 * domains.
 */
function organizationAuthorityRows(organizationId: SQLWrapper) {
  return sql<SsoAuthorityRow[]>`COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'id', authority_org.id,
      'domain', claimed.domain,
      'matchedDomain', lower(claimed.domain),
      'parentOrganizationId', authority_org.parent_organization_id,
      'workosOrganizationId', authority_org.external_org_id
    ))
    FROM (
      SELECT DISTINCT requested_domain.domain
      FROM ${organization_sso_domains} requested_domain
      WHERE requested_domain.organization_id = ${organizationId}
        OR requested_domain.organization_id = (
          SELECT requested_org.parent_organization_id
          FROM ${organizations} requested_org
          WHERE requested_org.id = ${organizationId}
        )
    ) requested
    INNER JOIN ${organization_sso_domains} claimed
      ON claimed.domain = lower(claimed.domain)
      AND lower(normalize(claimed.domain, NFKC)) = lower(normalize(requested.domain, NFKC))
    INNER JOIN ${organizations} authority_org ON authority_org.id = claimed.organization_id
    WHERE authority_org.deleted_at IS NULL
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
      domains: organizationSsoDomainsSql(organizations.id),
      parentOrganizationId: organizations.parent_organization_id,
      parentId: parentOrganizations.id,
      parentDeletedAt: parentOrganizations.deleted_at,
      parentDomains: organizationSsoDomainsSql(parentOrganizations.id),
      parentParentOrganizationId: parentOrganizations.parent_organization_id,
      workosOrganizationId: organizations.external_org_id,
      parentWorkosOrganizationId: parentOrganizations.external_org_id,
      domainAuthorities: organizationAuthorityRows(organizations.id),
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
  const edgeNormalizedDomains = new Set<string>();
  let preloadedAuthorities = true;
  for (const organization of organizationRows) {
    if (organization.domainAuthorities === undefined) preloadedAuthorities = false;
    for (const rawDomain of [...organization.domains, ...organization.parentDomains]) {
      const domain = normalizeSsoDomain(rawDomain);
      if (!domain) continue;
      normalizedDomains.add(domain);
      // The inline authority read matches stored domains and their NFKC
      // compatibility forms. A stored value whose normalization changes it, or
      // a canonical A-label that another row may hold as its legacy U-label,
      // uses the candidate-expanded lookup.
      if (domain !== rawDomain || hasPunycodeLabel(domain)) edgeNormalizedDomains.add(domain);
    }
  }

  const authoritiesByDomain = new Map<string, SsoAuthorityRow[]>();
  const seenAuthorityDomains = new Set<string>();
  const addAuthority = (rawAuthority: SsoAuthorityRow) => {
    const authority = {
      ...rawAuthority,
      matchedDomain: normalizedDomains.has(rawAuthority.matchedDomain)
        ? rawAuthority.matchedDomain
        : (normalizeSsoDomain(rawAuthority.domain) ?? rawAuthority.matchedDomain),
    };
    if (!normalizedDomains.has(authority.matchedDomain)) return;
    const authorityKey = `${authority.domain}\0${authority.matchedDomain}`;
    if (seenAuthorityDomains.has(authorityKey)) return;
    seenAuthorityDomains.add(authorityKey);
    const matches = authoritiesByDomain.get(authority.matchedDomain) ?? [];
    matches.push(authority);
    authoritiesByDomain.set(authority.matchedDomain, matches);
  };
  if (preloadedAuthorities) {
    for (const organization of organizationRows) {
      for (const authority of organization.domainAuthorities ?? []) addAuthority(authority);
    }
    if (edgeNormalizedDomains.size > 0) {
      for (const authority of await loadLiveDomainAuthorities(db, [...edgeNormalizedDomains])) {
        addAuthority(authority);
      }
    }
  } else {
    for (const authority of await loadLiveDomainAuthorities(db, [...normalizedDomains])) {
      addAuthority(authority);
    }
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
 * Whether an interactive organization credential may act for its organization, evaluated from the
 * organization row the caller already read. Domain authorities are read only when the organization
 * or its parent claims a domain, so a non-SSO organization costs no extra query.
 */
export async function admitsInteractiveOrganizationCredentialFromRow(
  db: OrganizationSsoDb,
  params: {
    organizationId: string;
    organization: OrganizationSsoRow;
    amr: readonly string[] | undefined;
    tokenOrganizationId?: string | null;
    ssoOrganizationId?: string;
  }
): Promise<boolean> {
  const canonicalOrganizationId = params.organizationId.toLowerCase();
  const policy = await effectivePolicyForRows(db, [params.organization], canonicalOrganizationId);
  return admitsSsoPolicy(
    policy,
    interactiveSsoProof({
      amr: params.amr,
      tokenOrganizationId: params.tokenOrganizationId,
      workosOrganizationId: params.ssoOrganizationId,
    })
  );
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
      domains: organizationSsoDomainsSql(organizations.id),
      parentOrganizationId: organizations.parent_organization_id,
      parentId: parentOrganizationsTable.id,
      parentDeletedAt: parentOrganizationsTable.deleted_at,
      parentDomains: organizationSsoDomainsSql(parentOrganizationsTable.id),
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
