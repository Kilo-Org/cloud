import { normalizeSsoDomain } from './sso-domain';

/**
 * The canonical set of app policy misconfiguration reasons, in wire order. Every runtime
 * consumer (including wire contracts and server output schemas) derives from this list.
 */
export const SSO_POLICY_MISCONFIGURATION_REASONS = [
  'organization_not_found',
  'deleted_parent',
  'conflicting_child_policy',
  'unsupported_nested_parent',
  'invalid_domain',
  'domain_unclaimed',
  'ambiguous_domain',
] as const;

export type SsoPolicyMisconfigurationReason = (typeof SSO_POLICY_MISCONFIGURATION_REASONS)[number];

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
 * Several rows an organization holds for equivalent spellings of one domain are
 * a single organization's claim.
 */
export function decideDomainAuthority(
  matches: readonly Pick<SsoAuthorityRow, 'id' | 'parentOrganizationId' | 'workosOrganizationId'>[],
  expectedSourceOrganizationId?: string
): DomainAuthorityMatch {
  const [match] = matches;
  if (!match) {
    return { status: 'unmatched' };
  }

  if (matches.some(other => other.id !== match.id)) {
    return { status: 'ambiguous' };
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
  /** The live authorities of every domain this row claims, when the loader preloaded them. */
  domainAuthorities?: SsoAuthorityRow[];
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
  const seenDomains = new Set<string>();
  let effectiveWorkosOrganizationId: string | null = workosOrganizationId ?? null;
  let workosSnapshotDisagreed = false;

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
        if (!seenDomains.has(domain)) {
          seenDomains.add(domain);
          domains.push(domain);
        }
        // When both the initial organization read and the live domain-authority read carry a
        // WorkOS binding (or explicit null), a disagreement means the binding rotated or was
        // removed between queries; fail closed by clearing the WorkOS binding so no stale proof
        // is admitted on a superseded snapshot.
        if (
          workosOrganizationId !== undefined &&
          match.workosOrganizationId !== undefined &&
          (workosOrganizationId ?? null) !== match.workosOrganizationId
        ) {
          workosSnapshotDisagreed = true;
          effectiveWorkosOrganizationId = null;
        }
    }
  }

  return {
    status: 'required',
    organizationId,
    source,
    sourceOrganizationId,
    domains,
    // Only a binding a credential can agree with travels: an organization that binds no WorkOS
    // organization (or whose binding changed between reads) cannot admit a credential naming one.
    ...(!workosSnapshotDisagreed && effectiveWorkosOrganizationId
      ? { workosOrganizationId: effectiveWorkosOrganizationId }
      : {}),
  };
}

const policySourceOrganizationIds = new WeakMap<EffectiveOrganizationSsoPolicy, string>();

function recordPolicySource(
  policy: EffectiveOrganizationSsoPolicy,
  sourceOrganizationId: string
): EffectiveOrganizationSsoPolicy {
  policySourceOrganizationIds.set(policy, sourceOrganizationId);
  return policy;
}

/**
 * The organization whose SSO configuration decides `policy`: the organization itself, or the
 * live parent a child with no SSO domains of its own inherits from. Undefined for a policy built
 * elsewhere (such as a stored snapshot).
 */
export function getPolicySourceOrganizationId(
  policy: EffectiveOrganizationSsoPolicy
): string | undefined {
  return policySourceOrganizationIds.get(policy);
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
  // Kilo organization ids are case-insensitive UUIDs; the loader keys rows by the database's
  // canonical spelling.
  const organization =
    organizationsById.get(organizationId) ??
    organizationsById.get(kiloOrganizationId(organizationId));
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
    return recordPolicySource(
      resolveSourcePolicy(
        authoritiesByDomain,
        organizationId,
        'self',
        organization.id,
        organization.domains,
        organization.workosOrganizationId
      ),
      organization.id
    );
  }

  if (!organization.parentOrganizationId) {
    return recordPolicySource({ status: 'not_required', organizationId }, organization.id);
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
    return recordPolicySource({ status: 'not_required', organizationId }, organization.parentId);
  }

  return recordPolicySource(
    resolveSourcePolicy(
      authoritiesByDomain,
      organizationId,
      'direct_parent',
      organization.parentId,
      organization.parentDomains,
      organization.parentWorkosOrganizationId
    ),
    organization.parentId
  );
}

/**
 * A Kilo organization id. Branded so a WorkOS organization id cannot be passed where a Kilo
 * target or source organization is meant, and the reverse. Construct only through
 * {@link kiloOrganizationId} at the boundary that reads the value.
 */
declare const kiloOrganizationIdBrand: unique symbol;
export type KiloOrganizationId = string & {
  readonly [kiloOrganizationIdBrand]: 'kilo-organization';
};

declare const workosOrganizationIdBrand: unique symbol;
export type WorkosOrganizationId = string & {
  readonly [workosOrganizationIdBrand]: 'workos-organization';
};

/** Brand a Kilo organization id read at a boundary. Kilo ids are case-insensitive UUIDs. */
export function kiloOrganizationId(organizationId: string): KiloOrganizationId {
  // The brand exists only to separate id spaces at compile time; the value is the id itself.
  return organizationId.toLowerCase() as KiloOrganizationId;
}

/** Brand a WorkOS organization id read at a boundary. WorkOS ids are case-sensitive. */
export function workosOrganizationId(organizationId: string): WorkosOrganizationId {
  return organizationId as WorkosOrganizationId;
}

/**
 * The verified SSO provenance one credential carries, the only input the admission decision
 * reads besides the live policy. The carriers keep their ids in their own spaces:
 *
 * - `browser`: a browser session. `kiloSourceOrganizationId` is the Kilo source organization the
 *   session signed through (legacy NextAuth); `workosOrganizationId` is the WorkOS organization a
 *   UTS browser session attests.
 * - `interactive`: a UTS interactive user bearer. `tokenOrganizationId` is the Kilo organization
 *   the credential binds, when it binds one (`undefined` for a personal credential, `null` when a
 *   receiver knows the credential binds none of the target's organizations); `workosOrganizationId`
 *   is the credential's `sso_org` claim. A legacy credential minted before `sso_org` was emitted
 *   omits it and keeps `amr`-only admission.
 * - `pat`: a UTS personal access token. `tokenOrganizationId` is the Kilo organization the PAT
 *   binds (`null` for a personal PAT); `workosOrganizationId` is the WorkOS organization verified
 *   and stamped at mint. A required policy admits a PAT only when both match strictly — no
 *   `amr`-only fallback exists.
 * - `none`: a credential with no verified SSO provenance (legacy and modern Kilo bearers).
 */
export type SsoProof =
  | { kind: 'none' }
  | {
      kind: 'browser';
      kiloSourceOrganizationId?: KiloOrganizationId;
      workosOrganizationId?: WorkosOrganizationId;
    }
  | {
      kind: 'interactive';
      amr: readonly string[] | undefined;
      tokenOrganizationId?: KiloOrganizationId | null;
      workosOrganizationId?: WorkosOrganizationId;
    }
  | {
      kind: 'pat';
      tokenOrganizationId: KiloOrganizationId | null;
      workosOrganizationId?: WorkosOrganizationId;
    };

/** A credential with no verified SSO provenance. */
export const NO_SSO_PROOF: SsoProof = { kind: 'none' };

/** The verified browser-session SSO provenance fields a credential carries. */
export type BrowserSessionSsoProvenance = {
  ssoSourceOrganizationId?: string;
  browserSessionSsoOrganization?: string;
};

/** The browser SSO context carried in `InteractiveOrganizationSsoContext`. */
export type BrowserSsoContext = {
  ssoOrganizationId?: string;
  workosOrganizationId?: string;
};

/**
 * Maps verified browser-session SSO provenance into the browser SSO context,
 * omitting each absent field so empty provenance stays `{}` and an SSO-enforced
 * organization refuses it.
 */
export function browserSsoFromProvenance(
  provenance: BrowserSessionSsoProvenance
): BrowserSsoContext {
  return {
    ...(provenance.ssoSourceOrganizationId !== undefined && {
      ssoOrganizationId: provenance.ssoSourceOrganizationId,
    }),
    ...(provenance.browserSessionSsoOrganization !== undefined && {
      workosOrganizationId: provenance.browserSessionSsoOrganization,
    }),
  };
}

/** The browser-only SSO context derived from verified browser-session provenance. */
export function browserSsoContextFromProvenance(provenance: BrowserSessionSsoProvenance): {
  browserSso: BrowserSsoContext;
} {
  return { browserSso: browserSsoFromProvenance(provenance) };
}

/** Browser-session provenance. `kiloSourceOrganizationId` is a Kilo id; `workosOrganizationId` is a WorkOS id. */
export function browserSsoProof(provenance: {
  kiloSourceOrganizationId?: string;
  workosOrganizationId?: string;
}): SsoProof {
  return {
    kind: 'browser',
    ...(provenance.kiloSourceOrganizationId !== undefined && {
      kiloSourceOrganizationId: kiloOrganizationId(provenance.kiloSourceOrganizationId),
    }),
    ...(provenance.workosOrganizationId !== undefined && {
      workosOrganizationId: workosOrganizationId(provenance.workosOrganizationId),
    }),
  };
}

/**
 * Interactive-bearer provenance. `tokenOrganizationId` is a Kilo id; `workosOrganizationId` is
 * the WorkOS organization the credential signed through (its `sso_org` claim).
 */
export function interactiveSsoProof(provenance: {
  amr: readonly string[] | undefined;
  tokenOrganizationId?: string | null;
  workosOrganizationId?: string;
}): SsoProof {
  return {
    kind: 'interactive',
    amr: provenance.amr,
    ...(provenance.tokenOrganizationId !== undefined && {
      tokenOrganizationId:
        provenance.tokenOrganizationId === null
          ? null
          : kiloOrganizationId(provenance.tokenOrganizationId),
    }),
    ...(provenance.workosOrganizationId !== undefined && {
      workosOrganizationId: workosOrganizationId(provenance.workosOrganizationId),
    }),
  };
}

/**
 * Personal-access-token provenance. `tokenOrganizationId` is the Kilo organization bound on the
 * PAT (`null` for a personal PAT); `workosOrganizationId` is the WorkOS organization stamped when
 * the PAT was minted under a verified SSO authority.
 */
export function patSsoProof(provenance: {
  tokenOrganizationId: string | null | undefined;
  workosOrganizationId?: string | null;
}): SsoProof {
  return {
    kind: 'pat',
    tokenOrganizationId:
      typeof provenance.tokenOrganizationId === 'string' &&
      provenance.tokenOrganizationId.length > 0
        ? kiloOrganizationId(provenance.tokenOrganizationId)
        : null,
    ...(typeof provenance.workosOrganizationId === 'string' &&
      provenance.workosOrganizationId.length > 0 && {
        workosOrganizationId: workosOrganizationId(provenance.workosOrganizationId),
      }),
  };
}

/**
 * The part of a policy {@link admitsSsoPolicy} reads. An `EffectiveOrganizationSsoPolicy` fits,
 * and so does a domain authority read for a personal credential, which names a source and its
 * WorkOS binding but no target organization.
 */
export type SsoAdmissionPolicy =
  | { status: 'not_required' }
  | { status: 'misconfigured' }
  | {
      status: 'required';
      organizationId?: string;
      sourceOrganizationId: string;
      workosOrganizationId?: string | null;
    };

/**
 * The one SSO admission decision every receiver applies to a live policy: a policy that requires
 * no SSO admits every credential, a misconfigured policy admits none, and a required policy
 * admits only a proof that signs through its source. Membership and permission stay with the
 * caller; this decides only whether the credential's SSO provenance answers to the policy.
 */
export function admitsSsoPolicy(policy: SsoAdmissionPolicy, proof: SsoProof): boolean {
  if (policy.status === 'not_required') return true;
  if (policy.status !== 'required') return false;

  if (proof.kind === 'none') return false;

  if (proof.kind === 'browser') {
    if (
      proof.kiloSourceOrganizationId !== undefined &&
      (proof.kiloSourceOrganizationId === policy.sourceOrganizationId.toLowerCase() ||
        proof.kiloSourceOrganizationId === policy.organizationId?.toLowerCase())
    ) {
      return true;
    }
    return (
      proof.workosOrganizationId !== undefined &&
      policy.workosOrganizationId !== undefined &&
      proof.workosOrganizationId === policy.workosOrganizationId
    );
  }

  if (proof.kind === 'pat') {
    if (
      proof.tokenOrganizationId === null ||
      (proof.tokenOrganizationId !== policy.organizationId?.toLowerCase() &&
        proof.tokenOrganizationId !== policy.sourceOrganizationId.toLowerCase())
    ) {
      return false;
    }
    return (
      proof.workosOrganizationId !== undefined &&
      policy.workosOrganizationId !== undefined &&
      policy.workosOrganizationId !== null &&
      proof.workosOrganizationId === policy.workosOrganizationId
    );
  }

  if (proof.amr?.includes('sso') !== true) return false;
  // A credential that names the WorkOS organization it signed through must name the one this
  // policy's source binds; a legacy credential that omits `sso_org` keeps `amr`-only admission.
  if (
    proof.workosOrganizationId !== undefined &&
    proof.workosOrganizationId !== policy.workosOrganizationId
  ) {
    return false;
  }
  if (proof.tokenOrganizationId === null) return false;
  return (
    proof.tokenOrganizationId === undefined ||
    proof.tokenOrganizationId === policy.organizationId?.toLowerCase() ||
    proof.tokenOrganizationId === policy.sourceOrganizationId.toLowerCase()
  );
}
