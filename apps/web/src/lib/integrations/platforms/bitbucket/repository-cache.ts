import 'server-only';

import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { platform_integrations, platform_oauth_credentials } from '@kilocode/db/schema';
import {
  BITBUCKET_MAX_REPOSITORY_ITEMS,
  BitbucketOAuthCredentialRowSchema,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { captureException, captureMessage } from '@sentry/nextjs';
import { after } from 'next/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';
import type { Owner } from '@/lib/integrations/core/types';
import { BitbucketIntegrationMetadataSchema, type BitbucketWorkspace } from './metadata';
import {
  BitbucketRepositorySchema,
  fetchBitbucketRepositoriesFromTokenService,
} from './token-service-client';
import type { ForgeBrowserSession } from './forge-token-mint';

const CachedBitbucketRepositorySchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    full_name: z.string().min(3),
    private: z.boolean(),
    default_branch: z.string().min(1).optional(),
  })
  .strict();

export const CachedBitbucketRepositoryListResultSchema = z.discriminatedUnion('status', [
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

export type CachedBitbucketRepositoryListResult = z.infer<
  typeof CachedBitbucketRepositoryListResultSchema
>;

type ListBitbucketRepositoriesInput = {
  owner: Owner;
  kiloUserId: string;
  forceRefresh?: boolean;
  expectedIntegrationId?: string;
  /** Present only when the call arrived through a UTS browser session. */
  mint?: ForgeBrowserSession;
  /** Read only the stored cache; never call the provider (the lost-update re-read). */
  cacheOnly?: boolean;
};

type PrimeBitbucketRepositoryCacheInput = {
  owner: Owner;
  kiloUserId: string;
  integrationId: string;
  /** The trigger request's browser authority; present only when that request used UTS. */
  mint?: ForgeBrowserSession;
};

function ownerCondition(owner: Owner) {
  return owner.type === 'user'
    ? and(
        eq(platform_integrations.owned_by_user_id, owner.id),
        isNull(platform_integrations.owned_by_organization_id)
      )
    : eq(platform_integrations.owned_by_organization_id, owner.id);
}

function readCachedRepositories(
  value: unknown,
  syncedAt: string | null,
  workspace: BitbucketWorkspace
): Extract<CachedBitbucketRepositoryListResult, { status: 'available' }> | null {
  if (value === null || !syncedAt) return null;
  const repositories = z
    .array(CachedBitbucketRepositorySchema)
    .max(BITBUCKET_MAX_REPOSITORY_ITEMS)
    .safeParse(value);
  if (!repositories.success) return null;
  return {
    status: 'available',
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

export async function listBitbucketRepositories({
  owner,
  kiloUserId,
  forceRefresh = false,
  expectedIntegrationId,
  mint,
  cacheOnly = false,
}: ListBitbucketRepositoriesInput): Promise<CachedBitbucketRepositoryListResult> {
  const [row] = await db
    .select({
      integrationId: platform_integrations.id,
      integrationStatus: platform_integrations.integration_status,
      installationId: platform_integrations.platform_installation_id,
      accountId: platform_integrations.platform_account_id,
      accountLogin: platform_integrations.platform_account_login,
      metadata: platform_integrations.metadata,
      repositories: platform_integrations.repositories,
      repositoriesSyncedAt: platform_integrations.repositories_synced_at,
      credential: platform_oauth_credentials,
    })
    .from(platform_integrations)
    .leftJoin(
      platform_oauth_credentials,
      eq(platform_oauth_credentials.platform_integration_id, platform_integrations.id)
    )
    .where(and(ownerCondition(owner), eq(platform_integrations.platform, PLATFORM.BITBUCKET)))
    .limit(1);

  if (!row) return { status: 'not_connected' };
  if (expectedIntegrationId && row.integrationId !== expectedIntegrationId) {
    return { status: 'temporarily_unavailable' };
  }
  const credential = BitbucketOAuthCredentialRowSchema.safeParse(row.credential);
  if (!credential.success || credential.data.revoked_at) {
    return { status: 'reconnect_required' };
  }

  const metadata = BitbucketIntegrationMetadataSchema.safeParse(row.metadata);
  if (!metadata.success) return { status: 'reconnect_required' };
  if (
    row.integrationStatus === INTEGRATION_STATUS.PENDING &&
    metadata.data.state === 'workspace_selection_required'
  ) {
    return { status: 'workspace_selection_required' };
  }
  if (
    row.integrationStatus !== INTEGRATION_STATUS.ACTIVE ||
    metadata.data.state !== 'active' ||
    row.installationId !== metadata.data.workspace.uuid ||
    row.accountId !== metadata.data.workspace.uuid ||
    row.accountLogin !== metadata.data.workspace.slug
  ) {
    return { status: 'reconnect_required' };
  }

  const cachedResult = readCachedRepositories(
    row.repositories,
    row.repositoriesSyncedAt,
    metadata.data.workspace
  );
  if (!forceRefresh && cachedResult) return cachedResult;
  // The lost-update re-read is cache-only: an absent winner is a conflict, never a provider call
  // (the UTS arm must not fall back to the legacy signer).
  if (cacheOnly) return { status: 'temporarily_unavailable' };

  const organizationForMint = owner.type === 'org' ? owner.id : undefined;
  // A caller with no browser context keeps today's two-argument call shape.
  const result =
    mint === undefined
      ? await fetchBitbucketRepositoriesFromTokenService(kiloUserId, organizationForMint)
      : await fetchBitbucketRepositoriesFromTokenService(kiloUserId, organizationForMint, mint);
  if (result.status !== 'available') return result;

  const repositories = result.repositories.map(repository => ({
    id: repository.id,
    name: repository.name,
    full_name: repository.fullName,
    private: repository.private,
    default_branch: repository.defaultBranch,
  }));
  const previousSyncedAtMs = row.repositoriesSyncedAt
    ? new Date(row.repositoriesSyncedAt).getTime()
    : 0;
  const syncedAt = new Date(
    Math.max(Date.now(), Number.isFinite(previousSyncedAtMs) ? previousSyncedAtMs + 1 : 0)
  ).toISOString();
  const cacheVersionCondition = row.repositoriesSyncedAt
    ? eq(platform_integrations.repositories_synced_at, row.repositoriesSyncedAt)
    : isNull(platform_integrations.repositories_synced_at);
  const [updated] = await db
    .update(platform_integrations)
    .set({
      repositories,
      repositories_synced_at: syncedAt,
      auth_invalid_at: null,
      auth_invalid_reason: null,
      updated_at: syncedAt,
    })
    .where(
      and(
        eq(platform_integrations.id, row.integrationId),
        ownerCondition(owner),
        eq(platform_integrations.platform, PLATFORM.BITBUCKET),
        eq(platform_integrations.integration_status, INTEGRATION_STATUS.ACTIVE),
        cacheVersionCondition,
        eq(platform_integrations.platform_installation_id, metadata.data.workspace.uuid),
        eq(platform_integrations.platform_account_id, metadata.data.workspace.uuid),
        eq(platform_integrations.platform_account_login, metadata.data.workspace.slug)
      )
    )
    .returning({ id: platform_integrations.id });
  // A lost cache update re-reads the winner: the row already has the fresh list, so asking the
  // provider again would spend a second refresh. In the UTS arm the re-read never reaches the
  // legacy signer: without a winner it answers the conflict. The legacy arm keeps its re-read.
  if (!updated) {
    const utsArm = mint !== undefined && process.env.GIT_FORGE_TOKEN_ISSUER === 'uts';
    return listBitbucketRepositories(
      utsArm ? { owner, kiloUserId, cacheOnly: true } : { owner, kiloUserId }
    );
  }

  return {
    ...result,
    syncedAt,
  };
}

export function scheduleBitbucketRepositoryCachePrime(
  input: PrimeBitbucketRepositoryCacheInput
): void {
  after(() => primeBitbucketRepositoryCache(input));
}

export async function primeBitbucketRepositoryCache({
  owner,
  kiloUserId,
  integrationId,
  mint,
}: PrimeBitbucketRepositoryCacheInput): Promise<void> {
  try {
    const result = await listBitbucketRepositories({
      owner,
      kiloUserId,
      forceRefresh: true,
      expectedIntegrationId: integrationId,
      // The prime runs after the response: mark its mint deferred so the current pepper is
      // re-read and a sign-out before this runs refuses instead of minting.
      mint: mint === undefined ? undefined : { ...mint, deferred: true },
    });
    if (result.status !== 'available') {
      captureMessage('Bitbucket repository cache prime failed', {
        level: 'warning',
        tags: { source: 'bitbucket_repository_cache', operation: 'prime' },
        extra: { integrationId, ownerType: owner.type, status: result.status },
      });
    }
  } catch (error) {
    captureException(error, {
      tags: { source: 'bitbucket_repository_cache', operation: 'prime' },
      extra: { integrationId, ownerType: owner.type },
    });
  }
}
