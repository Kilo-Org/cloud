import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  platform_access_token_credentials,
  platform_integrations,
  platform_oauth_credentials,
} from '@kilocode/db/schema';
import {
  BITBUCKET_MAX_REPOSITORY_ITEMS,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
  CachedBitbucketRepositorySchema,
  normalizeBitbucketUuid,
  type BitbucketRepository,
  type BitbucketRepositoryListResult,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { and, eq, exists, isNull, ne, sql } from 'drizzle-orm';
import {
  BitbucketApiError,
  listBitbucketWorkspaceRepositories,
  type BitbucketRepositoryApiOptions,
} from './bitbucket-api.js';
import {
  BITBUCKET_API_MINIMUM_VALIDITY_MS,
  BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS,
  BitbucketAuthorizationService,
  type BitbucketAuthorizationResult,
  type BitbucketAuthorizationRow,
} from './bitbucket-authorization-service.js';
import {
  BitbucketWorkspaceAccessTokenAuthorizationService,
  normalizeBitbucketOrganizationId,
  toBitbucketWorkspaceAccessTokenAuthorizationCandidate,
  type BitbucketWorkspaceAccessTokenAuthorization,
  type BitbucketWorkspaceAccessTokenAuthorizationResult,
} from './bitbucket-workspace-access-token-authorization-service.js';
import { availableAccountCondition } from './account-availability.js';
import { parseBitbucketCloneUrl } from './bitbucket-url.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

export type { BitbucketRepositoryListResult };

export type GetBitbucketTokenParams = {
  userId: string;
  orgId?: string;
  expectedIntegrationId?: string;
  workspaceUuid: string;
  repositoryUuid: string;
  repositoryUrl: string;
};

export type GetBitbucketTokenResult =
  | { success: true; token: string }
  | {
      success: false;
      reason:
        | 'invalid_request'
        | 'not_connected'
        | 'reconnect_required'
        | 'temporarily_unavailable'
        | 'insufficient_permissions'
        | 'integration_mismatch'
        | 'workspace_mismatch'
        | 'repository_not_found'
        | 'repository_mismatch';
    };

type CachedRepositoryLookupResult =
  | { status: 'available'; repository: BitbucketRepository }
  | { status: 'not_connected' }
  | { status: 'repository_not_found' }
  | { status: 'temporarily_unavailable' };

type AuthorizationService = {
  getAuthorization(input: {
    userId: string;
    orgId?: string;
  }): Promise<BitbucketWorkspaceAccessTokenAuthorizationResult>;
  invalidateAuthorization(
    authorization: BitbucketWorkspaceAccessTokenAuthorization,
    reason: 'provider_rejected' | 'workspace_mismatch'
  ): Promise<void>;
};
type OAuthAuthorizationService = {
  getAuthorization(
    input: {
      userId: string;
      orgId?: string;
    },
    minimumValidityMs?: number
  ): Promise<BitbucketAuthorizationResult>;
};
type RuntimeAuthorization =
  | (BitbucketWorkspaceAccessTokenAuthorization & { source: 'workspace_access_token' })
  | (Extract<BitbucketAuthorizationResult, { status: 'available' }> & { source: 'oauth' });

export type BitbucketRuntimeTokenResolverDependencies = {
  authorizationService: AuthorizationService;
  oauthAuthorizationService: OAuthAuthorizationService;
  listRepositories(options: BitbucketRepositoryApiOptions): Promise<BitbucketRepository[]>;
  findCachedRepository(input: {
    integrationId: string;
    organizationId: string;
    workspace: { uuid: string; slug: string };
    repositoryUuid: string;
  }): Promise<CachedRepositoryLookupResult>;
};

// Parse and project one cached repository entry, returning repository_not_found
// when the entry is absent or fails the strict cache schema. Shared by the
// array-scanning selector and the SQL-projected lookup path.
export function parseCachedBitbucketRepository(
  repositoryValue: unknown,
  workspaceUuid: string
): CachedRepositoryLookupResult {
  const parsed = CachedBitbucketRepositorySchema.safeParse(repositoryValue);
  if (!parsed.success) return { status: 'repository_not_found' };
  const repository = parsed.data;
  return {
    status: 'available',
    repository: {
      id: repository.id,
      workspaceUuid,
      name: repository.name,
      fullName: repository.full_name,
      private: repository.private,
      ...(repository.default_branch ? { defaultBranch: repository.default_branch } : {}),
    },
  };
}

// Select a single repository from the cached workspace repository list by UUID.
// The resolver only ever needs the one repository under review, so we look it up
// directly and validate just that entry. Validating the whole array (and capping
// its length) would reject the cache for any workspace larger than the cap even
// though the target repository is present and well-formed. One length check
// still runs first, so a stored row always has a known maximum scan cost.
export function selectCachedBitbucketRepository(
  repositoriesValue: unknown,
  input: { workspaceUuid: string; repositoryUuid: string }
): CachedRepositoryLookupResult {
  if (!Array.isArray(repositoriesValue)) return { status: 'temporarily_unavailable' };
  if (repositoriesValue.length > BITBUCKET_MAX_REPOSITORY_ITEMS) {
    return { status: 'temporarily_unavailable' };
  }
  const entries = repositoriesValue as unknown[];
  const match = entries.find(
    candidate =>
      typeof candidate === 'object' &&
      candidate !== null &&
      (candidate as { id?: unknown }).id === input.repositoryUuid
  );
  return parseCachedBitbucketRepository(match, input.workspaceUuid);
}

function cachedBitbucketRepositoryProjection(repositoryUuid: string) {
  const repositoryCount = sql<
    number | null
  >`CASE WHEN jsonb_typeof(${platform_integrations.repositories}) = 'array' THEN jsonb_array_length(${platform_integrations.repositories}) ELSE NULL END`;
  const repository = sql<unknown>`CASE WHEN jsonb_typeof(${platform_integrations.repositories}) = 'array' AND jsonb_array_length(${platform_integrations.repositories}) <= ${BITBUCKET_MAX_REPOSITORY_ITEMS} THEN (SELECT candidate FROM jsonb_array_elements(${platform_integrations.repositories}) AS candidate WHERE jsonb_typeof(candidate) = 'object' AND candidate->>'id' = ${repositoryUuid}::text LIMIT 1) ELSE NULL END`;

  return {
    repositoryCount,
    repository,
    repositoriesSyncedAt: platform_integrations.repositories_synced_at,
  };
}

export function buildFindCachedBitbucketRepositoryQuery(
  db: WorkerDb,
  input: {
    integrationId: string;
    organizationId: string;
    workspace: { uuid: string; slug: string };
    repositoryUuid: string;
  }
) {
  return db
    .select(cachedBitbucketRepositoryProjection(input.repositoryUuid))
    .from(platform_integrations)
    .innerJoin(organizations, eq(organizations.id, platform_integrations.owned_by_organization_id))
    .where(
      and(
        eq(platform_integrations.id, input.integrationId),
        eq(platform_integrations.owned_by_organization_id, input.organizationId),
        isNull(platform_integrations.owned_by_user_id),
        eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
        eq(platform_integrations.integration_status, 'active'),
        isNull(platform_integrations.suspended_at),
        isNull(platform_integrations.auth_invalid_at),
        isNull(organizations.deleted_at),
        eq(platform_integrations.platform_account_id, input.workspace.uuid),
        eq(platform_integrations.platform_account_login, input.workspace.slug)
      )
    )
    .limit(1);
}

type CachedRepositoriesRow = {
  repositoryCount: number | null;
  repository: unknown;
  repositoriesSyncedAt: string | null;
};

type OrgBitbucketRuntimeLookupRow = {
  integrationId: string;
  organizationId: string | null;
  ownedByUserId: string | null;
  platform: string;
  integrationType: string;
  integrationStatus: string | null;
  installationId: string | null;
  accountId: string | null;
  accountLogin: string | null;
  authInvalidAt: string | null;
  suspendedAt: string | null;
  createdByUserId: string | null;
  metadata: unknown;
  scopes: string[] | null;
  repositoryCount?: number | null;
  repository?: unknown;
  repositoriesSyncedAt?: string | null;
  workspaceCredential: unknown;
  oauthCredential: unknown;
};

export function buildOrgBitbucketRuntimeLookupQuery(
  db: WorkerDb,
  input:
    | { userId: string; organizationId: string; includeCachedRepositories: false }
    | {
        userId: string;
        organizationId: string;
        includeCachedRepositories: true;
        repositoryUuid: string;
      }
) {
  const currentOrganizationMembership = exists(
    db
      .select({ id: organization_memberships.id })
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, input.organizationId),
          eq(organization_memberships.kilo_user_id, input.userId)
        )
      )
  );

  return db
    .select({
      integrationId: platform_integrations.id,
      organizationId: platform_integrations.owned_by_organization_id,
      ownedByUserId: platform_integrations.owned_by_user_id,
      platform: platform_integrations.platform,
      integrationType: platform_integrations.integration_type,
      integrationStatus: platform_integrations.integration_status,
      installationId: platform_integrations.platform_installation_id,
      accountId: platform_integrations.platform_account_id,
      accountLogin: platform_integrations.platform_account_login,
      authInvalidAt: platform_integrations.auth_invalid_at,
      suspendedAt: platform_integrations.suspended_at,
      createdByUserId: platform_integrations.created_by_user_id,
      metadata: platform_integrations.metadata,
      scopes: platform_integrations.scopes,
      ...(input.includeCachedRepositories
        ? cachedBitbucketRepositoryProjection(input.repositoryUuid)
        : {}),
      workspaceCredential: platform_access_token_credentials,
      oauthCredential: platform_oauth_credentials,
    })
    .from(platform_integrations)
    .innerJoin(organizations, eq(organizations.id, platform_integrations.owned_by_organization_id))
    .innerJoin(
      kilocode_users,
      and(eq(kilocode_users.id, input.userId), availableAccountCondition())
    )
    .leftJoin(
      platform_access_token_credentials,
      and(
        eq(platform_access_token_credentials.platform_integration_id, platform_integrations.id),
        eq(
          platform_integrations.integration_type,
          BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
        ),
        isNull(platform_access_token_credentials.provider_resource_id)
      )
    )
    .leftJoin(
      platform_oauth_credentials,
      and(
        eq(platform_oauth_credentials.platform_integration_id, platform_integrations.id),
        ne(
          platform_integrations.integration_type,
          BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
        )
      )
    )
    .where(
      and(
        eq(platform_integrations.owned_by_organization_id, input.organizationId),
        isNull(platform_integrations.owned_by_user_id),
        eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
        isNull(organizations.deleted_at),
        currentOrganizationMembership
      )
    )
    .limit(1);
}

function resolveCachedBitbucketRepositoryFromRow(
  row: CachedRepositoriesRow | null | undefined,
  input: { workspaceUuid: string; repositoryUuid: string }
): CachedRepositoryLookupResult {
  if (!row) return { status: 'not_connected' };
  if (
    row.repositoryCount === null ||
    row.repositoryCount === undefined ||
    row.repositoryCount > BITBUCKET_MAX_REPOSITORY_ITEMS ||
    row.repositoriesSyncedAt === null ||
    row.repositoriesSyncedAt === undefined ||
    !Number.isFinite(new Date(row.repositoriesSyncedAt).getTime())
  ) {
    return { status: 'temporarily_unavailable' };
  }
  return parseCachedBitbucketRepository(row.repository, input.workspaceUuid);
}

async function findCachedBitbucketRepository(
  env: CloudflareEnv,
  input: {
    integrationId: string;
    organizationId: string;
    workspace: { uuid: string; slug: string };
    repositoryUuid: string;
  }
): Promise<CachedRepositoryLookupResult> {
  if (!env.HYPERDRIVE) return { status: 'temporarily_unavailable' };

  try {
    const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
    const [integration] = await buildFindCachedBitbucketRepositoryQuery(db, input);
    return resolveCachedBitbucketRepositoryFromRow(integration ?? null, {
      workspaceUuid: input.workspace.uuid,
      repositoryUuid: input.repositoryUuid,
    });
  } catch {
    return { status: 'temporarily_unavailable' };
  }
}

function dependencies(
  env: CloudflareEnv,
  overrides?: BitbucketRuntimeTokenResolverDependencies,
  ctx?: SecretsExecutionContext
): BitbucketRuntimeTokenResolverDependencies {
  if (overrides) return overrides;
  return {
    authorizationService: new BitbucketWorkspaceAccessTokenAuthorizationService(env),
    oauthAuthorizationService: new BitbucketAuthorizationService(env, ctx),
    listRepositories: listBitbucketWorkspaceRepositories,
    findCachedRepository: input => findCachedBitbucketRepository(env, input),
  };
}

type CanonicalProviderFailure =
  | 'invalid_request'
  | 'reconnect_required'
  | 'temporarily_unavailable'
  | 'insufficient_permissions'
  | 'workspace_mismatch';

async function classifyProviderError(
  error: BitbucketApiError,
  authorization: RuntimeAuthorization,
  authorizationService: AuthorizationService
): Promise<CanonicalProviderFailure> {
  switch (error.code) {
    case 'authentication_rejected':
      if (authorization.source === 'workspace_access_token') {
        const { source: _source, ...workspaceAuthorization } = authorization;
        await authorizationService.invalidateAuthorization(
          workspaceAuthorization,
          'provider_rejected'
        );
      }
      return 'reconnect_required';
    case 'workspace_mismatch':
      if (authorization.source === 'workspace_access_token') {
        const { source: _source, ...workspaceAuthorization } = authorization;
        await authorizationService.invalidateAuthorization(
          workspaceAuthorization,
          'workspace_mismatch'
        );
      }
      return 'workspace_mismatch';
    case 'insufficient_permissions':
      return 'insufficient_permissions';
    case 'not_found':
      return 'reconnect_required';
    case 'invalid_request':
      return 'invalid_request';
    case 'request_failed':
    case 'request_timed_out':
    case 'transport_failed':
    case 'rate_limited':
    case 'provider_unavailable':
    case 'redirect_rejected':
    case 'invalid_response':
    case 'invalid_pagination':
    case 'page_limit_exceeded':
    case 'item_limit_exceeded':
    case 'response_too_large':
      return 'temporarily_unavailable';
  }
}

function toRepositoryListFailure(
  failure: CanonicalProviderFailure
): Exclude<BitbucketRepositoryListResult, { status: 'available' }> {
  return { status: failure === 'workspace_mismatch' ? 'reconnect_required' : failure };
}

type RuntimeAuthorizationResolution =
  | {
      status: 'available';
      authorization: RuntimeAuthorization;
      authorizationService: AuthorizationService;
      cachedRepositories?: CachedRepositoriesRow;
    }
  | {
      status:
        | 'invalid_request'
        | 'not_connected'
        | 'reconnect_required'
        | 'insufficient_permissions'
        | 'temporarily_unavailable';
    };

async function getOverrideRuntimeAuthorization(
  owner: { userId: string; orgId?: string },
  runtimeDependencies: BitbucketRuntimeTokenResolverDependencies,
  oauthMinimumValidityMs?: number
): Promise<
  | { status: 'available'; authorization: RuntimeAuthorization }
  | Exclude<BitbucketRepositoryListResult, { status: 'available' }>
> {
  const workspaceAccessTokenAuthorization =
    await runtimeDependencies.authorizationService.getAuthorization(owner);
  if (workspaceAccessTokenAuthorization.status === 'available') {
    return {
      status: 'available',
      authorization: { ...workspaceAccessTokenAuthorization, source: 'workspace_access_token' },
    };
  }
  if (workspaceAccessTokenAuthorization.status !== 'not_connected') {
    return workspaceAccessTokenAuthorization;
  }

  const oauthAuthorization =
    oauthMinimumValidityMs === undefined
      ? await runtimeDependencies.oauthAuthorizationService.getAuthorization(owner)
      : await runtimeDependencies.oauthAuthorizationService.getAuthorization(
          owner,
          oauthMinimumValidityMs
        );
  if (oauthAuthorization.status === 'available') {
    return {
      status: 'available',
      authorization: { ...oauthAuthorization, source: 'oauth' },
    };
  }
  if (oauthAuthorization.status === 'workspace_selection_required') {
    return { status: 'reconnect_required' };
  }
  return oauthAuthorization;
}

function toOAuthAuthorizationRow(row: OrgBitbucketRuntimeLookupRow): BitbucketAuthorizationRow {
  return {
    credential: row.oauthCredential,
    integrationId: row.integrationId,
    integrationStatus: row.integrationStatus,
    suspendedAt: row.suspendedAt,
    authInvalidAt: row.authInvalidAt,
    installationId: row.installationId,
    accountId: row.accountId,
    accountLogin: row.accountLogin,
    scopes: row.scopes,
    metadata: row.metadata,
  };
}

type RuntimeAuthorizationOptions =
  | { includeCachedRepositories: false; oauthMinimumValidityMs?: number }
  | {
      includeCachedRepositories: true;
      repositoryUuid: string;
      oauthMinimumValidityMs?: number;
    };

async function getProductionRuntimeAuthorization(
  env: CloudflareEnv,
  owner: { userId: string; orgId?: string },
  options: RuntimeAuthorizationOptions,
  ctx?: SecretsExecutionContext
): Promise<RuntimeAuthorizationResolution> {
  if (!owner.orgId) return { status: 'invalid_request' };
  const organizationId = normalizeBitbucketOrganizationId(owner.orgId);
  if (!organizationId) return { status: 'invalid_request' };
  if (!env.HYPERDRIVE) return { status: 'temporarily_unavailable' };

  let db: WorkerDb | undefined;
  let row: OrgBitbucketRuntimeLookupRow | undefined;
  try {
    db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
    const rows = await buildOrgBitbucketRuntimeLookupQuery(
      db,
      options.includeCachedRepositories
        ? {
            userId: owner.userId,
            organizationId,
            includeCachedRepositories: true,
            repositoryUuid: options.repositoryUuid,
          }
        : {
            userId: owner.userId,
            organizationId,
            includeCachedRepositories: false,
          }
    );
    row = rows[0] as OrgBitbucketRuntimeLookupRow | undefined;
  } catch {
    return { status: 'temporarily_unavailable' };
  }
  if (!db) return { status: 'temporarily_unavailable' };
  if (!row) return { status: 'not_connected' };

  const authorizationService = new BitbucketWorkspaceAccessTokenAuthorizationService(env, { db });
  const cachedRepositories = options.includeCachedRepositories
    ? {
        repositoryCount: row.repositoryCount ?? null,
        repository: row.repository,
        repositoriesSyncedAt: row.repositoriesSyncedAt ?? null,
      }
    : undefined;

  if (row.integrationType === BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE) {
    const candidate = toBitbucketWorkspaceAccessTokenAuthorizationCandidate({
      integrationId: row.integrationId,
      organizationId: row.organizationId,
      ownedByUserId: row.ownedByUserId,
      platform: row.platform,
      integrationType: row.integrationType,
      integrationStatus: row.integrationStatus,
      installationId: row.installationId,
      accountId: row.accountId,
      accountLogin: row.accountLogin,
      authInvalidAt: row.authInvalidAt,
      suspendedAt: row.suspendedAt,
      createdByUserId: row.createdByUserId,
      metadata: row.metadata,
      credential: row.workspaceCredential,
    });
    if (!candidate) return { status: 'reconnect_required' };
    const workspaceAuthorization = await authorizationService.getAuthorization({
      userId: owner.userId,
      orgId: organizationId,
      preloadedCandidate: candidate,
    });
    if (workspaceAuthorization.status !== 'available') {
      return { status: workspaceAuthorization.status };
    }
    return {
      status: 'available',
      authorization: { ...workspaceAuthorization, source: 'workspace_access_token' },
      authorizationService,
      cachedRepositories,
    };
  }

  const oauthAuthorizationService = new BitbucketAuthorizationService(env, ctx);
  const oauthAuthorization = await oauthAuthorizationService.authorizePreloadedRow(
    db,
    { userId: owner.userId, orgId: organizationId },
    toOAuthAuthorizationRow(row),
    options.oauthMinimumValidityMs
  );
  if (oauthAuthorization.status === 'workspace_selection_required') {
    return { status: 'reconnect_required' };
  }
  if (oauthAuthorization.status !== 'available') {
    return { status: oauthAuthorization.status };
  }
  return {
    status: 'available',
    authorization: { ...oauthAuthorization, source: 'oauth' },
    authorizationService,
    cachedRepositories,
  };
}

async function getRuntimeAuthorization(
  env: CloudflareEnv,
  owner: { userId: string; orgId?: string },
  dependencyOverrides: BitbucketRuntimeTokenResolverDependencies | undefined,
  options: RuntimeAuthorizationOptions,
  ctx?: SecretsExecutionContext
): Promise<RuntimeAuthorizationResolution> {
  if (!dependencyOverrides) {
    return getProductionRuntimeAuthorization(env, owner, options, ctx);
  }
  const runtimeDependencies = dependencies(env, dependencyOverrides, ctx);
  const authorizationResult = await getOverrideRuntimeAuthorization(
    owner,
    runtimeDependencies,
    options.oauthMinimumValidityMs
  );
  if (authorizationResult.status !== 'available') return authorizationResult;
  return {
    ...authorizationResult,
    authorizationService: runtimeDependencies.authorizationService,
  };
}

export async function listBitbucketRepositories(
  env: CloudflareEnv,
  owner: { userId: string; orgId?: string },
  dependencyOverrides?: BitbucketRuntimeTokenResolverDependencies,
  ctx?: SecretsExecutionContext
): Promise<BitbucketRepositoryListResult> {
  if (!owner.orgId) return { status: 'invalid_request' };
  const runtimeDependencies = dependencies(env, dependencyOverrides, ctx);
  const authorizationResult = await getRuntimeAuthorization(
    env,
    owner,
    dependencyOverrides,
    { includeCachedRepositories: false },
    ctx
  );
  if (authorizationResult.status !== 'available') return { status: authorizationResult.status };
  const authorization = authorizationResult.authorization;

  try {
    return {
      status: 'available',
      repositories: await runtimeDependencies.listRepositories({
        accessToken: authorization.token,
        workspace: authorization.workspace,
      }),
    };
  } catch (error) {
    if (error instanceof BitbucketApiError) {
      const failure = await classifyProviderError(
        error,
        authorization,
        authorizationResult.authorizationService
      );
      return toRepositoryListFailure(failure);
    }
    throw error;
  }
}

type BitbucketTokenFailure = Extract<GetBitbucketTokenResult, { success: false }>;

async function resolveBitbucketAuthorizedRepository(
  env: CloudflareEnv,
  params: GetBitbucketTokenParams,
  oauthMinimumValidityMs: number,
  dependencyOverrides?: BitbucketRuntimeTokenResolverDependencies,
  ctx?: SecretsExecutionContext
): Promise<
  | { success: true; authorization: RuntimeAuthorization; repository: BitbucketRepository }
  | BitbucketTokenFailure
> {
  if (!params.orgId) return { success: false, reason: 'invalid_request' };
  const workspaceUuid = normalizeBitbucketUuid(params.workspaceUuid);
  const repositoryUuid = normalizeBitbucketUuid(params.repositoryUuid);
  const parsedUrl = parseBitbucketCloneUrl(params.repositoryUrl);
  if (!workspaceUuid || !repositoryUuid || !parsedUrl.success) {
    return { success: false, reason: 'invalid_request' };
  }

  const runtimeDependencies = dependencies(env, dependencyOverrides, ctx);
  const authorizationResult = await getRuntimeAuthorization(
    env,
    { userId: params.userId, orgId: params.orgId },
    dependencyOverrides,
    {
      includeCachedRepositories: true,
      repositoryUuid,
      oauthMinimumValidityMs,
    },
    ctx
  );
  if (authorizationResult.status !== 'available') {
    return { success: false, reason: authorizationResult.status };
  }
  const authorization = authorizationResult.authorization;
  if (
    params.expectedIntegrationId !== undefined &&
    params.expectedIntegrationId !== authorization.integrationId
  ) {
    return { success: false, reason: 'integration_mismatch' };
  }
  if (
    authorization.workspace.uuid !== workspaceUuid ||
    authorization.workspace.slug !== parsedUrl.workspace
  ) {
    return { success: false, reason: 'workspace_mismatch' };
  }

  const cachedRepository = dependencyOverrides
    ? await runtimeDependencies.findCachedRepository({
        integrationId: authorization.integrationId,
        organizationId: params.orgId,
        workspace: authorization.workspace,
        repositoryUuid,
      })
    : resolveCachedBitbucketRepositoryFromRow(authorizationResult.cachedRepositories, {
        workspaceUuid,
        repositoryUuid,
      });
  if (cachedRepository.status !== 'available') {
    return { success: false, reason: cachedRepository.status };
  }
  const repository = cachedRepository.repository;
  if (
    repository.id !== repositoryUuid ||
    repository.workspaceUuid !== workspaceUuid ||
    repository.fullName !== parsedUrl.fullName
  ) {
    return { success: false, reason: 'repository_mismatch' };
  }
  return { success: true, authorization, repository };
}

export async function resolveBitbucketToken(
  env: CloudflareEnv,
  params: GetBitbucketTokenParams,
  dependencyOverrides?: BitbucketRuntimeTokenResolverDependencies,
  ctx?: SecretsExecutionContext
): Promise<GetBitbucketTokenResult> {
  const resolved = await resolveBitbucketAuthorizedRepository(
    env,
    params,
    BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS,
    dependencyOverrides,
    ctx
  );
  if (!resolved.success) return resolved;
  return { success: true, token: resolved.authorization.token };
}

export type BitbucketCapabilitySubject = {
  integrationId: string;
  workspaceUuid: string;
  workspaceSlug: string;
  repositoryUuid: string;
  repositoryFullName: string;
  token: string;
  oauthCredentialId?: string;
};

export async function resolveBitbucketCapabilitySubject(
  env: CloudflareEnv,
  params: GetBitbucketTokenParams,
  dependencyOverrides?: BitbucketRuntimeTokenResolverDependencies,
  ctx?: SecretsExecutionContext
): Promise<{ success: true; subject: BitbucketCapabilitySubject } | BitbucketTokenFailure> {
  const resolved = await resolveBitbucketAuthorizedRepository(
    env,
    params,
    BITBUCKET_API_MINIMUM_VALIDITY_MS,
    dependencyOverrides,
    ctx
  );
  if (!resolved.success) return resolved;
  const { authorization, repository } = resolved;
  return {
    success: true,
    subject: {
      integrationId: authorization.integrationId,
      workspaceUuid: authorization.workspace.uuid,
      workspaceSlug: authorization.workspace.slug,
      repositoryUuid: repository.id,
      repositoryFullName: repository.fullName,
      token: authorization.token,
      ...(authorization.source === 'oauth'
        ? { oauthCredentialId: authorization.credentialId }
        : {}),
    },
  };
}
