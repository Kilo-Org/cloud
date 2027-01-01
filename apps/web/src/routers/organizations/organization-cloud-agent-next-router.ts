import 'server-only';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { sandboxSelectionCapabilitiesSchema } from '@kilocode/worker-utils/sandbox-allocation';
import {
  createCloudAgentNextClient,
  createCloudAgentNextClientForModel,
  rethrowCloudAgentError,
  rethrowCloudAgentInterruptError,
  type CloudAgentNextClient,
} from '@/lib/cloud-agent-next/cloud-agent-client';
import { computeCloudAgentNextBalanceCheckEligibility } from '@/lib/cloud-agent-next/balance-check-eligibility';
import { isPublicRepoUrlEnabled } from '@/lib/cloud-agent-next/public-repo-url';
import { releaseRefusedSend } from '@/lib/cloud-agent-next/release-refused-send';
import { rethrowAsTerminalError } from '@/lib/cloud-agent-next/terminal-errors';
import { createWorktreeChat } from '@/lib/cloud-agent-next/worktree-chat';
import { assertSessionWorktree } from '@/lib/cloud-agent-next/worktree-review-access';
import { createCloudAgentControlToken as createRequestCloudAgentControlToken } from '@/lib/cloud-agent-next/request-control-token';
import { loadSandboxCapabilities } from '@/lib/cloud-agent-next/sandbox-allocation-offers';
import { createNativeUtsSessionClient } from '@/lib/cloud-agent-next/personal-session-read';
import { mintWorkspaceBrowserAdmission } from '@/lib/cloud-agent-next/workspace-browser-admission';
import { WORKSPACE_PARENT_SCOPE } from '@kilocode/worker-utils/workspace-sidebar-grant';
import type { User } from '@kilocode/db/schema';
import { canonicalOrganizationIdSchema } from '@kilocode/app-shared/organizations';
import {
  ensureOrganizationAccess,
  organizationMemberProcedure,
  organizationMemberMutationProcedure,
  organizationMemberOnlyMutationProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import { fetchAllGitHubRepositoriesForOrganization } from '@/lib/cloud-agent/github-integration-helpers';
import { resolveGitHubPrepareParams } from '@/lib/cloud-agent-next/github-prepare-params';
import {
  BitbucketOrganizationRepositoryListResultSchema,
  fetchBitbucketRepositoriesForOrganization,
} from '@/lib/cloud-agent/bitbucket-integration-helpers';
import {
  buildGitLabCloneUrl,
  fetchGitLabRepositoriesForOrganization,
} from '@/lib/cloud-agent/gitlab-integration-helpers';
import {
  GitLabRepositoriesFetchError,
  isRetryableGitLabRepositoriesFailure,
  sanitizeGitLabErrorName,
} from '@/lib/cloud-agent/gitlab-repositories-failure';
import {
  fetchRepositoryUsageByKey,
  filterRepositoriesBySearch,
  orderRepositoriesByUsage,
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
  type StackedWorkspaceRepository,
} from '@/lib/cloud-agent/stacked-workspace-preparation';
import { runWorktreeBranchOperation } from '@/lib/cloud-agent/worktree-branch-operations';
import {
  organizationPrepareSessionNextSchema,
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
  previewTargetFromInput,
  baseListPreviewServicesNextSchema,
  baseListPreviewServicesNextOutputSchema,
  cloudAgentGetAttachmentUploadUrlSchema,
  cloudAgentGetAttachmentUploadUrlsSchema,
  cloudAgentReleasePendingUploadsSchema,
  baseListHostedWorkspacesNextOutputSchema,
  organizationListHostedWorkspacesNextSchema,
  baseGetHostedWorkspaceNextOutputSchema,
  organizationGetHostedWorkspaceNextSchema,
  baseGetHostedWorkspaceStatusNextOutputSchema,
  organizationGetHostedWorkspaceStatusNextSchema,
  baseGetHostedWorkspaceChangesNextOutputSchema,
  organizationGetHostedWorkspaceChangesNextSchema,
  baseRefreshHostedWorkspaceChangesNextOutputSchema,
  organizationRefreshHostedWorkspaceChangesNextSchema,
  baseGetHostedWorkspaceChangeFileNextOutputSchema,
  organizationGetHostedWorkspaceChangeFileNextSchema,
  baseGetHostedWorkspacePullRequestNextOutputSchema,
  organizationGetHostedWorkspacePullRequestNextSchema,
  baseRefreshHostedWorkspacePullRequestNextOutputSchema,
  organizationRefreshHostedWorkspacePullRequestNextSchema,
  baseGetHostedWorkspacePullRequestFileNextOutputSchema,
  organizationGetHostedWorkspacePullRequestFileNextSchema,
  baseListHostedSessionsNextOutputSchema,
  organizationListHostedSessionsNextSchema,
  baseListHostedWorkspaceRepositoriesNextSchema,
  baseListHostedWorkspaceRepositoriesNextOutputSchema,
} from '../cloud-agent-next-schemas';
import {
  generateCloudAgentAttachmentUploadUrl,
  generateCloudAgentAttachmentUploadUrls,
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

async function createCloudAgentControlToken(
  user: User,
  headersList: Headers | undefined,
  organizationId: string
): Promise<string> {
  return createRequestCloudAgentControlToken(user, headersList, { organizationId });
}
import { mintTerminalTicket, type EntryTicketAuth } from '@/lib/cloud-agent/uts-entry-ticket';
import { issuePreviewOpen } from '@/lib/cloud-agent/preview-open-url';
import { verifyOrgOwnsPreviewWorktree } from '@/lib/cloud-agent-next/preview-worktree-access';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { verifyOrgOwnsSessionV2ByCloudAgentId } from '@/lib/cloud-agent/session-ownership';
import { TRPCError } from '@trpc/server';
import { TRPCClientError } from '@trpc/client';
import {
  createScopedOrganizationQuery,
  queryScopedOrganizationSessionMessagesPage,
} from '@/lib/cloud-agent-next/scoped-browser-read';
import { queryOrgPendingInteractions } from '@/lib/cloud-agent-next/org-pending-interactions';
import { normalizeGitLabInstanceUrl } from '@kilocode/worker-utils/gitlab-url';
import { getBalanceForOrganizationUser } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { APP_CLIENT_HEADER, isMobileClient } from '@kilocode/web-shared/lib/app-headers';
import {
  agentBoardSchema,
  backgroundActivityInventorySchema,
} from '@kilocode/session-ingest-contracts';
import { buildCloudAgentNextEligibility } from '../cloud-agent-next-eligibility';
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

const WORKSPACE_ARTIFACT_NOT_FOUND_MESSAGE = 'Workspace artifact not found';
const SESSION_NOT_FOUND_MESSAGE = WORKER_SESSION_NOT_FOUND_MESSAGE;
const SESSION_ACCESS_DENIED_MESSAGE = 'Session access denied';

/**
 * The fixed 403 for an ordinary organization read the Worker refused, or
 * undefined for any other failure. Delegated authority keeps its existing
 * handling, and the Worker's own message never reaches the client.
 */
function organizationWorkerForbiddenError(
  error: unknown,
  delegated: boolean
): TRPCError | undefined {
  if (delegated || !(error instanceof TRPCClientError)) return undefined;
  const { code, httpStatus } = readCloudAgentErrorFields(error);
  if (code !== 'FORBIDDEN' || httpStatus !== 403) return undefined;
  return new TRPCError({ code: 'FORBIDDEN', message: SESSION_ACCESS_DENIED_MESSAGE, cause: error });
}

const GITLAB_PROJECT_VALIDATION_UNAVAILABLE_MESSAGE =
  'GitLab is temporarily unavailable or rate limiting requests. Try again in a moment.';
const GITLAB_PROJECT_VALIDATION_FAILED_MESSAGE =
  "Could not verify access to that GitLab project. Check this organization's GitLab connection and try again.";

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
  organizationId: string;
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

async function assertOrganizationOwnsSession(params: {
  organizationId: string;
  userId: string;
  cloudAgentSessionId: string;
  expectedWorktreeId?: string;
}) {
  const sessionOwnership = await verifyOrgOwnsSessionV2ByCloudAgentId(
    db,
    params.organizationId,
    params.userId,
    params.cloudAgentSessionId
  );

  if (!sessionOwnership) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Organization does not own this session',
    });
  }
  if (
    params.expectedWorktreeId !== undefined &&
    sessionOwnership.worktreeId !== params.expectedWorktreeId
  ) {
    await assertSessionWorktree(db, {
      kiloSessionId: sessionOwnership.kiloSessionId,
      cloudAgentSessionId: params.cloudAgentSessionId,
      expectedWorktreeId: params.expectedWorktreeId,
    });
  }
  return sessionOwnership;
}

/**
 * Overlaps the organization session ownership check with control-token
 * minting. Callers construct the Worker client only after this resolves, so a
 * refused session never reaches the Worker while an accepted read pays for
 * both in one round trip.
 */
async function authorizeOrganizationSessionWithControlToken(params: {
  organizationId: string;
  userId: string;
  user: User;
  headersList: Headers | undefined;
  cloudAgentSessionId: string;
  expectedWorktreeId?: string;
}) {
  const [ownership, token] = await Promise.allSettled([
    assertOrganizationOwnsSession({
      organizationId: params.organizationId,
      userId: params.userId,
      cloudAgentSessionId: params.cloudAgentSessionId,
      ...(params.expectedWorktreeId === undefined
        ? {}
        : { expectedWorktreeId: params.expectedWorktreeId }),
    }),
    createCloudAgentControlToken(params.user, params.headersList, params.organizationId),
  ]);
  if (ownership.status === 'rejected') throw ownership.reason;
  if (token.status === 'rejected') throw token.reason;
  return { ...ownership.value, authToken: token.value };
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

async function resolveNonStackedOrganizationRepositoryParams(params: {
  organizationId: string;
  userId: string;
  gitlabProject: string | undefined;
  expectedGitLabInstanceUrl: string | undefined;
  githubRepo: string | undefined;
  githubIntegrationId: string | undefined;
  bitbucketRepo: { fullName: string; workspaceUuid: string; repositoryUuid: string } | undefined;
  publicRepoUrl: string | undefined;
}): Promise<PrepareSessionRepositoryResolution> {
  const { organizationId, userId, gitlabProject, expectedGitLabInstanceUrl } = params;

  if (gitlabProject) {
    let repositoriesResult: Awaited<ReturnType<typeof fetchGitLabRepositoriesForOrganization>>;
    try {
      repositoriesResult = await fetchGitLabRepositoriesForOrganization(
        organizationId,
        userId,
        false
      );
    } catch (error) {
      // One failure, one report: the procedure throws the classified cause
      // and the tRPC Sentry middleware captures that answer. An inner
      // capture here would file the same request twice. The helper already
      // wrote the one structured line that names the failure class.
      //
      // Only the classified error travels as the linked exception; a raw
      // error here could carry transport details such as a self-managed
      // instance hostname or certificate name into the Sentry report. An
      // unclassified error keeps a name-only cause.
      const classified = error instanceof GitLabRepositoriesFetchError;
      const retryable = classified && isRetryableGitLabRepositoriesFailure(error.failure);
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: retryable
          ? GITLAB_PROJECT_VALIDATION_UNAVAILABLE_MESSAGE
          : GITLAB_PROJECT_VALIDATION_FAILED_MESSAGE,
        cause: classified
          ? error
          : new Error(`GitLab project validation failed with ${sanitizeGitLabErrorName(error)}`),
      });
    }
    const projectAvailable =
      repositoriesResult.integrationInstalled &&
      repositoriesResult.repositories.some(
        repo => repo.fullName.toLowerCase() === gitlabProject.toLowerCase()
      );
    if (!projectAvailable) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message:
          "That GitLab project is not available through this organization's GitLab integration.",
      });
    }

    const instanceUrl = repositoriesResult.instanceUrl ?? 'https://gitlab.com';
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

  if (params.bitbucketRepo) {
    const bitbucketRepo = params.bitbucketRepo;
    const canonicalUrl = `https://bitbucket.org/${bitbucketRepo.fullName}.git`;
    return {
      gitParams: {
        gitUrl: canonicalUrl,
        platform: PLATFORM.BITBUCKET,
        bitbucketWorkspaceUuid: bitbucketRepo.workspaceUuid,
        bitbucketRepositoryUuid: bitbucketRepo.repositoryUuid,
      },
      repository: {
        platform: 'bitbucket',
        fullName: bitbucketRepo.fullName,
        canonicalUrl,
      },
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
    organizationId,
    githubRepo: params.githubRepo,
    ...(params.githubIntegrationId === undefined
      ? {}
      : { githubIntegrationId: params.githubIntegrationId }),
  });
  if (!params.githubRepo) return { gitParams, repository: undefined };
  return {
    gitParams,
    repository: {
      platform: 'github',
      fullName: params.githubRepo,
      canonicalUrl: `https://github.com/${params.githubRepo}`,
      ...(gitParams.githubIntegrationId
        ? { githubIntegrationId: gitParams.githubIntegrationId }
        : {}),
    },
  };
}

// Extend base schemas with organizationId for organization context
const CreateWorktreeChatInput = baseCreateWorktreeChatNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const InitiateFromPreparedSessionInput = baseInitiateFromPreparedSessionNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const SendMessageInput = baseSendMessageNextSchema.safeExtend({
  organizationId: canonicalOrganizationIdSchema,
});

const InterruptSessionInput = baseInterruptSessionNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const CancelQueuedMessageInput = baseCancelQueuedMessageNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const AttachmentUploadUrlInput = cloudAgentGetAttachmentUploadUrlSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const AttachmentUploadUrlsInput = cloudAgentGetAttachmentUploadUrlsSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const ReleasePendingUploadsInput = cloudAgentReleasePendingUploadsSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const GetSessionInput = baseGetSessionNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const GetEgressAuditInput = baseGetEgressAuditNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const ListChildSessionsInput = baseListChildSessionsNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const GetSessionMessagesPageInput = baseGetSessionMessagesPageNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const GetSessionToolPartDetailInput = baseGetSessionToolPartDetailNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const GetPendingInteractionsInput = baseGetPendingInteractionsNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const GetSandboxStatusInput = baseGetSandboxStatusNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const WorktreeChangesInput = baseWorktreeChangesNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const WorktreeFileInput = baseWorktreeFileNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const StackedWorkspaceSourceInput = baseGetStackedWorkspaceSourceNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const SyncWorktreeBranchInput = baseSyncWorktreeBranchNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const RestackWorktreeBranchInput = baseRestackWorktreeBranchNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const WorkspaceArtifactsInput = workspaceArtifactSessionInputSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const WorkspaceArtifactDownloadInput = workspaceArtifactDownloadInputSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const WorkspaceArtifactDeleteInput = workspaceArtifactDeleteInputSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const CreateTerminalInput = baseCreateTerminalNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const CreatePreviewInput = z.intersection(
  baseCreatePreviewNextSchema,
  z.object({ organizationId: canonicalOrganizationIdSchema })
);

const ListPreviewServicesInput = z.intersection(
  baseListPreviewServicesNextSchema,
  z.object({ organizationId: canonicalOrganizationIdSchema })
);

const RefreshTerminalTicketInput = baseRefreshTerminalTicketNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const ResizeTerminalInput = baseResizeTerminalNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const CloseTerminalInput = baseCloseTerminalNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const AnswerQuestionInput = baseAnswerQuestionNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const RejectQuestionInput = baseRejectQuestionNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const AnswerPermissionInput = baseAnswerPermissionNextSchema.extend({
  organizationId: canonicalOrganizationIdSchema,
});

const ListGitHubRepositoriesInput = z.object({
  organizationId: canonicalOrganizationIdSchema,
  forceRefresh: z.boolean().optional().default(false),
  search: z.string().max(REPOSITORY_SEARCH_MAX_LENGTH).optional(),
  limit: z.number().int().min(1).max(REPOSITORY_PAGE_MAX_LIMIT).optional(),
  offset: z.number().int().min(0).optional(),
});

const ListGitLabRepositoriesInput = z.object({
  organizationId: canonicalOrganizationIdSchema,
  forceRefresh: z.boolean().optional().default(false),
  search: z.string().max(REPOSITORY_SEARCH_MAX_LENGTH).optional(),
  limit: z.number().int().min(1).max(REPOSITORY_PAGE_MAX_LIMIT).optional(),
  offset: z.number().int().min(0).optional(),
});

const ListBitbucketRepositoriesInput = z.object({
  organizationId: canonicalOrganizationIdSchema,
  forceRefresh: z.boolean().optional().default(false),
});

/** Counts a path refusal from the raw request, then lets the input parse refuse it. */
const artifactProcedure = organizationMemberProcedure.use(async ({ getRawInput, next }) => {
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

async function withOrganizationHostedWorkspaceClient<T>(
  ctx: { user: User; headersList?: Headers },
  organizationId: string,
  call: (client: CloudAgentNextClient) => Promise<T>
): Promise<T> {
  const authToken = await createCloudAgentControlToken(ctx.user, ctx.headersList, organizationId);
  const client = createCloudAgentNextClient(authToken);
  try {
    return await call(client);
  } catch (error) {
    rethrowHostedWorkspaceError(error);
  }
}

/**
 * Cloud Agent Next Router (Organization Context)
 *
 * This router provides endpoints for the new cloud-agent-next worker that uses:
 * - V2 WebSocket-based API (no SSE streaming)
 * - New message format (Message + Part[])
 * - New modes ('plan' | 'build')
 *
 * All mutations return immediately with execution info; streaming is handled
 * separately via WebSocket connection.
 */
type OrganizationSessionMessagesPageInput = z.infer<typeof GetSessionMessagesPageInput>;

function isScopedOrganizationBrowserRead(ctx: TRPCContext): boolean {
  return (
    ctx.scopedUtsBrowserSession === true &&
    ctx.authViaToken !== true &&
    ctx.cloudAgentAuthority === undefined
  );
}

/**
 * Reads one organization Cloud Agent transcript page for a session whose
 * ownership and organization access were already verified.
 */
export async function readOrganizationCloudAgentSessionMessagesPage(
  ctx: TRPCContext,
  input: OrganizationSessionMessagesPageInput,
  signal?: AbortSignal,
  authToken?: string,
  scopedQuery?: (
    procedure: 'getSessionMessagesPage',
    input: object,
    options?: { signal?: AbortSignal }
  ) => Promise<unknown>
) {
  const readStartedAt = performance.now();
  const scopedBrowser = isScopedOrganizationBrowserRead(ctx);
  try {
    return await withControlPlaneReadBudget({
      clock: ctx,
      message: CLOUD_AGENT_READ_ERRORS.sessionMessages,
      read: async budget => {
        if (scopedBrowser) {
          const organizationId = input.organizationId.toLowerCase();
          const pageInput = {
            sessionId: input.sessionId,
            kiloSessionId: input.kiloSessionId,
            cursor: input.cursor,
            limit: input.limit,
            toolDisplay: input.toolDisplay,
          };
          if (scopedQuery !== undefined) {
            return baseGetSessionMessagesPageNextOutputSchema.parse(
              await scopedQuery(
                'getSessionMessagesPage',
                {
                  ...pageInput,
                  organizationId,
                },
                { signal: signal === undefined ? budget : AbortSignal.any([signal, budget]) }
              )
            );
          }
          return queryScopedOrganizationSessionMessagesPage(
            ctx,
            pageInput,
            input.organizationId,
            () =>
              new TRPCError({
                code: 'SERVICE_UNAVAILABLE',
                message: CLOUD_AGENT_READ_ERRORS.sessionMessages,
              }),
            signal === undefined ? budget : AbortSignal.any([signal, budget])
          );
        }
        const resolvedAuthToken =
          authToken ??
          (await createCloudAgentControlToken(ctx.user, ctx.headersList, input.organizationId));
        // A forwarded UTS bearer goes only to the canonical Worker, with no internal key.
        const client =
          ctx.userBearerFamily === 'uts'
            ? createCloudAgentNextClient(resolvedAuthToken, { forwardedUtsBearer: true })
            : createCloudAgentNextClient(resolvedAuthToken);
        const request = {
          sessionId: input.sessionId,
          kiloSessionId: input.kiloSessionId,
          cursor: input.cursor,
          limit: input.limit,
          toolDisplay: input.toolDisplay,
        };
        return signal === undefined
          ? client.getSessionMessagesPage(request, input.organizationId)
          : client.getSessionMessagesPage(request, input.organizationId, {
              signal: AbortSignal.any([signal, budget]),
            });
      },
    });
  } catch (error) {
    throwIfCallerAborted(signal, error);
    throw (
      organizationWorkerForbiddenError(error, ctx.cloudAgentAuthority !== undefined) ??
      sessionReadTrpcError(
        error,
        {
          notFound: SESSION_NOT_FOUND_MESSAGE,
          unavailable: CLOUD_AGENT_READ_ERRORS.sessionMessages,
        },
        { path: ctx.trpcPath, startedAt: readStartedAt }
      ) ??
      error
    );
  }
}

export const organizationCloudAgentNextRouter = createTRPCRouter({
  getSandboxSelectionOptions: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(
      z.object({
        devcontainer: z.boolean().optional(),
        repositoryType: z.enum(['github', 'gitlab', 'bitbucket', 'git']).optional(),
        repositoryFullName: z.string().min(1).max(500).optional(),
        // The organization's review settings ask for review-ready offers.
        capability: z.literal('review').optional(),
      })
    )
    .output(sandboxSelectionCapabilitiesSchema)
    .query(async ({ ctx, input }) => {
      // Review settings read the same scoped offers as their save. A scoped
      // browser session must reach the Worker's target-organization check, so
      // it never mints a general control token for review compute.
      if (input.capability === 'review') {
        return loadSandboxCapabilities(ctx, input.organizationId, input.repositoryType, 'review');
      }
      const client =
        ctx.userBearerFamily === 'uts'
          ? createNativeUtsSessionClient(ctx, input.organizationId)
          : createCloudAgentNextClient(
              await createCloudAgentControlToken(ctx.user, ctx.headersList, input.organizationId)
            );
      return await client.getSandboxSelectionOptions({
        kilocodeOrganizationId: input.organizationId,
        ...(input.repositoryType ? { repositoryType: input.repositoryType } : {}),
        ...(input.repositoryFullName ? { repositoryFullName: input.repositoryFullName } : {}),
      });
    }),

  /**
   * Prepare a new cloud agent session (organization context).
   *
   * Creates the DB record and cloud-agent-next DO entry in one call.
   * The session is in "prepared" state and can be initiated via
   * initiateFromPreparedSession.
   */
  prepareSession: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(organizationPrepareSessionNextSchema)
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
        bitbucketRepo,
        publicRepoUrl,
        baseBranch,
        stackOnWorktreeId,
        organizationId,
        attachments,
        ...restInput
      } = input;

      // Independent read-only preflight stages all start together; the Worker
      // client still waits for every one of them before construction.
      const repositoryPreflight =
        stackOnWorktreeId === undefined
          ? resolveNonStackedOrganizationRepositoryParams({
              organizationId,
              userId: ctx.user.id,
              gitlabProject,
              expectedGitLabInstanceUrl,
              githubRepo,
              githubIntegrationId,
              bitbucketRepo,
              publicRepoUrl,
            }).then(resolution => ({ kind: 'resolved' as const, resolution }))
          : Promise.resolve({ kind: 'stacked' as const, worktreeId: stackOnWorktreeId });

      const [authToken, eligibility, sidebarParentAdmission, resolvedRepository] =
        await Promise.all([
          createCloudAgentControlToken(ctx.user, ctx.headersList, organizationId),
          computeCloudAgentNextBalanceCheckEligibility({
            fromDb: db,
            user: ctx.user,
            modelId: input.model,
            organizationId,
          }),
          ctx.scopedUtsBrowserSession === true &&
          !ctx.cloudAgentAuthority &&
          !ctx.headersList?.has('authorization')
            ? mintWorkspaceBrowserAdmission(ctx, WORKSPACE_PARENT_SCOPE, organizationId)
            : Promise.resolve(undefined),
          repositoryPreflight,
        ]);
      const client = createCloudAgentNextClientForModel(authToken, {
        ...eligibility,
        ...(ctx.cloudAgentAuthority && { delegatedAuthority: true }),
        ...(sidebarParentAdmission === undefined ? {} : { sidebarParentAdmission }),
      });

      // Profile resolution happens inside cloud-agent-next. Tokens are resolved
      // there as well via GIT_TOKEN_SERVICE. We forward profileId + inline
      // envVars/setupCommands/mcpServers overrides unchanged.
      let gitParams: PrepareSessionGitParams;
      let repository: StackedWorkspaceRepository | undefined;
      let stackedParent: Awaited<ReturnType<typeof resolveStackedWorkspaceSource>> | undefined;

      if (resolvedRepository.kind === 'resolved') {
        gitParams = resolvedRepository.resolution.gitParams;
        repository = resolvedRepository.resolution.repository;
      } else {
        stackedParent = await resolveStackedWorkspaceSource({
          db,
          client: ctx.cloudAgentAuthority
            ? {
                getSession: id =>
                  client.getSession(id, organizationId, resolvedRepository.worktreeId),
              }
            : client,
          userId: ctx.user.id,
          organizationId,
          worktreeId: resolvedRepository.worktreeId,
        });
        assertSuppliedRepositoryMatchesParent({
          supplied: {
            githubRepo,
            githubIntegrationId,
            gitlabProject,
            publicRepoUrl,
            bitbucketRepo,
          },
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
        organizationId,
        ...(stackOnWorktreeId !== undefined ? { stackOnWorktreeId } : {}),
        ...(baseBranch !== undefined ? { baseBranch } : {}),
        ...(input.upstreamBranch !== undefined ? { upstreamBranch: input.upstreamBranch } : {}),
        ...(repository ? { repository } : {}),
        ...(stackedParent ? { parent: stackedParent } : {}),
      });

      let linkedObjectKeys: string[] = [];
      try {
        // New-session flows call prepareSession without a follow-up
        // sendMessage, so the attachment rows must be linked before prepare
        // can accept the session; otherwise the reaper deletes new-session
        // objects.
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
            kilocodeOrganizationId: organizationId,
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

  createWorktreeChat: organizationMemberOnlyMutationProcedure
    .input(CreateWorktreeChatInput)
    .output(baseCreateWorktreeChatNextOutputSchema)
    .mutation(({ ctx, input }) =>
      createWorktreeChat({
        user: ctx.user,
        headersList: ctx.headersList,
        sourceKiloSessionId: input.sourceKiloSessionId,
        cloudAgentSessionId: input.cloudAgentSessionId,
        operationKey: input.operationKey,
        kiloSessionId: input.kiloSessionId,
        organizationId: input.organizationId,
        browser: {
          scopedUtsBrowserSession: ctx.scopedUtsBrowserSession,
          webSessionId: ctx.webSessionId,
          utsBrowserSession: ctx.utsBrowserSession,
        },
      })
    ),

  /**
   * Initiate a prepared session (V2 - WebSocket-based, organization context).
   *
   * Returns immediately with execution info and WebSocket URL for streaming.
   * The client connects to the streamUrl separately to receive events.
   */
  initiateFromPreparedSession: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(InitiateFromPreparedSessionInput)
    .output(baseInitiateSessionNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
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
   * List the sessions directly created by the current organization-scoped
   * parent. The authority is pinned to this organization by the Worker.
   */
  listChildSessions: organizationMemberProcedure
    .input(ListChildSessionsInput)
    .output(baseListChildSessionsNextOutputSchema)
    .query(async ({ ctx, input }) => {
      if (ctx.cloudAgentAuthority === undefined) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Cloud Agent authority required',
        });
      }
      const authToken = await createCloudAgentControlToken(
        ctx.user,
        ctx.headersList,
        input.organizationId
      );
      return await createCloudAgentNextClient(authToken).listChildSessions(input);
    }),

  /**
   * Send a message to an existing session (V2 - WebSocket-based, organization context).
   *
   * Returns immediately with execution info and WebSocket URL for streaming.
   * The client connects to the streamUrl separately to receive events.
   */
  sendMessage: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(SendMessageInput)
    .output(baseInitiateSessionNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const modelIdFromPayload = input.payload.model;
      const [ownership, token, eligibility] = await Promise.allSettled([
        assertOrganizationOwnsSession({
          organizationId: input.organizationId,
          userId: ctx.user.id,
          cloudAgentSessionId: input.cloudAgentSessionId,
          expectedWorktreeId: input.expectedWorktreeId,
        }),
        createCloudAgentControlToken(ctx.user, ctx.headersList, input.organizationId),
        modelIdFromPayload === undefined
          ? Promise.resolve(undefined)
          : computeCloudAgentNextBalanceCheckEligibility({
              fromDb: db,
              user: ctx.user,
              modelId: modelIdFromPayload,
              organizationId: input.organizationId,
            }),
      ]);
      if (ownership.status === 'rejected') throw ownership.reason;
      if (token.status === 'rejected') throw token.reason;
      if (eligibility.status === 'rejected') throw eligibility.reason;
      const authToken = token.value;
      let modelId = modelIdFromPayload;
      if (modelId === undefined) {
        try {
          modelId = (
            await createCloudAgentNextClient(authToken).getSession(
              input.cloudAgentSessionId,
              input.organizationId
            )
          ).model;
        } catch {
          // A failed fallback read must not bypass balance checks.
          modelId = undefined;
        }
      }
      const balanceEligibility =
        eligibility.value ??
        (modelId
          ? await computeCloudAgentNextBalanceCheckEligibility({
              fromDb: db,
              user: ctx.user,
              modelId,
              organizationId: input.organizationId,
            })
          : { isFree: false, hasUserByokAvailable: false });
      const client = createCloudAgentNextClientForModel(authToken, {
        ...balanceEligibility,
        ...(ctx.cloudAgentAuthority && { delegatedAuthority: true }),
      });

      // Tokens are refreshed inside cloud-agent-next (GitHub App installation
      // for GitHub, GIT_TOKEN_SERVICE for managed GitLab). organizationId is
      // consumed by the membership middleware; it is forwarded to the Worker
      // only for delegated authority so scoped raw validation can pin it.
      const workerOrganizationId =
        ctx.cloudAgentAuthority === undefined ? undefined : input.organizationId;
      const attachments = input.attachments;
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
          ...(workerOrganizationId === undefined ? {} : { organizationId: workerOrganizationId }),
          messageId: input.messageId,
          attachments,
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
   * lineage. `organizationId` is forwarded only for delegated authority so the
   * Worker's scoped raw-input validation can pin it; ordinary calls keep the
   * existing payload shape.
   */
  getMessageResult: organizationMemberProcedure
    .input(baseGetMessageResultNextSchema.extend({ organizationId: canonicalOrganizationIdSchema }))
    .output(baseGetMessageResultNextOutputSchema.nullable())
    .query(async ({ ctx, input }) => {
      if (ctx.cloudAgentAuthority === undefined && input.expectedWorktreeId === undefined) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'expectedWorktreeId is required',
        });
      }
      const scopedBrowserRead = isScopedOrganizationBrowserRead(ctx);
      let authToken: string;
      if (scopedBrowserRead) {
        await assertOrganizationOwnsSession({
          organizationId: input.organizationId,
          userId: ctx.user.id,
          cloudAgentSessionId: input.cloudAgentSessionId,
          expectedWorktreeId: input.expectedWorktreeId,
        });
        authToken = '';
      } else {
        ({ authToken } = await authorizeOrganizationSessionWithControlToken({
          organizationId: input.organizationId,
          userId: ctx.user.id,
          cloudAgentSessionId: input.cloudAgentSessionId,
          expectedWorktreeId: input.expectedWorktreeId,
          user: ctx.user,
          headersList: ctx.headersList,
        }));
      }
      if (scopedBrowserRead) {
        const unavailable = () =>
          new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message: CLOUD_AGENT_READ_ERRORS.messageResult,
          });
        const organizationId = input.organizationId.toLowerCase();
        const query = await createScopedOrganizationQuery(
          ctx,
          {
            scope: 'cloud-agent-next:org-message-result.read',
            org: organizationId,
          },
          unavailable
        );
        try {
          const result = baseGetMessageResultNextOutputSchema.safeParse(
            await query('getMessageResult', { ...input, organizationId })
          );
          if (
            !result.success ||
            result.data.cloudAgentSessionId !== input.cloudAgentSessionId ||
            result.data.messageId !== input.messageId
          )
            throw unavailable();
          return result.data;
        } catch (error) {
          if (error instanceof TRPCError) throw error;
          if (error instanceof TRPCClientError) {
            if (error.data?.code === 'NOT_FOUND' && error.message === 'Message not found')
              return null;
            if (error.data?.code === 'PRECONDITION_FAILED') {
              throw new TRPCError({
                code: 'PRECONDITION_FAILED',
                message: 'The destination chat is no longer in this worktree',
              });
            }
          }
          throw unavailable();
        }
      }
      const workerOrganizationId =
        ctx.cloudAgentAuthority === undefined ? undefined : input.organizationId;
      const client = createCloudAgentNextClient(authToken);
      return await client.getMessageResult({
        cloudAgentSessionId: input.cloudAgentSessionId,
        messageId: input.messageId,
        ...(workerOrganizationId === undefined ? {} : { organizationId: workerOrganizationId }),
      });
    }),

  getWorktreeChanges: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(WorktreeChangesInput)
    .output(getWorktreeChangesOutputSchema)
    .query(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
      try {
        return await client.getWorktreeChanges(input.cloudAgentSessionId);
      } catch (error) {
        throw (
          organizationWorkerForbiddenError(error, ctx.cloudAgentAuthority !== undefined) ?? error
        );
      }
    }),

  refreshWorktreeChanges: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(WorktreeChangesInput)
    .output(refreshWorktreeChangesOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
      return await client.refreshWorktreeChanges(input.cloudAgentSessionId);
    }),

  getWorktreeFile: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(WorktreeFileInput)
    .output(getWorktreeFileOutputSchema)
    .query(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
      return await client.getWorktreeFile({
        cloudAgentSessionId: input.cloudAgentSessionId,
        path: input.path,
        scope: input.scope,
        expectedRevision: input.expectedRevision,
      });
    }),

  getStackedWorkspaceSource: organizationMemberProcedure
    .input(StackedWorkspaceSourceInput)
    .output(baseStackedWorkspaceSourceNextOutputSchema)
    .query(async ({ ctx, input }) => {
      const authToken = await createCloudAgentControlToken(
        ctx.user,
        ctx.headersList,
        input.organizationId
      );
      const client = createCloudAgentNextClient(authToken);
      const parent = await resolveStackedWorkspaceSource({
        db,
        client,
        userId: ctx.user.id,
        organizationId: input.organizationId,
        worktreeId: input.worktreeId,
      });
      return parent.source;
    }),

  syncWorktreeBranch: organizationMemberMutationProcedure
    .input(SyncWorktreeBranchInput)
    .output(baseSyncWorktreeBranchNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const authToken = await createCloudAgentControlToken(
        ctx.user,
        ctx.headersList,
        input.organizationId
      );
      const client = createCloudAgentNextClient(authToken);
      return await runWorktreeBranchOperation({
        db,
        client,
        userId: ctx.user.id,
        organizationId: input.organizationId,
        cloudAgentSessionId: input.cloudAgentSessionId,
        operation: 'sync',
        scoped: Boolean(ctx.cloudAgentAuthority),
      });
    }),

  restackWorktreeBranch: organizationMemberMutationProcedure
    .input(RestackWorktreeBranchInput)
    .output(baseRestackWorktreeBranchNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const authToken = await createCloudAgentControlToken(
        ctx.user,
        ctx.headersList,
        input.organizationId
      );
      const client = createCloudAgentNextClient(authToken);
      return await runWorktreeBranchOperation({
        db,
        client,
        userId: ctx.user.id,
        organizationId: input.organizationId,
        cloudAgentSessionId: input.cloudAgentSessionId,
        operation: 'restack',
        scoped: Boolean(ctx.cloudAgentAuthority),
      });
    }),

  listWorkspaceArtifacts: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(WorkspaceArtifactsInput)
    .output(listWorkspaceArtifactsOutputSchema)
    .query(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
      const readStartedAt = performance.now();
      try {
        return await client.listWorkspaceArtifacts(
          input.cloudAgentSessionId,
          ctx.cloudAgentAuthority ? input.organizationId : undefined
        );
      } catch (error) {
        throw (
          organizationWorkerForbiddenError(error, ctx.cloudAgentAuthority !== undefined) ??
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
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(WorkspaceArtifactDownloadInput)
    .output(getWorkspaceArtifactDownloadUrlOutputSchema)
    .query(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
      const readStartedAt = performance.now();
      try {
        return await client.getWorkspaceArtifactDownloadUrl(
          input.cloudAgentSessionId,
          input.relativePath,
          ctx.cloudAgentAuthority ? input.organizationId : undefined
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
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(WorkspaceArtifactDeleteInput)
    .output(deleteWorkspaceArtifactOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
      return await client.deleteWorkspaceArtifact({
        cloudAgentSessionId: input.cloudAgentSessionId,
        relativePath: input.relativePath,
        expectedHash: input.expectedHash,
      });
    }),

  createTerminal: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(CreateTerminalInput)
    .output(baseCreateTerminalNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });

      try {
        const client = createCloudAgentNextClient(authToken);
        const result = await client.createTerminal({
          cloudAgentSessionId: input.cloudAgentSessionId,
          cols: input.cols,
          rows: input.rows,
        });
        // A bearer caller mints its terminal ticket at UTS from its own grant.
        if (input.mintTicket === false) return { pty: result.pty, ptyId: result.pty.id };
        // The ticket names the PTY, so it is minted after the create. A PTY nobody can open is
        // closed before the error returns, so it does not keep the sandbox busy and a retry
        // does not leave a second shell running.
        const terminalTicket = await createTerminalTicket({
          headers: ctx.headersList,
          userId: ctx.user.id,
          organizationId: input.organizationId,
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

  createPreview: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(CreatePreviewInput)
    .output(baseCreatePreviewNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const target = previewTargetFromInput(input);
      if (target === null) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'A preview target is required' });
      }

      if (target.worktreeId !== undefined) {
        const ownsWorktree = await verifyOrgOwnsPreviewWorktree(
          db,
          input.organizationId,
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
        await assertOrganizationOwnsSession({
          organizationId: input.organizationId,
          userId: ctx.user.id,
          cloudAgentSessionId: target.cloudAgentSessionId,
        });
      }

      return issuePreviewOpen(
        {
          userId: ctx.user.id,
          port: input.port,
          organizationId: input.organizationId,
          ...target,
        },
        input.path
      );
    }),

  listPreviewServices: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(ListPreviewServicesInput)
    .output(baseListPreviewServicesNextOutputSchema)
    .query(async ({ ctx, input }) => {
      const target = previewTargetFromInput(input);
      if (target === null)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Missing preview target' });
      let authToken: string | undefined;
      if (target.worktreeId !== undefined) {
        const ownsWorktree = await verifyOrgOwnsPreviewWorktree(
          db,
          input.organizationId,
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
        ({ authToken } = await authorizeOrganizationSessionWithControlToken({
          organizationId: input.organizationId,
          userId: ctx.user.id,
          cloudAgentSessionId: target.cloudAgentSessionId,
          user: ctx.user,
          headersList: ctx.headersList,
        }));
      }
      return await createCloudAgentNextClient(
        authToken ??
          (await createCloudAgentControlToken(ctx.user, ctx.headersList, input.organizationId))
      ).listPreviewServices(
        target.worktreeId !== undefined
          ? { ...target, organizationId: input.organizationId }
          : target
      );
    }),

  // Browser sessions only: a bearer caller mints a fresh ticket at UTS `POST /tickets`.
  refreshTerminalTicket: organizationMemberMutationProcedure
    .input(RefreshTerminalTicketInput)
    .output(baseRefreshTerminalTicketNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      await assertOrganizationOwnsSession({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
      });

      return await createTerminalTicket({
        headers: ctx.headersList,
        userId: ctx.user.id,
        organizationId: input.organizationId,
        cloudAgentSessionId: input.cloudAgentSessionId,
        ptyId: input.ptyId,
        auth: ctx,
      });
    }),

  resizeTerminal: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(ResizeTerminalInput)
    .output(baseResizeTerminalNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });

      try {
        const client = createCloudAgentNextClient(authToken);
        return await client.resizeTerminal({
          cloudAgentSessionId: input.cloudAgentSessionId,
          ptyId: input.ptyId,
          cols: input.cols,
          rows: input.rows,
        });
      } catch (error) {
        rethrowAsTerminalError(error);
      }
    }),

  closeTerminal: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(CloseTerminalInput)
    .output(baseCloseTerminalNextOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });

      try {
        const client = createCloudAgentNextClient(authToken);
        return await client.closeTerminal({
          cloudAgentSessionId: input.cloudAgentSessionId,
          ptyId: input.ptyId,
        });
      } catch (error) {
        rethrowAsTerminalError(error);
      }
    }),

  /**
   * Generate a presigned URL for uploading a canonical Cloud Agent attachment.
   */
  getAttachmentUploadUrl: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(AttachmentUploadUrlInput)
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
   * attachments in one admission transaction (organization context).
   */
  getAttachmentUploadUrls: organizationMemberMutationProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
      utsOrganizationBound: true,
      mcpExcluded: true,
    })
    .input(AttachmentUploadUrlsInput)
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
   * Release abandoned composer files' pending-ledger rows in the organization
   * context. The rows are keyed by the uploading member's user id, so the
   * release is still scoped to ctx.user.id; organizationId only gates
   * membership.
   */
  releasePendingUploads: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(ReleasePendingUploadsInput)
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await releasePendingUploads(ctx.user.id, input.objectKeys);
      return { success: true };
    }),

  /**
   * Interrupt a running session by killing all associated processes (organization context).
   */
  interruptSession: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(InterruptSessionInput)
    .output(
      z.object({
        success: z.boolean(),
        message: z.string(),
        processesFound: z.boolean(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.sessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
      const workerOrganizationId =
        ctx.cloudAgentAuthority === undefined ? undefined : input.organizationId;

      return client
        .interruptSession(input.sessionId, workerOrganizationId)
        .catch(rethrowCloudAgentInterruptError);
    }),

  /**
   * The capture time of the session's workspace snapshot, or null when the
   * workspace has none (organization context).
   */
  getWakeup: organizationMemberProcedure
    .input(
      z
        .object({
          sessionId: z.string().min(1),
          organizationId: canonicalOrganizationIdSchema,
        })
        .strict()
    )
    .query(async ({ ctx, input, signal }) => {
      const ingressAt = Date.now();
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.sessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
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

  cancelWakeup: organizationMemberMutationProcedure
    .input(
      z
        .object({
          sessionId: z.string().min(1),
          organizationId: canonicalOrganizationIdSchema,
          id: z.string().min(1).max(128),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.sessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
      return client.cancelWakeup(input.sessionId, input.id);
    }),

  getWorkspaceSnapshotRecovery: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(
      z
        .object({
          sessionId: z.string().min(1),
          organizationId: canonicalOrganizationIdSchema,
        })
        .strict()
    )
    .output(
      z.union([z.object({ capturedAt: z.number().int().nonnegative().nullable() }), z.null()])
    )
    .query(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.sessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
      return await client.getWorkspaceSnapshotRecovery(input.sessionId);
    }),

  /**
   * Remove the session's workspace snapshot on explicit user action
   * (organization context).
   */
  removeWorkspaceSnapshot: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(
      z
        .object({
          sessionId: z.string().min(1),
          organizationId: canonicalOrganizationIdSchema,
        })
        .strict()
    )
    .output(z.object({ success: z.literal(true) }))
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.sessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
      return await client.removeWorkspaceSnapshot(input.sessionId);
    }),

  /**
   * Cancel one queued (not yet accepted) message by id. Never interrupts the
   * active run; a missing id or the accepted current message returns
   * `{ dropped: false }`.
   */
  cancelQueuedMessage: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(CancelQueuedMessageInput)
    .output(z.object({ dropped: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.sessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);

      return await client.cancelQueuedMessage(
        input.sessionId,
        input.messageId,
        ctx.cloudAgentAuthority ? input.organizationId : undefined
      );
    }),

  answerQuestion: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(AnswerQuestionInput)
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.sessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
      try {
        return await client.answerQuestion({
          sessionId: input.sessionId,
          questionId: input.questionId,
          answers: input.answers,
          organizationId: ctx.cloudAgentAuthority ? input.organizationId : undefined,
        });
      } catch (error) {
        rethrowCloudAgentError(error);
      }
    }),

  rejectQuestion: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(RejectQuestionInput)
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.sessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
      try {
        return await client.rejectQuestion({
          sessionId: input.sessionId,
          questionId: input.questionId,
          organizationId: ctx.cloudAgentAuthority ? input.organizationId : undefined,
        });
      } catch (error) {
        rethrowCloudAgentError(error);
      }
    }),

  answerPermission: organizationMemberMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(AnswerPermissionInput)
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.sessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
      return await client.answerPermission({
        sessionId: input.sessionId,
        permissionId: input.permissionId,
        response: input.response,
      });
    }),

  /**
   * Read the interactions an organization session currently waits on.
   * Ownership is checked first, so a foreign session fails instead of reading
   * an empty set. The personal procedure cannot serve an organization session
   * (its ownership check requires a null `organization_id`), so the in-place
   * widget approve needs this organization-scoped twin beside `answerPermission`.
   */
  getPendingInteractions: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentPendingInteractionsRead })
    .input(GetPendingInteractionsInput)
    .output(baseGetPendingInteractionsNextOutputSchema)
    .query(async ({ ctx, input }) => {
      if (ctx.orgPendingInteractionsGrant !== undefined) {
        return baseGetPendingInteractionsNextOutputSchema.parse(
          await queryOrgPendingInteractions(
            ctx.orgPendingInteractionsGrant,
            ctx.user.id,
            ctx.headersList,
            input
          )
        );
      }
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
      return await client.getPendingInteractions(
        input.cloudAgentSessionId,
        ctx.cloudAgentAuthority ? input.organizationId : undefined
      );
    }),

  /**
   * Get session state from cloud-agent-next DO (organization context).
   * Returns sanitized session info (no secrets).
   */
  getSessionMessagesPage: organizationMemberProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.cloudAgentOrgSessionHistoryHydrate,
      utsOrganizationBound: true,
    })
    .input(GetSessionMessagesPageInput)
    .output(baseGetSessionMessagesPageNextOutputSchema)
    .query(async ({ ctx, input, signal }) => {
      if (isScopedOrganizationBrowserRead(ctx)) {
        const sessionMessagesUnavailableError = () =>
          new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message: CLOUD_AGENT_READ_ERRORS.sessionMessages,
          });
        const [ownership, scopedQuery] = await Promise.allSettled([
          assertOrganizationOwnsSession({
            organizationId: input.organizationId,
            userId: ctx.user.id,
            cloudAgentSessionId: input.sessionId,
          }),
          createScopedOrganizationQuery(
            ctx,
            {
              scope: 'cloud-agent-next:org-session-history.hydrate',
              org: input.organizationId.toLowerCase(),
            },
            sessionMessagesUnavailableError,
            signal
          ),
        ]);
        if (ownership.status === 'rejected') throw ownership.reason;
        if (scopedQuery.status === 'rejected') {
          throwIfCallerAborted(signal, scopedQuery.reason);
          throw scopedQuery.reason;
        }
        return readOrganizationCloudAgentSessionMessagesPage(
          ctx,
          input,
          signal,
          undefined,
          scopedQuery.value
        );
      }
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.sessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      return readOrganizationCloudAgentSessionMessagesPage(ctx, input, signal, authToken);
    }),

  getBackgroundActivity: organizationMemberProcedure
    .input(
      z
        .object({
          cloudAgentSessionId: z.string().regex(/^workspace_[\w-]+$/),
          organizationId: canonicalOrganizationIdSchema,
        })
        .strict()
    )
    .output(backgroundActivityInventorySchema.nullable())
    .query(async ({ ctx, input, signal }) => {
      const ingressAt = Date.now();
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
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
          organizationWorkerForbiddenError(error, ctx.cloudAgentAuthority !== undefined) ??
          passiveSessionReadTrpcError(error, messages, {
            path: ctx.trpcPath,
            startedAt: readStartedAt,
          }) ??
          error
        );
      }
    }),

  getAgentBoard: organizationMemberProcedure
    .input(
      z
        .object({
          cloudAgentSessionId: z.string().regex(/^workspace_[\w-]+$/),
          organizationId: canonicalOrganizationIdSchema,
        })
        .strict()
    )
    .output(agentBoardSchema.nullable())
    .query(async ({ ctx, input, signal }) => {
      const ingressAt = Date.now();
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);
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
          organizationWorkerForbiddenError(error, ctx.cloudAgentAuthority !== undefined) ??
          passiveSessionReadTrpcError(error, messages, {
            path: ctx.trpcPath,
            startedAt: readStartedAt,
          }) ??
          error
        );
      }
    }),

  /** Complete stored details for an expanded tool preview; authorized on every read. */
  getSessionToolPartDetail: organizationMemberProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.cloudAgentOrgSessionHistoryHydrate,
      utsOrganizationBound: true,
    })
    .input(GetSessionToolPartDetailInput)
    .output(baseGetSessionToolPartDetailNextOutputSchema)
    .query(async ({ ctx, input }) => {
      if (ctx.userBearerFamily === 'uts') {
        const { organizationId, ...detail } = input;
        const client = createNativeUtsSessionClient(ctx, organizationId);
        await assertOrganizationOwnsSession({
          organizationId,
          userId: ctx.user.id,
          cloudAgentSessionId: input.sessionId,
        });
        return client.getSessionToolPartDetail(detail, organizationId);
      }
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.sessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      return createCloudAgentNextClient(authToken).getSessionToolPartDetail(
        {
          sessionId: input.sessionId,
          kiloSessionId: input.kiloSessionId,
          messageId: input.messageId,
          partId: input.partId,
          callId: input.callId,
        },
        ctx.cloudAgentAuthority ? input.organizationId : undefined
      );
    }),

  getSession: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(GetSessionInput)
    .output(baseGetSessionNextOutputSchema)
    .query(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      const client = createCloudAgentNextClient(authToken);

      const readStartedAt = performance.now();
      try {
        return await withControlPlaneReadBudget({
          clock: ctx,
          message: CLOUD_AGENT_READ_ERRORS.sessionState,
          read: () => client.getSession(input.cloudAgentSessionId, input.organizationId),
        });
      } catch (error) {
        throw (
          organizationWorkerForbiddenError(error, ctx.cloudAgentAuthority !== undefined) ??
          sessionReadTrpcError(
            error,
            {
              notFound: SESSION_NOT_FOUND_MESSAGE,
              unavailable: CLOUD_AGENT_READ_ERRORS.sessionState,
            },
            { path: ctx.trpcPath, startedAt: readStartedAt }
          ) ??
          error
        );
      }
    }),

  getEgressAudit: organizationMemberProcedure
    .input(GetEgressAuditInput)
    .output(baseGetEgressAuditNextOutputSchema)
    .query(async ({ ctx, input }) => {
      const { authToken } = await authorizeOrganizationSessionWithControlToken({
        organizationId: input.organizationId,
        userId: ctx.user.id,
        cloudAgentSessionId: input.cloudAgentSessionId,
        user: ctx.user,
        headersList: ctx.headersList,
      });
      return await createCloudAgentNextClient(authToken).getEgressAudit({
        cloudAgentSessionId: input.cloudAgentSessionId,
        cursor: input.cursor,
        limit: input.limit,
      });
    }),

  getSandboxStatus: baseProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      utsOrganizationBound: true,
    })
    .input(GetSandboxStatusInput)
    .output(baseGetSandboxStatusNextOutputSchema)
    .query(async ({ ctx, input }) => {
      try {
        await ensureOrganizationAccess(ctx, input.organizationId);
      } catch (error) {
        throw new TRPCError({
          code:
            error instanceof TRPCError && error.code === 'UNAUTHORIZED'
              ? 'UNAUTHORIZED'
              : 'FORBIDDEN',
          message: 'Session not found or access denied',
        });
      }
      const [ownership, token] = await Promise.allSettled([
        assertOrganizationOwnsSession({
          organizationId: input.organizationId,
          userId: ctx.user.id,
          cloudAgentSessionId: input.cloudAgentSessionId,
        }),
        createCloudAgentControlToken(ctx.user, ctx.headersList, input.organizationId),
      ]);
      if (ownership.status === 'rejected') {
        const error = ownership.reason;
        throw new TRPCError({
          code:
            error instanceof TRPCError && error.code === 'UNAUTHORIZED'
              ? 'UNAUTHORIZED'
              : 'FORBIDDEN',
          message: 'Session not found or access denied',
        });
      }
      if (token.status === 'rejected') throw token.reason;
      const authToken = token.value;
      const client = createCloudAgentNextClient(authToken);
      return await withControlPlaneReadBudget({
        clock: ctx,
        message: CLOUD_AGENT_READ_ERRORS.sandboxStatus,
        read: () => client.getSandboxStatus(input.cloudAgentSessionId),
      });
    }),

  checkEligibility: organizationMemberProcedure
    .input(z.object({ organizationId: canonicalOrganizationIdSchema }))
    .query(async ({ ctx, input }) => {
      const { balance } = await getBalanceForOrganizationUser(input.organizationId, ctx.user.id);
      return buildCloudAgentNextEligibility(balance);
    }),

  /**
   * List GitHub repositories available for cloud agent sessions (organization context).
   */
  listGitHubRepositories: baseProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.hostedRepositoriesRead,
      utsAlternate: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      utsOrganizationBound: true,
    })
    .input(ListGitHubRepositoriesInput)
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
      // Delegated calls and Cloud Agent session grants must be bound to this organization.
      // The CLI's account-wide repository grant relies on the membership check below.
      if (
        ctx.utsVerifiedScope !== undefined &&
        ctx.utsVerifiedScope !== KILO_API_UTS_SCOPES.hostedRepositoriesRead &&
        ctx.signedOrganizationId !== input.organizationId
      ) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Organization does not match the credential',
        });
      }
      try {
        await ensureOrganizationAccess(ctx, input.organizationId);
      } catch (error) {
        if (error instanceof TRPCError && error.code === 'UNAUTHORIZED') {
          throw new TRPCError({ code: 'FORBIDDEN', message: error.message });
        }
        throw error;
      }
      const result = await fetchAllGitHubRepositoriesForOrganization(
        input.organizationId,
        input.forceRefresh,
        'agent'
      );
      const filteredRepositories =
        input.search === undefined
          ? result.repositories
          : filterRepositoriesBySearch(result.repositories, input.search);
      const usageByKey =
        filteredRepositories.length <= 1
          ? null
          : await fetchRepositoryUsageByKey({
              userId: ctx.user.id,
              organizationId: input.organizationId,
              ...(ctx.headersList === undefined ? {} : { headersList: ctx.headersList }),
            });
      const sortedRepositories = sortRepositoriesByUsage({
        platform: 'github',
        repositories: filteredRepositories,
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
   * List GitLab repositories available for cloud agent sessions (organization context).
   */
  listGitLabRepositories: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.hostedRepositoriesRead })
    .input(ListGitLabRepositoriesInput)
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
      const result = await fetchGitLabRepositoriesForOrganization(
        input.organizationId,
        ctx.user.id,
        input.forceRefresh
      );
      const filteredRepositories =
        input.search === undefined
          ? result.repositories
          : filterRepositoriesBySearch(result.repositories, input.search);
      const usageByKey =
        filteredRepositories.length <= 1
          ? null
          : await fetchRepositoryUsageByKey({
              userId: ctx.user.id,
              organizationId: input.organizationId,
              ...(ctx.headersList === undefined ? {} : { headersList: ctx.headersList }),
            });
      const sortedRepositories = sortRepositoriesByUsage({
        platform: 'gitlab',
        repositories: filteredRepositories,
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

  listBitbucketRepositories: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.hostedRepositoriesRead })
    .input(ListBitbucketRepositoriesInput)
    .output(BitbucketOrganizationRepositoryListResultSchema)
    .query(async ({ ctx, input }) => {
      // Only a browser request through a UTS session carries the mint context; a bearer or
      // legacy session call keeps today's bounded-token arm.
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
      const result = await fetchBitbucketRepositoriesForOrganization(
        input.organizationId,
        ctx.user.id,
        input.forceRefresh,
        ...(mint === undefined ? [] : ([mint] as const))
      );
      if (result.status !== 'available') {
        return result;
      }
      return {
        ...result,
        repositories: await orderRepositoriesByUsage({
          userId: ctx.user.id,
          organizationId: input.organizationId,
          platform: 'bitbucket',
          repositories: result.repositories,
          ...(ctx.headersList === undefined ? {} : { headersList: ctx.headersList }),
        }),
      };
    }),

  /**
   * List the branches of one repository for the new-session flow
   * (organization context). All three providers run against the
   * organization's own connection; the integration and credentials are
   * resolved server-side, never supplied here. `organizationMemberProcedure`
   * runs `ensureOrganizationAccess` before the resolver sees the input.
   */
  listRepositoryBranches: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.hostedRepositoriesRead })
    .input(
      z
        .object({
          organizationId: canonicalOrganizationIdSchema,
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
            organizationId: input.organizationId,
            repositoryFullName: input.repository.fullName,
          }),
      })
    ),

  listHostedWorkspaces: organizationMemberProcedure
    .input(organizationListHostedWorkspacesNextSchema)
    .output(baseListHostedWorkspacesNextOutputSchema)
    .query(({ ctx, input }) => {
      const { organizationId, ...rest } = input;
      return withOrganizationHostedWorkspaceClient(ctx, organizationId, client =>
        client.listHostedWorkspaces(rest)
      );
    }),

  listHostedWorkspaceRepositories: organizationMemberProcedure
    .input(baseListHostedWorkspaceRepositoriesNextSchema)
    .output(baseListHostedWorkspaceRepositoriesNextOutputSchema)
    .query(({ ctx, input }) =>
      withOrganizationHostedWorkspaceClient(ctx, input.organizationId, client =>
        client.listHostedWorkspaceRepositories(input)
      )
    ),

  getHostedWorkspace: organizationMemberProcedure
    .input(organizationGetHostedWorkspaceNextSchema)
    .output(baseGetHostedWorkspaceNextOutputSchema)
    .query(({ ctx, input }) => {
      const { organizationId, ...rest } = input;
      return withOrganizationHostedWorkspaceClient(ctx, organizationId, client =>
        client.getHostedWorkspace(rest)
      );
    }),

  getHostedWorkspaceStatus: organizationMemberProcedure
    .input(organizationGetHostedWorkspaceStatusNextSchema)
    .output(baseGetHostedWorkspaceStatusNextOutputSchema)
    .query(({ ctx, input }) => {
      const { organizationId, ...rest } = input;
      return withOrganizationHostedWorkspaceClient(ctx, organizationId, client =>
        client.getHostedWorkspaceStatus({ ...rest, kilocodeOrganizationId: organizationId })
      );
    }),

  getHostedWorkspaceChanges: organizationMemberProcedure
    .input(organizationGetHostedWorkspaceChangesNextSchema)
    .output(baseGetHostedWorkspaceChangesNextOutputSchema)
    .query(({ ctx, input }) => {
      const { organizationId, ...rest } = input;
      return withOrganizationHostedWorkspaceClient(ctx, organizationId, client =>
        client.getHostedWorkspaceChanges({ ...rest, kilocodeOrganizationId: organizationId })
      );
    }),

  refreshHostedWorkspaceChanges: organizationMemberProcedure
    .input(organizationRefreshHostedWorkspaceChangesNextSchema)
    .output(baseRefreshHostedWorkspaceChangesNextOutputSchema)
    .mutation(({ ctx, input }) => {
      const { organizationId, ...rest } = input;
      return withOrganizationHostedWorkspaceClient(ctx, organizationId, client =>
        client.refreshHostedWorkspaceChanges({ ...rest, kilocodeOrganizationId: organizationId })
      );
    }),

  getHostedWorkspaceChangeFile: organizationMemberProcedure
    .input(organizationGetHostedWorkspaceChangeFileNextSchema)
    .output(baseGetHostedWorkspaceChangeFileNextOutputSchema)
    .query(({ ctx, input }) => {
      const { organizationId, ...rest } = input;
      return withOrganizationHostedWorkspaceClient(ctx, organizationId, client =>
        client.getHostedWorkspaceChangeFile({ ...rest, kilocodeOrganizationId: organizationId })
      );
    }),

  getHostedWorkspacePullRequest: organizationMemberProcedure
    .input(organizationGetHostedWorkspacePullRequestNextSchema)
    .output(baseGetHostedWorkspacePullRequestNextOutputSchema)
    .query(({ ctx, input }) => {
      const { organizationId, ...rest } = input;
      return withOrganizationHostedWorkspaceClient(ctx, organizationId, client =>
        client.getHostedWorkspacePullRequest({ ...rest, kilocodeOrganizationId: organizationId })
      );
    }),

  refreshHostedWorkspacePullRequest: organizationMemberMutationProcedure
    .input(organizationRefreshHostedWorkspacePullRequestNextSchema)
    .output(baseRefreshHostedWorkspacePullRequestNextOutputSchema)
    .mutation(({ ctx, input }) => {
      const { organizationId, ...rest } = input;
      return withOrganizationHostedWorkspaceClient(ctx, organizationId, client =>
        client.refreshHostedWorkspacePullRequest(rest)
      );
    }),

  getHostedWorkspacePullRequestFile: organizationMemberProcedure
    .input(organizationGetHostedWorkspacePullRequestFileNextSchema)
    .output(baseGetHostedWorkspacePullRequestFileNextOutputSchema)
    .query(({ ctx, input }) => {
      const { organizationId, ...rest } = input;
      return withOrganizationHostedWorkspaceClient(ctx, organizationId, client =>
        client.getHostedWorkspacePullRequestFile({
          ...rest,
          kilocodeOrganizationId: organizationId,
        })
      );
    }),

  listHostedSessions: organizationMemberProcedure
    .input(organizationListHostedSessionsNextSchema)
    .output(baseListHostedSessionsNextOutputSchema)
    .query(({ ctx, input }) => {
      const { organizationId, ...rest } = input;
      return withOrganizationHostedWorkspaceClient(ctx, organizationId, client =>
        client.listHostedSessions(rest)
      );
    }),
});
