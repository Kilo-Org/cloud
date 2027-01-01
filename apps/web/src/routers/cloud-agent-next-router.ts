import 'server-only';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import {
  controlPersonalRuntime,
  usesLegacyPersonalRuntimeControl,
} from '@/lib/cloud-agent-next/personal-runtime-control';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { assertSignedOrganizationScope } from '@kilocode/web-shared/routers/organizations/utils';
import { sandboxSelectionCapabilitiesSchema } from '@kilocode/worker-utils/sandbox-allocation';
import {
  createCloudAgentNextClient,
  createCloudAgentNextClientForModel,
  rethrowCloudAgentError,
  rethrowCloudAgentInterruptError,
  type CloudAgentNextClient,
  type GetSessionOutput,
} from '@/lib/cloud-agent-next/cloud-agent-client';
import { computeCloudAgentNextBalanceCheckEligibility } from '@/lib/cloud-agent-next/balance-check-eligibility';
import { isPublicRepoUrlEnabled } from '@/lib/cloud-agent-next/public-repo-url';
import { releaseRefusedSend } from '@/lib/cloud-agent-next/release-refused-send';
import { rethrowAsTerminalError } from '@/lib/cloud-agent-next/terminal-errors';
import { terminalClientFailureSchema } from '@/lib/cloud-agent-next/terminal-client-failure';
import { sandboxStatusStreamFailureSchema } from '@/lib/cloud-agent-next/sandbox-status-stream-failure';
import { chatStreamTicketFailureSchema } from '@/lib/cloud-agent-next/chat-stream-ticket-failure';
import { createWorktreeChat } from '@/lib/cloud-agent-next/worktree-chat';
import { assertSessionWorktree } from '@/lib/cloud-agent-next/worktree-review-access';
import {
  createCloudAgentControlToken,
  createCloudAgentPersonalReadToken,
} from '@/lib/cloud-agent-next/request-control-token';
import { mintWorkspaceBrowserAdmission } from '@/lib/cloud-agent-next/workspace-browser-admission';
import { WORKSPACE_PARENT_SCOPE } from '@kilocode/worker-utils/workspace-sidebar-grant';
import {
  createNativeUtsSessionClient,
  readNativeUtsSession,
  usesNativeUtsRuntimeRead,
} from '@/lib/cloud-agent-next/personal-session-read';
import {
  readPersonalUtsSession,
  readPersonalUtsStackedWorkspaceSource,
  usesPersonalUtsRuntimeRead,
  usesPersonalUtsStackedWorkspaceRead,
} from '@/lib/cloud-agent-next/personal-session-read';
import { readScopedPendingInteractions } from '@/lib/cloud-agent-next/pending-interactions';
import {
  queryScopedMessageResult,
  queryScopedPreviewOptions,
  queryScopedSessionMessagesPage,
} from '@/lib/cloud-agent-next/scoped-browser-read';
import { fetchGitHubRepositoriesForUser } from '@/lib/cloud-agent/github-integration-helpers';
import { resolveGitHubPrepareParams } from '@/lib/cloud-agent-next/github-prepare-params';
import {
  getGitLabInstanceUrlForUser,
  buildGitLabCloneUrl,
  fetchGitLabRepositoriesForUser,
} from '@/lib/cloud-agent/gitlab-integration-helpers';
import {
  fetchRepositoryUsageByKey,
  filterRepositoriesBySearch,
  paginateRepositories,
  REPOSITORY_PAGE_MAX_LIMIT,
  REPOSITORY_SEARCH_MAX_LENGTH,
  sortRepositoriesByUsage,
} from '@/lib/cloud-agent/order-repositories';
import {
  listProviderRepositoryBranches,
  ProviderBranchListingSchema,
  repositoryFullNameSchema,
} from '@/lib/cloud-agent/provider-branch-listing';
import {
  assertSuppliedRepositoryMatchesParent,
  resolveStackedWorkspacePreparation,
  resolveStackedWorkspaceSource,
  type ResolvedStackedWorkspace,
  type StackedWorkspaceRepository,
} from '@/lib/cloud-agent/stacked-workspace-preparation';
import { runWorktreeBranchOperation } from '@/lib/cloud-agent/worktree-branch-operations';
import {
  personalPrepareSessionNextSchema,
  basePrepareSessionNextOutputSchema,
  baseCreateWorktreeChatNextSchema,
  baseCreateWorktreeChatNextOutputSchema,
  baseInitiateFromPreparedSessionNextSchema,
  baseInitiateSessionNextOutputSchema,
  baseSendMessageNextSchema,
  baseGetMessageResultNextSchema,
  baseGetMessageResultNextOutputSchema,
  baseListChildSessionsNextSchema,
  baseListChildSessionsNextOutputSchema,
  baseInterruptSessionNextSchema,
  baseCancelQueuedMessageNextSchema,
  baseGetSessionNextSchema,
  baseGetSessionNextOutputSchema,
  baseGetEgressAuditNextSchema,
  baseGetEgressAuditNextOutputSchema,
  baseGetSessionMessagesPageNextSchema,
  baseGetSessionMessagesPageNextOutputSchema,
  baseGetSessionToolPartDetailNextSchema,
  baseGetSessionToolPartDetailNextOutputSchema,
  baseGetSandboxStatusNextSchema,
  baseGetSandboxStatusNextOutputSchema,
  baseGetPendingInteractionsNextSchema,
  baseGetPendingInteractionsNextOutputSchema,
  baseGetStackedWorkspaceSourceNextSchema,
  baseStackedWorkspaceSourceNextOutputSchema,
  baseSyncWorktreeBranchNextSchema,
  baseSyncWorktreeBranchNextOutputSchema,
  baseRestackWorktreeBranchNextSchema,
  baseRestackWorktreeBranchNextOutputSchema,
  baseWorktreeChangesNextSchema,
  baseWorktreeFileNextSchema,
  baseAnswerQuestionNextSchema,
  baseRejectQuestionNextSchema,
  baseAnswerPermissionNextSchema,
  baseCreateTerminalNextSchema,
  baseCreateTerminalNextOutputSchema,
  baseRefreshTerminalTicketNextSchema,
  baseRefreshTerminalTicketNextOutputSchema,
  baseResizeTerminalNextSchema,
  baseResizeTerminalNextOutputSchema,
  baseCloseTerminalNextSchema,
  baseCloseTerminalNextOutputSchema,
  baseCreatePreviewNextSchema,
  baseCreatePreviewNextOutputSchema,
  basePreviewOptionsNextOutputSchema,
  basePreviewOptionsNextSchema,
  previewTargetFromInput,
  baseListPreviewServicesNextOutputSchema,
  baseListPreviewServicesNextSchema,
  cloudAgentGetAttachmentUploadUrlSchema,
  cloudAgentGetAttachmentUploadUrlsSchema,
  cloudAgentGetAttachmentDownloadUrlSchema,
  cloudAgentReleasePendingUploadsSchema,
  baseListHostedWorkspacesNextSchema,
  baseListHostedWorkspacesNextOutputSchema,
  baseGetHostedWorkspaceNextSchema,
  baseGetHostedWorkspaceNextOutputSchema,
  baseGetHostedWorkspaceStatusNextSchema,
  baseGetHostedWorkspaceStatusNextOutputSchema,
  baseGetHostedWorkspaceChangesNextSchema,
  baseGetHostedWorkspaceChangesNextOutputSchema,
  baseRefreshHostedWorkspaceChangesNextSchema,
  baseRefreshHostedWorkspaceChangesNextOutputSchema,
  baseGetHostedWorkspaceChangeFileNextSchema,
  baseGetHostedWorkspaceChangeFileNextOutputSchema,
  baseGetHostedWorkspacePullRequestNextSchema,
  baseGetHostedWorkspacePullRequestNextOutputSchema,
  baseRefreshHostedWorkspacePullRequestNextSchema,
  baseRefreshHostedWorkspacePullRequestNextOutputSchema,
  baseGetHostedWorkspacePullRequestFileNextSchema,
  baseGetHostedWorkspacePullRequestFileNextOutputSchema,
  baseListHostedSessionsNextSchema,
  baseListHostedSessionsNextOutputSchema,
  baseGetHostedTurnResultNextSchema,
  baseGetHostedTurnResultNextOutputSchema,
} from './cloud-agent-next-schemas';
import {
  generateCloudAgentAttachmentUploadUrl,
  generateCloudAgentAttachmentUploadUrls,
  generateCloudAgentAttachmentDownloadUrl,
} from '@/lib/r2/cloud-agent-attachments';
import {
  linkAttachmentsForDispatch,
  releasePendingUploads,
} from '@/lib/r2/cloud-agent-pending-uploads';
import * as z from 'zod';
import {
  GITHUB_INTEGRATION_UNAVAILABLE_REASONS,
  PLATFORM,
} from '@/lib/integrations/core/constants';
import { mintTerminalTicket, type EntryTicketAuth } from '@/lib/cloud-agent/uts-entry-ticket';
import { issuePreviewOpen, buildPreviewUrlTemplate } from '@/lib/cloud-agent/preview-open-url';
import { verifyUserOwnsPreviewWorktree } from '@/lib/cloud-agent-next/preview-worktree-access';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { verifyUserOwnsSessionV2ByCloudAgentId } from '@/lib/cloud-agent/session-ownership';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { normalizeGitLabInstanceUrl } from '@kilocode/worker-utils/gitlab-url';
import { getBalanceForUser } from '@kilocode/web-shared/lib/user/balance';
import { APP_CLIENT_HEADER, isMobileClient } from '@kilocode/web-shared/lib/app-headers';
import {
  agentBoardSchema,
  backgroundActivityInventorySchema,
} from '@kilocode/session-ingest-contracts';
import { buildCloudAgentNextEligibility } from './cloud-agent-next-eligibility';
import {
  getWorktreeChangesOutputSchema,
  getWorktreeFileOutputSchema,
  refreshWorktreeChangesOutputSchema,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import {
  deleteWorkspaceArtifactOutputSchema,
  getWorkspaceArtifactDownloadUrlOutputSchema,
  listWorkspaceArtifactsOutputSchema,
  workspaceArtifactDeleteInputSchema,
  workspaceArtifactDownloadInputSchema,
  workspaceArtifactSessionInputSchema,
} from '@kilocode/worker-utils/cloud-agent-workspace-artifacts';
import {
  withControlPlaneReadBudget,
  controlPlaneReadBudgetMs,
} from '@/lib/control-plane-read-budget';
import {
  WORKER_CALL_REPLAY_DEADLINE_MS,
  type WorkerCallBudget,
} from '@/lib/cloud-agent-next/worker-call-scope';
import {
  readCloudAgentErrorFields,
  WORKER_SESSION_NOT_FOUND_MESSAGE,
} from '@kilocode/app-shared/cloud-agent-error';
import { observeArtifactPathRefusal } from '@kilocode/web-shared/lib/trpc/artifact-path-refusal';
import {
  CLOUD_AGENT_READ_ERRORS,
  passiveSessionReadTrpcError,
  sessionItemNotFoundError,
  sessionReadNotRegisteredError,
  sessionReadPreconditionTrpcError,
  sessionReadTrpcError,
  throwIfCallerAborted,
} from '@/lib/session-trpc-errors';

function hasRepositoryQuery(input: { search?: string; limit?: number; offset?: number }): boolean {
  return (
    input.search !== undefined ||
    input.limit !== undefined ||
    (input.offset !== undefined && input.offset !== 0)
  );
}

/**
 * Loads the provider snapshot and, when it can affect the result, the caller's
 * usage ranking. A listing without a search filter overlaps both independent
 * reads; a search filters the snapshot first so it can skip ranking entirely
 * for empty or single-repository matches.
 */
async function loadPersonalRepositoriesForListing<
  R extends { repositories: { fullName: string }[] },
>(params: {
  userId: string;
  headersList?: Headers;
  search?: string;
  fetchRepositories: () => Promise<R>;
}): Promise<{
  result: R;
  repositories: R['repositories'];
  usageByKey: Awaited<ReturnType<typeof fetchRepositoryUsageByKey>>;
}> {
  const loadUsage = () =>
    fetchRepositoryUsageByKey({
      userId: params.userId,
      organizationId: null,
      ...(params.headersList === undefined ? {} : { headersList: params.headersList }),
    });

  const search = params.search?.trim();
  if (!search) {
    const [result, usageByKey] = await Promise.all([params.fetchRepositories(), loadUsage()]);
    return { result, repositories: result.repositories, usageByKey };
  }

  const result = await params.fetchRepositories();
  const repositories = filterRepositoriesBySearch(result.repositories, search);
  const usageByKey = repositories.length <= 1 ? null : await loadUsage();
  return { result, repositories, usageByKey };
}

const WORKSPACE_ARTIFACT_NOT_FOUND_MESSAGE = 'Workspace artifact not found';
const SESSION_NOT_FOUND_MESSAGE = WORKER_SESSION_NOT_FOUND_MESSAGE;

function messageResultUnavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: CLOUD_AGENT_READ_ERRORS.messageResult,
  });
}

function sessionMessagesUnavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: CLOUD_AGENT_READ_ERRORS.sessionMessages,
  });
}

function previewOptionsUnavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Preview options are unavailable. Try again.',
  });
}

function buildTerminalUrl(params: {
  cloudAgentSessionId: string;
  ptyId: string;
  ticket: string;
}): string {
  const search = new URLSearchParams({
    cloudAgentSessionId: params.cloudAgentSessionId,
    ptyId: params.ptyId,
    ticket: params.ticket,
  });
  return `/terminal?${search.toString()}`;
}

async function createTerminalTicket(params: {
  headers: Headers | undefined;
  userId: string;
  cloudAgentSessionId: string;
  ptyId: string;
  auth?: EntryTicketAuth;
}) {
  const signed = await mintTerminalTicket(params);

  return {
    wsUrl: buildTerminalUrl({
      cloudAgentSessionId: params.cloudAgentSessionId,
      ptyId: params.ptyId,
      ticket: signed.ticket,
    }),
    ticket: signed.ticket,
    expiresAt: signed.expiresAt,
  };
}

async function assertUserOwnsSession(
  userId: string,
  cloudAgentSessionId: string,
  expectedWorktreeId?: string
): Promise<{ kiloSessionId: string }> {
  const sessionOwnership = await verifyUserOwnsSessionV2ByCloudAgentId(
    db,
    userId,
    cloudAgentSessionId
  );

  if (!sessionOwnership) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Session not found or access denied',
    });
  }
  if (expectedWorktreeId !== undefined && sessionOwnership.worktreeId !== expectedWorktreeId) {
    await assertSessionWorktree(db, {
      kiloSessionId: sessionOwnership.kiloSessionId,
      cloudAgentSessionId,
      expectedWorktreeId,
    });
  }
  return sessionOwnership;
}

type PrepareSessionGitParams = {
  githubRepo?: string;
  githubIntegrationId?: string;
  gitUrl?: string;
  platform?: 'github' | 'gitlab' | 'bitbucket';
  bitbucketWorkspaceUuid?: string;
  bitbucketRepositoryUuid?: string;
};

type PrepareSessionRepositoryResolution = {
  gitParams: PrepareSessionGitParams;
  repository: StackedWorkspaceRepository | undefined;
};

async function resolveNonStackedRepositoryParams(params: {
  userId: string;
  gitlabProject: string | undefined;
  expectedGitLabInstanceUrl: string | undefined;
  githubRepo: string | undefined;
  githubIntegrationId: string | undefined;
  publicRepoUrl: string | undefined;
}): Promise<PrepareSessionRepositoryResolution> {
  const { userId, gitlabProject, expectedGitLabInstanceUrl, githubRepo, githubIntegrationId } =
    params;

  if (gitlabProject) {
    const instanceUrl = await getGitLabInstanceUrlForUser(userId);
    if (
      expectedGitLabInstanceUrl &&
      expectedGitLabInstanceUrl !== normalizeGitLabInstanceUrl(instanceUrl)
    ) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'The connected GitLab instance does not match the source repository.',
      });
    }
    const gitUrl = buildGitLabCloneUrl(gitlabProject, instanceUrl);
    return {
      gitParams: { gitUrl, platform: PLATFORM.GITLAB },
      repository: { platform: 'gitlab', fullName: gitlabProject, canonicalUrl: gitUrl },
    };
  }

  if (params.publicRepoUrl) {
    if (!isPublicRepoUrlEnabled()) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Public repository URLs are only available in local development',
      });
    }
    const publicRepoUrl = params.publicRepoUrl;
    return {
      gitParams: { gitUrl: publicRepoUrl },
      repository: { platform: 'git', fullName: publicRepoUrl, canonicalUrl: publicRepoUrl },
    };
  }

  const gitParams = await resolveGitHubPrepareParams({
    userId,
    githubRepo,
    ...(githubIntegrationId === undefined ? {} : { githubIntegrationId }),
  });
  if (!githubRepo) return { gitParams, repository: undefined };
  return {
    gitParams,
    repository: {
      platform: 'github',
      fullName: githubRepo,
      canonicalUrl: `https://github.com/${githubRepo}`,
      ...(gitParams.githubIntegrationId
        ? { githubIntegrationId: gitParams.githubIntegrationId }
        : {}),
    },
  };
}

type SessionAuthorizationContext = {
  user: Parameters<typeof createCloudAgentControlToken>[0];
  headersList?: Headers;
};

/**
 * Session ownership and the request's control token are independent reads, so
 * they overlap. Callers must still await this before constructing a Worker
 * client or issuing any Worker RPC.
 */
async function authorizeSessionWithControlToken(
  ctx: SessionAuthorizationContext,
  cloudAgentSessionId: string,
  expectedWorktreeId?: string
): Promise<{ kiloSessionId: string; authToken: string }> {
  const [ownership, authToken] = await Promise.all([
    assertUserOwnsSession(ctx.user.id, cloudAgentSessionId, expectedWorktreeId),
    createCloudAgentControlToken(ctx.user, ctx.headersList),
  ]);
  return { ...ownership, authToken };
}

/**
 * Session ownership and a personal read token, overlapped like
 * {@link authorizeSessionWithControlToken}. The client exposes only the three hot
 * read-only Worker calls, so the read token cannot reach a write.
 */
async function authorizeSessionWithPersonalReadClient(
  ctx: Parameters<typeof createCloudAgentPersonalReadToken>[0],
  cloudAgentSessionId: string
) {
  const [, authToken] = await Promise.all([
    assertUserOwnsSession(ctx.user.id, cloudAgentSessionId),
    createCloudAgentPersonalReadToken(ctx),
  ]);
  const client = createCloudAgentNextClient(authToken);
  return {
    getWorktreeChanges: client.getWorktreeChanges.bind(client),
    getBackgroundActivity: client.getBackgroundActivity.bind(client),
    getAgentBoard: client.getAgentBoard.bind(client),
  };
}

/**
 * Personal runtime controls take the UTS path with a session-scoped grant, so
 * only callers on the legacy path may mint the request's control token here.
 */
async function authorizePersonalRuntimeControl(
  ctx: SessionAuthorizationContext & Parameters<typeof usesLegacyPersonalRuntimeControl>[0],
  sessionId: string
): Promise<string | undefined> {
  if (!usesLegacyPersonalRuntimeControl(ctx)) {
    await assertUserOwnsSession(ctx.user.id, sessionId);
    return undefined;
  }
  return (await authorizeSessionWithControlToken(ctx, sessionId)).authToken;
}

/**
 * Personal procedures refuse organization-scoped credentials before any input
 * parse or side effect.
 */
const personalProcedure = baseProcedure.use(async ({ ctx, next }) => {
  assertSignedOrganizationScope(ctx, undefined);
  return next();
});

/** Counts a path refusal from the raw request, then lets the input parse refuse it. */
const artifactProcedure = personalProcedure.use(async ({ getRawInput, next }) => {
  observeArtifactPathRefusal(await getRawInput());
  return next();
});

/**
 * Maps one hosted workspace Worker failure onto the tRPC answer clients
 * already retry, preserving the Worker's not-found and refusal codes.
 */
function rethrowHostedWorkspaceError(error: unknown): never {
  if (error instanceof TRPCClientError) {
    const { code, httpStatus } = readCloudAgentErrorFields(error);
    if (code === 'SERVICE_UNAVAILABLE' || httpStatus === 503) {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: CLOUD_AGENT_READ_ERRORS.hostedWorkspaceData,
        cause: error,
      });
    }
  }
  rethrowCloudAgentError(error);
}

async function withPersonalHostedWorkspaceClient<T>(
  ctx: SessionAuthorizationContext,
  call: (client: CloudAgentNextClient) => Promise<T>
): Promise<T> {
  const authToken = await createCloudAgentControlToken(ctx.user, ctx.headersList);
  const client = createCloudAgentNextClient(authToken);
  try {
    return await call(client);
  } catch (error) {
    rethrowHostedWorkspaceError(error);
  }
}

type PersonalSessionMessagesPageInput = z.infer<typeof baseGetSessionMessagesPageNextSchema>;

/**
 * Reads one Cloud Agent transcript page for a session whose ownership was
 * already verified. Public callers still enforce ownership before delegating.
 */
export async function readCloudAgentSessionMessagesPageForSession(
  ctx: TRPCContext,
  params: {
    rootKiloSessionId: string;
    input: PersonalSessionMessagesPageInput;
    signal?: AbortSignal;
    authToken?: string;
  }
) {
  const { rootKiloSessionId, input, signal } = params;
  const scopedSession =
    ctx.scopedUtsBrowserSession === true && ctx.cloudAgentAuthority === undefined;
  // A first page may import stored history, so the scoped path asks for the hydration scope.
  // Scoped hydration reads only the workspace root; a child session keeps the existing
  // child-history path, chosen here and never as a retry after a scoped refusal.
  const scoped =
    scopedSession &&
    (input.kiloSessionId === undefined || input.kiloSessionId === rootKiloSessionId);
  // A native UTS bearer forwards its own hydration-scoped token; a delegated authority is
  // refused here rather than falling back to the legacy control token.
  let client: Pick<CloudAgentNextClient, 'getSessionMessagesPage'> | null;
  if (ctx.userBearerFamily === 'uts') {
    if (ctx.cloudAgentAuthority !== undefined) {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: CLOUD_AGENT_READ_ERRORS.sessionMessages,
      });
    }
    client = createNativeUtsSessionClient(ctx);
  } else {
    client = scoped
      ? null
      : createCloudAgentNextClient(
          params.authToken ?? (await createCloudAgentControlToken(ctx.user, ctx.headersList))
        );
  }

  const readStartedAt = performance.now();
  try {
    return await withControlPlaneReadBudget({
      clock: ctx,
      message: CLOUD_AGENT_READ_ERRORS.sessionMessages,
      read: budget =>
        client === null
          ? queryScopedSessionMessagesPage(
              ctx,
              input,
              sessionMessagesUnavailable,
              signal === undefined ? budget : AbortSignal.any([signal, budget])
            )
          : signal === undefined
            ? client.getSessionMessagesPage(input)
            : client.getSessionMessagesPage(input, undefined, {
                signal: AbortSignal.any([signal, budget]),
              }),
    });
  } catch (error) {
    throwIfCallerAborted(signal, error);
    const mapped = sessionReadTrpcError(
      error,
      {
        notFound: SESSION_NOT_FOUND_MESSAGE,
        unavailable: CLOUD_AGENT_READ_ERRORS.sessionMessages,
      },
      { path: ctx.trpcPath, startedAt: readStartedAt }
    );
    if (mapped !== undefined) throw mapped;
    // A delegated authority call is refused by the Worker when the target is not
    // a direct child. That genuine cross-session refusal must stay an internal
    // error so it still reaches the error tracker, as it does on other delegated
    // reads. The deliberate self-target refusal is mapped to 403 by middleware.
    if (
      ctx.cloudAgentAuthority !== undefined &&
      error instanceof TRPCClientError &&
      readCloudAgentErrorFields(error).code === 'FORBIDDEN'
    ) {
      throw error;
    }
    rethrowCloudAgentError(error);
  }
}

/**
 * Cloud Agent Next Router (Personal Context)
 *
 * This router provides endpoints for the new cloud-agent-next worker that uses:
 * - V2 WebSocket-based API (no SSE streaming)
 * - New message format (Message + Part[])
 * - New modes ('plan' | 'build')
 *
 * Mutations return immediately. `initiateFromPreparedSession` and
 * `sendMessage` include execution info; streaming is handled separately via
 * the WebSocket connection.
 */
export const cloudAgentNextRouter = createTRPCRouter({
  getSandboxSelectionOptions: personalProcedure
    .input(
      z.object({
        devcontainer: z.boolean().optional(),
        repositoryType: z.enum(['github', 'gitlab', 'bitbucket', 'git']).optional(),
        repositoryFullName: z.string().min(1).max(500).optional(),
      })
    )
    .output(sandboxSelectionCapabilitiesSchema)
    .query(async ({ ctx, input }) => {
      const authToken = await createCloudAgentControlToken(ctx.user, ctx.headersList);
      return await createCloudAgentNextClient(authToken).getSandboxSelectionOptions({
        ...(input.repositoryType ? { repositoryType: input.repositoryType } : {}),
        ...(input.repositoryFullName ? { repositoryFullName: input.repositoryFullName } : {}),
      });
    }),

  /**
   * Prepare a new cloud agent session.
   *
   * Creates the DB record and cloud-agent-next DO entry in one call.
   * The session is in "prepared" state and can be initiated via
   * initiateFromPreparedSession.
   */
  prepareSession: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(personalPrepareSessionNextSchema)
    .output(basePrepareSessionNextOutputSchema)
    .mutation(async ({ ctx, input, signal }) => {
      // The mobile control plane gives the whole create 15 s from ingress. A
      // keyed create may replay one connect inside that window; a browser
      // caller has no such deadline, so only the replay is cut at it.
      const ingressAt = Date.now();
      const elapsedMs =
        ctx.controlPlaneStartedAt === undefined ? 0 : performance.now() - ctx.controlPlaneStartedAt;
      const replaySafe =
        input.autoInitiate === true &&
        typeof input.operationKey === 'string' &&
        input.operationKey.length > 0;
      const workerBudget: WorkerCallBudget | undefined = replaySafe
        ? {
            signal,
            ...(ctx.controlPlaneStartedAt === undefined
              ? { replayDeadlineAt: ingressAt + WORKER_CALL_REPLAY_DEADLINE_MS }
              : {
                  deadlineAt: ingressAt + Math.max(0, WORKER_CALL_REPLAY_DEADLINE_MS - elapsedMs),
                }),
          }
        : undefined;
      const {
        gitlabProject,
        expectedGitLabInstanceUrl,
        githubRepo,
        githubIntegrationId,
        publicRepoUrl,
        baseBranch,
        stackOnWorktreeId,
        attachments,
        ...restInput
      } = input;

      // Independent read-only preflight stages all start together; the Worker
      // client still waits for every one of them before construction.
      const repositoryPreflight =
        stackOnWorktreeId === undefined
          ? resolveNonStackedRepositoryParams({
              userId: ctx.user.id,
              gitlabProject,
              expectedGitLabInstanceUrl,
              githubRepo,
              githubIntegrationId,
              publicRepoUrl,
            }).then(resolution => ({ kind: 'resolved' as const, resolution }))
          : Promise.resolve({ kind: 'stacked' as const, worktreeId: stackOnWorktreeId });

      const [authToken, eligibility, sidebarParentAdmission, resolvedRepository] =
        await Promise.all([
          createCloudAgentControlToken(ctx.user, ctx.headersList),
          computeCloudAgentNextBalanceCheckEligibility({
            fromDb: db,
            user: ctx.user,
            modelId: input.model,
          }),
          ctx.scopedUtsBrowserSession === true &&
          !ctx.cloudAgentAuthority &&
          !ctx.headersList?.has('authorization')
            ? mintWorkspaceBrowserAdmission(ctx, WORKSPACE_PARENT_SCOPE)
            : Promise.resolve(undefined),
          repositoryPreflight,
        ]);
      const client = createCloudAgentNextClientForModel(authToken, {
        ...eligibility,
        ...(ctx.cloudAgentAuthority && { delegatedAuthority: true }),
        ...(sidebarParentAdmission === undefined ? {} : { sidebarParentAdmission }),
      });

      // Tokens are resolved inside cloud-agent-next via GIT_TOKEN_SERVICE.
      // Profile resolution (repo binding + default + explicit override) also
      // happens in cloud-agent-next; we just forward profileId and any inline
      // envVars/setupCommands/mcpServers overrides.
      let gitParams: PrepareSessionGitParams;
      let repository: StackedWorkspaceRepository | undefined;
      let stackedParent: ResolvedStackedWorkspace | undefined;

      if (resolvedRepository.kind === 'resolved') {
        gitParams = resolvedRepository.resolution.gitParams;
        repository = resolvedRepository.resolution.repository;
      } else {
        stackedParent = await resolveStackedWorkspaceSource({
          db,
          client: ctx.cloudAgentAuthority
            ? {
                getSession: id => client.getSession(id, undefined, resolvedRepository.worktreeId),
              }
            : client,
          userId: ctx.user.id,
          worktreeId: resolvedRepository.worktreeId,
        });
        assertSuppliedRepositoryMatchesParent({
          supplied: { githubRepo, githubIntegrationId, gitlabProject, publicRepoUrl },
          parent: stackedParent,
        });
        const parent = stackedParent.repository;
        repository = parent;
        if (parent.platform === 'github') {
          gitParams = {
            githubRepo: parent.fullName,
            githubIntegrationId: parent.githubIntegrationId,
            platform: PLATFORM.GITHUB,
          };
        } else if (parent.platform === 'gitlab') {
          gitParams = { gitUrl: parent.canonicalUrl, platform: PLATFORM.GITLAB };
        } else if (parent.platform === 'bitbucket') {
          const bitbucket = stackedParent.source.providerInput.bitbucketRepo;
          if (!bitbucket) {
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: 'That workspace has no Bitbucket repository identity to copy.',
            });
          }
          gitParams = {
            gitUrl: parent.canonicalUrl,
            platform: PLATFORM.BITBUCKET,
            bitbucketWorkspaceUuid: bitbucket.workspaceUuid,
            bitbucketRepositoryUuid: bitbucket.repositoryUuid,
          };
        } else {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'That workspace has no provider branch to stack on.',
          });
        }
      }

      // Every provider read that can refuse the create runs before attachment
      // rows are linked, so a refusal never strands uploaded objects.
      const stackedFields = await resolveStackedWorkspacePreparation({
        db,
        client,
        userId: ctx.user.id,
        ...(stackOnWorktreeId !== undefined ? { stackOnWorktreeId } : {}),
        ...(baseBranch !== undefined ? { baseBranch } : {}),
        ...(input.upstreamBranch !== undefined ? { upstreamBranch: input.upstreamBranch } : {}),
        ...(repository ? { repository } : {}),
        ...(stackedParent ? { parent: stackedParent } : {}),
      });

      let linkedObjectKeys: string[] = [];
      try {
        // New-session flows (mobile, continue-cloud-create) call prepareSession
        // without a follow-up sendMessage, so the attachment rows must be
        // linked before prepare can accept the session; otherwise the reaper
        // deletes new-session objects.
        linkedObjectKeys = await linkAttachmentsForDispatch(ctx.user.id, attachments);
      } catch (error) {
        rethrowCloudAgentError(error);
      }

      try {
        return await client.prepareSession(
          {
            ...restInput,
            ...gitParams,
            ...stackedFields,
            attachments,
            createdOnPlatform: 'cloud-agent-web',
            githubAccessPurpose: 'agent',
            clientProvenance: isMobileClient(ctx.headersList?.get(APP_CLIENT_HEADER))
              ? 'mobile'
              : 'browser',
          },
          workerBudget
        );
      } catch (error) {
        // Both dispatch paths route a worker's answer through the same helper,
        // which acts only on a definite refusal and only for the rows this
        // dispatch linked.
        await releaseRefusedSend({
          attachments,
          error,
          kiloUserId: ctx.user.id,
          linkedObjectKeys,
        });
        rethrowCloudAgentError(error);
      }
    }),

  createWorktreeChat: personalProcedure
    .input(baseCreateWorktreeChatNextSchema)
    .output(baseCreateWorktreeChatNextOutputSchema)
    .mutation(({ ctx, input }) =>
      createWorktreeChat({
        user: ctx.user,
        headersList: ctx.headersList,
        sourceKiloSessionId: input.sourceKiloSessionId,
        cloudAgentSessionId: input.cloudAgentSessionId,
        operationKey: input.operationKey,
        kiloSessionId: input.kiloSessionId,
        browser: {
          scopedUtsBrowserSession: ctx.scopedUtsBrowserSession,
          webSessionId: ctx.webSessionId,
          utsBrowserSession: ctx.utsBrowserSession,
        },
      })
    ),

  /**
   * Initiate a prepared session (V2 - WebSocket-based).
   *
   * Returns immediately with execution info and WebSocket URL for streaming.
   * The client connects to the streamUrl separately to receive events.
   */
  initiateFromPreparedSession: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(baseInitiateFromPreparedSessionNextSchema)
    .output(baseInitiateSessionNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.cloudAgentSessionId);
      const client = createCloudAgentNextClient(authToken);

      // No token fetch needed: prepare and initiate happen back-to-back,
      // so tokens stored during prepareSession are still fresh.
      // The DO refreshes GitHub App installation tokens internally.
      try {
        return await client.initiateFromPreparedSession({
          cloudAgentSessionId: input.cloudAgentSessionId,
        });
      } catch (error) {
        rethrowCloudAgentError(error);
      }
    }),

  /**
   * List the sessions directly created by the current workspace-scoped parent.
   * Requires the delegated parent authority; the Worker re-validates lineage.
   */
  listChildSessions: personalProcedure
    .input(baseListChildSessionsNextSchema)
    .output(baseListChildSessionsNextOutputSchema)
    .query(async ({ ctx, input }) => {
      if (ctx.cloudAgentAuthority === undefined) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Cloud Agent authority required',
        });
      }
      const authToken = await createCloudAgentControlToken(ctx.user, ctx.headersList);
      return await createCloudAgentNextClient(authToken).listChildSessions(input);
    }),

  /**
   * Send a message to an existing session (V2 - WebSocket-based).
   *
   * Returns immediately with execution info and WebSocket URL for streaming.
   * The client connects to the streamUrl separately to receive events.
   */
  sendMessage: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(baseSendMessageNextSchema)
    .output(baseInitiateSessionNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const explicitModel = input.payload.model;
      let authToken: string;
      let eligibility: { isFree: boolean; hasUserByokAvailable: boolean };
      if (explicitModel) {
        const [, token, computed] = await Promise.all([
          assertUserOwnsSession(ctx.user.id, input.cloudAgentSessionId, input.expectedWorktreeId),
          createCloudAgentControlToken(ctx.user, ctx.headersList),
          computeCloudAgentNextBalanceCheckEligibility({
            fromDb: db,
            user: ctx.user,
            modelId: explicitModel,
          }),
        ]);
        authToken = token;
        eligibility = computed;
      } else {
        const [, token] = await Promise.all([
          assertUserOwnsSession(ctx.user.id, input.cloudAgentSessionId, input.expectedWorktreeId),
          createCloudAgentControlToken(ctx.user, ctx.headersList),
        ]);
        authToken = token;
        let modelId: string | undefined;
        try {
          modelId = (
            await createCloudAgentNextClient(authToken).getSession(input.cloudAgentSessionId)
          ).model;
        } catch {
          // A failed fallback read must not bypass balance checks.
          modelId = undefined;
        }
        eligibility = modelId
          ? await computeCloudAgentNextBalanceCheckEligibility({
              fromDb: db,
              user: ctx.user,
              modelId,
            })
          : { isFree: false, hasUserByokAvailable: false };
      }
      const client = createCloudAgentNextClientForModel(authToken, {
        ...eligibility,
        ...(ctx.cloudAgentAuthority && { delegatedAuthority: true }),
      });

      // Tokens are refreshed inside cloud-agent-next (GitHub App installation
      // for GitHub, GIT_TOKEN_SERVICE for managed GitLab).
      const { attachments } = input;
      let linkedObjectKeys: string[] = [];
      try {
        // Link the attachment rows before the worker can accept the turn: the
        // link is what keeps their objects out of the abandoned-upload reaper,
        // and once the worker has answered there is no ledger work left that
        // could report an accepted send as failed.
        linkedObjectKeys = await linkAttachmentsForDispatch(ctx.user.id, attachments);
      } catch (error) {
        rethrowCloudAgentError(error);
      }

      try {
        return await client.sendMessage({
          cloudAgentSessionId: input.cloudAgentSessionId,
          payload: input.payload,
          autoCommit: input.autoCommit,
          attachments,
          messageId: input.messageId,
        });
      } catch (error) {
        // A send can fail after the worker accepted the turn, so only the rows
        // this dispatch linked are handed back, and only when the worker itself
        // refused the turn.
        await releaseRefusedSend({
          attachments,
          error,
          kiloUserId: ctx.user.id,
          linkedObjectKeys,
        });
        rethrowCloudAgentError(error);
      }
    }),

  /**
   * Read one message's lifecycle result.
   *
   * `expectedWorktreeId` is required for ordinary user calls and optional only
   * for delegated Cloud Agent authority, where the Worker re-checks direct-child
   * lineage. Ownership checks stay mandatory for both paths.
   */
  getMessageResult: personalProcedure
    .input(baseGetMessageResultNextSchema)
    .output(baseGetMessageResultNextOutputSchema.nullable())
    .query(async ({ ctx, input, signal }) => {
      if (ctx.cloudAgentAuthority === undefined && input.expectedWorktreeId === undefined) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'expectedWorktreeId is required',
        });
      }
      const read = {
        cloudAgentSessionId: input.cloudAgentSessionId,
        messageId: input.messageId,
      };
      if (ctx.scopedUtsBrowserSession === true && ctx.cloudAgentAuthority === undefined) {
        await assertUserOwnsSession(
          ctx.user.id,
          input.cloudAgentSessionId,
          input.expectedWorktreeId
        );
        return await queryScopedMessageResult(ctx, read, messageResultUnavailable, signal);
      }
      const { authToken } = await authorizeSessionWithControlToken(
        ctx,
        input.cloudAgentSessionId,
        input.expectedWorktreeId
      );
      return await createCloudAgentNextClient(authToken).getMessageResult(read);
    }),

  getWorktreeChanges: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead })
    .input(baseWorktreeChangesNextSchema)
    .output(getWorktreeChangesOutputSchema)
    .query(async ({ ctx, input }) => {
      const client = await authorizeSessionWithPersonalReadClient(ctx, input.cloudAgentSessionId);
      return await client.getWorktreeChanges(input.cloudAgentSessionId);
    }),

  refreshWorktreeChanges: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(baseWorktreeChangesNextSchema)
    .output(refreshWorktreeChangesOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.cloudAgentSessionId);
      const client = createCloudAgentNextClient(authToken);
      return await client.refreshWorktreeChanges(input.cloudAgentSessionId);
    }),

  getWorktreeFile: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead })
    .input(baseWorktreeFileNextSchema)
    .output(getWorktreeFileOutputSchema)
    .query(async ({ ctx, input }) => {
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.cloudAgentSessionId);
      const client = createCloudAgentNextClient(authToken);
      return await client.getWorktreeFile(input);
    }),

  getStackedWorkspaceSource: personalProcedure
    .input(baseGetStackedWorkspaceSourceNextSchema)
    .output(baseStackedWorkspaceSourceNextOutputSchema)
    .query(async ({ ctx, input }) => {
      const client =
        usesPersonalUtsStackedWorkspaceRead(ctx) && ctx.cloudAgentAuthority === undefined
          ? { getSession: (id: string) => readPersonalUtsStackedWorkspaceSource(ctx, id) }
          : createCloudAgentNextClient(
              await createCloudAgentControlToken(ctx.user, ctx.headersList)
            );
      const parent = await resolveStackedWorkspaceSource({
        db,
        client,
        userId: ctx.user.id,
        worktreeId: input.worktreeId,
      });
      return parent.source;
    }),

  syncWorktreeBranch: personalProcedure
    .input(baseSyncWorktreeBranchNextSchema)
    .output(baseSyncWorktreeBranchNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const authToken = await createCloudAgentControlToken(ctx.user, ctx.headersList);
      const client = createCloudAgentNextClient(authToken);
      return await runWorktreeBranchOperation({
        db,
        client,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        operation: 'sync',
        scoped: Boolean(ctx.cloudAgentAuthority),
      });
    }),

  restackWorktreeBranch: personalProcedure
    .input(baseRestackWorktreeBranchNextSchema)
    .output(baseRestackWorktreeBranchNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const authToken = await createCloudAgentControlToken(ctx.user, ctx.headersList);
      const client = createCloudAgentNextClient(authToken);
      return await runWorktreeBranchOperation({
        db,
        client,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        operation: 'restack',
        scoped: Boolean(ctx.cloudAgentAuthority),
      });
    }),

  listWorkspaceArtifacts: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead })
    .input(workspaceArtifactSessionInputSchema)
    .output(listWorkspaceArtifactsOutputSchema)
    .query(async ({ ctx, input }) => {
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.cloudAgentSessionId);
      const client = createCloudAgentNextClient(authToken);
      const readStartedAt = performance.now();
      try {
        return await client.listWorkspaceArtifacts(input.cloudAgentSessionId);
      } catch (error) {
        throw (
          sessionReadNotRegisteredError(error, CLOUD_AGENT_READ_ERRORS.workspaceArtifacts, {
            path: ctx.trpcPath,
            startedAt: readStartedAt,
          }) ??
          sessionReadTrpcError(
            error,
            {
              notFound: SESSION_NOT_FOUND_MESSAGE,
              unavailable: CLOUD_AGENT_READ_ERRORS.workspaceArtifacts,
            },
            { path: ctx.trpcPath, startedAt: readStartedAt }
          ) ??
          error
        );
      }
    }),

  getWorkspaceArtifactDownloadUrl: artifactProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead })
    .input(workspaceArtifactDownloadInputSchema)
    .output(getWorkspaceArtifactDownloadUrlOutputSchema)
    .query(async ({ ctx, input }) => {
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.cloudAgentSessionId);
      const client = createCloudAgentNextClient(authToken);
      const readStartedAt = performance.now();
      try {
        return await client.getWorkspaceArtifactDownloadUrl(
          input.cloudAgentSessionId,
          input.relativePath
        );
      } catch (error) {
        const record = { path: ctx.trpcPath, startedAt: readStartedAt };
        // A NOT_FOUND here is the Worker's session-absence answer for a session
        // that is still registering, or a permanent refusal such as a missing
        // artifact or a retired workspace. Only the session state is retryable;
        // the others keep the Worker's own message with a 404.
        throw (
          sessionReadNotRegisteredError(error, CLOUD_AGENT_READ_ERRORS.workspaceArtifacts, record, {
            workerMessage: WORKER_SESSION_NOT_FOUND_MESSAGE,
          }) ??
          sessionItemNotFoundError(error) ??
          sessionReadTrpcError(
            error,
            {
              notFound: WORKSPACE_ARTIFACT_NOT_FOUND_MESSAGE,
              unavailable: CLOUD_AGENT_READ_ERRORS.workspaceArtifacts,
            },
            record
          ) ??
          error
        );
      }
    }),

  deleteWorkspaceArtifact: artifactProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(workspaceArtifactDeleteInputSchema)
    .output(deleteWorkspaceArtifactOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.cloudAgentSessionId);
      const client = createCloudAgentNextClient(authToken);
      return await client.deleteWorkspaceArtifact(input);
    }),

  reportTerminalClientFailure: personalProcedure
    .input(terminalClientFailureSchema)
    .mutation(({ input }) => {
      console.warn('cloud_agent_terminal_client_failure', { code: input.code });
    }),

  reportSandboxStatusStreamFailure: personalProcedure
    .input(sandboxStatusStreamFailureSchema)
    .mutation(({ input }) => {
      console.warn('cloud_agent_sandbox_status_stream_failure', { code: input.code });
    }),

  reportChatStreamTicketFailure: personalProcedure
    .input(chatStreamTicketFailureSchema)
    .mutation(({ input }) => {
      console.warn('cloud_agent_chat_stream_ticket_failure', { code: input.code });
    }),

  createTerminal: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(baseCreateTerminalNextSchema)
    .output(baseCreateTerminalNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const { mintTicket, ...terminal } = input;
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.cloudAgentSessionId);

      try {
        const client = createCloudAgentNextClient(authToken);
        const result = await client.createTerminal(terminal);
        // A bearer caller mints its terminal ticket at UTS from its own grant.
        if (mintTicket === false) return { pty: result.pty, ptyId: result.pty.id };
        // The ticket names the PTY, so it is minted after the create. A PTY nobody can open is
        // closed before the error returns, so it does not keep the sandbox busy and a retry
        // does not leave a second shell running.
        const terminalTicket = await createTerminalTicket({
          headers: ctx.headersList,
          userId: ctx.user.id,
          cloudAgentSessionId: input.cloudAgentSessionId,
          ptyId: result.pty.id,
          auth: ctx,
        }).catch(async (error: unknown) => {
          await client
            .closeTerminal({ cloudAgentSessionId: input.cloudAgentSessionId, ptyId: result.pty.id })
            .catch(() => undefined);
          throw error;
        });

        return {
          pty: result.pty,
          ptyId: result.pty.id,
          ...terminalTicket,
        };
      } catch (error) {
        rethrowAsTerminalError(error);
      }
    }),

  createPreview: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(baseCreatePreviewNextSchema)
    .output(baseCreatePreviewNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const target = previewTargetFromInput(input);
      if (target === null) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'A preview target is required' });
      }

      if (target.worktreeId !== undefined) {
        const ownsWorktree = await verifyUserOwnsPreviewWorktree(
          db,
          ctx.user.id,
          target.worktreeId
        );
        if (!ownsWorktree) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Worktree not found or access denied',
          });
        }
      } else if (target.cloudAgentSessionId !== undefined) {
        await assertUserOwnsSession(ctx.user.id, target.cloudAgentSessionId);
      }

      return issuePreviewOpen({ userId: ctx.user.id, port: input.port, ...target }, input.path);
    }),

  /**
   * Whether the Worker shows preview for this session, and the preview URL with
   * a `{port}` placeholder. The Worker owns preview availability. This is only
   * a UI gate, so a Worker failure hides preview instead of failing the query.
   */
  getPreviewOptions: baseProcedure
    .input(basePreviewOptionsNextSchema)
    .output(basePreviewOptionsNextOutputSchema)
    .query(async ({ ctx, input, signal }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      const target = previewTargetFromInput(input);
      if (target === null) return { enabled: false };
      if (
        input.organizationId === undefined &&
        ctx.scopedUtsBrowserSession === true &&
        ctx.cloudAgentAuthority === undefined
      ) {
        try {
          const options = await queryScopedPreviewOptions(
            ctx,
            target,
            previewOptionsUnavailable,
            signal
          );
          if (!options.enabled) return { enabled: false };
          return { enabled: true, urlTemplate: buildPreviewUrlTemplate(options.hostTemplate) };
        } catch (error) {
          // The browser session is stale or the session is not this user's: that refusal is
          // terminal for the target, and hiding preview is the same answer the legacy path gives.
          // A transient UTS or Worker failure must surface so the query retries after recovery,
          // and a scoped refusal never retries with the legacy control token.
          if (
            error instanceof TRPCError &&
            (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')
          ) {
            return { enabled: false };
          }
          console.warn('[cloud-agent-next.getPreviewOptions] Scoped read failed:', {
            error: error instanceof Error ? error.message : String(error),
          });
          throw error instanceof TRPCError
            ? error
            : new TRPCError({
                code: 'SERVICE_UNAVAILABLE',
                message: 'Preview options are temporarily unavailable. Try again.',
                cause: error,
              });
        }
      }
      const options = await createCloudAgentNextClient(
        await createCloudAgentControlToken(ctx.user, ctx.headersList)
      )
        .getPreviewOptions({
          ...target,
          organizationId: input.organizationId,
        })
        .catch((error: unknown) => {
          console.warn('[cloud-agent-next.getPreviewOptions] Worker call failed:', {
            error: error instanceof Error ? error.message : String(error),
          });
          return { enabled: false } as const;
        });
      if (!options.enabled) return { enabled: false };
      return { enabled: true, urlTemplate: buildPreviewUrlTemplate(options.hostTemplate) };
    }),

  /**
   * List the live services a preview can open for an owned session. Unlike the
   * cached availability gate above, this read is on demand and its failures
   * propagate: a failed scan must not look like "no services".
   */
  listPreviewServices: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead })
    .input(baseListPreviewServicesNextSchema)
    .output(baseListPreviewServicesNextOutputSchema)
    .query(async ({ ctx, input }) => {
      const target = previewTargetFromInput(input);
      if (target === null)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Missing preview target' });
      let authToken: string | undefined;
      if (target.worktreeId !== undefined) {
        const ownsWorktree = await verifyUserOwnsPreviewWorktree(
          db,
          ctx.user.id,
          target.worktreeId
        );
        if (!ownsWorktree) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Worktree not found or access denied',
          });
        }
      } else if (target.cloudAgentSessionId !== undefined) {
        authToken = (await authorizeSessionWithControlToken(ctx, target.cloudAgentSessionId))
          .authToken;
      }
      const token = authToken ?? (await createCloudAgentControlToken(ctx.user, ctx.headersList));
      return await createCloudAgentNextClient(token).listPreviewServices(target);
    }),

  // Browser sessions only: a bearer caller mints a fresh ticket at UTS `POST /tickets`.
  refreshTerminalTicket: personalProcedure
    .input(baseRefreshTerminalTicketNextSchema)
    .output(baseRefreshTerminalTicketNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      await assertUserOwnsSession(ctx.user.id, input.cloudAgentSessionId);

      return await createTerminalTicket({
        headers: ctx.headersList,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        ptyId: input.ptyId,
        auth: ctx,
      });
    }),

  resizeTerminal: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(baseResizeTerminalNextSchema)
    .output(baseResizeTerminalNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.cloudAgentSessionId);

      try {
        const client = createCloudAgentNextClient(authToken);
        return await client.resizeTerminal(input);
      } catch (error) {
        rethrowAsTerminalError(error);
      }
    }),

  closeTerminal: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(baseCloseTerminalNextSchema)
    .output(baseCloseTerminalNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.cloudAgentSessionId);

      try {
        const client = createCloudAgentNextClient(authToken);
        return await client.closeTerminal(input);
      } catch (error) {
        rethrowAsTerminalError(error);
      }
    }),

  /**
   * Generate a presigned URL for uploading a canonical Cloud Agent attachment.
   */
  getAttachmentUploadUrl: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(cloudAgentGetAttachmentUploadUrlSchema)
    .mutation(async ({ ctx, input }) => {
      return generateCloudAgentAttachmentUploadUrl({
        userId: ctx.user.id,
        messageUuid: input.messageUuid,
        attachmentId: input.attachmentId,
        contentType: input.contentType,
        contentLength: input.contentLength,
        ...(input.extension ? { extension: input.extension } : {}),
      });
    }),

  /**
   * Generate presigned URLs for uploading multiple canonical Cloud Agent
   * attachments in one admission transaction. Per-item refusals are returned
   * inline so eligible siblings are still admitted and signed.
   */
  getAttachmentUploadUrls: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, mcpExcluded: true })
    .input(cloudAgentGetAttachmentUploadUrlsSchema)
    .mutation(async ({ ctx, input }) => {
      return generateCloudAgentAttachmentUploadUrls({
        userId: ctx.user.id,
        uploads: input.items.map(item => ({
          messageUuid: item.messageUuid,
          attachmentId: item.attachmentId,
          contentType: item.contentType,
          contentLength: item.contentLength,
          ...(item.extension ? { extension: item.extension } : {}),
        })),
      });
    }),

  /**
   * Generate a presigned download URL for a stored Cloud Agent attachment.
   * Personal scope only: the key prefix is derived from the caller (author).
   * No org mirror — remote CLI sessions are personal.
   */
  getAttachmentDownloadUrl: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(cloudAgentGetAttachmentDownloadUrlSchema)
    .mutation(async ({ ctx, input }) => {
      return generateCloudAgentAttachmentDownloadUrl({
        userId: ctx.user.id,
        messageUuid: input.messageUuid,
        filename: input.filename,
      });
    }),

  /**
   * Release abandoned composer files' pending-ledger rows so they stop
   * consuming the per-message quota before the 24-hour reaper would have
   * cleared them. Scoped to the caller's own pending rows only.
   */
  releasePendingUploads: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(cloudAgentReleasePendingUploadsSchema)
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await releasePendingUploads(ctx.user.id, input.objectKeys);
      return { success: true };
    }),

  /**
   * Interrupt a running session by killing all associated processes.
   */
  interruptSession: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(baseInterruptSessionNextSchema)
    .output(
      z.object({
        success: z.boolean(),
        message: z.string(),
        processesFound: z.boolean(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const authToken = await authorizePersonalRuntimeControl(ctx, input.sessionId);
      return controlPersonalRuntime(
        ctx,
        'interruptSession',
        input,
        z.object({ success: z.boolean(), message: z.string(), processesFound: z.boolean() }),
        async () => {
          const token =
            authToken ?? (await createCloudAgentControlToken(ctx.user, ctx.headersList));
          return createCloudAgentNextClient(token).interruptSession(input.sessionId);
        }
      ).catch(rethrowCloudAgentInterruptError);
    }),

  /**
   * The capture time of the session's workspace snapshot, or null when the
   * workspace has none. A non-null value is what makes "Start fresh" available
   * on the failure state of a workspace snapshot start.
   */
  getWakeup: personalProcedure
    .input(z.object({ sessionId: z.string().min(1) }).strict())
    .query(async ({ ctx, input, signal }) => {
      const ingressAt = Date.now();
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.sessionId);
      const client = createCloudAgentNextClient(authToken);
      const readBudgetMs = controlPlaneReadBudgetMs(ctx);
      const readStartedAt = performance.now();
      try {
        return await withControlPlaneReadBudget({
          clock: ctx,
          message: CLOUD_AGENT_READ_ERRORS.sessionState,
          read: () =>
            client.getWakeup(input.sessionId, {
              signal,
              ...(readBudgetMs === null
                ? { replayDeadlineAt: ingressAt + WORKER_CALL_REPLAY_DEADLINE_MS }
                : { deadlineAt: Date.now() + readBudgetMs }),
            }),
        });
      } catch (error) {
        const messages = {
          notFound: SESSION_NOT_FOUND_MESSAGE,
          unavailable: CLOUD_AGENT_READ_ERRORS.sessionState,
        };
        const record = { path: ctx.trpcPath, startedAt: readStartedAt };
        throw (
          sessionReadTrpcError(error, messages, record) ??
          sessionReadPreconditionTrpcError(error, messages.unavailable, record) ??
          error
        );
      }
    }),

  cancelWakeup: personalProcedure
    .input(z.object({ sessionId: z.string().min(1), id: z.string().min(1).max(128) }).strict())
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.sessionId);
      const client = createCloudAgentNextClient(authToken);
      return client.cancelWakeup(input.sessionId, input.id);
    }),

  getWorkspaceSnapshotRecovery: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead })
    .input(z.object({ sessionId: z.string().min(1) }).strict())
    .output(
      z.union([z.object({ capturedAt: z.number().int().nonnegative().nullable() }), z.null()])
    )
    .query(async ({ ctx, input }) => {
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.sessionId);
      const client = createCloudAgentNextClient(authToken);
      return await client.getWorkspaceSnapshotRecovery(input.sessionId);
    }),

  /**
   * Remove the session's workspace snapshot so its next start uses the
   * environment snapshot or the base image. Only an explicit user action may
   * discard the workspace changes made since the snapshot was captured.
   */
  removeWorkspaceSnapshot: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(z.object({ sessionId: z.string().min(1) }).strict())
    .output(z.object({ success: z.literal(true) }))
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.sessionId);
      const client = createCloudAgentNextClient(authToken);
      return await client.removeWorkspaceSnapshot(input.sessionId);
    }),

  /**
   * Cancel one queued (not yet accepted) message by id. Never interrupts the
   * active run; a missing id or the accepted current message returns
   * `{ dropped: false }`.
   */
  cancelQueuedMessage: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(baseCancelQueuedMessageNextSchema)
    .output(z.object({ dropped: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const authToken = await authorizePersonalRuntimeControl(ctx, input.sessionId);
      return controlPersonalRuntime(
        ctx,
        'cancelQueuedMessage',
        input,
        z.object({ dropped: z.boolean() }),
        async () => {
          const token =
            authToken ?? (await createCloudAgentControlToken(ctx.user, ctx.headersList));
          return createCloudAgentNextClient(token).cancelQueuedMessage(
            input.sessionId,
            input.messageId
          );
        }
      );
    }),

  answerQuestion: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(baseAnswerQuestionNextSchema)
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const authToken = await authorizePersonalRuntimeControl(ctx, input.sessionId);
      try {
        return await controlPersonalRuntime(
          ctx,
          'answerQuestion',
          input,
          z.object({ success: z.boolean() }),
          async () => {
            const token =
              authToken ?? (await createCloudAgentControlToken(ctx.user, ctx.headersList));
            return createCloudAgentNextClient(token).answerQuestion(input);
          }
        );
      } catch (error) {
        rethrowCloudAgentError(error);
      }
    }),

  rejectQuestion: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(baseRejectQuestionNextSchema)
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const authToken = await authorizePersonalRuntimeControl(ctx, input.sessionId);
      try {
        return await controlPersonalRuntime(
          ctx,
          'rejectQuestion',
          input,
          z.object({ success: z.boolean() }),
          async () => {
            const token =
              authToken ?? (await createCloudAgentControlToken(ctx.user, ctx.headersList));
            return createCloudAgentNextClient(token).rejectQuestion(input);
          }
        );
      } catch (error) {
        rethrowCloudAgentError(error);
      }
    }),

  answerPermission: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(baseAnswerPermissionNextSchema)
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const authToken = await authorizePersonalRuntimeControl(ctx, input.sessionId);
      return controlPersonalRuntime(
        ctx,
        'answerPermission',
        input,
        z.object({ success: z.boolean() }),
        async () => {
          const token =
            authToken ?? (await createCloudAgentControlToken(ctx.user, ctx.headersList));
          return createCloudAgentNextClient(token).answerPermission(input);
        }
      );
    }),

  /**
   * Get session state from cloud-agent-next DO.
   * Returns sanitized session info (no secrets).
   */
  getSession: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead })
    .input(baseGetSessionNextSchema)
    .output(baseGetSessionNextOutputSchema)
    .query(async ({ ctx, input }) => {
      let read: (signal: AbortSignal) => Promise<GetSessionOutput>;
      // A verified native UTS request decides by family before any selector and never enters
      // the legacy control-token mint.
      if (ctx.userBearerFamily === 'uts') {
        if (!usesNativeUtsRuntimeRead(ctx, null)) {
          throw new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message: CLOUD_AGENT_READ_ERRORS.sessionState,
          });
        }
        await assertUserOwnsSession(ctx.user.id, input.cloudAgentSessionId);
        read = () => readNativeUtsSession(ctx, input.cloudAgentSessionId);
      } else if (usesPersonalUtsRuntimeRead(ctx, null)) {
        await assertUserOwnsSession(ctx.user.id, input.cloudAgentSessionId);
        read = signal => readPersonalUtsSession(ctx, input.cloudAgentSessionId, signal);
      } else {
        const [, authToken] = await Promise.all([
          assertUserOwnsSession(ctx.user.id, input.cloudAgentSessionId),
          createCloudAgentControlToken(ctx.user, ctx.headersList),
        ]);
        const client = createCloudAgentNextClient(authToken);
        read = () => client.getSession(input.cloudAgentSessionId);
      }

      const readStartedAt = performance.now();
      try {
        return await withControlPlaneReadBudget({
          clock: ctx,
          message: CLOUD_AGENT_READ_ERRORS.sessionState,
          read,
        });
      } catch (error) {
        throw (
          sessionReadTrpcError(
            error,
            {
              notFound: SESSION_NOT_FOUND_MESSAGE,
              unavailable: CLOUD_AGENT_READ_ERRORS.sessionState,
            },
            { path: ctx.trpcPath, startedAt: readStartedAt }
          ) ?? error
        );
      }
    }),

  getEgressAudit: personalProcedure
    .input(baseGetEgressAuditNextSchema)
    .output(baseGetEgressAuditNextOutputSchema)
    .query(async ({ ctx, input }) => {
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.cloudAgentSessionId);
      return await createCloudAgentNextClient(authToken).getEgressAudit(input);
    }),

  getSessionMessagesPage: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate })
    .input(baseGetSessionMessagesPageNextSchema)
    .output(baseGetSessionMessagesPageNextOutputSchema)
    .query(async ({ ctx, input, signal }) => {
      const scopedSession =
        ctx.scopedUtsBrowserSession === true && ctx.cloudAgentAuthority === undefined;
      let ownership: { kiloSessionId: string };
      let legacyAuthToken: string | undefined;
      if (ctx.userBearerFamily !== 'uts' && !scopedSession) {
        const [authorized, token] = await Promise.all([
          assertUserOwnsSession(ctx.user.id, input.sessionId),
          createCloudAgentControlToken(ctx.user, ctx.headersList),
        ]);
        ownership = authorized;
        legacyAuthToken = token;
      } else {
        ownership = await assertUserOwnsSession(ctx.user.id, input.sessionId);
      }
      return readCloudAgentSessionMessagesPageForSession(ctx, {
        rootKiloSessionId: ownership.kiloSessionId,
        input,
        ...(signal === undefined ? {} : { signal }),
        ...(legacyAuthToken === undefined ? {} : { authToken: legacyAuthToken }),
      });
    }),

  getBackgroundActivity: personalProcedure
    .input(z.object({ cloudAgentSessionId: z.string().regex(/^workspace_[\w-]+$/) }).strict())
    .output(backgroundActivityInventorySchema.nullable())
    .query(async ({ ctx, input, signal }) => {
      const ingressAt = Date.now();
      const client = await authorizeSessionWithPersonalReadClient(ctx, input.cloudAgentSessionId);
      const readBudgetMs = controlPlaneReadBudgetMs(ctx);
      const readStartedAt = performance.now();
      try {
        return await withControlPlaneReadBudget({
          clock: ctx,
          message: CLOUD_AGENT_READ_ERRORS.sessionState,
          read: () =>
            client.getBackgroundActivity(input.cloudAgentSessionId, {
              signal,
              ...(readBudgetMs === null
                ? { replayDeadlineAt: ingressAt + WORKER_CALL_REPLAY_DEADLINE_MS }
                : { deadlineAt: Date.now() + readBudgetMs }),
            }),
        });
      } catch (error) {
        const messages = {
          notFound: SESSION_NOT_FOUND_MESSAGE,
          unavailable: CLOUD_AGENT_READ_ERRORS.sessionState,
        };
        throw (
          passiveSessionReadTrpcError(error, messages, {
            path: ctx.trpcPath,
            startedAt: readStartedAt,
          }) ?? error
        );
      }
    }),

  getAgentBoard: personalProcedure
    .input(z.object({ cloudAgentSessionId: z.string().regex(/^workspace_[\w-]+$/) }).strict())
    .output(agentBoardSchema.nullable())
    .query(async ({ ctx, input, signal }) => {
      const ingressAt = Date.now();
      const client = await authorizeSessionWithPersonalReadClient(ctx, input.cloudAgentSessionId);
      const readBudgetMs = controlPlaneReadBudgetMs(ctx);
      const readStartedAt = performance.now();
      try {
        return await withControlPlaneReadBudget({
          clock: ctx,
          message: CLOUD_AGENT_READ_ERRORS.sessionState,
          read: () =>
            client.getAgentBoard(input.cloudAgentSessionId, {
              signal,
              ...(readBudgetMs === null
                ? { replayDeadlineAt: ingressAt + WORKER_CALL_REPLAY_DEADLINE_MS }
                : { deadlineAt: Date.now() + readBudgetMs }),
            }),
        });
      } catch (error) {
        const messages = {
          notFound: SESSION_NOT_FOUND_MESSAGE,
          unavailable: CLOUD_AGENT_READ_ERRORS.sessionState,
        };
        throw (
          passiveSessionReadTrpcError(error, messages, {
            path: ctx.trpcPath,
            startedAt: readStartedAt,
          }) ?? error
        );
      }
    }),

  /** Complete stored details for an expanded tool preview; authorized on every read. */
  getSessionToolPartDetail: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate })
    .input(baseGetSessionToolPartDetailNextSchema)
    .output(baseGetSessionToolPartDetailNextOutputSchema)
    .query(async ({ ctx, input }) => {
      if (ctx.userBearerFamily === 'uts') {
        await assertUserOwnsSession(ctx.user.id, input.sessionId);
        return createNativeUtsSessionClient(ctx).getSessionToolPartDetail(input);
      }
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.sessionId);
      return createCloudAgentNextClient(authToken).getSessionToolPartDetail(input);
    }),

  getSandboxStatus: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead })
    .input(baseGetSandboxStatusNextSchema)
    .output(baseGetSandboxStatusNextOutputSchema)
    .query(async ({ ctx, input }) => {
      const [, authToken] = await Promise.all([
        assertUserOwnsSession(ctx.user.id, input.cloudAgentSessionId).catch(() => {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Session not found or access denied',
          });
        }),
        createCloudAgentControlToken(ctx.user, ctx.headersList),
      ]);
      const client = createCloudAgentNextClient(authToken);
      return await withControlPlaneReadBudget({
        clock: ctx,
        message: CLOUD_AGENT_READ_ERRORS.sandboxStatus,
        read: () => client.getSandboxStatus(input.cloudAgentSessionId),
      });
    }),

  /**
   * Read the interactions a session currently waits on. Ownership is checked
   * first, so a foreign session fails instead of reading an empty set.
   */
  getPendingInteractions: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentPendingInteractionsRead })
    .input(baseGetPendingInteractionsNextSchema)
    .output(baseGetPendingInteractionsNextOutputSchema)
    .query(async ({ ctx, input }) => {
      if (
        'scopedUtsBrowserSession' in ctx &&
        ctx.scopedUtsBrowserSession === true &&
        ctx.cloudAgentAuthority === undefined
      ) {
        await assertUserOwnsSession(ctx.user.id, input.cloudAgentSessionId);
        return await readScopedPendingInteractions(ctx, input.cloudAgentSessionId);
      }
      const { authToken } = await authorizeSessionWithControlToken(ctx, input.cloudAgentSessionId);
      const client = createCloudAgentNextClient(authToken);
      return await client.getPendingInteractions(input.cloudAgentSessionId);
    }),

  checkEligibility: personalProcedure.query(async ({ ctx }) => {
    const { balance } = await getBalanceForUser(ctx.user);
    return buildCloudAgentNextEligibility(balance);
  }),

  /**
   * List GitHub repositories available for cloud agent sessions.
   */
  listGitHubRepositories: personalProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.hostedRepositoriesRead,
      utsAlternate: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    })
    .input(
      z.object({
        forceRefresh: z.boolean().optional().default(false),
        search: z.string().max(REPOSITORY_SEARCH_MAX_LENGTH).optional(),
        limit: z.number().int().min(1).max(REPOSITORY_PAGE_MAX_LIMIT).optional(),
        offset: z.number().int().min(0).optional(),
      })
    )
    .output(
      z.object({
        repositories: z.array(
          z.object({
            id: z.number(),
            name: z.string(),
            fullName: z.string(),
            private: z.boolean(),
            defaultBranch: z.string().optional(),
            platformIntegrationId: z.string().uuid().optional(),
            platformAccountLogin: z.string().optional(),
            githubAppType: z.enum(['standard', 'lite']).optional(),
          })
        ),
        integrationInstalled: z.boolean(),
        syncedAt: z.string().nullish(),
        errorMessage: z.string().optional(),
        unavailableReason: z.enum(GITHUB_INTEGRATION_UNAVAILABLE_REASONS).optional(),
        partial: z.boolean().optional(),
        totalCount: z.number().int().optional(),
        hasMore: z.boolean().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const { result, repositories, usageByKey } = await loadPersonalRepositoriesForListing({
        userId: ctx.user.id,
        ...(ctx.headersList === undefined ? {} : { headersList: ctx.headersList }),
        ...(input.search === undefined ? {} : { search: input.search }),
        fetchRepositories: () => fetchGitHubRepositoriesForUser(ctx.user.id, input.forceRefresh),
      });
      const sortedRepositories = sortRepositoriesByUsage({
        platform: 'github',
        repositories,
        usageByKey,
      });
      const page = hasRepositoryQuery(input)
        ? paginateRepositories({
            repositories: sortedRepositories,
            ...(input.limit === undefined ? {} : { limit: input.limit }),
            ...(input.offset === undefined ? {} : { offset: input.offset }),
          })
        : null;
      return {
        repositories: page === null ? sortedRepositories : page.repositories,
        integrationInstalled: result.integrationInstalled,
        syncedAt: result.syncedAt,
        errorMessage: result.errorMessage,
        unavailableReason: result.unavailableReason,
        partial: result.partial,
        ...(page === null ? {} : { totalCount: page.totalCount, hasMore: page.hasMore }),
      };
    }),

  /**
   * List GitLab repositories available for cloud agent sessions.
   */
  listGitLabRepositories: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.hostedRepositoriesRead })
    .input(
      z.object({
        forceRefresh: z.boolean().optional().default(false),
        search: z.string().max(REPOSITORY_SEARCH_MAX_LENGTH).optional(),
        limit: z.number().int().min(1).max(REPOSITORY_PAGE_MAX_LIMIT).optional(),
        offset: z.number().int().min(0).optional(),
      })
    )
    .output(
      z.object({
        repositories: z.array(
          z.object({
            id: z.number(),
            name: z.string(),
            fullName: z.string(),
            private: z.boolean(),
          })
        ),
        integrationInstalled: z.boolean(),
        syncedAt: z.string().nullish(),
        errorMessage: z.string().optional(),
        totalCount: z.number().int().optional(),
        hasMore: z.boolean().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const { result, repositories, usageByKey } = await loadPersonalRepositoriesForListing({
        userId: ctx.user.id,
        ...(ctx.headersList === undefined ? {} : { headersList: ctx.headersList }),
        ...(input.search === undefined ? {} : { search: input.search }),
        fetchRepositories: () => fetchGitLabRepositoriesForUser(ctx.user.id, input.forceRefresh),
      });
      const sortedRepositories = sortRepositoriesByUsage({
        platform: 'gitlab',
        repositories,
        usageByKey,
        gitlabInstanceUrl: result.instanceUrl,
      });
      const page = hasRepositoryQuery(input)
        ? paginateRepositories({
            repositories: sortedRepositories,
            ...(input.limit === undefined ? {} : { limit: input.limit }),
            ...(input.offset === undefined ? {} : { offset: input.offset }),
          })
        : null;
      return {
        repositories: page === null ? sortedRepositories : page.repositories,
        integrationInstalled: result.integrationInstalled,
        syncedAt: result.syncedAt,
        errorMessage: result.errorMessage,
        ...(page === null ? {} : { totalCount: page.totalCount, hasMore: page.hasMore }),
      };
    }),

  /**
   * List the branches of one repository for the new-session flow (personal
   * context). GitHub and GitLab run against the user's own connection; the
   * integration and credentials are resolved server-side, never supplied
   * here. A Bitbucket call returns the explicit org-only unavailable state
   * (FORBIDDEN) — never an empty success. `organizationId` is not an
   * accepted field: the org endpoint owns that context.
   */
  listRepositoryBranches: personalProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.hostedRepositoriesRead })
    .input(
      z
        .object({
          platform: z.enum(['github', 'gitlab', 'bitbucket']),
          repository: z.object({ fullName: repositoryFullNameSchema }).strict(),
        })
        .strict()
    )
    .output(ProviderBranchListingSchema)
    .query(async ({ ctx, input }) =>
      withControlPlaneReadBudget({
        clock: ctx,
        message: CLOUD_AGENT_READ_ERRORS.branchListing,
        read: () =>
          listProviderRepositoryBranches({
            platform: input.platform,
            userId: ctx.user.id,
            repositoryFullName: input.repository.fullName,
          }),
      })
    ),

  listHostedWorkspaces: personalProcedure
    .input(baseListHostedWorkspacesNextSchema)
    .output(baseListHostedWorkspacesNextOutputSchema)
    .query(({ ctx, input }) =>
      withPersonalHostedWorkspaceClient(ctx, client => client.listHostedWorkspaces(input))
    ),

  getHostedWorkspace: personalProcedure
    .input(baseGetHostedWorkspaceNextSchema)
    .output(baseGetHostedWorkspaceNextOutputSchema)
    .query(({ ctx, input }) =>
      withPersonalHostedWorkspaceClient(ctx, client => client.getHostedWorkspace(input))
    ),

  getHostedWorkspaceStatus: personalProcedure
    .input(baseGetHostedWorkspaceStatusNextSchema)
    .output(baseGetHostedWorkspaceStatusNextOutputSchema)
    .query(({ ctx, input }) =>
      withPersonalHostedWorkspaceClient(ctx, client => client.getHostedWorkspaceStatus(input))
    ),

  getHostedWorkspaceChanges: personalProcedure
    .input(baseGetHostedWorkspaceChangesNextSchema)
    .output(baseGetHostedWorkspaceChangesNextOutputSchema)
    .query(({ ctx, input }) =>
      withPersonalHostedWorkspaceClient(ctx, client => client.getHostedWorkspaceChanges(input))
    ),

  refreshHostedWorkspaceChanges: personalProcedure
    .input(baseRefreshHostedWorkspaceChangesNextSchema)
    .output(baseRefreshHostedWorkspaceChangesNextOutputSchema)
    .mutation(({ ctx, input }) =>
      withPersonalHostedWorkspaceClient(ctx, client => client.refreshHostedWorkspaceChanges(input))
    ),

  getHostedWorkspaceChangeFile: personalProcedure
    .input(baseGetHostedWorkspaceChangeFileNextSchema)
    .output(baseGetHostedWorkspaceChangeFileNextOutputSchema)
    .query(({ ctx, input }) =>
      withPersonalHostedWorkspaceClient(ctx, client => client.getHostedWorkspaceChangeFile(input))
    ),

  getHostedWorkspacePullRequest: personalProcedure
    .input(baseGetHostedWorkspacePullRequestNextSchema)
    .output(baseGetHostedWorkspacePullRequestNextOutputSchema)
    .query(({ ctx, input }) =>
      withPersonalHostedWorkspaceClient(ctx, client => client.getHostedWorkspacePullRequest(input))
    ),

  refreshHostedWorkspacePullRequest: personalProcedure
    .input(baseRefreshHostedWorkspacePullRequestNextSchema)
    .output(baseRefreshHostedWorkspacePullRequestNextOutputSchema)
    .mutation(({ ctx, input }) =>
      withPersonalHostedWorkspaceClient(ctx, client =>
        client.refreshHostedWorkspacePullRequest(input)
      )
    ),

  getHostedWorkspacePullRequestFile: personalProcedure
    .input(baseGetHostedWorkspacePullRequestFileNextSchema)
    .output(baseGetHostedWorkspacePullRequestFileNextOutputSchema)
    .query(({ ctx, input }) =>
      withPersonalHostedWorkspaceClient(ctx, client =>
        client.getHostedWorkspacePullRequestFile(input)
      )
    ),

  listHostedSessions: personalProcedure
    .input(baseListHostedSessionsNextSchema)
    .output(baseListHostedSessionsNextOutputSchema)
    .query(({ ctx, input }) =>
      withPersonalHostedWorkspaceClient(ctx, client => client.listHostedSessions(input))
    ),

  getHostedTurnResult: personalProcedure
    .input(baseGetHostedTurnResultNextSchema)
    .output(baseGetHostedTurnResultNextOutputSchema)
    .query(({ ctx, input }) =>
      withPersonalHostedWorkspaceClient(ctx, client => client.getHostedTurnResult(input))
    ),
});
