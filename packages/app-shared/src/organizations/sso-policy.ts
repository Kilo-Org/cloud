import { normalizeSsoDomain } from './sso-domain';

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
      /**
       * The WorkOS organization the effective source organization binds (`external_org_id`). A
       * credential that names the WorkOS organization it signed through proves this policy only
       * when the two agree. Absent when the source binds none, or on a caller that built the
       * policy without reading the source row.
       */
      workosOrganizationId?: string;
    }
  | {
      status: 'misconfigured';
      organizationId: string;
      reason: SsoPolicyMisconfigurationReason;
    };

export type SsoDomainAuthority =
  | { status: 'not_required'; domain: string }
  | {
      status: 'required';
      domain: string;
      sourceOrganizationId: string;
      /** The WorkOS organization the claiming app organization is bound to, if any. */
      workosOrganizationId: string | null;
    }
  | {
      status: 'misconfigured';
      domain: string;
      reason: 'invalid_domain' | 'ambiguous_domain' | 'conflicting_child_policy';
    };

export type SsoAuthorityRow = {
  id: string;
  domain: string;
  /** `lower(domain)` as PostgreSQL computed it; the key every authority decision buckets by. */
  matchedDomain: string;
  parentOrganizationId: string | null;
  workosOrganizationId: string | null;
};

export type DomainAuthorityMatch =
  | { status: 'unmatched' }
  | { status: 'ambiguous' }
  | { status: 'conflicting_child_policy' }
  | {
      status: 'authoritative';
      sourceOrganizationId: string;
      workosOrganizationId: string | null;
    };

/**
 * The domain-authority rule, decided from the live organizations that claim the
 * domain. A domain that several organizations claim, or that belongs to a child
 * organization, is a misconfiguration; the remaining match is authoritative
 * only for the organization it was read from, when the caller names one.
 */
export function decideDomainAuthority(
  matches: readonly Pick<SsoAuthorityRow, 'id' | 'parentOrganizationId' | 'workosOrganizationId'>[],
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

  return {
    status: 'authoritative',
    sourceOrganizationId: match.id,
    workosOrganizationId: match.workosOrganizationId,
  };
}

/** An organization row together with its parent, as the policy decision reads them. */
export type OrganizationSsoRow = {
  id: string;
  deletedAt: string | null;
  domains: string[];
  parentOrganizationId: string | null;
  parentId: string | null;
  parentDeletedAt: string | null;
  parentDomains: string[];
  parentParentOrganizationId: string | null;
  /** The WorkOS organization this row's organization binds, when the loader read it. */
  workosOrganizationId?: string | null;
  /** The WorkOS organization the row's parent binds, when the loader read it. */
  parentWorkosOrganizationId?: string | null;
};

/**
 * Everything the per-organization decision reads: the requested organizations
 * with their parents and their claimed domains, and the live authorities of
 * every domain those rows mention, grouped by normalized domain.
 */
export type OrganizationSsoInput = {
  organizationsById: Map<string, OrganizationSsoRow>;
  authoritiesByDomain: Map<string, SsoAuthorityRow[]>;
};

/**
 * The policy that applies when the organization's own domains or its parent's are the source.
 * A domain counts as authoritative only when exactly one live organization claims it; a domain
 * that no live organization claims has no authority row, which is not a conflict between
 * organizations, so it gets its own `domain_unclaimed` reason.
 */
export function resolveSourcePolicy(
  authoritiesByDomain: Map<string, SsoAuthorityRow[]>,
  organizationId: string,
  source: 'self' | 'direct_parent',
  sourceOrganizationId: string,
  rawDomains: readonly string[],
  workosOrganizationId?: string | null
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
    // Only a binding a credential can agree with travels: an organization that binds no WorkOS
    // organization cannot admit a credential that names one.
    ...(workosOrganizationId ? { workosOrganizationId } : {}),
  };
}

/**
 * The policy of one organization, decided from the rows it was loaded with.
 * Every requested id gets a policy: an id whose row was not loaded is reported
 * as `organization_not_found`, the same as a soft-deleted row.
 */
export function decideOrganizationSsoPolicy(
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
      organization.domains,
      organization.workosOrganizationId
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
    organization.parentDomains,
    organization.parentWorkosOrganizationId
  );
}
