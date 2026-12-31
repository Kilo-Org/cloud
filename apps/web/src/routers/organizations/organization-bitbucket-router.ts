import 'server-only';

import {
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE,
  KILO_API_UTS_SCOPES,
} from '@kilocode/uts-contracts';
import { TRPCError } from '@trpc/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  disconnectBitbucketOAuthIntegration,
  getBitbucketOAuthIntegrationStatus,
  listBitbucketOAuthCachedRepositoriesPage,
  refreshBitbucketOAuthRepositories,
  selectBitbucketOAuthWorkspace,
} from '@/lib/integrations/platforms/bitbucket/oauth-integration';
import {
  BitbucketWorkspaceGrantRetirementError,
  createGitForgeGrant,
  retireBitbucketWorkspaceAccessTokenGrant,
} from '@/lib/integrations/platforms/git-forge-grants';
import {
  BitbucketWorkspaceAccessTokenRepositoryCacheAuthorizationError,
  getBitbucketWorkspaceAccessTokenStatus,
  listBitbucketWorkspaceAccessTokenCachedRepositories,
  refreshBitbucketWorkspaceAccessTokenRepositories,
} from '@/lib/integrations/platforms/bitbucket/workspace-access-token-repository-cache';
import {
  BitbucketWorkspaceAccessTokenCredentialError,
  connectBitbucketWorkspaceAccessToken,
  disconnectBitbucketWorkspaceAccessToken,
  rotateBitbucketWorkspaceAccessToken,
} from '@/lib/integrations/platforms/bitbucket/workspace-access-token-credentials';
import { BitbucketWorkspaceAccessTokenError } from '@/lib/integrations/platforms/bitbucket/workspace-access-token-adapter';
import { cleanupBitbucketCodeReviewerForIntegration } from '@/lib/integrations/platforms/bitbucket/code-review-cleanup';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  ensureOrganizationAccess,
  organizationBillingMemberProcedure,
  organizationBillingProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import { platform_integrations } from '@kilocode/db/schema';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { BITBUCKET_TOKEN_MAX_LENGTH } from '@kilocode/app-shared/integrations-errors';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  addAdminAuditMetadata,
  runElevatedOrganizationWrite,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';

// Bitbucket credential changes by a Kilo admin without an owner or billing
// role in the organization are recorded durably, failures included. Tokens are
// never logged.
function runBitbucketWrite<TResult>(
  ctx: TRPCContext,
  organizationId: string,
  operation: string,
  metadata: Record<string, unknown>,
  run: () => Promise<TResult>
): Promise<TResult> {
  return runElevatedOrganizationWrite(
    ctx,
    {
      organizationId,
      requiredRoles: ORGANIZATION_BILLING_ROLES,
      action: 'organization.bitbucket.update',
      message: `Bitbucket: ${operation}`,
      metadata: { operation, ...metadata },
    },
    run
  );
}

const AccessTokenSchema = z.string().trim().min(1).max(BITBUCKET_TOKEN_MAX_LENGTH);
const IntegrationIdSchema = z.uuid();

const ConnectInputSchema = OrganizationIdInputSchema.extend({
  accessToken: AccessTokenSchema,
}).strict();

const ReplaceTokenInputSchema = OrganizationIdInputSchema.extend({
  integrationId: IntegrationIdSchema,
  accessToken: AccessTokenSchema,
}).strict();

const ExistingIntegrationInputSchema = OrganizationIdInputSchema.extend({
  integrationId: IntegrationIdSchema,
}).strict();

const SelectWorkspaceInputSchema = OrganizationIdInputSchema.extend({
  workspaceUuid: z.string().min(1),
  workspaceSlug: z.string().min(1),
}).strict();

type OrganizationBitbucketIntegration = {
  integrationType: 'workspace_access_token' | 'oauth';
  workspace: { uuid: string; slug: string } | null;
};

async function findOrganizationBitbucketIntegration(input: {
  organizationId: string;
  integrationId: string;
}): Promise<OrganizationBitbucketIntegration> {
  const [integration] = await db
    .select({
      integrationType: platform_integrations.integration_type,
      workspaceUuid: platform_integrations.platform_account_id,
      workspaceSlug: platform_integrations.platform_account_login,
    })
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.id, input.integrationId),
        eq(platform_integrations.owned_by_organization_id, input.organizationId),
        eq(platform_integrations.platform, PLATFORM.BITBUCKET)
      )
    )
    .limit(1);

  if (
    integration?.integrationType !== 'workspace_access_token' &&
    integration?.integrationType !== 'oauth'
  ) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'The Bitbucket integration was not found' });
  }
  return {
    integrationType: integration.integrationType,
    workspace:
      integration.integrationType === 'workspace_access_token' &&
      integration.workspaceUuid &&
      integration.workspaceSlug
        ? { uuid: integration.workspaceUuid, slug: integration.workspaceSlug }
        : null,
  };
}

function rethrowBitbucketMutationError(error: unknown): never {
  if (error instanceof BitbucketWorkspaceGrantRetirementError) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Retiring the Bitbucket authorization failed. Try again.',
    });
  }

  if (error instanceof BitbucketWorkspaceAccessTokenRepositoryCacheAuthorizationError) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: error.message });
  }

  if (error instanceof BitbucketWorkspaceAccessTokenCredentialError) {
    switch (error.code) {
      case 'unauthorized':
        throw new TRPCError({ code: 'UNAUTHORIZED', message: error.message });
      case 'organization_not_found':
      case 'not_connected':
        throw new TRPCError({ code: 'NOT_FOUND', message: error.message });
      case 'credential_conflict':
        throw new TRPCError({ code: 'CONFLICT', message: error.message });
      case 'invalid_organization_id':
        throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
      case 'encryption_failed':
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: error.message });
    }
  }

  if (error instanceof BitbucketWorkspaceAccessTokenError) {
    switch (error.code) {
      case 'permission_denied':
      case 'insufficient_scopes':
        throw new TRPCError({ code: 'FORBIDDEN', message: error.message });
      case 'rate_limited':
        throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: error.message });
      case 'request_timeout':
        throw new TRPCError({ code: 'TIMEOUT', message: error.message });
      case 'provider_unavailable':
      case 'request_failed':
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: error.message });
      default:
        throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
    }
  }

  throw error;
}

/**
 * The consent hook a workspace-access-token connect or replace runs with: one fresh
 * `git-forge` grant for the organization. Retirement is binding-aware settlement inside the
 * credential service, never a blind retire from here.
 */
function bitbucketWorkspaceGrantHooks(ctx: { user: { id: string }; headersList?: Headers }) {
  return {
    createWorkflowGrant: async (targetOrganizationId: string) => {
      if (!ctx.headersList) throw new TRPCError({ code: 'FORBIDDEN' });
      const grant = await createGitForgeGrant(ctx.headersList, ctx.user.id, {
        scopes: [BITBUCKET_WORKSPACE_ACCESS_TOKEN_SCOPE],
        org: targetOrganizationId,
      });
      if (grant.kind === 'created') return grant.grantId;
      if (grant.kind === 'denied') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Sign in again to connect Bitbucket.',
        });
      }
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Connecting Bitbucket is temporarily unavailable. Try again.',
      });
    },
  };
}

const BITBUCKET_STATUS_REPOSITORY_PREVIEW_LIMIT = 50;
const BITBUCKET_CACHED_REPOSITORY_DEFAULT_LIMIT = 25;

const GetStatusInputSchema = OrganizationIdInputSchema.extend({
  includeRepositoriesPreview: z.boolean().optional(),
  includeRepositories: z.boolean().optional(),
});

const ListCachedRepositoriesInputSchema = OrganizationIdInputSchema.extend({
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

type BoundedRepositoryCacheStatus<
  T extends { repositoryCache: { repositories: readonly unknown[]; totalCount?: number } },
> = T & {
  repositoryCache: T['repositoryCache'] & { totalCount: number };
};

function shapeRepositoryCacheForStatus<
  T extends { repositoryCache: { repositories: readonly unknown[]; totalCount?: number } },
>(
  status: T,
  includeRepositoriesPreview: boolean,
  includeRepositories: boolean
): BoundedRepositoryCacheStatus<T> {
  const { repositoryCache } = status;
  const totalCount =
    typeof repositoryCache.totalCount === 'number'
      ? repositoryCache.totalCount
      : repositoryCache.repositories.length;
  const repositories = includeRepositories
    ? includeRepositoriesPreview
      ? repositoryCache.repositories.slice(0, BITBUCKET_STATUS_REPOSITORY_PREVIEW_LIMIT)
      : repositoryCache.repositories
    : [];
  return {
    ...status,
    repositoryCache: {
      ...repositoryCache,
      repositories,
      totalCount,
    },
  };
}

export const organizationBitbucketRouter = createTRPCRouter({
  getStatus: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead })
    .input(GetStatusInputSchema)
    .query(async ({ ctx, input }) => {
      const role = await ensureOrganizationAccess(ctx, input.organizationId);
      const canManage = role === 'owner' || role === 'billing_manager';
      const includeRepositoriesPreview = input.includeRepositoriesPreview === true;
      const includeRepositories = input.includeRepositories !== false;
      const workspaceAccessTokenStatus = await getBitbucketWorkspaceAccessTokenStatus(
        input.organizationId,
        { includeRepositories }
      );
      if (workspaceAccessTokenStatus.integrationId) {
        return shapeRepositoryCacheForStatus(
          {
            ...workspaceAccessTokenStatus,
            canManage,
          },
          includeRepositoriesPreview,
          includeRepositories
        );
      }

      const oauthStatus = await getBitbucketOAuthIntegrationStatus(
        { type: 'org', id: input.organizationId },
        canManage,
        ctx.user.id,
        { includeRepositories }
      );
      return shapeRepositoryCacheForStatus(
        oauthStatus ?? { ...workspaceAccessTokenStatus, canManage },
        includeRepositoriesPreview,
        includeRepositories
      );
    }),

  listCachedRepositories: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead })
    .input(ListCachedRepositoriesInputSchema)
    .query(async ({ ctx, input }) => {
      await ensureOrganizationAccess(ctx, input.organizationId);
      const offset = input.offset ?? 0;
      const limit = input.limit ?? BITBUCKET_CACHED_REPOSITORY_DEFAULT_LIMIT;
      const workspacePage = await listBitbucketWorkspaceAccessTokenCachedRepositories({
        organizationId: input.organizationId,
        offset,
        limit,
      });
      if (workspacePage) return workspacePage;
      const oauthPage = await listBitbucketOAuthCachedRepositoriesPage({
        owner: { type: 'org', id: input.organizationId },
        offset,
        limit,
      });
      if (oauthPage) return oauthPage;
      return {
        status: 'not_connected' as const,
        items: [],
        totalCount: 0,
        nextOffset: null,
        syncedAt: null,
      };
    }),

  connect: organizationBillingMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsIntegrationsWrite })
    .input(ConnectInputSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        return await connectBitbucketWorkspaceAccessToken({
          organizationId: input.organizationId,
          actorUserId: ctx.user.id,
          accessToken: input.accessToken,
          ...bitbucketWorkspaceGrantHooks(ctx),
        });
      } catch (error) {
        rethrowBitbucketMutationError(error);
      }
    }),

  replaceToken: organizationBillingMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsIntegrationsWrite })
    .input(ReplaceTokenInputSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        return await rotateBitbucketWorkspaceAccessToken({
          organizationId: input.organizationId,
          actorUserId: ctx.user.id,
          integrationId: input.integrationId,
          accessToken: input.accessToken,
          ...bitbucketWorkspaceGrantHooks(ctx),
        });
      } catch (error) {
        rethrowBitbucketMutationError(error);
      }
    }),

  selectWorkspace: organizationBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsIntegrationsWrite })
    .input(SelectWorkspaceInputSchema)
    .mutation(({ ctx, input }) => {
      // Only a browser request through a UTS session carries the mint context.
      const mint =
        ctx.scopedUtsBrowserSession === true && ctx.headersList
          ? {
              userId: ctx.user.id,
              headersList: ctx.headersList,
              scopedUtsBrowserSession: true,
              webSessionId: ctx.webSessionId,
              webSessionPepper: ctx.webSessionPepper,
              utsBrowserSession: ctx.utsBrowserSession,
            }
          : undefined;
      return runBitbucketWrite(
        ctx,
        input.organizationId,
        'select_workspace',
        { workspaceSlug: input.workspaceSlug },
        () =>
          selectBitbucketOAuthWorkspace({
            owner: { type: 'org', id: input.organizationId },
            kiloUserId: ctx.user.id,
            workspaceUuid: input.workspaceUuid,
            workspaceSlug: input.workspaceSlug,
            ...(mint === undefined ? {} : { mint }),
          })
      );
    }),

  refreshRepositories: organizationBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsIntegrationsWrite })
    .input(ExistingIntegrationInputSchema)
    .mutation(async ({ ctx, input }) => {
      try {
        // Only a browser request through a UTS session carries the mint context.
        const mint =
          ctx.scopedUtsBrowserSession === true && ctx.headersList
            ? {
                userId: ctx.user.id,
                headersList: ctx.headersList,
                scopedUtsBrowserSession: true,
                webSessionId: ctx.webSessionId,
                webSessionPepper: ctx.webSessionPepper,
                utsBrowserSession: ctx.utsBrowserSession,
              }
            : undefined;
        const integration = await findOrganizationBitbucketIntegration(input);
        if (integration.integrationType === 'oauth') {
          return await refreshBitbucketOAuthRepositories({
            owner: { type: 'org', id: input.organizationId },
            kiloUserId: ctx.user.id,
            expectedIntegrationId: input.integrationId,
            ...(mint === undefined ? {} : { mint }),
          });
        }

        // The locked recheck follows how the procedure boundary admitted the caller.
        return await refreshBitbucketWorkspaceAccessTokenRepositories({
          organizationId: input.organizationId,
          kiloUserId: ctx.user.id,
          expectedIntegrationId: input.integrationId,
          authority: ctx.organizationAccess.kind === 'member' ? 'member' : 'staff',
          ...(mint === undefined ? {} : { mint }),
        });
      } catch (error) {
        rethrowBitbucketMutationError(error);
      }
    }),

  disconnect: organizationBillingProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsIntegrationsWrite })
    .input(ExistingIntegrationInputSchema)
    .mutation(({ ctx, input }) =>
      runBitbucketWrite(
        ctx,
        input.organizationId,
        'disconnect',
        { integrationId: input.integrationId },
        async () => {
          try {
            const integration = await findOrganizationBitbucketIntegration(input);
            addAdminAuditMetadata({ integrationType: integration.integrationType });
            if (integration.integrationType === 'oauth') {
              const disconnected = await disconnectBitbucketOAuthIntegration({
                owner: { type: 'org', id: input.organizationId },
                integrationId: input.integrationId,
              });
              return { integrationId: disconnected.integrationId };
            }

            // The boundary admits inherited roles, which the credential service
            // refuses, so cleanup waits for the service to confirm authority.
            return await disconnectBitbucketWorkspaceAccessToken({
              organizationId: input.organizationId,
              actorUserId: ctx.user.id,
              integrationId: input.integrationId,
              authority: ctx.organizationAccess.kind === 'member' ? 'member' : 'staff',
              beforeDisconnect: () =>
                cleanupBitbucketCodeReviewerForIntegration({
                  organizationId: input.organizationId,
                  integrationId: input.integrationId,
                  workspace: integration.workspace,
                }),
              retireWorkflowGrant: (grantId: string) =>
                retireBitbucketWorkspaceAccessTokenGrant(grantId, input.organizationId),
            });
          } catch (error) {
            rethrowBitbucketMutationError(error);
          }
        }
      )
    ),
});
