import { organization_sso_domains, organizations } from '@kilocode/db/schema';
import { and, eq, inArray, isNull, sql, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import { normalizeSsoDomain } from '@kilocode/web-shared/lib/organizations/company-domain';

export type SsoPolicyMisconfigurationReason =
  | 'organization_not_found'
  | 'deleted_parent'
  | 'conflicting_child_policy'
  | 'unsupported_nested_parent'
  | 'invalid_domain'
  | 'domain_unclaimed'
  | 'ambiguous_domain';

export type EffectiveOrganizationSsoPolicy =
  | {
      status: 'not_required';
      organizationId: string;
    }
  | {
      status: 'required';
      organizationId: string;
      source: 'self' | 'direct_parent';
      sourceOrganizationId: string;
      domains: string[];
    }
  | {
      status: 'misconfigured';
      organizationId: string;
      reason: SsoPolicyMisconfigurationReason;
    };

export type SsoDomainAuthority =
  | { status: 'not_required'; domain: string }
  | { status: 'required'; domain: string; sourceOrganizationId: string }
  | {
      status: 'misconfigured';
      domain: string;
      reason: 'invalid_domain' | 'ambiguous_domain' | 'conflicting_child_policy';
    };

type SsoAuthorityRow = {
  id: string;
  domain: string;
  /** `lower(domain)` as PostgreSQL computed it; the key every authority decision buckets by. */
  matchedDomain: string;
  parentOrganizationId: string | null;
};

const parentOrganizations = alias(organizations, 'sso_policy_parent_organizations');

type DomainAuthorityMatch =
  | { status: 'unmatched' }
  | { status: 'ambiguous' }
  | { status: 'conflicting_child_policy' }
  | { status: 'authoritative'; sourceOrganizationId: string };

/**
 * The domain-authority rule, decided from the live organizations that claim the
 * domain. A domain that several organizations claim, or that belongs to a child
 * organization, is a misconfiguration; the remaining match is authoritative
 * only for the organization it was read from, when the caller names one.
 */
function decideDomainAuthority(
  matches: readonly Pick<SsoAuthorityRow, 'id' | 'parentOrganizationId'>[],
  expectedSourceOrganizationId?: string
): DomainAuthorityMatch {
  if (matches.length > 1) {
    return { status: 'ambiguous' };
  }

  const [match] = matches;
  if (!match) {
    return { status: 'unmatched' };
  }

  if (match.parentOrganizationId) {
    return { status: 'conflicting_child_policy' };
  }

  if (expectedSourceOrganizationId && match.id !== expectedSourceOrganizationId) {
    return { status: 'ambiguous' };
  }

  return { status: 'authoritative', sourceOrganizationId: match.id };
}

/**
 * The live organization claims for each of the given normalized domains. A
 * domain is unique in `organization_sso_domains`, so it normally maps to one
 * row; the caller still groups the rows by domain and lets
 * `decideDomainAuthority` judge each group.
 */
async function loadLiveDomainAuthorities(
  domains: readonly string[],
  dbOrTx: DrizzleConnection
): Promise<SsoAuthorityRow[]> {
  if (domains.length === 0) {
    return [];
  }

  return dbOrTx
    .select({
      id: organizations.id,
      domain: organization_sso_domains.domain,
      matchedDomain: sql<string>`lower(${organization_sso_domains.domain})`,
      parentOrganizationId: organizations.parent_organization_id,
    })
    .from(organization_sso_domains)
    .innerJoin(organizations, eq(organizations.id, organization_sso_domains.organization_id))
    .where(
      and(inArray(organization_sso_domains.domain, [...domains]), isNull(organizations.deleted_at))
    );
}

async function resolveAuthorityForNormalizedDomain(
  domain: string,
  dbOrTx: DrizzleConnection
): Promise<SsoDomainAuthority> {
  const authority = (await resolveSsoAuthoritiesForDomains([domain], dbOrTx)).get(domain);
  if (authority === undefined) throw new Error('Missing SSO domain authority');
  return authority;
}

export async function resolveSsoAuthorityForDomain(
  domain: string,
  tx?: DrizzleTransaction
): Promise<SsoDomainAuthority> {
  const normalizedDomain = normalizeSsoDomain(domain);
  if (!normalizedDomain) {
    return {
      status: 'misconfigured',
      domain: domain.trim().toLowerCase(),
      reason: 'invalid_domain',
    };
  }

  return resolveAuthorityForNormalizedDomain(normalizedDomain, tx ?? db);
}

/**
 * The domain-authority decision for several domains from one read of the claiming organizations.
 * Domains that normalize to the same value share one decision, and a domain that cannot normalize
 * answers `invalid_domain` exactly as the single-domain reader does. Every input domain is a key
 * of the returned map.
 */
export async function resolveSsoAuthoritiesForDomains(
  domains: readonly string[],
  dbOrTx: DrizzleConnection = db
): Promise<Map<string, SsoDomainAuthority>> {
  const authorities = new Map<string, SsoDomainAuthority>();
  const rawByNormalized = new Map<string, string[]>();
  for (const domain of domains) {
    const normalized = normalizeSsoDomain(domain);
    if (!normalized) {
      authorities.set(domain, {
        status: 'misconfigured',
        domain: domain.trim().toLowerCase(),
        reason: 'invalid_domain',
      });
      continue;
    }
    const raws = rawByNormalized.get(normalized) ?? [];
    raws.push(domain);
    rawByNormalized.set(normalized, raws);
  }
  if (rawByNormalized.size === 0) return authorities;

  const rows = await loadLiveDomainAuthorities([...rawByNormalized.keys()], dbOrTx);
  // Bucket by PostgreSQL's own lowercase of the stored domain: the same expression the query
  // matched with, so a database case mapping that differs from the JavaScript one cannot split
  // or merge authorities that this read answered for.
  const matchesByDomain = new Map<string, SsoAuthorityRow[]>();
  for (const row of rows) {
    const matches = matchesByDomain.get(row.matchedDomain) ?? [];
    matches.push(row);
    matchesByDomain.set(row.matchedDomain, matches);
  }
  for (const [normalized, raws] of rawByNormalized) {
    const match = decideDomainAuthority(matchesByDomain.get(normalized) ?? []);
    const authority: SsoDomainAuthority =
      match.status === 'unmatched'
        ? { status: 'not_required', domain: normalized }
        : match.status === 'ambiguous'
          ? { status: 'misconfigured', domain: normalized, reason: 'ambiguous_domain' }
          : match.status === 'conflicting_child_policy'
            ? { status: 'misconfigured', domain: normalized, reason: 'conflicting_child_policy' }
            : {
                status: 'required',
                domain: normalized,
                sourceOrganizationId: match.sourceOrganizationId,
              };
    for (const raw of raws) authorities.set(raw, authority);
  }
  return authorities;
}

/** An organization row together with its parent, as the policy decision reads them. */
type OrganizationSsoRow = {
  id: string;
  deletedAt: string | null;
  domains: string[];
  parentOrganizationId: string | null;
  parentId: string | null;
  parentDeletedAt: string | null;
  parentDomains: string[];
  parentParentOrganizationId: string | null;
};

/**
 * Everything the per-organization decision reads: the requested organizations
 * with their parents and their claimed domains, and the live authorities of
 * every domain those rows mention, grouped by normalized domain.
 */
type OrganizationSsoInput = {
  organizationsById: Map<string, OrganizationSsoRow>;
  authoritiesByDomain: Map<string, SsoAuthorityRow[]>;
};

function organizationDomains(organizationId: SQLWrapper) {
  return sql<
    string[]
  >`COALESCE((SELECT array_agg(${organization_sso_domains.domain} ORDER BY ${organization_sso_domains.domain}) FROM ${organization_sso_domains} WHERE ${organization_sso_domains.organization_id} = ${organizationId}), '{}'::text[])`;
}

async function loadOrganizationSsoInput(
  organizationIds: readonly string[],
  dbOrTx: DrizzleConnection
): Promise<OrganizationSsoInput> {
  const organizationRows: OrganizationSsoRow[] = await dbOrTx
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
    .where(inArray(organizations.id, [...organizationIds]));

  const normalizedDomains = new Set<string>();
  for (const organization of organizationRows) {
    for (const rawDomain of [...organization.domains, ...organization.parentDomains]) {
      const domain = normalizeSsoDomain(rawDomain);
      if (domain) normalizedDomains.add(domain);
    }
  }

  // The authority map is only consulted for organizations that carry a domain, so an empty set
  // needs no lookup; the loader answers the empty case without a query.
  const authorityRows = await loadLiveDomainAuthorities([...normalizedDomains], dbOrTx);

  const authoritiesByDomain = new Map<string, SsoAuthorityRow[]>();
  for (const authority of authorityRows) {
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

/**
 * The policy that applies when the organization's own domains or its parent's are the source.
 * A domain counts as authoritative only when exactly one live organization claims it; a domain
 * that no live organization claims has no authority row, which is not a conflict between
 * organizations, so it gets its own `domain_unclaimed` reason.
 */
function resolveSourcePolicy(
  authoritiesByDomain: Map<string, SsoAuthorityRow[]>,
  organizationId: string,
  source: 'self' | 'direct_parent',
  sourceOrganizationId: string,
  rawDomains: readonly string[]
): EffectiveOrganizationSsoPolicy {
  const domains: string[] = [];

  for (const rawDomain of rawDomains) {
    const domain = normalizeSsoDomain(rawDomain);
    if (!domain) {
      return { status: 'misconfigured', organizationId, reason: 'invalid_domain' };
    }

    const match = decideDomainAuthority(
      authoritiesByDomain.get(domain) ?? [],
      sourceOrganizationId
    );

    switch (match.status) {
      case 'conflicting_child_policy':
        return { status: 'misconfigured', organizationId, reason: 'conflicting_child_policy' };
      // An unmatched domain has no live organization row that claims it, so no other organization
      // conflicts with this one; the stored domain is simply unclaimed.
      case 'unmatched':
        return { status: 'misconfigured', organizationId, reason: 'domain_unclaimed' };
      case 'ambiguous':
        return { status: 'misconfigured', organizationId, reason: 'ambiguous_domain' };
      case 'authoritative':
        domains.push(domain);
    }
  }

  return {
    status: 'required',
    organizationId,
    source,
    sourceOrganizationId,
    domains,
  };
}

/**
 * The policy of one organization, decided from the rows it was loaded with.
 * Every requested id gets a policy: an id whose row was not loaded is reported
 * as `organization_not_found`, the same as a soft-deleted row.
 */
function decideOrganizationSsoPolicy(
  { organizationsById, authoritiesByDomain }: OrganizationSsoInput,
  organizationId: string
): EffectiveOrganizationSsoPolicy {
  const organization = organizationsById.get(organizationId);
  if (!organization || organization.deletedAt) {
    return {
      status: 'misconfigured',
      organizationId,
      reason: 'organization_not_found',
    };
  }

  if (organization.parentOrganizationId && organization.domains.length > 0) {
    return {
      status: 'misconfigured',
      organizationId,
      reason: 'conflicting_child_policy',
    };
  }

  if (organization.domains.length > 0) {
    return resolveSourcePolicy(
      authoritiesByDomain,
      organizationId,
      'self',
      organization.id,
      organization.domains
    );
  }

  if (!organization.parentOrganizationId) {
    return { status: 'not_required', organizationId };
  }

  if (!organization.parentId || organization.parentDeletedAt) {
    return {
      status: 'misconfigured',
      organizationId,
      reason: 'deleted_parent',
    };
  }

  if (organization.parentParentOrganizationId) {
    return {
      status: 'misconfigured',
      organizationId,
      reason: 'unsupported_nested_parent',
    };
  }

  if (organization.parentDomains.length === 0) {
    return { status: 'not_required', organizationId };
  }

  return resolveSourcePolicy(
    authoritiesByDomain,
    organizationId,
    'direct_parent',
    organization.parentId,
    organization.parentDomains
  );
}

export async function resolveEffectiveOrganizationSsoPolicy(
  organizationId: string,
  tx?: DrizzleTransaction
): Promise<EffectiveOrganizationSsoPolicy> {
  const input = await loadOrganizationSsoInput([organizationId], tx ?? db);
  return decideOrganizationSsoPolicy(input, organizationId);
}

export async function resolveEffectiveOrganizationSsoPolicies(
  organizationIds: readonly string[],
  tx?: DrizzleTransaction
): Promise<Map<string, EffectiveOrganizationSsoPolicy>> {
  const uniqueOrganizationIds = [...new Set(organizationIds)];
  if (uniqueOrganizationIds.length === 0) {
    return new Map();
  }

  const input = await loadOrganizationSsoInput(uniqueOrganizationIds, tx ?? db);
  return new Map(
    uniqueOrganizationIds.map(organizationId => [
      organizationId,
      decideOrganizationSsoPolicy(input, organizationId),
    ])
  );
}
