import { TRPCError } from '@trpc/server';
import { WORKSPACE_STOP_RETRY_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import * as z from 'zod';
import type { WorkerDb } from '@kilocode/db/client';
import { logger, withLogTags } from '../../logger.js';
import { generateSandboxId } from '../../sandbox-id.js';
import type { SessionId, InterruptResult, TRPCContext, SandboxId } from '../../types.js';
import { fetchSessionMetadata } from '../../session/metadata.js';
import { readSessionDO } from '../../session/session-read-rpc.js';
import { createDOReplayBudget } from '../../utils/do-replay-budget.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import { interruptControlSession } from '../control-plane-session.js';
import {
  protectedProcedure,
  publicProcedure,
  internalApiProtectedProcedure,
  cloudAgentManagedProcedure,
  cloudAgentMessageResultReadProcedure,
  cloudAgentSessionReadProcedure,
  cloudAgentPreparationReadProcedure,
  cloudAgentPersonalSessionDeleteProcedure,
} from '../auth.js';
import {
  sessionIdSchema,
  MessageIdSchema,
  GetSessionInput,
  GetSessionOutput,
  GetSandboxStatusInput,
  GetSandboxStatusOutput,
  GetSessionHealthInput,
  GetSessionHealthOutput,
  GetMessageResultInput,
  GetMessageResultOutput,
} from '../schemas.js';
import { readProfileBundle } from '../../session-profile.js';
import type { CloudAgentSessionState } from '../../persistence/types.js';
import type { ControlPlaneSessionMetadataSummary } from '../../control-plane/session/session-do.js';
import type { MessageResultRPCResponse } from '../../session/message-result.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import { expectedSessionOrganizationId } from '../../hosted-tenant.js';
import { canonicalOrganizationIdSchema, sameOrganizationId } from '../../shared/organization-id.js';
import {
  getSandboxSelectionCapabilities,
  isSandboxAllocationAvailable,
} from '../../sandbox-selection.js';
import { CODE_REVIEW_PLATFORM } from '../../session-identity.js';
import { authorizeBotExecution } from './session-execution.js';
import { getPgDb } from '../../db/pg.js';
import { sessionIngest } from '../../session-ingest-auth.js';
import { cli_sessions_v2, organization_memberships, organizations } from '@kilocode/db/schema';
import {
  activeOrganizationJoinCondition,
  organizationMembershipJoinCondition,
} from '@kilocode/worker-utils/organization-membership';
import {
  WORKSPACE_DELETING,
  WORKSPACE_IDENTITY_CONFLICT,
  WORKSPACE_REQUIRES_ROOT_SESSION,
  sessionIdSchema as kiloSessionIdSchema,
} from '@kilocode/session-ingest-contracts';
import { and, eq } from 'drizzle-orm';
import type { SandboxLifecycleStatus } from '../../shared/sandbox-status.js';
import type { PreparationAttempt } from '../../shared/protocol.js';
import { getSessionAuxiliaryMetadata } from '../../session/session-auxiliary-metadata.js';
import { getBackgroundActivity } from './session-background.js';
import { getAgentBoard } from './session-board.js';

function publicRepositoryFields(metadata: CloudAgentSessionState): {
  githubRepo?: string;
  gitUrl?: string;
  platform?: 'github' | 'gitlab' | 'bitbucket';
  githubIntegrationId?: string;
  bitbucketWorkspaceUuid?: string;
  bitbucketRepositoryUuid?: string;
} {
  const repository = metadata.repository;
  if (!repository) return {};
  switch (repository.type) {
    case 'github':
      return {
        githubRepo: repository.repo,
        platform: repository.platform ?? 'github',
        ...(repository.githubIntegrationId === undefined
          ? {}
          : { githubIntegrationId: repository.githubIntegrationId }),
      };
    case 'gitlab':
      return { gitUrl: repository.url, platform: 'gitlab' };
    case 'bitbucket':
      return {
        gitUrl: repository.url,
        platform: 'bitbucket',
        bitbucketWorkspaceUuid: repository.workspaceUuid,
        bitbucketRepositoryUuid: repository.repositoryUuid,
      };
    case 'git':
      return { gitUrl: repository.url, platform: repository.platform };
  }
}

/** Projects one preparation attempt onto the `latestPreparation` session field. */
function latestPreparationFacts(attempt: PreparationAttempt): {
  status: PreparationAttempt['status'];
  startedAt: number;
  completedAt?: number;
  setupDurationMs?: number;
  safeError?: string;
} {
  const setupSteps = attempt.steps.filter(
    step => step.key === 'session_setup_commands' || step.key === 'setup_commands'
  );
  const setupStep = setupSteps.find(step => step.kind === 'phase');
  const failedSetup = setupSteps.find(step => step.status === 'failed');
  const setupDurationMs =
    setupStep?.completedAt === undefined ? undefined : setupStep.completedAt - setupStep.startedAt;
  const safeError = attempt.safeError ?? failedSetup?.safeError;
  return {
    status: attempt.status === 'completed' && failedSetup ? 'failed' : attempt.status,
    startedAt: attempt.startedAt,
    ...(attempt.completedAt === undefined ? {} : { completedAt: attempt.completedAt }),
    ...(setupDurationMs === undefined ? {} : { setupDurationMs }),
    ...(safeError === undefined ? {} : { safeError }),
  };
}

/** Projects the control-plane sandbox lifecycle onto the public health enum. */
function sandboxStatusFromLifecycle(
  status: SandboxLifecycleStatus
): 'healthy' | 'destroyed' | 'unreachable' | 'unknown' {
  switch (status) {
    case 'active':
      return 'healthy';
    case 'unreachable':
      return 'unreachable';
    case 'error':
      return 'destroyed';
    default:
      return 'unknown';
  }
}

type WorktreeOwnership = {
  parentSessionId: string | null;
  cloudAgentSessionScopeId: string | null;
};

async function findWorktreeOwnership(
  db: WorkerDb,
  userId: string,
  kiloSessionId: string,
  cloudAgentSessionId: string
): Promise<WorktreeOwnership | null> {
  const [row] = await db
    .select({
      parentSessionId: cli_sessions_v2.parent_session_id,
      cloudAgentSessionScopeId: cli_sessions_v2.cloud_agent_session_scope_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, userId),
        eq(cli_sessions_v2.session_id, kiloSessionId),
        eq(cli_sessions_v2.cloud_agent_session_id, cloudAgentSessionId)
      )
    )
    .limit(1);
  return row ?? null;
}

function deletionErrorCode(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Rejects a destructive session delete that would remove the final hosted root
 * of an active workspace before any runtime teardown. The authoritative delete
 * still re-checks the invariant inside the row-deletion transaction.
 */
async function assertHostedRootSessionDeletable(
  env: TRPCContext['env'],
  userId: string,
  cloudAgentSessionId: SessionId,
  kiloSessionId: string | undefined
): Promise<void> {
  if (!kiloSessionId) return;
  try {
    await sessionIngest(env).assertHostedWorkspaceSessionDeletable({
      kiloUserId: userId,
      sessionId: kiloSessionId,
      cloudAgentSessionId,
    });
  } catch (error) {
    const code = deletionErrorCode(error);
    if (code.includes(WORKSPACE_REQUIRES_ROOT_SESSION)) {
      throw new TRPCError({ code: 'CONFLICT', message: WORKSPACE_REQUIRES_ROOT_SESSION });
    }
    if (code.includes(WORKSPACE_DELETING)) {
      throw new TRPCError({ code: 'CONFLICT', message: WORKSPACE_DELETING });
    }
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'session_deletion_unavailable',
    });
  }
}

async function deletePersonalSession(
  env: TRPCContext['env'],
  userId: string,
  sessionId: SessionId,
  kiloSessionId: string | undefined
): Promise<{ success: true }> {
  if (kiloSessionId === undefined) throw new TRPCError({ code: 'BAD_REQUEST' });
  const getStub = () => getSandboxSessionStub(env, userId, sessionId);
  const identity = { ownerId: userId, cloudAgentSessionId: sessionId, kiloSessionId };
  const target = await getStub().preparePersonalSessionDeletion(identity);
  if (target === null)
    throw new TRPCError({ code: 'CONFLICT', message: 'session_deletion_conflict' });
  const expectedRuntime = {
    kiloUserId: userId,
    sessionId: kiloSessionId,
    cloudAgentSessionId: sessionId,
    generation: target.receipt.generation,
  };
  if (target.kind !== 'deleted') {
    await requireCurrentSessionAccess({
      env,
      kiloUserId: userId,
      cloudAgentSessionId: sessionId,
      expectedKiloSessionId: kiloSessionId,
      expectedOrganizationId: null,
    });
  }
  let generation: string | null;
  try {
    ({ generation } =
      await sessionIngest(env).prepareManagedPersonalSessionDelete(expectedRuntime));
  } catch (error) {
    const code = deletionErrorCode(error);
    if (code.includes(WORKSPACE_IDENTITY_CONFLICT)) {
      throw new TRPCError({ code: 'CONFLICT', message: WORKSPACE_IDENTITY_CONFLICT });
    }
    throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'session_deletion_unavailable' });
  }
  const deleted = await getStub().deletePersonalSessionIfCurrent({ ...target.receipt, generation });
  if (deleted === 'revocation-pending') {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'bot_runtime_revocation_pending',
    });
  }
  if (!deleted) {
    throw new TRPCError({ code: 'CONFLICT', message: 'session_deletion_conflict' });
  }
  await sessionIngest(env).confirmManagedPersonalSessionTeardown({
    ...expectedRuntime,
    generation,
  });
  return { success: true };
}

async function deleteSessionResources(
  sessionId: SessionId,
  userId: string,
  env: TRPCContext['env'],
  authorizeExistingSession?: () => Promise<void>
): Promise<{ success: true; message?: string }> {
  logger.setTags({ userId, sessionId });
  logger.info('Starting session deletion');

  try {
    const getStub = () => getSandboxSessionStub(env, userId, sessionId);

    const metadata = await fetchSessionMetadata(env, userId, sessionId);
    if (!metadata && !(await getStub().hasBotReservation())) {
      logger.info('Session not found or already deleted');
      return { success: true, message: 'Session not found or already deleted' };
    }

    await authorizeExistingSession?.();

    if (authorizeExistingSession && metadata?.workspace?.worktreeId) {
      await assertHostedRootSessionDeletable(env, userId, sessionId, metadata.auth.kiloSessionId);
    }

    try {
      const result = await getStub().deleteSession();
      if (result === 'revocation-pending') {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'bot_runtime_revocation_pending',
        });
      }
      logger.info('Session metadata destroyed');
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      logger
        .withFields({ error: error instanceof Error ? error.message : String(error) })
        .error('Failed to destroy session metadata');
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to clean up session metadata',
      });
    }

    logger.info('Session deletion completed successfully');
    return { success: true };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    const errorMsg = error instanceof Error ? error.message : String(error);
    logger.withFields({ error: errorMsg }).error('Session deletion failed');
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: `Failed to delete session: ${errorMsg}`,
    });
  }
}

/**
 * Creates session management handlers.
 * These handlers manage session lifecycle and health checks.
 */
export function createSessionManagementHandlers() {
  return {
    getBackgroundActivity,
    getAgentBoard,
    /**
     * Delete a session and clean up all associated resources.
     *
     * Idempotency:
     * - Returns success if session doesn't exist (already deleted or never created)
     * - Safe to call multiple times for the same session
     */
    deleteSession: cloudAgentPersonalSessionDeleteProcedure
      .input(
        z.object({
          sessionId: sessionIdSchema.describe('Session ID to delete'),
          kiloSessionId: kiloSessionIdSchema.optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const sessionId = input.sessionId as SessionId;
        if (ctx.utsSessionDeleteUserId !== undefined) {
          const userId = ctx.utsSessionDeleteUserId;
          return withLogTags({ source: 'deleteSession' }, () =>
            deletePersonalSession(ctx.env, userId, sessionId, input.kiloSessionId)
          );
        }
        return withLogTags({ source: 'deleteSession' }, () =>
          deleteSessionResources(sessionId, ctx.userId, ctx.env, async () => {
            await requireCurrentSessionAccess({
              env: ctx.env,
              kiloUserId: ctx.userId,
              cloudAgentSessionId: sessionId,
              expectedOrganizationId: expectedSessionOrganizationId(ctx),
            });
          })
        );
      }),

    cleanupSession: internalApiProtectedProcedure
      .input(
        z.object({
          sessionId: sessionIdSchema.describe('Session ID requiring trusted runtime cleanup'),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const sessionId = input.sessionId as SessionId;
        const expectedOrganizationId = expectedSessionOrganizationId(ctx);
        return withLogTags({ source: 'cleanupSession' }, () =>
          deleteSessionResources(
            sessionId,
            ctx.userId,
            ctx.env,
            expectedOrganizationId === undefined
              ? undefined
              : async () => {
                  await requireCurrentSessionAccess({
                    env: ctx.env,
                    kiloUserId: ctx.userId,
                    cloudAgentSessionId: sessionId,
                    expectedOrganizationId,
                  });
                }
          )
        );
      }),

    /**
     * Interrupt current session work through the owning Durable Object.
     * The DO may signal a connected wrapper immediately and durably supervises
     * physical cleanup without letting this route issue provider teardown.
     */
    interruptSession: cloudAgentManagedProcedure
      .input(
        z.object({
          sessionId: sessionIdSchema.describe('Session ID to interrupt'),
        })
      )
      .mutation(async ({ input, ctx }): Promise<InterruptResult> => {
        return withLogTags({ source: 'interruptSession' }, async () => {
          const sessionId = input.sessionId as SessionId;
          const { userId, env } = ctx;

          logger.setTags({ userId, sessionId });
          logger.info('Starting session interruption');
          await requireCurrentSessionAccess({
            env,
            kiloUserId: userId,
            cloudAgentSessionId: sessionId,
            expectedOrganizationId: expectedSessionOrganizationId(ctx),
            validatedSessionAccess: ctx.validatedSessionAccess,
          });

          let interruptResult: Awaited<ReturnType<typeof interruptControlSession>>;
          try {
            const notFoundResult: InterruptResult = {
              success: false,
              message: 'Session not found',
              processesFound: false,
            };
            const readMetadata = () => fetchSessionMetadata(env, userId, sessionId);

            if (!(await readMetadata())) {
              logger.info('Session not found');
              return notFoundResult;
            }
            interruptResult = await interruptControlSession({
              env,
              ownerId: userId,
              sessionId,
            });
          } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error);
            logger.withFields({ error: errorMsg }).error('Session interruption failed');

            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: `Failed to interrupt session: ${errorMsg}`,
            });
          }

          if (interruptResult?.state === 'workspace-stop-retry') {
            throw new TRPCError({ code: 'CONFLICT', message: WORKSPACE_STOP_RETRY_MESSAGE });
          }

          const success = interruptResult !== undefined && interruptResult.state !== 'rejected';
          const message =
            interruptResult === undefined
              ? 'No session work to interrupt'
              : interruptResult.message;

          if (!success) {
            logger
              .withFields({
                reason: message ?? 'No accepted current messages or pending queued messages',
              })
              .info('No accepted current messages or pending queued messages to interrupt');
          }

          logger.info('Session interruption completed');
          return {
            success,
            message: success
              ? 'Session interruption accepted'
              : (message ?? 'No session work to interrupt'),
            processesFound: false,
          };
        });
      }),

    /**
     * Drop one pending (not yet accepted) queued message by id. Never interrupts
     * the accepted/current run; a missing id or the accepted current message
     * returns `{ dropped: false }`.
     */
    cancelQueuedMessage: cloudAgentManagedProcedure
      .input(
        z.object({
          sessionId: sessionIdSchema.describe('Session ID owning the queued message'),
          messageId: MessageIdSchema.describe('Message ID to drop from the queue'),
          organizationId: canonicalOrganizationIdSchema.optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        return withLogTags({ source: 'cancelQueuedMessage' }, async () => {
          const sessionId = input.sessionId as SessionId;
          const { userId, env } = ctx;

          logger.setTags({ userId, sessionId });
          logger.info('Canceling queued message');
          await requireCurrentSessionAccess({
            env,
            kiloUserId: userId,
            cloudAgentSessionId: sessionId,
            expectedOrganizationId: expectedSessionOrganizationId(ctx),
            validatedSessionAccess: ctx.validatedSessionAccess,
          });

          try {
            const getStub = () => getSandboxSessionStub(env, userId, sessionId);
            return await getStub().cancelQueuedMessage(input.messageId);
          } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error);
            logger.withFields({ error: errorMsg }).error('Failed to cancel queued message');
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: `Failed to cancel queued message: ${errorMsg}`,
            });
          }
        });
      }),

    /**
     * Get session metadata.
     *
     * Returns sanitized session metadata (no secrets) including lifecycle timestamps.
     * Useful for frontend idempotency - checking if a session was already initiated
     * before a page refresh.
     * Security:
     * - Excludes: githubToken, gitToken, envVars values, setupCommands, mcpServers configs
     * - Includes: counts of envVars, setupCommands, mcpServers for debugging
     */
    getSession: cloudAgentSessionReadProcedure
      .input(GetSessionInput)
      .output(GetSessionOutput)
      .query(async ({ input, ctx, signal }) => {
        return withLogTags({ source: 'getSession' }, async () => {
          const sessionId = input.cloudAgentSessionId as SessionId;
          const { env, cloudAgentAuthority } = ctx;
          const utsUserId = cloudAgentAuthority ? undefined : ctx.utsSessionReaderUserId;
          const userId = utsUserId ?? ctx.userId;

          logger.setTags({ userId, sessionId });
          const sessionAccess = await requireCurrentSessionAccess({
            env,
            kiloUserId: userId,
            cloudAgentSessionId: sessionId,
            expectedOrganizationId:
              utsUserId === undefined
                ? expectedSessionOrganizationId(ctx)
                : (ctx.utsSessionReaderOrganizationId ?? null),
            validatedSessionAccess: ctx.validatedSessionAccess,
          });

          const budget = createDOReplayBudget(signal);
          const summaryRead = readSessionDO(
            env,
            userId,
            sessionId,
            'getSessionMetadataSummary',
            async (stub): Promise<ControlPlaneSessionMetadataSummary> =>
              stub.getSessionMetadataSummary(),
            budget
          ).then(result => {
            if (!result.metadata)
              throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
            return { ...result, metadata: result.metadata };
          });
          const [
            { metadata: sessionMetadata, snapshot, currentMessage, hostedStorageLimit },
            auxiliaryMetadata,
            worktreeOwnership,
          ] = await Promise.all([
            summaryRead,
            (async () => {
              try {
                return await getSessionAuxiliaryMetadata(getPgDb(env), {
                  userId,
                  cloudAgentSessionId: sessionId,
                  kiloSessionId: sessionAccess.kiloSessionId,
                  organizationId: sessionAccess.organizationId,
                });
              } catch (error) {
                logger
                  .withFields({
                    sessionId,
                    errorName: error instanceof Error ? error.name : 'unknown',
                  })
                  .warn('Failed to fetch optional auxiliary metadata for getSession');
                return null;
              }
            })(),
            summaryRead.then(({ metadata }) =>
              metadata.workspace?.worktreeId
                ? findWorktreeOwnership(
                    getPgDb(env),
                    userId,
                    sessionAccess.kiloSessionId,
                    sessionId
                  )
                : null
            ),
          ]);
          const found = snapshot.type === 'found' ? snapshot : null;
          const currentWork =
            found && currentMessage
              ? {
                  messageId: currentMessage.messageId,
                  status:
                    currentMessage.state === 'accepted'
                      ? ('running' as const)
                      : ('pending' as const),
                  health: 'healthy' as const,
                }
              : null;
          const latestEventId = found?.latestEventId ?? null;
          const routeReady = found ? found.route?.state === 'ready' : undefined;
          const title = found?.title;
          const totalCostMicrodollars = found?.totalCostMicrodollars;
          const updateCursor = found?.updateCursor;
          const metadataProfile = readProfileBundle(sessionMetadata);

          // Only environment setup and verification sessions report preparation.
          const latestPreparation = sessionMetadata.environmentSetup
            ? await readSessionDO(
                env,
                userId,
                sessionId,
                'getLatestPreparationAttempt',
                async (stub): Promise<PreparationAttempt | null> =>
                  stub.getLatestPreparationAttempt(),
                budget
              )
            : null;

          const sandboxId =
            sessionMetadata.workspace?.sandboxId ??
            (await generateSandboxId(sessionMetadata.identity.sessionId, {
              createdOnPlatform: sessionMetadata.identity.createdOnPlatform,
            }));

          logger.setTags({ sandboxId, orgId: sessionMetadata.identity.orgId ?? '(personal)' });

          // Worktree ownership lives on the external ownership row, not in DO metadata.
          const worktreeId = sessionMetadata.workspace?.worktreeId;

          // Sanitize and return safe fields only (no tokens/secrets)
          const repositoryFields = publicRepositoryFields(sessionMetadata);
          return {
            sessionId: sessionMetadata.identity.sessionId,
            kiloSessionId: sessionMetadata.auth.kiloSessionId,
            userId: sessionMetadata.identity.userId,
            orgId: sessionMetadata.identity.orgId,
            environmentId: sessionMetadata.environment?.environmentId,
            sandboxId,
            ...auxiliaryMetadata,
            createdOnPlatform:
              sessionMetadata.identity.createdOnPlatform ?? auxiliaryMetadata?.createdOnPlatform,
            title,
            totalCostMicrodollars,
            updateCursor,

            ...(worktreeId
              ? {
                  worktreeId,
                  parentSessionId: worktreeOwnership?.parentSessionId ?? null,
                  cloudAgentSessionScopeId: worktreeOwnership?.cloudAgentSessionScopeId ?? null,
                }
              : {}),
            ...(sessionMetadata.parentCloudAgentSessionId
              ? { parentCloudAgentSessionId: sessionMetadata.parentCloudAgentSessionId }
              : {}),

            ...repositoryFields,
            // githubToken: OMITTED
            // gitToken: OMITTED

            prompt: sessionMetadata.initialMessage?.prompt,
            // mode is validated against built-in and profile runtime-agent slugs at storage time
            mode: sessionMetadata.agent?.mode,
            model: sessionMetadata.agent?.model,
            variant: sessionMetadata.agent?.variant,
            autoCommit: sessionMetadata.finalization?.autoCommit,
            upstreamBranch: sessionMetadata.repository?.upstreamBranch,
            branchName:
              sessionMetadata.workspace?.observedBranchName ??
              sessionMetadata.workspace?.branchName,
            runtimeAgents: metadataProfile.runtimeAgents?.map(agent => ({
              slug: agent.slug,
              name: agent.name,
              mode: agent.config.mode,
              hidden: agent.config.hidden,
              disable: agent.config.disable,
              model: agent.config.model ?? undefined,
              variant: agent.config.variant,
            })),

            // Preserve the execution-shaped public field using only current
            // message-native activity; stranded execution-era rows are not current work.
            execution: currentWork
              ? {
                  id: currentWork.messageId,
                  status: currentWork.status,
                  startedAt: sessionMetadata.lifecycle.timestamp,
                  lastHeartbeat: null,
                  processId: null,
                  error: null,
                  health: currentWork.health,
                }
              : null,

            ...(sessionMetadata.environment
              ? {
                  environment: {
                    environmentId: sessionMetadata.environment.environmentId,
                    configurationRevision: sessionMetadata.environment.configurationRevision,
                  },
                }
              : {}),
            ...(latestPreparation
              ? { latestPreparation: latestPreparationFacts(latestPreparation) }
              : {}),
            ...(sessionMetadata.workspace
              ? {
                  egress: {
                    mode: sessionMetadata.workspace.egressMode ?? 'unrestricted',
                    ...(sessionMetadata.workspace.egressAllowlist === undefined
                      ? {}
                      : { allowlist: sessionMetadata.workspace.egressAllowlist }),
                    audit: sessionMetadata.workspace.egressAudit === true,
                  },
                }
              : {}),

            // Lifecycle timestamps (critical for idempotency)
            preparedAt: sessionMetadata.lifecycle.preparedAt,
            initiatedAt: sessionMetadata.lifecycle.initiatedAt,

            // Whether this session's route is ready to accept a terminal.
            // A session without a found snapshot falls back to having been
            // prepared at least once.
            routeReady: routeReady ?? Boolean(sessionMetadata.lifecycle.preparedAt),

            // Session Sync refused this chat's hosted creation, so its history is not saved.
            ...(hostedStorageLimit ? { hostedStorageLimit: true } : {}),

            // callbackTarget is intentionally NOT returned: it may carry
            // service-to-service auth headers and is reachable by the
            // session's owning user via the web tRPC surface.

            initialMessageId: sessionMetadata.initialMessage?.id,

            timestamp: sessionMetadata.lifecycle.timestamp,
            version: sessionMetadata.lifecycle.version,
            latestEventId,
          };
        });
      }),

    getSandboxStatus: protectedProcedure
      .input(GetSandboxStatusInput)
      .output(GetSandboxStatusOutput)
      .query(async ({ input, ctx }) => {
        const sessionId = input.cloudAgentSessionId as SessionId;
        await requireCurrentSessionAccess({
          env: ctx.env,
          kiloUserId: ctx.userId,
          cloudAgentSessionId: sessionId,
          expectedOrganizationId: expectedSessionOrganizationId(ctx),
        });

        try {
          return GetSandboxStatusOutput.parse(
            await getSandboxSessionStub(ctx.env, ctx.userId, sessionId).getSandboxStatus()
          );
        } catch {
          return {
            status: 'unknown',
            provider: 'Unknown',
            observedAt: Date.now(),
            detailCode: 'status_unavailable',
            inactivityTimeoutMs: null,
            estimatedSleepAt: null,
          };
        }
      }),

    getSessionHealth: protectedProcedure
      .input(GetSessionHealthInput)
      .output(GetSessionHealthOutput)
      .mutation(async ({ input, ctx, signal }) => {
        return withLogTags({ source: 'getSessionHealth' }, async () => {
          const sessionId = input.cloudAgentSessionId as SessionId;
          const { userId, env } = ctx;

          logger.setTags({ userId, sessionId });
          await requireCurrentSessionAccess({
            env,
            kiloUserId: userId,
            cloudAgentSessionId: sessionId,
            expectedOrganizationId: expectedSessionOrganizationId(ctx),
          });
          const botMetadata = await authorizeBotExecution(ctx, sessionId, 'health');

          const budget = createDOReplayBudget(signal);
          let metadata: CloudAgentSessionState | null | undefined = botMetadata;
          if (metadata === undefined) {
            metadata = await readSessionDO(
              env,
              userId,
              sessionId,
              'getMetadata',
              async (stub): Promise<CloudAgentSessionState | null> => stub.getMetadata(),
              budget
            );
          }

          if (!metadata) {
            logger.info('Session not found');
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Session not found',
            });
          }

          const sandboxId: SandboxId =
            metadata.workspace?.sandboxId ??
            (await generateSandboxId(metadata.identity.sessionId, {
              createdOnPlatform: metadata.identity.createdOnPlatform,
            }));

          logger.setTags({ sandboxId, orgId: metadata.identity.orgId ?? '(personal)' });

          const activeMessageWork = await (async (): Promise<{
            messageId: string;
            status: 'pending' | 'running';
            health: 'healthy' | 'stale';
          } | null> => {
            const snapshot = await readSessionDO(
              env,
              userId,
              sessionId,
              'getSession',
              async stub => stub.getSession(),
              budget
            );
            if (snapshot.type !== 'found') return null;
            const accepted = snapshot.messages.find(message => message.state === 'accepted');
            const queued = snapshot.messages.find(message => message.state === 'queued');
            return accepted
              ? { messageId: accepted.messageId, status: 'running', health: 'healthy' }
              : queued
                ? { messageId: queued.messageId, status: 'pending', health: 'healthy' }
                : null;
          })();
          const activeExecutionId = activeMessageWork?.messageId;
          const activeExecutionStatus = activeMessageWork?.status;
          const executionHealth = activeMessageWork?.health ?? 'none';

          const sandboxStatus: 'healthy' | 'destroyed' | 'unreachable' | 'unknown' =
            await (async (): Promise<'healthy' | 'destroyed' | 'unreachable' | 'unknown'> => {
              try {
                const snapshot = await getSandboxSessionStub(
                  env,
                  userId,
                  sessionId
                ).getSandboxStatus();
                return sandboxStatusFromLifecycle(snapshot.status);
              } catch (error) {
                logger
                  .withFields({ error: error instanceof Error ? error.message : String(error) })
                  .warn('Sandbox status read failed');
                return 'unknown';
              }
            })();

          const storedAllocation = metadata.workspace?.sandboxAllocation;
          // Continuation reuses only compute the owner can still select. The
          // default placement needs no check, and a non-review session has no
          // review allocation to authorize.
          const isCodeReviewSession =
            metadata.identity.billingOrigin === CODE_REVIEW_PLATFORM ||
            metadata.identity.createdOnPlatform === CODE_REVIEW_PLATFORM;
          let sandboxAllocationAuthorized: boolean | undefined;
          if (isCodeReviewSession) {
            if (storedAllocation === undefined) {
              sandboxAllocationAuthorized = true;
            } else {
              try {
                const owner = {
                  userId: metadata.identity.userId,
                  ...(metadata.identity.orgId === undefined
                    ? {}
                    : { orgId: metadata.identity.orgId }),
                };
                // Reuse needs an allocation the owner can use now.
                const capabilities = await getSandboxSelectionCapabilities(env, owner, {
                  ...(metadata.repository === undefined
                    ? {}
                    : { repositoryType: metadata.repository.type }),
                  capability: 'review',
                  ...(ctx.executionCtx === undefined ? {} : { ctx: ctx.executionCtx }),
                });
                sandboxAllocationAuthorized = isSandboxAllocationAvailable(
                  capabilities,
                  storedAllocation
                );
              } catch (error) {
                // Keep authorization fail-closed, but make a failed lookup
                // distinguishable from a revoked allocation in telemetry.
                logger
                  .withFields({
                    logTag: 'sandbox_allocation_authorization_lookup_failed',
                    orgId: metadata.identity.orgId ?? '(personal)',
                    sandboxAllocation: storedAllocation,
                    error: error instanceof Error ? error.message : String(error),
                  })
                  .warn('Sandbox allocation authorization lookup failed');
                sandboxAllocationAuthorized = false;
              }
            }
          }

          return {
            cloudAgentSessionId: sessionId,
            sandboxId,
            sandboxStatus,
            executionHealth,
            activeExecutionId: activeExecutionId ?? undefined,
            activeExecutionStatus,
            ...(storedAllocation === undefined ? {} : { sandboxAllocation: storedAllocation }),
            ...(sandboxAllocationAuthorized === undefined ? {} : { sandboxAllocationAuthorized }),
          };
        });
      }),

    getMessageResult: cloudAgentMessageResultReadProcedure
      .input(GetMessageResultInput)
      .output(GetMessageResultOutput)
      .query(async ({ input, ctx, signal }) => {
        return withLogTags({ source: 'getMessageResult' }, async () => {
          const sessionId = input.cloudAgentSessionId as SessionId;
          const { env, utsSessionReaderUserId, utsSessionReaderOrganizationId } = ctx;
          const userId = utsSessionReaderUserId ?? ctx.userId;
          if (
            utsSessionReaderUserId !== undefined &&
            utsSessionReaderOrganizationId === undefined
          ) {
            // A personal scoped read names no organization: the session must belong to the
            // verified subject and carry no organization.
            if (input.organizationId !== undefined) {
              throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
            }
            await requireCurrentSessionAccess({
              env,
              kiloUserId: userId,
              cloudAgentSessionId: sessionId,
              expectedOrganizationId: null,
              validatedSessionAccess: ctx.validatedSessionAccess,
            });
          } else if (utsSessionReaderUserId !== undefined) {
            const org = utsSessionReaderOrganizationId;
            if (
              org === undefined ||
              !sameOrganizationId(input.organizationId, org) ||
              !input.expectedWorktreeId
            ) {
              throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
            }
            const [session] = await getPgDb(env)
              .select({ worktreeId: cli_sessions_v2.cloud_agent_worktree_id })
              .from(cli_sessions_v2)
              .innerJoin(
                organizations,
                activeOrganizationJoinCondition(cli_sessions_v2.organization_id)
              )
              .innerJoin(
                organization_memberships,
                organizationMembershipJoinCondition({
                  kiloUserId: userId,
                  organizationIdColumn: cli_sessions_v2.organization_id,
                })
              )
              .where(
                and(
                  eq(cli_sessions_v2.kilo_user_id, userId),
                  eq(cli_sessions_v2.organization_id, org),
                  eq(cli_sessions_v2.cloud_agent_session_id, sessionId)
                )
              )
              .limit(1)
              .catch(cause => {
                throw new TRPCError({
                  code: 'SERVICE_UNAVAILABLE',
                  message: 'Session access is temporarily unavailable',
                  cause,
                });
              });
            if (!session) {
              throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
            }
            if (session.worktreeId !== input.expectedWorktreeId) {
              throw new TRPCError({
                code: 'PRECONDITION_FAILED',
                message: 'The destination chat is no longer in this worktree',
              });
            }
          } else {
            await requireCurrentSessionAccess({
              env,
              kiloUserId: userId,
              cloudAgentSessionId: sessionId,
              expectedOrganizationId: expectedSessionOrganizationId(ctx),
              validatedSessionAccess: ctx.validatedSessionAccess,
            });
          }
          const response: MessageResultRPCResponse = await readSessionDO(
            env,
            userId,
            sessionId,
            'getMessageResult',
            async stub => stub.getMessageResult(input.messageId),
            createDOReplayBudget(signal)
          );
          if (response.type === 'session-not-found') {
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
          }
          if (response.type === 'message-not-found') {
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Message not found' });
          }
          if (response.type === 'state-invalid') {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Message result unavailable',
            });
          }

          return response.result;
        });
      }),

    /** The preparation attempts a stream replay builds, so the first page can show them. */
    getPreparationAttempts: cloudAgentPreparationReadProcedure
      .input(GetSessionInput)
      .query(async ({ input, ctx, signal }) => {
        return withLogTags({ source: 'getPreparationAttempts' }, async () => {
          const sessionId = input.cloudAgentSessionId as SessionId;
          const { env, utsSessionReaderUserId } = ctx;
          const userId = utsSessionReaderUserId ?? ctx.userId;
          await requireCurrentSessionAccess({
            env,
            kiloUserId: userId,
            cloudAgentSessionId: sessionId,
            expectedOrganizationId:
              utsSessionReaderUserId === undefined
                ? expectedSessionOrganizationId(ctx)
                : (ctx.utsSessionReaderOrganizationId ?? null),
          });
          const attempts: PreparationAttempt[] = await readSessionDO(
            env,
            userId,
            sessionId,
            'getPreparationAttempts',
            stub => stub.getPreparationAttempts(),
            createDOReplayBudget(signal)
          );
          return attempts;
        });
      }),

    /**
     * Health check endpoint
     */
    health: publicProcedure.query(() => {
      return {
        status: 'ok',
        timestamp: new Date().toISOString(),
        version: '1.0.0-trpc',
      };
    }),
  };
}
