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
  NO_SSO_PROOF,
  type EffectiveOrganizationSsoPolicy,
  type OrganizationSsoInput,
  type OrganizationSsoRow,
  type SsoAuthorityRow,
  type SsoDomainAuthority,
  type SsoProof,
} from '@kilocode/app-shared/organizations/sso-policy';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import {
  deriveCredentialKind,
  type PrivilegedCredentialKind,
} from '@kilocode/web-shared/lib/admin/privileged-access';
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

function liveDomainClaimPredicate(domains: readonly string[]) {
  return and(
    inArray(organization_sso_domains.domain, [...domains]),
    isNull(organizations.deleted_at)
  );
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
  if (domains.length === 0) {
    return [];
  }

  return dbOrTx
    .select(domainClaimProjection())
    .from(organization_sso_domains)
    .innerJoin(organizations, eq(organizations.id, organization_sso_domains.organization_id))
    .where(liveDomainClaimPredicate(domains));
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

  const rows = await dbOrTx
    .select({
      ...domainClaimProjection(),
      orgName: organizations.name,
      sourceVersion: uts_web_authority_versions.source_version,
    })
    .from(organization_sso_domains)
    .innerJoin(organizations, eq(organizations.id, organization_sso_domains.organization_id))
    .leftJoin(uts_web_authority_versions, organizationStreamVersionJoin())
    .where(liveDomainClaimPredicate([normalizedDomain]));

  const claims: SsoAuthorityRow[] = rows.map(row => ({
    id: row.id,
    domain: row.domain,
    matchedDomain: row.matchedDomain,
    parentOrganizationId: row.parentOrganizationId,
    workosOrganizationId: row.workosOrganizationId,
  }));
  // Bucket by PostgreSQL's own lowercase, matching `resolveSsoAuthoritiesForDomains`.
  const matches = claims.filter(claim => claim.matchedDomain === normalizedDomain);
  const authority = domainAuthorityFromClaims(normalizedDomain, matches);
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

/**
 * The live authorities of every domain claimed by the organization or its direct
 * parent, aggregated in the same query as the organization row. The requested
 * domains drive the read and are matched against the stored unique `domain`
 * values directly (the table's normalized check guarantees they are already
 * lowercased), so the authority lookup uses `UQ_organization_sso_domains_domain`
 * and skips the authority table when the organization has no domains.
 * `loadOrganizationSsoInput` buckets on each authority's database-lowercased
 * domain and falls back to `loadLiveDomainAuthorities` when normalization changes
 * the stored value.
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
    INNER JOIN ${organization_sso_domains} claimed ON claimed.domain = requested.domain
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
      // The inline authority read matches stored domains, while the previous two-query
      // implementation matched JavaScript-normalized domains. Any stored value whose
      // normalization changes it keeps the exact old lookup through the fallback.
      if (domain !== rawDomain) edgeNormalizedDomains.add(domain);
    }
  }

  const authoritiesByDomain = new Map<string, SsoAuthorityRow[]>();
  const seenAuthorityDomains = new Set<string>();
  const addAuthority = (authority: SsoAuthorityRow) => {
    if (!normalizedDomains.has(authority.matchedDomain)) return;
    if (seenAuthorityDomains.has(authority.domain)) return;
    seenAuthorityDomains.add(authority.domain);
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
  // Kilo organization ids are case-insensitive UUIDs; the loaded rows and lookup use the
  // canonical lowercase spelling.
  const canonicalOrganizationId = organizationId.toLowerCase();
  const input = await loadOrganizationSsoInput([canonicalOrganizationId], fromDb);
  return decideOrganizationSsoPolicy(input, canonicalOrganizationId);
}

export async function resolveEffectiveOrganizationSsoPolicies(
  organizationIds: readonly string[],
  fromDb: DrizzleConnection = db
): Promise<Map<string, EffectiveOrganizationSsoPolicy>> {
  const uniqueOrganizationIds = [...new Set(organizationIds)];
  if (uniqueOrganizationIds.length === 0) {
    return new Map();
  }

  const requestedByCanonicalId = new Map<string, string[]>();
  for (const organizationId of uniqueOrganizationIds) {
    const canonicalId = organizationId.toLowerCase();
    const requestedIds = requestedByCanonicalId.get(canonicalId) ?? [];
    requestedIds.push(organizationId);
    requestedByCanonicalId.set(canonicalId, requestedIds);
  }
  const input = await loadOrganizationSsoInput([...requestedByCanonicalId.keys()], fromDb);
  const policies = new Map<string, EffectiveOrganizationSsoPolicy>();
  for (const [canonicalId, requestedIds] of requestedByCanonicalId) {
    const policy = decideOrganizationSsoPolicy(input, canonicalId);
    for (const organizationId of requestedIds) {
      policies.set(organizationId, policy);
    }
  }
  return policies;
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
  /** The request's derived credential class, when the boundary computed one. */
  credential?: PrivilegedCredentialKind;
  /** Internal-service token or runtime-proxy attestation, when derived from the auth input. */
  internalApiUse?: boolean;
  /** A scoped, delegated Cloud Agent workload credential. */
  delegatedWorkload?: boolean;
  cloudAgentAuthority?: unknown;
  tokenSource?: string | null;
  authViaToken?: boolean;
};

function signedOrganizationIdOf(ctx: InteractiveOrganizationSsoContext): string | undefined {
  return typeof ctx.signedOrganizationId === 'string' && ctx.signedOrganizationId.length > 0
    ? ctx.signedOrganizationId
    : undefined;
}

/**
 * Whether a non-browser credential carries grant-based admission (a delegated workload or a
 * service assertion) rather than interactive user provenance. Such credentials keep their grant
 * admission; legacy Kilo API bearer tokens and other unproven credentials enforce the live policy.
 */
export function isGrantBasedOrganizationCredential(
  ctx: InteractiveOrganizationSsoContext
): boolean {
  if (ctx.credential !== undefined) {
    return ctx.credential === 'delegated_workload' || ctx.credential === 'service_assertion';
  }
  if (
    ctx.internalApiUse === true ||
    ctx.delegatedWorkload === true ||
    ctx.cloudAgentAuthority !== undefined
  ) {
    return true;
  }
  const credential = deriveCredentialKind({
    authViaToken: ctx.authViaToken ?? true,
    tokenSource: ctx.tokenSource ?? null,
    internalApiUse: ctx.internalApiUse,
    delegatedWorkload: ctx.delegatedWorkload,
  });
  return credential === 'delegated_workload' || credential === 'service_assertion';
}

/**
 * The SSO context of a personal UTS user bearer (no signed organization) that names an
 * organization in its input. It answers to that organization's live SSO policy with the
 * interactive sign-in it carries; one without interactive provenance proves no SSO sign-in.
 * Delegated workloads and service assertions keep their grant-based admission and are left as-is.
 */
export function personalUtsBearerSsoContext<T extends InteractiveOrganizationSsoContext>(
  ctx: T
): T {
  if (
    ctx.userBearerFamily !== 'uts' ||
    signedOrganizationIdOf(ctx) !== undefined ||
    ctx.utsInteractiveSso !== undefined ||
    isGrantBasedOrganizationCredential(ctx)
  ) {
    return ctx;
  }
  return { ...ctx, utsInteractiveSso: { amr: undefined } };
}

/**
 * A verified interactive UTS user bearer answers to the target organization's live SSO policy once
 * the procedure or route names it: a personal bearer carries no route organization, so the bearer
 * gate could not apply the policy. An org-bound non-interactive UTS bearer, a delegated workload,
 * or a service assertion carries no interactive UTS provenance and keeps its grant-based admission;
 * a non-SSO organization admits every interactive credential. Legacy Kilo API bearers and other
 * unproven credentials enforce the live policy with no SSO proof. A failed policy read refuses
 * with a retryable 503 rather than failing open.
 */
export async function assertOrganizationSso(
  ctx: InteractiveOrganizationSsoContext,
  organizationId: string,
  fromDb: DrizzleConnection = db
): Promise<void> {
  const ssoCtx = personalUtsBearerSsoContext(ctx);
  const sso = ssoCtx.utsInteractiveSso;
  if (ssoCtx.userBearerFamily === 'uts') {
    // A non-interactive UTS bearer bound to an organization keeps its grant-based admission.
    if (sso === undefined) return;
    let admitted: boolean;
    try {
      const signedOrganizationId = signedOrganizationIdOf(ssoCtx);
      admitted = await admitsInteractiveOrganizationCredential(fromDb, {
        organizationId,
        amr: sso.amr,
        ...(signedOrganizationId !== undefined && {
          tokenOrganizationId: signedOrganizationId,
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
    return;
  }
  let proof: SsoProof;
  if (ssoCtx.browserSso !== undefined) {
    // Browser credentials carry verified SSO provenance instead of a bearer
    // `amr`: enforce the target organization's live policy against it. A
    // non-SSO organization admits every browser credential.
    proof = browserSsoProof({
      kiloSourceOrganizationId: ssoCtx.browserSso.ssoOrganizationId,
      workosOrganizationId: ssoCtx.browserSso.workosOrganizationId,
    });
  } else if (isGrantBasedOrganizationCredential(ssoCtx)) {
    return;
  } else {
    proof = NO_SSO_PROOF;
  }
  let policy: EffectiveOrganizationSsoPolicy;
  try {
    policy = await resolveEffectiveOrganizationSsoPolicy(organizationId, fromDb);
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
    });
  }
  if (!admitsSsoPolicy(policy, proof)) {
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

function normalizedDomainFromEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const atIndex = email.lastIndexOf('@');
  if (atIndex < 0) return null;
  return normalizeSsoDomain(email.slice(atIndex + 1));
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
  const emailDomain = normalizedDomainFromEmail(input.email);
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
    const domain = normalizedDomainFromEmail(row.googleEmail);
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
