import 'server-only';

import {
  BITBUCKET_MAX_REPOSITORY_ITEMS,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INVALIDATION_REASONS,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_EFFECTIVE_SCOPES,
  BitbucketRepositoryListSchema,
  BitbucketWorkspaceAccessTokenCredentialRowSchema,
  getMissingBitbucketWorkspaceAccessTokenScopes,
  getUnexpectedBitbucketWorkspaceAccessTokenScopes,
  hasRequiredBitbucketWorkspaceAccessTokenScopes,
  hasUniqueBitbucketRepositoryIdentities,
  normalizeBitbucketUuid,
  parseBitbucketWorkspaceIdentity,
  toCachedBitbucketRepository,
  type BitbucketWorkspaceIdentity,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import {
  organization_memberships,
  platform_access_token_credentials,
  platform_integrations,
} from '@kilocode/db/schema';
import {
  fenceInstallationWorkGrants,
  removedWorkGrantRepositories,
} from '@kilocode/db/unattended-work-grants';
import { and, eq, exists, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS } from '@kilocode/app-shared/integrations-errors';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import {
  isPlatformIntegrationActive,
  isPlatformIntegrationHealthy,
  platformIntegrationHealthSql,
} from '@/lib/integrations/core/health';
import {
  BITBUCKET_WORKSPACE_DISCONNECTING_KEY,
  BitbucketWorkspaceAccessTokenMetadataSchema,
  hasBitbucketWorkspaceDisconnectingMetadata,
} from './metadata';
import { fetchBitbucketWorkspaceAccessTokenRepositoriesOutcome } from './token-service-client';
import type { ForgeBrowserSession } from './forge-token-mint';
import {
  BitbucketWorkspaceAccessTokenOrganizationAuthorizationError,
  lockBitbucketWorkspaceAccessTokenOrganization,
  requireBitbucketWorkspaceAccessTokenOrganizationManager,
  type BitbucketOrganizationManagerAuthority,
} from './workspace-access-token-organization-authorization';
import {
  belongsToBitbucketWorkspace as belongsToWorkspace,
  getCachedBitbucketRepositories,
  invalidateBitbucketRepositoryCache,
  parseCachedBitbucketRepositories,
  setCachedBitbucketRepositories,
  type BitbucketRepositoryCacheKey,
  type ParsedCachedBitbucketRepositories,
  type ParsedCachedBitbucketRepository,
} from './workspace-access-token-repository-cache-parse';
import {
  BITBUCKET_STATUS_REPOSITORY_PREVIEW_LIMIT,
  bitbucketRepositoryCountSql,
  bitbucketRepositoryPageSql,
  normalizeBitbucketRepositoryCursor,
  normalizeBitbucketRepositoryLimit,
} from './repository-cache-sql';

const InvalidationReasonSchema = z.enum(BITBUCKET_WORKSPACE_ACCESS_TOKEN_INVALIDATION_REASONS);

export const BitbucketWorkspaceAccessTokenRepositoryListResultSchema = z.discriminatedUnion(
  'status',
  [
    z
      .object({
        status: z.literal('available'),
        repositories: BitbucketRepositoryListSchema,
        syncedAt: z.iso.datetime(),
      })
      .strict(),
    BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.not_connected,
    BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.reconnect_required,
    BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.insufficient_permissions,
    BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.temporarily_unavailable,
    BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.invalid_request,
  ]
);

export type BitbucketWorkspaceAccessTokenRepositoryListResult = z.infer<
  typeof BitbucketWorkspaceAccessTokenRepositoryListResultSchema
>;

type ReadCachedRepositoriesInput = {
  organizationId: string;
  expectedIntegrationId?: string;
};

type RefreshRepositoriesInput = {
  organizationId: string;
  kiloUserId: string;
  expectedIntegrationId: string;
  authority: BitbucketOrganizationManagerAuthority;
  /** Present only when the call arrived through a UTS browser session. */
  mint?: ForgeBrowserSession;
};

type RefreshRepositoriesForMemberInput = {
  organizationId: string;
  kiloUserId: string;
  /** Present only when the call arrived through a UTS browser session. */
  mint?: ForgeBrowserSession;
};

type WorkspaceIdentity = BitbucketWorkspaceIdentity;

type RepositoryCacheMode = 'full' | 'preview' | 'metadata';

type LoadedRepositoryCacheView = {
  cache: ParsedCachedBitbucketRepositories | null;
  totalCount: number | null;
};

type RepositoryCacheStatus =
  | (ParsedCachedBitbucketRepositories & { totalCount: number })
  | {
      status: 'uninitialized';
      repositories: [];
      syncedAt: null;
      totalCount: 0;
    };

export type BitbucketCachedRepositoriesPageResult =
  | {
      status: 'available';
      repositories: ParsedCachedBitbucketRepository[];
      syncedAt: string;
      totalCount: number;
      nextCursor: number | null;
    }
  | {
      status:
        | 'not_connected'
        | 'workspace_selection_required'
        | 'reconnect_required'
        | 'insufficient_permissions'
        | 'temporarily_unavailable'
        | 'invalid_request';
    };

function resolveRepositoryCacheMode(
  includeRepositoriesPreview: boolean | undefined
): RepositoryCacheMode {
  if (includeRepositoriesPreview === true) return 'preview';
  if (includeRepositoriesPreview === false) return 'metadata';
  return 'full';
}

type ParsedIntegration = NonNullable<Awaited<ReturnType<typeof loadParsedIntegration>>>;
type RefreshableParsedIntegration = ParsedIntegration & {
  state: 'usable';
  workspaceIdentity: WorkspaceIdentity;
  credential: NonNullable<ParsedIntegration['credential']>;
};

export class BitbucketWorkspaceAccessTokenRepositoryCacheAuthorizationError extends Error {
  constructor() {
    super('The current user cannot refresh this organization integration');
    this.name = 'BitbucketWorkspaceAccessTokenRepositoryCacheAuthorizationError';
  }
}

function canonicalizeUuid(value: string): string | null {
  const canonical = value.toLowerCase();
  return value.trim() === value && z.uuid().safeParse(canonical).success ? canonical : null;
}

async function loadIntegration(
  organizationId: string,
  connection: DrizzleConnection,
  memberUserId?: string,
  options: {
    expectedIntegrationId?: string;
    expectedWorkspaceSlug?: string;
    includeRepositoryCount?: boolean;
  } = {}
) {
  // Mirror the parseIntegration cache gates: cache reads only require a matched
  // credential and matching expected identity, even for reconnect_required rows
  // that retain the last successful cache.
  const repositoryCountGates = [sql`${platform_access_token_credentials.id} is not null`];
  if (options.expectedWorkspaceSlug !== undefined) {
    repositoryCountGates.push(
      sql`lower(${platform_integrations.platform_account_login}) = ${options.expectedWorkspaceSlug}`
    );
  }
  if (options.expectedIntegrationId !== undefined) {
    repositoryCountGates.push(sql`${platform_integrations.id} = ${options.expectedIntegrationId}`);
  }
  const repositoryCount =
    options.includeRepositoryCount === false
      ? sql<number | null>`null`
      : sql<
          number | null
        >`case when ${sql.join(repositoryCountGates, sql` and `)} then (case when jsonb_typeof(${platform_integrations.repositories}) = 'array' then jsonb_array_length(${platform_integrations.repositories}) else null end) else null end`;
  const member = memberUserId
    ? exists(
        connection
          .select({ id: organization_memberships.id })
          .from(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, organizationId),
              eq(organization_memberships.kilo_user_id, memberUserId)
            )
          )
      )
    : sql<boolean>`false`;
  const [row] = await connection
    .select({
      integrationId: platform_integrations.id,
      integrationStatus: platform_integrations.integration_status,
      suspendedAt: platform_integrations.suspended_at,
      installationId: platform_integrations.platform_installation_id,
      workspaceUuid: platform_integrations.platform_account_id,
      workspaceSlug: platform_integrations.platform_account_login,
      metadata: platform_integrations.metadata,
      repositoryCount,
      repositoriesSyncedAt: platform_integrations.repositories_synced_at,
      authInvalidAt: platform_integrations.auth_invalid_at,
      authInvalidReason: platform_integrations.auth_invalid_reason,
      createdByUserId: platform_integrations.created_by_user_id,
      member,
      credential: platform_access_token_credentials,
    })
    .from(platform_integrations)
    .leftJoin(
      platform_access_token_credentials,
      eq(platform_access_token_credentials.platform_integration_id, platform_integrations.id)
    )
    .where(
      and(
        eq(platform_integrations.owned_by_organization_id, organizationId),
        isNull(platform_integrations.owned_by_user_id),
        eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
        eq(
          platform_integrations.integration_type,
          BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
        )
      )
    )
    .limit(1);
  return row ?? null;
}

type LoadedIntegration = NonNullable<Awaited<ReturnType<typeof loadIntegration>>>;

async function loadCachedParsedRepositories(
  row: LoadedIntegration,
  workspace: WorkspaceIdentity,
  organizationId: string,
  connection: DrizzleConnection
): Promise<ParsedCachedBitbucketRepositories | null> {
  const rawWorkspaceUuid = row.workspaceUuid;
  if (row.repositoriesSyncedAt === null || rawWorkspaceUuid === null) return null;
  if (row.repositoryCount !== null) {
    if (row.repositoryCount > BITBUCKET_MAX_REPOSITORY_ITEMS) return null;
    const syncedAt = new Date(row.repositoriesSyncedAt);
    if (Number.isFinite(syncedAt.getTime())) {
      const cacheKey: BitbucketRepositoryCacheKey = {
        integrationId: row.integrationId,
        workspaceUuid: workspace.uuid,
        workspaceSlug: workspace.slug,
        repositoriesSyncedAt: syncedAt.toISOString(),
        repositoryCount: row.repositoryCount,
      };
      const cached = getCachedBitbucketRepositories(cacheKey);
      if (cached) return cached;
    }
  }
  const [followUp] = await connection
    .select({
      repositories: platform_integrations.repositories,
      repositoriesSyncedAt: platform_integrations.repositories_synced_at,
    })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.id, row.integrationId),
        eq(platform_integrations.owned_by_organization_id, organizationId),
        isNull(platform_integrations.owned_by_user_id),
        eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
        eq(
          platform_integrations.integration_type,
          BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
        ),
        eq(platform_integrations.platform_account_id, rawWorkspaceUuid),
        eq(platform_integrations.platform_account_login, workspace.slug)
      )
    )
    .limit(1);
  if (followUp === undefined || followUp.repositoriesSyncedAt === null) return null;
  if (
    !Array.isArray(followUp.repositories) ||
    followUp.repositories.length > BITBUCKET_MAX_REPOSITORY_ITEMS
  ) {
    return null;
  }
  const followUpSyncedAt = new Date(followUp.repositoriesSyncedAt);
  if (!Number.isFinite(followUpSyncedAt.getTime())) {
    return parseCachedBitbucketRepositories(
      followUp.repositories,
      followUp.repositoriesSyncedAt,
      workspace
    );
  }
  const cacheKey: BitbucketRepositoryCacheKey = {
    integrationId: row.integrationId,
    workspaceUuid: workspace.uuid,
    workspaceSlug: workspace.slug,
    repositoriesSyncedAt: followUpSyncedAt.toISOString(),
    repositoryCount: followUp.repositories.length,
  };
  const cached = getCachedBitbucketRepositories(cacheKey);
  if (cached) return cached;
  const parsed = parseCachedBitbucketRepositories(
    followUp.repositories,
    followUp.repositoriesSyncedAt,
    workspace
  );
  if (parsed) setCachedBitbucketRepositories(cacheKey, parsed);
  return parsed;
}

function metadataRepositoryCacheView(row: LoadedIntegration): LoadedRepositoryCacheView {
  if (row.repositoriesSyncedAt === null || row.workspaceUuid === null) {
    return { cache: null, totalCount: row.repositoryCount };
  }
  const syncedAt = toIsoTimestamp(row.repositoriesSyncedAt);
  const count = row.repositoryCount;
  if (syncedAt === null || count === null || count < 0 || count > BITBUCKET_MAX_REPOSITORY_ITEMS) {
    return { cache: null, totalCount: count };
  }
  return {
    cache: { status: 'available', repositories: [], syncedAt },
    totalCount: count,
  };
}

async function loadPreviewCachedParsedRepositories(
  row: LoadedIntegration,
  workspace: WorkspaceIdentity,
  organizationId: string,
  connection: DrizzleConnection
): Promise<LoadedRepositoryCacheView> {
  const rawWorkspaceUuid = row.workspaceUuid;
  if (row.repositoriesSyncedAt === null || rawWorkspaceUuid === null) {
    return { cache: null, totalCount: row.repositoryCount };
  }
  if (row.repositoryCount !== null && row.repositoryCount > BITBUCKET_MAX_REPOSITORY_ITEMS) {
    return { cache: null, totalCount: row.repositoryCount };
  }
  const rowSyncedAt = toIsoTimestamp(row.repositoriesSyncedAt);
  if (row.repositoryCount !== null && rowSyncedAt !== null) {
    const cacheKey: BitbucketRepositoryCacheKey = {
      integrationId: row.integrationId,
      workspaceUuid: workspace.uuid,
      workspaceSlug: workspace.slug,
      repositoriesSyncedAt: rowSyncedAt,
      repositoryCount: row.repositoryCount,
    };
    const cached = getCachedBitbucketRepositories(cacheKey);
    if (cached) {
      return {
        cache: {
          ...cached,
          repositories: cached.repositories.slice(0, BITBUCKET_STATUS_REPOSITORY_PREVIEW_LIMIT),
        },
        totalCount: row.repositoryCount,
      };
    }
  }
  const [followUp] = await connection
    .select({
      repositories: bitbucketRepositoryPageSql(
        platform_integrations.repositories,
        0,
        BITBUCKET_STATUS_REPOSITORY_PREVIEW_LIMIT
      ),
      repositoriesSyncedAt: platform_integrations.repositories_synced_at,
      repositoryCount: bitbucketRepositoryCountSql(platform_integrations.repositories),
    })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.id, row.integrationId),
        eq(platform_integrations.owned_by_organization_id, organizationId),
        isNull(platform_integrations.owned_by_user_id),
        eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
        eq(
          platform_integrations.integration_type,
          BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
        ),
        eq(platform_integrations.platform_account_id, rawWorkspaceUuid),
        eq(platform_integrations.platform_account_login, workspace.slug)
      )
    )
    .limit(1);
  if (followUp === undefined || followUp.repositoriesSyncedAt === null) {
    return { cache: null, totalCount: null };
  }
  if (
    followUp.repositoryCount === null ||
    followUp.repositoryCount < 0 ||
    followUp.repositoryCount > BITBUCKET_MAX_REPOSITORY_ITEMS
  ) {
    return { cache: null, totalCount: followUp.repositoryCount };
  }
  const parsed = parseCachedBitbucketRepositories(
    followUp.repositories,
    followUp.repositoriesSyncedAt,
    workspace
  );
  if (!parsed) return { cache: null, totalCount: followUp.repositoryCount };
  // A preview slice is partial, so it is never inserted into the full-list LRU.
  return { cache: parsed, totalCount: followUp.repositoryCount };
}

function toIsoTimestamp(value: string | null): string | null {
  if (value === null) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

async function parseIntegration(
  row: LoadedIntegration,
  organizationId: string,
  connection: DrizzleConnection,
  options: {
    includeRepositoryCache?: boolean;
    repositoryCacheMode?: RepositoryCacheMode;
    expectedIntegrationId?: string;
    expectedWorkspaceSlug?: string;
  } = {}
) {
  const disconnecting = hasBitbucketWorkspaceDisconnectingMetadata(row.metadata);
  const metadata = BitbucketWorkspaceAccessTokenMetadataSchema.safeParse(row.metadata);
  const workspaceIdentity = parseBitbucketWorkspaceIdentity({
    uuid: row.workspaceUuid,
    slug: row.workspaceSlug,
  });
  const workspace =
    metadata.success && workspaceIdentity
      ? { ...workspaceIdentity, displayName: metadata.data.displayName }
      : null;
  const parsedCredential = BitbucketWorkspaceAccessTokenCredentialRowSchema.safeParse(
    row.credential
  );
  const credentialProfile =
    parsedCredential.success && parsedCredential.data.platform_integration_id === row.integrationId
      ? parsedCredential.data
      : null;
  const credential = credentialProfile
    ? { id: credentialProfile.id, version: credentialProfile.credential_version }
    : null;
  const hasValidCredentialEvidence =
    credential !== null &&
    credentialProfile !== null &&
    hasRequiredBitbucketWorkspaceAccessTokenScopes(credentialProfile.provider_scopes);
  const usable =
    !disconnecting &&
    workspace !== null &&
    row.installationId === null &&
    hasValidCredentialEvidence &&
    isPlatformIntegrationHealthy({
      integration_status: row.integrationStatus,
      suspended_at: row.suspendedAt,
      auth_invalid_at: row.authInvalidAt,
    });
  const expectedWorkspaceMatches =
    options.expectedWorkspaceSlug === undefined ||
    (typeof row.workspaceSlug === 'string' &&
      row.workspaceSlug.toLowerCase() === options.expectedWorkspaceSlug);
  const expectedIntegrationMatches =
    options.expectedIntegrationId === undefined ||
    row.integrationId === options.expectedIntegrationId;
  const cacheEligible =
    workspace !== null &&
    options.includeRepositoryCache !== false &&
    expectedWorkspaceMatches &&
    expectedIntegrationMatches &&
    credentialProfile !== null;
  const repositoryCacheMode = options.repositoryCacheMode ?? 'full';
  let cache: ParsedCachedBitbucketRepositories | null = null;
  let cacheTotalCount: number | null = null;
  if (cacheEligible && workspace !== null) {
    if (repositoryCacheMode === 'metadata') {
      ({ cache, totalCount: cacheTotalCount } = metadataRepositoryCacheView(row));
    } else if (repositoryCacheMode === 'preview') {
      ({ cache, totalCount: cacheTotalCount } = await loadPreviewCachedParsedRepositories(
        row,
        workspace,
        organizationId,
        connection
      ));
    } else {
      cache = await loadCachedParsedRepositories(row, workspace, organizationId, connection);
      cacheTotalCount = cache ? cache.repositories.length : row.repositoryCount;
    }
  }
  const rotatable =
    !disconnecting &&
    isPlatformIntegrationActive({
      integration_status: row.integrationStatus,
      suspended_at: row.suspendedAt,
    }) &&
    row.installationId === null &&
    workspaceIdentity !== null &&
    credential !== null &&
    credential.version < 2_147_483_647;

  return {
    row,
    workspaceIdentity,
    workspace,
    cache,
    cacheTotalCount,
    parsedMetadata: metadata.success ? metadata.data : null,
    credential,
    credentialProfile,
    state: usable ? ('usable' as const) : ('reconnect_required' as const),
    recoveryAction: usable
      ? null
      : rotatable
        ? ('replace_token' as const)
        : ('disconnect_and_connect' as const),
  };
}

async function loadParsedIntegration(
  organizationId: string,
  connection: DrizzleConnection = db,
  options?: {
    includeRepositoryCache?: boolean;
    repositoryCacheMode?: RepositoryCacheMode;
    expectedIntegrationId?: string;
    expectedWorkspaceSlug?: string;
  }
) {
  const row = await loadIntegration(organizationId, connection, undefined, {
    expectedIntegrationId: options?.expectedIntegrationId,
    expectedWorkspaceSlug: options?.expectedWorkspaceSlug,
    includeRepositoryCount: options?.includeRepositoryCache !== false,
  });
  return row ? parseIntegration(row, organizationId, connection, options) : null;
}

function isRefreshableIntegration(
  integration: ParsedIntegration
): integration is RefreshableParsedIntegration {
  return (
    integration.state === 'usable' &&
    Boolean(integration.workspaceIdentity) &&
    Boolean(integration.credential)
  );
}

function notConnectedStatus() {
  return {
    status: 'not_connected' as const,
    recoveryAction: null,
    method: BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
    integrationId: null,
    integrationStatus: null,
    workspace: null,
    invalidatedAt: null,
    invalidationReason: null,
    lastValidatedAt: null,
    unexpectedScopes: [],
    repositoryCache: {
      status: 'uninitialized' as const,
      repositories: [],
      syncedAt: null,
      totalCount: 0,
    },
  };
}

function repositoryCacheStatusForIntegration(
  integration: ParsedIntegration
): RepositoryCacheStatus {
  if (!integration.cache) {
    return {
      status: 'uninitialized',
      repositories: [],
      syncedAt: null,
      totalCount: 0,
    };
  }
  return {
    ...integration.cache,
    totalCount: integration.cacheTotalCount ?? integration.cache.repositories.length,
  };
}

export async function getBitbucketWorkspaceAccessTokenStatus(
  organizationId: string,
  options: { includeRepositoriesPreview?: boolean } = {}
) {
  const canonicalOrganizationId = canonicalizeUuid(organizationId);
  if (!canonicalOrganizationId) return notConnectedStatus();
  const integration = await loadParsedIntegration(canonicalOrganizationId, db, {
    repositoryCacheMode: resolveRepositoryCacheMode(options.includeRepositoriesPreview),
  });
  if (!integration) return notConnectedStatus();

  const invalidationReason = InvalidationReasonSchema.safeParse(integration.row.authInvalidReason);
  const statusDetails = {
    method: BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
    integrationId: integration.row.integrationId,
    integrationStatus: integration.row.integrationStatus,
    workspace: integration.workspace,
    invalidatedAt: toIsoTimestamp(integration.row.authInvalidAt),
    invalidationReason: invalidationReason.success ? invalidationReason.data : null,
    lastValidatedAt: toIsoTimestamp(integration.credentialProfile?.last_validated_at ?? null),
    unexpectedScopes: getUnexpectedBitbucketWorkspaceAccessTokenScopes(
      integration.credentialProfile?.provider_scopes ?? []
    ),
    repositoryCache: repositoryCacheStatusForIntegration(integration),
  };
  if (integration.state === 'usable') {
    return { status: 'connected' as const, recoveryAction: null, ...statusDetails };
  }
  return {
    status: 'reconnect_required' as const,
    recoveryAction: integration.recoveryAction,
    ...statusDetails,
  };
}

export async function listCachedBitbucketWorkspaceAccessTokenRepositories(input: {
  organizationId: string;
  cursor?: number;
  limit?: number;
}): Promise<BitbucketCachedRepositoriesPageResult> {
  const canonicalOrganizationId = canonicalizeUuid(input.organizationId);
  if (!canonicalOrganizationId) return { status: 'invalid_request' };
  const cursor = normalizeBitbucketRepositoryCursor(input.cursor);
  const limit = normalizeBitbucketRepositoryLimit(input.limit);

  const row = await loadIntegration(canonicalOrganizationId, db);
  if (!row) return { status: 'not_connected' };
  const integration = await parseIntegration(row, canonicalOrganizationId, db, {
    includeRepositoryCache: false,
  });
  const workspace = integration.workspace;
  const rawWorkspaceUuid = integration.row.workspaceUuid;
  if (!workspace || !integration.credentialProfile || rawWorkspaceUuid === null) {
    return { status: 'reconnect_required' };
  }

  const count = integration.row.repositoryCount;
  const syncedAt = toIsoTimestamp(integration.row.repositoriesSyncedAt ?? null);
  if (count === null || count < 0 || count > BITBUCKET_MAX_REPOSITORY_ITEMS || syncedAt === null) {
    return { status: 'temporarily_unavailable' };
  }

  const cached = getCachedBitbucketRepositories({
    integrationId: integration.row.integrationId,
    workspaceUuid: workspace.uuid,
    workspaceSlug: workspace.slug,
    repositoriesSyncedAt: syncedAt,
    repositoryCount: count,
  });
  if (cached) {
    const page = cached.repositories.slice(cursor, cursor + limit);
    return {
      status: 'available',
      repositories: page,
      syncedAt: cached.syncedAt,
      totalCount: count,
      nextCursor: cursor + page.length < count ? cursor + page.length : null,
    };
  }

  const [pageRow] = await db
    .select({
      repositories: bitbucketRepositoryPageSql(platform_integrations.repositories, cursor, limit),
      repositoriesSyncedAt: platform_integrations.repositories_synced_at,
      repositoryCount: bitbucketRepositoryCountSql(platform_integrations.repositories),
    })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.id, integration.row.integrationId),
        eq(platform_integrations.owned_by_organization_id, canonicalOrganizationId),
        isNull(platform_integrations.owned_by_user_id),
        eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
        eq(
          platform_integrations.integration_type,
          BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
        ),
        eq(platform_integrations.platform_account_id, rawWorkspaceUuid),
        eq(platform_integrations.platform_account_login, workspace.slug)
      )
    )
    .limit(1);
  if (
    pageRow === undefined ||
    pageRow.repositoryCount === null ||
    pageRow.repositoryCount < 0 ||
    pageRow.repositoryCount > BITBUCKET_MAX_REPOSITORY_ITEMS ||
    pageRow.repositoriesSyncedAt === null
  ) {
    return { status: 'temporarily_unavailable' };
  }
  const parsed = parseCachedBitbucketRepositories(
    pageRow.repositories,
    pageRow.repositoriesSyncedAt,
    workspace
  );
  if (!parsed) return { status: 'temporarily_unavailable' };
  const totalCount = pageRow.repositoryCount;
  return {
    status: 'available',
    repositories: parsed.repositories,
    syncedAt: parsed.syncedAt,
    totalCount,
    nextCursor:
      cursor + parsed.repositories.length < totalCount ? cursor + parsed.repositories.length : null,
  };
}

export async function readCachedBitbucketWorkspaceAccessTokenRepositories({
  organizationId,
  expectedIntegrationId,
}: ReadCachedRepositoriesInput): Promise<BitbucketWorkspaceAccessTokenRepositoryListResult> {
  const canonicalOrganizationId = canonicalizeUuid(organizationId);
  const canonicalExpectedIntegrationId = expectedIntegrationId
    ? (canonicalizeUuid(expectedIntegrationId) ?? undefined)
    : undefined;
  if (!canonicalOrganizationId || (expectedIntegrationId && !canonicalExpectedIntegrationId)) {
    return { status: 'invalid_request' };
  }

  const integration = await loadParsedIntegration(canonicalOrganizationId, db, {
    expectedIntegrationId: canonicalExpectedIntegrationId,
  });
  if (!integration) return { status: 'not_connected' };
  if (
    canonicalExpectedIntegrationId &&
    integration.row.integrationId !== canonicalExpectedIntegrationId
  ) {
    return { status: 'invalid_request' };
  }
  if (integration.state === 'reconnect_required') {
    return { status: 'reconnect_required' };
  }
  return integration.cache ?? { status: 'temporarily_unavailable' };
}

export type BitbucketWorkspaceGrantSnapshotRow = {
  metadata: unknown;
  parsedMetadata: {
    workflowGrantId?: string;
    workflowGrantSubjectId?: string | null;
  } | null;
  createdByUserId: string | null;
  member: boolean;
  integrationEligible: boolean;
};

export type BitbucketWorkspaceAuthorizationSnapshot =
  | {
      status: 'not_connected';
      integrationId: null;
      workspace: null;
      repositories: null;
      grantRow: null;
    }
  | {
      status: 'reconnect_required';
      integrationId: string;
      workspace: WorkspaceIdentity | null;
      repositories: null;
      grantRow: BitbucketWorkspaceGrantSnapshotRow;
    }
  | {
      status: 'connected';
      integrationId: string;
      workspace: WorkspaceIdentity;
      repositories: BitbucketWorkspaceAccessTokenRepositoryListResult | null;
      grantRow: BitbucketWorkspaceGrantSnapshotRow;
    };

function notConnectedSnapshot(): BitbucketWorkspaceAuthorizationSnapshot {
  return {
    status: 'not_connected',
    integrationId: null,
    workspace: null,
    repositories: null,
    grantRow: null,
  };
}

export async function loadBitbucketWorkspaceAuthorizationSnapshot(input: {
  organizationId: string;
  userId: string;
  expectedWorkspaceSlug?: string;
}): Promise<BitbucketWorkspaceAuthorizationSnapshot> {
  const canonicalOrganizationId = canonicalizeUuid(input.organizationId);
  if (!canonicalOrganizationId) return notConnectedSnapshot();

  const expectedSlug = input.expectedWorkspaceSlug?.toLowerCase();
  const row = await loadIntegration(canonicalOrganizationId, db, input.userId, {
    expectedWorkspaceSlug: expectedSlug,
  });
  if (!row) return notConnectedSnapshot();

  const includeRepositoryCache =
    expectedSlug === undefined ||
    (typeof row.workspaceSlug === 'string' && row.workspaceSlug.toLowerCase() === expectedSlug);
  const integration = await parseIntegration(row, canonicalOrganizationId, db, {
    includeRepositoryCache,
    expectedWorkspaceSlug: expectedSlug,
  });
  const workspace = integration.workspace
    ? { uuid: integration.workspace.uuid, slug: integration.workspace.slug }
    : integration.workspaceIdentity;
  const grantRow: BitbucketWorkspaceGrantSnapshotRow = {
    metadata: integration.row.metadata,
    parsedMetadata: integration.parsedMetadata,
    createdByUserId: integration.row.createdByUserId,
    member: integration.row.member === true,
    integrationEligible: isPlatformIntegrationHealthy({
      integration_status: integration.row.integrationStatus,
      suspended_at: integration.row.suspendedAt,
      auth_invalid_at: integration.row.authInvalidAt,
    }),
  };

  if (integration.state !== 'usable' || !workspace) {
    return {
      status: 'reconnect_required',
      integrationId: integration.row.integrationId,
      workspace,
      repositories: null,
      grantRow,
    };
  }

  const repositories = includeRepositoryCache
    ? (integration.cache ?? { status: 'temporarily_unavailable' as const })
    : null;
  return {
    status: 'connected',
    integrationId: integration.row.integrationId,
    workspace,
    repositories,
    grantRow,
  };
}

export async function getBitbucketCodeReviewerReadiness(
  organizationId: string,
  connection: DrizzleConnection = db
) {
  const canonicalOrganizationId = canonicalizeUuid(organizationId);
  const repositoryCache = {
    status: 'uninitialized' as const,
    repositories: [],
    syncedAt: null,
  };
  if (!canonicalOrganizationId) {
    return {
      connected: false,
      ready: false,
      integrationId: null,
      workspace: null,
      missingRequiredScopes: [...BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_EFFECTIVE_SCOPES],
      repositoryCache,
    };
  }

  const integration = await loadParsedIntegration(canonicalOrganizationId, connection);
  if (!integration) {
    return {
      connected: false,
      ready: false,
      integrationId: null,
      workspace: null,
      missingRequiredScopes: [...BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_EFFECTIVE_SCOPES],
      repositoryCache,
    };
  }

  const missingRequiredScopes = getMissingBitbucketWorkspaceAccessTokenScopes(
    integration.credentialProfile?.provider_scopes ?? []
  );
  const connected = integration.state === 'usable' && integration.workspace !== null;
  const cache = integration.cache ?? repositoryCache;
  return {
    connected,
    ready:
      connected &&
      hasRequiredBitbucketWorkspaceAccessTokenScopes(
        integration.credentialProfile?.provider_scopes ?? []
      ) &&
      cache.status === 'available',
    integrationId: integration.row.integrationId,
    workspace: integration.workspace,
    missingRequiredScopes,
    repositoryCache: cache,
  };
}

async function isObservedCredentialGenerationCurrent(
  tx: DrizzleTransaction,
  organizationId: string,
  observed: { integrationId: string; credentialId: string; credentialVersion: number }
): Promise<boolean> {
  const [current] = await tx
    .select({
      integrationId: platform_integrations.id,
      credentialId: platform_access_token_credentials.id,
      credentialVersion: platform_access_token_credentials.credential_version,
    })
    .from(platform_integrations)
    .innerJoin(
      platform_access_token_credentials,
      eq(platform_access_token_credentials.platform_integration_id, platform_integrations.id)
    )
    .where(
      and(
        eq(platform_integrations.owned_by_organization_id, organizationId),
        isNull(platform_integrations.owned_by_user_id),
        eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
        eq(
          platform_integrations.integration_type,
          BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
        ),
        sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_DISCONNECTING_KEY})`
      )
    );
  return (
    current?.integrationId === observed.integrationId &&
    current.credentialId === observed.credentialId &&
    current.credentialVersion === observed.credentialVersion
  );
}

export async function refreshBitbucketWorkspaceAccessTokenRepositories(
  input: RefreshRepositoriesInput
): Promise<BitbucketWorkspaceAccessTokenRepositoryListResult> {
  return refreshRepositories({ ...input, organizationManagerAuthority: input.authority });
}

export async function refreshBitbucketWorkspaceAccessTokenRepositoriesForMember(
  input: RefreshRepositoriesForMemberInput
): Promise<BitbucketWorkspaceAccessTokenRepositoryListResult> {
  return refreshRepositories({
    ...input,
    expectedIntegrationId: null,
    organizationManagerAuthority: null,
  });
}

async function refreshRepositories({
  organizationId: rawOrganizationId,
  kiloUserId,
  expectedIntegrationId,
  organizationManagerAuthority,
  mint,
}: {
  organizationId: string;
  kiloUserId: string;
  /** Null for the member read path, which does not pin a specific integration. */
  expectedIntegrationId: string | null;
  /** Null for the member read path, which needs no manager role. */
  organizationManagerAuthority: BitbucketOrganizationManagerAuthority | null;
  mint?: ForgeBrowserSession;
}): Promise<BitbucketWorkspaceAccessTokenRepositoryListResult> {
  const organizationId = canonicalizeUuid(rawOrganizationId);
  const canonicalExpectedIntegrationId =
    expectedIntegrationId === null ? null : canonicalizeUuid(expectedIntegrationId);
  if (!organizationId || (expectedIntegrationId !== null && !canonicalExpectedIntegrationId)) {
    return { status: 'invalid_request' };
  }

  const integration = await loadParsedIntegration(organizationId, db, {
    includeRepositoryCache: false,
  });
  if (!integration) return { status: 'not_connected' };
  if (
    canonicalExpectedIntegrationId !== null &&
    integration.row.integrationId !== canonicalExpectedIntegrationId
  ) {
    return { status: 'invalid_request' };
  }
  if (!isRefreshableIntegration(integration)) {
    return { status: 'reconnect_required' };
  }
  const workspaceIdentity = integration.workspaceIdentity;
  const credential = integration.credential;
  const rawWorkspaceUuid = integration.row.workspaceUuid;
  const rawWorkspaceSlug = integration.row.workspaceSlug;
  if (rawWorkspaceUuid === null || rawWorkspaceSlug === null) {
    return { status: 'reconnect_required' };
  }
  // A caller with no browser context keeps today's two-argument call shape.
  const providerOutcome =
    mint === undefined
      ? await fetchBitbucketWorkspaceAccessTokenRepositoriesOutcome(kiloUserId, organizationId)
      : await fetchBitbucketWorkspaceAccessTokenRepositoriesOutcome(
          kiloUserId,
          organizationId,
          mint
        );
  // A real refusal (the UTS mint, or an HTTP 400/401/403) is the request's answer: reconciling
  // against a newer credential generation must not turn it into a cached success. A 200 body
  // that reports not_connected/invalid_request is the provider's state and reconciles as before.
  if (
    providerOutcome.refusal &&
    (providerOutcome.result.status === 'not_connected' ||
      providerOutcome.result.status === 'invalid_request')
  ) {
    return providerOutcome.result;
  }
  const providerResult = providerOutcome.result;
  const stillCurrent = await db.transaction(async tx => {
    await lockBitbucketWorkspaceAccessTokenOrganization(tx, organizationId);
    return isObservedCredentialGenerationCurrent(tx, organizationId, {
      integrationId: integration.row.integrationId,
      credentialId: credential.id,
      credentialVersion: credential.version,
    });
  });
  if (!stillCurrent) {
    return readCachedBitbucketWorkspaceAccessTokenRepositories({
      organizationId,
    });
  }
  if (providerResult.status !== 'available') return providerResult;
  if (
    providerResult.repositories.some(
      repository =>
        normalizeBitbucketUuid(repository.workspaceUuid) !== workspaceIdentity.uuid ||
        !belongsToWorkspace(repository.fullName, workspaceIdentity.slug)
    ) ||
    !hasUniqueBitbucketRepositoryIdentities(providerResult.repositories)
  ) {
    return { status: 'invalid_request' };
  }

  const repositories = providerResult.repositories.map(toCachedBitbucketRepository);
  const previousSyncedAtMs = integration.row.repositoriesSyncedAt
    ? new Date(integration.row.repositoriesSyncedAt).getTime()
    : 0;
  const syncedAt = new Date(
    Math.max(Date.now(), Number.isFinite(previousSyncedAtMs) ? previousSyncedAtMs + 1 : 0)
  ).toISOString();
  const previousCacheCondition = integration.row.repositoriesSyncedAt
    ? eq(platform_integrations.repositories_synced_at, integration.row.repositoriesSyncedAt)
    : isNull(platform_integrations.repositories_synced_at);

  let updated: boolean;
  try {
    updated = await db.transaction(async tx => {
      if (organizationManagerAuthority) {
        await requireBitbucketWorkspaceAccessTokenOrganizationManager(
          tx,
          organizationId,
          kiloUserId,
          organizationManagerAuthority
        );
      }
      await lockBitbucketWorkspaceAccessTokenOrganization(tx, organizationId);
      const currentCredential = tx
        .select({ id: platform_access_token_credentials.id })
        .from(platform_access_token_credentials)
        .where(
          and(
            eq(platform_access_token_credentials.id, credential.id),
            eq(
              platform_access_token_credentials.platform_integration_id,
              integration.row.integrationId
            ),
            eq(platform_access_token_credentials.credential_version, credential.version)
          )
        );
      const updatePredicate = and(
        eq(platform_integrations.id, integration.row.integrationId),
        eq(platform_integrations.owned_by_organization_id, organizationId),
        isNull(platform_integrations.owned_by_user_id),
        eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM),
        eq(
          platform_integrations.integration_type,
          BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE
        ),
        platformIntegrationHealthSql(),
        sql`NOT (COALESCE(${platform_integrations.metadata}, '{}'::jsonb) ? ${BITBUCKET_WORKSPACE_DISCONNECTING_KEY})`,
        isNull(platform_integrations.platform_installation_id),
        eq(platform_integrations.platform_account_id, rawWorkspaceUuid),
        eq(platform_integrations.platform_account_login, rawWorkspaceSlug),
        previousCacheCondition,
        exists(currentCredential)
      );
      const [previous] = await tx
        .select({ repositories: platform_integrations.repositories })
        .from(platform_integrations)
        .where(updatePredicate)
        .limit(1);
      if (!previous) return false;
      const [updatedRow] = await tx
        .update(platform_integrations)
        .set({
          repositories,
          repositories_synced_at: syncedAt,
          updated_at: syncedAt,
        })
        .where(updatePredicate)
        .returning({ id: platform_integrations.id });
      if (updatedRow) {
        await fenceInstallationWorkGrants(
          tx,
          [updatedRow.id],
          removedWorkGrantRepositories(previous.repositories, repositories)
        );
      }
      return Boolean(updatedRow);
    });
  } catch (error) {
    if (error instanceof BitbucketWorkspaceAccessTokenOrganizationAuthorizationError) {
      if (error.code === 'credential_conflict') return { status: 'temporarily_unavailable' };
      throw new BitbucketWorkspaceAccessTokenRepositoryCacheAuthorizationError();
    }
    throw error;
  }

  if (!updated) {
    return readCachedBitbucketWorkspaceAccessTokenRepositories({
      organizationId,
    });
  }
  invalidateBitbucketRepositoryCache(integration.row.integrationId);
  return { ...providerResult, syncedAt };
}
