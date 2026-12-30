import 'server-only';

import { TRPCError } from '@trpc/server';
import { and, eq, exists, isNull, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';
import type { Owner } from '@/lib/integrations/core/types';
import {
  scheduleBitbucketRepositoryCachePrime,
  listBitbucketRepositories,
} from './repository-cache';
import { BitbucketIntegrationMetadataSchema, type BitbucketWorkspace } from './metadata';
import type { ForgeBrowserSession } from './forge-token-mint';
import { platform_integrations, platform_oauth_credentials } from '@kilocode/db/schema';
import {
  BITBUCKET_MAX_REPOSITORY_ITEMS,
  BitbucketCachedRepositoryListResultSchema,
  parseCachedBitbucketRepositories,
  type ParsedCachedBitbucketRepository,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import {
  BITBUCKET_STATUS_REPOSITORY_PREVIEW_LIMIT,
  bitbucketRepositoryCountSql,
  bitbucketRepositoryPageSql,
  normalizeBitbucketRepositoryCursor,
  normalizeBitbucketRepositoryLimit,
} from './repository-cache-sql';

function ownerCondition(owner: Owner) {
  return owner.type === 'user'
    ? and(
        eq(platform_integrations.owned_by_user_id, owner.id),
        isNull(platform_integrations.owned_by_organization_id)
      )
    : eq(platform_integrations.owned_by_organization_id, owner.id);
}

function oauthIntegrationCondition(owner: Owner, integrationId?: string) {
  const conditions = [
    ownerCondition(owner),
    eq(platform_integrations.platform, PLATFORM.BITBUCKET),
    eq(platform_integrations.integration_type, 'oauth'),
  ];
  if (integrationId) {
    conditions.push(eq(platform_integrations.id, integrationId));
  }
  return and(...conditions);
}

type OAuthRepositoryReadMode =
  | { mode: 'full' }
  | { mode: 'metadata' }
  | { mode: 'preview' }
  | { mode: 'page'; cursor: number; limit: number };

export type BitbucketOAuthCachedRepositoriesPageResult =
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

function emptyRepositoryCache() {
  return {
    status: 'uninitialized' as const,
    repositories: [],
    syncedAt: null,
    totalCount: 0,
  };
}

function readCachedRepositories(
  value: unknown,
  syncedAt: string | null,
  workspace: BitbucketWorkspace
) {
  const parsed = parseCachedBitbucketRepositories(value, syncedAt, workspace);
  if (!parsed) return emptyRepositoryCache();
  return { ...parsed, totalCount: parsed.repositories.length };
}

function resolveOAuthRepositoryCacheMode(
  includeRepositoriesPreview: boolean | undefined
): 'full' | 'metadata' | 'preview' {
  if (includeRepositoriesPreview === true) return 'preview';
  if (includeRepositoriesPreview === false) return 'metadata';
  return 'full';
}

function readRepositoryCacheForMode(
  row: NonNullable<Awaited<ReturnType<typeof findBitbucketOAuthIntegration>>>,
  workspace: BitbucketWorkspace,
  mode: 'full' | 'metadata' | 'preview'
) {
  if (mode === 'full') {
    return readCachedRepositories(row.repositories, row.repositoriesSyncedAt, workspace);
  }
  const syncedAtValue = row.repositoriesSyncedAt;
  if (syncedAtValue === null) return emptyRepositoryCache();
  const syncedAt = new Date(syncedAtValue);
  if (!Number.isFinite(syncedAt.getTime())) return emptyRepositoryCache();
  const count = row.repositoryCount;
  if (
    count === null ||
    count === undefined ||
    count < 0 ||
    count > BITBUCKET_MAX_REPOSITORY_ITEMS
  ) {
    return emptyRepositoryCache();
  }
  if (mode === 'metadata') {
    return {
      status: 'available' as const,
      repositories: [],
      syncedAt: syncedAt.toISOString(),
      totalCount: count,
    };
  }
  const parsed = parseCachedBitbucketRepositories(row.repositories, syncedAtValue, workspace);
  if (!parsed) return emptyRepositoryCache();
  return { ...parsed, totalCount: count };
}

function projectWorkspace(workspace: BitbucketWorkspace) {
  return {
    uuid: workspace.uuid,
    slug: workspace.slug,
    displayName: workspace.name,
  };
}

async function findBitbucketOAuthIntegration(
  owner: Owner,
  readMode: OAuthRepositoryReadMode = { mode: 'full' }
) {
  const repositories =
    readMode.mode === 'full'
      ? platform_integrations.repositories
      : readMode.mode === 'preview'
        ? bitbucketRepositoryPageSql(
            platform_integrations.repositories,
            0,
            BITBUCKET_STATUS_REPOSITORY_PREVIEW_LIMIT
          )
        : readMode.mode === 'page'
          ? bitbucketRepositoryPageSql(
              platform_integrations.repositories,
              readMode.cursor,
              readMode.limit
            )
          : sql<null>`null`;
  const repositoryCount =
    readMode.mode === 'full'
      ? sql<null>`null`
      : bitbucketRepositoryCountSql(platform_integrations.repositories);
  const [row] = await db
    .select({
      integrationId: platform_integrations.id,
      integrationStatus: platform_integrations.integration_status,
      metadata: platform_integrations.metadata,
      ...(readMode.mode === 'metadata' ? {} : { repositories }),
      ...(readMode.mode === 'full' ? {} : { repositoryCount }),
      repositoriesSyncedAt: platform_integrations.repositories_synced_at,
      nickname: platform_oauth_credentials.provider_subject_login,
      authorizedByUserId: platform_oauth_credentials.authorized_by_user_id,
      revokedAt: platform_oauth_credentials.revoked_at,
      credentialId: platform_oauth_credentials.id,
    })
    .from(platform_integrations)
    .leftJoin(
      platform_oauth_credentials,
      eq(platform_oauth_credentials.platform_integration_id, platform_integrations.id)
    )
    .where(oauthIntegrationCondition(owner))
    .limit(1);
  if (!row) return null;
  return {
    ...row,
    repositories: 'repositories' in row ? row.repositories : null,
    repositoryCount: 'repositoryCount' in row ? row.repositoryCount : null,
  };
}

export async function getBitbucketOAuthIntegrationStatus(
  owner: Owner,
  canManage: boolean,
  kiloUserId: string,
  options: { includeRepositoriesPreview?: boolean } = {}
) {
  const repositoryCacheMode = resolveOAuthRepositoryCacheMode(options.includeRepositoriesPreview);
  const row = await findBitbucketOAuthIntegration(owner, { mode: repositoryCacheMode });
  if (!row) return null;

  const base = {
    method: 'oauth' as const,
    integrationId: row.integrationId,
    integrationStatus: row.integrationStatus,
    invalidatedAt: null,
    invalidationReason: null,
    expiresAt: null,
    lastValidatedAt: null,
    repositoryCache: emptyRepositoryCache(),
    canManage,
  };

  const metadata = BitbucketIntegrationMetadataSchema.safeParse(row.metadata);
  const authorizingNickname = row.nickname ?? null;
  if (!row.credentialId || !row.nickname || row.revokedAt || !metadata.success) {
    return {
      ...base,
      status: 'reconnect_required' as const,
      recoveryAction: 'disconnect_and_connect' as const,
      workspace: null,
      authorizingNickname,
    };
  }

  if (
    row.integrationStatus === INTEGRATION_STATUS.PENDING &&
    metadata.data.state === 'workspace_selection_required'
  ) {
    const canSelectWorkspace =
      canManage && row.authorizedByUserId !== null && row.authorizedByUserId === kiloUserId;
    return {
      ...base,
      status: 'workspace_selection_required' as const,
      recoveryAction: null,
      workspace: null,
      authorizingNickname: canSelectWorkspace ? authorizingNickname : null,
      availableWorkspaces: canSelectWorkspace ? metadata.data.availableWorkspaces : [],
      canSelectWorkspace,
    };
  }

  if (row.integrationStatus === INTEGRATION_STATUS.ACTIVE && metadata.data.state === 'active') {
    return {
      ...base,
      status: 'connected' as const,
      recoveryAction: null,
      workspace: projectWorkspace(metadata.data.workspace),
      authorizingNickname,
      repositoryCache: readRepositoryCacheForMode(
        row,
        metadata.data.workspace,
        repositoryCacheMode
      ),
    };
  }

  return {
    ...base,
    status: 'reconnect_required' as const,
    recoveryAction: 'disconnect_and_connect' as const,
    workspace: null,
    authorizingNickname,
  };
}

export async function listCachedBitbucketOAuthRepositories(input: {
  owner: Owner;
  cursor?: number;
  limit?: number;
}): Promise<BitbucketOAuthCachedRepositoriesPageResult> {
  const cursor = normalizeBitbucketRepositoryCursor(input.cursor);
  const limit = normalizeBitbucketRepositoryLimit(input.limit);
  const row = await findBitbucketOAuthIntegration(input.owner, {
    mode: 'page',
    cursor,
    limit,
  });
  if (!row) return { status: 'not_connected' };

  const metadata = BitbucketIntegrationMetadataSchema.safeParse(row.metadata);
  if (!row.credentialId || !row.nickname || row.revokedAt || !metadata.success) {
    return { status: 'reconnect_required' };
  }
  if (
    row.integrationStatus === INTEGRATION_STATUS.PENDING &&
    metadata.data.state === 'workspace_selection_required'
  ) {
    return { status: 'workspace_selection_required' };
  }
  if (row.integrationStatus !== INTEGRATION_STATUS.ACTIVE || metadata.data.state !== 'active') {
    return { status: 'reconnect_required' };
  }

  const count = row.repositoryCount;
  if (
    count === null ||
    count === undefined ||
    count < 0 ||
    count > BITBUCKET_MAX_REPOSITORY_ITEMS ||
    row.repositoriesSyncedAt === null
  ) {
    return { status: 'temporarily_unavailable' };
  }
  const parsed = parseCachedBitbucketRepositories(
    row.repositories,
    row.repositoriesSyncedAt,
    metadata.data.workspace
  );
  if (!parsed) return { status: 'temporarily_unavailable' };
  return {
    status: 'available',
    repositories: parsed.repositories,
    syncedAt: parsed.syncedAt,
    totalCount: count,
    nextCursor:
      cursor + parsed.repositories.length < count ? cursor + parsed.repositories.length : null,
  };
}

export async function selectBitbucketOAuthWorkspace(input: {
  owner: Owner;
  kiloUserId: string;
  workspaceUuid: string;
  workspaceSlug: string;
  /** The triggering request's browser authority; present only when that request used UTS. */
  mint?: ForgeBrowserSession;
}) {
  const row = await findBitbucketOAuthIntegration(input.owner, { mode: 'metadata' });
  if (!row || row.integrationStatus !== INTEGRATION_STATUS.PENDING || row.revokedAt) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Reconnect Bitbucket first' });
  }
  if (row.authorizedByUserId === null || row.authorizedByUserId !== input.kiloUserId) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Only the user who authorized Bitbucket can select a workspace',
    });
  }

  const metadata = BitbucketIntegrationMetadataSchema.safeParse(row.metadata);
  if (!metadata.success || metadata.data.state !== 'workspace_selection_required') {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Reconnect Bitbucket first' });
  }
  const selectedWorkspace = metadata.data.availableWorkspaces.find(
    workspace => workspace.uuid === input.workspaceUuid && workspace.slug === input.workspaceSlug
  );
  if (!selectedWorkspace) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Select an available workspace' });
  }

  const activeMetadata = BitbucketIntegrationMetadataSchema.parse({
    state: 'active',
    workspace: selectedWorkspace,
  });
  const [updated] = await db
    .update(platform_integrations)
    .set({
      platform_installation_id: selectedWorkspace.uuid,
      platform_account_id: selectedWorkspace.uuid,
      platform_account_login: selectedWorkspace.slug,
      integration_status: INTEGRATION_STATUS.ACTIVE,
      metadata: activeMetadata,
      updated_at: new Date().toISOString(),
    })
    .where(
      and(
        eq(platform_integrations.id, row.integrationId),
        oauthIntegrationCondition(input.owner),
        eq(platform_integrations.integration_status, INTEGRATION_STATUS.PENDING),
        exists(
          db
            .select({ id: platform_oauth_credentials.id })
            .from(platform_oauth_credentials)
            .where(
              and(
                eq(platform_oauth_credentials.platform_integration_id, platform_integrations.id),
                eq(platform_oauth_credentials.authorized_by_user_id, input.kiloUserId),
                isNull(platform_oauth_credentials.revoked_at)
              )
            )
        )
      )
    )
    .returning({ id: platform_integrations.id });
  if (!updated) {
    throw new TRPCError({ code: 'CONFLICT', message: 'Bitbucket connection changed' });
  }
  scheduleBitbucketRepositoryCachePrime({
    owner: input.owner,
    kiloUserId: input.kiloUserId,
    integrationId: row.integrationId,
    ...(input.mint === undefined ? {} : { mint: input.mint }),
  });
  return { success: true, workspace: selectedWorkspace };
}

export async function disconnectBitbucketOAuthIntegration(input: {
  owner: Owner;
  integrationId?: string;
}) {
  const [deleted] = await db
    .delete(platform_integrations)
    .where(oauthIntegrationCondition(input.owner, input.integrationId))
    .returning({ id: platform_integrations.id });
  if (!deleted) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'The Bitbucket integration was not found' });
  }
  return { success: true, integrationId: deleted.id };
}

export async function refreshBitbucketOAuthRepositories(input: {
  owner: Owner;
  kiloUserId: string;
  expectedIntegrationId: string;
  /** Present only when the call arrived through a UTS browser session. */
  mint?: ForgeBrowserSession;
}) {
  return listBitbucketRepositories({
    owner: input.owner,
    kiloUserId: input.kiloUserId,
    forceRefresh: true,
    expectedIntegrationId: input.expectedIntegrationId,
    mint: input.mint,
  });
}

export const BitbucketOrganizationRepositoryListResultSchema =
  BitbucketCachedRepositoryListResultSchema;

export type BitbucketOrganizationRepositoryListResult = z.infer<
  typeof BitbucketOrganizationRepositoryListResultSchema
>;
