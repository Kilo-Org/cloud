/**
 * Legacy session preparation handlers - kept as thin proxies for existing
 * callers that still chain `prepareSession` + `initiateFromKilocodeSessionV2`,
 * or that pass `autoInitiate: true` to enqueue the initial message in one
 * call (apps/web NewSessionPanel, mobile session manager).
 *
 * `prepareSession` registers full session metadata and returns immediately in
 * the retained split flow. When `autoInitiate: true`, it delegates creation and
 * canonical initial admission to the same grouped primitive used by `start`.
 *
 * `updateSession` is retained because `services/code-review-infra` still
 * uses it to rewrite `callbackTarget` before a session-continuation
 * `sendMessageV2`. It will be removed once that flow migrates to an
 * execution-scoped callback target override on `send`.
 */
import { TRPCError } from '@trpc/server';
import {
  isWorkspaceCallbackTargetUrl,
  parseWorkspaceSessionCallbackTarget,
  WORKSPACE_SESSION_CALLBACK_PREFIX,
} from '@kilocode/worker-utils/cloud-agent-authority';
import { SECURITY_AGENT_PLATFORM } from '@kilocode/worker-utils/security-auto-analysis-policy';
import { SIDEBAR_PARENT_ADMISSION_HEADER } from '@kilocode/worker-utils/workspace-sidebar-grant';
import type * as z from 'zod';
import { logger, withLogTags } from '../../logger.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import { getWorkspaceStub } from '../../control-plane/workspace/workspace-stub.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import { expectedSessionOrganizationId } from '../../hosted-tenant.js';
import { sameOrganizationId } from '../../shared/organization-id.js';
import { matchesProviderReviewRef } from '../../shared/git-branch.js';
import type { TRPCContext } from '../../types.js';
import type { SessionMetadata } from '../../persistence/session-metadata.js';

import { internalApiProtectedProcedure } from '../auth.js';
import {
  PrepareSessionInput,
  PrepareSessionOutput,
  UpdateSessionInput,
  UpdateSessionOutput,
} from '../schemas.js';
import {
  automationRepositoryIdentity,
  registerNewSession,
  startNewSession,
  createSessionWithLedger,
} from '../../session/session-registration.js';
import type { SessionCreateRequest } from '../../session/session-requests.js';
import { preflightSessionCreation } from './session-creation-preflight.js';
import { authorizeBotSession, botGrantDenied } from '../../bot-work-grant.js';
import { authorizeBotExecution } from './session-execution.js';
import { WEBHOOK_WORKLOAD } from '../../internal-service-auth.js';
import {
  CODE_REVIEW_PLATFORM,
  CODE_REVIEW_REPLAY_PLATFORM,
  CODE_REVIEW_REPLAY_WORKLOAD,
  CODE_REVIEW_WORKLOAD,
  isCodeReviewReplayOrigin,
  isTrustedCodeReviewAllocationOrigin,
  isTrustedCodeReviewReplayOrigin,
  isUnattendedReadOnlyReviewOrigin,
} from '../../session-identity.js';

type SessionPrepareHandlers = {
  prepareSession: typeof prepareSessionHandler;
  updateSession: typeof updateSessionHandler;
};

type CallbackTarget = z.infer<typeof PrepareSessionInput>['callbackTarget'];
type PrepareInput = z.infer<typeof PrepareSessionInput>;

async function loadCallbackSession(
  ctx: TRPCContext,
  userId: string,
  sessionId: string
): Promise<SessionMetadata | null> {
  return getSandboxSessionStub(ctx.env, userId, sessionId).getMetadata();
}

/**
 * Keeps a callback inside the workspace that launched the child. The
 * `cloud-agent-context` line in the invoking chat names the session that
 * should receive the result.
 */
async function validateCallbackTarget(
  ctx: TRPCContext,
  target: CallbackTarget
): Promise<CallbackTarget> {
  if (!target) return target;
  const isWorkspaceUrl = target.url.startsWith(WORKSPACE_SESSION_CALLBACK_PREFIX);
  if (!isWorkspaceCallbackTargetUrl(target.url)) {
    if (isWorkspaceUrl || target.url.startsWith('session:')) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Unsupported callback target' });
    }
    return target;
  }
  const authority = ctx.cloudAgentAuthority;
  if (!authority) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'A workspace callback requires a session launched by a Cloud Agent parent',
    });
  }
  const targetSessionId = parseWorkspaceSessionCallbackTarget(target.url);
  const sessionId = targetSessionId ?? target.launchingSessionId;
  const [targetSession, workspace] = await Promise.all([
    sessionId === undefined ? null : loadCallbackSession(ctx, authority.ownerId, sessionId),
    getWorkspaceStub(ctx.env, authority.ownerId, authority.parentSessionId).describe(),
  ]);
  if (targetSessionId === null && workspace.worktreeId === null) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'A new-chat callback requires a worktree',
    });
  }
  if (
    workspace.state !== 'active' ||
    !sameOrganizationId(workspace.organizationId, authority.organizationId)
  ) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Callback workspace is not available' });
  }
  if (sessionId === undefined) return { url: target.url };
  if (
    !targetSession ||
    targetSession.identity.sessionId !== sessionId ||
    targetSession.identity.userId !== authority.ownerId ||
    !sameOrganizationId(targetSession.identity.orgId, authority.organizationId) ||
    targetSession.allowSubagentSessions !== true
  ) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Callback session is not available' });
  }
  const worktreeId = workspace.worktreeId;
  if (
    worktreeId === null
      ? sessionId !== authority.parentSessionId
      : targetSession.workspace?.worktreeId !== worktreeId
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Callback session is outside the child workspace',
    });
  }
  await requireCurrentSessionAccess({
    env: ctx.env,
    kiloUserId: authority.ownerId,
    cloudAgentSessionId: sessionId,
    expectedOrganizationId: targetSession.identity.orgId ?? null,
    expectedKiloSessionId: targetSession.auth.kiloSessionId,
  });
  return {
    url: target.url,
    ...(targetSessionId === null ? { launchingSessionId: sessionId } : {}),
  };
}

export function prepareInputToSessionCreateRequest(input: PrepareInput): SessionCreateRequest {
  const gitUrl = input.gitUrl;
  if (!input.githubRepo && !gitUrl) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Must provide either githubRepo or gitUrl',
    });
  }
  let repository: SessionCreateRequest['repository'];
  if (input.githubRepo) {
    repository = {
      type: 'github',
      repo: input.githubRepo,
      githubAccessPurpose: input.githubAccessPurpose ?? 'workflow',
      ...(input.githubIntegrationId ? { githubIntegrationId: input.githubIntegrationId } : {}),
      ...(input.githubRepositoryId !== undefined
        ? { githubRepositoryId: input.githubRepositoryId }
        : {}),
      ...(input.allowUserAuthorization === undefined
        ? {}
        : { allowUserAuthorization: input.allowUserAuthorization }),
      ...(input.githubPullRequestNumber !== undefined
        ? { pullRequestNumber: input.githubPullRequestNumber }
        : {}),
      ...(input.githubExpectedHeadSha === undefined
        ? {}
        : { expectedHeadSha: input.githubExpectedHeadSha }),
      branch: input.upstreamBranch,
    };
  } else {
    if (!gitUrl) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Must provide either githubRepo or gitUrl',
      });
    }
    if (input.platform === 'gitlab') {
      repository = {
        type: 'gitlab',
        url: gitUrl,
        ...(input.gitlabMergeRequestIid === undefined
          ? {}
          : { mergeRequestIid: input.gitlabMergeRequestIid }),
        branch: input.upstreamBranch,
      };
    } else if (
      input.platform === 'bitbucket' &&
      input.bitbucketWorkspaceUuid &&
      input.bitbucketRepositoryUuid
    ) {
      repository = {
        type: 'bitbucket',
        url: gitUrl,
        workspaceUuid: input.bitbucketWorkspaceUuid,
        repositoryUuid: input.bitbucketRepositoryUuid,
        bitbucketIntegrationId: input.bitbucketIntegrationId,
        ...(input.bitbucketPullRequestId !== undefined &&
        input.bitbucketExpectedHeadSha !== undefined
          ? {
              reviewTarget: {
                pullRequestId: input.bitbucketPullRequestId,
                expectedHeadSha: input.bitbucketExpectedHeadSha,
              },
            }
          : {}),
        branch: input.upstreamBranch,
      };
    } else {
      repository = {
        type: 'git',
        url: gitUrl,
        token: input.gitToken,
        branch: input.upstreamBranch,
      };
    }
  }

  if (
    input.createdOnPlatform === CODE_REVIEW_PLATFORM &&
    input.reviewBaseBranch &&
    (repository.type === 'github' || repository.type === 'gitlab') &&
    matchesProviderReviewRef(repository.type, repository.branch ?? '')
  ) {
    repository.reviewBaseBranch = input.reviewBaseBranch;
  }

  repository = {
    ...repository,
    ...(input.baseBranch === undefined ? {} : { baseBranch: input.baseBranch }),
    ...(input.baseSha === undefined ? {} : { baseSha: input.baseSha }),
  };

  const initialTurn: SessionCreateRequest['initialTurn'] =
    input.cloneFromKiloSessionId !== undefined
      ? undefined
      : input.initialPayload?.type === 'command'
        ? {
            type: 'command',
            id: input.initialMessageId,
            command: input.initialPayload.command,
            arguments: input.initialPayload.arguments,
            attachments: input.attachments,
          }
        : {
            type: 'prompt',
            prompt: input.prompt,
            attachments: input.attachments,
            id: input.initialMessageId,
          };

  return {
    initialTurn,
    agent: {
      mode: input.mode,
      model: input.model,
      variant: input.variant,
    },
    repository,
    ...(input.parentWorktreeId === undefined ? {} : { parentWorktreeId: input.parentWorktreeId }),
    runtime:
      input.sandboxAllocation !== undefined ||
      input.egressMode !== undefined ||
      input.egressAllowlist !== undefined ||
      input.egressAudit !== undefined
        ? {
            sandboxAllocation: input.sandboxAllocation,
            egressMode: input.egressMode,
            egressAllowlist: input.egressAllowlist,
            egressAudit: input.egressAudit,
          }
        : undefined,
    clone: input.cloneFromKiloSessionId
      ? {
          cloneFromKiloSessionId: input.cloneFromKiloSessionId,
          ...(input.cloneUpToMessageId ? { cloneUpToMessageId: input.cloneUpToMessageId } : {}),
        }
      : undefined,
    profile: {
      id: input.profileId,
      overrides: {
        envVars: input.envVars,
        encryptedSecrets: input.encryptedSecrets,
        setupCommands: input.setupCommands,
        mcpServers: input.mcpServers,
        runtimeSkills: input.runtimeSkills,
        runtimeAgents: input.runtimeAgents,
        appendSystemPrompt: input.appendSystemPrompt,
      },
      ...(input.kiloCommands ? { resolved: { kiloCommands: input.kiloCommands } } : {}),
    },
    finalization: {
      autoCommit: input.autoCommit,
      autoBranch: input.autoBranch,
      condenseOnComplete: input.condenseOnComplete,
      gateThreshold: input.gateThreshold,
    },
    ...(input.requestedEnvironment ? { requestedEnvironment: input.requestedEnvironment } : {}),
    ...(input.environmentSetupRunId ? { environmentSetupRunId: input.environmentSetupRunId } : {}),
    ...(input.verificationOf ? { verificationOf: input.verificationOf } : {}),
    ...(input.requireEnvironmentChoice ? { requireEnvironmentChoice: true as const } : {}),
    options: {
      callbackTarget: input.callbackTarget,
      kilocodeOrganizationId: input.kilocodeOrganizationId,
      createdOnPlatform: input.createdOnPlatform,
      clientProvenance: input.clientProvenance,
      ...(input.workspaceContinuation ? { workspaceContinuation: true } : {}),
      shallow: input.shallow,
      operationKey: input.operationKey,
      kiloSessionId: 'kiloSessionId' in input ? input.kiloSessionId : undefined,
    },
  };
}

/** Origins that select a specialized sandbox or billing, and the one Worker that owns each. */
const SERVICE_OWNED_ORIGINS: ReadonlyMap<string, string> = new Map([
  [CODE_REVIEW_PLATFORM, CODE_REVIEW_WORKLOAD],
  [CODE_REVIEW_REPLAY_PLATFORM, CODE_REVIEW_REPLAY_WORKLOAD],
  [SECURITY_AGENT_PLATFORM, 'security-auto-analysis'],
  ['security-remediation', 'security-auto-analysis'],
  ['webhook', WEBHOOK_WORKLOAD],
  ['scheduled', WEBHOOK_WORKLOAD],
]);

/**
 * The origin becomes the session's billing origin and selects its defaults, so a verified service
 * may claim only an origin it owns. Web owns every other origin, such as `cloud-agent-web` and the
 * chat platforms. A bot grant carries its own checked platform. The shared internal key and the
 * local `dev-stack` token name no single service, so they keep every origin.
 */
function mayClaimOrigin(ctx: TRPCContext, origin: string | undefined): boolean {
  const workload = ctx.internalServiceWorkload;
  if (origin === undefined || ctx.botWorkGrant !== undefined) return true;
  if (workload === undefined || workload === 'dev-stack') return true;
  return (SERVICE_OWNED_ORIGINS.get(origin) ?? 'web') === workload;
}

export function createSessionPrepareHandlers(): SessionPrepareHandlers {
  return {
    prepareSession: prepareSessionHandler,
    updateSession: updateSessionHandler,
  };
}

/**
 * Prepare a new session for later initiation.
 *
 * Registers session metadata in the DO for lazy preparation.
 * Returns immediately; the caller is expected to follow up with
 * `initiateFromKilocodeSessionV2` to queue the initial message - or switch
 * to the unified `start` endpoint which does both in one call.
 */
const prepareSessionHandler = internalApiProtectedProcedure
  .input(PrepareSessionInput)
  .output(PrepareSessionOutput)
  .mutation(async ({ input, ctx }) => {
    return withLogTags({ source: 'prepareSession' }, async () => {
      if (
        input.workspaceContinuation &&
        (ctx.cloudAgentAuthority !== undefined ||
          ctx.botId !== undefined ||
          ctx.botWorkGrant !== undefined)
      ) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Workspace continuation requires a user session',
        });
      }
      const utsPrepareBearer = ctx.utsPrepareBearer;
      if (
        utsPrepareBearer !== undefined &&
        !sameOrganizationId(ctx.utsSessionReaderOrganizationId, input.kilocodeOrganizationId)
      ) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Organization does not match the credential',
        });
      }
      if (
        ctx.botWorkGrant &&
        (input.autoInitiate === true ||
          !sameOrganizationId(
            input.kilocodeOrganizationId,
            ctx.botWorkGrant.binding.organizationId
          ) ||
          (input.createdOnPlatform !== undefined &&
            input.createdOnPlatform !== ctx.botWorkGrant.platform))
      )
        throw botGrantDenied();
      const sidebarAdmission = ctx.request.headers.get(SIDEBAR_PARENT_ADMISSION_HEADER);
      if (
        sidebarAdmission !== null &&
        (ctx.cloudAgentAuthority !== undefined ||
          ctx.botId !== undefined ||
          ctx.botWorkGrant !== undefined ||
          sidebarAdmission.length === 0 ||
          sidebarAdmission.length > 8192)
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace authority denied' });
      }
      if (!mayClaimOrigin(ctx, input.createdOnPlatform)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Session origin denied' });
      }
      const callbackTarget = await validateCallbackTarget(ctx, input.callbackTarget);
      const request = prepareInputToSessionCreateRequest({
        ...input,
        callbackTarget,
        createdOnPlatform: ctx.botWorkGrant?.platform ?? input.createdOnPlatform,
      });
      // The prepare schema accepts an allocation with any origin, so this is the
      // one place that proves the caller may combine it with code review. A
      // public request keeps the previous rejection; only the code-review
      // Worker's service token or its `code-review` bot grant admits it.
      if (
        request.runtime?.sandboxAllocation !== undefined &&
        isUnattendedReadOnlyReviewOrigin(request.options?.createdOnPlatform) &&
        !(isCodeReviewReplayOrigin(request.options?.createdOnPlatform)
          ? isTrustedCodeReviewReplayOrigin({
              ...(ctx.internalServiceWorkload === undefined
                ? {}
                : { internalServiceWorkload: ctx.internalServiceWorkload }),
            })
          : isTrustedCodeReviewAllocationOrigin({
              ...(ctx.internalServiceWorkload === undefined
                ? {}
                : { internalServiceWorkload: ctx.internalServiceWorkload }),
              ...(ctx.botWorkGrant === undefined
                ? {}
                : { botGrantPlatform: ctx.botWorkGrant.platform }),
            }))
      ) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Sandbox allocation cannot be combined with code review',
        });
      }
      const grant = ctx.botWorkGrant;
      if (grant && 'scope' in grant.binding) {
        if (!grant.launch || request.clone || request.options?.kiloSessionId !== undefined)
          throw botGrantDenied();
        await authorizeBotSession({
          env: ctx.env,
          ctx: ctx.executionCtx,
          binding: grant.binding,
          sessionId: grant.launch.sessionId,
          phase: 'prepare',
          repository: automationRepositoryIdentity(request.repository),
        });
      }
      if (ctx.cloudAgentAuthority) {
        request.parentCloudAgentSessionId = ctx.cloudAgentAuthority.parentSessionId;
        if (request.options?.operationKey === undefined) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'operation_key_required' });
        }
      }
      const requestWithProfile = await preflightSessionCreation(
        request,
        ctx,
        'prepareSession',
        resolvedRequest => {
          if (
            resolvedRequest.initialTurn !== undefined &&
            resolvedRequest.initialTurn.type === 'command' &&
            resolvedRequest.initialTurn.attachments !== undefined
          ) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Attachments cannot be attached to slash commands',
            });
          }
        }
      );

      const operationKey = requestWithProfile.options?.operationKey;
      const registrationContext = {
        env: ctx.env,
        executionCtx: ctx.executionCtx,
        signal: ctx.request.signal,
        userId: ctx.userId,
        authToken: ctx.authToken,
        botId: ctx.botId,
        cloudAgentAuthority: ctx.cloudAgentAuthority,
        utsPrepareBearer,
        botWorkGrant: ctx.botWorkGrant,
        hostedTenant: ctx.hostedTenant,
        legacyTokenOrganizationId: ctx.legacyTokenOrganizationId,
        utsSessionReaderOrganizationId: ctx.utsSessionReaderOrganizationId,
        ...(ctx.internalServiceWorkload === undefined
          ? {}
          : { internalServiceWorkload: ctx.internalServiceWorkload }),
        ...(sidebarAdmission === null ? {} : { sidebarAdmission }),
      };
      const billingOrigin = {
        billingOrigin: ctx.cloudAgentAuthority
          ? 'cloud-agent'
          : requestWithProfile.options?.createdOnPlatform,
      };
      // Workspace continuation uses the ledger to register and clone without a turn.
      const createImmediately = input.workspaceContinuation || input.autoInitiate === true;
      const result =
        createImmediately && operationKey
          ? await createSessionWithLedger(requestWithProfile, registrationContext, {
              ...billingOrigin,
              operationKey,
              startedAt: Date.now(),
            })
          : createImmediately
            ? await startNewSession(requestWithProfile, registrationContext, billingOrigin)
            : await registerNewSession(requestWithProfile, registrationContext, {
                ...billingOrigin,
                signal: ctx.request.signal,
              });
      if (sidebarAdmission !== null && 'replayed' in result && result.replayed === true) {
        await getSandboxSessionStub(
          ctx.env,
          ctx.userId,
          result.cloudAgentSessionId
        ).assertRegisteredSidebarParent(sidebarAdmission);
      }

      const response = {
        cloudAgentSessionId: result.cloudAgentSessionId,
        kiloSessionId: result.kiloSessionId,
        ...(result.worktreeId === undefined ? {} : { worktreeId: result.worktreeId }),
      };
      if ('replayed' in result && result.replayed === true) {
        return { ...response, replayed: true };
      }
      return response;
    });
  });

/**
 * Update a prepared (but not yet initiated) session.
 *
 * Retained for `services/code-review-infra` which rewrites `callbackTarget`
 * on session continuation. Not used by any apps/web flow.
 *
 * Protected by internal API authentication.
 */
const updateSessionHandler = internalApiProtectedProcedure
  .input(UpdateSessionInput)
  .output(UpdateSessionOutput)
  .mutation(async ({ input, ctx }) => {
    return withLogTags({ source: 'updateSession' }, async () => {
      const callbackUrl = input.callbackTarget?.url;
      if (callbackUrl?.startsWith('session:')) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Unsupported callback target' });
      }
      if (callbackUrl?.startsWith('workspace:')) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            'A workspace callback can only be set when a Cloud Agent parent launches a session',
        });
      }
      logger.setTags({
        cloudAgentSessionId: input.cloudAgentSessionId,
        userId: ctx.userId,
      });
      logger.info('Updating session');

      if (ctx.botWorkGrant === undefined) {
        await requireCurrentSessionAccess({
          env: ctx.env,
          kiloUserId: ctx.userId,
          cloudAgentSessionId: input.cloudAgentSessionId,
          expectedOrganizationId: expectedSessionOrganizationId(ctx),
        });
      }
      await authorizeBotExecution(ctx, input.cloudAgentSessionId, 'continue', undefined, true);
      const stub = getSandboxSessionStub(ctx.env, ctx.userId, input.cloudAgentSessionId);

      const result = await stub.tryUpdate({ callbackTarget: input.callbackTarget });

      if (!result.success) {
        logger.withFields({ error: result.error }).error('Failed to update session');
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: result.error ?? 'Failed to update session',
        });
      }

      logger.info('Session updated successfully');

      return { success: true };
    });
  });
