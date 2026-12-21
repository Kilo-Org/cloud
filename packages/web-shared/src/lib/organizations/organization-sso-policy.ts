import {
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { TRPCError } from '@trpc/server';
import { admitsInteractiveOrganizationCredential } from '@kilocode/worker-utils/organization-sso';
import { and, eq, inArray, isNull, or, sql, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import {
  admitsSsoPolicy,
  browserSsoProof,
  decideDomainAuthority,
  decideOrganizationSsoPolicy,
  type EffectiveOrganizationSsoPolicy,
  type OrganizationSsoInput,
  type OrganizationSsoRow,
  type SsoAuthorityRow,
  type SsoDomainAuthority,
} from '@kilocode/app-shared/organizations/sso-policy';
import {
  hasPunycodeLabel,
  normalizeSsoDomain,
  normalizeSsoEmailDomain,
  ssoDomainLookupCandidates,
  ssoDomainStoredMatchesCandidates,
} from '@kilocode/app-shared/organizations/sso-domain';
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

function domainClaimProjection() {
  return {
    id: organizations.id,
    domain: organization_sso_domains.domain,
    matchedDomain: sql<string>`lower(${organization_sso_domains.domain})`,
    parentOrganizationId: organizations.parent_organization_id,
    workosOrganizationId: organizations.external_org_id,
  };
}

function matchingStoredDomainPredicate(domains: readonly string[]) {
  const values = [...domains];
  return and(
    // Legacy rows may hold a lowercase compatibility form (for example fullwidth
    // letters) that NFKC folds to the same canonical domain. The expression index
    // serves this equality; the normalized check keeps non-lowercase rows out.
    sql`${organization_sso_domains.domain} = lower(${organization_sso_domains.domain})`,
    inArray(sql<string>`lower(normalize(${organization_sso_domains.domain}, NFKC))`, values)
  );
}

function liveDomainClaimPredicate(domains: readonly string[]) {
  return and(matchingStoredDomainPredicate(domains), isNull(organizations.deleted_at));
}

function organizationStreamVersionJoin() {
  return and(
    eq(uts_web_authority_versions.stream, 'organization'),
    sql`${uts_web_authority_versions.subject} = ${organizations.id}::text`
  );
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
  if (lookupDomains.size === 0) {
    return [];
  }

  const rows = await dbOrTx
    .select(domainClaimProjection())
    .from(organization_sso_domains)
    .innerJoin(organizations, eq(organizations.id, organization_sso_domains.organization_id))
    .where(liveDomainClaimPredicate([...lookupDomains]));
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

export type SsoDomainAuthoritySnapshot =
  | { status: 'not_required'; domain: string }
  | {
      status: 'misconfigured';
      domain: string;
      reason: 'ambiguous_domain' | 'conflicting_child_policy' | 'invalid_domain';
    }
  | {
      status: 'required';
      domain: string;
      sourceOrganizationId: string;
      workosOrganizationId: string | null;
      orgName: string;
      organizationAuthorityVersion: number;
    };

/**
 * The domain authority decision together with the source organization's live name and
 * organization-stream authority version, read in ONE primary statement. A single SQL statement
 * reads one MVCC snapshot, so the policy and the version fence the same organization state
 * without a transaction. Invalid domains take no database statement.
 */
export async function resolveSsoAuthoritySnapshotForDomain(
  domain: string,
  dbOrTx: DrizzleConnection = db
): Promise<SsoDomainAuthoritySnapshot> {
  const normalizedDomain = normalizeSsoDomain(domain);
  if (!normalizedDomain) {
    return {
      status: 'misconfigured',
      domain: domain.trim().toLowerCase(),
      reason: 'invalid_domain',
    };
  }

  const lookupCandidates = ssoDomainLookupCandidates(normalizedDomain);
  const rows = await dbOrTx
    .select({
      ...domainClaimProjection(),
      orgName: organizations.name,
      sourceVersion: uts_web_authority_versions.source_version,
    })
    .from(organization_sso_domains)
    .innerJoin(organizations, eq(organizations.id, organization_sso_domains.organization_id))
    .leftJoin(uts_web_authority_versions, organizationStreamVersionJoin())
    .where(liveDomainClaimPredicate(lookupCandidates));

  const claims: SsoAuthorityRow[] = rows
    .filter(row => ssoDomainStoredMatchesCandidates(lookupCandidates, row.domain))
    .map(row => ({
      id: row.id,
      domain: row.domain,
      matchedDomain: normalizedDomain,
      parentOrganizationId: row.parentOrganizationId,
      workosOrganizationId: row.workosOrganizationId,
    }));
  const authority = domainAuthorityFromClaims(normalizedDomain, claims);
  if (authority.status === 'not_required') {
    return { status: 'not_required', domain: normalizedDomain };
  }
  if (authority.status === 'misconfigured') {
    return { status: 'misconfigured', domain: normalizedDomain, reason: authority.reason };
  }
  const sourceRow = rows.find(row => row.id === authority.sourceOrganizationId);
  if (sourceRow === undefined) throw new Error('Missing SSO domain source row');
  return {
    status: 'required',
    domain: normalizedDomain,
    sourceOrganizationId: authority.sourceOrganizationId,
    workosOrganizationId: authority.workosOrganizationId,
    orgName: sourceRow.orgName,
    organizationAuthorityVersion: sourceRow.sourceVersion ?? 0,
  };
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
  // Bucket by the canonical normalized domain, so legacy stored U-label rows and their A-label
  // equivalents share one authority decision.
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

/**
 * The live authorities of every domain claimed by the organization or its direct
 * parent, aggregated in the same query as the organization row. The requested
 * domains drive the read and also match lowercase legacy rows whose NFKC form is
 * equal; the table's normalized check guarantees stored values are lowercased.
 * `loadOrganizationSsoInput` buckets on each authority's canonicalized domain
 * and falls back to `loadLiveDomainAuthorities` when normalization changes the
 * stored value or the canonical domain has legacy U-label rows.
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

async function loadOrganizationSsoInput(
  organizationIds: readonly string[],
  dbOrTx: DrizzleConnection
): Promise<OrganizationSsoInput> {
  const rawOrganizationRows = await dbOrTx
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
      authorityRows: organizationAuthorityRows(organizations.id),
    })
    .from(organizations)
    .leftJoin(parentOrganizations, eq(organizations.parent_organization_id, parentOrganizations.id))
    .where(inArray(organizations.id, [...organizationIds]));

  const normalizedDomains = new Set<string>();
  const edgeNormalizedDomains = new Set<string>();
  for (const organization of rawOrganizationRows) {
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
  for (const organization of rawOrganizationRows) {
    for (const authority of organization.authorityRows) {
      addAuthority(authority);
    }
  }
  if (edgeNormalizedDomains.size > 0) {
    const fallbackAuthorities = await loadLiveDomainAuthorities([...edgeNormalizedDomains], dbOrTx);
    for (const authority of fallbackAuthorities) {
      addAuthority(authority);
    }
  }

  const organizationRows: OrganizationSsoRow[] = rawOrganizationRows;

  return {
    organizationsById: new Map(
      organizationRows.map(organization => [organization.id, organization])
    ),
    authoritiesByDomain,
  };
}

export async function resolveEffectiveOrganizationSsoPolicy(
  organizationId: string,
  fromDb: DrizzleConnection = db
): Promise<EffectiveOrganizationSsoPolicy> {
  const input = await loadOrganizationSsoInput([organizationId], fromDb);
  return decideOrganizationSsoPolicy(input, organizationId);
}

export async function resolveEffectiveOrganizationSsoPolicies(
  organizationIds: readonly string[],
  fromDb: DrizzleConnection = db
): Promise<Map<string, EffectiveOrganizationSsoPolicy>> {
  const uniqueOrganizationIds = [...new Set(organizationIds)];
  if (uniqueOrganizationIds.length === 0) {
    return new Map();
  }

  const input = await loadOrganizationSsoInput(uniqueOrganizationIds, fromDb);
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
 * The SSO context of a personal UTS user bearer (no signed organization) that names an
 * organization in its input. It answers to that organization's live SSO policy with the
 * interactive sign-in it carries; one without interactive provenance proves no SSO sign-in, so it
 * never takes the grant-based admission a workload or delegated bearer keeps.
 */
export function personalUtsBearerSsoContext<T extends InteractiveOrganizationSsoContext>(
  ctx: T
): T {
  if (
    ctx.userBearerFamily !== 'uts' ||
    typeof ctx.signedOrganizationId === 'string' ||
    ctx.utsInteractiveSso !== undefined
  ) {
    return ctx;
  }
  return { ...ctx, utsInteractiveSso: { amr: undefined } };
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
  organizationId: string,
  fromDb: DrizzleConnection = db
): Promise<void> {
  const sso = ctx.utsInteractiveSso;
  if (ctx.userBearerFamily !== 'uts' || sso === undefined) {
    // Browser credentials carry verified SSO provenance instead of a bearer
    // `amr`: enforce the target organization's live policy against it. A
    // non-SSO organization admits every browser credential.
    if (ctx.browserSso === undefined) return;
    let policy: EffectiveOrganizationSsoPolicy;
    try {
      policy = await resolveEffectiveOrganizationSsoPolicy(organizationId, fromDb);
    } catch {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      });
    }
    if (
      !admitsSsoPolicy(
        policy,
        browserSsoProof({
          kiloSourceOrganizationId: ctx.browserSso.ssoOrganizationId,
          workosOrganizationId: ctx.browserSso.workosOrganizationId,
        })
      )
    ) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      });
    }
    return;
  }
  let admitted: boolean;
  try {
    admitted = await admitsInteractiveOrganizationCredential(fromDb, {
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

export function formatOrganizationSsoDomainMismatchMessage(domains: readonly string[]): string {
  const formatted = domains.map(domain => `@${domain}`).join(', ');
  return `Only users with an email address on this organization's SSO domain (${formatted}) can be members of this organization`;
}

export class OrganizationSsoDomainMismatchError extends Error {
  readonly domains: readonly string[];

  constructor(domains: readonly string[]) {
    super(formatOrganizationSsoDomainMismatchMessage(domains));
    this.name = 'OrganizationSsoDomainMismatchError';
    this.domains = domains;
  }
}

export class OrganizationSsoMisconfiguredError extends Error {
  constructor() {
    super('Organization SSO configuration is invalid. Contact support.');
    this.name = 'OrganizationSsoMisconfiguredError';
  }
}

/**
 * Enforces Model 1 domain-closed human membership for SSO-enforced organizations:
 * a non-bot user may belong to an organization with required effective SSO only if
 * their primary email domain is in the organization's effective SSO domains.
 */
export async function assertHumanEmailEligibleForOrganizationSso(
  tx: DrizzleConnection,
  input: {
    organizationId: string;
    email: string | null | undefined;
    isBot: boolean;
    policy?: EffectiveOrganizationSsoPolicy;
  }
): Promise<void> {
  if (input.isBot) return;
  const policy =
    input.policy ?? (await resolveEffectiveOrganizationSsoPolicy(input.organizationId, tx));
  if (policy.status === 'misconfigured') {
    throw new OrganizationSsoMisconfiguredError();
  }
  if (policy.status !== 'required') return;
  const emailDomain = normalizeSsoEmailDomain(input.email);
  if (emailDomain === null || !policy.domains.includes(emailDomain)) {
    throw new OrganizationSsoDomainMismatchError(policy.domains);
  }
}

export type IneligibleHumanMembersSummary = {
  count: number;
  sampleEmails: string[];
};

/**
 * Lists non-bot human members of `organizationId` (and optionally its live direct
 * children) whose primary email domain is outside `allowedDomains`.
 */
export async function findIneligibleHumanMembersForSsoDomains(
  tx: DrizzleConnection,
  input: {
    organizationId: string;
    allowedDomains: readonly string[];
    includeDirectChildren?: boolean;
  }
): Promise<IneligibleHumanMembersSummary> {
  const allowed = new Set(
    input.allowedDomains.map(d => normalizeSsoDomain(d)).filter((d): d is string => d !== null)
  );
  const includeChildren = input.includeDirectChildren ?? true;

  const rows = await tx
    .select({
      userId: kilocode_users.id,
      googleEmail: kilocode_users.google_user_email,
    })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .where(
      and(
        isNull(organizations.deleted_at),
        eq(kilocode_users.is_bot, false),
        includeChildren
          ? or(
              eq(organizations.id, input.organizationId),
              eq(organizations.parent_organization_id, input.organizationId)
            )
          : eq(organizations.id, input.organizationId)
      )
    );

  const ineligibleByUserId = new Map<string, string>();
  for (const row of rows) {
    if (ineligibleByUserId.has(row.userId)) continue;
    // Derive from the full primary email host, matching assertHumanEmailEligibleForOrganizationSso
    // (kilocode_users.email_domain is eTLD+1 and normalized_email can lag).
    const domain = normalizeSsoEmailDomain(row.googleEmail);
    if (domain === null || !allowed.has(domain)) {
      ineligibleByUserId.set(row.userId, row.googleEmail ?? row.userId);
    }
  }

  const emails = [...ineligibleByUserId.values()].sort();
  return {
    count: emails.length,
    sampleEmails: emails.slice(0, 5),
  };
}

export function formatIneligibleHumanMembersMessage(
  summary: IneligibleHumanMembersSummary,
  allowedDomains: readonly string[]
): string {
  const domainsText = allowedDomains.map(domain => `@${domain}`).join(', ');
  const sample = summary.sampleEmails.join(', ');
  const more =
    summary.count > summary.sampleEmails.length
      ? `, +${summary.count - summary.sampleEmails.length} more`
      : '';
  return `Cannot apply SSO domain policy (${domainsText}) while ${summary.count} non-bot member(s) have emails outside those domains (${sample}${more}). Add their domain to SSO or remove those members first.`;
}
