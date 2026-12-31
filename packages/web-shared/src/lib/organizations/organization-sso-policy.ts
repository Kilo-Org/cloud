import {
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { TRPCError } from '@trpc/server';
import {
  admitsInteractiveOrganizationCredential,
  buildSsoAuthoritiesByDomain,
  collectOrganizationSsoDomains,
  liveSsoDomainClaimPredicate,
  loadLiveDomainAuthorities,
  organizationSsoAuthorityRowsSql,
  organizationSsoDomainsSql,
  ssoDomainClaimProjection,
} from '@kilocode/worker-utils/organization-sso';
import { and, eq, inArray, isNull, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import {
  admitsSsoPolicy,
  browserSsoProof,
  decideDomainAuthority,
  type BrowserSsoContext,
  decideOrganizationSsoPolicy,
  type EffectiveOrganizationSsoPolicy,
  type OrganizationSsoInput,
  type OrganizationSsoRow,
  type SsoAuthorityRow,
  type SsoPolicyMisconfigurationReason,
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

/**
 * Live claim rows whose canonical domain matches `normalizedDomain`, with `matchedDomain`
 * normalized so compatibility spellings and their ASCII form compare equal.
 */
export function normalizedAuthorityClaimsForDomain(
  normalizedDomain: string,
  claims: readonly SsoAuthorityRow[] = []
): SsoAuthorityRow[] {
  return claims
    .map(claim => ({
      ...claim,
      matchedDomain: normalizeSsoDomain(claim.matchedDomain) ?? claim.matchedDomain,
    }))
    .filter(claim => claim.matchedDomain === normalizedDomain);
}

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
const parentAuthorityVersions = alias(
  uts_web_authority_versions,
  'sso_policy_parent_authority_versions'
);

function organizationStreamVersionJoin(
  table: typeof uts_web_authority_versions | typeof parentAuthorityVersions,
  organizationId: SQLWrapper
) {
  return and(eq(table.stream, 'organization'), sql`${table.subject} = ${organizationId}::text`);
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

export type OrganizationSsoAuthoritySnapshot =
  | {
      status: 'misconfigured';
      organizationId: string;
      reason: SsoPolicyMisconfigurationReason;
    }
  | {
      status: 'required';
      organizationId: string;
      source: 'self' | 'direct_parent';
      sourceOrganizationId: string;
      domains: string[];
      workosOrganizationId?: string;
      orgName: string;
      organizationAuthorityVersion: number;
    }
  | {
      status: 'not_required';
      organizationId: string;
      orgName: string;
      organizationAuthorityVersion: number;
    };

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

export type OrganizationSsoSnapshotOptions = {
  /** Defaults to true; false omits the authority-version joins and leaves the version at 0. */
  includeAuthorityVersion?: boolean;
};

/**
 * The domain authority decision together with the source organization's live name and
 * organization-stream authority version, read in ONE primary statement. A single SQL statement
 * reads one MVCC snapshot, so the policy and the version fence the same organization state
 * without a transaction. Invalid domains take no database statement.
 */
export async function resolveSsoAuthoritySnapshotForDomain(
  domain: string,
  dbOrTx: DrizzleConnection = db,
  options: OrganizationSsoSnapshotOptions = {}
): Promise<SsoDomainAuthoritySnapshot> {
  const normalizedDomain = normalizeSsoDomain(domain);
  if (!normalizedDomain) {
    return {
      status: 'misconfigured',
      domain: domain.trim().toLowerCase(),
      reason: 'invalid_domain',
    };
  }
  const includeAuthorityVersion = options.includeAuthorityVersion ?? true;

  const baseQuery = dbOrTx
    .select({
      ...ssoDomainClaimProjection(),
      orgName: organizations.name,
      sourceVersion: includeAuthorityVersion
        ? uts_web_authority_versions.source_version
        : sql<number | null>`null`,
    })
    .from(organization_sso_domains)
    .innerJoin(organizations, eq(organizations.id, organization_sso_domains.organization_id))
    .$dynamic();
  const query = includeAuthorityVersion
    ? baseQuery.leftJoin(
        uts_web_authority_versions,
        organizationStreamVersionJoin(uts_web_authority_versions, organizations.id)
      )
    : baseQuery;
  const rows = await query.where(liveSsoDomainClaimPredicate([normalizedDomain]));

  const claims: SsoAuthorityRow[] = rows.map(row => ({
    id: row.id,
    domain: row.domain,
    matchedDomain: normalizeSsoDomain(row.matchedDomain) ?? row.matchedDomain,
    parentOrganizationId: row.parentOrganizationId,
    workosOrganizationId: row.workosOrganizationId,
  }));
  const matches = normalizedAuthorityClaimsForDomain(normalizedDomain, claims);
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

  const rows = await loadLiveDomainAuthorities(dbOrTx, [...rawByNormalized.keys()]);
  // Bucket by the canonical domain of each stored row so a compatibility spelling and its ASCII
  // form decide one authority together.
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

export type OrganizationSsoPreloadedRow = OrganizationSsoRow & {
  authorityRows?: readonly SsoAuthorityRow[];
};

async function buildOrganizationSsoInput(
  rawOrganizationRows: readonly OrganizationSsoPreloadedRow[],
  dbOrTx: DrizzleConnection
): Promise<OrganizationSsoInput> {
  const preloadedAuthorities = rawOrganizationRows.every(
    organization => organization.authorityRows !== undefined
  );
  const { normalizedDomains, edgeNormalizedDomains } =
    collectOrganizationSsoDomains(rawOrganizationRows);
  const fallbackDomains = preloadedAuthorities ? edgeNormalizedDomains : normalizedDomains;
  const fallbackRows =
    fallbackDomains.size > 0 ? await loadLiveDomainAuthorities(dbOrTx, [...fallbackDomains]) : [];
  const authoritiesByDomain = buildSsoAuthoritiesByDomain(
    preloadedAuthorities ? rawOrganizationRows : [],
    normalizedDomains,
    fallbackRows
  );
  const organizationRows: OrganizationSsoRow[] = [...rawOrganizationRows];

  return {
    organizationsById: new Map(
      organizationRows.map(organization => [organization.id, organization])
    ),
    authoritiesByDomain,
  };
}

async function loadOrganizationSsoInput(
  organizationIds: readonly string[],
  dbOrTx: DrizzleConnection
): Promise<OrganizationSsoInput> {
  const rawOrganizationRows = await dbOrTx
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
      authorityRows: organizationSsoAuthorityRowsSql(organizations.id),
    })
    .from(organizations)
    .leftJoin(parentOrganizations, eq(organizations.parent_organization_id, parentOrganizations.id))
    .where(inArray(organizations.id, [...organizationIds]));

  return buildOrganizationSsoInput(rawOrganizationRows, dbOrTx);
}

type OrganizationSsoSnapshotRow = OrganizationSsoRow & {
  authorityRows: SsoAuthorityRow[];
  name: string;
  parentName: string | null;
  sourceVersion: number | null;
  parentSourceVersion: number | null;
};

const RETRY_ORGANIZATION_SSO_SNAPSHOT = Symbol('retry-organization-sso-snapshot');

/**
 * Drizzle's `PgTransaction` extends `PgDatabase` and adds `rollback()`; a database client
 * (`db`, `readDb`, or any custom client) has no `rollback()`. Only an active transaction must
 * skip the retry transaction wrapper, because it already reads one snapshot.
 */
function isDrizzleTransaction(client: DrizzleConnection): client is DrizzleTransaction {
  return 'rollback' in client && typeof client.rollback === 'function';
}

async function loadOrganizationSsoSnapshotRow(
  whereClause: SQL | undefined,
  dbOrTx: DrizzleConnection,
  includeAuthorityVersion: boolean
): Promise<OrganizationSsoSnapshotRow | null> {
  const baseQuery = dbOrTx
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
      authorityRows: organizationSsoAuthorityRowsSql(organizations.id),
      name: organizations.name,
      parentName: parentOrganizations.name,
      sourceVersion: includeAuthorityVersion
        ? uts_web_authority_versions.source_version
        : sql<number | null>`null`,
      parentSourceVersion: includeAuthorityVersion
        ? parentAuthorityVersions.source_version
        : sql<number | null>`null`,
    })
    .from(organizations)
    .leftJoin(parentOrganizations, eq(organizations.parent_organization_id, parentOrganizations.id))
    .$dynamic();
  const query = includeAuthorityVersion
    ? baseQuery
        .leftJoin(
          uts_web_authority_versions,
          organizationStreamVersionJoin(uts_web_authority_versions, organizations.id)
        )
        .leftJoin(
          parentAuthorityVersions,
          organizationStreamVersionJoin(parentAuthorityVersions, parentOrganizations.id)
        )
    : baseQuery;
  const [row] = await query.where(whereClause).limit(1);
  return row ?? null;
}

async function snapshotFromRow(
  row: OrganizationSsoSnapshotRow | null,
  requestedId: string,
  dbOrTx: DrizzleConnection,
  insideTransaction: boolean
): Promise<OrganizationSsoAuthoritySnapshot | typeof RETRY_ORGANIZATION_SSO_SNAPSHOT> {
  if (row === null) {
    return {
      status: 'misconfigured',
      organizationId: requestedId,
      reason: 'organization_not_found',
    };
  }

  const rows = [row];
  const { normalizedDomains, edgeNormalizedDomains } = collectOrganizationSsoDomains(rows);
  if (edgeNormalizedDomains.size > 0 && !insideTransaction) {
    return RETRY_ORGANIZATION_SSO_SNAPSHOT;
  }
  const fallbackRows =
    edgeNormalizedDomains.size > 0
      ? await loadLiveDomainAuthorities(dbOrTx, [...edgeNormalizedDomains])
      : [];
  const policy = decideOrganizationSsoPolicy(
    {
      organizationsById: new Map([[row.id, row]]),
      authoritiesByDomain: buildSsoAuthoritiesByDomain(rows, normalizedDomains, fallbackRows),
    },
    row.id
  );

  if (policy.status === 'misconfigured') {
    return {
      status: 'misconfigured',
      organizationId: policy.organizationId,
      reason: policy.reason,
    };
  }
  if (policy.status === 'not_required') {
    return {
      status: 'not_required',
      organizationId: policy.organizationId,
      orgName: row.name,
      organizationAuthorityVersion: row.sourceVersion ?? 0,
    };
  }
  const required = {
    status: 'required' as const,
    organizationId: policy.organizationId,
    source: policy.source,
    sourceOrganizationId: policy.sourceOrganizationId,
    domains: policy.domains,
    ...(policy.workosOrganizationId !== undefined && {
      workosOrganizationId: policy.workosOrganizationId,
    }),
  };
  if (policy.source === 'self') {
    return { ...required, orgName: row.name, organizationAuthorityVersion: row.sourceVersion ?? 0 };
  }
  if (row.parentName === null) throw new Error('Missing SSO policy parent organization');
  return {
    ...required,
    orgName: row.parentName,
    organizationAuthorityVersion: row.parentSourceVersion ?? 0,
  };
}

/**
 * The effective SSO policy of `organizationId` together with its source organization's live name
 * and organization-stream authority version, read in ONE primary statement. A single SQL
 * statement reads one MVCC snapshot, so the policy, the name and the version fence the same
 * organization state without a transaction. A stored domain whose JavaScript normalization
 * changes it needs a second authority read, so that rare case re-runs inside one `REPEATABLE
 * READ READ ONLY` transaction to keep both statements on one snapshot.
 */
export async function resolveOrganizationSsoSnapshot(
  organizationId: string,
  dbOrTx: DrizzleConnection = db,
  options: OrganizationSsoSnapshotOptions = {}
): Promise<OrganizationSsoAuthoritySnapshot> {
  const requestedId = organizationId.toLowerCase();
  const whereClause = eq(organizations.id, requestedId);
  const includeAuthorityVersion = options.includeAuthorityVersion ?? true;
  const read = async (
    client: DrizzleConnection,
    insideTransaction: boolean
  ): Promise<OrganizationSsoAuthoritySnapshot | typeof RETRY_ORGANIZATION_SSO_SNAPSHOT> => {
    const row = await loadOrganizationSsoSnapshotRow(whereClause, client, includeAuthorityVersion);
    return snapshotFromRow(row, requestedId, client, insideTransaction);
  };
  const snapshot = await read(dbOrTx, isDrizzleTransaction(dbOrTx));
  if (snapshot !== RETRY_ORGANIZATION_SSO_SNAPSHOT) return snapshot;
  return dbOrTx.transaction(
    async tx => {
      const retried = await read(tx, true);
      if (retried === RETRY_ORGANIZATION_SSO_SNAPSHOT) {
        throw new Error('Missing SSO organization snapshot');
      }
      return retried;
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

/**
 * The live organization bound to `workosOrganizationId` through `organizations.external_org_id`
 * together with its SSO policy snapshot, or null when no live organization binds it. The partial
 * unique index on `external_org_id` keeps this a single row lookup. Like
 * `resolveOrganizationSsoSnapshot`, an edge-normalized stored domain re-runs inside one
 * `REPEATABLE READ READ ONLY` transaction.
 */
export async function resolveOrganizationSsoSnapshotByWorkosOrganizationId(
  workosOrganizationId: string,
  dbOrTx: DrizzleConnection = db,
  options: OrganizationSsoSnapshotOptions = {}
): Promise<{ organizationId: string; snapshot: OrganizationSsoAuthoritySnapshot } | null> {
  const whereClause = and(
    eq(organizations.external_org_id, workosOrganizationId),
    isNull(organizations.deleted_at)
  );
  const includeAuthorityVersion = options.includeAuthorityVersion ?? true;
  const read = async (
    client: DrizzleConnection,
    insideTransaction: boolean
  ): Promise<
    | { organizationId: string; snapshot: OrganizationSsoAuthoritySnapshot }
    | null
    | typeof RETRY_ORGANIZATION_SSO_SNAPSHOT
  > => {
    const row = await loadOrganizationSsoSnapshotRow(whereClause, client, includeAuthorityVersion);
    if (row === null) return null;
    const snapshot = await snapshotFromRow(row, row.id, client, insideTransaction);
    if (snapshot === RETRY_ORGANIZATION_SSO_SNAPSHOT) return RETRY_ORGANIZATION_SSO_SNAPSHOT;
    return { organizationId: row.id, snapshot };
  };
  const result = await read(dbOrTx, isDrizzleTransaction(dbOrTx));
  if (result !== RETRY_ORGANIZATION_SSO_SNAPSHOT) return result;
  return dbOrTx.transaction(
    async tx => {
      const retried = await read(tx, true);
      if (retried === RETRY_ORGANIZATION_SSO_SNAPSHOT) {
        throw new Error('Missing SSO organization snapshot');
      }
      return retried;
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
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

/**
 * The effective SSO policies of `organizationIds`, decided from organization and parent rows the
 * caller already loaded with their inline `authorityRows`. The organization and parent tables are
 * not read again; a stored domain whose JavaScript normalization changes it, or a caller that
 * omits `authorityRows`, falls back to `loadLiveDomainAuthorities` for a consistent authority read.
 */
export async function resolveEffectiveOrganizationSsoPoliciesFromRows(
  organizationRows: readonly OrganizationSsoPreloadedRow[],
  organizationIds: readonly string[],
  fromDb: DrizzleConnection = db
): Promise<Map<string, EffectiveOrganizationSsoPolicy>> {
  const uniqueOrganizationIds = [...new Set(organizationIds)];
  if (uniqueOrganizationIds.length === 0) {
    return new Map();
  }

  const input = await buildOrganizationSsoInput(organizationRows, fromDb);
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
  browserSso?: BrowserSsoContext;
};

export {
  isLegacyHumanBearerForSso,
  isVerifiedNonInteractiveSsoExempt,
  withLegacyHumanBearerSsoContext,
  type LegacyHumanBearerSsoContext,
  type OrganizationSsoExemptionContext,
} from './organization-sso-exemption';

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
  if (ctx.userBearerFamily !== 'uts') {
    // Browser credentials carry verified SSO provenance instead of a bearer
    // `amr`: enforce the target organization's live policy against it. A
    // non-SSO organization admits every browser credential.
    // Deliberate rollout deferral (packages/web-shared/AGENTS.md): legacy API
    // bearer tokens intentionally leave `browserSso` undefined here so gateway
    // catalog routes obey `LEGACY_GATEWAY_ORG_HEADER_POLICY` and `apps/web`
    // tRPC procedures remain compatible until legacy clients drain (reverted in
    // PR #22585 and after PR #25477).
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
  if (sso === undefined) {
    // A non-interactive UTS credential (workload or delegated) keeps its
    // grant-based admission and never borrows browser-session proof, matching
    // `ssoProofFromContext`.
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

export function normalizedDomainFromEmail(email: string | null | undefined): string | null {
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
