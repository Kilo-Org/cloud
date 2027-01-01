import { KILO_API_MCP_CALL_SCOPE, type KiloApiUtsScope } from '@kilocode/uts-contracts';
import { describe, expect, it, jest, beforeAll, beforeEach } from '@jest/globals';
import { inspect } from 'node:util';
import { SessionReadUnavailableError } from '@kilocode/web-shared/lib/trpc/session-read-unavailable';
import { WRAPPER_SOCKET_LOSS_ERROR_CODE } from '@kilocode/app-shared/cloud-agent-error';
import { DrizzleQueryError } from 'drizzle-orm';
import type * as TrpcInitModule from '@kilocode/web-shared/lib/trpc/init';
import type { createWorktreeChat as CreateWorktreeChat } from '@/lib/cloud-agent-next/worktree-chat';
import type * as CloudAgentClientModule from '@/lib/cloud-agent-next/cloud-agent-client';
import type * as ScopedBrowserReadModule from '@/lib/cloud-agent-next/scoped-browser-read';
import type { CloudAgentNextClient } from '@/lib/cloud-agent-next/cloud-agent-client';
import type * as MinimumVersionModule from '@kilocode/web-shared/lib/trpc/min-version';
import type * as OrganizationUtilsModule from '@kilocode/web-shared/routers/organizations/utils';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import type * as ZodModule from 'zod';
import type { z } from 'zod';
import {
  cli_sessions_v2,
  organization_memberships,
  organizations,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { and, eq } from 'drizzle-orm';
import type * as SessionOwnership from '@/lib/cloud-agent/session-ownership';
import type * as PreviewWorktreeAccess from '@/lib/cloud-agent-next/preview-worktree-access';
import type {
  GetWorktreeChangesOutput,
  GetWorktreeFileOutput,
  RefreshWorktreeChangesOutput,
  WorktreeFileQuery,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type * as BitbucketIntegrationHelpers from '@/lib/cloud-agent/bitbucket-integration-helpers';
import type { BitbucketOrganizationRepositoryListResult } from '@/lib/cloud-agent/bitbucket-integration-helpers';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import type { verifyOrgOwnsSessionV2ByCloudAgentId } from '@/lib/cloud-agent/session-ownership';
import type * as PendingUploadsModule from '@/lib/r2/cloud-agent-pending-uploads';
import type * as PreviewOpenUrlModule from '@/lib/cloud-agent/preview-open-url';
import type * as UtsEntryTicketModule from '@/lib/cloud-agent/uts-entry-ticket';
import { GitLabRepositoriesFetchError } from '@/lib/cloud-agent/gitlab-repositories-failure';
import type {
  organizationPrepareSessionNextSchema,
  SandboxStatusSnapshot,
} from '@/routers/cloud-agent-next-schemas';
import {
  getSandboxAllocationRequest,
  SELECTABLE_SANDBOX_ALLOCATIONS,
  type SandboxAllocationInput,
  type SandboxSelectionCapabilities,
  type SelectableSandboxAllocation,
  type SelectableSandboxAllocationRequest,
} from '@kilocode/worker-utils/sandbox-allocation';
import type { GetSandboxSelectionOptionsInput } from '@/lib/cloud-agent-next/cloud-agent-client';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import { ARTIFACT_PATH_REFUSED_EVENT } from '@kilocode/web-shared/lib/trpc/artifact-path-refusal';
import { encodeCloudAgentRootSessionsCursor } from '@kilocode/session-ingest-contracts';
import type { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import type * as OrderRepositoriesModule from '@/lib/cloud-agent/order-repositories';

const ORGANIZATION_ID = '9a283301-b75d-4375-a1ba-e319a02e18b7';

type AttachmentReference = { path: string; files: string[] };

/** A valid client message id; the send schema requires one. */
const SEND_MESSAGE_ID = 'msg_123456789abc123456789ABCDE';

const mockPrepareSession = jest.fn<
  (input: {
    githubRepo?: string;
    githubIntegrationId?: string;
    gitUrl?: string;
    platform?: 'github' | 'gitlab' | 'bitbucket';
    bitbucketWorkspaceUuid?: string;
    bitbucketRepositoryUuid?: string;
    devcontainer?: boolean;
    sandboxAllocation?: SandboxAllocationInput;
    kilocodeOrganizationId?: string;
    attachments?: AttachmentReference;
  }) => Promise<{
    cloudAgentSessionId: string;
    kiloSessionId: string;
  }>
>();

const mockSendMessage = jest.fn<
  (input: { attachments?: AttachmentReference; organizationId?: string }) => Promise<{
    cloudAgentSessionId: string;
    status: 'started';
    streamUrl: string;
    messageId: string;
    delivery: 'sent';
  }>
>(() =>
  Promise.resolve({
    cloudAgentSessionId: 'agent_123',
    status: 'started',
    streamUrl: '/stream',
    messageId: 'msg_123456789abc123456789ABCDE',
    delivery: 'sent',
  })
);
const mockInitiateFromPreparedSession =
  jest.fn<(input: { cloudAgentSessionId: string }) => Promise<unknown>>();
const mockGenerateCloudAgentAttachmentUploadUrl = jest.fn<
  (input: {
    userId: string;
    messageUuid: string;
    attachmentId: string;
    contentType: string;
    contentLength: number;
  }) => Promise<{ signedUrl: string; key: string; expiresAt: string }>
>(() => Promise.resolve({ signedUrl: 'signed', key: 'key', expiresAt: 'expires' }));

const mockGetSession =
  jest.fn<(cloudAgentSessionId: string, organizationId?: string) => Promise<{ model?: string }>>();
const mockGetWakeup = jest.fn<CloudAgentNextClient['getWakeup']>();
const mockGetBackgroundActivity = jest.fn<CloudAgentNextClient['getBackgroundActivity']>();
const mockGetAgentBoard = jest.fn<CloudAgentNextClient['getAgentBoard']>();
const mockGetPendingInteractions =
  jest.fn<
    (
      cloudAgentSessionId: string,
      organizationId?: string
    ) => Promise<{ questions: unknown[]; permissions: unknown[] }>
  >();
const mockGetMessageResult = jest.fn<CloudAgentNextClient['getMessageResult']>();
const mockGetEgressAudit =
  jest.fn<(input: CloudAgentClientModule.GetEgressAuditInput) => Promise<unknown>>();
const mockGetSessionMessagesPage = jest.fn<CloudAgentNextClient['getSessionMessagesPage']>();
const mockListWorkspaceArtifacts = jest.fn<CloudAgentNextClient['listWorkspaceArtifacts']>();
const mockGetWorkspaceArtifactDownloadUrl =
  jest.fn<CloudAgentNextClient['getWorkspaceArtifactDownloadUrl']>();
const mockCreateWorktreeChat = jest.fn<typeof CreateWorktreeChat>();

const mockCancelQueuedMessage =
  jest.fn<(input: { sessionId: string; messageId: string }) => Promise<{ dropped: boolean }>>();
const mockAnswerQuestion = jest.fn<CloudAgentNextClient['answerQuestion']>();
const mockRejectQuestion = jest.fn<CloudAgentNextClient['rejectQuestion']>();
const mockGetSandboxStatus =
  jest.fn<(cloudAgentSessionId: string) => Promise<SandboxStatusSnapshot>>();
const mockGetWorktreeChanges =
  jest.fn<(cloudAgentSessionId: string) => Promise<GetWorktreeChangesOutput>>();
const mockRefreshWorktreeChanges =
  jest.fn<(cloudAgentSessionId: string) => Promise<RefreshWorktreeChangesOutput>>();
const mockGetWorktreeFile =
  jest.fn<
    (input: WorktreeFileQuery & { cloudAgentSessionId: string }) => Promise<GetWorktreeFileOutput>
  >();

const mockGetSandboxSelectionOptions =
  jest.fn<(input: GetSandboxSelectionOptionsInput) => Promise<SandboxSelectionCapabilities>>();
const mockListPreviewServices = jest.fn<CloudAgentNextClient['listPreviewServices']>();
const mockDeleteWorkspaceArtifact = jest.fn<CloudAgentNextClient['deleteWorkspaceArtifact']>();

const mockCreateTerminal = jest.fn<CloudAgentNextClient['createTerminal']>();
const mockCloseTerminal = jest.fn<CloudAgentNextClient['closeTerminal']>();
const mockInterruptSession = jest.fn<CloudAgentNextClient['interruptSession']>();
const mockListHostedWorkspaces = jest.fn<CloudAgentNextClient['listHostedWorkspaces']>();
const mockListHostedWorkspaceRepositories =
  jest.fn<CloudAgentNextClient['listHostedWorkspaceRepositories']>();
const mockGetHostedWorkspace = jest.fn<CloudAgentNextClient['getHostedWorkspace']>();
const mockGetHostedWorkspaceStatus = jest.fn<CloudAgentNextClient['getHostedWorkspaceStatus']>();
const mockGetHostedWorkspaceChanges = jest.fn<CloudAgentNextClient['getHostedWorkspaceChanges']>();
const mockRefreshHostedWorkspaceChanges =
  jest.fn<CloudAgentNextClient['refreshHostedWorkspaceChanges']>();
const mockGetHostedWorkspaceChangeFile =
  jest.fn<CloudAgentNextClient['getHostedWorkspaceChangeFile']>();
const mockGetHostedWorkspacePullRequest =
  jest.fn<CloudAgentNextClient['getHostedWorkspacePullRequest']>();
const mockRefreshHostedWorkspacePullRequest =
  jest.fn<CloudAgentNextClient['refreshHostedWorkspacePullRequest']>();
const mockGetHostedWorkspacePullRequestFile =
  jest.fn<CloudAgentNextClient['getHostedWorkspacePullRequestFile']>();
const mockListHostedSessions = jest.fn<CloudAgentNextClient['listHostedSessions']>();
const mockCreateCloudAgentNextClient = jest.fn((_authToken: string, _options?: unknown) => ({
  interruptSession: mockInterruptSession,
  getSandboxSelectionOptions: mockGetSandboxSelectionOptions,
  listPreviewServices: mockListPreviewServices,
  prepareSession: mockPrepareSession,
  initiateFromPreparedSession: mockInitiateFromPreparedSession,
  sendMessage: mockSendMessage,
  getSession: mockGetSession,
  getWakeup: mockGetWakeup,
  getBackgroundActivity: mockGetBackgroundActivity,
  getAgentBoard: mockGetAgentBoard,
  getMessageResult: mockGetMessageResult,
  getEgressAudit: mockGetEgressAudit,
  getSessionMessagesPage: mockGetSessionMessagesPage,
  listWorkspaceArtifacts: mockListWorkspaceArtifacts,
  getWorkspaceArtifactDownloadUrl: mockGetWorkspaceArtifactDownloadUrl,
  getPendingInteractions: mockGetPendingInteractions,
  cancelQueuedMessage: mockCancelQueuedMessage,
  answerQuestion: mockAnswerQuestion,
  rejectQuestion: mockRejectQuestion,
  getSandboxStatus: mockGetSandboxStatus,
  getWorktreeChanges: mockGetWorktreeChanges,
  refreshWorktreeChanges: mockRefreshWorktreeChanges,
  getWorktreeFile: mockGetWorktreeFile,
  deleteWorkspaceArtifact: mockDeleteWorkspaceArtifact,
  createTerminal: mockCreateTerminal,
  closeTerminal: mockCloseTerminal,
  listHostedWorkspaces: mockListHostedWorkspaces,
  listHostedWorkspaceRepositories: mockListHostedWorkspaceRepositories,
  getHostedWorkspace: mockGetHostedWorkspace,
  getHostedWorkspaceStatus: mockGetHostedWorkspaceStatus,
  getHostedWorkspaceChanges: mockGetHostedWorkspaceChanges,
  refreshHostedWorkspaceChanges: mockRefreshHostedWorkspaceChanges,
  getHostedWorkspaceChangeFile: mockGetHostedWorkspaceChangeFile,
  getHostedWorkspacePullRequest: mockGetHostedWorkspacePullRequest,
  refreshHostedWorkspacePullRequest: mockRefreshHostedWorkspacePullRequest,
  getHostedWorkspacePullRequestFile: mockGetHostedWorkspacePullRequestFile,
  listHostedSessions: mockListHostedSessions,
}));

const mockCreateCloudAgentNextClientForModel = jest.fn(
  (_authToken: string, _eligibility: unknown) => ({
    prepareSession: mockPrepareSession,
    sendMessage: mockSendMessage,
  })
);

const mockComputeCloudAgentNextBalanceCheckEligibility = jest.fn<
  (...args: unknown[]) => Promise<{
    isFree: boolean;
    hasUserByokAvailable: boolean;
  }>
>();

const mockIsFeatureFlagEnabledOrDevelopment =
  jest.fn<(flagName: string, distinctId: string) => Promise<boolean>>();
const mockVerifyOrgOwnsSessionV2ByCloudAgentId =
  jest.fn<typeof verifyOrgOwnsSessionV2ByCloudAgentId>();
const mockVerifyOrgOwnsPreviewWorktree =
  jest.fn<typeof PreviewWorktreeAccess.verifyOrgOwnsPreviewWorktree>();
const mockIssuePreviewOpen = jest.fn<typeof PreviewOpenUrlModule.issuePreviewOpen>();
const mockMintTerminalTicket = jest.fn<typeof UtsEntryTicketModule.mintTerminalTicket>();
const mockFetchBitbucketRepositoriesForOrganization =
  jest.fn<
    (
      organizationId: string,
      kiloUserId: string,
      forceRefresh?: boolean
    ) => Promise<BitbucketOrganizationRepositoryListResult>
  >();
const mockGetBalanceForOrganizationUser =
  jest.fn<(organizationId: string, userId: string) => Promise<{ balance: number }>>();
const mockFetchGitHubRepositoriesForOrganization = jest.fn<
  (
    organizationId: string,
    forceRefresh: boolean,
    purpose?: 'workflow' | 'agent'
  ) => Promise<{
    repositories: unknown[];
    integrationInstalled: boolean;
    syncedAt: null;
  }>
>();
const mockResolveGitHubIntegrationIdForRepository = jest.fn<
  (owner: unknown, repositoryFullName: string) => Promise<string | null>
>(() => Promise.resolve(null));
const mockFetchGitLabRepositoriesForOrganization = jest.fn<
  (
    organizationId: string,
    actorUserId: string,
    forceRefresh: boolean
  ) => Promise<{
    repositories: unknown[];
    integrationInstalled: boolean;
    syncedAt: null;
    instanceUrl?: string;
  }>
>();
const mockValidateGitLabRepoAccessForOrganization =
  jest.fn<(organizationId: string, actorUserId: string, projectPath: string) => Promise<boolean>>();
const mockGetGitLabInstanceUrlForOrganization =
  jest.fn<(organizationId: string) => Promise<string>>();
const mockBuildGitLabCloneUrl = jest.fn<(projectPath: string, instanceUrl: string) => string>();
const mockCaptureException = jest.fn();
const mockOrderRepositoriesByUsage =
  jest.fn<
    <T extends { fullName: string }>(params: {
      userId: string;
      organizationId: string | null;
      platform: 'github' | 'gitlab' | 'bitbucket';
      repositories: T[];
      gitlabInstanceUrl?: string;
      headersList?: Headers;
    }) => Promise<T[]>
  >();
const mockFetchRepositoryUsageByKey = jest.fn<
  (params: {
    userId: string;
    organizationId: string | null;
    headersList?: Headers;
  }) => Promise<Map<string, { count: number; latestUsedAt: string }> | null>
>(async () => null);
const mockSortRepositoriesByUsage = jest.fn(
  <T extends { fullName: string }>(params: {
    platform: 'github' | 'gitlab' | 'bitbucket';
    repositories: T[];
    usageByKey: Map<string, { count: number; latestUsedAt: string }> | null;
    gitlabInstanceUrl?: string;
  }): T[] => params.repositories
);
const mockEnsureOrganizationAccess =
  jest.fn<typeof OrganizationUtilsModule.ensureOrganizationAccess>();
const mockEnsureMemberOrganizationAccess =
  jest.fn<typeof OrganizationUtilsModule.ensureMemberOrganizationAccess>();
const mockRequireActiveSubscription = jest.fn<() => void>();

const mockCreateControlTokenForRequest = jest.fn<
  (...args: Parameters<typeof createControlTokenForRequest>) => Promise<{ token: string }>
>(async () => ({ token: 'cloud-agent-token' }));

const mockLoadSandboxCapabilities =
  jest.fn<(...args: unknown[]) => Promise<SandboxSelectionCapabilities>>();
const mockQueryScopedOrganizationSessionMessagesPage =
  jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockCreateScopedOrganizationQuery =
  jest.fn<(...args: unknown[]) => Promise<(...args: unknown[]) => Promise<unknown>>>();

jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: mockCreateControlTokenForRequest,
}));
jest.mock('@/lib/cloud-agent-next/sandbox-allocation-offers', () => ({
  loadSandboxCapabilities: (...args: unknown[]) => mockLoadSandboxCapabilities(...args),
}));
jest.mock('@/lib/cloud-agent-next/scoped-browser-read', () => {
  const actual = jest.requireActual<typeof ScopedBrowserReadModule>(
    '@/lib/cloud-agent-next/scoped-browser-read'
  );
  return {
    ...actual,
    queryScopedOrganizationSessionMessagesPage: (...args: unknown[]) =>
      mockQueryScopedOrganizationSessionMessagesPage(...args),
    createScopedOrganizationQuery: (...args: unknown[]) => {
      const mocked = mockCreateScopedOrganizationQuery(...args) as Promise<unknown> | undefined;
      return (
        mocked ??
        actual.createScopedOrganizationQuery(
          ...(args as Parameters<typeof actual.createScopedOrganizationQuery>)
        )
      );
    },
  };
});

jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: mockCreateCloudAgentNextClient,
  createCloudAgentNextClientForModel: mockCreateCloudAgentNextClientForModel,
  rethrowCloudAgentError: jest.requireActual<typeof CloudAgentClientModule>(
    '@/lib/cloud-agent-next/cloud-agent-client'
  ).rethrowCloudAgentError,
  rethrowCloudAgentInterruptError: jest.requireActual<typeof CloudAgentClientModule>(
    '@/lib/cloud-agent-next/cloud-agent-client'
  ).rethrowCloudAgentInterruptError,
}));

jest.mock('@/lib/cloud-agent-next/worktree-chat', () => ({
  createWorktreeChat: mockCreateWorktreeChat,
}));

jest.mock('@kilocode/web-shared/lib/trpc/min-version', () => ({
  ...jest.requireActual<typeof MinimumVersionModule>('@kilocode/web-shared/lib/trpc/min-version'),
  getMinimumVersions: jest.fn(async () => ({ ios: '0.0.0', android: '0.0.0' })),
  enforceMinimumVersion: jest.fn(() => ({ pass: true })),
}));

jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => ({
  computeCloudAgentNextBalanceCheckEligibility: mockComputeCloudAgentNextBalanceCheckEligibility,
}));

jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  isFeatureFlagEnabledOrDevelopment: mockIsFeatureFlagEnabledOrDevelopment,
}));

jest.mock('@/lib/cloud-agent/bitbucket-integration-helpers', () => ({
  ...jest.requireActual<typeof BitbucketIntegrationHelpers>(
    '@/lib/cloud-agent/bitbucket-integration-helpers'
  ),
  fetchBitbucketRepositoriesForOrganization: mockFetchBitbucketRepositoriesForOrganization,
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  getBalanceForOrganizationUser: mockGetBalanceForOrganizationUser,
}));

jest.mock('@/lib/cloud-agent/github-integration-helpers', () => ({
  fetchAllGitHubRepositoriesForOrganization: mockFetchGitHubRepositoriesForOrganization,
}));

jest.mock('@/lib/cloud-agent/github-integration-resolution', () => ({
  resolveGitHubIntegrationIdForRepository: mockResolveGitHubIntegrationIdForRepository,
}));

jest.mock('@/lib/cloud-agent/gitlab-integration-helpers', () => ({
  buildGitLabCloneUrl: mockBuildGitLabCloneUrl,
  fetchGitLabRepositoriesForOrganization: mockFetchGitLabRepositoriesForOrganization,
  getGitLabInstanceUrlForOrganization: mockGetGitLabInstanceUrlForOrganization,
  validateGitLabRepoAccessForOrganization: mockValidateGitLabRepoAccessForOrganization,
}));

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<Record<string, unknown>>('@sentry/nextjs'),
  captureException: mockCaptureException,
}));

jest.mock('@/lib/cloud-agent/order-repositories', () => {
  const actual = jest.requireActual<typeof OrderRepositoriesModule>(
    '@/lib/cloud-agent/order-repositories'
  );
  return {
    fetchRepositoryUsageByKey: mockFetchRepositoryUsageByKey,
    orderRepositoriesByUsage: mockOrderRepositoriesByUsage,
    sortRepositoriesByUsage: mockSortRepositoriesByUsage,
    filterRepositoriesBySearch: actual.filterRepositoriesBySearch,
    paginateRepositories: actual.paginateRepositories,
    REPOSITORY_SEARCH_MAX_LENGTH: actual.REPOSITORY_SEARCH_MAX_LENGTH,
    REPOSITORY_PAGE_MAX_LIMIT: actual.REPOSITORY_PAGE_MAX_LIMIT,
  };
});

jest.mock('@/lib/cloud-agent/session-ownership', () => ({
  verifyOrgOwnsSessionV2ByCloudAgentId: mockVerifyOrgOwnsSessionV2ByCloudAgentId,
}));

jest.mock('@/lib/cloud-agent-next/preview-worktree-access', () => ({
  verifyOrgOwnsPreviewWorktree: mockVerifyOrgOwnsPreviewWorktree,
}));

// The router tests assert ownership checks and the forwarded preview entry; the UTS browser
// admission inside `issuePreviewOpen` is covered by its own suites.
jest.mock('@/lib/cloud-agent/preview-open-url', () => {
  const actual = jest.requireActual<typeof PreviewOpenUrlModule>(
    '@/lib/cloud-agent/preview-open-url'
  );
  return { ...actual, issuePreviewOpen: mockIssuePreviewOpen };
});

jest.mock('@/lib/cloud-agent/uts-entry-ticket', () => {
  const actual = jest.requireActual<typeof UtsEntryTicketModule>(
    '@/lib/cloud-agent/uts-entry-ticket'
  );
  mockMintTerminalTicket.mockResolvedValue({
    ticket: 'uts_ticket_fixture',
    expiresAt: 2_000_000_000,
  });
  return { ...actual, mintTerminalTicket: mockMintTerminalTicket };
});

jest.mock('@/lib/r2/cloud-agent-attachments', () => ({
  generateCloudAgentAttachmentUploadUrl: mockGenerateCloudAgentAttachmentUploadUrl,
}));

jest.mock('@/lib/r2/cloud-agent-pending-uploads', () => ({
  linkAttachmentsForDispatch: jest.fn(async () => ['user-1/cloud-agent/linked/a.md']),
  releasePendingUploads: jest.fn(),
}));

jest.mock('@/lib/cloud-agent-next/release-refused-send', () => ({
  releaseRefusedSend: jest.fn(async () => {}),
}));

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const trpcInit = jest.requireActual<typeof TrpcInitModule>('@kilocode/web-shared/lib/trpc/init');
  const zod = jest.requireActual<typeof ZodModule>('zod');
  const OrganizationIdInputSchema = zod.object({ organizationId: zod.uuid().toLowerCase() });
  const organizationProcedure = trpcInit.baseProcedure
    .input(OrganizationIdInputSchema)
    .use(async ({ ctx, input, next }) => {
      await mockEnsureOrganizationAccess(ctx, input.organizationId);
      return next();
    });

  return {
    OrganizationIdInputSchema,
    ensureOrganizationAccess: mockEnsureOrganizationAccess,
    organizationMemberProcedure: organizationProcedure,
    organizationMemberMutationProcedure: organizationProcedure.use(({ next }) => {
      mockRequireActiveSubscription();
      return next();
    }),
    organizationMemberOnlyMutationProcedure: trpcInit.baseProcedure
      .input(zod.object({ organizationId: zod.uuid() }))
      .use(async ({ ctx, input, next }) => {
        await mockEnsureMemberOrganizationAccess(ctx.user, input.organizationId);
        mockRequireActiveSubscription();
        return next();
      }),
  };
});

let createCaller: (
  ctx: {
    user: User;
    headersList?: Headers;
    authViaToken?: boolean;
    controlPlaneStartedAt?: number;
    scopedUtsBrowserSession?: true;
    utsVerifiedScope?: KiloApiUtsScope;
    signedOrganizationId?: string;
    userBearerFamily?: 'uts';
    cloudAgentAuthority?: CloudAgentAuthority;
  },
  opts?: { signal?: AbortSignal }
) => {
  getSession: (input: { organizationId: string; cloudAgentSessionId: string }) => Promise<unknown>;
  getWakeup: (input: { organizationId: string; sessionId: string }) => Promise<unknown>;
  getBackgroundActivity: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
  }) => Promise<unknown>;
  getAgentBoard: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
  }) => Promise<unknown>;
  interruptSession: (input: { sessionId: string; organizationId: string }) => Promise<unknown>;
  getSessionMessagesPage: (
    input: Parameters<CloudAgentNextClient['getSessionMessagesPage']>[0] & {
      organizationId: string;
    }
  ) => ReturnType<CloudAgentNextClient['getSessionMessagesPage']>;
  listWorkspaceArtifacts: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
  }) => ReturnType<CloudAgentNextClient['listWorkspaceArtifacts']>;
  getWorkspaceArtifactDownloadUrl: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
    relativePath: string;
  }) => ReturnType<CloudAgentNextClient['getWorkspaceArtifactDownloadUrl']>;
  getSandboxSelectionOptions: (input: {
    organizationId: string;
    devcontainer?: boolean;
    repositoryType?: 'github' | 'gitlab' | 'bitbucket' | 'git';
    capability?: 'review';
  }) => Promise<SandboxSelectionCapabilities>;
  listPreviewServices: (
    input: {
      organizationId: string;
    } & Parameters<CloudAgentNextClient['listPreviewServices']>[0]
  ) => ReturnType<CloudAgentNextClient['listPreviewServices']>;
  prepareSession: (input: z.input<typeof organizationPrepareSessionNextSchema>) => Promise<{
    cloudAgentSessionId: string;
    kiloSessionId: string;
  }>;
  initiateFromPreparedSession: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
  }) => Promise<unknown>;
  createWorktreeChat: (input: {
    organizationId: string;
    sourceKiloSessionId: string;
    operationKey: string;
  }) => Promise<{
    kiloSessionId: string;
    cloudAgentSessionId: string;
    worktreeId: string;
    replayed?: boolean;
  }>;
  getMessageResult: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
    expectedWorktreeId?: `worktree_${string}`;
    messageId: string;
  }) => ReturnType<CloudAgentNextClient['getMessageResult']>;
  sendMessage: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
    expectedWorktreeId?: `worktree_${string}`;
    messageId: string;
    payload:
      | { type: 'prompt'; prompt: string; mode: string; model: string }
      | { type: 'command'; command: string; arguments: string };
    attachments?: { path: string; files: string[] };
  }) => Promise<unknown>;
  getAttachmentUploadUrl: (input: {
    organizationId: string;
    messageUuid: string;
    attachmentId: string;
    contentType: 'text/markdown';
    contentLength: number;
  }) => Promise<unknown>;
  cancelQueuedMessage: (input: {
    organizationId: string;
    sessionId: string;
    messageId: string;
  }) => Promise<unknown>;
  answerQuestion: (
    input: Parameters<CloudAgentNextClient['answerQuestion']>[0] & { organizationId: string }
  ) => Promise<{ success: boolean }>;
  rejectQuestion: (
    input: Parameters<CloudAgentNextClient['rejectQuestion']>[0] & { organizationId: string }
  ) => Promise<{ success: boolean }>;
  getPendingInteractions: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
  }) => Promise<{ questions: unknown[]; permissions: unknown[] }>;
  listBitbucketRepositories: (input: {
    organizationId: string;
    forceRefresh?: boolean;
  }) => Promise<BitbucketOrganizationRepositoryListResult>;
  getSandboxStatus: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
  }) => Promise<SandboxStatusSnapshot>;
  getEgressAudit: (
    input: CloudAgentClientModule.GetEgressAuditInput & { organizationId: string }
  ) => ReturnType<CloudAgentNextClient['getEgressAudit']>;
  checkEligibility: (input: { organizationId: string }) => Promise<{
    balance: number;
    minBalance: number;
    isEligible: boolean;
    accessLevel: 'full' | 'limited' | 'blocked';
  }>;
  listGitHubRepositories: (input: {
    organizationId: string;
    forceRefresh: boolean;
    search?: string;
    limit?: number;
    offset?: number;
  }) => Promise<{
    repositories: { id: number; name: string; fullName: string; private: boolean }[];
    integrationInstalled: boolean;
    syncedAt?: string | null;
    totalCount?: number;
    hasMore?: boolean;
  }>;
  listGitLabRepositories: (input: {
    organizationId: string;
    forceRefresh: boolean;
    search?: string;
    limit?: number;
    offset?: number;
  }) => Promise<{
    repositories: { id: number; name: string; fullName: string; private: boolean }[];
    integrationInstalled: boolean;
    syncedAt?: string | null;
    totalCount?: number;
    hasMore?: boolean;
  }>;
  getWorktreeChanges: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
  }) => Promise<GetWorktreeChangesOutput>;
  getWorktreeFile: (
    input: WorktreeFileQuery & { organizationId: string; cloudAgentSessionId: string }
  ) => Promise<GetWorktreeFileOutput>;
  deleteWorkspaceArtifact: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
    relativePath: string;
    expectedHash: string;
  }) => ReturnType<CloudAgentNextClient['deleteWorkspaceArtifact']>;
  refreshWorktreeChanges: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
  }) => Promise<RefreshWorktreeChangesOutput>;
  refreshTerminalTicket: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
    ptyId: string;
  }) => Promise<{ ticket: string; wsUrl: string }>;
  createTerminal: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
    mintTicket?: boolean;
  }) => Promise<unknown>;
  createPreview: (
    input:
      | { organizationId: string; worktreeId: `worktree_${string}`; port: number; path?: string }
      | {
          organizationId: string;
          cloudAgentSessionId: `workspace_${string}`;
          port: number;
          path?: string;
        }
  ) => Promise<{ url: string; expiresAt: number }>;
  resizeTerminal: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
    ptyId: string;
    cols: number;
    rows: number;
  }) => Promise<unknown>;
  closeTerminal: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
    ptyId: string;
  }) => Promise<unknown>;
  listHostedWorkspaces: (
    input: Parameters<CloudAgentNextClient['listHostedWorkspaces']>[0] & { organizationId: string }
  ) => ReturnType<CloudAgentNextClient['listHostedWorkspaces']>;
  listHostedWorkspaceRepositories: CloudAgentNextClient['listHostedWorkspaceRepositories'];
  getHostedWorkspace: (
    input: Parameters<CloudAgentNextClient['getHostedWorkspace']>[0] & { organizationId: string }
  ) => ReturnType<CloudAgentNextClient['getHostedWorkspace']>;
  getHostedWorkspaceStatus: (
    input: Parameters<CloudAgentNextClient['getHostedWorkspaceStatus']>[0] & {
      organizationId: string;
    }
  ) => ReturnType<CloudAgentNextClient['getHostedWorkspaceStatus']>;
  getHostedWorkspaceChanges: (
    input: Parameters<CloudAgentNextClient['getHostedWorkspaceChanges']>[0] & {
      organizationId: string;
    }
  ) => ReturnType<CloudAgentNextClient['getHostedWorkspaceChanges']>;
  refreshHostedWorkspaceChanges: (
    input: Parameters<CloudAgentNextClient['refreshHostedWorkspaceChanges']>[0] & {
      organizationId: string;
    }
  ) => ReturnType<CloudAgentNextClient['refreshHostedWorkspaceChanges']>;
  getHostedWorkspaceChangeFile: (
    input: Parameters<CloudAgentNextClient['getHostedWorkspaceChangeFile']>[0] & {
      organizationId: string;
    }
  ) => ReturnType<CloudAgentNextClient['getHostedWorkspaceChangeFile']>;
  getHostedWorkspacePullRequest: (
    input: Parameters<CloudAgentNextClient['getHostedWorkspacePullRequest']>[0] & {
      organizationId: string;
    }
  ) => ReturnType<CloudAgentNextClient['getHostedWorkspacePullRequest']>;
  refreshHostedWorkspacePullRequest: (
    input: Parameters<CloudAgentNextClient['refreshHostedWorkspacePullRequest']>[0] & {
      organizationId: string;
    }
  ) => ReturnType<CloudAgentNextClient['refreshHostedWorkspacePullRequest']>;
  getHostedWorkspacePullRequestFile: (
    input: Parameters<CloudAgentNextClient['getHostedWorkspacePullRequestFile']>[0] & {
      organizationId: string;
    }
  ) => ReturnType<CloudAgentNextClient['getHostedWorkspacePullRequestFile']>;
  listHostedSessions: (
    input: Parameters<CloudAgentNextClient['listHostedSessions']>[0] & { organizationId: string }
  ) => ReturnType<CloudAgentNextClient['listHostedSessions']>;
};

let createMountedCaller: (ctx: {
  user: User;
  headersList?: Headers;
  cloudAgentAuthority?: CloudAgentAuthority;
}) => {
  organizations: {
    cloudAgentNext: {
      getWorkspaceArtifactDownloadUrl: (input: {
        organizationId: string;
        cloudAgentSessionId: string;
        relativePath: string;
      }) => Promise<unknown>;
      getSession: (input: {
        organizationId: string;
        cloudAgentSessionId: string;
      }) => Promise<unknown>;
    };
  };
};

beforeAll(async () => {
  const { createCallerFactory, createTRPCRouter } =
    await import('@kilocode/web-shared/lib/trpc/init');
  const mod = await import('./organization-cloud-agent-next-router');
  createCaller = createCallerFactory(mod.organizationCloudAgentNextRouter);
  createMountedCaller = createCallerFactory(
    createTRPCRouter({
      organizations: createTRPCRouter({ cloudAgentNext: mod.organizationCloudAgentNextRouter }),
    })
  ) as unknown as typeof createMountedCaller;
});

beforeEach(() => {
  mockEnsureOrganizationAccess.mockReset().mockResolvedValue('member');
  mockRequireActiveSubscription.mockReset();
});

describe('organizationCloudAgentNextRouter.interruptSession', () => {
  it.each([
    ['CONFLICT', 'Could not stop workspace preparation. Try Stop again.', 'CONFLICT'],
    ['CONFLICT', 'Unrelated conflict', 'INTERNAL_SERVER_ERROR'],
    ['FORBIDDEN', 'Could not stop workspace preparation. Try Stop again.', 'INTERNAL_SERVER_ERROR'],
  ])('maps Worker %s (%s) to %s', async (code, message, expectedCode) => {
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    const error = Object.assign(new TRPCClientError(message), { data: { code } });
    mockInterruptSession.mockRejectedValueOnce(error);

    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });
    await expect(
      caller.interruptSession({
        sessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
        organizationId: ORGANIZATION_ID,
      })
    ).rejects.toMatchObject({ code: expectedCode, message, cause: error });
  });
});

describe('organizationCloudAgentNextRouter.getSessionMessagesPage', () => {
  const user = { id: 'oauth/org-history-owner', is_admin: false } as User;
  const sessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const input = { organizationId: ORGANIZATION_ID, sessionId, cursor: 'older', limit: 25 };
  const page = {
    kind: 'success' as const,
    info: { id: 'ses_12345678901234567890123456' },
    messages: [],
    nextCursor: null,
    omittedItemCount: 0,
    updateCursor: 42,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyOrgOwnsSessionV2ByCloudAgentId
      .mockReset()
      .mockResolvedValue({ kiloSessionId: page.info.id });
    mockGetSessionMessagesPage.mockReset().mockResolvedValue(page);
    mockQueryScopedOrganizationSessionMessagesPage.mockReset().mockResolvedValue(page);
    mockCreateScopedOrganizationQuery.mockReset();
  });

  it('requires organization membership and ownership then forwards the page input with the request organization', async () => {
    await expect(createCaller({ user }).getSessionMessagesPage(input)).resolves.toEqual(page);
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      ORGANIZATION_ID
    );
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
      expect.anything(),
      ORGANIZATION_ID,
      user.id,
      sessionId
    );
    expect(mockGetSessionMessagesPage).toHaveBeenCalledWith(
      { sessionId, cursor: 'older', limit: 25 },
      ORGANIZATION_ID
    );
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
    expect(mockQueryScopedOrganizationSessionMessagesPage).not.toHaveBeenCalled();
    expect(mockRequireActiveSubscription).not.toHaveBeenCalled();
    expect(mockComputeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();
  });

  it('uses the forwarded-bearer client for a forwarded UTS grant', async () => {
    await expect(
      createCaller({ user, userBearerFamily: 'uts' }).getSessionMessagesPage(input)
    ).resolves.toEqual(page);
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token', {
      forwardedUtsBearer: true,
    });
    expect(mockGetSessionMessagesPage).toHaveBeenCalledWith(
      { sessionId, cursor: 'older', limit: 25 },
      ORGANIZATION_ID
    );
  });

  it('reads a scoped browser session under its organization hydration grant and request organization', async () => {
    const query = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => page);
    mockCreateScopedOrganizationQuery.mockResolvedValueOnce(query);
    const ctx = {
      user,
      headersList: new Headers(),
      scopedUtsBrowserSession: true as const,
    };
    const controller = new AbortController();
    const scopedInput = { ...input, organizationId: ORGANIZATION_ID.toUpperCase() };
    await expect(
      createCaller(ctx, { signal: controller.signal }).getSessionMessagesPage(scopedInput)
    ).resolves.toEqual(page);
    expect(mockCreateScopedOrganizationQuery).toHaveBeenCalledWith(
      expect.objectContaining({ user, scopedUtsBrowserSession: true }),
      {
        scope: 'cloud-agent-next:org-session-history.hydrate',
        org: ORGANIZATION_ID.toLowerCase(),
      },
      expect.any(Function),
      controller.signal
    );
    expect(query).toHaveBeenCalledWith(
      'getSessionMessagesPage',
      {
        sessionId,
        cursor: 'older',
        limit: 25,
        organizationId: ORGANIZATION_ID.toLowerCase(),
      },
      { signal: expect.any(AbortSignal) }
    );
    expect(mockQueryScopedOrganizationSessionMessagesPage).not.toHaveBeenCalled();
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();
    expect(mockCreateControlTokenForRequest).not.toHaveBeenCalled();
  });

  it('does not fall back to a control token when the scoped organization read is refused', async () => {
    mockCreateScopedOrganizationQuery.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Cloud Agent session access denied' })
    );
    await expect(
      createCaller({
        user,
        headersList: new Headers(),
        scopedUtsBrowserSession: true,
      }).getSessionMessagesPage(input)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockQueryScopedOrganizationSessionMessagesPage).not.toHaveBeenCalled();
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();
    expect(mockCreateControlTokenForRequest).not.toHaveBeenCalled();
  });

  it('denies a removed member before checking ownership or calling the DO', async () => {
    mockEnsureOrganizationAccess.mockRejectedValueOnce(new TRPCError({ code: 'UNAUTHORIZED' }));
    await expect(createCaller({ user }).getSessionMessagesPage(input)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('forwards the native child selector after authorizing the root organization workspace', async () => {
    const childInput = { ...input, kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb' };
    await createCaller({ user }).getSessionMessagesPage(childInput);
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).toHaveBeenCalledTimes(1);
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
      expect.anything(),
      ORGANIZATION_ID,
      user.id,
      sessionId
    );
    expect(mockGetSessionMessagesPage).toHaveBeenCalledWith(
      {
        sessionId,
        kiloSessionId: childInput.kiloSessionId,
        cursor: input.cursor,
        limit: input.limit,
      },
      ORGANIZATION_ID
    );
  });

  it('denies sessions outside the organization even for a current member', async () => {
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce(null);
    await expect(createCaller({ user }).getSessionMessagesPage(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('rejects legacy references before the DO call', async () => {
    await expect(
      createCaller({ user }).getSessionMessagesPage({
        ...input,
        sessionId: 'agent_12345678-1234-4234-9234-123456789abc',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('answers a caller abort as CLIENT_CLOSED_REQUEST instead of leaking the raw abort', async () => {
    const controller = new AbortController();
    const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    mockGetSessionMessagesPage.mockImplementationOnce(async () => {
      controller.abort(abort);
      throw abort;
    });

    const rejection = await createCaller({ user }, { signal: controller.signal })
      .getSessionMessagesPage(input)
      .catch(error => error);

    expect(rejection).toBeInstanceOf(TRPCError);
    expect(rejection).toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
    expect((rejection as TRPCError).cause).toBe(abort);
  });
});

describe('organizationCloudAgentNextRouter.listWorkspaceArtifacts', () => {
  const user = { id: 'oauth/org-artifacts-owner', is_admin: false } as User;
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const input = { organizationId: ORGANIZATION_ID, cloudAgentSessionId };

  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyOrgOwnsSessionV2ByCloudAgentId
      .mockReset()
      .mockResolvedValue({ kiloSessionId: 'ses_12345678901234567890123456' });
    mockListWorkspaceArtifacts.mockReset();
  });

  it('answers a not-yet-registered session as the typed retryable error', async () => {
    const message = 'Workspace artifacts are temporarily unavailable';
    mockListWorkspaceArtifacts.mockRejectedValueOnce(
      new TRPCClientError(message, {
        result: {
          error: { message, code: -32003, data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 } },
        },
      })
    );
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});

    const thrown = await createCaller({ user })
      .listWorkspaceArtifacts(input)
      .then(
        () => undefined,
        (error: unknown) => error
      );

    expect(thrown).toBeInstanceOf(SessionReadUnavailableError);
    expect(thrown).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message });
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      type: 'session_read_unavailable',
      path: 'listWorkspaceArtifacts',
      causeClass: 'worker_unavailable',
    });
    log.mockRestore();
  });

  it('keeps an older Worker not-found answer retryable', async () => {
    mockListWorkspaceArtifacts.mockRejectedValueOnce(
      new TRPCClientError('Worker NOT_FOUND', {
        result: {
          error: {
            message: 'Worker NOT_FOUND',
            code: -32603,
            data: { code: 'NOT_FOUND', httpStatus: 404 },
          },
        },
      })
    );
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});

    const thrown = await createCaller({ user })
      .listWorkspaceArtifacts(input)
      .then(
        () => undefined,
        (error: unknown) => error
      );

    expect(thrown).toBeInstanceOf(SessionReadUnavailableError);
    expect(thrown).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Workspace artifacts are temporarily unavailable. Try again.',
    });
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      type: 'session_read_unavailable',
      path: 'listWorkspaceArtifacts',
      causeClass: 'worker_unavailable',
    });
    log.mockRestore();
  });

  it.each([
    [
      'an older Worker not-found',
      () =>
        new TRPCClientError('Worker NOT_FOUND', {
          result: {
            error: {
              message: 'Worker NOT_FOUND',
              code: -32603,
              data: { code: 'NOT_FOUND', httpStatus: 404 },
            },
          },
        }),
      'Workspace artifacts are temporarily unavailable. Try again.',
    ],
    [
      'a not-yet-registered Worker answer',
      () =>
        new TRPCClientError('Workspace artifacts are temporarily unavailable', {
          result: {
            error: {
              message: 'Workspace artifacts are temporarily unavailable',
              code: -32003,
              data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 },
            },
          },
        }),
      'Workspace artifacts are temporarily unavailable',
    ],
  ])('answers %s on artifacts as an HTTP 503', async (_label, createError, message) => {
    const { organizationCloudAgentNextRouter } =
      await import('./organization-cloud-agent-next-router');
    mockListWorkspaceArtifacts.mockRejectedValueOnce(createError());
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const url = new URL('http://localhost/api/trpc/listWorkspaceArtifacts');
    url.searchParams.set('input', JSON.stringify(input));

    const response = await fetchRequestHandler({
      endpoint: '/api/trpc',
      req: new Request(url),
      router: organizationCloudAgentNextRouter,
      createContext: async () => ({ user }),
    });
    const body = (await response.json()) as { error: { message: string; data: { code: string } } };
    const counted = log.mock.calls
      .map(([line]) => String(line))
      .filter(line => line.includes('session_read_unavailable'));

    expect(response.status).toBe(503);
    expect(body.error.data.code).toBe('SERVICE_UNAVAILABLE');
    expect(body.error.message).toBe(message);
    expect(counted).toHaveLength(1);
    log.mockRestore();
  });
});

describe('organizationCloudAgentNextRouter board and activity session read failures', () => {
  const user = { id: 'oauth/org-read-owner', is_admin: false } as User;
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const input = { organizationId: ORGANIZATION_ID, cloudAgentSessionId };
  const unavailableMessage = 'Session state is temporarily unavailable. Try again.';

  function workerTrpcError(
    code: string,
    httpStatus: number,
    retryable: boolean,
    clientCode = code
  ) {
    return new TRPCClientError(`Worker ${code}`, {
      result: {
        error: {
          code: -32603,
          message: `Worker ${code}`,
          data: { code, httpStatus, clientError: { code: clientCode, message: code, retryable } },
        },
      },
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockEnsureOrganizationAccess.mockReset().mockResolvedValue('member');
    mockVerifyOrgOwnsSessionV2ByCloudAgentId
      .mockReset()
      .mockResolvedValue({ kiloSessionId: 'ses_12345678901234567890123456' });
    mockGetWakeup.mockReset();
    mockGetBackgroundActivity.mockReset();
    mockGetAgentBoard.mockReset();
  });

  describe.each([
    ['getAgentBoard', () => mockGetAgentBoard],
    ['getBackgroundActivity', () => mockGetBackgroundActivity],
  ] as const)('%s session read failures', (procedure, readMock) => {
    function read(): Promise<unknown> {
      return createCaller({ user })[procedure](input);
    }

    it.each([
      [
        'a marked wrapper socket loss',
        () => workerTrpcError('SERVICE_UNAVAILABLE', 503, true, WRAPPER_SOCKET_LOSS_ERROR_CODE),
        'worker_unavailable',
      ],
      ['a Worker timeout', () => workerTrpcError('TIMEOUT', 408, true), 'worker_unavailable'],
      [
        'a transport timeout',
        () =>
          TRPCClientError.from(
            Object.assign(new Error('read timed out'), { name: 'TimeoutError' })
          ),
        'transport_timeout',
      ],
    ])(
      'answers %s as the typed retryable error and counts it once',
      async (_label, createError, causeClass) => {
        readMock().mockRejectedValueOnce(createError());
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});

        const thrown = await read().then(
          () => undefined,
          (error: unknown) => error
        );

        expect(thrown).toBeInstanceOf(SessionReadUnavailableError);
        expect(thrown).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: unavailableMessage });
        expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
          type: 'session_read_unavailable',
          path: procedure,
          causeClass,
        });
        log.mockRestore();
      }
    );

    it('answers an unmarked Worker SERVICE_UNAVAILABLE as a reportable 503', async () => {
      const cause = workerTrpcError('SERVICE_UNAVAILABLE', 503, true);
      readMock().mockRejectedValueOnce(cause);
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const thrown = await read().then(
          () => undefined,
          (error: unknown) => error
        );

        expect(thrown).toBeInstanceOf(TRPCError);
        expect(thrown).not.toBeInstanceOf(SessionReadUnavailableError);
        expect(thrown).toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          message: unavailableMessage,
          cause,
        });
        expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
          type: 'session_read_unavailable',
          path: procedure,
          causeClass: 'worker_unavailable',
        });
      } finally {
        log.mockRestore();
      }
    });

    it('answers a transport network failure as a reportable SERVICE_UNAVAILABLE error', async () => {
      readMock().mockRejectedValueOnce(TRPCClientError.from(new TypeError('fetch failed')));

      const thrown = await read().then(
        () => undefined,
        (error: unknown) => error
      );

      expect(thrown).toBeInstanceOf(TRPCError);
      expect(thrown).not.toBeInstanceOf(SessionReadUnavailableError);
      expect(thrown).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: unavailableMessage });
    });

    it('answers a Worker not-ready precondition as a reportable SERVICE_UNAVAILABLE error', async () => {
      readMock().mockRejectedValueOnce(workerTrpcError('PRECONDITION_FAILED', 412, false));
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const thrown = await read().then(
          () => undefined,
          (error: unknown) => error
        );

        expect(thrown).toBeInstanceOf(TRPCError);
        expect(thrown).not.toBeInstanceOf(SessionReadUnavailableError);
        expect(thrown).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: unavailableMessage });
        expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
          type: 'session_read_unavailable',
          path: procedure,
          causeClass: 'worker_unavailable',
        });
      } finally {
        log.mockRestore();
      }
    });

    it.each([
      [
        'a marked wrapper socket loss',
        () => workerTrpcError('SERVICE_UNAVAILABLE', 503, true, WRAPPER_SOCKET_LOSS_ERROR_CODE),
      ],
      [
        'an unmarked Worker SERVICE_UNAVAILABLE',
        () => workerTrpcError('SERVICE_UNAVAILABLE', 503, true),
      ],
    ])('answers %s as an HTTP 503', async (_label, createError) => {
      readMock().mockRejectedValueOnce(createError());
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const { organizationCloudAgentNextRouter } =
          await import('./organization-cloud-agent-next-router');
        const url = new URL(`http://localhost/api/trpc/${procedure}`);
        url.searchParams.set('input', JSON.stringify(input));

        const response = await fetchRequestHandler({
          endpoint: '/api/trpc',
          req: new Request(url),
          router: organizationCloudAgentNextRouter,
          createContext: async () => ({ user }),
        });
        const body = (await response.json()) as {
          error: { message: string; data: { code: string } };
        };
        const counted = log.mock.calls
          .map(([line]) => String(line))
          .filter(line => line.includes('session_read_unavailable'));

        expect(response.status).toBe(503);
        expect(body.error.data.code).toBe('SERVICE_UNAVAILABLE');
        expect(body.error.message).toBe(unavailableMessage);
        expect(counted).toHaveLength(1);
      } finally {
        log.mockRestore();
      }
    });
  });

  it('answers a Worker outage on getWakeup as the typed retryable error', async () => {
    mockGetWakeup.mockRejectedValueOnce(workerTrpcError('SERVICE_UNAVAILABLE', 503, true));
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const thrown = await createCaller({ user })
        .getWakeup({ organizationId: ORGANIZATION_ID, sessionId: cloudAgentSessionId })
        .then(
          () => undefined,
          (error: unknown) => error
        );

      expect(thrown).toBeInstanceOf(SessionReadUnavailableError);
      expect(thrown).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: unavailableMessage });
    } finally {
      log.mockRestore();
    }
  });
});

describe('organizationCloudAgentNextRouter ordinary Worker denial', () => {
  const user = { id: 'oauth/org-denial-owner', is_admin: false } as User;
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const SENTINEL = 'WORKER403_PRIVATE_SENTINEL_do_not_leak';

  function workerError(code: string, httpStatus: number, retryable: boolean) {
    const message = `Worker ${code} ${SENTINEL}`;
    return new TRPCClientError(message, {
      result: {
        error: {
          code: -32003,
          message,
          data: {
            code,
            httpStatus,
            retryable,
            clientError: { code, message, retryable },
          },
        },
      },
    });
  }

  function rejectOnce(procedure: string, error: Error) {
    switch (procedure) {
      case 'getWorktreeChanges':
        mockGetWorktreeChanges.mockRejectedValueOnce(error);
        return;
      case 'listWorkspaceArtifacts':
        mockListWorkspaceArtifacts.mockRejectedValueOnce(error);
        return;
      case 'getBackgroundActivity':
        mockGetBackgroundActivity.mockRejectedValueOnce(error);
        return;
      case 'getSession':
        mockGetSession.mockRejectedValueOnce(error);
        return;
      case 'getSessionMessagesPage':
        mockGetSessionMessagesPage.mockRejectedValueOnce(error);
        return;
      case 'getAgentBoard':
        mockGetAgentBoard.mockRejectedValueOnce(error);
        return;
      default:
        throw new Error(`unknown procedure ${procedure}`);
    }
  }

  function inputFor(procedure: string): Record<string, string> {
    return procedure === 'getSessionMessagesPage'
      ? { organizationId: ORGANIZATION_ID, sessionId: cloudAgentSessionId }
      : { organizationId: ORGANIZATION_ID, cloudAgentSessionId };
  }

  async function fetchProcedure(procedure: string) {
    const { organizationCloudAgentNextRouter } =
      await import('./organization-cloud-agent-next-router');
    const url = new URL(`http://localhost/api/trpc/${procedure}`);
    url.searchParams.set('input', JSON.stringify(inputFor(procedure)));
    return fetchRequestHandler({
      endpoint: '/api/trpc',
      req: new Request(url),
      router: organizationCloudAgentNextRouter,
      createContext: async () => ({ user }),
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockEnsureOrganizationAccess.mockReset().mockResolvedValue('member');
    mockVerifyOrgOwnsSessionV2ByCloudAgentId
      .mockReset()
      .mockResolvedValue({ kiloSessionId: 'ses_12345678901234567890123456' });
    mockGetWorktreeChanges.mockReset();
    mockListWorkspaceArtifacts.mockReset();
    mockGetBackgroundActivity.mockReset();
    mockGetSession.mockReset();
    mockGetSessionMessagesPage.mockReset();
    mockGetAgentBoard.mockReset();
  });

  it.each([
    'getWorktreeChanges',
    'listWorkspaceArtifacts',
    'getBackgroundActivity',
    'getSession',
    'getSessionMessagesPage',
    'getAgentBoard',
  ] as const)('preserves ordinary organization Worker denial as 403 on %s', async procedure => {
    rejectOnce(procedure, workerError('FORBIDDEN', 403, false));
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const response = await fetchProcedure(procedure);
      const text = await response.text();
      const body = JSON.parse(text) as { error: { message: string; data: { code: string } } };
      const counted = log.mock.calls
        .map(([line]) => String(line))
        .filter(line => line.includes('session_read_unavailable'));

      expect(response.status).toBe(403);
      expect(body.error.data.code).toBe('FORBIDDEN');
      expect(body.error.message).toBe('Session access denied');
      expect(text).not.toContain(SENTINEL);
      expect(counted).toHaveLength(0);
    } finally {
      log.mockRestore();
    }
  });

  it('keeps a delegated Worker denial an internal error', async () => {
    const scopedAuthority: CloudAgentAuthority = {
      version: 1,
      ownerId: user.id,
      parentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      organizationId: ORGANIZATION_ID,
      authorizationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
    mockGetSession.mockRejectedValueOnce(workerError('FORBIDDEN', 403, false));

    await expect(
      createMountedCaller({
        user,
        cloudAgentAuthority: scopedAuthority,
      }).organizations.cloudAgentNext.getSession({
        organizationId: ORGANIZATION_ID,
        cloudAgentSessionId,
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(mockGetSession).toHaveBeenCalledTimes(1);
  });

  it('keeps an unknown Worker 500 an internal error', async () => {
    mockGetSession.mockRejectedValueOnce(workerError('INTERNAL_SERVER_ERROR', 500, false));
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const response = await fetchProcedure('getSession');
      const body = (await response.json()) as { error: { data: { code: string } } };

      expect(response.status).toBe(500);
      expect(body.error.data.code).toBe('INTERNAL_SERVER_ERROR');
    } finally {
      log.mockRestore();
    }
  });

  it('keeps a Worker unavailable answer retryable', async () => {
    mockGetSession.mockRejectedValueOnce(workerError('SERVICE_UNAVAILABLE', 503, true));
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const response = await fetchProcedure('getSession');
      const body = (await response.json()) as {
        error: { message: string; data: { code: string } };
      };
      const counted = log.mock.calls
        .map(([line]) => String(line))
        .filter(line => line.includes('session_read_unavailable'));

      expect(response.status).toBe(503);
      expect(body.error.data.code).toBe('SERVICE_UNAVAILABLE');
      expect(body.error.message).toBe('Session state is temporarily unavailable. Try again.');
      expect(counted).toHaveLength(1);
    } finally {
      log.mockRestore();
    }
  });
});

describe('organizationCloudAgentNextRouter.getWorkspaceArtifactDownloadUrl', () => {
  const user = { id: 'oauth/org-artifacts-owner', is_admin: false } as User;
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const input = { organizationId: ORGANIZATION_ID, cloudAgentSessionId };

  function workerArtifactError(message: string, code: string, httpStatus: number) {
    return new TRPCClientError(message, {
      result: {
        error: { message, code: -32603, data: { code, httpStatus } },
      },
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyOrgOwnsSessionV2ByCloudAgentId
      .mockReset()
      .mockResolvedValue({ kiloSessionId: 'ses_12345678901234567890123456' });
    mockGetWorkspaceArtifactDownloadUrl.mockReset();
  });

  it('answers a missing artifact as a permanent not-found instead of an internal error', async () => {
    mockGetWorkspaceArtifactDownloadUrl.mockRejectedValueOnce(
      workerArtifactError('Workspace artifact not found', 'NOT_FOUND', 404)
    );

    await expect(
      createCaller({ user }).getWorkspaceArtifactDownloadUrl({
        ...input,
        relativePath: 'missing.pdf',
      })
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Workspace artifact not found',
    });
  });

  it('keeps an older Worker session-absence answer retryable', async () => {
    mockGetWorkspaceArtifactDownloadUrl.mockRejectedValueOnce(
      workerArtifactError('Session not found', 'NOT_FOUND', 404)
    );
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const thrown = await createCaller({ user })
        .getWorkspaceArtifactDownloadUrl({ ...input, relativePath: 'reports/weekly.pdf' })
        .then(
          () => undefined,
          (error: unknown) => error
        );

      expect(thrown).toBeInstanceOf(SessionReadUnavailableError);
      expect(thrown).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Workspace artifacts are temporarily unavailable. Try again.',
      });
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
        type: 'session_read_unavailable',
        path: 'getWorkspaceArtifactDownloadUrl',
        causeClass: 'worker_unavailable',
      });
    } finally {
      log.mockRestore();
    }
  });

  it('answers a missing artifact as HTTP 404 instead of 500', async () => {
    const { organizationCloudAgentNextRouter } =
      await import('./organization-cloud-agent-next-router');
    mockGetWorkspaceArtifactDownloadUrl.mockRejectedValueOnce(
      workerArtifactError('Workspace artifact not found', 'NOT_FOUND', 404)
    );
    const url = new URL('http://localhost/api/trpc/getWorkspaceArtifactDownloadUrl');
    url.searchParams.set('input', JSON.stringify({ ...input, relativePath: 'missing.pdf' }));

    const response = await fetchRequestHandler({
      endpoint: '/api/trpc',
      req: new Request(url),
      router: organizationCloudAgentNextRouter,
      createContext: async () => ({ user }),
    });

    expect(response.status).toBe(404);
  });

  it('rejects a traversal path before the Worker call', async () => {
    const { organizationCloudAgentNextRouter } =
      await import('./organization-cloud-agent-next-router');
    const url = new URL('http://localhost/api/trpc/getWorkspaceArtifactDownloadUrl');
    url.searchParams.set('input', JSON.stringify({ ...input, relativePath: '../escape.txt' }));

    const response = await fetchRequestHandler({
      endpoint: '/api/trpc',
      req: new Request(url),
      router: organizationCloudAgentNextRouter,
      createContext: async () => ({ user }),
    });

    expect(response.status).toBe(400);
    expect(mockGetWorkspaceArtifactDownloadUrl).not.toHaveBeenCalled();
  });

  describe('with a scoped Cloud Agent authority', () => {
    const scopedAuthority: CloudAgentAuthority = {
      version: 1,
      ownerId: user.id,
      parentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      organizationId: ORGANIZATION_ID,
      authorizationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };

    it.each([
      ['../x', 'invalid_segment'],
      ['reports/../x', 'invalid_segment'],
      ['/etc/passwd', 'invalid_segment'],
      ['.git/config', 'excluded_segment'],
      ['node_modules/x.js', 'excluded_segment'],
    ])(
      'answers the scoped invalid path %s as BAD_REQUEST and counts %s',
      async (relativePath, reason) => {
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
          await expect(
            createMountedCaller({ user, cloudAgentAuthority: scopedAuthority })
              .organizations.cloudAgentNext.getWorkspaceArtifactDownloadUrl({
                ...input,
                relativePath,
              })
              .then(
                () => undefined,
                (error: unknown) => error
              )
          ).resolves.toMatchObject({ code: 'BAD_REQUEST' });
          // The membership and child-ownership lookups must not run for a path
          // that the shared contract already refuses.
          expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
          expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
          expect(mockGetWorkspaceArtifactDownloadUrl).not.toHaveBeenCalled();

          const counted = log.mock.calls
            .map(([line]) => String(line))
            .filter(line => line.includes(ARTIFACT_PATH_REFUSED_EVENT));
          expect(counted).toHaveLength(1);
          expect(JSON.parse(String(counted[0]))).toEqual({
            type: ARTIFACT_PATH_REFUSED_EVENT,
            reason,
          });
          expect(counted[0]).not.toContain(relativePath);
        } finally {
          log.mockRestore();
        }
      }
    );

    it('keeps a scoped caller for another target FORBIDDEN', async () => {
      mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce(null);

      await expect(
        createMountedCaller({
          user,
          cloudAgentAuthority: scopedAuthority,
        }).organizations.cloudAgentNext.getWorkspaceArtifactDownloadUrl({
          ...input,
          relativePath: 'reports/weekly.pdf',
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      // A valid path keeps the membership and target authorization checks.
      expect(mockEnsureOrganizationAccess).toHaveBeenCalled();
      expect(mockGetWorkspaceArtifactDownloadUrl).not.toHaveBeenCalled();
    });
  });
});

describe('organizationCloudAgentNextRouter.getSandboxStatus', () => {
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const user = { id: 'oauth/provider:status-owner', is_admin: false } as User;
  const input = { organizationId: ORGANIZATION_ID, cloudAgentSessionId };
  const snapshot = {
    status: 'active',
    provider: 'Cloudflare',
    observedAt: 1_800_000_000_000,
    detailCode: 'sandbox_ready',
    inactivityTimeoutMs: 300_000,
    estimatedSleepAt: 1_800_000_060_000,
  } satisfies SandboxStatusSnapshot;

  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockReset().mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockGetSandboxStatus.mockReset().mockResolvedValue(snapshot);
  });

  it('requires exact organization creator access before observation without paid execution checks', async () => {
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockImplementationOnce(async () => {
      expect(mockGetSandboxStatus).not.toHaveBeenCalled();
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
      return { kiloSessionId: 'ses_12345678901234567890123456' };
    });
    await expect(createCaller({ user }).getSandboxStatus(input)).resolves.toEqual(snapshot);
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      ORGANIZATION_ID
    );
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
      expect.anything(),
      ORGANIZATION_ID,
      user.id,
      cloudAgentSessionId
    );
    expect(mockGetSandboxStatus).toHaveBeenCalledWith(cloudAgentSessionId);
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
    expect(mockCreateCloudAgentNextClientForModel).not.toHaveBeenCalled();
    expect(mockComputeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();
    expect(mockGetBalanceForOrganizationUser).not.toHaveBeenCalled();
  });

  it('normalizes an uppercase organizationId before authorization and ownership checks', async () => {
    await expect(
      createCaller({ user }).getSandboxStatus({
        ...input,
        organizationId: ORGANIZATION_ID.toUpperCase(),
      })
    ).resolves.toEqual(snapshot);
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      ORGANIZATION_ID
    );
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
      expect.anything(),
      ORGANIZATION_ID,
      user.id,
      cloudAgentSessionId
    );
    expect(mockGetSandboxStatus).toHaveBeenCalledWith(cloudAgentSessionId);
  });

  it('returns a retryable error when the Worker read stalls past the mobile read budget', async () => {
    jest.useFakeTimers();
    try {
      mockGetSandboxStatus.mockImplementationOnce(() => new Promise(() => {}));
      const response = createCaller({ user, controlPlaneStartedAt: performance.now() })
        .getSandboxStatus(input)
        .catch((error: unknown) => error);

      await jest.advanceTimersByTimeAsync(8_000);
      expect(await Promise.race([response, 'still pending'])).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Sandbox status is temporarily unavailable. Try again.',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    'agent_12345678-1234-4234-9234-123456789abc',
    'ses_12345678901234567890123456',
    'workspace_',
    'workspace_pending',
    'workspace_../../private',
    `${cloudAgentSessionId} `,
    '',
  ])('rejects invalid reference %s before session or Worker lookup', async invalidId => {
    await expect(
      createCaller({ user }).getSandboxStatus({ ...input, cloudAgentSessionId: invalidId })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
    expect(mockGetSandboxStatus).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });

  it.each([
    'provider',
    'ownerId',
    'userId',
    'orgId',
    'sandboxId',
    'providerInstanceId',
    'observedAt',
    'inactivityTimeoutMs',
    'estimatedSleepAt',
  ])('rejects caller override %s', async field => {
    await expect(
      createCaller({ user }).getSandboxStatus({ ...input, [field]: 'private-override' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
    expect(mockGetSandboxStatus).not.toHaveBeenCalled();
  });

  it('denies removed members before querying session status', async () => {
    mockEnsureOrganizationAccess.mockImplementationOnce(() => {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Organization access denied' });
    });
    await expect(createCaller({ user }).getSandboxStatus(input)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
    expect(mockGetSandboxStatus).not.toHaveBeenCalled();
  });

  it('requires session ownership even when organization membership succeeds', async () => {
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce(null);
    await expect(createCaller({ user }).getSandboxStatus(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Session not found or access denied',
    });
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(1);
    expect(mockGetSandboxStatus).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });

  it.each(['development', 'production'] as const)(
    'sanitizes early membership failures in %s responses and error reporting',
    async nodeEnv => {
      const { ensureOrganizationAccess } = jest.requireActual<typeof OrganizationUtilsModule>(
        '@kilocode/web-shared/routers/organizations/utils'
      );
      const { organizationCloudAgentNextRouter } =
        await import('./organization-cloud-agent-next-router');
      const env = jest.replaceProperty(process.env, 'NODE_ENV', nodeEnv);
      const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const select = jest.spyOn(db, 'select').mockImplementationOnce(() => {
        throw new DrizzleQueryError(
          'select private-membership-query from organization_memberships',
          ['private-membership-parameter'],
          new Error('private-membership-database-cause')
        );
      });
      mockEnsureOrganizationAccess.mockImplementationOnce(ensureOrganizationAccess);
      const onError = jest.fn<({ error }: { error: TRPCError }) => void>();

      try {
        const url = new URL('http://localhost/api/trpc/getSandboxStatus');
        url.searchParams.set('input', JSON.stringify(input));
        const response = await fetchRequestHandler({
          endpoint: '/api/trpc',
          req: new Request(url),
          router: organizationCloudAgentNextRouter,
          createContext: async () => ({ user }),
          onError,
        });
        const body = await response.text();

        expect(response.status).toBe(403);
        expect(JSON.parse(body)).toMatchObject({
          error: {
            message: 'Session not found or access denied',
            data: { code: 'FORBIDDEN' },
          },
        });
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledWith(
          expect.objectContaining({
            error: expect.objectContaining({
              code: 'FORBIDDEN',
              message: 'Session not found or access denied',
              cause: undefined,
            }),
          })
        );
        expect(
          inspect(
            [body, onError.mock.calls, log.mock.calls, warn.mock.calls, errorLog.mock.calls],
            {
              depth: null,
            }
          )
        ).not.toContain('private-membership');
        expect(select).toHaveBeenCalledTimes(1);
        expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
        expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
        expect(mockGetSandboxStatus).not.toHaveBeenCalled();
      } finally {
        select.mockRestore();
        errorLog.mockRestore();
        warn.mockRestore();
        log.mockRestore();
        env.restore();
      }
    }
  );

  it('fails closed without leaking unavailable authorization storage diagnostics', async () => {
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockRejectedValueOnce(
      new Error('private-database-diagnostics')
    );
    await expect(createCaller({ user }).getSandboxStatus(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Session not found or access denied',
      cause: undefined,
    });
    expect(mockGetSandboxStatus).not.toHaveBeenCalled();
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)('preserves Worker %s denials', async code => {
    mockGetSandboxStatus.mockRejectedValueOnce(
      new TRPCError({ code, message: 'Session access denied' })
    );
    await expect(createCaller({ user }).getSandboxStatus(input)).rejects.toMatchObject({ code });
  });

  it('strips unexpected client fields at the organization output boundary', async () => {
    mockGetSandboxStatus.mockResolvedValueOnce({
      ...snapshot,
      credentials: 'private-token',
      sandboxId: 'private-runtime',
    } as SandboxStatusSnapshot);
    const response = await createCaller({ user }).getSandboxStatus(input);
    expect(response).toEqual(snapshot);
    expect(JSON.stringify(response)).not.toContain('private');
  });
});

describe('organizationCloudAgentNextRouter worktree changes access', () => {
  const orgSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const personalSessionId = 'workspace_12345678-1234-4234-9234-123456789abd';
  const worktreeId = 'worktree_12345678-1234-4234-9234-123456789abc';
  const reviewMessageId = 'msg_123456789abc123456789ABCDE';
  let owner: User;
  let otherMember: User;
  let organization: Organization;
  let otherOrganization: Organization;

  beforeAll(async () => {
    owner = await insertTestUser({ id: 'oauth/worktree-org-owner' });
    otherMember = await insertTestUser();
    [organization, otherOrganization] = await db
      .insert(organizations)
      .values([
        { name: 'Changes organization', created_by_kilo_user_id: owner.id },
        { name: 'Other changes organization', created_by_kilo_user_id: owner.id },
      ])
      .returning();
    await db.insert(organization_memberships).values([
      { organization_id: organization.id, kilo_user_id: owner.id, role: 'owner' },
      { organization_id: organization.id, kilo_user_id: otherMember.id, role: 'member' },
      { organization_id: otherOrganization.id, kilo_user_id: owner.id, role: 'owner' },
    ]);
    await db.insert(cli_sessions_v2).values([
      {
        session_id: 'ses_changes_org',
        cloud_agent_session_id: orgSessionId,
        cloud_agent_worktree_id: worktreeId,
        organization_id: organization.id,
        kilo_user_id: owner.id,
        created_on_platform: 'cloud-agent-web',
      },
      {
        session_id: 'ses_changes_org_personal',
        cloud_agent_session_id: personalSessionId,
        kilo_user_id: owner.id,
        created_on_platform: 'cloud-agent-web',
      },
    ]);
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockImplementation(
      jest.requireActual<typeof SessionOwnership>('@/lib/cloud-agent/session-ownership')
        .verifyOrgOwnsSessionV2ByCloudAgentId
    );
    mockGetWorktreeChanges.mockResolvedValue({ snapshot: null });
    mockRefreshWorktreeChanges.mockResolvedValue({ status: 'offline', snapshot: null });
    mockGetWorktreeFile.mockResolvedValue({ status: 'not_captured' });
    mockGetEgressAudit.mockReset().mockResolvedValue({ records: [], nextCursor: null });
    await db
      .update(organizations)
      .set({ deleted_at: null })
      .where(eq(organizations.id, organization.id));
    await db
      .insert(organization_memberships)
      .values({
        organization_id: organization.id,
        kilo_user_id: owner.id,
        role: 'owner',
      })
      .onConflictDoNothing();
  });

  describe('getEgressAudit', () => {
    function call(user = owner, overrides = {}) {
      return createCaller({ user }).getEgressAudit({
        organizationId: organization.id,
        cloudAgentSessionId: orgSessionId,
        ...overrides,
      });
    }

    it.each([{ cursor: 0, limit: 1 }, { cursor: 7, limit: 100 }, {}])(
      'authorizes organization ownership and proxies only session pagination: %j',
      async pagination => {
        mockRequireActiveSubscription.mockImplementation(() => {
          throw new Error('Subscription inactive');
        });
        mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockImplementationOnce(async () => {
          expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
          return { kiloSessionId: 'ses_changes_org' };
        });
        await expect(call(owner, pagination)).resolves.toEqual({ records: [], nextCursor: null });
        expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
          expect.objectContaining({ user: owner }),
          organization.id
        );
        expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
          expect.anything(),
          organization.id,
          owner.id,
          orgSessionId
        );
        expect(mockCreateControlTokenForRequest).toHaveBeenCalledWith(
          owner,
          'cloud-agent-next',
          expect.objectContaining({ organizationId: organization.id, tokenSource: 'cloud-agent' })
        );
        expect(mockGetEgressAudit).toHaveBeenCalledWith({
          cloudAgentSessionId: orgSessionId,
          cursor: pagination.cursor,
          limit: pagination.limit ?? 50,
        });
        expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
        expect(mockRequireActiveSubscription).not.toHaveBeenCalled();
        expect(mockComputeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();
        expect(mockGetBalanceForOrganizationUser).not.toHaveBeenCalled();
        expect(mockIsFeatureFlagEnabledOrDevelopment).not.toHaveBeenCalled();
      }
    );

    it.each(['foreign owner', 'different organization', 'personal session', 'missing session'])(
      'denies %s before constructing the Worker client or calling it',
      async scenario => {
        const user = scenario === 'foreign owner' ? otherMember : owner;
        const overrides =
          scenario === 'different organization'
            ? { organizationId: otherOrganization.id }
            : scenario === 'personal session'
              ? { cloudAgentSessionId: personalSessionId }
              : scenario === 'missing session'
                ? { cloudAgentSessionId: 'workspace_22345678-1234-4234-9234-123456789abc' }
                : {};
        await expect(call(user, overrides)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
        expect(mockGetEgressAudit).not.toHaveBeenCalled();
      }
    );

    it('rejects revoked membership even if the organization middleware grants access', async () => {
      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, owner.id)
          )
        );
      await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
      expect(mockGetEgressAudit).not.toHaveBeenCalled();
    });

    it('rejects deleted organizations before contacting the Worker', async () => {
      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, organization.id));
      await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
      expect(mockGetEgressAudit).not.toHaveBeenCalled();
    });

    it('requires organization middleware access before looking up session ownership', async () => {
      mockEnsureOrganizationAccess.mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
      await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    });

    it.each([{ cursor: -1 }, { limit: 101 }, { sandboxId: 'untrusted-sandbox' }])(
      'rejects invalid pagination and routing input %j before ownership lookup',
      async pagination => {
        await expect(call(owner, pagination)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
        expect(mockGetEgressAudit).not.toHaveBeenCalled();
      }
    );

    it('validates the Worker audit response', async () => {
      mockGetEgressAudit.mockResolvedValueOnce({ records: [], nextCursor: -1 });
      await expect(call()).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    });

    it('strips private fields from the Worker response', async () => {
      mockGetEgressAudit.mockResolvedValueOnce({
        records: [],
        nextCursor: null,
        sandboxId: 'private-sandbox',
      });
      await expect(call()).resolves.toEqual({ records: [], nextCursor: null });
    });

    it('preserves Worker access denials', async () => {
      mockGetEgressAudit.mockRejectedValueOnce(
        new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' })
      );
      await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
  });

  describe.each(['sendMessage', 'getMessageResult'] as const)('review %s', procedure => {
    const payload = {
      type: 'prompt' as const,
      prompt: 'Review feedback',
      mode: 'code',
      model: 'model/target',
    };
    function call(
      user: User,
      overrides: {
        organizationId?: string;
        cloudAgentSessionId?: string;
        expectedWorktreeId?: `worktree_${string}`;
      } = {}
    ) {
      const caller = createCaller({ user });
      const input = {
        organizationId: organization.id,
        cloudAgentSessionId: orgSessionId,
        expectedWorktreeId: worktreeId,
        messageId: reviewMessageId,
        ...overrides,
      } satisfies Parameters<typeof caller.getMessageResult>[0];
      return procedure === 'sendMessage'
        ? caller.sendMessage({ ...input, payload })
        : caller.getMessageResult(input);
    }

    beforeEach(() => {
      mockGetMessageResult.mockResolvedValue({
        cloudAgentSessionId: orgSessionId,
        messageId: reviewMessageId,
        status: 'queued',
        createdAt: 1,
      });
      mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValue({
        isFree: false,
        hasUserByokAvailable: false,
      });
    });

    it('keeps admission billing checks and makes reconciliation passive', async () => {
      await call(owner);
      if (procedure === 'sendMessage') {
        expect(mockRequireActiveSubscription).toHaveBeenCalled();
        expect(mockComputeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
          expect.objectContaining({
            user: owner,
            organizationId: organization.id,
            modelId: payload.model,
          })
        );
        expect(mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            cloudAgentSessionId: orgSessionId,
            payload,
            messageId: reviewMessageId,
          })
        );
        expect(mockSendMessage.mock.calls[0]?.[0]).not.toHaveProperty('expectedWorktreeId');
        expect(mockSendMessage.mock.calls[0]?.[0]).not.toHaveProperty('organizationId');
      } else {
        expect(mockGetMessageResult).toHaveBeenCalledWith({
          cloudAgentSessionId: orgSessionId,
          messageId: reviewMessageId,
        });
        expect(mockGetMessageResult.mock.calls[0]?.[0]).not.toHaveProperty('organizationId');
        expect(mockRequireActiveSubscription).not.toHaveBeenCalled();
        expect(mockComputeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();
        expect(mockSendMessage).not.toHaveBeenCalled();
      }
    });
    if (procedure === 'getMessageResult') {
      it('preserves authenticated bearer polling but never falls back for a refused browser', async () => {
        const env = jest.replaceProperty(process, 'env', {
          ...process.env,
        });
        try {
          const headersList = new Headers({ authorization: 'Bearer synthetic' });
          const ctx = { user: owner, headersList, scopedUtsBrowserSession: true as const };
          const caller = createCaller(ctx);
          const input = {
            organizationId: organization.id,
            cloudAgentSessionId: orgSessionId,
            expectedWorktreeId: worktreeId,
            messageId: reviewMessageId,
          } satisfies Parameters<typeof caller.getMessageResult>[0];
          await expect(caller.getMessageResult(input)).rejects.toMatchObject({
            code: 'UNAUTHORIZED',
          });
          expect(mockGetMessageResult).not.toHaveBeenCalled();
          await expect(
            createCaller({ ...ctx, authViaToken: true }).getMessageResult(input)
          ).resolves.toMatchObject({ messageId: reviewMessageId });
          expect(mockGetMessageResult).toHaveBeenCalledTimes(1);
        } finally {
          env.restore();
        }
      });

      it('answers a failed scoped message-result read with the shared retryable copy', async () => {
        const query = jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => {
          throw new Error('scoped read failed');
        });
        mockCreateScopedOrganizationQuery.mockResolvedValueOnce(query);
        const caller = createCaller({
          user: owner,
          headersList: new Headers(),
          scopedUtsBrowserSession: true as const,
        });
        await expect(
          caller.getMessageResult({
            organizationId: organization.id,
            cloudAgentSessionId: orgSessionId,
            expectedWorktreeId: worktreeId,
            messageId: reviewMessageId,
          })
        ).rejects.toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Message result is temporarily unavailable. Try again.',
        });
        expect(mockGetMessageResult).not.toHaveBeenCalled();
      });
    }

    it('rejects the wrong worktree before any Worker call', async () => {
      await expect(
        call(owner, { expectedWorktreeId: 'worktree_22345678-1234-4234-9234-123456789abc' })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockGetMessageResult).not.toHaveBeenCalled();
    });

    it('requires the same owner and exact organization', async () => {
      await expect(call(otherMember)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(call(owner, { organizationId: otherOrganization.id })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(call(owner, { cloudAgentSessionId: personalSessionId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockGetMessageResult).not.toHaveBeenCalled();
    });

    it('rejects removed members despite a stale owner row', async () => {
      await db
        .delete(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, owner.id)
          )
        );
      await expect(call(owner)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockGetMessageResult).not.toHaveBeenCalled();
    });

    it('rejects deleted organizations', async () => {
      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, organization.id));
      await expect(call(owner)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockGetMessageResult).not.toHaveBeenCalled();
    });

    it('rejects legacy references with a worktree guard', async () => {
      await expect(
        call(owner, { cloudAgentSessionId: 'agent_12345678-1234-4234-9234-123456789abc' })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockGetMessageResult).not.toHaveBeenCalled();
    });
  });

  describe.each(['getWorktreeChanges', 'refreshWorktreeChanges', 'getWorktreeFile'] as const)(
    '%s',
    procedure => {
      function call(user: User, input: { organizationId: string; cloudAgentSessionId: string }) {
        const caller = createCaller({ user });
        return procedure === 'getWorktreeFile'
          ? caller.getWorktreeFile({
              ...input,
              path: 'src/exact\nfile.ts',
              scope: 'against-base-branch',
              expectedRevision: 7,
            })
          : caller[procedure](input);
      }

      it('allows the creator without an active subscription, model balance, or rollout gate', async () => {
        mockRequireActiveSubscription.mockImplementation(() => {
          throw new Error('Subscription inactive');
        });
        const result = await call(owner, {
          organizationId: organization.id,
          cloudAgentSessionId: orgSessionId,
        });
        expect(result).toEqual(
          procedure === 'getWorktreeFile'
            ? { status: 'not_captured' }
            : procedure === 'getWorktreeChanges'
              ? { snapshot: null }
              : { status: 'offline', snapshot: null }
        );
        if (procedure === 'getWorktreeFile') {
          expect(mockGetWorktreeFile).toHaveBeenCalledWith({
            cloudAgentSessionId: orgSessionId,
            path: 'src/exact\nfile.ts',
            scope: 'against-base-branch',
            expectedRevision: 7,
          });
        }
        expect(mockRequireActiveSubscription).not.toHaveBeenCalled();
        expect(mockComputeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();
        expect(mockGetBalanceForOrganizationUser).not.toHaveBeenCalled();
        expect(mockIsFeatureFlagEnabledOrDevelopment).not.toHaveBeenCalled();
      });

      it('denies another member who did not create the session before calling the Worker', async () => {
        await expect(
          call(otherMember, {
            organizationId: organization.id,
            cloudAgentSessionId: orgSessionId,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
      });

      it('denies a different organization even when the creator belongs to both', async () => {
        await expect(
          call(owner, {
            organizationId: otherOrganization.id,
            cloudAgentSessionId: orgSessionId,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
      });

      it('denies personal sessions through the organization endpoint', async () => {
        await expect(
          call(owner, {
            organizationId: organization.id,
            cloudAgentSessionId: personalSessionId,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
      });

      it('denies removed members even when organization middleware grants access', async () => {
        await db
          .delete(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, organization.id),
              eq(organization_memberships.kilo_user_id, owner.id)
            )
          );
        await expect(
          call(owner, {
            organizationId: organization.id,
            cloudAgentSessionId: orgSessionId,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
      });

      it('denies deleted organizations before calling the Worker', async () => {
        await db
          .update(organizations)
          .set({ deleted_at: new Date().toISOString() })
          .where(eq(organizations.id, organization.id));
        await expect(
          call(owner, {
            organizationId: organization.id,
            cloudAgentSessionId: orgSessionId,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
      });

      it.each(['agent_12345678-1234-4234-9234-123456789abc', 'ses_12345678901234567890123456'])(
        'rejects legacy ID %s before ownership or Worker calls',
        async cloudAgentSessionId => {
          await expect(
            call(owner, {
              organizationId: organization.id,
              cloudAgentSessionId,
            })
          ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
          expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
          expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
        }
      );
    }
  );
});

describe('organizationCloudAgentNextRouter attachment forwarding', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValue({
      isFree: false,
      hasUserByokAvailable: false,
    });
    mockGetSession.mockResolvedValue({ model: 'kilo/paid-model' });
  });

  it('forwards the canonical organization on a session read without delegated authority', async () => {
    const user = { id: 'user-1', is_admin: false } as User;
    const session = {
      sessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
      userId: user.id,
      orgId: ORGANIZATION_ID,
      model: 'kilo/paid-model',
      execution: null,
      timestamp: 1,
      version: 1,
    };
    mockGetSession.mockResolvedValueOnce(session);
    await expect(
      createCaller({ user }).getSession({
        organizationId: ORGANIZATION_ID.toUpperCase(),
        cloudAgentSessionId: session.sessionId,
      })
    ).resolves.toMatchObject(session);
    expect(mockCreateControlTokenForRequest).toHaveBeenCalledWith(
      user,
      'cloud-agent-next',
      expect.objectContaining({ organizationId: ORGANIZATION_ID })
    );
    expect(mockGetSession).toHaveBeenCalledWith(session.sessionId, ORGANIZATION_ID);
  });

  it('denies an inaccessible organization session before calling the Worker', async () => {
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce(null);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.sendMessage({
        organizationId: ORGANIZATION_ID,
        cloudAgentSessionId: 'agent_123',
        messageId: SEND_MESSAGE_ID,
        payload: { type: 'prompt', prompt: 'Read notes', mode: 'code', model: 'test' },
      })
    ).rejects.toThrow('Organization does not own this session');

    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it('forwards canonical document attachments without organization middleware fields', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });
    const attachments = {
      path: '12345678-1234-4234-9234-123456789abc',
      files: ['87654321-4321-4321-8321-cba987654321.md'],
    };

    await caller.sendMessage({
      organizationId: ORGANIZATION_ID,
      cloudAgentSessionId: 'agent_123',
      messageId: SEND_MESSAGE_ID,
      payload: { type: 'prompt', prompt: 'Read notes', mode: 'code', model: 'test' },
      attachments,
    });

    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({ attachments }));
    expect(mockSendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORGANIZATION_ID })
    );
  });

  it('links the attachment rows before dispatching the send to the Worker', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });
    const attachments = {
      path: '12345678-1234-4234-9234-123456789abc',
      files: ['87654321-4321-4321-8321-cba987654321.md'],
    };
    const pendingUploads = jest.requireMock<typeof PendingUploadsModule>(
      '@/lib/r2/cloud-agent-pending-uploads'
    );
    const linkAttachmentsForDispatch = jest.mocked(pendingUploads.linkAttachmentsForDispatch);

    await caller.sendMessage({
      organizationId: ORGANIZATION_ID,
      cloudAgentSessionId: 'agent_123',
      messageId: SEND_MESSAGE_ID,
      payload: { type: 'prompt', prompt: 'Read notes', mode: 'code', model: 'test' },
      attachments,
    });

    expect(linkAttachmentsForDispatch).toHaveBeenCalledWith('user-1', attachments);
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
    expect(linkAttachmentsForDispatch.mock.invocationCallOrder[0]).toBeLessThan(
      mockSendMessage.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
  });

  it('hands a refused send the rows this dispatch linked', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });
    const attachments = {
      path: '12345678-1234-4234-9234-123456789abc',
      files: ['87654321-4321-4321-8321-cba987654321.md'],
    };
    const releaseRefusedSend = jest.mocked(
      jest.requireMock<{ releaseRefusedSend: (input: unknown) => Promise<void> }>(
        '@/lib/cloud-agent-next/release-refused-send'
      ).releaseRefusedSend
    );
    mockSendMessage.mockRejectedValueOnce(
      new TRPCClientError('refused', {
        result: { error: { code: -32600, message: 'refused', data: { httpStatus: 400 } } },
      })
    );

    await expect(
      caller.sendMessage({
        organizationId: ORGANIZATION_ID,
        cloudAgentSessionId: 'agent_123',
        messageId: SEND_MESSAGE_ID,
        payload: { type: 'prompt', prompt: 'Read notes', mode: 'code', model: 'test' },
        attachments,
      })
    ).rejects.toThrow('refused');

    expect(releaseRefusedSend).toHaveBeenCalledWith({
      attachments,
      error: expect.any(TRPCClientError),
      kiloUserId: 'user-1',
      linkedObjectKeys: ['user-1/cloud-agent/linked/a.md'],
    });
  });

  it('routes free follow-up prompt models through the balance-skip client', async () => {
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValueOnce({
      isFree: true,
      hasUserByokAvailable: false,
    });
    const caller = createCaller({ user: { id: 'user-free', is_admin: false } as User });

    await caller.sendMessage({
      organizationId: ORGANIZATION_ID,
      cloudAgentSessionId: 'agent_123',
      messageId: SEND_MESSAGE_ID,
      payload: {
        type: 'prompt',
        prompt: 'Follow up on this',
        mode: 'code',
        model: 'kilo/free-model',
      },
    });

    expect(mockComputeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'kilo/free-model',
        organizationId: ORGANIZATION_ID,
      })
    );
    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
      isFree: true,
      hasUserByokAvailable: false,
    });
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });

  it.each([
    { model: 'kilo/free-model', isFree: true },
    { model: 'kilo/selected-paid-model', isFree: false },
  ])(
    'uses the selected command model for eligibility and dispatch: $model',
    async ({ model, isFree }) => {
      mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValueOnce({
        isFree,
        hasUserByokAvailable: false,
      });
      const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });
      const payload = {
        type: 'command' as const,
        command: 'review',
        arguments: '',
        mode: 'code',
        model,
        variant: 'high',
      };

      await caller.sendMessage({
        organizationId: ORGANIZATION_ID,
        cloudAgentSessionId: 'agent_123',
        messageId: SEND_MESSAGE_ID,
        payload,
      });

      expect(mockGetSession).not.toHaveBeenCalled();
      expect(mockComputeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: model, organizationId: ORGANIZATION_ID })
      );
      expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
        isFree,
        hasUserByokAvailable: false,
      });
      expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({ payload }));
    }
  );

  it('routes free follow-up command turns through the balance-skip client using the session model', async () => {
    mockGetSession.mockResolvedValueOnce({ model: 'kilo/free-model' });
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValueOnce({
      isFree: true,
      hasUserByokAvailable: false,
    });
    const caller = createCaller({ user: { id: 'user-free', is_admin: false } as User });

    await caller.sendMessage({
      organizationId: ORGANIZATION_ID.toUpperCase(),
      cloudAgentSessionId: 'agent_123',
      messageId: SEND_MESSAGE_ID,
      payload: { type: 'command', command: 'review', arguments: '' },
    });

    expect(mockGetSession).toHaveBeenCalledWith('agent_123', ORGANIZATION_ID);
    expect(mockComputeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'kilo/free-model',
        organizationId: ORGANIZATION_ID,
      })
    );
    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
      isFree: true,
      hasUserByokAvailable: false,
    });
  });

  it('keeps the balance check for command turns on paid organization sessions', async () => {
    mockGetSession.mockResolvedValueOnce({ model: 'kilo/paid-model' });
    const caller = createCaller({ user: { id: 'user-paid', is_admin: false } as User });

    await caller.sendMessage({
      organizationId: ORGANIZATION_ID,
      cloudAgentSessionId: 'agent_123',
      messageId: SEND_MESSAGE_ID,
      payload: { type: 'command', command: 'review', arguments: '' },
    });

    expect(mockGetSession).toHaveBeenCalledWith('agent_123', ORGANIZATION_ID);
    expect(mockComputeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'kilo/paid-model',
        organizationId: ORGANIZATION_ID,
      })
    );
    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
      isFree: false,
      hasUserByokAvailable: false,
    });
  });

  it('falls back to the balance-checked client when the organization session model is unavailable', async () => {
    mockGetSession.mockResolvedValueOnce({ model: undefined });
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await caller.sendMessage({
      organizationId: ORGANIZATION_ID,
      cloudAgentSessionId: 'agent_123',
      messageId: SEND_MESSAGE_ID,
      payload: { type: 'command', command: 'review', arguments: '' },
    });

    expect(mockGetSession).toHaveBeenCalledWith('agent_123', ORGANIZATION_ID);
    expect(mockComputeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
      isFree: false,
      hasUserByokAvailable: false,
    });
  });

  it('falls back to the balance-checked client when getSession rejects', async () => {
    mockGetSession.mockRejectedValueOnce(new Error('worker unavailable'));
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await caller.sendMessage({
      organizationId: ORGANIZATION_ID,
      cloudAgentSessionId: 'agent_123',
      messageId: SEND_MESSAGE_ID,
      payload: { type: 'command', command: 'review', arguments: '' },
    });

    expect(mockGetSession).toHaveBeenCalledWith('agent_123', ORGANIZATION_ID);
    expect(mockComputeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
      isFree: false,
      hasUserByokAvailable: false,
    });
    expect(mockSendMessage).toHaveBeenCalled();
  });

  it('signs Cloud Agent document uploads within authenticated organization access', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });
    await caller.getAttachmentUploadUrl({
      organizationId: ORGANIZATION_ID,
      messageUuid: '12345678-1234-4234-9234-123456789abc',
      attachmentId: '87654321-4321-4321-8321-cba987654321',
      contentType: 'text/markdown',
      contentLength: 42,
    });

    expect(mockGenerateCloudAgentAttachmentUploadUrl).toHaveBeenCalledWith({
      userId: 'user-1',
      messageUuid: '12345678-1234-4234-9234-123456789abc',
      attachmentId: '87654321-4321-4321-8321-cba987654321',
      contentType: 'text/markdown',
      contentLength: 42,
    });
  });
});

describe('organizationCloudAgentNextRouter.cancelQueuedMessage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockCancelQueuedMessage.mockResolvedValue({ dropped: true });
  });

  it('denies canceling a queued message on a session outside the organization', async () => {
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce(null);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.cancelQueuedMessage({
        organizationId: ORGANIZATION_ID,
        sessionId: 'agent_123',
        messageId: 'msg_123456789abc123456789ABCDE',
      })
    ).rejects.toThrow('Organization does not own this session');

    expect(mockCancelQueuedMessage).not.toHaveBeenCalled();
  });
});

describe.each(['answerQuestion', 'rejectQuestion'] as const)(
  'organizationCloudAgentNextRouter.%s',
  method => {
    const user = { id: 'oauth/org-question-owner', is_admin: false } as User;
    const question = {
      organizationId: ORGANIZATION_ID,
      sessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
      questionId: 'question-1',
    };
    const mockQuestion = method === 'answerQuestion' ? mockAnswerQuestion : mockRejectQuestion;

    beforeEach(() => {
      mockEnsureOrganizationAccess.mockResolvedValue('member');
      mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValue({
        kiloSessionId: 'ses_12345678901234567890123456',
      });
      mockQuestion.mockReset();
    });

    it.each([
      ['PAYMENT_REQUIRED', 402, 'PAYMENT_REQUIRED'],
      ['SERVICE_UNAVAILABLE', 503, 'INTERNAL_SERVER_ERROR'],
    ])('maps Worker %s (HTTP %i) to %s without retrying', async (code, httpStatus, expected) => {
      mockQuestion.mockRejectedValueOnce(
        new TRPCClientError(`Worker ${code}`, {
          result: {
            error: { code: -32603, message: `Worker ${code}`, data: { code, httpStatus } },
          },
        })
      );

      const caller = createCaller({ user });
      const response =
        method === 'answerQuestion'
          ? caller.answerQuestion({ ...question, answers: [['Continue']] })
          : caller.rejectQuestion(question);
      await expect(response).rejects.toMatchObject({ code: expected });
      expect(mockQuestion).toHaveBeenCalledTimes(1);
    });
  }
);

describe('organizationCloudAgentNextRouter.getPendingInteractions', () => {
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';

  beforeEach(() => {
    jest.clearAllMocks();
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockGetPendingInteractions.mockResolvedValue({
      questions: [],
      permissions: [{ id: 'perm-1' }],
    });
  });

  it('reads a session the organization owns through the organization-scoped client', async () => {
    const user = { id: 'org-approver', is_admin: false } as User;
    const caller = createCaller({ user });

    await expect(
      caller.getPendingInteractions({ organizationId: ORGANIZATION_ID, cloudAgentSessionId })
    ).resolves.toEqual({ questions: [], permissions: [{ id: 'perm-1' }] });

    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      ORGANIZATION_ID
    );
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
      expect.anything(),
      ORGANIZATION_ID,
      user.id,
      cloudAgentSessionId
    );
    expect(mockGetPendingInteractions).toHaveBeenCalledWith(cloudAgentSessionId, undefined);
  });

  it('denies a session outside the organization before reading interactions', async () => {
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce(null);
    const caller = createCaller({ user: { id: 'org-approver', is_admin: false } as User });

    await expect(
      caller.getPendingInteractions({ organizationId: ORGANIZATION_ID, cloudAgentSessionId })
    ).rejects.toThrow('Organization does not own this session');

    expect(mockGetPendingInteractions).not.toHaveBeenCalled();
  });
});

describe('organizationCloudAgentNextRouter helper procedures', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockEnsureOrganizationAccess.mockResolvedValue('member');
  });

  it.each([
    { balance: 1, isEligible: true, accessLevel: 'full' as const },
    { balance: 0.99, isEligible: false, accessLevel: 'limited' as const },
  ])(
    'reports organization eligibility for a $balance balance',
    async ({ balance, isEligible, accessLevel }) => {
      mockGetBalanceForOrganizationUser.mockResolvedValue({ balance });
      const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

      await expect(caller.checkEligibility({ organizationId: ORGANIZATION_ID })).resolves.toEqual({
        balance,
        minBalance: 1,
        isEligible,
        accessLevel,
      });
      expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
        expect.objectContaining({ user: { id: 'member-user', is_admin: false } }),
        ORGANIZATION_ID
      );
      expect(mockGetBalanceForOrganizationUser).toHaveBeenCalledWith(
        ORGANIZATION_ID,
        'member-user'
      );
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    }
  );

  it('rejects eligibility checks before reading balance when membership is denied', async () => {
    mockEnsureOrganizationAccess.mockImplementation(() => {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      });
    });
    const caller = createCaller({ user: { id: 'non-member', is_admin: false } as User });

    await expect(caller.checkEligibility({ organizationId: ORGANIZATION_ID })).rejects.toThrow(
      'You do not have access to this organization'
    );
    expect(mockGetBalanceForOrganizationUser).not.toHaveBeenCalled();
  });

  it.each([
    ['GitHub', 'listGitHubRepositories', mockFetchGitHubRepositoriesForOrganization, 'github'],
    ['GitLab', 'listGitLabRepositories', mockFetchGitLabRepositoriesForOrganization, 'gitlab'],
  ] as const)(
    'lists organization %s repositories without creating a runtime client',
    async (platform, method, fetchRepositories, platformKey) => {
      const repositories = {
        repositories: [],
        integrationInstalled: true,
        syncedAt: null,
      };
      fetchRepositories.mockResolvedValue(repositories);
      const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

      await expect(
        caller[method]({ organizationId: ORGANIZATION_ID, forceRefresh: true })
      ).resolves.toEqual(repositories);
      expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
        expect.objectContaining({ user: { id: 'member-user', is_admin: false } }),
        ORGANIZATION_ID
      );
      if (platform === 'GitLab') {
        expect(mockFetchGitLabRepositoriesForOrganization).toHaveBeenCalledWith(
          ORGANIZATION_ID,
          'member-user',
          true
        );
      } else {
        expect(mockFetchGitHubRepositoriesForOrganization).toHaveBeenCalledWith(
          ORGANIZATION_ID,
          true,
          'agent'
        );
      }
      expect(mockFetchRepositoryUsageByKey).not.toHaveBeenCalled();
      expect(mockSortRepositoriesByUsage).toHaveBeenCalledWith({
        platform: platformKey,
        repositories: [],
        usageByKey: null,
      });
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['GitHub', 'listGitHubRepositories', mockFetchGitHubRepositoriesForOrganization],
    ['GitLab', 'listGitLabRepositories', mockFetchGitLabRepositoriesForOrganization],
  ] as const)(
    'skips repository usage ranking for a single %s repository',
    async (_, method, fetchRepositories) => {
      const repositories = [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }];
      fetchRepositories.mockResolvedValue({
        repositories,
        integrationInstalled: true,
        syncedAt: null,
      });
      const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

      await caller[method]({ organizationId: ORGANIZATION_ID, forceRefresh: false });

      expect(mockFetchRepositoryUsageByKey).not.toHaveBeenCalled();
      expect(mockSortRepositoriesByUsage).toHaveBeenCalledWith(
        expect.objectContaining({ repositories, usageByKey: null })
      );
    }
  );

  it('filters organization repositories before usage lookup and omits metadata for legacy callers', async () => {
    const repositories = [
      { id: 1, name: 'api', fullName: 'Acme/API', private: false },
      { id: 2, name: 'web', fullName: 'acme/web', private: true },
      { id: 3, name: 'cafe', fullName: 'acme/Café', private: false },
    ];
    mockFetchGitHubRepositoriesForOrganization.mockResolvedValue({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
    });
    const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

    const filtered = await caller.listGitHubRepositories({
      organizationId: ORGANIZATION_ID,
      forceRefresh: false,
      search: 'cafe',
    });
    expect(filtered.repositories).toEqual([repositories[2]]);
    expect(filtered.totalCount).toBe(1);
    expect(filtered.hasMore).toBe(false);
    expect(mockFetchRepositoryUsageByKey).not.toHaveBeenCalled();
    expect(mockSortRepositoriesByUsage).toHaveBeenCalledWith({
      platform: 'github',
      repositories: [repositories[2]],
      usageByKey: null,
    });

    jest.clearAllMocks();
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockFetchGitHubRepositoriesForOrganization.mockResolvedValue({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
    });
    const legacy = await caller.listGitHubRepositories({
      organizationId: ORGANIZATION_ID,
      forceRefresh: false,
      offset: 0,
    });
    expect(legacy).toEqual({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
    });
    expect(legacy).not.toHaveProperty('totalCount');
    expect(legacy).not.toHaveProperty('hasMore');
  });

  it('paginates organization repositories after usage ordering', async () => {
    const repositories = [
      { id: 1, name: 'repo-1', fullName: 'acme/repo-1', private: false },
      { id: 2, name: 'repo-2', fullName: 'acme/repo-2', private: false },
      { id: 3, name: 'repo-3', fullName: 'acme/repo-3', private: false },
      { id: 4, name: 'repo-4', fullName: 'acme/repo-4', private: false },
    ];
    const ordered = [repositories[3], repositories[2], repositories[1], repositories[0]];
    mockFetchGitHubRepositoriesForOrganization.mockResolvedValue({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
    });
    mockFetchRepositoryUsageByKey.mockResolvedValueOnce(new Map());
    mockSortRepositoriesByUsage.mockImplementationOnce((() => ordered) as never);
    const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

    const result = await caller.listGitHubRepositories({
      organizationId: ORGANIZATION_ID,
      forceRefresh: false,
      limit: 2,
      offset: 1,
    });

    expect(result.repositories).toEqual([ordered[1], ordered[2]]);
    expect(result.totalCount).toBe(4);
    expect(result.hasMore).toBe(true);
    expect(mockSortRepositoriesByUsage).toHaveBeenCalledWith({
      platform: 'github',
      repositories,
      usageByKey: new Map(),
    });
  });

  it('preserves the GitHub app type in organization repository listings', async () => {
    mockFetchGitHubRepositoriesForOrganization.mockResolvedValue({
      repositories: [
        {
          id: 1,
          name: 'repo',
          fullName: 'acme/repo',
          private: true,
          platformIntegrationId: '11111111-1111-4111-8111-111111111111',
          platformAccountLogin: 'acme',
          githubAppType: 'lite',
        },
      ],
      integrationInstalled: true,
      syncedAt: null,
    });
    const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

    await expect(
      caller.listGitHubRepositories({ organizationId: ORGANIZATION_ID, forceRefresh: false })
    ).resolves.toEqual(
      expect.objectContaining({
        repositories: [
          expect.objectContaining({
            fullName: 'acme/repo',
            platformIntegrationId: '11111111-1111-4111-8111-111111111111',
            githubAppType: 'lite',
          }),
        ],
      })
    );
  });

  it('lists repositories for the canonical organization signed by a delegated MCP call', async () => {
    const result = { repositories: [], integrationInstalled: true, syncedAt: null };
    mockFetchGitHubRepositoriesForOrganization.mockResolvedValue(result);
    const caller = createCaller({
      user: { id: 'member-user', is_admin: false } as User,
      utsVerifiedScope: KILO_API_MCP_CALL_SCOPE,
      signedOrganizationId: ORGANIZATION_ID,
    });
    await expect(
      caller.listGitHubRepositories({
        organizationId: ORGANIZATION_ID.toUpperCase(),
        forceRefresh: false,
      })
    ).resolves.toMatchObject(result);
    await expect(
      caller.listGitHubRepositories({ organizationId: crypto.randomUUID(), forceRefresh: false })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects organization repository listing before ranking when membership is denied', async () => {
    mockEnsureOrganizationAccess.mockImplementation(() => {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      });
    });
    const caller = createCaller({ user: { id: 'non-member', is_admin: false } as User });

    await expect(
      caller.listGitHubRepositories({ organizationId: ORGANIZATION_ID, forceRefresh: false })
    ).rejects.toThrow('You do not have access to this organization');
    expect(mockFetchGitHubRepositoriesForOrganization).not.toHaveBeenCalled();
    expect(mockFetchRepositoryUsageByKey).not.toHaveBeenCalled();
    expect(mockSortRepositoriesByUsage).not.toHaveBeenCalled();
  });

  it.each([
    ['GitHub', 'listGitHubRepositories', mockFetchGitHubRepositoriesForOrganization],
    ['GitLab', 'listGitLabRepositories', mockFetchGitLabRepositoriesForOrganization],
  ] as const)(
    'forwards request headers when ranking organization %s repositories',
    async (_, method, fetchRepositories) => {
      fetchRepositories.mockResolvedValue({
        repositories: [
          { id: 1, name: 'repo-a', fullName: 'acme/repo-a', private: false },
          { id: 2, name: 'repo-b', fullName: 'acme/repo-b', private: false },
        ],
        integrationInstalled: true,
        syncedAt: null,
      });
      const headersList = new Headers({ 'x-request-id': 'request-1' });
      const caller = createCaller({
        user: { id: 'member-user', is_admin: false } as User,
        headersList,
      });

      await caller[method]({ organizationId: ORGANIZATION_ID, forceRefresh: false });

      expect(mockFetchRepositoryUsageByKey).toHaveBeenCalledWith({
        userId: 'member-user',
        organizationId: ORGANIZATION_ID,
        headersList,
      });
    }
  );

  it('passes the organization GitLab instance URL to repository ranking', async () => {
    const repositories = [
      { id: 1, name: 'repo-a', fullName: 'acme/repo-a', private: false },
      { id: 2, name: 'repo-b', fullName: 'acme/repo-b', private: false },
    ];
    mockFetchGitLabRepositoriesForOrganization.mockResolvedValue({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
      instanceUrl: 'https://gitlab.example.com',
    });
    const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

    await caller.listGitLabRepositories({ organizationId: ORGANIZATION_ID, forceRefresh: false });

    expect(mockFetchRepositoryUsageByKey).toHaveBeenCalledWith({
      userId: 'member-user',
      organizationId: ORGANIZATION_ID,
    });
    expect(mockSortRepositoriesByUsage).toHaveBeenCalledWith({
      platform: 'gitlab',
      repositories,
      usageByKey: null,
      gitlabInstanceUrl: 'https://gitlab.example.com',
    });
  });

  it('does not expose the organization GitLab instance URL in the output shape', async () => {
    mockFetchGitLabRepositoriesForOrganization.mockResolvedValue({
      repositories: [],
      integrationInstalled: true,
      syncedAt: null,
      instanceUrl: 'https://gitlab.example.com',
    });
    const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

    const result = await caller.listGitLabRepositories({
      organizationId: ORGANIZATION_ID,
      forceRefresh: false,
    });

    expect(result).toEqual({ repositories: [], integrationInstalled: true, syncedAt: null });
    expect(result).not.toHaveProperty('instanceUrl');
  });

  it('propagates organization provider fetch errors without swallowing them', async () => {
    mockFetchGitHubRepositoriesForOrganization.mockRejectedValueOnce(new Error('provider down'));
    const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

    await expect(
      caller.listGitHubRepositories({ organizationId: ORGANIZATION_ID, forceRefresh: false })
    ).rejects.toThrow('provider down');
    expect(mockSortRepositoriesByUsage).not.toHaveBeenCalled();
  });

  it('does not strip platformIntegrationId/githubAppType from organization GitHub repositories in the response', async () => {
    // Regression test: the tRPC .output() schema previously omitted
    // githubAppType, so Zod silently stripped it even though the picker's
    // "Lite" badge depends on it, and platformIntegrationId is required for
    // the "Select the GitHub repository again" guard to resolve correctly.
    const repositories = [
      {
        id: 1,
        name: 'repo',
        fullName: 'acme/repo',
        private: false,
        platformIntegrationId: '11111111-1111-4111-8111-111111111111',
        platformAccountLogin: 'acme',
        githubAppType: 'lite' as const,
      },
    ];
    mockFetchGitHubRepositoriesForOrganization.mockResolvedValue({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
    });
    const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

    await expect(
      caller.listGitHubRepositories({
        organizationId: ORGANIZATION_ID,
        forceRefresh: false,
      })
    ).resolves.toEqual({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
    });
  });
});

describe('organizationCloudAgentNextRouter terminal ownership', () => {
  const organizationCloudAgentSessionId = 'agent_terminal_ticket_org_owned';
  const personalCloudAgentSessionId = 'agent_terminal_ticket_org_personal';

  beforeEach(() => {
    jest.clearAllMocks();
    mockEnsureOrganizationAccess.mockResolvedValue('member');
  });

  it('issues a terminal ticket for a session owned by the organization', async () => {
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

    const result = await caller.refreshTerminalTicket({
      organizationId: ORGANIZATION_ID,
      cloudAgentSessionId: organizationCloudAgentSessionId,
      ptyId: 'pty_org_owned',
    });

    expect(result.ticket).toEqual(expect.any(String));
    expect(result.wsUrl).toContain(`cloudAgentSessionId=${organizationCloudAgentSessionId}`);
  });

  it.each([
    ['refreshing a ticket', 'refreshTerminalTicket'],
    ['creating a terminal', 'createTerminal'],
    ['resizing a terminal', 'resizeTerminal'],
    ['closing a terminal', 'closeTerminal'],
  ] as const)('rejects %s for a session outside the organization', async (_, method) => {
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValue(null);
    const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });
    const baseInput = {
      organizationId: ORGANIZATION_ID,
      cloudAgentSessionId: personalCloudAgentSessionId,
    };

    const call =
      method === 'refreshTerminalTicket'
        ? caller.refreshTerminalTicket({ ...baseInput, ptyId: 'pty_org_other' })
        : method === 'createTerminal'
          ? caller.createTerminal(baseInput)
          : method === 'resizeTerminal'
            ? caller.resizeTerminal({
                ...baseInput,
                ptyId: 'pty_org_other',
                cols: 120,
                rows: 32,
              })
            : caller.closeTerminal({ ...baseInput, ptyId: 'pty_org_other' });

    await expect(call).rejects.toThrow('Organization does not own this session');
  });
});

describe('organizationCloudAgentNextRouter.createTerminal ticket failure', () => {
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const user = { id: 'member-user', is_admin: false } as User;

  beforeEach(() => {
    jest.clearAllMocks();
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockCreateTerminal.mockResolvedValue({
      pty: {
        id: 'pty_org_new',
        title: 'Terminal',
        command: 'bash',
        args: [],
        cwd: '/workspace',
        status: 'running',
        pid: 1,
      },
    });
    mockCloseTerminal.mockResolvedValue({ success: true });
  });

  it.each(['UNAUTHORIZED', 'SERVICE_UNAVAILABLE'] as const)(
    'closes the new PTY and fails when the ticket mint answers %s',
    async code => {
      mockMintTerminalTicket.mockRejectedValueOnce(new TRPCError({ code, message: 'refused' }));

      await expect(
        createCaller({ user }).createTerminal({
          organizationId: ORGANIZATION_ID,
          cloudAgentSessionId,
        })
      ).rejects.toMatchObject({ code });
      expect(mockCloseTerminal).toHaveBeenCalledWith({ cloudAgentSessionId, ptyId: 'pty_org_new' });
    }
  );

  it('keeps the mint failure when closing the PTY also fails', async () => {
    mockMintTerminalTicket.mockRejectedValueOnce(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Ticket issuance is unavailable' })
    );
    mockCloseTerminal.mockRejectedValueOnce(new Error('worker down'));

    await expect(
      createCaller({ user }).createTerminal({
        organizationId: ORGANIZATION_ID,
        cloudAgentSessionId,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('leaves the PTY open when its ticket is minted', async () => {
    await createCaller({ user }).createTerminal({
      organizationId: ORGANIZATION_ID,
      cloudAgentSessionId,
    });
    expect(mockCloseTerminal).not.toHaveBeenCalled();
  });

  it.each([{}, { mintTicket: true }])(
    'returns the browser ticket and its socket path when the input is %o',
    async extra => {
      await expect(
        createCaller({ user }).createTerminal({
          organizationId: ORGANIZATION_ID,
          cloudAgentSessionId,
          ...extra,
        })
      ).resolves.toMatchObject({
        ptyId: 'pty_org_new',
        ticket: 'uts_ticket_fixture',
        wsUrl: `/terminal?cloudAgentSessionId=${cloudAgentSessionId}&ptyId=pty_org_new&ticket=uts_ticket_fixture`,
      });
      expect(mockMintTerminalTicket).toHaveBeenCalledTimes(1);
      expect(mockMintTerminalTicket).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: ORGANIZATION_ID, ptyId: 'pty_org_new' })
      );
    }
  );

  it('creates the PTY without a ticket for a caller that mints its own at UTS', async () => {
    const result = await createCaller({ user }).createTerminal({
      organizationId: ORGANIZATION_ID,
      cloudAgentSessionId,
      mintTicket: false,
    });

    expect(result).toStrictEqual({
      pty: expect.objectContaining({ id: 'pty_org_new' }),
      ptyId: 'pty_org_new',
    });
    expect(mockMintTerminalTicket).not.toHaveBeenCalled();
    expect(mockCloseTerminal).not.toHaveBeenCalled();
    expect(mockCreateTerminal).toHaveBeenCalledWith({
      cloudAgentSessionId,
      cols: undefined,
      rows: undefined,
    });
  });
});

describe('organizationCloudAgentNextRouter.createPreview', () => {
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const user = { id: 'member-user', is_admin: false } as User;
  const previewEntry = {
    url: 'https://worker.example.test/preview/open?ticket=ticket',
    expiresAt: 2_000_000_000,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockIssuePreviewOpen.mockResolvedValue(previewEntry);
  });

  it('issues a preview entry carrying the organization for an owned session', async () => {
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    const caller = createCaller({ user });

    const result = await caller.createPreview({
      organizationId: ORGANIZATION_ID,
      cloudAgentSessionId,
      port: 8000,
    });

    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
      expect.anything(),
      ORGANIZATION_ID,
      user.id,
      cloudAgentSessionId
    );
    expect(mockIssuePreviewOpen).toHaveBeenCalledWith(
      {
        userId: user.id,
        cloudAgentSessionId,
        port: 8000,
        organizationId: ORGANIZATION_ID,
      },
      undefined
    );
    expect(result).toEqual(previewEntry);
  });

  it('issues a worktree entry after verifying ownership in the exact organization', async () => {
    const worktreeId = 'worktree_12345678-1234-4234-9234-123456789abc';
    mockVerifyOrgOwnsPreviewWorktree.mockResolvedValue(true);
    const caller = createCaller({ user });

    await caller.createPreview({
      organizationId: ORGANIZATION_ID,
      worktreeId,
      port: 8000,
    });

    expect(mockVerifyOrgOwnsPreviewWorktree).toHaveBeenCalledWith(
      expect.anything(),
      ORGANIZATION_ID,
      user.id,
      worktreeId
    );
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
    expect(mockIssuePreviewOpen).toHaveBeenCalledWith(
      {
        userId: user.id,
        worktreeId,
        port: 8000,
        organizationId: ORGANIZATION_ID,
      },
      undefined
    );
  });

  it('does not issue an entry for a worktree outside this organization', async () => {
    const worktreeId = 'worktree_12345678-1234-4234-9234-123456789abc';
    mockVerifyOrgOwnsPreviewWorktree.mockResolvedValue(false);
    const caller = createCaller({ user });

    await expect(
      caller.createPreview({ organizationId: ORGANIZATION_ID, worktreeId, port: 8000 })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockIssuePreviewOpen).not.toHaveBeenCalled();
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
  });

  it('passes the requested path to issuePreviewOpen', async () => {
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    const caller = createCaller({ user });

    await caller.createPreview({
      organizationId: ORGANIZATION_ID,
      cloudAgentSessionId,
      port: 8000,
      path: '/docs?page=2',
    });

    expect(mockIssuePreviewOpen).toHaveBeenCalledWith(
      {
        userId: user.id,
        cloudAgentSessionId,
        port: 8000,
        organizationId: ORGANIZATION_ID,
      },
      '/docs?page=2'
    );
  });

  it('does not issue an entry for a session the organization does not own', async () => {
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValue(null);
    const caller = createCaller({ user });

    await expect(
      caller.createPreview({ organizationId: ORGANIZATION_ID, cloudAgentSessionId, port: 8000 })
    ).rejects.toThrow('Organization does not own this session');
    expect(mockIssuePreviewOpen).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range port before ownership or entry issuance', async () => {
    const caller = createCaller({ user });

    await expect(
      caller.createPreview({ organizationId: ORGANIZATION_ID, cloudAgentSessionId, port: 80 })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
    expect(mockIssuePreviewOpen).not.toHaveBeenCalled();
  });
});

describe('organizationCloudAgentNextRouter.getSandboxSelectionOptions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('authorizes membership and forwards the organization with the caller token', async () => {
    const capabilities: SandboxSelectionCapabilities = {
      enabled: true,
      defaultDestination: getSandboxAllocationRequest('aws-ec2-8g'),
      options: [
        { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') },
        {
          allocation: getSandboxAllocationRequest('aws-ec2-8g'),
        },
      ],
    };
    mockGetSandboxSelectionOptions.mockResolvedValueOnce(capabilities);
    const caller = createCaller({ user: { id: 'oauth/member', is_admin: false } as User });

    await expect(
      caller.getSandboxSelectionOptions({ organizationId: ORGANIZATION_ID })
    ).resolves.toEqual(capabilities);
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user: { id: 'oauth/member', is_admin: false } }),
      ORGANIZATION_ID
    );
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
    expect(mockGetSandboxSelectionOptions).toHaveBeenCalledWith({
      kilocodeOrganizationId: ORGANIZATION_ID,
    });
    expect(mockIsFeatureFlagEnabledOrDevelopment).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClientForModel).not.toHaveBeenCalled();
  });

  it.each([false, true])('ignores retired devcontainer context %s', async devcontainer => {
    const capabilities: SandboxSelectionCapabilities = {
      enabled: true,
      defaultDestination: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
      options: [],
    };
    mockGetSandboxSelectionOptions.mockResolvedValueOnce(capabilities);
    const caller = createCaller({ user: { id: 'member', is_admin: false } as User });

    await expect(
      caller.getSandboxSelectionOptions({ organizationId: ORGANIZATION_ID, devcontainer })
    ).resolves.toEqual(capabilities);
    expect(mockGetSandboxSelectionOptions).toHaveBeenCalledWith({
      kilocodeOrganizationId: ORGANIZATION_ID,
    });
  });

  it('forwards the review capability to the Worker', async () => {
    const capabilities: SandboxSelectionCapabilities = {
      enabled: true,
      defaultDestination: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
      options: [],
    };
    mockLoadSandboxCapabilities.mockResolvedValueOnce(capabilities);
    const caller = createCaller({ user: { id: 'oauth/member', is_admin: false } as User });

    await expect(
      caller.getSandboxSelectionOptions({
        organizationId: ORGANIZATION_ID,
        capability: 'review',
      })
    ).resolves.toEqual(capabilities);
    expect(mockLoadSandboxCapabilities).toHaveBeenCalledWith(
      expect.anything(),
      ORGANIZATION_ID,
      undefined,
      'review'
    );
  });

  it('routes a scoped review read through the scoped offers loader, not a general token', async () => {
    const capabilities: SandboxSelectionCapabilities = {
      enabled: true,
      defaultDestination: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
      options: [],
    };
    mockLoadSandboxCapabilities.mockResolvedValueOnce(capabilities);
    const caller = createCaller({
      user: { id: 'oauth/member', is_admin: false } as User,
      headersList: new Headers(),
      scopedUtsBrowserSession: true,
    });

    await expect(
      caller.getSandboxSelectionOptions({
        organizationId: ORGANIZATION_ID,
        repositoryType: 'github',
        capability: 'review',
      })
    ).resolves.toEqual(capabilities);
    expect(mockLoadSandboxCapabilities).toHaveBeenCalledWith(
      expect.objectContaining({ scopedUtsBrowserSession: true }),
      ORGANIZATION_ID,
      'github',
      'review'
    );
    expect(mockCreateControlTokenForRequest).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });

  it('rejects non-members before calling the Worker', async () => {
    mockEnsureOrganizationAccess.mockImplementationOnce(() => {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Membership required' });
    });
    const caller = createCaller({ user: { id: 'non-member', is_admin: false } as User });

    await expect(
      caller.getSandboxSelectionOptions({ organizationId: ORGANIZATION_ID })
    ).rejects.toThrow('Membership required');
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
  });

  it('keeps Worker-disabled selection disabled for administrators', async () => {
    mockGetSandboxSelectionOptions.mockResolvedValueOnce({ enabled: false, options: [] });
    const caller = createCaller({ user: { id: 'admin-member', is_admin: true } as User });

    await expect(
      caller.getSandboxSelectionOptions({ organizationId: ORGANIZATION_ID })
    ).resolves.toEqual({ enabled: false, options: [] });
    expect(mockIsFeatureFlagEnabledOrDevelopment).not.toHaveBeenCalled();
  });

  it('propagates Worker failure without granting a capability', async () => {
    mockGetSandboxSelectionOptions.mockRejectedValueOnce(new Error('Worker unavailable'));
    const caller = createCaller({ user: { id: 'member', is_admin: false } as User });

    await expect(
      caller.getSandboxSelectionOptions({ organizationId: ORGANIZATION_ID })
    ).rejects.toThrow('Worker unavailable');
  });

  it('drops a retired Vercel offer from a Worker deployed before the retirement', async () => {
    const awsSmall = getSandboxAllocationRequest('aws-ec2-4g');
    mockGetSandboxSelectionOptions.mockResolvedValueOnce({
      enabled: true,
      options: [
        {
          allocation: {
            provider: { id: 'vercel', account: 'byoc' },
            instanceType: 'small',
          } as unknown as SelectableSandboxAllocationRequest,
        },
        { allocation: awsSmall },
      ],
    });
    const caller = createCaller({ user: { id: 'member', is_admin: false } as User });

    await expect(
      caller.getSandboxSelectionOptions({ organizationId: ORGANIZATION_ID })
    ).resolves.toEqual({ enabled: true, options: [{ allocation: awsSmall }] });
  });

  it.each([{ provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'medium' }])(
    'rejects a malformed Worker capability response: %j',
    async allocation => {
      mockGetSandboxSelectionOptions.mockResolvedValueOnce({
        enabled: true,
        options: [{ allocation: allocation as SelectableSandboxAllocationRequest }],
      });
      const caller = createCaller({ user: { id: 'member', is_admin: false } as User });

      await expect(
        caller.getSandboxSelectionOptions({ organizationId: ORGANIZATION_ID })
      ).rejects.toThrow('Output validation failed');
    }
  );
});

describe('organizationCloudAgentNextRouter.prepareSession', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrepareSession.mockResolvedValue({
      cloudAgentSessionId: 'agent_123',
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValue({
      isFree: false,
      hasUserByokAvailable: false,
    });
  });

  it('derives browser provenance from the authenticated organization request', async () => {
    const caller = createCaller({
      user: { id: 'organization-browser', is_admin: false } as User,
      headersList: new Headers({ 'x-kilo-client': 'web' }),
    });

    await caller.prepareSession({
      organizationId: ORGANIZATION_ID.toUpperCase(),
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
      autoInitiate: true,
    });

    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        kilocodeOrganizationId: ORGANIZATION_ID,
        createdOnPlatform: 'cloud-agent-web',
        clientProvenance: 'browser',
      })
    );
  });

  it('forwards the selected environment and the choice marker to the worker', async () => {
    const caller = createCaller({
      user: { id: 'user-environment', is_admin: false } as User,
      headersList: new Headers({ 'x-kilo-client': 'web' }),
    });
    const requestedEnvironment = {
      id: '123e4567-e89b-12d3-a456-426614174099',
      repositories: [{ repoFullName: 'acme/api', branch: 'feature/api' }],
    };

    await caller.prepareSession({
      organizationId: ORGANIZATION_ID,
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
      autoInitiate: true,
      requestedEnvironment,
      requireEnvironmentChoice: true,
    });

    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ requestedEnvironment, requireEnvironmentChoice: true })
    );
  });

  it('derives mobile provenance even when organization input attempts to forge browser provenance', async () => {
    const caller = createCaller({
      user: { id: 'organization-mobile', is_admin: false } as User,
      headersList: new Headers({
        'x-kilo-client': 'mobile',
        'x-kilo-app-platform': 'android',
        'x-kilo-app-version': '1.0.0',
      }),
    });

    await caller.prepareSession({
      organizationId: ORGANIZATION_ID,
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
      autoInitiate: true,
      clientProvenance: 'browser',
    } as z.input<typeof organizationPrepareSessionNextSchema>);

    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        kilocodeOrganizationId: ORGANIZATION_ID,
        createdOnPlatform: 'cloud-agent-web',
        clientProvenance: 'mobile',
      })
    );
  });

  const sandboxInput = {
    organizationId: ORGANIZATION_ID,
    prompt: 'Test prompt',
    mode: 'code',
    model: 'kilo/test-model',
    githubRepo: 'acme/repo',
  };

  it('returns a non-retryable HTTP 503 when auto-initiated admission is unconfirmed', async () => {
    const { organizationCloudAgentNextRouter } =
      await import('./organization-cloud-agent-next-router');
    const message = 'Initial session admission could not be confirmed';
    mockPrepareSession.mockRejectedValueOnce(
      new TRPCClientError(message, {
        result: {
          error: {
            code: -32603,
            message,
            data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503, retryable: false },
          },
        },
      })
    );

    const response = await fetchRequestHandler({
      endpoint: '/api/trpc',
      req: new Request('http://localhost/api/trpc/prepareSession', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...sandboxInput, autoInitiate: true }),
      }),
      router: organizationCloudAgentNextRouter,
      createContext: async () => ({ user: { id: 'user-1', is_admin: false } as User }),
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        message,
        data: { code: 'SERVICE_UNAVAILABLE', retryable: false, clientError: { retryable: false } },
      },
    });
    expect(mockPrepareSession).toHaveBeenCalledTimes(1);
    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ autoInitiate: true, kilocodeOrganizationId: ORGANIZATION_ID })
    );
  });

  it('relays a retryable authorization-unavailable prepare failure as an HTTP 503', async () => {
    const { organizationCloudAgentNextRouter } =
      await import('./organization-cloud-agent-next-router');
    const message = 'Authentication unavailable';
    mockPrepareSession.mockRejectedValueOnce(
      new TRPCClientError(message, {
        result: {
          error: { code: -32003, message, data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 } },
        },
      })
    );

    const response = await fetchRequestHandler({
      endpoint: '/api/trpc',
      req: new Request('http://localhost/api/trpc/prepareSession', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...sandboxInput, organizationId: ORGANIZATION_ID }),
      }),
      router: organizationCloudAgentNextRouter,
      createContext: async () => ({ user: { id: 'user-1', is_admin: false } as User }),
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { message, data: { code: 'SERVICE_UNAVAILABLE' } },
    });
  });

  it('forwards the GitHub connection that owns the selected repository', async () => {
    const integrationId = '123e4567-e89b-12d3-a456-426614174030';
    mockResolveGitHubIntegrationIdForRepository.mockResolvedValueOnce(integrationId);
    const caller = createCaller({ user: { id: 'member', is_admin: false } as User });

    await caller.prepareSession({
      organizationId: ORGANIZATION_ID,
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
    });

    expect(mockResolveGitHubIntegrationIdForRepository).toHaveBeenCalledWith(
      { type: 'org', id: ORGANIZATION_ID },
      'acme/repo'
    );
    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ githubRepo: 'acme/repo', githubIntegrationId: integrationId })
    );
  });

  it('keeps an explicitly supplied GitHub connection without resolving another', async () => {
    const supplied = '123e4567-e89b-12d3-a456-426614174031';
    const caller = createCaller({ user: { id: 'member', is_admin: false } as User });

    await caller.prepareSession({
      organizationId: ORGANIZATION_ID,
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
      githubIntegrationId: supplied,
    });

    expect(mockResolveGitHubIntegrationIdForRepository).not.toHaveBeenCalled();
    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ githubIntegrationId: supplied })
    );
  });

  it('sends no GitHub connection when none of them owns the repository', async () => {
    const caller = createCaller({ user: { id: 'member', is_admin: false } as User });

    await caller.prepareSession({
      organizationId: ORGANIZATION_ID,
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
    });

    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.not.objectContaining({ githubIntegrationId: expect.anything() })
    );
  });

  it('passes the rows this dispatch linked to the shared refusal helper', async () => {
    const attachments = {
      path: '12345678-1234-4234-9234-123456789abc',
      files: ['87654321-4321-4321-8321-cba987654321.md'],
    };
    const releaseRefusedSend = jest.mocked(
      jest.requireMock<{
        releaseRefusedSend: (input: unknown) => Promise<void>;
      }>('@/lib/cloud-agent-next/release-refused-send').releaseRefusedSend
    );
    mockPrepareSession.mockRejectedValueOnce(
      new TRPCClientError('refused', {
        result: { error: { code: -32600, message: 'refused', data: { httpStatus: 400 } } },
      })
    );
    const caller = createCaller({ user: { id: 'member', is_admin: false } as User });

    await expect(caller.prepareSession({ ...sandboxInput, attachments })).rejects.toThrow(
      'refused'
    );

    expect(releaseRefusedSend).toHaveBeenCalledWith({
      attachments,
      error: expect.any(TRPCClientError),
      kiloUserId: 'member',
      linkedObjectKeys: ['user-1/cloud-agent/linked/a.md'],
    });
  });

  it('keeps the rows linked for an accepted prepare', async () => {
    const attachments = {
      path: '12345678-1234-4234-9234-123456789abc',
      files: ['87654321-4321-4321-8321-cba987654321.md'],
    };
    const releaseRefusedSend = jest.mocked(
      jest.requireMock<{
        releaseRefusedSend: (input: unknown) => Promise<void>;
      }>('@/lib/cloud-agent-next/release-refused-send').releaseRefusedSend
    );
    const caller = createCaller({ user: { id: 'member', is_admin: false } as User });

    await caller.prepareSession({ ...sandboxInput, attachments });

    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ attachments }));
    expect(releaseRefusedSend).not.toHaveBeenCalled();
  });

  it('does not dispatch a prepare whose link rejects the message', async () => {
    const attachments = {
      path: '12345678-1234-4234-9234-123456789abc',
      files: ['87654321-4321-4321-8321-cba987654321.md'],
    };
    const pendingUploads = jest.requireMock<typeof PendingUploadsModule>(
      '@/lib/r2/cloud-agent-pending-uploads'
    );
    jest
      .mocked(pendingUploads.linkAttachmentsForDispatch)
      .mockRejectedValueOnce(
        new TRPCError({ code: 'BAD_REQUEST', message: 'Attachment upload expired.' })
      );
    const releaseRefusedSend = jest.mocked(
      jest.requireMock<{
        releaseRefusedSend: (input: unknown) => Promise<void>;
      }>('@/lib/cloud-agent-next/release-refused-send').releaseRefusedSend
    );
    const caller = createCaller({ user: { id: 'member', is_admin: false } as User });

    await expect(caller.prepareSession({ ...sandboxInput, attachments })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });

    expect(mockPrepareSession).not.toHaveBeenCalled();
    expect(releaseRefusedSend).not.toHaveBeenCalled();
  });

  describe('GitLab project resolution', () => {
    const gitlabInput = {
      organizationId: ORGANIZATION_ID,
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/test-model',
      gitlabProject: 'acme/repo',
    };

    it('prepares a session for a project the organization connection covers', async () => {
      mockFetchGitLabRepositoriesForOrganization.mockResolvedValue({
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
        integrationInstalled: true,
        syncedAt: null,
        instanceUrl: 'https://gitlab.com',
      });
      mockBuildGitLabCloneUrl.mockReturnValue('https://gitlab.com/acme/repo.git');
      const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

      await caller.prepareSession(gitlabInput);

      expect(mockFetchGitLabRepositoriesForOrganization).toHaveBeenCalledTimes(1);
      expect(mockFetchGitLabRepositoriesForOrganization).toHaveBeenCalledWith(
        ORGANIZATION_ID,
        'member-user',
        false
      );
      expect(mockGetGitLabInstanceUrlForOrganization).not.toHaveBeenCalled();
      expect(mockBuildGitLabCloneUrl).toHaveBeenCalledWith('acme/repo', 'https://gitlab.com');
      expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          gitUrl: 'https://gitlab.com/acme/repo.git',
          platform: 'gitlab',
          kilocodeOrganizationId: ORGANIZATION_ID,
        })
      );
    });
    it("prepares a session using the organization's GitLab instance", async () => {
      mockFetchGitLabRepositoriesForOrganization.mockResolvedValue({
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
        integrationInstalled: true,
        syncedAt: null,
        instanceUrl: 'https://gitlab.example.test',
      });
      mockBuildGitLabCloneUrl.mockReturnValue('https://gitlab.example.test/acme/repo.git');
      const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

      await caller.prepareSession(gitlabInput);

      expect(mockFetchGitLabRepositoriesForOrganization).toHaveBeenCalledWith(
        ORGANIZATION_ID,
        'member-user',
        false
      );
      expect(mockGetGitLabInstanceUrlForOrganization).not.toHaveBeenCalled();
      expect(mockBuildGitLabCloneUrl).toHaveBeenCalledWith(
        'acme/repo',
        'https://gitlab.example.test'
      );
      expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          gitUrl: 'https://gitlab.example.test/acme/repo.git',
          platform: 'gitlab',
          kilocodeOrganizationId: ORGANIZATION_ID,
        })
      );
    });

    it('refuses a project the connection does not cover and prepares no session', async () => {
      mockFetchGitLabRepositoriesForOrganization.mockResolvedValue({
        repositories: [{ id: 2, name: 'other', fullName: 'acme/other', private: false }],
        integrationInstalled: true,
        syncedAt: null,
      });
      const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

      await expect(caller.prepareSession(gitlabInput)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });

      expect(mockGetGitLabInstanceUrlForOrganization).not.toHaveBeenCalled();
      expect(mockBuildGitLabCloneUrl).not.toHaveBeenCalled();
      expect(mockPrepareSession).not.toHaveBeenCalled();
    });

    it('refuses a clone when the connected GitLab instance differs from the source', async () => {
      mockFetchGitLabRepositoriesForOrganization.mockResolvedValue({
        repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
        integrationInstalled: true,
        syncedAt: null,
        instanceUrl: 'https://gitlab.example.test',
      });
      const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

      await expect(
        caller.prepareSession({
          ...gitlabInput,
          prompt: undefined,
          cloneFromKiloSessionId: 'ses_12345678901234567890123456',
          autoInitiate: true,
          operationKey: '12345678-1234-4234-9234-123456789abc',
          expectedGitLabInstanceUrl: 'https://gitlab.com',
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

      expect(mockGetGitLabInstanceUrlForOrganization).not.toHaveBeenCalled();
      expect(mockBuildGitLabCloneUrl).not.toHaveBeenCalled();
      expect(mockPrepareSession).not.toHaveBeenCalled();
    });

    it('answers a retry message for a rate-limited project lookup', async () => {
      mockFetchGitLabRepositoriesForOrganization.mockRejectedValue(
        new GitLabRepositoriesFetchError({ kind: 'gitlab_status', gitlabStatus: 429 })
      );
      const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

      await expect(caller.prepareSession(gitlabInput)).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: expect.stringContaining('Try again'),
      });

      // The procedure answer is the one report; the router no longer captures
      // the inner error as well.
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(mockGetGitLabInstanceUrlForOrganization).not.toHaveBeenCalled();
      expect(mockBuildGitLabCloneUrl).not.toHaveBeenCalled();
      expect(mockPrepareSession).not.toHaveBeenCalled();
    });

    it('keeps the connection guidance and a name-only cause for an unexpected failure', async () => {
      mockFetchGitLabRepositoriesForOrganization.mockRejectedValue(
        new Error('unable to verify the first certificate: CN=private-ca.example.test')
      );
      const caller = createCaller({ user: { id: 'member-user', is_admin: false } as User });

      const error = await caller.prepareSession(gitlabInput).catch((caught: unknown) => caught);

      expect(error).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: expect.stringContaining('Check this organization'),
      });
      expect((error as Error).cause).toMatchObject({
        message: 'GitLab project validation failed with Error',
      });
      expect(JSON.stringify(error)).not.toContain('private-ca.example.test');
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(mockGetGitLabInstanceUrlForOrganization).not.toHaveBeenCalled();
      expect(mockBuildGitLabCloneUrl).not.toHaveBeenCalled();
      expect(mockPrepareSession).not.toHaveBeenCalled();
    });
  });

  it.each([
    { egressAudit: false },
    { egressAudit: true },
    { egressMode: 'unrestricted' as const, egressAudit: false },
    { egressMode: 'unrestricted' as const, egressAudit: true },
    { egressMode: 'allowlist' as const, egressAudit: true },
  ])('forwards organization prepare audit settings: %j', async policy => {
    const caller = createCaller({ user: { id: 'member', is_admin: false } as User });
    await caller.prepareSession({ ...sandboxInput, ...policy });
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user: { id: 'member', is_admin: false } }),
      ORGANIZATION_ID
    );
    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ ...policy, kilocodeOrganizationId: ORGANIZATION_ID })
    );
  });

  it.each(SELECTABLE_SANDBOX_ALLOCATIONS)(
    'forwards the normalized legacy organization sandbox preset %s',
    async sandboxAllocation => {
      const caller = createCaller({ user: { id: 'member', is_admin: false } as User });

      await caller.prepareSession({ ...sandboxInput, sandboxAllocation });

      expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
        expect.objectContaining({ user: { id: 'member', is_admin: false } }),
        ORGANIZATION_ID
      );
      expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          sandboxAllocation: getSandboxAllocationRequest(sandboxAllocation),
          kilocodeOrganizationId: ORGANIZATION_ID,
        })
      );
    }
  );

  it.each([
    ...SELECTABLE_SANDBOX_ALLOCATIONS.map(allocation => getSandboxAllocationRequest(allocation)),
  ] satisfies SelectableSandboxAllocationRequest[])(
    'forwards a structured sandbox destination without changing its account: %j',
    async sandboxAllocation => {
      const caller = createCaller({ user: { id: 'member', is_admin: false } as User });

      await caller.prepareSession({ ...sandboxInput, sandboxAllocation });

      expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ sandboxAllocation, kilocodeOrganizationId: ORGANIZATION_ID })
      );
      expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
    }
  );

  it('forwards the first-chat operation and attachments with the preset and server provenance', async () => {
    const caller = createCaller({
      user: { id: 'organization-browser', is_admin: false } as User,
      headersList: new Headers({ 'x-kilo-client': 'web' }),
    });
    const input = {
      ...sandboxInput,
      sandboxAllocation: getSandboxAllocationRequest('aws-ec2-4g'),
      operationKey: '12345678-1234-4234-9234-123456789abc',
      initialMessageId: 'msg_123456789abc123456789ABCDE',
      autoInitiate: true,
      attachments: {
        path: '12345678-1234-4234-9234-123456789abc',
        files: ['87654321-4321-4321-8321-cba987654321.md'],
      },
    };

    await caller.prepareSession(input);

    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        operationKey: input.operationKey,
        initialMessageId: input.initialMessageId,
        autoInitiate: true,
        attachments: input.attachments,
        sandboxAllocation: input.sandboxAllocation,
        kilocodeOrganizationId: ORGANIZATION_ID,
        clientProvenance: 'browser',
      })
    );
  });

  it('keeps Default omitted and independent of the capability query', async () => {
    const caller = createCaller({ user: { id: 'member', is_admin: false } as User });

    await caller.prepareSession(sandboxInput);

    expect(mockPrepareSession).toHaveBeenCalledTimes(1);
    expect(mockPrepareSession.mock.calls[0][0]).not.toHaveProperty('sandboxAllocation');
    expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
  });

  it('rejects an invalid preset before calling the Worker', async () => {
    const caller = createCaller({ user: { id: 'member', is_admin: false } as User });

    await expect(
      caller.prepareSession({
        ...sandboxInput,
        sandboxAllocation: 'vercel-medium' as SelectableSandboxAllocation,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockPrepareSession).not.toHaveBeenCalled();
    expect(mockComputeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();
  });

  it('rejects explicit presets with dev containers before calling the Worker', async () => {
    const caller = createCaller({ user: { id: 'member', is_admin: false } as User });

    await expect(
      caller.prepareSession({
        ...sandboxInput,
        sandboxAllocation: 'cloudflare-containers-standard-3',
        devcontainer: true,
      })
    ).rejects.toThrow('Sandbox selection is not available with dev containers');
    expect(mockPrepareSession).not.toHaveBeenCalled();
    expect(mockIsFeatureFlagEnabledOrDevelopment).not.toHaveBeenCalled();
  });

  it('rejects devcontainer sessions when the feature flag is disabled', async () => {
    mockIsFeatureFlagEnabledOrDevelopment.mockResolvedValue(false);
    const caller = createCaller({
      user: { id: 'user-1', is_admin: true } as User,
    });

    await expect(
      caller.prepareSession({
        organizationId: ORGANIZATION_ID,
        prompt: 'Test prompt',
        mode: 'code',
        model: 'kilo/test-model',
        githubRepo: 'acme/repo',
        autoInitiate: true,
        devcontainer: true,
      })
    ).rejects.toThrow('Devcontainer support has been retired');
    expect(mockIsFeatureFlagEnabledOrDevelopment).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });

  it('forwards stable Bitbucket identity for organization sessions', async () => {
    mockIsFeatureFlagEnabledOrDevelopment.mockResolvedValue(true);
    const caller = createCaller({ user: { id: 'user-2', is_admin: false } as User });

    await caller.prepareSession({
      organizationId: ORGANIZATION_ID,
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/test-model',
      bitbucketRepo: {
        fullName: 'acme/repo',
        workspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
        repositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
      },
      autoInitiate: true,
      devcontainer: false,
    });

    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        gitUrl: 'https://bitbucket.org/acme/repo.git',
        platform: 'bitbucket',
        bitbucketWorkspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
        bitbucketRepositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
        kilocodeOrganizationId: ORGANIZATION_ID,
      })
    );
    expect(mockPrepareSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ bitbucketRepo: expect.anything() })
    );
  });

  it('rejects retired devcontainer sessions even when the feature flag is enabled', async () => {
    mockIsFeatureFlagEnabledOrDevelopment.mockResolvedValue(true);
    const caller = createCaller({
      user: { id: 'user-2', is_admin: false } as User,
    });

    await expect(
      caller.prepareSession({
        organizationId: ORGANIZATION_ID,
        prompt: 'Test prompt',
        mode: 'code',
        model: 'kilo/test-model',
        githubRepo: 'acme/repo',
        autoInitiate: true,
        devcontainer: true,
      })
    ).rejects.toThrow('Devcontainer support has been retired');
    expect(mockIsFeatureFlagEnabledOrDevelopment).not.toHaveBeenCalled();
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('routes free models through the skipped-balance client so the worker skips the balance minimum', async () => {
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValueOnce({
      isFree: true,
      hasUserByokAvailable: false,
    });
    const caller = createCaller({ user: { id: 'user-free', is_admin: false } as User });

    await caller.prepareSession({
      organizationId: ORGANIZATION_ID,
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
      autoInitiate: true,
      devcontainer: false,
    });

    expect(mockComputeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'kilo/test-model',
        organizationId: ORGANIZATION_ID,
      })
    );
    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
      isFree: true,
      hasUserByokAvailable: false,
    });
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });

  it('routes BYOK-capable paid models through the skipped-balance client so the worker skips the balance minimum', async () => {
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValueOnce({
      isFree: false,
      hasUserByokAvailable: true,
    });
    const caller = createCaller({ user: { id: 'user-byok', is_admin: false } as User });

    await caller.prepareSession({
      organizationId: ORGANIZATION_ID,
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/paid-byok-model',
      githubRepo: 'acme/repo',
      autoInitiate: true,
      devcontainer: false,
    });

    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
      isFree: false,
      hasUserByokAvailable: true,
    });
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });

  it('routes paid models the org has no BYOK key for through the model-aware helper with a paid eligibility', async () => {
    const caller = createCaller({ user: { id: 'user-paid', is_admin: false } as User });

    await caller.prepareSession({
      organizationId: ORGANIZATION_ID,
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/paid-model',
      githubRepo: 'acme/repo',
      autoInitiate: true,
      devcontainer: false,
    });

    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
      isFree: false,
      hasUserByokAvailable: false,
    });
  });

  it('forwards cloneFromKiloSessionId to the Worker', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });
    const cloneFromKiloSessionId = 'ses_12345678901234567890123456';

    await caller.prepareSession({
      organizationId: ORGANIZATION_ID,
      cloneFromKiloSessionId,
      autoInitiate: true,
      operationKey: '12345678-1234-4234-9234-123456789abc',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
      devcontainer: false,
    });

    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ cloneFromKiloSessionId })
    );
  });
});

describe('organizationCloudAgentNextRouter Worker error codes', () => {
  const procedures = ['prepareSession', 'initiateFromPreparedSession', 'sendMessage'] as const;

  function workerError(code: string, httpStatus: number, message: string) {
    return new TRPCClientError(message, {
      result: { error: { code: -32000, message, data: { code, httpStatus } } },
    });
  }

  async function callWithWorkerError(
    procedure: (typeof procedures)[number],
    error: Error
  ): Promise<unknown> {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });
    switch (procedure) {
      case 'prepareSession':
        mockPrepareSession.mockRejectedValueOnce(error);
        return caller.prepareSession({
          organizationId: ORGANIZATION_ID,
          prompt: 'Test prompt',
          mode: 'code',
          model: 'kilo/test-model',
          githubRepo: 'acme/repo',
          autoInitiate: true,
        });
      case 'initiateFromPreparedSession':
        mockInitiateFromPreparedSession.mockRejectedValueOnce(error);
        return caller.initiateFromPreparedSession({
          organizationId: ORGANIZATION_ID,
          cloudAgentSessionId: 'agent_123',
        });
      case 'sendMessage':
        mockSendMessage.mockRejectedValueOnce(error);
        return caller.sendMessage({
          organizationId: ORGANIZATION_ID,
          cloudAgentSessionId: 'agent_123',
          messageId: SEND_MESSAGE_ID,
          payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'kilo/test-model' },
        });
    }
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValue({
      isFree: false,
      hasUserByokAvailable: false,
    });
  });

  it('preserves the prepared message-result 503 without retrying initiation', async () => {
    const message = 'Message result is temporarily unavailable';
    const error = workerError('SERVICE_UNAVAILABLE', 503, message);
    const thrown = await callWithWorkerError('initiateFromPreparedSession', error).catch(
      (e: unknown) => e
    );
    expect(thrown).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message });
    expect(getHTTPStatusCodeFromError(thrown as TRPCError)).toBe(503);
    expect(mockInitiateFromPreparedSession).toHaveBeenCalledTimes(1);
  });

  it.each(['prepareSession', 'initiateFromPreparedSession'] as const)(
    'passes the client retryable credential answer through %s',
    async procedure => {
      const error = new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Cloud Agent is temporarily unavailable. Try again.',
      });

      const thrown = await callWithWorkerError(procedure, error).catch((e: unknown) => e);

      expect(thrown).toBe(error);
    }
  );

  describe.each(procedures)('%s', procedure => {
    it.each([
      ['BAD_REQUEST', 400, 'Session sandbox cleanup is scheduled'],
      ['NOT_FOUND', 404, 'Session not found'],
      ['CONFLICT', 409, 'creation_in_progress'],
    ])('keeps Worker %s as HTTP %i', async (code, httpStatus, message) => {
      const error = workerError(code, httpStatus, message);

      const thrown = await callWithWorkerError(procedure, error).catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(TRPCError);
      expect(thrown).toMatchObject({ code, message, cause: error });
      expect(getHTTPStatusCodeFromError(thrown as TRPCError)).toBe(httpStatus);
    });

    it('keeps a Worker INTERNAL_SERVER_ERROR as HTTP 500', async () => {
      const error = workerError('INTERNAL_SERVER_ERROR', 500, 'Worker failed');

      const thrown = await callWithWorkerError(procedure, error).catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(TRPCError);
      expect(thrown).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', cause: error });
      expect(getHTTPStatusCodeFromError(thrown as TRPCError)).toBe(500);
    });
  });
});

describe('organizationCloudAgentNextRouter.createWorktreeChat', () => {
  const uuid = '12345678-1234-4234-9234-123456789abc';
  const sourceKiloSessionId = 'ses_12345678901234567890123456';
  const result = {
    kiloSessionId: 'ses_abcdefghijklmnopqrstuvwxyz',
    cloudAgentSessionId: `workspace_${uuid}` as const,
    worktreeId: `worktree_${uuid}` as const,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockEnsureMemberOrganizationAccess.mockResolvedValue('member');
    mockCreateWorktreeChat.mockResolvedValue(result);
  });

  it('requires a real membership and forwards the exact organization and authenticated owner', async () => {
    const user = { id: 'organization-owner', is_admin: false } as User;
    const headersList = new Headers({ 'x-kilo-client': 'web' });
    const caller = createCaller({ user, headersList });

    await expect(
      caller.createWorktreeChat({
        organizationId: ORGANIZATION_ID,
        sourceKiloSessionId,
        operationKey: uuid,
      })
    ).resolves.toEqual(result);

    expect(mockEnsureMemberOrganizationAccess).toHaveBeenCalledWith(user, ORGANIZATION_ID);
    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(mockRequireActiveSubscription).toHaveBeenCalledTimes(1);
    expect(mockCreateWorktreeChat).toHaveBeenCalledWith({
      user,
      headersList,
      sourceKiloSessionId,
      operationKey: uuid,
      organizationId: ORGANIZATION_ID,
      browser: {
        scopedUtsBrowserSession: undefined,
        webSessionId: undefined,
        utsBrowserSession: undefined,
      },
    });
    expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
    expect(mockIsFeatureFlagEnabledOrDevelopment).not.toHaveBeenCalled();
  });

  it('refuses a platform admin without a membership before creating the chat', async () => {
    mockEnsureMemberOrganizationAccess.mockRejectedValueOnce(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      })
    );
    const caller = createCaller({ user: { id: 'staff', is_admin: true } as User });

    await expect(
      caller.createWorktreeChat({
        organizationId: ORGANIZATION_ID,
        sourceKiloSessionId,
        operationKey: uuid,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(mockCreateWorktreeChat).not.toHaveBeenCalled();
  });

  it.each([
    ...SELECTABLE_SANDBOX_ALLOCATIONS,
    ...SELECTABLE_SANDBOX_ALLOCATIONS.map(allocation => getSandboxAllocationRequest(allocation)),
    { provider: { id: 'vercel', account: 'byoc' }, instanceType: 'small' },
    { provider: { id: 'vercel', account: 'byoc' }, instanceType: 'large' },
  ])(
    'rejects a sibling chat sandbox override %j before invoking the operation',
    async sandboxAllocation => {
      const caller = createCaller({ user: { id: 'organization-owner', is_admin: false } as User });
      const input = {
        organizationId: ORGANIZATION_ID,
        sourceKiloSessionId,
        operationKey: uuid,
        sandboxAllocation,
      };

      await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockCreateWorktreeChat).not.toHaveBeenCalled();
    }
  );

  it('rejects a revoked organization member before resolving the source session', async () => {
    mockEnsureMemberOrganizationAccess.mockRejectedValueOnce(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      })
    );
    const caller = createCaller({ user: { id: 'revoked-member', is_admin: false } as User });

    await expect(
      caller.createWorktreeChat({
        organizationId: ORGANIZATION_ID,
        sourceKiloSessionId,
        operationKey: uuid,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect(mockEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'revoked-member' }),
      ORGANIZATION_ID
    );
    expect(mockEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(mockRequireActiveSubscription).not.toHaveBeenCalled();
    expect(mockCreateWorktreeChat).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });

  it('rejects untrusted provenance and organization identifiers before invoking the operation', async () => {
    const caller = createCaller({ user: { id: 'organization-owner', is_admin: false } as User });

    for (const input of [
      { organizationId: 'invalid-organization', sourceKiloSessionId, operationKey: uuid },
      {
        organizationId: ORGANIZATION_ID,
        sourceKiloSessionId,
        operationKey: uuid,
        clientProvenance: 'browser',
      },
    ]) {
      await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }

    expect(mockCreateWorktreeChat).not.toHaveBeenCalled();
  });
});

describe('organizationCloudAgentNextRouter Bitbucket repository listing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockEnsureOrganizationAccess.mockResolvedValue('member');
    mockOrderRepositoriesByUsage.mockImplementation(async ({ repositories }) => repositories);
  });

  it('forwards exact organization ownership without forcing provider refresh by default', async () => {
    const result = {
      status: 'available' as const,
      repositories: [],
      syncedAt: '2026-06-23T08:00:00.000Z',
    };
    mockFetchBitbucketRepositoriesForOrganization.mockResolvedValue(result);
    const caller = createCaller({ user: { id: 'member-1', is_admin: false } as User });

    await expect(
      caller.listBitbucketRepositories({
        organizationId: ORGANIZATION_ID,
      })
    ).resolves.toEqual(result);
    expect(mockFetchBitbucketRepositoriesForOrganization).toHaveBeenCalledWith(
      ORGANIZATION_ID,
      'member-1',
      false
    );
    expect(mockOrderRepositoriesByUsage).toHaveBeenCalledWith({
      userId: 'member-1',
      organizationId: ORGANIZATION_ID,
      platform: 'bitbucket',
      repositories: [],
    });
  });

  it('forwards request headers when ranking Bitbucket repositories', async () => {
    const result = {
      status: 'available' as const,
      repositories: [],
      syncedAt: '2026-06-23T08:00:00.000Z',
    };
    mockFetchBitbucketRepositoriesForOrganization.mockResolvedValue(result);
    const headersList = new Headers({ 'x-request-id': 'request-1' });
    const caller = createCaller({
      user: { id: 'member-1', is_admin: false } as User,
      headersList,
    });

    await caller.listBitbucketRepositories({ organizationId: ORGANIZATION_ID });

    expect(mockOrderRepositoriesByUsage).toHaveBeenCalledWith({
      userId: 'member-1',
      organizationId: ORGANIZATION_ID,
      platform: 'bitbucket',
      repositories: [],
      headersList,
    });
  });

  it('lets organization members force-refresh Bitbucket repositories through listing', async () => {
    const result = {
      status: 'available' as const,
      repositories: [],
      syncedAt: '2026-06-23T08:00:00.000Z',
    };
    mockFetchBitbucketRepositoriesForOrganization.mockResolvedValue(result);
    const caller = createCaller({ user: { id: 'member-1', is_admin: false } as User });

    await expect(
      caller.listBitbucketRepositories({
        organizationId: ORGANIZATION_ID,
        forceRefresh: true,
      })
    ).resolves.toEqual(result);
    expect(mockFetchBitbucketRepositoriesForOrganization).toHaveBeenCalledWith(
      ORGANIZATION_ID,
      'member-1',
      true
    );
  });

  it('propagates temporary cache initialization failure distinctly', async () => {
    const result = { status: 'temporarily_unavailable' as const };
    mockFetchBitbucketRepositoriesForOrganization.mockResolvedValue(result);
    const caller = createCaller({ user: { id: 'member-1', is_admin: false } as User });

    await expect(
      caller.listBitbucketRepositories({
        organizationId: ORGANIZATION_ID,
      })
    ).resolves.toEqual(result);
    expect(mockOrderRepositoriesByUsage).not.toHaveBeenCalled();
  });

  it('keeps non-available Bitbucket results exact without ranking', async () => {
    const result = { status: 'not_connected' as const };
    mockFetchBitbucketRepositoriesForOrganization.mockResolvedValue(result);
    const caller = createCaller({ user: { id: 'member-1', is_admin: false } as User });

    await expect(
      caller.listBitbucketRepositories({
        organizationId: ORGANIZATION_ID,
      })
    ).resolves.toEqual(result);
    expect(mockOrderRepositoriesByUsage).not.toHaveBeenCalled();
  });
});

describe('organizationCloudAgentNextRouter.listPreviewServices', () => {
  const organizationId = '9a283301-b75d-4375-a1ba-e319a02e18b7';
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const worktreeId = 'worktree_12345678-1234-4234-9234-123456789abc';
  const user = { id: 'oauth/preview-org-owner', is_admin: false } as User;

  beforeEach(() => {
    jest.clearAllMocks();
    mockListPreviewServices.mockReset();
    mockVerifyOrgOwnsPreviewWorktree.mockReset();
    mockEnsureOrganizationAccess.mockReset().mockResolvedValue('member');
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockReset().mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
  });

  it('checks worktree ownership in the organization and forwards its scope', async () => {
    mockVerifyOrgOwnsPreviewWorktree.mockResolvedValue(true);
    mockListPreviewServices.mockResolvedValue({ services: [], status: 'running' });
    const caller = createCaller({ user });
    await expect(caller.listPreviewServices({ organizationId, worktreeId })).resolves.toEqual({
      services: [],
      status: 'running',
    });
    expect(mockVerifyOrgOwnsPreviewWorktree).toHaveBeenCalledWith(
      expect.anything(),
      organizationId,
      user.id,
      worktreeId
    );
    expect(mockListPreviewServices).toHaveBeenCalledWith({ worktreeId, organizationId });
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
  });

  it('refuses worktree discovery outside the organization', async () => {
    mockVerifyOrgOwnsPreviewWorktree.mockResolvedValue(false);
    const caller = createCaller({ user });
    await expect(caller.listPreviewServices({ organizationId, worktreeId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockListPreviewServices).not.toHaveBeenCalled();
    expect(mockCreateControlTokenForRequest).not.toHaveBeenCalled();
  });

  it('checks organization ownership, uses the org control token, and forwards the session id', async () => {
    mockListPreviewServices.mockResolvedValue({
      services: [{ port: 3001, name: 'Next.js', description: 'web' }],
      status: 'running',
    });
    const caller = createCaller({ user });

    await expect(
      caller.listPreviewServices({ organizationId, cloudAgentSessionId })
    ).resolves.toEqual({
      services: [{ port: 3001, name: 'Next.js', description: 'web' }],
      status: 'running',
    });

    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      organizationId
    );
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
      expect.anything(),
      organizationId,
      user.id,
      cloudAgentSessionId
    );
    expect(mockCreateControlTokenForRequest).toHaveBeenCalledWith(
      user,
      'cloud-agent-next',
      expect.objectContaining({ organizationId, tokenSource: 'cloud-agent' })
    );
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
    expect(mockListPreviewServices).toHaveBeenCalledWith({ cloudAgentSessionId });
  });

  it('refuses a session the organization does not own before the Worker call', async () => {
    mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockResolvedValue(null);
    const caller = createCaller({ user });

    await expect(
      caller.listPreviewServices({ organizationId, cloudAgentSessionId })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    expect(mockListPreviewServices).not.toHaveBeenCalled();
  });

  it('propagates a Worker discovery failure', async () => {
    mockListPreviewServices.mockRejectedValue(new Error('scan transport failed'));
    const caller = createCaller({ user });

    await expect(
      caller.listPreviewServices({ organizationId, cloudAgentSessionId })
    ).rejects.toThrow('scan transport failed');
  });

  it('rejects a non-workspace session id at the input boundary', async () => {
    const caller = createCaller({ user });

    await expect(
      caller.listPreviewServices({
        organizationId,
        cloudAgentSessionId: 'agent_12345678-1234-4234-9234-123456789abc' as `workspace_${string}`,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
  });
});

describe('organizationCloudAgentNextRouter.deleteWorkspaceArtifact', () => {
  const user = { id: 'oauth/org-artifact-owner', is_admin: false } as User;
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const relativePath = 'reports/summary.md';
  const expectedHash = 'a'.repeat(64);
  const input = {
    organizationId: ORGANIZATION_ID,
    cloudAgentSessionId,
    relativePath,
    expectedHash,
  };

  beforeEach(() => {
    mockVerifyOrgOwnsSessionV2ByCloudAgentId
      .mockReset()
      .mockResolvedValue({ kiloSessionId: 'ses_12345678901234567890123456' });
    mockDeleteWorkspaceArtifact.mockReset().mockResolvedValue({ status: 'deleted', revision: 7 });
  });

  it('forwards only the Worker artifact fields without requiring a subscription', async () => {
    await expect(createCaller({ user }).deleteWorkspaceArtifact(input)).resolves.toEqual({
      status: 'deleted',
      revision: 7,
    });

    expect(mockDeleteWorkspaceArtifact).toHaveBeenCalledWith({
      cloudAgentSessionId,
      relativePath,
      expectedHash,
    });
    expect(mockRequireActiveSubscription).not.toHaveBeenCalled();
  });

  it('refuses an invalid path with BAD_REQUEST and counts the bounded reason', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(
        createCaller({ user }).deleteWorkspaceArtifact({ ...input, relativePath: 'reports/../x' })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
      expect(mockDeleteWorkspaceArtifact).not.toHaveBeenCalled();

      const counted = log.mock.calls
        .map(([line]) => String(line))
        .filter(line => line.includes(ARTIFACT_PATH_REFUSED_EVENT));
      expect(counted).toHaveLength(1);
      expect(JSON.parse(String(counted[0]))).toEqual({
        type: ARTIFACT_PATH_REFUSED_EVENT,
        reason: 'invalid_segment',
      });
    } finally {
      log.mockRestore();
    }
  });
});

describe('organizationCloudAgentNextRouter hosted workspace procedures', () => {
  const user = { id: 'oauth/org-hosted-owner', is_admin: false } as User;
  const workspaceId = 'worktree_00000000-0000-4000-8000-000000000003' as const;
  const notCapturedChanges = {
    status: 'not_captured' as const,
    workspaceId,
    revision: null,
    capturedAt: null,
    truncated: false,
    comparisons: null,
  };
  const notGithubPullRequest = {
    status: 'not_github' as const,
    workspaceId,
    reason: null,
    pullRequest: null,
    truncated: false,
    files: [],
  };
  const hostedStatus = {
    workspaceId,
    userId: user.id,
    organizationId: ORGANIZATION_ID,
    deletionState: 'active' as const,
    observedAt: 1,
    compute: {
      status: 'unknown' as const,
      detailCode: 'status_unavailable' as const,
      provider: 'Unknown' as const,
      observedAt: 1,
      estimatedSleepAt: null,
    },
    activity: { activeSessionCount: 0, hasActiveTurn: false },
    wakeOnInput: { available: true, blockedReason: null },
    billing: {
      payer: null,
      actor: null,
      onBehalfOf: null,
      sku: null,
      blocked: null,
      enforcementRequested: false,
      intervalStartedAt: null,
      rate: null,
    },
    deletion: {
      started: false,
      completed: false,
      startedAt: null,
      phase: 'not_started' as const,
      sessionCount: 0,
      runtimeLocationCount: 0,
      completedRuntimeLocationCount: 0,
      remainingRuntimeLocationCount: 0,
      deletedSessionIds: [],
    },
  };

  function workerError(code: string, httpStatus: number, message: string) {
    return new TRPCClientError(message, {
      result: { error: { message, code: -32603, data: { code, httpStatus } } },
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockEnsureOrganizationAccess.mockReset().mockResolvedValue('member');
    mockRequireActiveSubscription.mockReset();
    mockCreateControlTokenForRequest.mockReset().mockResolvedValue({ token: 'org-token' });
    mockListHostedWorkspaces.mockReset().mockResolvedValue({ items: [], nextCursor: null });
    mockListHostedWorkspaceRepositories.mockReset().mockResolvedValue({
      hostedAdditionalRepositoriesVersion: 1,
      repositories: [],
    });
    mockGetHostedWorkspace.mockReset().mockResolvedValue(null);
    mockGetHostedWorkspaceStatus.mockReset().mockResolvedValue(hostedStatus);
    mockGetHostedWorkspaceChanges.mockReset().mockResolvedValue(notCapturedChanges);
    mockRefreshHostedWorkspaceChanges.mockReset().mockResolvedValue({
      status: 'failed',
      changes: notCapturedChanges,
    });
    mockGetHostedWorkspaceChangeFile.mockReset().mockResolvedValue({
      status: 'not_captured',
      file: null,
      capturedAt: null,
      comparison: null,
      currentRevision: null,
    });
    mockGetHostedWorkspacePullRequest.mockReset().mockResolvedValue(notGithubPullRequest);
    mockRefreshHostedWorkspacePullRequest.mockReset().mockResolvedValue({
      workspaceId,
      pullRequest: null,
      refresh: { status: 'no_pr', retryAt: null },
    });
    mockGetHostedWorkspacePullRequestFile.mockReset().mockResolvedValue({
      status: 'not_linked',
      path: 'src/index.ts',
      reason: null,
      omissionReason: null,
      headSha: null,
      patch: null,
    });
    mockListHostedSessions.mockReset().mockResolvedValue({ items: [], nextCursor: null });
  });

  it('lists hosted workspaces for the organization with an org-bound control token', async () => {
    const caller = createCaller({ user });

    await expect(
      caller.listHostedWorkspaces({ organizationId: ORGANIZATION_ID, limit: 25 })
    ).resolves.toEqual({ items: [], nextCursor: null });
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      ORGANIZATION_ID
    );
    expect(mockCreateControlTokenForRequest).toHaveBeenCalledWith(
      user,
      'cloud-agent-next',
      expect.objectContaining({ organizationId: ORGANIZATION_ID })
    );
    expect(mockListHostedWorkspaces).toHaveBeenCalledWith({ limit: 25, sessionLimit: 10 });
  });

  it('mints an organization-bound token and forwards only paging fields when listing hosted sessions', async () => {
    const kiloSessionId = 'ses_000000000000ABCDEFGHIJKLMN';
    const cursor = encodeCloudAgentRootSessionsCursor({
      updatedAt: '2026-01-02T03:04:05.000Z',
      sessionId: kiloSessionId,
    });
    const page = {
      items: [
        {
          kiloSessionId,
          cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
          workspaceId,
          userId: user.id,
          organizationId: ORGANIZATION_ID,
          title: 'Hosted session',
          gitUrl: null,
          gitBranch: null,
          profileId: null,
          createdOnPlatform: 'web',
          created: 1,
          updated: 2,
        },
      ],
      nextCursor: cursor,
    };
    mockListHostedSessions.mockResolvedValueOnce(page);

    await expect(
      createCaller({ user }).listHostedSessions({ organizationId: ORGANIZATION_ID })
    ).resolves.toEqual(page);
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      ORGANIZATION_ID
    );
    expect(mockCreateControlTokenForRequest).toHaveBeenCalledWith(
      user,
      'cloud-agent-next',
      expect.objectContaining({ organizationId: ORGANIZATION_ID })
    );
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('org-token');
    expect(mockListHostedSessions).toHaveBeenCalledWith({ limit: 100 });

    mockListHostedSessions.mockClear();
    mockListHostedSessions.mockResolvedValueOnce(page);
    await expect(
      createCaller({ user }).listHostedSessions({
        organizationId: ORGANIZATION_ID,
        limit: 25,
        cursor,
      })
    ).resolves.toEqual(page);
    expect(mockListHostedSessions).toHaveBeenCalledWith({ limit: 25, cursor });
  });

  it('denies organization hosted session listing before minting a token or calling the Worker', async () => {
    mockEnsureOrganizationAccess.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Organization membership required' })
    );

    await expect(
      createCaller({ user }).listHostedSessions({ organizationId: ORGANIZATION_ID })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockEnsureOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ user }),
      ORGANIZATION_ID
    );
    expect(mockCreateControlTokenForRequest).not.toHaveBeenCalled();
    expect(mockListHostedSessions).not.toHaveBeenCalled();
  });

  it('lists organization hosted workspace repositories with organizationId', async () => {
    const input = {
      organizationId: ORGANIZATION_ID,
      integrationId: '00000000-0000-4000-8000-000000000001',
      primaryRepo: 'Kilo-Org/cloud',
      page: 2,
    };
    mockListHostedWorkspaceRepositories.mockResolvedValue({
      hostedAdditionalRepositoriesVersion: 1,
      repositories: [{ id: 1, fullName: 'Kilo-Org/cloud', private: true }],
      nextPage: 3,
    });

    await expect(createCaller({ user }).listHostedWorkspaceRepositories(input)).resolves.toEqual({
      hostedAdditionalRepositoriesVersion: 1,
      repositories: [{ id: 1, fullName: 'Kilo-Org/cloud', private: true }],
      nextPage: 3,
    });
    expect(mockListHostedWorkspaceRepositories).toHaveBeenCalledWith(input);
    expect(mockCreateControlTokenForRequest).toHaveBeenCalledWith(
      user,
      'cloud-agent-next',
      expect.objectContaining({ organizationId: ORGANIZATION_ID })
    );
  });

  it('forwards organization scope to status and workspace-change reads', async () => {
    const caller = createCaller({ user });

    await expect(
      caller.getHostedWorkspaceStatus({ organizationId: ORGANIZATION_ID, workspaceId })
    ).resolves.toEqual(hostedStatus);
    await expect(
      caller.getHostedWorkspaceChanges({ organizationId: ORGANIZATION_ID, workspaceId })
    ).resolves.toEqual(notCapturedChanges);
    await expect(
      caller.getHostedWorkspacePullRequest({ organizationId: ORGANIZATION_ID, workspaceId })
    ).resolves.toEqual(notGithubPullRequest);

    expect(mockGetHostedWorkspaceStatus).toHaveBeenCalledWith({
      workspaceId,
      kilocodeOrganizationId: ORGANIZATION_ID,
    });
    expect(mockGetHostedWorkspaceChanges).toHaveBeenCalledWith({
      workspaceId,
      kilocodeOrganizationId: ORGANIZATION_ID,
    });
    expect(mockGetHostedWorkspacePullRequest).toHaveBeenCalledWith({
      workspaceId,
      kilocodeOrganizationId: ORGANIZATION_ID,
    });
  });

  it('forwards organization scope to change-file and pull-request-file reads', async () => {
    const caller = createCaller({ user });
    const headSha = 'a'.repeat(40);

    await expect(
      caller.getHostedWorkspaceChangeFile({
        organizationId: ORGANIZATION_ID,
        workspaceId,
        path: 'src/index.ts',
        scope: 'uncommitted',
        expectedRevision: 7,
      })
    ).resolves.toEqual({
      status: 'not_captured',
      file: null,
      capturedAt: null,
      comparison: null,
      currentRevision: null,
    });
    expect(mockGetHostedWorkspaceChangeFile).toHaveBeenCalledWith({
      workspaceId,
      path: 'src/index.ts',
      scope: 'uncommitted',
      expectedRevision: 7,
      kilocodeOrganizationId: ORGANIZATION_ID,
    });

    await expect(
      caller.getHostedWorkspacePullRequestFile({
        organizationId: ORGANIZATION_ID,
        workspaceId,
        path: 'src/index.ts',
        expectedHeadSha: headSha,
      })
    ).resolves.toEqual({
      status: 'not_linked',
      path: 'src/index.ts',
      reason: null,
      omissionReason: null,
      headSha: null,
      patch: null,
    });
    expect(mockGetHostedWorkspacePullRequestFile).toHaveBeenCalledWith({
      workspaceId,
      path: 'src/index.ts',
      expectedHeadSha: headSha,
      kilocodeOrganizationId: ORGANIZATION_ID,
    });
  });

  it('uses the query guard for changes refresh and the mutation guard for PR refresh', async () => {
    const caller = createCaller({ user });

    await expect(
      caller.refreshHostedWorkspaceChanges({ organizationId: ORGANIZATION_ID, workspaceId })
    ).resolves.toEqual({ status: 'failed', changes: notCapturedChanges });
    expect(mockRefreshHostedWorkspaceChanges).toHaveBeenCalledWith({
      workspaceId,
      kilocodeOrganizationId: ORGANIZATION_ID,
    });
    expect(mockRequireActiveSubscription).not.toHaveBeenCalled();

    await expect(
      caller.refreshHostedWorkspacePullRequest({ organizationId: ORGANIZATION_ID, workspaceId })
    ).resolves.toEqual({
      workspaceId,
      pullRequest: null,
      refresh: { status: 'no_pr', retryAt: null },
    });
    expect(mockRefreshHostedWorkspacePullRequest).toHaveBeenCalledWith({ workspaceId });
    expect(mockRequireActiveSubscription).toHaveBeenCalledTimes(1);
  });

  it('refuses a non-member before minting a token or calling the Worker', async () => {
    mockEnsureOrganizationAccess.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Organization membership required' })
    );

    await expect(
      createCaller({ user }).listHostedWorkspaces({ organizationId: ORGANIZATION_ID })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockCreateControlTokenForRequest).not.toHaveBeenCalled();
    expect(mockListHostedWorkspaces).not.toHaveBeenCalled();
  });

  it.each([
    ['NOT_FOUND', 404, 'Workspace not found', 'NOT_FOUND', 'Workspace not found'],
    ['FORBIDDEN', 403, 'Workspace access denied', 'FORBIDDEN', 'Workspace access denied'],
    [
      'SERVICE_UNAVAILABLE',
      503,
      'Hosted workspace unavailable',
      'SERVICE_UNAVAILABLE',
      'Hosted workspace data is temporarily unavailable. Try again.',
    ],
  ] as const)(
    'propagates Worker %s errors from organization hosted reads',
    async (_workerCode, httpStatus, workerMessage, code, message) => {
      mockGetHostedWorkspace.mockRejectedValueOnce(
        workerError(_workerCode, httpStatus, workerMessage)
      );

      await expect(
        createCaller({ user }).getHostedWorkspace({ organizationId: ORGANIZATION_ID, workspaceId })
      ).rejects.toMatchObject({ code, message });
    }
  );

  it('keeps getHostedTurnResult personal-only and listHostedWorkspaceRepositories organization-only', async () => {
    const { organizationCloudAgentNextRouter } =
      await import('./organization-cloud-agent-next-router');
    expect(organizationCloudAgentNextRouter._def.procedures).not.toHaveProperty(
      'getHostedTurnResult'
    );
    expect(organizationCloudAgentNextRouter._def.procedures).toHaveProperty(
      'listHostedWorkspaceRepositories'
    );
  });
});

describe('organizationCloudAgentNextRouter board and activity input validation', () => {
  const user = { id: 'oauth/org-board-validation-owner', is_admin: false } as User;
  const legacyStoredId = 'workspace_legacy-session-id';

  it.each(['getBackgroundActivity', 'getAgentBoard'] as const)(
    '%s accepts a legacy stored session id and checks ownership with it',
    async procedure => {
      mockEnsureOrganizationAccess.mockReset().mockResolvedValue('member');
      mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockReset().mockResolvedValue(null);
      mockGetBackgroundActivity.mockReset();
      mockGetAgentBoard.mockReset();
      mockCreateCloudAgentNextClient.mockReset();

      await expect(
        createCaller({ user })[procedure]({
          organizationId: ORGANIZATION_ID,
          cloudAgentSessionId: legacyStoredId,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
        expect.anything(),
        ORGANIZATION_ID,
        user.id,
        legacyStoredId
      );
      expect(mockGetBackgroundActivity).not.toHaveBeenCalled();
      expect(mockGetAgentBoard).not.toHaveBeenCalled();
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    }
  );

  it.each(['getBackgroundActivity', 'getAgentBoard'] as const)(
    '%s rejects empty and oversized stored session ids before ownership or Worker lookup',
    async procedure => {
      mockEnsureOrganizationAccess.mockReset().mockResolvedValue('member');
      mockVerifyOrgOwnsSessionV2ByCloudAgentId.mockReset();
      mockCreateCloudAgentNextClient.mockReset();

      for (const cloudAgentSessionId of ['', 'a'.repeat(257)]) {
        await expect(
          createCaller({ user })[procedure]({
            organizationId: ORGANIZATION_ID,
            cloudAgentSessionId,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }

      expect(mockVerifyOrgOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    }
  );
});
