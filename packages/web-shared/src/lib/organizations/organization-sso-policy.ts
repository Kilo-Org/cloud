import { organization_sso_domains, organizations } from '@kilocode/db/schema';
import { TRPCError } from '@trpc/server';
import { admitsInteractiveOrganizationCredential } from '@kilocode/worker-utils/organization-sso';
import { and, eq, inArray, isNull, sql, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import {
  decideDomainAuthority,
  decideOrganizationSsoPolicy,
  type EffectiveOrganizationSsoPolicy,
  type OrganizationSsoInput,
  type OrganizationSsoRow,
  type SsoAuthorityRow,
  type SsoDomainAuthority,
} from '@kilocode/app-shared/organizations/sso-policy';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';

export * from '@kilocode/app-shared/organizations/sso-policy';

/** ASCII-only normalized domains whose PostgreSQL `lower()` matches JavaScript `toLowerCase()`. */
export const ASCII_SSO_DOMAIN = /^[a-z0-9.-]+$/;

/** Maps live organization claim rows for `normalizedDomain` into one `SsoDomainAuthority`. */
export function domainAuthorityFromClaims(
  normalizedDomain: string,
  claims: readonly SsoAuthorityRow[]
): SsoDomainAuthority {
  const match = decideDomainAuthority(claims);
  return match.status === 'unmatched'
    ? { status: 'not_required', domain: normalizedDomain }
    : match.status === 'ambiguous'
      ? { status: 'misconfigured', domain: normalizedDomain, reason: 'ambiguous_domain' }
      : match.status === 'conflicting_child_policy'
        ? {
            status: 'misconfigured',
            domain: normalizedDomain,
            reason: 'conflicting_child_policy',
          }
        : {
            status: 'required',
            domain: normalizedDomain,
            sourceOrganizationId: match.sourceOrganizationId,
            workosOrganizationId: match.workosOrganizationId,
          };
}

const parentOrganizations = alias(organizations, 'sso_policy_parent_organizations');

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
      workosOrganizationId: organizations.external_org_id,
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
    const authority = domainAuthorityFromClaims(normalized, matchesByDomain.get(normalized) ?? []);
    for (const raw of raws) authorities.set(raw, authority);
  }
  return authorities;
}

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
      workosOrganizationId: organizations.external_org_id,
      parentWorkosOrganizationId: parentOrganizations.external_org_id,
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

export type InteractiveOrganizationSsoContext = {
  userBearerFamily?: string;
  utsInteractiveSso?: {
    amr: readonly string[] | undefined;
    ssoOrganizationId?: string;
  };
  signedOrganizationId?: string | null;
  /**
   * Verified browser-session SSO provenance (legacy NextAuth or UTS browser):
   * present for every interactive browser credential, with whichever
   * provenance the session carries. `ssoOrganizationId` is the Kilo source
   * organization the session signed through; `workosOrganizationId` is the
   * WorkOS organization a UTS browser session attests.
   */
  browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string };
};

/**
 * Whether a browser session's verified SSO provenance admits an organization
 * policy: a non-SSO organization admits every browser credential, a required
 * policy admits only a session that signed through its source (or the
 * organization itself, for an inherited policy), and a misconfigured policy
 * admits none.
 */
export function admitsBrowserSsoOrganizationPolicy(
  policy: EffectiveOrganizationSsoPolicy,
  browserSso: { ssoOrganizationId?: string; workosOrganizationId?: string }
): boolean {
  if (policy.status === 'not_required') return true;
  if (policy.status !== 'required') return false;
  if (
    browserSso.ssoOrganizationId !== undefined &&
    (browserSso.ssoOrganizationId === policy.sourceOrganizationId ||
      browserSso.ssoOrganizationId === policy.organizationId)
  )
    return true;
  return (
    browserSso.workosOrganizationId !== undefined &&
    policy.workosOrganizationId !== undefined &&
    browserSso.workosOrganizationId === policy.workosOrganizationId
  );
}

/**
 * A verified interactive UTS user bearer answers to the target organization's live SSO policy once
 * the procedure or route names it: a personal bearer carries no route organization, so the bearer
 * gate could not apply the policy. A workload or delegated bearer carries no `utsInteractiveSso`
 * and keeps its grant-based admission; a non-SSO organization admits every interactive credential.
 * A failed policy read refuses with a retryable 503 rather than failing open.
 */
export async function assertOrganizationSso(
  ctx: InteractiveOrganizationSsoContext,
  organizationId: string
): Promise<void> {
  const sso = ctx.utsInteractiveSso;
  if (ctx.userBearerFamily !== 'uts' || sso === undefined) {
    // Browser credentials carry verified SSO provenance instead of a bearer
    // `amr`: enforce the target organization's live policy against it. A
    // non-SSO organization admits every browser credential.
    if (ctx.browserSso === undefined) return;
    let policy: EffectiveOrganizationSsoPolicy;
    try {
      policy = await resolveEffectiveOrganizationSsoPolicy(organizationId);
    } catch {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      });
    }
    if (!admitsBrowserSsoOrganizationPolicy(policy, ctx.browserSso)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      });
    }
    return;
  }
  let admitted: boolean;
  try {
    admitted = await admitsInteractiveOrganizationCredential(db, {
      organizationId,
      amr: sso.amr,
      ...(ctx.signedOrganizationId !== undefined && {
        tokenOrganizationId: ctx.signedOrganizationId,
      }),
      ...(sso.ssoOrganizationId !== undefined && { ssoOrganizationId: sso.ssoOrganizationId }),
    });
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
    });
  }
  if (!admitted) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
  }
}
