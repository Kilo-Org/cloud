import {
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { TRPCError } from '@trpc/server';
import { and, eq, inArray, isNull, or, sql, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import {
  admitsSsoPolicy,
  browserSsoProof,
  decideDomainAuthority,
  decideOrganizationSsoPolicy,
  interactiveSsoProof,
  NO_SSO_PROOF,
  type EffectiveOrganizationSsoPolicy,
  type OrganizationSsoInput,
  type OrganizationSsoRow,
  type SsoAuthorityRow,
  type SsoDomainAuthority,
  type SsoPolicyMisconfigurationReason,
  type SsoProof,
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
  // Kilo organization ids are case-insensitive UUIDs; rows are keyed by their canonical form.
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

  const canonicalIds = [...new Set(uniqueOrganizationIds.map(id => id.toLowerCase()))];
  const input = await loadOrganizationSsoInput(canonicalIds, fromDb);
  const policiesByCanonicalId = new Map(
    canonicalIds.map(canonicalId => [canonicalId, decideOrganizationSsoPolicy(input, canonicalId)])
  );
  return new Map(
    uniqueOrganizationIds.map(organizationId => {
      const policy = policiesByCanonicalId.get(organizationId.toLowerCase());
      if (policy === undefined) throw new Error('Missing organization SSO policy');
      return [organizationId, policy] as const;
    })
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
  /** Non-human and service credential markers that keep grant-based admission. */
  user?: object | null;
  botId?: string;
  cloudAgentAuthority?: unknown;
  delegatedWorkload?: boolean;
  internalApiUse?: boolean;
  credential?: string;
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

/** The SSO proof carried by an interactive UTS bearer or browser session, or `null` for a non-interactive credential. */
export function organizationSsoProofForContext(
  ctx: InteractiveOrganizationSsoContext
): SsoProof | null {
  if (ctx.userBearerFamily === 'uts') {
    const sso = ctx.utsInteractiveSso;
    if (sso === undefined) return null;
    return interactiveSsoProof({
      amr: sso.amr,
      tokenOrganizationId: ctx.signedOrganizationId,
      workosOrganizationId: sso.ssoOrganizationId,
    });
  }
  if (ctx.browserSso !== undefined) {
    return browserSsoProof({
      kiloSourceOrganizationId: ctx.browserSso.ssoOrganizationId,
      workosOrganizationId: ctx.browserSso.workosOrganizationId,
    });
  }
  return null;
}

/** Whether a non-UTS credential is a non-human workload, bot, or internal service credential. */
function isNonHumanNonUtsCredential(ctx: InteractiveOrganizationSsoContext): boolean {
  const user = ctx.user;
  return (
    (user != null && 'is_bot' in user && user.is_bot === true) ||
    ctx.botId !== undefined ||
    ctx.cloudAgentAuthority !== undefined ||
    ctx.delegatedWorkload === true ||
    ctx.internalApiUse === true ||
    ctx.credential === 'delegated_workload' ||
    ctx.credential === 'service_assertion'
  );
}

export type OrganizationSsoAdmission = { kind: 'grant' } | { kind: 'proof'; proof: SsoProof };

/**
 * The admission rule for one target organization: interactive credentials answer its live SSO
 * policy with their verified proof, legacy Kilo API bearers and unwrapped personal non-interactive
 * UTS bearers answer it with `NO_SSO_PROOF`, and grant-based workload/bot/service credentials and
 * organization-bound non-interactive UTS bearers keep their grant-based admission.
 */
export function organizationSsoAdmissionForOrganization(
  ctx: InteractiveOrganizationSsoContext,
  organizationId: string,
  contextualProof: SsoProof | null = organizationSsoProofForContext(ctx)
): OrganizationSsoAdmission {
  if (contextualProof !== null) {
    return { kind: 'proof', proof: contextualProof };
  }
  if (ctx.userBearerFamily === 'uts') {
    if (
      typeof ctx.signedOrganizationId === 'string' &&
      ctx.signedOrganizationId.toLowerCase() === organizationId.toLowerCase()
    ) {
      return { kind: 'grant' };
    }
    return { kind: 'proof', proof: NO_SSO_PROOF };
  }
  if (isNonHumanNonUtsCredential(ctx)) {
    return { kind: 'grant' };
  }
  return { kind: 'proof', proof: NO_SSO_PROOF };
}

type OrganizationSsoEvaluation =
  | { status: 'grant' }
  | { status: 'admitted' }
  | { status: 'sso_required' }
  | { status: 'misconfigured'; reason: SsoPolicyMisconfigurationReason };

async function evaluateOrganizationSso(
  ctx: InteractiveOrganizationSsoContext,
  organizationId: string,
  fromDb: DrizzleConnection
): Promise<OrganizationSsoEvaluation> {
  const admission = organizationSsoAdmissionForOrganization(ctx, organizationId);
  if (admission.kind === 'grant') return { status: 'grant' };
  let policy: EffectiveOrganizationSsoPolicy;
  try {
    policy = await resolveEffectiveOrganizationSsoPolicy(organizationId, fromDb);
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
    });
  }
  if (policy.status === 'misconfigured') {
    return { status: 'misconfigured', reason: policy.reason };
  }
  return admitsSsoPolicy(policy, admission.proof)
    ? { status: 'admitted' }
    : { status: 'sso_required' };
}

export type OrganizationSsoCheck =
  | { admitted: true }
  | { admitted: false; reason: 'sso_required' | 'misconfigured' };

/**
 * Evaluates the organization's live SSO policy without throwing on a refusal, so a caller can
 * distinguish a credential that must sign in through SSO from a server-side policy configuration
 * problem. A failed policy read stays retryable (`SERVICE_UNAVAILABLE`).
 */
export async function checkOrganizationSso(
  ctx: InteractiveOrganizationSsoContext,
  organizationId: string,
  fromDb: DrizzleConnection = db
): Promise<OrganizationSsoCheck> {
  const evaluation = await evaluateOrganizationSso(ctx, organizationId, fromDb);
  if (evaluation.status === 'grant' || evaluation.status === 'admitted') {
    return { admitted: true };
  }
  return {
    admitted: false,
    reason: evaluation.status === 'misconfigured' ? 'misconfigured' : 'sso_required',
  };
}

/**
 * A verified interactive UTS user bearer answers to the target organization's live SSO policy once
 * the procedure or route names it: a personal bearer carries no route organization, so the bearer
 * gate could not apply the policy. Legacy Kilo API bearers and unwrapped personal non-interactive
 * UTS bearers also answer the live policy with `NO_SSO_PROOF`. A workload, bot, or internal service
 * bearer keeps its grant-based admission; a non-SSO organization admits every credential. A failed
 * policy read refuses with a retryable 503 rather than failing open.
 */
export async function assertOrganizationSso(
  ctx: InteractiveOrganizationSsoContext,
  organizationId: string,
  fromDb: DrizzleConnection = db
): Promise<void> {
  const evaluation = await evaluateOrganizationSso(ctx, organizationId, fromDb);
  if (evaluation.status === 'grant' || evaluation.status === 'admitted') return;
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'This organization requires SSO sign-in',
  });
}

/**
 * Enforces the live SSO policy for a scoped read whose organization may be missing or soft-deleted.
 * Those organizations resolve as absent in the caller's own query, so they carry no live policy to
 * enforce. Every other credential and policy decision matches {@link assertOrganizationSso}, and
 * grant-based callers keep their short-circuit without an extra organization read.
 */
export async function assertLiveOrganizationSso(
  ctx: InteractiveOrganizationSsoContext,
  organizationId: string,
  fromDb: DrizzleConnection = db
): Promise<void> {
  const evaluation = await evaluateOrganizationSso(ctx, organizationId, fromDb);
  if (evaluation.status === 'grant' || evaluation.status === 'admitted') return;
  if (evaluation.status === 'misconfigured' && evaluation.reason === 'organization_not_found') {
    return;
  }
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'This organization requires SSO sign-in',
  });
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
