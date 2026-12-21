import 'server-only';

import { TRPCError } from '@trpc/server';
import { and, eq, exists, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';
import type { Owner } from '@/lib/integrations/core/types';
import {
  scheduleBitbucketRepositoryCachePrime,
  listBitbucketRepositories,
} from './repository-cache';
import { BitbucketIntegrationMetadataSchema, type BitbucketWorkspace } from './metadata';
import { BitbucketRepositorySchema } from './token-service-client';
import type { ForgeBrowserSession } from './forge-token-mint';
import { platform_integrations, platform_oauth_credentials } from '@kilocode/db/schema';
import { BITBUCKET_MAX_REPOSITORY_ITEMS } from '@kilocode/worker-utils/bitbucket-workspace-access-token';

const CachedRepositorySchema = z
  .object({
    id: z.uuid(),
    name: z.string().min(1),
    full_name: z.string().min(3),
    private: z.boolean(),
    default_branch: z.string().min(1).optional(),
  })
  .strict();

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

function emptyRepositoryCache() {
  return {
    status: 'uninitialized' as const,
    repositories: [],
    syncedAt: null,
  };
}

function readCachedRepositories(
  value: unknown,
  syncedAt: string | null,
  workspace: BitbucketWorkspace
) {
  if (value === null || syncedAt === null) return emptyRepositoryCache();
  const repositories = z
    .array(CachedRepositorySchema)
    .max(BITBUCKET_MAX_REPOSITORY_ITEMS)
    .safeParse(value);
  if (!repositories.success) return emptyRepositoryCache();

  return {
    status: 'available' as const,
    repositories: repositories.data.map(repository => ({
      id: repository.id,
      workspaceUuid: workspace.uuid,
      name: repository.name,
      fullName: repository.full_name,
      private: repository.private,
      defaultBranch: repository.default_branch,
    })),
    syncedAt: new Date(syncedAt).toISOString(),
  };
}

function projectWorkspace(workspace: BitbucketWorkspace) {
  return {
    uuid: workspace.uuid,
    slug: workspace.slug,
    displayName: workspace.name,
  };
}

async function findBitbucketOAuthIntegration(owner: Owner) {
  const [row] = await db
    .select({
      integrationId: platform_integrations.id,
      integrationStatus: platform_integrations.integration_status,
      metadata: platform_integrations.metadata,
      repositories: platform_integrations.repositories,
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
  return row ?? null;
}

export async function getBitbucketOAuthIntegrationStatus(
  owner: Owner,
  canManage: boolean,
  kiloUserId: string
) {
  const row = await findBitbucketOAuthIntegration(owner);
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
      repositoryCache: readCachedRepositories(
        row.repositories,
        row.repositoriesSyncedAt,
        metadata.data.workspace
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

export async function selectBitbucketOAuthWorkspace(input: {
  owner: Owner;
  kiloUserId: string;
  workspaceUuid: string;
  workspaceSlug: string;
  /** The triggering request's browser authority; present only when that request used UTS. */
  mint?: ForgeBrowserSession;
}) {
  const row = await findBitbucketOAuthIntegration(input.owner);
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

export const BitbucketOrganizationRepositoryListResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('available'),
      repositories: z.array(BitbucketRepositorySchema).max(BITBUCKET_MAX_REPOSITORY_ITEMS),
      syncedAt: z.iso.datetime(),
    })
    .strict(),
  z.object({ status: z.literal('not_connected') }).strict(),
  z.object({ status: z.literal('workspace_selection_required') }).strict(),
  z.object({ status: z.literal('reconnect_required') }).strict(),
  z.object({ status: z.literal('insufficient_permissions') }).strict(),
  z.object({ status: z.literal('temporarily_unavailable') }).strict(),
  z.object({ status: z.literal('invalid_request') }).strict(),
]);

export type BitbucketOrganizationRepositoryListResult = z.infer<
  typeof BitbucketOrganizationRepositoryListResultSchema
>;
