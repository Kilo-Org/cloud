import {
  describe,
  expect,
  it,
  jest,
  beforeAll,
  beforeEach,
  afterAll,
  afterEach,
} from '@jest/globals';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { SessionReadUnavailableError } from '@kilocode/web-shared/lib/trpc/session-read-unavailable';
import { CLOUD_AGENT_SELF_TARGET_REFUSAL_MESSAGE } from '@kilocode/web-shared/lib/trpc/cloud-agent-self-target';
import {
  CLOUD_AGENT_SELF_TARGET_ERROR_CODE,
  WRAPPER_SOCKET_LOSS_ERROR_CODE,
} from '@kilocode/app-shared/cloud-agent-error';
import {
  cli_sessions_v2,
  cloud_agent_pending_uploads,
  organizations,
  type User,
} from '@kilocode/db/schema';
import type { createWorktreeChat as CreateWorktreeChat } from '@/lib/cloud-agent-next/worktree-chat';
import type * as CloudAgentClientModule from '@/lib/cloud-agent-next/cloud-agent-client';
import type { CloudAgentNextClient } from '@/lib/cloud-agent-next/cloud-agent-client';
import type * as MinimumVersionModule from '@kilocode/web-shared/lib/trpc/min-version';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type * as SessionOwnership from '@/lib/cloud-agent/session-ownership';
import type * as PreviewWorktreeAccess from '@/lib/cloud-agent-next/preview-worktree-access';
import type {
  GetWorktreeChangesOutput,
  GetWorktreeFileOutput,
  RefreshWorktreeChangesOutput,
  WorktreeFileQuery,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { z } from 'zod';
import { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/cloud-agent-sdk/limits';
import type {
  personalPrepareSessionNextSchema,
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
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import { TRPC_ERROR_CODES_BY_KEY } from '@trpc/server/rpc';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import type { verifyUserOwnsSessionV2ByCloudAgentId } from '@/lib/cloud-agent/session-ownership';
import type * as PreviewOpenUrlModule from '@/lib/cloud-agent/preview-open-url';
import type * as UtsEntryTicketModule from '@/lib/cloud-agent/uts-entry-ticket';
import type { releaseRefusedSend } from '@/lib/cloud-agent-next/release-refused-send';
import type * as ReleaseRefusedSendModule from '@/lib/cloud-agent-next/release-refused-send';
import type { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import type * as OrderRepositoriesModule from '@/lib/cloud-agent/order-repositories';

type AttachmentReference = { path: string; files: string[] };

/** A valid client message id; the send schema requires one. */
const SEND_MESSAGE_ID = 'msg_123456789abc123456789ABCDE';

const mockPrepareSession = jest.fn<
  (input: {
    githubRepo?: string;
    githubIntegrationId?: string;
    devcontainer?: boolean;
    sandboxAllocation?: SandboxAllocationInput;
    attachments?: AttachmentReference;
  }) => Promise<{
    cloudAgentSessionId: string;
    kiloSessionId: string;
  }>
>();

const mockSendMessage = jest.fn<
  (input: { attachments?: AttachmentReference }) => Promise<{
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

const mockGenerateCloudAgentAttachmentDownloadUrl = jest.fn<
  (input: { userId: string; messageUuid: string; filename: string }) => Promise<{
    signedUrl: string;
    key: string;
    expiresAt: string;
  }>
>(() => Promise.resolve({ signedUrl: 'signed', key: 'key', expiresAt: 'expires' }));

const mockGetSession = jest.fn<(cloudAgentSessionId: string) => Promise<{ model?: string }>>();
const mockGetWakeup = jest.fn<CloudAgentNextClient['getWakeup']>();
const mockGetBackgroundActivity = jest.fn<CloudAgentNextClient['getBackgroundActivity']>();
const mockGetAgentBoard = jest.fn<CloudAgentNextClient['getAgentBoard']>();
const mockGetMessageResult = jest.fn<CloudAgentNextClient['getMessageResult']>();
const mockGetEgressAudit =
  jest.fn<(input: CloudAgentClientModule.GetEgressAuditInput) => Promise<unknown>>();
const mockGetSessionMessagesPage = jest.fn<CloudAgentNextClient['getSessionMessagesPage']>();
const mockListWorkspaceArtifacts = jest.fn<CloudAgentNextClient['listWorkspaceArtifacts']>();
const mockGetWorkspaceArtifactDownloadUrl =
  jest.fn<CloudAgentNextClient['getWorkspaceArtifactDownloadUrl']>();
const mockDeleteWorkspaceArtifact = jest.fn<CloudAgentNextClient['deleteWorkspaceArtifact']>();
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
const mockGetPreviewOptions =
  jest.fn<
    (
      input: CloudAgentClientModule.GetPreviewOptionsInput
    ) => Promise<{ enabled: false } | { enabled: true; hostTemplate: string }>
  >();
const mockListPreviewServices = jest.fn<CloudAgentNextClient['listPreviewServices']>();
const mockInterruptSession = jest.fn<CloudAgentNextClient['interruptSession']>();
const mockCreateTerminal = jest.fn<CloudAgentNextClient['createTerminal']>();
const mockCloseTerminal = jest.fn<CloudAgentNextClient['closeTerminal']>();
const mockListHostedWorkspaces = jest.fn<CloudAgentNextClient['listHostedWorkspaces']>();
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
const mockGetHostedTurnResult = jest.fn<CloudAgentNextClient['getHostedTurnResult']>();

const mockCreateCloudAgentNextClient = jest.fn((_authToken: string) => ({
  interruptSession: mockInterruptSession,
  getSandboxSelectionOptions: mockGetSandboxSelectionOptions,
  getPreviewOptions: mockGetPreviewOptions,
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
  deleteWorkspaceArtifact: mockDeleteWorkspaceArtifact,
  cancelQueuedMessage: mockCancelQueuedMessage,
  answerQuestion: mockAnswerQuestion,
  rejectQuestion: mockRejectQuestion,
  getSandboxStatus: mockGetSandboxStatus,
  getWorktreeChanges: mockGetWorktreeChanges,
  refreshWorktreeChanges: mockRefreshWorktreeChanges,
  getWorktreeFile: mockGetWorktreeFile,
  createTerminal: mockCreateTerminal,
  closeTerminal: mockCloseTerminal,
  listHostedWorkspaces: mockListHostedWorkspaces,
  getHostedWorkspace: mockGetHostedWorkspace,
  getHostedWorkspaceStatus: mockGetHostedWorkspaceStatus,
  getHostedWorkspaceChanges: mockGetHostedWorkspaceChanges,
  refreshHostedWorkspaceChanges: mockRefreshHostedWorkspaceChanges,
  getHostedWorkspaceChangeFile: mockGetHostedWorkspaceChangeFile,
  getHostedWorkspacePullRequest: mockGetHostedWorkspacePullRequest,
  refreshHostedWorkspacePullRequest: mockRefreshHostedWorkspacePullRequest,
  getHostedWorkspacePullRequestFile: mockGetHostedWorkspacePullRequestFile,
  listHostedSessions: mockListHostedSessions,
  getHostedTurnResult: mockGetHostedTurnResult,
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
const mockVerifyUserOwnsSessionV2ByCloudAgentId =
  jest.fn<typeof verifyUserOwnsSessionV2ByCloudAgentId>();
const mockVerifyUserOwnsPreviewWorktree =
  jest.fn<typeof PreviewWorktreeAccess.verifyUserOwnsPreviewWorktree>();
const mockReleaseRefusedSend = jest.fn<typeof releaseRefusedSend>(async () => {});
const mockIssuePreviewOpen = jest.fn<typeof PreviewOpenUrlModule.issuePreviewOpen>();
const mockMintTerminalTicket = jest.fn<typeof UtsEntryTicketModule.mintTerminalTicket>();
const mockGetBalanceForUser = jest.fn<(user: User) => Promise<{ balance: number }>>();
const mockFetchGitHubRepositoriesForUser = jest.fn<
  (
    userId: string,
    forceRefresh: boolean
  ) => Promise<{
    repositories: unknown[];
    integrationInstalled: boolean;
    syncedAt: null;
  }>
>();
const mockResolveGitHubIntegrationIdForRepository = jest.fn<
  (owner: unknown, repositoryFullName: string) => Promise<string | null>
>(() => Promise.resolve(null));
const mockFetchGitLabRepositoriesForUser = jest.fn<
  (
    userId: string,
    forceRefresh: boolean
  ) => Promise<{
    repositories: unknown[];
    integrationInstalled: boolean;
    syncedAt: null;
    instanceUrl?: string;
  }>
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

const mockCreateControlTokenForRequest = jest.fn<
  (...args: Parameters<typeof createControlTokenForRequest>) => Promise<{ token: string }>
>(async () => ({ token: 'cloud-agent-token' }));

const mockVerifiedBrowserReadToken = jest.fn<(ctx: unknown) => Promise<string | null>>(
  async () => null
);

jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: mockCreateControlTokenForRequest,
  createVerifiedBrowserReadControlToken: mockVerifiedBrowserReadToken,
}));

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

jest.mock('@/lib/cloud-agent-next/release-refused-send', () => ({
  releaseRefusedSend: mockReleaseRefusedSend,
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

jest.mock('@kilocode/web-shared/lib/user/balance', () => ({
  getBalanceForUser: mockGetBalanceForUser,
}));

jest.mock('@/lib/cloud-agent/github-integration-helpers', () => ({
  fetchGitHubRepositoriesForUser: mockFetchGitHubRepositoriesForUser,
}));

jest.mock('@/lib/cloud-agent/github-integration-resolution', () => ({
  resolveGitHubIntegrationIdForRepository: mockResolveGitHubIntegrationIdForRepository,
}));

jest.mock('@/lib/cloud-agent/gitlab-integration-helpers', () => ({
  buildGitLabCloneUrl: jest.fn(),
  fetchGitLabRepositoriesForUser: mockFetchGitLabRepositoriesForUser,
  getGitLabInstanceUrlForUser: jest.fn(),
}));

jest.mock('@/lib/cloud-agent/order-repositories', () => {
  const actual = jest.requireActual<typeof OrderRepositoriesModule>(
    '@/lib/cloud-agent/order-repositories'
  );
  return {
    fetchRepositoryUsageByKey: mockFetchRepositoryUsageByKey,
    sortRepositoriesByUsage: mockSortRepositoriesByUsage,
    filterRepositoriesBySearch: actual.filterRepositoriesBySearch,
    paginateRepositories: actual.paginateRepositories,
    REPOSITORY_SEARCH_MAX_LENGTH: actual.REPOSITORY_SEARCH_MAX_LENGTH,
    REPOSITORY_PAGE_MAX_LIMIT: actual.REPOSITORY_PAGE_MAX_LIMIT,
  };
});

jest.mock('@/lib/r2/cloud-agent-attachments', () => ({
  generateCloudAgentAttachmentUploadUrl: mockGenerateCloudAgentAttachmentUploadUrl,
  generateCloudAgentAttachmentDownloadUrl: mockGenerateCloudAgentAttachmentDownloadUrl,
}));

jest.mock('@/lib/cloud-agent/session-ownership', () => ({
  verifyUserOwnsSessionV2ByCloudAgentId: mockVerifyUserOwnsSessionV2ByCloudAgentId,
}));

jest.mock('@/lib/cloud-agent-next/preview-worktree-access', () => ({
  verifyUserOwnsPreviewWorktree: mockVerifyUserOwnsPreviewWorktree,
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

let createCaller: (
  ctx: {
    user: User;
    headersList?: Headers;
    controlPlaneStartedAt?: number;
    credential?: 'human_bearer';
    deviceSessionId?: string;
    cloudAgentAuthority?: CloudAgentAuthority;
    signedOrganizationId?: string;
    utsSignedOrganizationId?: string;
  },
  opts?: { signal?: AbortSignal }
) => {
  interruptSession: (input: { sessionId: string }) => Promise<unknown>;
  getSession: (input: { cloudAgentSessionId: string }) => Promise<unknown>;
  getWakeup: (input: { sessionId: string }) => Promise<unknown>;
  getBackgroundActivity: (input: { cloudAgentSessionId: string }) => Promise<unknown>;
  getAgentBoard: (input: { cloudAgentSessionId: string }) => Promise<unknown>;
  getSessionMessagesPage: CloudAgentNextClient['getSessionMessagesPage'];
  listWorkspaceArtifacts: (input: { cloudAgentSessionId: string }) => Promise<unknown>;
  getWorkspaceArtifactDownloadUrl: (input: {
    cloudAgentSessionId: string;
    relativePath: string;
  }) => Promise<unknown>;
  deleteWorkspaceArtifact: (input: {
    cloudAgentSessionId: string;
    relativePath: string;
    expectedHash: string;
  }) => Promise<unknown>;
  getSandboxSelectionOptions: (input: {
    devcontainer?: boolean;
  }) => Promise<SandboxSelectionCapabilities>;
  prepareSession: (input: z.input<typeof personalPrepareSessionNextSchema>) => Promise<{
    cloudAgentSessionId: string;
    kiloSessionId: string;
  }>;
  initiateFromPreparedSession: (input: { cloudAgentSessionId: string }) => Promise<unknown>;
  createWorktreeChat: (input: { sourceKiloSessionId: string; operationKey: string }) => Promise<{
    kiloSessionId: string;
    cloudAgentSessionId: string;
    worktreeId: string;
    replayed?: boolean;
  }>;
  getMessageResult: (input: {
    cloudAgentSessionId: string;
    expectedWorktreeId?: `worktree_${string}`;
    messageId: string;
  }) => ReturnType<CloudAgentNextClient['getMessageResult']>;
  sendMessage: (input: {
    cloudAgentSessionId: string;
    expectedWorktreeId?: `worktree_${string}`;
    messageId: string;
    payload:
      | { type: 'prompt'; prompt: string; mode: string; model: string }
      | { type: 'command'; command: string; arguments: string };
    attachments?: { path: string; files: string[] };
  }) => Promise<unknown>;
  getAttachmentUploadUrl: (input: {
    messageUuid: string;
    attachmentId: string;
    contentType: 'application/pdf';
    contentLength: number;
  }) => Promise<unknown>;
  getAttachmentDownloadUrl: (input: { messageUuid: string; filename: string }) => Promise<unknown>;
  cancelQueuedMessage: (input: { sessionId: string; messageId: string }) => Promise<unknown>;
  answerQuestion: CloudAgentNextClient['answerQuestion'];
  rejectQuestion: CloudAgentNextClient['rejectQuestion'];
  getSandboxStatus: (input: { cloudAgentSessionId: string }) => Promise<SandboxStatusSnapshot>;
  getEgressAudit: CloudAgentNextClient['getEgressAudit'];
  createTerminal: (input: {
    cloudAgentSessionId: string;
    mintTicket?: boolean;
  }) => Promise<unknown>;
  getWorktreeChanges: (input: { cloudAgentSessionId: string }) => Promise<GetWorktreeChangesOutput>;
  getWorktreeFile: (
    input: WorktreeFileQuery & { cloudAgentSessionId: string }
  ) => Promise<GetWorktreeFileOutput>;
  refreshWorktreeChanges: (input: {
    cloudAgentSessionId: string;
  }) => Promise<RefreshWorktreeChangesOutput>;
  createPreview: (
    input:
      | { worktreeId: `worktree_${string}`; port: number; path?: string }
      | { cloudAgentSessionId: `workspace_${string}`; port: number; path?: string }
  ) => Promise<{
    url: string;
    expiresAt: number;
  }>;
  getPreviewOptions: (
    input:
      | { worktreeId: `worktree_${string}`; organizationId?: string }
      | { cloudAgentSessionId: `workspace_${string}`; organizationId?: string }
  ) => Promise<{ enabled: false } | { enabled: true; urlTemplate: string }>;
  listPreviewServices: CloudAgentNextClient['listPreviewServices'];
  checkEligibility: () => Promise<{
    balance: number;
    minBalance: number;
    isEligible: boolean;
    accessLevel: 'full' | 'limited' | 'blocked';
  }>;
  listGitHubRepositories: (input: {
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
  listHostedWorkspaces: CloudAgentNextClient['listHostedWorkspaces'];
  getHostedWorkspace: CloudAgentNextClient['getHostedWorkspace'];
  getHostedWorkspaceStatus: CloudAgentNextClient['getHostedWorkspaceStatus'];
  getHostedWorkspaceChanges: CloudAgentNextClient['getHostedWorkspaceChanges'];
  refreshHostedWorkspaceChanges: CloudAgentNextClient['refreshHostedWorkspaceChanges'];
  getHostedWorkspaceChangeFile: CloudAgentNextClient['getHostedWorkspaceChangeFile'];
  getHostedWorkspacePullRequest: CloudAgentNextClient['getHostedWorkspacePullRequest'];
  refreshHostedWorkspacePullRequest: CloudAgentNextClient['refreshHostedWorkspacePullRequest'];
  getHostedWorkspacePullRequestFile: CloudAgentNextClient['getHostedWorkspacePullRequestFile'];
  listHostedSessions: CloudAgentNextClient['listHostedSessions'];
  getHostedTurnResult: CloudAgentNextClient['getHostedTurnResult'];
};

let createMountedCaller: (ctx: {
  user: User;
  headersList?: Headers;
  cloudAgentAuthority?: CloudAgentAuthority;
}) => {
  cloudAgentNext: {
    getSessionMessagesPage: (input: {
      sessionId: string;
      cursor?: string;
      limit?: number;
      kiloSessionId?: string;
    }) => Promise<unknown>;
    getWorkspaceArtifactDownloadUrl: (input: {
      cloudAgentSessionId: string;
      relativePath: string;
    }) => Promise<unknown>;
  };
};

beforeAll(async () => {
  const { createCallerFactory, createTRPCRouter } =
    await import('@kilocode/web-shared/lib/trpc/init');
  const mod = await import('./cloud-agent-next-router');
  createCaller = createCallerFactory(mod.cloudAgentNextRouter);
  createMountedCaller = createCallerFactory(
    createTRPCRouter({ cloudAgentNext: mod.cloudAgentNextRouter })
  ) as unknown as typeof createMountedCaller;
});

describe('cloudAgentNextRouter.interruptSession', () => {
  it.each([
    ['CONFLICT', 'Could not stop workspace preparation. Try Stop again.', 'CONFLICT'],
    ['CONFLICT', 'Unrelated conflict', 'INTERNAL_SERVER_ERROR'],
    ['FORBIDDEN', 'Could not stop workspace preparation. Try Stop again.', 'INTERNAL_SERVER_ERROR'],
  ])('maps Worker %s (%s) to %s', async (code, message, expectedCode) => {
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    const error = Object.assign(new TRPCClientError(message), { data: { code } });
    mockInterruptSession.mockRejectedValueOnce(error);

    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });
    await expect(
      caller.interruptSession({ sessionId: 'workspace_12345678-1234-4234-9234-123456789abc' })
    ).rejects.toMatchObject({ code: expectedCode, message, cause: error });
  });

  it.each([
    [
      'an authenticated bearer',
      { headersList: new Headers({ authorization: 'Bearer fixture-user' }) },
    ],
    [
      'an authenticated native device',
      {
        headersList: new Headers({ authorization: 'Bearer fixture-device' }),
        credential: 'human_bearer' as const,
        deviceSessionId: 'fixture-device-session',
      },
    ],
  ])('keeps %s on its current server arm with browser issuance on', async (_, auth) => {
    const sessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
    const reply = { success: true, message: 'Interrupted', processesFound: false };
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockInterruptSession.mockResolvedValueOnce(reply);
    const count = mockInterruptSession.mock.calls.length;
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User, ...auth });
    await expect(caller.interruptSession({ sessionId })).resolves.toEqual(reply);
    expect(mockInterruptSession).toHaveBeenCalledTimes(count + 1);
    expect(mockInterruptSession).toHaveBeenLastCalledWith(sessionId);
  });
});

describe('cloudAgentNextRouter.createTerminal ticket failure', () => {
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const user = { id: 'user-1', is_admin: false } as User;

  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockCreateTerminal.mockResolvedValue({
      pty: {
        id: 'pty_new',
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
        createCaller({ user }).createTerminal({ cloudAgentSessionId })
      ).rejects.toMatchObject({ code });
      expect(mockCloseTerminal).toHaveBeenCalledWith({ cloudAgentSessionId, ptyId: 'pty_new' });
    }
  );

  it('keeps the mint failure when closing the PTY also fails', async () => {
    mockMintTerminalTicket.mockRejectedValueOnce(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Ticket issuance is unavailable' })
    );
    mockCloseTerminal.mockRejectedValueOnce(new Error('worker down'));

    await expect(
      createCaller({ user }).createTerminal({ cloudAgentSessionId })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  it('leaves the PTY open when its ticket is minted', async () => {
    await createCaller({ user }).createTerminal({ cloudAgentSessionId });
    expect(mockCloseTerminal).not.toHaveBeenCalled();
  });

  it.each([{}, { mintTicket: true }])(
    'returns the browser ticket and its socket path when the input is %o',
    async extra => {
      await expect(
        createCaller({ user }).createTerminal({ cloudAgentSessionId, ...extra })
      ).resolves.toMatchObject({
        ptyId: 'pty_new',
        ticket: 'uts_ticket_fixture',
        expiresAt: 2_000_000_000,
        wsUrl: `/terminal?cloudAgentSessionId=${cloudAgentSessionId}&ptyId=pty_new&ticket=uts_ticket_fixture`,
      });
      expect(mockMintTerminalTicket).toHaveBeenCalledTimes(1);
      expect(mockCreateTerminal).toHaveBeenCalledWith({ cloudAgentSessionId });
    }
  );

  it('creates the PTY without a ticket for a caller that mints its own at UTS', async () => {
    const result = await createCaller({ user }).createTerminal({
      cloudAgentSessionId,
      mintTicket: false,
    });

    expect(result).toStrictEqual({
      pty: expect.objectContaining({ id: 'pty_new' }),
      ptyId: 'pty_new',
    });
    expect(mockMintTerminalTicket).not.toHaveBeenCalled();
    expect(mockCloseTerminal).not.toHaveBeenCalled();
    // The Worker's create takes only the session and size, never the ticket choice.
    expect(mockCreateTerminal).toHaveBeenCalledWith({ cloudAgentSessionId });
  });
});

describe('cloudAgentNextRouter.getSession concurrency', () => {
  it('mints the request token in parallel but never contacts the Worker before ownership passes', async () => {
    jest.clearAllMocks();
    let resolveOwnership!: (value: null) => void;
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockReturnValueOnce(
      new Promise(resolve => {
        resolveOwnership = resolve;
      })
    );
    const reading = createCaller({
      user: { id: 'oauth/concurrency', is_admin: false } as User,
      headersList: new Headers(),
    }).getSession({ cloudAgentSessionId: 'workspace_12345678-1234-4234-9234-123456789abc' });
    const denied = expect(reading).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await new Promise(resolve => setImmediate(resolve));
    expect(mockCreateControlTokenForRequest).toHaveBeenCalledTimes(1);
    expect(mockGetSession).not.toHaveBeenCalled();
    resolveOwnership(null);
    await denied;
    expect(mockGetSession).not.toHaveBeenCalled();
  });
});

describe('cloudAgentNextRouter.getSessionMessagesPage', () => {
  const user = { id: 'oauth/history-owner', is_admin: false } as User;
  const input = {
    sessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
    cursor: 'older',
    limit: 25,
  };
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
    mockVerifyUserOwnsSessionV2ByCloudAgentId
      .mockReset()
      .mockResolvedValue({ kiloSessionId: page.info.id });
    mockGetSessionMessagesPage.mockReset().mockResolvedValue(page);
  });

  it('checks ownership then proxies the DO page with a control token and no paid-execution gates', async () => {
    await expect(createCaller({ user }).getSessionMessagesPage(input)).resolves.toEqual(page);
    expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
      expect.anything(),
      user.id,
      input.sessionId
    );
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
    expect(mockGetSessionMessagesPage).toHaveBeenCalledWith(input);
    expect(mockCreateCloudAgentNextClientForModel).not.toHaveBeenCalled();
    expect(mockComputeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();
  });

  it('denies another owner before calling the DO', async () => {
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce(null);
    await expect(createCaller({ user }).getSessionMessagesPage(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('authorizes only the root workspace before forwarding the native child selector', async () => {
    const childInput = { ...input, kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb' };
    await createCaller({ user }).getSessionMessagesPage(childInput);
    expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).toHaveBeenCalledTimes(1);
    expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
      expect.anything(),
      user.id,
      input.sessionId
    );
    expect(mockGetSessionMessagesPage).toHaveBeenCalledWith(childInput);
  });

  it('rejects legacy references before any owner or Worker lookup', async () => {
    await expect(
      createCaller({ user }).getSessionMessagesPage({
        ...input,
        sessionId: 'agent_12345678-1234-4234-9234-123456789abc',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('validates the DO mutation cursor at the web response boundary', async () => {
    mockGetSessionMessagesPage.mockResolvedValueOnce({ ...page, updateCursor: -1 });
    await expect(createCaller({ user }).getSessionMessagesPage(input)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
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

describe('cloudAgentNextRouter session read failures', () => {
  const user = { id: 'oauth/worker-outage', is_admin: false } as User;
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';

  /** A cloud-agent Worker error envelope, as the tRPC client surfaces it. */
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

  /** The Worker's deliberate refusal of a management target that is its own workspace. */
  function selfTargetWorkerError() {
    const message = 'Cloud Agent target cannot be the parent session';
    return new TRPCClientError(message, {
      result: {
        error: {
          code: TRPC_ERROR_CODES_BY_KEY.FORBIDDEN,
          message,
          data: {
            code: 'FORBIDDEN',
            httpStatus: 403,
            error: CLOUD_AGENT_SELF_TARGET_ERROR_CODE,
            retryable: false,
            clientError: {
              code: CLOUD_AGENT_SELF_TARGET_ERROR_CODE,
              message,
              retryable: false,
            },
          },
        },
      },
    });
  }

  function countedSelfTargetLines(log: jest.SpiedFunction<typeof console.log>): string[] {
    return log.mock.calls
      .map(([line]) => String(line))
      .filter(line => line.includes('cloud_agent_self_target_refused'));
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyUserOwnsSessionV2ByCloudAgentId
      .mockReset()
      .mockResolvedValue({ kiloSessionId: 'ses_12345678901234567890123456' });
    mockGetSession.mockReset();
    mockGetWakeup.mockReset();
    mockGetBackgroundActivity.mockReset();
    mockGetAgentBoard.mockReset();
    mockGetSessionMessagesPage.mockReset();
    mockListWorkspaceArtifacts.mockReset();
    mockGetWorkspaceArtifactDownloadUrl.mockReset();
  });

  it.each([
    ['a Worker outage', () => workerTrpcError('SERVICE_UNAVAILABLE', 503, true)],
    ['a Worker timeout', () => workerTrpcError('TIMEOUT', 408, true)],
    ['a network failure', () => TRPCClientError.from(new TypeError('fetch failed'))],
  ])('answers %s on getSession as temporarily unavailable', async (_label, createError) => {
    mockGetSession.mockRejectedValueOnce(createError());

    await expect(createCaller({ user }).getSession({ cloudAgentSessionId })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session state is temporarily unavailable. Try again.',
    });
  });

  it('answers a session the Worker no longer knows as not found', async () => {
    mockGetSession.mockRejectedValueOnce(workerTrpcError('NOT_FOUND', 404, false));

    await expect(createCaller({ user }).getSession({ cloudAgentSessionId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('relays the safe session-summary failure as an HTTP 503', async () => {
    const { cloudAgentNextRouter } = await import('./cloud-agent-next-router');
    const message = 'Session summary is temporarily unavailable';
    mockGetSession.mockRejectedValueOnce(
      new TRPCClientError(message, {
        result: {
          error: { message, code: -32003, data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 } },
        },
      })
    );
    const url = new URL('http://localhost/api/trpc/getSession');
    url.searchParams.set('input', JSON.stringify({ cloudAgentSessionId }));
    const response = await fetchRequestHandler({
      endpoint: '/api/trpc',
      req: new Request(url),
      router: cloudAgentNextRouter,
      createContext: async () => ({ user }),
    });
    const body = (await response.json()) as { error: { message: string; data: { code: string } } };
    expect(response.status).toBe(503);
    expect(body.error.message).toBe(message);
    expect(body.error.data.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('keeps an unclassified Worker failure an internal error', async () => {
    mockGetSession.mockRejectedValueOnce(workerTrpcError('INTERNAL_SERVER_ERROR', 500, true));

    await expect(createCaller({ user }).getSession({ cloudAgentSessionId })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });

  it('answers the deliberate self-target refusal as a client error and counts it once', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    mockGetSession.mockRejectedValueOnce(selfTargetWorkerError());

    await expect(createCaller({ user }).getSession({ cloudAgentSessionId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: CLOUD_AGENT_SELF_TARGET_REFUSAL_MESSAGE,
    });

    const counted = countedSelfTargetLines(log);
    expect(counted).toHaveLength(1);
    expect(JSON.parse(counted[0])).toEqual({
      type: 'cloud_agent_self_target_refused',
      path: 'getSession',
    });
    log.mockRestore();
  });

  it('answers the self-target refusal on the session details HTTP read as 403', async () => {
    const { cloudAgentNextRouter } = await import('./cloud-agent-next-router');
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    mockGetSession.mockRejectedValueOnce(selfTargetWorkerError());
    const url = new URL('http://localhost/api/trpc/getSession');
    url.searchParams.set('input', JSON.stringify({ cloudAgentSessionId }));

    const response = await fetchRequestHandler({
      endpoint: '/api/trpc',
      req: new Request(url),
      router: cloudAgentNextRouter,
      createContext: async () => ({ user }),
    });
    const body = (await response.json()) as { error: { message: string; data: { code: string } } };

    expect(response.status).toBe(403);
    expect(body.error.message).toBe(CLOUD_AGENT_SELF_TARGET_REFUSAL_MESSAGE);
    expect(body.error.data.code).toBe('FORBIDDEN');
    const counted = countedSelfTargetLines(log);
    expect(counted).toHaveLength(1);
    expect(JSON.parse(counted[0])).toEqual({
      type: 'cloud_agent_self_target_refused',
      path: 'getSession',
    });
    log.mockRestore();
  });

  it('answers the self-target refusal on the transcript HTTP read as 403', async () => {
    const { cloudAgentNextRouter } = await import('./cloud-agent-next-router');
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    mockGetSessionMessagesPage.mockRejectedValueOnce(selfTargetWorkerError());
    const url = new URL('http://localhost/api/trpc/getSessionMessagesPage');
    url.searchParams.set('input', JSON.stringify({ sessionId: cloudAgentSessionId }));

    const response = await fetchRequestHandler({
      endpoint: '/api/trpc',
      req: new Request(url),
      router: cloudAgentNextRouter,
      createContext: async () => ({ user }),
    });
    const body = (await response.json()) as { error: { message: string; data: { code: string } } };

    expect(response.status).toBe(403);
    expect(body.error.message).toBe(CLOUD_AGENT_SELF_TARGET_REFUSAL_MESSAGE);
    expect(body.error.data.code).toBe('FORBIDDEN');
    const counted = countedSelfTargetLines(log);
    expect(counted).toHaveLength(1);
    expect(JSON.parse(counted[0])).toEqual({
      type: 'cloud_agent_self_target_refused',
      path: 'getSessionMessagesPage',
    });
    log.mockRestore();
  });

  it.each([
    ['BAD_REQUEST', 400],
    ['FORBIDDEN', 403],
  ] as const)(
    'answers a worker %s refusal on the transcript HTTP read as %i',
    async (code, expectedStatus) => {
      const { cloudAgentNextRouter } = await import('./cloud-agent-next-router');
      mockGetSessionMessagesPage.mockRejectedValueOnce(
        workerTrpcError(code, expectedStatus, false)
      );
      const url = new URL('https://example.test/api/trpc/getSessionMessagesPage');
      url.searchParams.set('input', JSON.stringify({ sessionId: cloudAgentSessionId }));

      const response = await fetchRequestHandler({
        endpoint: '/api/trpc',
        req: new Request(url),
        router: cloudAgentNextRouter,
        createContext: async () => ({ user }),
      });
      const body = (await response.json()) as {
        error: { message: string; data: { code: string } };
      };

      expect(response.status).toBe(expectedStatus);
      expect(body.error.data.code).toBe(code);
      expect(body.error.message).toBe(`Worker ${code}`);
    }
  );

  it('keeps a delegated cross-session transcript refusal an internal error', async () => {
    const delegatedAuthority: CloudAgentAuthority = {
      version: 1,
      ownerId: user.id,
      parentSessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      organizationId: null,
      authorizationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
    mockGetSessionMessagesPage.mockRejectedValueOnce(workerTrpcError('FORBIDDEN', 403, false));

    const caller = createMountedCaller({
      user,
      cloudAgentAuthority: delegatedAuthority,
    });
    await expect(
      caller.cloudAgentNext.getSessionMessagesPage({
        sessionId: cloudAgentSessionId,
        limit: 25,
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  });

  it('keeps a genuine cross-session refusal an internal error', async () => {
    mockGetSession.mockRejectedValueOnce(workerTrpcError('FORBIDDEN', 403, false));

    await expect(createCaller({ user }).getSession({ cloudAgentSessionId })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });

  it('answers a not-yet-registered session artifacts read as the typed retryable error', async () => {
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
      .listWorkspaceArtifacts({ cloudAgentSessionId })
      .then(
        () => undefined,
        (error: unknown) => error
      );

    expect(thrown).toBeInstanceOf(SessionReadUnavailableError);
    expect(thrown).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message });
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      type: 'session_read_unavailable',
      path: 'listWorkspaceArtifacts',
      causeClass: 'worker_unavailable',
    });
    log.mockRestore();
  });

  it('keeps an older Worker not-found artifacts answer retryable', async () => {
    mockListWorkspaceArtifacts.mockRejectedValueOnce(workerTrpcError('NOT_FOUND', 404, false));
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});

    const thrown = await createCaller({ user })
      .listWorkspaceArtifacts({ cloudAgentSessionId })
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
      () => workerTrpcError('NOT_FOUND', 404, false),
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
    const { cloudAgentNextRouter } = await import('./cloud-agent-next-router');
    mockListWorkspaceArtifacts.mockRejectedValueOnce(createError());
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const url = new URL('http://localhost/api/trpc/listWorkspaceArtifacts');
    url.searchParams.set('input', JSON.stringify({ cloudAgentSessionId }));

    const response = await fetchRequestHandler({
      endpoint: '/api/trpc',
      req: new Request(url),
      router: cloudAgentNextRouter,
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

  describe.each([
    ['getAgentBoard', () => mockGetAgentBoard],
    ['getBackgroundActivity', () => mockGetBackgroundActivity],
  ] as const)('%s session read failures', (procedure, readMock) => {
    const unavailableMessage = 'Session state is temporarily unavailable. Try again.';

    function read(input: { cloudAgentSessionId: string }): Promise<unknown> {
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

        const thrown = await read({ cloudAgentSessionId }).then(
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
        const thrown = await read({ cloudAgentSessionId }).then(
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

      const thrown = await read({ cloudAgentSessionId }).then(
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
        const thrown = await read({ cloudAgentSessionId }).then(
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
        const { cloudAgentNextRouter } = await import('./cloud-agent-next-router');
        const url = new URL(`http://localhost/api/trpc/${procedure}`);
        url.searchParams.set('input', JSON.stringify({ cloudAgentSessionId }));

        const response = await fetchRequestHandler({
          endpoint: '/api/trpc',
          req: new Request(url),
          router: cloudAgentNextRouter,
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
        .getWakeup({ sessionId: cloudAgentSessionId })
        .then(
          () => undefined,
          (error: unknown) => error
        );

      expect(thrown).toBeInstanceOf(SessionReadUnavailableError);
      expect(thrown).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session state is temporarily unavailable. Try again.',
      });
    } finally {
      log.mockRestore();
    }
  });

  describe('getWorkspaceArtifactDownloadUrl', () => {
    function workerArtifactError(message: string, code: string, httpStatus: number) {
      return new TRPCClientError(message, {
        result: {
          error: { message, code: -32603, data: { code, httpStatus } },
        },
      });
    }

    function countedReadLines(log: jest.SpiedFunction<typeof console.log>) {
      return log.mock.calls
        .map(([line]) => String(line))
        .filter(line => line.includes('session_read_unavailable'));
    }

    it('answers a missing artifact as a permanent not-found, not an internal error', async () => {
      mockGetWorkspaceArtifactDownloadUrl.mockRejectedValueOnce(
        workerArtifactError('Workspace artifact not found', 'NOT_FOUND', 404)
      );
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const thrown = await createCaller({ user })
          .getWorkspaceArtifactDownloadUrl({
            cloudAgentSessionId,
            relativePath: 'missing.pdf',
          })
          .then(
            () => undefined,
            (error: unknown) => error
          );

        expect(thrown).toMatchObject({
          code: 'NOT_FOUND',
          message: 'Workspace artifact not found',
        });
        // A permanent answer is not a retryable session read.
        expect(countedReadLines(log)).toHaveLength(0);
      } finally {
        log.mockRestore();
      }
    });

    it('preserves the Worker message for another permanent not-found', async () => {
      mockGetWorkspaceArtifactDownloadUrl.mockRejectedValueOnce(
        workerArtifactError('Workspace artifacts are unavailable', 'NOT_FOUND', 404)
      );

      const thrown = await createCaller({ user })
        .getWorkspaceArtifactDownloadUrl({
          cloudAgentSessionId,
          relativePath: 'reports/weekly.pdf',
        })
        .then(
          () => undefined,
          (error: unknown) => error
        );

      expect(thrown).toMatchObject({
        code: 'NOT_FOUND',
        message: 'Workspace artifacts are unavailable',
      });
    });

    it('keeps an older Worker session-absence answer retryable', async () => {
      mockGetWorkspaceArtifactDownloadUrl.mockRejectedValueOnce(
        workerArtifactError('Session not found', 'NOT_FOUND', 404)
      );
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const thrown = await createCaller({ user })
          .getWorkspaceArtifactDownloadUrl({
            cloudAgentSessionId,
            relativePath: 'reports/weekly.pdf',
          })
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

    it('answers the Worker retryable artifacts read as the typed retryable error', async () => {
      const message = 'Workspace artifacts are temporarily unavailable';
      mockGetWorkspaceArtifactDownloadUrl.mockRejectedValueOnce(
        new TRPCClientError(message, {
          result: {
            error: {
              message,
              code: -32003,
              data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 },
            },
          },
        })
      );
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const thrown = await createCaller({ user })
          .getWorkspaceArtifactDownloadUrl({
            cloudAgentSessionId,
            relativePath: 'reports/weekly.pdf',
          })
          .then(
            () => undefined,
            (error: unknown) => error
          );

        expect(thrown).toBeInstanceOf(SessionReadUnavailableError);
        expect(thrown).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message });
        expect(countedReadLines(log)).toHaveLength(1);
      } finally {
        log.mockRestore();
      }
    });

    it('answers a missing artifact as HTTP 404 instead of 500', async () => {
      const { cloudAgentNextRouter } = await import('./cloud-agent-next-router');
      mockGetWorkspaceArtifactDownloadUrl.mockRejectedValueOnce(
        workerArtifactError('Workspace artifact not found', 'NOT_FOUND', 404)
      );
      const url = new URL('http://localhost/api/trpc/getWorkspaceArtifactDownloadUrl');
      url.searchParams.set(
        'input',
        JSON.stringify({ cloudAgentSessionId, relativePath: 'missing.pdf' })
      );

      const response = await fetchRequestHandler({
        endpoint: '/api/trpc',
        req: new Request(url),
        router: cloudAgentNextRouter,
        createContext: async () => ({ user }),
      });

      expect(response.status).toBe(404);
    });

    it('rejects a traversal path before the Worker call', async () => {
      const { cloudAgentNextRouter } = await import('./cloud-agent-next-router');
      const url = new URL('http://localhost/api/trpc/getWorkspaceArtifactDownloadUrl');
      url.searchParams.set(
        'input',
        JSON.stringify({ cloudAgentSessionId, relativePath: '../escape.txt' })
      );

      const response = await fetchRequestHandler({
        endpoint: '/api/trpc',
        req: new Request(url),
        router: cloudAgentNextRouter,
        createContext: async () => ({ user }),
      });

      expect(response.status).toBe(400);
      expect(mockGetWorkspaceArtifactDownloadUrl).not.toHaveBeenCalled();
    });

    it('counts a non-string path under the empty reason', async () => {
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await expect(
          createCaller({ user }).getWorkspaceArtifactDownloadUrl({
            cloudAgentSessionId,
            relativePath: 42 as unknown as string,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        expect(mockGetWorkspaceArtifactDownloadUrl).not.toHaveBeenCalled();

        const counted = log.mock.calls
          .map(([line]) => String(line))
          .filter(line => line.includes(ARTIFACT_PATH_REFUSED_EVENT));
        expect(counted).toHaveLength(1);
        expect(JSON.parse(String(counted[0]))).toEqual({
          type: ARTIFACT_PATH_REFUSED_EVENT,
          reason: 'empty',
        });
      } finally {
        log.mockRestore();
      }
    });

    describe('with a scoped Cloud Agent authority', () => {
      const scopedAuthority: CloudAgentAuthority = {
        version: 1,
        ownerId: user.id,
        parentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        organizationId: null,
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
                .cloudAgentNext.getWorkspaceArtifactDownloadUrl({
                  cloudAgentSessionId,
                  relativePath,
                })
                .then(
                  () => undefined,
                  (error: unknown) => error
                )
            ).resolves.toMatchObject({ code: 'BAD_REQUEST' });
            expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
            expect(mockGetWorkspaceArtifactDownloadUrl).not.toHaveBeenCalled();

            const counted = log.mock.calls
              .map(([line]) => String(line))
              .filter(line => line.includes(ARTIFACT_PATH_REFUSED_EVENT));
            expect(counted).toHaveLength(1);
            expect(JSON.parse(counted[0]!)).toEqual({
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
        mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce(null);

        await expect(
          createMountedCaller({
            user,
            cloudAgentAuthority: scopedAuthority,
          }).cloudAgentNext.getWorkspaceArtifactDownloadUrl({
            cloudAgentSessionId,
            relativePath: 'reports/weekly.pdf',
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(mockGetWorkspaceArtifactDownloadUrl).not.toHaveBeenCalled();
      });
    });
  });

  describe('deleteWorkspaceArtifact path refusal', () => {
    it('refuses an invalid path with BAD_REQUEST and counts the bounded reason', async () => {
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await expect(
          createCaller({ user }).deleteWorkspaceArtifact({
            cloudAgentSessionId,
            relativePath: 'reports/../x',
            expectedHash: 'a'.repeat(64),
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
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

  it('answers a spent mobile budget on the messages page retryably without reading', async () => {
    await expect(
      createCaller({
        user,
        controlPlaneStartedAt: performance.now() - 9_900,
      }).getSessionMessagesPage({ sessionId: cloudAgentSessionId, limit: 25 })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session messages are temporarily unavailable. Try again.',
    });

    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();
  });
});

describe.each(['answerQuestion', 'rejectQuestion'] as const)('cloudAgentNextRouter.%s', method => {
  const user = { id: 'oauth/question-owner', is_admin: false } as User;
  const question = {
    sessionId: 'workspace_12345678-1234-4234-9234-123456789abc',
    questionId: 'question-1',
  };
  const mockQuestion = method === 'answerQuestion' ? mockAnswerQuestion : mockRejectQuestion;
  const request = () => {
    const caller = createCaller({ user });
    return method === 'answerQuestion'
      ? caller.answerQuestion({ ...question, answers: [['Continue']] })
      : caller.rejectQuestion(question);
  };

  beforeEach(() => {
    mockVerifyUserOwnsSessionV2ByCloudAgentId
      .mockReset()
      .mockResolvedValue({ kiloSessionId: 'ses_12345678901234567890123456' });
    mockQuestion.mockReset();
  });

  it('returns a successful response', async () => {
    mockQuestion.mockResolvedValueOnce({ success: true });
    await expect(request()).resolves.toEqual({ success: true });
  });

  it.each([
    ['PAYMENT_REQUIRED', 402, 'PAYMENT_REQUIRED'],
    ['SERVICE_UNAVAILABLE', 503, 'INTERNAL_SERVER_ERROR'],
  ])('maps Worker %s (HTTP %i) to %s without retrying', async (code, httpStatus, expected) => {
    mockQuestion.mockRejectedValueOnce(
      new TRPCClientError(`Worker ${code}`, {
        result: { error: { code: -32603, message: `Worker ${code}`, data: { code, httpStatus } } },
      })
    );

    await expect(request()).rejects.toMatchObject({ code: expected });
    expect(mockQuestion).toHaveBeenCalledTimes(1);
  });
});

describe('cloudAgentNextRouter worktree changes access', () => {
  const personalSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const orgSessionId = 'workspace_12345678-1234-4234-9234-123456789abd';
  const worktreeId = 'worktree_12345678-1234-4234-9234-123456789abc';
  const reviewMessageId = 'msg_123456789abc123456789ABCDE';
  let owner: User;
  let otherUser: User;

  beforeAll(async () => {
    owner = await insertTestUser({ id: 'oauth/worktree-personal-owner' });
    otherUser = await insertTestUser();
    const [organization] = await db
      .insert(organizations)
      .values({
        name: 'Personal changes scope test',
        created_by_kilo_user_id: owner.id,
      })
      .returning();
    await db.insert(cli_sessions_v2).values([
      {
        session_id: 'ses_changes_personal',
        cloud_agent_session_id: personalSessionId,
        cloud_agent_worktree_id: worktreeId,
        kilo_user_id: owner.id,
        created_on_platform: 'cloud-agent-web',
      },
      {
        session_id: 'ses_changes_personal_org',
        cloud_agent_session_id: orgSessionId,
        organization_id: organization.id,
        kilo_user_id: owner.id,
        created_on_platform: 'cloud-agent-web',
      },
    ]);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockImplementation(
      jest.requireActual<typeof SessionOwnership>('@/lib/cloud-agent/session-ownership')
        .verifyUserOwnsSessionV2ByCloudAgentId
    );
    mockGetWorktreeChanges.mockResolvedValue({ snapshot: null });
    mockRefreshWorktreeChanges.mockResolvedValue({ status: 'offline', snapshot: null });
    mockGetWorktreeFile.mockResolvedValue({ status: 'not_captured' });
    mockGetEgressAudit.mockReset().mockResolvedValue({ records: [], nextCursor: null });
  });

  describe('getEgressAudit', () => {
    it.each([{ cursor: 0, limit: 1 }, { cursor: 7, limit: 100 }, {}])(
      'authorizes personal ownership and proxies pagination without execution gates: %j',
      async pagination => {
        const headersList = new Headers({ 'x-test-client': 'audit' });
        mockVerifyUserOwnsSessionV2ByCloudAgentId.mockImplementationOnce(async () => {
          expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
          return { kiloSessionId: 'ses_changes_personal' };
        });
        await expect(
          createCaller({ user: owner, headersList }).getEgressAudit({
            cloudAgentSessionId: personalSessionId,
            ...pagination,
          })
        ).resolves.toEqual({ records: [], nextCursor: null });
        expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
          expect.anything(),
          owner.id,
          personalSessionId
        );
        expect(mockCreateControlTokenForRequest).toHaveBeenCalledWith(owner, 'cloud-agent-next', {
          headers: headersList,
          tokenSource: 'cloud-agent',
        });
        expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
        expect(mockGetEgressAudit).toHaveBeenCalledWith({
          cloudAgentSessionId: personalSessionId,
          ...pagination,
          limit: pagination.limit ?? 50,
        });
        expect(mockComputeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();
        expect(mockGetBalanceForUser).not.toHaveBeenCalled();
        expect(mockIsFeatureFlagEnabledOrDevelopment).not.toHaveBeenCalled();
      }
    );

    it.each(['foreign owner', 'organization scope', 'missing session'])(
      'denies %s before token creation or the Worker call',
      async scenario => {
        const user = scenario === 'foreign owner' ? otherUser : owner;
        const cloudAgentSessionId =
          scenario === 'organization scope'
            ? orgSessionId
            : scenario === 'missing session'
              ? 'workspace_22345678-1234-4234-9234-123456789abc'
              : personalSessionId;
        await expect(
          createCaller({ user }).getEgressAudit({ cloudAgentSessionId })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
        expect(mockGetEgressAudit).not.toHaveBeenCalled();
      }
    );

    it.each([
      { cursor: -1 },
      { limit: 101 },
      { sandboxId: 'untrusted-sandbox' },
      { organizationId: '11111111-1111-4111-8111-111111111111' },
    ])(
      'rejects invalid pagination and routing input %j before ownership lookup',
      async pagination => {
        await expect(
          createCaller({ user: owner }).getEgressAudit({
            cloudAgentSessionId: personalSessionId,
            ...pagination,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
        expect(mockGetEgressAudit).not.toHaveBeenCalled();
      }
    );

    it('validates the Worker response instead of returning invalid audit data', async () => {
      mockGetEgressAudit.mockResolvedValueOnce({ records: [], nextCursor: -1 });
      await expect(
        createCaller({ user: owner }).getEgressAudit({ cloudAgentSessionId: personalSessionId })
      ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    });

    it('strips private fields from the Worker response', async () => {
      mockGetEgressAudit.mockResolvedValueOnce({
        records: [],
        nextCursor: null,
        sandboxId: 'private-sandbox',
      });
      await expect(
        createCaller({ user: owner }).getEgressAudit({ cloudAgentSessionId: personalSessionId })
      ).resolves.toEqual({ records: [], nextCursor: null });
    });

    it('preserves Worker authorization denials rather than returning an empty page', async () => {
      mockGetEgressAudit.mockRejectedValueOnce(
        new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' })
      );
      await expect(
        createCaller({ user: owner }).getEgressAudit({ cloudAgentSessionId: personalSessionId })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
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
      cloudAgentSessionId = personalSessionId,
      expectedWorktreeId: `worktree_${string}` = worktreeId
    ) {
      const caller = createCaller({ user });
      const input = { cloudAgentSessionId, expectedWorktreeId, messageId: reviewMessageId };
      return procedure === 'sendMessage'
        ? caller.sendMessage({ ...input, payload })
        : caller.getMessageResult(input);
    }

    beforeEach(() => {
      mockGetMessageResult.mockResolvedValue({
        cloudAgentSessionId: personalSessionId,
        messageId: reviewMessageId,
        status: 'completed',
        createdAt: 1,
        acceptedAt: 1,
      });
      mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValue({
        isFree: false,
        hasUserByokAvailable: false,
      });
    });

    it('checks the exact worktree and keeps its guard out of the Worker payload', async () => {
      await call(owner);
      if (procedure === 'sendMessage') {
        expect(mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            cloudAgentSessionId: personalSessionId,
            payload,
            messageId: reviewMessageId,
          })
        );
        expect(mockSendMessage.mock.calls[0]?.[0]).not.toHaveProperty('expectedWorktreeId');
        expect(mockComputeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
          expect.objectContaining({ user: owner, modelId: payload.model })
        );
      } else {
        expect(mockGetMessageResult).toHaveBeenCalledWith({
          cloudAgentSessionId: personalSessionId,
          messageId: reviewMessageId,
        });
        expect(mockComputeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();
        expect(mockSendMessage).not.toHaveBeenCalled();
      }
    });

    it('rejects the wrong worktree before any Worker call', async () => {
      await expect(
        call(owner, personalSessionId, 'worktree_22345678-1234-4234-9234-123456789abc')
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
      expect(mockCreateCloudAgentNextClientForModel).not.toHaveBeenCalled();
    });

    it('denies other owners and cross-organization targets', async () => {
      await expect(call(otherUser)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(call(owner, orgSessionId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockGetMessageResult).not.toHaveBeenCalled();
    });

    it('rejects missing targets and non-control-plane references', async () => {
      await expect(
        call(owner, 'workspace_22345678-1234-4234-9234-123456789abc')
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(call(owner, 'agent_12345678-1234-4234-9234-123456789abc')).rejects.toMatchObject(
        { code: 'BAD_REQUEST' }
      );
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockGetMessageResult).not.toHaveBeenCalled();
    });
  });

  it('bounds follow-up prompts on the server', async () => {
    await expect(
      createCaller({ user: owner }).sendMessage({
        cloudAgentSessionId: personalSessionId,
        expectedWorktreeId: worktreeId,
        messageId: SEND_MESSAGE_ID,
        payload: {
          type: 'prompt',
          prompt: 'a'.repeat(100_001),
          mode: 'code',
          model: 'model/target',
        },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it('rechecks ownership after a saved-file session is deleted', async () => {
    const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abf';
    await db.insert(cli_sessions_v2).values({
      session_id: 'ses_changes_personal_deleted',
      cloud_agent_session_id: cloudAgentSessionId,
      kilo_user_id: owner.id,
      created_on_platform: 'cloud-agent-web',
    });
    const input = { cloudAgentSessionId, path: 'file.ts', expectedRevision: 1 };
    await expect(createCaller({ user: owner }).getWorktreeFile(input)).resolves.toEqual({
      status: 'not_captured',
    });
    await db
      .delete(cli_sessions_v2)
      .where(eq(cli_sessions_v2.cloud_agent_session_id, cloudAgentSessionId));
    mockCreateCloudAgentNextClient.mockClear();
    await expect(createCaller({ user: owner }).getWorktreeFile(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });

  describe.each(['getWorktreeChanges', 'refreshWorktreeChanges', 'getWorktreeFile'] as const)(
    '%s',
    procedure => {
      function call(user: User, cloudAgentSessionId: string) {
        const caller = createCaller({ user });
        return procedure === 'getWorktreeFile'
          ? caller.getWorktreeFile({
              cloudAgentSessionId,
              path: 'src/exact\nfile.ts',
              scope: 'uncommitted',
              expectedRevision: 7,
            })
          : caller[procedure]({ cloudAgentSessionId });
      }

      it('allows the creator in personal scope without model or rollout gates', async () => {
        const result = await call(owner, personalSessionId);
        expect(result).toEqual(
          procedure === 'getWorktreeFile'
            ? { status: 'not_captured' }
            : procedure === 'getWorktreeChanges'
              ? { snapshot: null }
              : { status: 'offline', snapshot: null }
        );
        if (procedure === 'getWorktreeFile') {
          expect(mockGetWorktreeFile).toHaveBeenCalledWith({
            cloudAgentSessionId: personalSessionId,
            path: 'src/exact\nfile.ts',
            scope: 'uncommitted',
            expectedRevision: 7,
          });
        }
        expect(mockComputeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();
        expect(mockGetBalanceForUser).not.toHaveBeenCalled();
        expect(mockIsFeatureFlagEnabledOrDevelopment).not.toHaveBeenCalled();
      });

      it('denies another creator before constructing a Worker client', async () => {
        await expect(call(otherUser, personalSessionId)).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
      });

      it('denies the same creator accessing an organization session through personal scope', async () => {
        await expect(call(owner, orgSessionId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
      });

      it('denies a missing session before constructing a Worker client', async () => {
        await expect(
          call(owner, 'workspace_12345678-1234-4234-9234-123456789abe')
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
      });

      it.each(['agent_12345678-1234-4234-9234-123456789abc', 'ses_12345678901234567890123456'])(
        'rejects legacy ID %s before ownership or Worker calls',
        async cloudAgentSessionId => {
          await expect(call(owner, cloudAgentSessionId)).rejects.toMatchObject({
            code: 'BAD_REQUEST',
          });
          expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
          expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
        }
      );
    }
  );
});

describe('cloudAgentNextRouter attachment forwarding', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValue({
      isFree: false,
      hasUserByokAvailable: false,
    });
    mockGetSession.mockResolvedValue({ model: 'kilo/paid-model' });
  });

  it('denies a session the authenticated user does not own before calling the Worker', async () => {
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce(null);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.sendMessage({
        cloudAgentSessionId: 'agent_123',
        messageId: SEND_MESSAGE_ID,
        payload: { type: 'prompt', prompt: 'Read PDF', mode: 'code', model: 'test' },
      })
    ).rejects.toThrow('Session not found or access denied');

    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it('forwards canonical document attachments when sending a message', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });
    const attachments = {
      path: '12345678-1234-4234-9234-123456789abc',
      files: ['87654321-4321-4321-8321-cba987654321.pdf'],
    };

    await caller.sendMessage({
      cloudAgentSessionId: 'agent_123',
      messageId: SEND_MESSAGE_ID,
      payload: { type: 'prompt', prompt: 'Read PDF', mode: 'code', model: 'test' },
      attachments,
    });

    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({ attachments }));
  });

  it('routes free follow-up prompt models through the balance-skip client', async () => {
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValueOnce({
      isFree: true,
      hasUserByokAvailable: false,
    });
    const caller = createCaller({ user: { id: 'user-free', is_admin: false } as User });

    await caller.sendMessage({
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
      expect.objectContaining({ modelId: 'kilo/free-model' })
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
        cloudAgentSessionId: 'agent_123',
        messageId: SEND_MESSAGE_ID,
        payload,
      });

      expect(mockGetSession).not.toHaveBeenCalled();
      expect(mockComputeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: model })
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
      cloudAgentSessionId: 'agent_123',
      messageId: SEND_MESSAGE_ID,
      payload: { type: 'command', command: 'review', arguments: '' },
    });

    expect(mockGetSession).toHaveBeenCalledWith('agent_123');
    expect(mockComputeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'kilo/free-model' })
    );
    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
      isFree: true,
      hasUserByokAvailable: false,
    });
  });

  it('keeps the balance check for command turns on paid sessions', async () => {
    mockGetSession.mockResolvedValueOnce({ model: 'kilo/paid-model' });
    const caller = createCaller({ user: { id: 'user-paid', is_admin: false } as User });

    await caller.sendMessage({
      cloudAgentSessionId: 'agent_123',
      messageId: SEND_MESSAGE_ID,
      payload: { type: 'command', command: 'review', arguments: '' },
    });

    expect(mockGetSession).toHaveBeenCalledWith('agent_123');
    expect(mockComputeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'kilo/paid-model' })
    );
    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
      isFree: false,
      hasUserByokAvailable: false,
    });
  });

  it('falls back to the balance-checked client when the session model is unavailable', async () => {
    mockGetSession.mockResolvedValueOnce({ model: undefined });
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await caller.sendMessage({
      cloudAgentSessionId: 'agent_123',
      messageId: SEND_MESSAGE_ID,
      payload: { type: 'command', command: 'review', arguments: '' },
    });

    expect(mockGetSession).toHaveBeenCalledWith('agent_123');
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
      cloudAgentSessionId: 'agent_123',
      messageId: SEND_MESSAGE_ID,
      payload: { type: 'command', command: 'review', arguments: '' },
    });

    expect(mockGetSession).toHaveBeenCalledWith('agent_123');
    expect(mockComputeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
      isFree: false,
      hasUserByokAvailable: false,
    });
    expect(mockSendMessage).toHaveBeenCalled();
  });

  it('signs Cloud Agent document uploads with the authenticated user scope', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });
    await caller.getAttachmentUploadUrl({
      messageUuid: '12345678-1234-4234-9234-123456789abc',
      attachmentId: '87654321-4321-4321-8321-cba987654321',
      contentType: 'application/pdf',
      contentLength: 42,
    });

    expect(mockGenerateCloudAgentAttachmentUploadUrl).toHaveBeenCalledWith({
      userId: 'user-1',
      messageUuid: '12345678-1234-4234-9234-123456789abc',
      attachmentId: '87654321-4321-4321-8321-cba987654321',
      contentType: 'application/pdf',
      contentLength: 42,
    });
  });

  it('presigns Cloud Agent attachment downloads with the caller-scoped key prefix', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });
    await caller.getAttachmentDownloadUrl({
      messageUuid: '12345678-1234-4234-9234-123456789abc',
      filename: '87654321-4321-4321-8321-cba987654321.kilo',
    });

    expect(mockGenerateCloudAgentAttachmentDownloadUrl).toHaveBeenCalledWith({
      userId: 'user-1',
      messageUuid: '12345678-1234-4234-9234-123456789abc',
      filename: '87654321-4321-4321-8321-cba987654321.kilo',
    });
  });

  it('rejects a deny-listed extension before reaching the presign helper', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.getAttachmentDownloadUrl({
        messageUuid: '12345678-1234-4234-9234-123456789abc',
        filename: '87654321-4321-4321-8321-cba987654321.exe',
      })
    ).rejects.toThrow();
    expect(mockGenerateCloudAgentAttachmentDownloadUrl).not.toHaveBeenCalled();
  });

  it('rejects a filename that violates the relaxed-regex shape', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.getAttachmentDownloadUrl({
        messageUuid: '12345678-1234-4234-9234-123456789abc',
        filename: 'not-a-uuid.kilo',
      })
    ).rejects.toThrow();
    expect(mockGenerateCloudAgentAttachmentDownloadUrl).not.toHaveBeenCalled();
  });
});

describe('cloudAgentNextRouter personal read control token', () => {
  const user = { id: 'user-verified-read', is_admin: false } as User;
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const readRoutes = [
    ['getWorktreeChanges', () => mockGetWorktreeChanges],
    ['getBackgroundActivity', () => mockGetBackgroundActivity],
    ['getAgentBoard', () => mockGetAgentBoard],
  ] as const;

  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifiedBrowserReadToken.mockReset().mockResolvedValue(null);
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValue({
      isFree: false,
      hasUserByokAvailable: false,
    });
    mockGetSession.mockResolvedValue({ model: 'kilo/paid-model' });
    mockGetWorktreeChanges.mockResolvedValue({ snapshot: null });
    mockRefreshWorktreeChanges.mockResolvedValue({ status: 'offline', snapshot: null });
    mockGetWorktreeFile.mockResolvedValue({ status: 'not_captured' });
    mockGetBackgroundActivity.mockResolvedValue(null);
    mockGetAgentBoard.mockResolvedValue(null);
  });

  afterEach(() => {
    mockVerifiedBrowserReadToken.mockReset().mockResolvedValue(null);
  });

  it.each(readRoutes)(
    '%s reads with the verified browser-session token and skips the fresh mint',
    async (procedure, readMock) => {
      mockVerifiedBrowserReadToken.mockResolvedValue('verified-read-token');
      const headersList = new Headers();

      await createCaller({ user, headersList })[procedure]({ cloudAgentSessionId });

      expect(mockVerifiedBrowserReadToken).toHaveBeenCalledWith(
        expect.objectContaining({ user, headersList })
      );
      expect(mockCreateControlTokenForRequest).not.toHaveBeenCalled();
      expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('verified-read-token');
      expect(readMock()).toHaveBeenCalledTimes(1);
    }
  );

  it.each(readRoutes)(
    '%s falls back to the fresh mint when the verified token is unavailable',
    async (procedure, readMock) => {
      const headersList = new Headers();

      await createCaller({ user, headersList })[procedure]({ cloudAgentSessionId });

      expect(mockVerifiedBrowserReadToken).toHaveBeenCalledTimes(1);
      expect(mockCreateControlTokenForRequest).toHaveBeenCalledWith(user, 'cloud-agent-next', {
        headers: headersList,
        tokenSource: 'cloud-agent',
      });
      expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
      expect(readMock()).toHaveBeenCalledTimes(1);
    }
  );

  const caller = () => createCaller({ user, headersList: new Headers() });

  it.each([
    ['refreshWorktreeChanges', () => caller().refreshWorktreeChanges({ cloudAgentSessionId })],
    [
      'getWorktreeFile',
      () => caller().getWorktreeFile({ cloudAgentSessionId, path: 'file.ts', expectedRevision: 1 }),
    ],
    [
      'sendMessage',
      () =>
        caller().sendMessage({
          cloudAgentSessionId,
          messageId: SEND_MESSAGE_ID,
          payload: { type: 'prompt', prompt: 'hello', mode: 'code', model: 'test' },
        }),
    ],
  ] as const)('%s keeps the fresh control token', async (_procedure, call) => {
    mockVerifiedBrowserReadToken.mockResolvedValue('verified-read-token');

    await call();

    expect(mockVerifiedBrowserReadToken).not.toHaveBeenCalled();
    expect(mockCreateControlTokenForRequest).toHaveBeenCalledTimes(1);
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalledWith('verified-read-token');
  });
});

describe('cloudAgentNextRouter send attachment ledger', () => {
  const userId = `oauth/ledger-send-${crypto.randomUUID()}`;
  const messageUuid = '12345678-1234-4234-9234-123456789abc';
  const attachmentId = '87654321-4321-4321-8321-cba987654321';
  const file = `${attachmentId}.pdf`;
  const attachments = { path: messageUuid, files: [file] };
  const objectKey = `${userId}/cloud-agent/${messageUuid}/${file}`;
  const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();

  async function insertLedgerRow(
    status: 'pending' | 'linked' | 'reaped',
    expiresAt = future
  ): Promise<void> {
    await db.insert(cloud_agent_pending_uploads).values({
      id: crypto.randomUUID(),
      kilo_user_id: userId,
      object_key: objectKey,
      message_uuid: messageUuid,
      attachment_id: attachmentId,
      byte_size: 42,
      status,
      expires_at: expiresAt,
    });
  }

  async function readStatus(): Promise<string | undefined> {
    const rows = await db
      .select({ status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.object_key, objectKey));
    return rows[0]?.status;
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    mockSendMessage.mockReset();
    mockSendMessage.mockResolvedValue({
      cloudAgentSessionId: 'agent_123',
      status: 'started',
      streamUrl: '/stream',
      messageId: SEND_MESSAGE_ID,
      delivery: 'sent',
    });
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValue({
      isFree: false,
      hasUserByokAvailable: false,
    });
    mockGetSession.mockResolvedValue({ model: 'kilo/paid-model' });
    await db
      .delete(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.object_key, objectKey));
  });

  afterAll(async () => {
    await db
      .delete(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.object_key, objectKey));
  });

  it('refuses a send whose attachment object the ledger already released', async () => {
    await insertLedgerRow('reaped', past);
    const caller = createCaller({ user: { id: userId, is_admin: false } as User });

    await expect(
      caller.sendMessage({
        cloudAgentSessionId: 'agent_123',
        messageId: SEND_MESSAGE_ID,
        payload: { type: 'prompt', prompt: 'Read the attachment', mode: 'code', model: 'test' },
        attachments,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Attachment upload expired. Add the file again to send it.',
    });

    expect(mockSendMessage).not.toHaveBeenCalled();
    // The refusal rolls the link back, so there is nothing to hand back.
    expect(mockReleaseRefusedSend).not.toHaveBeenCalled();
  });

  it('links the attachment rows before the worker accepts the send', async () => {
    await insertLedgerRow('pending');
    const caller = createCaller({ user: { id: userId, is_admin: false } as User });

    await expect(
      caller.sendMessage({
        cloudAgentSessionId: 'agent_123',
        messageId: SEND_MESSAGE_ID,
        payload: { type: 'prompt', prompt: 'Read the attachment', mode: 'code', model: 'test' },
        attachments,
      })
    ).resolves.toMatchObject({ messageId: SEND_MESSAGE_ID });

    expect(mockSendMessage).toHaveBeenCalledWith(expect.objectContaining({ attachments }));
    expect(mockReleaseRefusedSend).not.toHaveBeenCalled();
    expect(await readStatus()).toBe('linked');
  });

  it('keeps the attachment rows linked when the worker rejects the send', async () => {
    await insertLedgerRow('pending');
    mockSendMessage.mockRejectedValueOnce(new TRPCClientError('worker unavailable'));
    const caller = createCaller({ user: { id: userId, is_admin: false } as User });

    await expect(
      caller.sendMessage({
        cloudAgentSessionId: 'agent_123',
        messageId: SEND_MESSAGE_ID,
        payload: { type: 'prompt', prompt: 'Read the attachment', mode: 'code', model: 'test' },
        attachments,
      })
    ).rejects.toThrow('worker unavailable');

    expect(mockReleaseRefusedSend).toHaveBeenCalledWith({
      attachments,
      error: expect.any(TRPCClientError),
      kiloUserId: userId,
      linkedObjectKeys: attachments.files.map(
        file => `${userId}/cloud-agent/${attachments.path}/${file}`
      ),
    });
    expect(await readStatus()).toBe('linked');
  });

  it('requires a client message id before calling the worker', async () => {
    await insertLedgerRow('pending');
    const caller = createCaller({ user: { id: userId, is_admin: false } as User });

    await expect(
      caller.sendMessage(
        // Omit the required message id to prove the input schema rejects it.
        {
          cloudAgentSessionId: 'agent_123',
          payload: { type: 'prompt', prompt: 'No id', mode: 'code', model: 'test' },
        } as never
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(await readStatus()).toBe('pending');
  });
});

describe('cloudAgentNextRouter prepare attachment ledger', () => {
  const userId = `oauth/ledger-prepare-${crypto.randomUUID()}`;
  const messageUuid = '22345678-1234-4234-9234-123456789abc';
  const attachmentId = '97654321-4321-4321-8321-cba987654321';
  const file = `${attachmentId}.pdf`;
  const attachments = { path: messageUuid, files: [file] };
  const objectKey = `${userId}/cloud-agent/${messageUuid}/${file}`;
  const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const prepareInput = {
    prompt: 'Summarize the attachment',
    mode: 'code',
    model: 'kilo/test-model',
    githubRepo: 'acme/repo',
    attachments,
  };
  // This suite asserts on the ledger records themselves, so it runs the real
  // helper instead of the module mock the send suite asserts on.
  const realReleaseRefusedSend = jest.requireActual<typeof ReleaseRefusedSendModule>(
    '@/lib/cloud-agent-next/release-refused-send'
  ).releaseRefusedSend;

  function workerRefusal(code: string, httpStatus: number, message: string) {
    return new TRPCClientError(message, {
      result: { error: { code: -32000, message, data: { code, httpStatus } } },
    });
  }

  async function readStatus(): Promise<string | undefined> {
    const rows = await db
      .select({ status: cloud_agent_pending_uploads.status })
      .from(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.object_key, objectKey));
    return rows[0]?.status;
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    mockPrepareSession.mockReset();
    mockPrepareSession.mockResolvedValue({
      cloudAgentSessionId: 'agent_123',
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockReleaseRefusedSend.mockReset();
    mockReleaseRefusedSend.mockImplementation(realReleaseRefusedSend);
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValue({
      isFree: false,
      hasUserByokAvailable: false,
    });
    await db
      .delete(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.object_key, objectKey));
    await db.insert(cloud_agent_pending_uploads).values({
      id: crypto.randomUUID(),
      kilo_user_id: userId,
      object_key: objectKey,
      message_uuid: messageUuid,
      attachment_id: attachmentId,
      byte_size: 42,
      status: 'pending',
      expires_at: future,
    });
  });

  afterAll(async () => {
    mockReleaseRefusedSend.mockReset();
    await db
      .delete(cloud_agent_pending_uploads)
      .where(eq(cloud_agent_pending_uploads.object_key, objectKey));
  });

  it('keeps the ledger rows accounted while a prepare the worker declines does not dispatch', async () => {
    const refusal = workerRefusal(
      'BAD_REQUEST',
      400,
      'Selected model is not available for this cloud agent session'
    );
    mockPrepareSession.mockRejectedValueOnce(refusal);
    const caller = createCaller({ user: { id: userId, is_admin: false } as User });

    await expect(caller.prepareSession(prepareInput)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Selected model is not available for this cloud agent session',
    });

    expect(mockReleaseRefusedSend).toHaveBeenCalledWith({
      attachments,
      error: refusal,
      kiloUserId: userId,
      linkedObjectKeys: [objectKey],
    });
    expect(await readStatus()).toBe('pending');
  });

  it('keeps the attachment rows linked for an accepted prepare', async () => {
    const caller = createCaller({ user: { id: userId, is_admin: false } as User });

    await expect(caller.prepareSession(prepareInput)).resolves.toMatchObject({
      cloudAgentSessionId: 'agent_123',
    });

    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ attachments }));
    expect(mockReleaseRefusedSend).not.toHaveBeenCalled();
    expect(await readStatus()).toBe('linked');
  });

  it('keeps the attachment rows linked when the prepare outcome is unknown', async () => {
    mockPrepareSession.mockRejectedValueOnce(new TRPCClientError('worker unavailable'));
    const caller = createCaller({ user: { id: userId, is_admin: false } as User });

    await expect(caller.prepareSession(prepareInput)).rejects.toThrow('worker unavailable');

    expect(await readStatus()).toBe('linked');
  });
});

describe('cloudAgentNextRouter.cancelQueuedMessage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockCancelQueuedMessage.mockResolvedValue({ dropped: true });
  });

  it('denies canceling a queued message on a session the user does not own', async () => {
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce(null);
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.cancelQueuedMessage({
        sessionId: 'agent_123',
        messageId: 'msg_123456789abc123456789ABCDE',
      })
    ).rejects.toThrow('Session not found or access denied');

    expect(mockCancelQueuedMessage).not.toHaveBeenCalled();
  });
});

describe('cloudAgentNextRouter.getSandboxStatus', () => {
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const user = { id: 'oauth/provider:status-owner', is_admin: false } as User;
  const snapshot = {
    status: 'sleeping',
    provider: 'Vercel',
    observedAt: 1_800_000_000_000,
    detailCode: 'sandbox_stopped',
    inactivityTimeoutMs: 300_000,
    estimatedSleepAt: null,
  } satisfies SandboxStatusSnapshot;

  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockReset().mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockGetSandboxStatus.mockReset().mockResolvedValue(snapshot);
  });

  it('authorizes personal creator access before contacting the Worker without balance checks', async () => {
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockImplementationOnce(async () => {
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
      expect(mockGetSandboxStatus).not.toHaveBeenCalled();
      return { kiloSessionId: 'ses_12345678901234567890123456' };
    });
    await expect(createCaller({ user }).getSandboxStatus({ cloudAgentSessionId })).resolves.toEqual(
      snapshot
    );
    expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
      expect.anything(),
      user.id,
      cloudAgentSessionId
    );
    expect(mockGetSandboxStatus).toHaveBeenCalledWith(cloudAgentSessionId);
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
    expect(mockCreateCloudAgentNextClientForModel).not.toHaveBeenCalled();
    expect(mockComputeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();
    expect(mockGetBalanceForUser).not.toHaveBeenCalled();
  });

  it.each([
    'agent_12345678-1234-4234-9234-123456789abc',
    'ses_12345678901234567890123456',
    'workspace_',
    'workspace_pending',
    'workspace_../../private',
    `${cloudAgentSessionId} `,
    '',
  ])('rejects invalid reference %s before ownership or Worker lookup', async invalidId => {
    await expect(
      createCaller({ user }).getSandboxStatus({ cloudAgentSessionId: invalidId })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
    expect(mockGetSandboxStatus).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });

  it.each([
    'provider',
    'ownerId',
    'userId',
    'organizationId',
    'sandboxId',
    'observedAt',
    'inactivityTimeoutMs',
    'estimatedSleepAt',
  ])('rejects caller override %s', async field => {
    const input = { cloudAgentSessionId, [field]: 'private-override' };
    await expect(createCaller({ user }).getSandboxStatus(input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
    expect(mockGetSandboxStatus).not.toHaveBeenCalled();
  });

  it('keeps inaccessible personal or organization sessions denied before status', async () => {
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce(null);
    await expect(
      createCaller({ user }).getSandboxStatus({ cloudAgentSessionId })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Session not found or access denied',
    });
    expect(mockGetSandboxStatus).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });

  it('fails closed without leaking unavailable authorization storage diagnostics', async () => {
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockRejectedValueOnce(
      new Error('private-database-diagnostics')
    );
    await expect(
      createCaller({ user }).getSandboxStatus({ cloudAgentSessionId })
    ).rejects.toMatchObject({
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
    await expect(
      createCaller({ user }).getSandboxStatus({ cloudAgentSessionId })
    ).rejects.toMatchObject({ code });
  });

  it('returns a retryable error when the Worker read stalls past the mobile read budget', async () => {
    jest.useFakeTimers();
    try {
      mockGetSandboxStatus.mockImplementationOnce(() => new Promise(() => {}));
      const response = createCaller({
        user,
        controlPlaneStartedAt: performance.now(),
      })
        .getSandboxStatus({ cloudAgentSessionId })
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

  it('strips unexpected client fields at the web output boundary', async () => {
    mockGetSandboxStatus.mockResolvedValueOnce({
      ...snapshot,
      credentials: 'private-token',
      sandboxId: 'private-runtime',
    } as SandboxStatusSnapshot);
    const response = await createCaller({ user }).getSandboxStatus({ cloudAgentSessionId });
    expect(response).toEqual(snapshot);
    expect(JSON.stringify(response)).not.toContain('private');
  });
});

describe('cloudAgentNextRouter helper procedures', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    { balance: 1, isEligible: true, accessLevel: 'full' as const },
    { balance: 0.99, isEligible: false, accessLevel: 'limited' as const },
  ])('reports eligibility for a $balance balance', async ({ balance, isEligible, accessLevel }) => {
    mockGetBalanceForUser.mockResolvedValue({ balance });
    const user = { id: 'user-eligibility', is_admin: false } as User;
    const caller = createCaller({ user });

    await expect(caller.checkEligibility()).resolves.toEqual({
      balance,
      minBalance: 1,
      isEligible,
      accessLevel,
    });
    expect(mockGetBalanceForUser).toHaveBeenCalledWith(user);
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });

  it.each([
    ['GitHub', 'listGitHubRepositories', mockFetchGitHubRepositoriesForUser, 'github'],
    ['GitLab', 'listGitLabRepositories', mockFetchGitLabRepositoriesForUser, 'gitlab'],
  ] as const)(
    'lists %s repositories without creating a runtime client',
    async (_, method, fetchRepositories, platform) => {
      const repositories = {
        repositories: [],
        integrationInstalled: true,
        syncedAt: null,
      };
      fetchRepositories.mockResolvedValue(repositories);
      const caller = createCaller({ user: { id: 'user-repositories', is_admin: false } as User });

      await expect(caller[method]({ forceRefresh: true })).resolves.toEqual(repositories);
      expect(fetchRepositories).toHaveBeenCalledWith('user-repositories', true);
      expect(mockFetchRepositoryUsageByKey).toHaveBeenCalledWith({
        userId: 'user-repositories',
        organizationId: null,
      });
      expect(mockSortRepositoriesByUsage).toHaveBeenCalledWith({
        platform,
        repositories: [],
        usageByKey: null,
      });
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['GitHub', 'listGitHubRepositories', mockFetchGitHubRepositoriesForUser],
    ['GitLab', 'listGitLabRepositories', mockFetchGitLabRepositoriesForUser],
  ] as const)(
    'forwards request headers when ranking personal %s repositories',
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
        user: { id: 'user-repositories', is_admin: false } as User,
        headersList,
      });

      await caller[method]({ forceRefresh: false });

      expect(mockFetchRepositoryUsageByKey).toHaveBeenCalledWith({
        userId: 'user-repositories',
        organizationId: null,
        headersList,
      });
    }
  );

  it('filters personal repositories before usage lookup and omits pagination metadata for legacy callers', async () => {
    const repositories = [
      { id: 1, name: 'api', fullName: 'Acme/API', private: false },
      { id: 2, name: 'web', fullName: 'acme/web', private: true },
      { id: 3, name: 'cafe', fullName: 'acme/Café', private: false },
    ];
    mockFetchGitHubRepositoriesForUser.mockResolvedValue({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
    });
    const caller = createCaller({ user: { id: 'user-repositories', is_admin: false } as User });

    const filtered = await caller.listGitHubRepositories({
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
    mockFetchGitHubRepositoriesForUser.mockResolvedValue({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
    });
    const legacy = await caller.listGitHubRepositories({ forceRefresh: false, offset: 0 });
    expect(legacy).toEqual({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
    });
    expect(legacy).not.toHaveProperty('totalCount');
    expect(legacy).not.toHaveProperty('hasMore');
  });

  it('paginates personal repositories after usage ordering', async () => {
    const repositories = [
      { id: 1, name: 'repo-1', fullName: 'acme/repo-1', private: false },
      { id: 2, name: 'repo-2', fullName: 'acme/repo-2', private: false },
      { id: 3, name: 'repo-3', fullName: 'acme/repo-3', private: false },
      { id: 4, name: 'repo-4', fullName: 'acme/repo-4', private: false },
    ];
    const ordered = [repositories[3], repositories[2], repositories[1], repositories[0]];
    mockFetchGitHubRepositoriesForUser.mockResolvedValue({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
    });
    mockFetchRepositoryUsageByKey.mockResolvedValueOnce(new Map());
    mockSortRepositoriesByUsage.mockImplementationOnce((() => ordered) as never);
    const caller = createCaller({ user: { id: 'user-repositories', is_admin: false } as User });

    const result = await caller.listGitHubRepositories({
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

  it('passes the GitLab instance URL to repository ranking', async () => {
    const repositories = [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }];
    mockFetchGitLabRepositoriesForUser.mockResolvedValue({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
      instanceUrl: 'https://gitlab.example.com',
    });
    const caller = createCaller({ user: { id: 'user-repositories', is_admin: false } as User });

    await caller.listGitLabRepositories({ forceRefresh: false });

    expect(mockSortRepositoriesByUsage).toHaveBeenCalledWith({
      platform: 'gitlab',
      repositories,
      usageByKey: null,
      gitlabInstanceUrl: 'https://gitlab.example.com',
    });
  });

  it('does not expose the GitLab instance URL in the output shape', async () => {
    mockFetchGitLabRepositoriesForUser.mockResolvedValue({
      repositories: [],
      integrationInstalled: true,
      syncedAt: null,
      instanceUrl: 'https://gitlab.example.com',
    });
    const caller = createCaller({ user: { id: 'user-repositories', is_admin: false } as User });

    const result = await caller.listGitLabRepositories({ forceRefresh: false });

    expect(result).toEqual({ repositories: [], integrationInstalled: true, syncedAt: null });
    expect(result).not.toHaveProperty('instanceUrl');
  });

  it('propagates provider fetch errors without swallowing them', async () => {
    mockFetchGitHubRepositoriesForUser.mockRejectedValueOnce(new Error('provider down'));
    const caller = createCaller({ user: { id: 'user-repositories', is_admin: false } as User });

    await expect(caller.listGitHubRepositories({ forceRefresh: false })).rejects.toThrow(
      'provider down'
    );
    expect(mockSortRepositoriesByUsage).not.toHaveBeenCalled();
  });

  it('does not strip platformIntegrationId/githubAppType from GitHub repositories in the response', async () => {
    // Regression test: the tRPC .output() schema previously omitted these
    // fields, so Zod silently stripped them even though the picker (and its
    // "Select the GitHub repository again" guard) depends on them.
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
    mockFetchGitHubRepositoriesForUser.mockResolvedValue({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
    });
    const caller = createCaller({ user: { id: 'user-repositories', is_admin: false } as User });

    await expect(caller.listGitHubRepositories({ forceRefresh: false })).resolves.toEqual({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
    });
  });
});

describe('cloudAgentNextRouter.getSandboxSelectionOptions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('forwards personal capability discovery with the caller token', async () => {
    const capabilities: SandboxSelectionCapabilities = {
      enabled: true,
      defaultDestination: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
      options: [{ allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') }],
    };
    mockGetSandboxSelectionOptions.mockResolvedValueOnce(capabilities);
    const caller = createCaller({ user: { id: 'oauth/user', is_admin: false } as User });

    await expect(caller.getSandboxSelectionOptions({})).resolves.toEqual(capabilities);
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
    expect(mockGetSandboxSelectionOptions).toHaveBeenCalledWith({});
  });

  it.each([false, true])('ignores retired personal devcontainer context %s', async devcontainer => {
    mockGetSandboxSelectionOptions.mockResolvedValueOnce({ enabled: false, options: [] });
    const caller = createCaller({ user: { id: 'oauth/user', is_admin: false } as User });

    await expect(caller.getSandboxSelectionOptions({ devcontainer })).resolves.toEqual({
      enabled: false,
      options: [],
    });
    expect(mockGetSandboxSelectionOptions).toHaveBeenCalledWith({});
  });

  it('propagates Worker-disabled selection without granting a capability', async () => {
    mockGetSandboxSelectionOptions.mockResolvedValueOnce({ enabled: false, options: [] });
    const caller = createCaller({ user: { id: 'admin-user', is_admin: true } as User });

    await expect(caller.getSandboxSelectionOptions({})).resolves.toEqual({
      enabled: false,
      options: [],
    });
  });
});

describe('cloudAgentNextRouter.prepareSession', () => {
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

  it('derives browser provenance when the authenticated request is not mobile', async () => {
    const caller = createCaller({
      user: { id: 'user-browser', is_admin: false } as User,
      headersList: new Headers({ 'x-kilo-client': 'web' }),
    });

    await caller.prepareSession({
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
      autoInitiate: true,
    });

    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ createdOnPlatform: 'cloud-agent-web', clientProvenance: 'browser' })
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

  it('derives mobile provenance from authenticated headers even when public input attempts to forge browser provenance', async () => {
    const caller = createCaller({
      user: { id: 'user-mobile', is_admin: false } as User,
      headersList: new Headers({
        'x-kilo-client': 'mobile',
        'x-kilo-app-platform': 'ios',
        'x-kilo-app-version': '1.0.0',
      }),
    });

    await caller.prepareSession({
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
      autoInitiate: true,
      clientProvenance: 'browser',
    } as z.infer<typeof personalPrepareSessionNextSchema>);

    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ createdOnPlatform: 'cloud-agent-web', clientProvenance: 'mobile' })
    );
  });

  it('forwards the GitHub connection that owns the selected repository', async () => {
    const integrationId = '123e4567-e89b-12d3-a456-426614174040';
    mockResolveGitHubIntegrationIdForRepository.mockResolvedValueOnce(integrationId);
    const caller = createCaller({ user: { id: 'user-repo', is_admin: false } as User });

    await caller.prepareSession({
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
    });

    expect(mockResolveGitHubIntegrationIdForRepository).toHaveBeenCalledWith(
      { type: 'user', id: 'user-repo' },
      'acme/repo'
    );
    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ githubRepo: 'acme/repo', githubIntegrationId: integrationId })
    );
  });

  it('keeps an explicitly supplied GitHub connection without resolving another', async () => {
    const supplied = '123e4567-e89b-12d3-a456-426614174041';
    const caller = createCaller({ user: { id: 'user-repo', is_admin: false } as User });

    await caller.prepareSession({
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
    const caller = createCaller({ user: { id: 'user-repo', is_admin: false } as User });

    await caller.prepareSession({
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
    });

    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.not.objectContaining({ githubIntegrationId: expect.anything() })
    );
  });

  it('rejects devcontainer sessions when the feature flag is disabled', async () => {
    mockIsFeatureFlagEnabledOrDevelopment.mockResolvedValue(false);
    const caller = createCaller({
      user: { id: 'user-1', is_admin: true } as User,
    });

    await expect(
      caller.prepareSession({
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

  it('rejects personal Bitbucket sessions before constructing a Cloud Agent client', async () => {
    const caller = createCaller({
      user: { id: 'user-1', is_admin: false } as User,
    });

    await expect(
      caller.prepareSession({
        prompt: 'Inspect the repository',
        mode: 'code',
        model: 'kilo/test-model',
        bitbucketRepo: {
          fullName: 'acme/api',
          workspaceUuid: '11111111-1111-4111-8111-111111111111',
          repositoryUuid: '22222222-2222-4222-8222-222222222222',
        },
        autoInitiate: true,
        devcontainer: false,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  const sandboxInput = {
    prompt: 'Test prompt',
    mode: 'code',
    model: 'kilo/test-model',
    githubRepo: 'acme/repo',
  };

  it('returns a non-retryable HTTP 503 when auto-initiated admission is unconfirmed', async () => {
    const { cloudAgentNextRouter } = await import('./cloud-agent-next-router');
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
      router: cloudAgentNextRouter,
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
      expect.objectContaining({ autoInitiate: true })
    );
  });

  it('relays a retryable authorization-unavailable prepare failure as an HTTP 503', async () => {
    const { cloudAgentNextRouter } = await import('./cloud-agent-next-router');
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
        body: JSON.stringify(sandboxInput),
      }),
      router: cloudAgentNextRouter,
      createContext: async () => ({ user: { id: 'user-1', is_admin: false } as User }),
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { message, data: { code: 'SERVICE_UNAVAILABLE' } },
    });
  });

  it('rejects an initialPayload prompt over the shared cap before constructing a Cloud Agent client', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.prepareSession({
        prompt: 'Inspect the repository',
        mode: 'code',
        model: 'kilo/test-model',
        githubRepo: 'acme/repo',
        autoInitiate: true,
        initialPayload: {
          type: 'prompt',
          prompt: 'x'.repeat(CLOUD_AGENT_PROMPT_MAX_LENGTH + 1),
          mode: 'code',
          model: 'kilo/test-model',
        },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it.each([
    { egressAudit: false },
    { egressAudit: true },
    { egressMode: 'unrestricted' as const, egressAudit: false },
    { egressMode: 'unrestricted' as const, egressAudit: true },
    { egressMode: 'allowlist' as const, egressAudit: true },
  ])('forwards personal prepare audit settings: %j', async policy => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });
    await caller.prepareSession({ ...sandboxInput, ...policy });
    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(expect.objectContaining(policy));
  });

  it.each(SELECTABLE_SANDBOX_ALLOCATIONS)(
    'forwards the normalized legacy personal sandbox preset %s',
    async sandboxAllocation => {
      const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

      await caller.prepareSession({ ...sandboxInput, sandboxAllocation });

      expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          sandboxAllocation: getSandboxAllocationRequest(sandboxAllocation),
        })
      );
    }
  );

  it.each([
    ...SELECTABLE_SANDBOX_ALLOCATIONS.map(allocation => getSandboxAllocationRequest(allocation)),
  ] satisfies SelectableSandboxAllocationRequest[])(
    'forwards a structured personal sandbox destination without changing its account: %j',
    async sandboxAllocation => {
      const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

      await caller.prepareSession({ ...sandboxInput, sandboxAllocation });

      expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ sandboxAllocation })
      );
      expect(mockGetSandboxSelectionOptions).not.toHaveBeenCalled();
    }
  );

  it('keeps Default omitted on personal prepares', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await caller.prepareSession(sandboxInput);

    expect(mockPrepareSession).toHaveBeenCalledTimes(1);
    expect(mockPrepareSession.mock.calls[0][0]).not.toHaveProperty('sandboxAllocation');
  });

  it('rejects an invalid personal preset before calling the Worker', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(
      caller.prepareSession({
        ...sandboxInput,
        sandboxAllocation: 'vercel-medium' as SelectableSandboxAllocation,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('rejects explicit personal presets with dev containers before calling the Worker', async () => {
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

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

  it('rejects retired devcontainer sessions even when the feature flag is enabled', async () => {
    mockIsFeatureFlagEnabledOrDevelopment.mockResolvedValue(true);
    const caller = createCaller({
      user: { id: 'user-2', is_admin: false } as User,
    });

    await expect(
      caller.prepareSession({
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
    const caller = createCaller({
      user: { id: 'user-free', is_admin: false } as User,
    });

    await caller.prepareSession({
      prompt: 'Test prompt',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
      autoInitiate: true,
      devcontainer: false,
    });

    expect(mockComputeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'kilo/test-model' })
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
    const caller = createCaller({
      user: { id: 'user-byok', is_admin: false } as User,
    });

    await caller.prepareSession({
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

  it('routes paid models the user has no BYOK key for through the model-aware helper with a paid eligibility', async () => {
    const caller = createCaller({
      user: { id: 'user-paid', is_admin: false } as User,
    });

    await caller.prepareSession({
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

  it('forwards a clone-only browser workspace continuation to the Worker', async () => {
    const caller = createCaller({
      user: { id: 'user-1', is_admin: false } as User,
    });
    const cloneFromKiloSessionId = 'ses_12345678901234567890123456';

    await caller.prepareSession({
      cloneFromKiloSessionId,
      workspaceContinuation: true,
      autoInitiate: true,
      operationKey: '12345678-1234-4234-9234-123456789abc',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
      devcontainer: false,
    });

    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        cloneFromKiloSessionId,
        workspaceContinuation: true,
        clientProvenance: 'browser',
        createdOnPlatform: 'cloud-agent-web',
      })
    );
    expect(mockPrepareSession.mock.calls[0]?.[0]).not.toHaveProperty('initialPayload');
  });

  it('forwards cloneUpToMessageId to the Worker', async () => {
    const caller = createCaller({
      user: { id: 'user-1', is_admin: false } as User,
    });
    const cloneUpToMessageId = 'msg_12345678901212345678901234';

    await caller.prepareSession({
      cloneFromKiloSessionId: 'ses_12345678901234567890123456',
      cloneUpToMessageId,
      autoInitiate: true,
      operationKey: '12345678-1234-4234-9234-123456789abc',
      mode: 'code',
      model: 'kilo/test-model',
      githubRepo: 'acme/repo',
      devcontainer: false,
    });

    expect(mockPrepareSession.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ cloneUpToMessageId })
    );
  });
});

describe('cloudAgentNextRouter Worker error codes', () => {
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
          prompt: 'Test prompt',
          mode: 'code',
          model: 'kilo/test-model',
          githubRepo: 'acme/repo',
          autoInitiate: true,
        });
      case 'initiateFromPreparedSession':
        mockInitiateFromPreparedSession.mockRejectedValueOnce(error);
        return caller.initiateFromPreparedSession({ cloudAgentSessionId: 'agent_123' });
      case 'sendMessage':
        mockSendMessage.mockRejectedValueOnce(error);
        return caller.sendMessage({
          cloudAgentSessionId: 'agent_123',
          messageId: SEND_MESSAGE_ID,
          payload: { type: 'prompt', prompt: 'Hello', mode: 'code', model: 'kilo/test-model' },
        });
    }
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    mockComputeCloudAgentNextBalanceCheckEligibility.mockResolvedValue({
      isFree: false,
      hasUserByokAvailable: false,
    });
  });

  it('returns forbidden for a revoked send without trying to send again', async () => {
    const error = workerError('FORBIDDEN', 403, 'Runtime authorization denied');
    const thrown = await callWithWorkerError('sendMessage', error).catch((e: unknown) => e);

    expect(thrown).toBeInstanceOf(TRPCError);
    expect(thrown).toMatchObject({ code: 'FORBIDDEN', message: 'Runtime authorization denied' });
    expect(getHTTPStatusCodeFromError(thrown as TRPCError)).toBe(403);
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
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

describe('cloudAgentNextRouter.createWorktreeChat', () => {
  const uuid = '12345678-1234-4234-9234-123456789abc';
  const sourceKiloSessionId = 'ses_12345678901234567890123456';
  const result = {
    kiloSessionId: 'ses_abcdefghijklmnopqrstuvwxyz',
    cloudAgentSessionId: `workspace_${uuid}` as const,
    worktreeId: `worktree_${uuid}` as const,
    replayed: true,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockCreateWorktreeChat.mockResolvedValue(result);
  });

  it('forwards only the authenticated owner and canonical sibling action to the shared operation', async () => {
    const user = { id: 'oauth/github|owner', is_admin: false } as User;
    const headersList = new Headers({ 'x-kilo-client': 'web' });
    const caller = createCaller({ user, headersList });

    await expect(
      caller.createWorktreeChat({ sourceKiloSessionId, operationKey: uuid })
    ).resolves.toEqual(result);

    expect(mockCreateWorktreeChat).toHaveBeenCalledWith({
      user,
      headersList,
      sourceKiloSessionId,
      operationKey: uuid,
      browser: {
        scopedUtsBrowserSession: undefined,
        webSessionId: undefined,
        utsBrowserSession: undefined,
      },
    });
  });

  it.each([
    { sourceKiloSessionId: 'ses_invalid', operationKey: uuid },
    { sourceKiloSessionId, operationKey: 'invalid-uuid' },
    { sourceKiloSessionId, operationKey: uuid, clientProvenance: 'browser' },
  ])('rejects malformed or untrusted public input %j', async input => {
    const caller = createCaller({ user: { id: 'owner', is_admin: false } as User });

    await expect(caller.createWorktreeChat(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockCreateWorktreeChat).not.toHaveBeenCalled();
  });
});

describe('cloudAgentNextRouter.createPreview', () => {
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const user = { id: 'oauth/preview-owner', is_admin: false } as User;
  const previewEntry = {
    url: 'https://worker.example.test/preview/open?ticket=ticket',
    expiresAt: 2_000_000_000,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockIssuePreviewOpen.mockResolvedValue(previewEntry);
  });

  it('issues a preview entry for an owned session', async () => {
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    const caller = createCaller({ user });

    const result = await caller.createPreview({ cloudAgentSessionId, port: 5173 });

    expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
      expect.anything(),
      user.id,
      cloudAgentSessionId
    );
    expect(mockIssuePreviewOpen).toHaveBeenCalledWith(
      { userId: user.id, cloudAgentSessionId, port: 5173 },
      undefined
    );
    expect(result).toEqual(previewEntry);
  });

  it('issues a worktree entry after verifying the caller owns the worktree', async () => {
    const worktreeId = 'worktree_12345678-1234-4234-9234-123456789abc';
    mockVerifyUserOwnsPreviewWorktree.mockResolvedValue(true);
    const caller = createCaller({ user });

    await caller.createPreview({ worktreeId, port: 5173 });

    expect(mockVerifyUserOwnsPreviewWorktree).toHaveBeenCalledWith(
      expect.anything(),
      user.id,
      worktreeId
    );
    expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
    expect(mockIssuePreviewOpen).toHaveBeenCalledWith(
      { userId: user.id, worktreeId, port: 5173 },
      undefined
    );
  });

  it('does not issue an entry for a worktree the caller does not own', async () => {
    const worktreeId = 'worktree_12345678-1234-4234-9234-123456789abc';
    mockVerifyUserOwnsPreviewWorktree.mockResolvedValue(false);
    const caller = createCaller({ user });

    await expect(caller.createPreview({ worktreeId, port: 5173 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockIssuePreviewOpen).not.toHaveBeenCalled();
    expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
  });

  it('passes the requested path to issuePreviewOpen', async () => {
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    const caller = createCaller({ user });

    await caller.createPreview({
      cloudAgentSessionId,
      port: 5173,
      path: '/app page?q=a&b=c#top',
    });

    expect(mockIssuePreviewOpen).toHaveBeenCalledWith(
      { userId: user.id, cloudAgentSessionId, port: 5173 },
      '/app page?q=a&b=c#top'
    );
  });

  it('rejects a path that does not start with /', async () => {
    const caller = createCaller({ user });

    await expect(
      caller.createPreview({ cloudAgentSessionId, port: 5173, path: 'https://evil.example/' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockIssuePreviewOpen).not.toHaveBeenCalled();
  });

  it('does not issue an entry for a session the caller does not own', async () => {
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValue(null);
    const caller = createCaller({ user });

    await expect(caller.createPreview({ cloudAgentSessionId, port: 5173 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockIssuePreviewOpen).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range port before ownership or entry issuance', async () => {
    const caller = createCaller({ user });

    await expect(caller.createPreview({ cloudAgentSessionId, port: 80 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
    expect(mockIssuePreviewOpen).not.toHaveBeenCalled();
  });
});

describe('cloudAgentNextRouter.getPreviewOptions', () => {
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const previousWsUrl = process.env.NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL = 'wss://worker.example.com';
  });

  afterAll(() => {
    if (previousWsUrl === undefined) delete process.env.NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL;
    else process.env.NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL = previousWsUrl;
  });

  it('returns disabled when the Worker does not serve preview', async () => {
    mockGetPreviewOptions.mockResolvedValueOnce({ enabled: false });
    const caller = createCaller({ user: { id: 'oauth/user', is_admin: false } as User });

    await expect(caller.getPreviewOptions({ cloudAgentSessionId })).resolves.toEqual({
      enabled: false,
    });
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
    expect(mockGetPreviewOptions).toHaveBeenCalledWith({ cloudAgentSessionId });
  });

  it('returns disabled when the Worker call fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockGetPreviewOptions.mockRejectedValueOnce(new Error('No procedure found on path'));
    const caller = createCaller({ user: { id: 'oauth/user', is_admin: false } as User });

    await expect(caller.getPreviewOptions({ cloudAgentSessionId })).resolves.toEqual({
      enabled: false,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('puts the Worker host template on the browser-facing Worker scheme', async () => {
    mockGetPreviewOptions.mockResolvedValueOnce({
      enabled: true,
      hostTemplate: 'p{port}-abc.preview.example.com',
    });
    const caller = createCaller({ user: { id: 'oauth/user', is_admin: false } as User });

    await expect(caller.getPreviewOptions({ cloudAgentSessionId })).resolves.toEqual({
      enabled: true,
      urlTemplate: 'https://p{port}-abc.preview.example.com',
    });
  });

  it('keeps a local ws worker port in the template', async () => {
    process.env.NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL = 'ws://localhost:8794';
    mockGetPreviewOptions.mockResolvedValueOnce({
      enabled: true,
      hostTemplate: 'p{port}-abc.localhost',
    });
    const caller = createCaller({ user: { id: 'oauth/user', is_admin: false } as User });

    await expect(caller.getPreviewOptions({ cloudAgentSessionId })).resolves.toEqual({
      enabled: true,
      urlTemplate: 'http://p{port}-abc.localhost:8794',
    });
  });

  it('passes a worktree target to the Worker gate', async () => {
    const worktreeId = 'worktree_12345678-1234-4234-9234-123456789abc';
    mockGetPreviewOptions.mockResolvedValueOnce({
      enabled: true,
      hostTemplate: 'w{port}-abc.preview.example.com',
    });
    const caller = createCaller({ user: { id: 'oauth/user', is_admin: false } as User });

    await expect(caller.getPreviewOptions({ worktreeId })).resolves.toEqual({
      enabled: true,
      urlTemplate: 'https://w{port}-abc.preview.example.com',
    });
    expect(mockGetPreviewOptions).toHaveBeenCalledWith({
      worktreeId,
      organizationId: undefined,
    });
  });
});

describe('cloudAgentNextRouter.listPreviewServices', () => {
  const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
  const worktreeId = 'worktree_12345678-1234-4234-9234-123456789abc';
  const user = { id: 'oauth/user', is_admin: false } as User;

  beforeEach(() => {
    jest.clearAllMocks();
    mockListPreviewServices.mockReset();
    mockVerifyUserOwnsPreviewWorktree.mockReset();
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockReset().mockResolvedValue({
      kiloSessionId: 'ses_12345678901234567890123456',
    });
  });

  it('authorizes a personal worktree before discovering its services', async () => {
    mockVerifyUserOwnsPreviewWorktree.mockResolvedValue(true);
    mockListPreviewServices.mockResolvedValue({ services: [], status: 'running' });
    const caller = createCaller({ user });
    await expect(caller.listPreviewServices({ worktreeId })).resolves.toEqual({
      services: [],
      status: 'running',
    });
    expect(mockVerifyUserOwnsPreviewWorktree).toHaveBeenCalledWith(
      expect.anything(),
      user.id,
      worktreeId
    );
    expect(mockListPreviewServices).toHaveBeenCalledWith({ worktreeId });
    expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
  });

  it('rejects an unowned worktree before discovery', async () => {
    mockVerifyUserOwnsPreviewWorktree.mockResolvedValue(false);
    const caller = createCaller({ user });
    await expect(caller.listPreviewServices({ worktreeId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockListPreviewServices).not.toHaveBeenCalled();
    expect(mockCreateControlTokenForRequest).not.toHaveBeenCalled();
  });

  it('checks personal ownership and forwards the session id to the Worker', async () => {
    mockListPreviewServices.mockResolvedValue({
      services: [{ port: 3001, name: 'Next.js' }],
      status: 'running',
    });
    const caller = createCaller({ user });

    await expect(caller.listPreviewServices({ cloudAgentSessionId })).resolves.toEqual({
      services: [{ port: 3001, name: 'Next.js' }],
      status: 'running',
    });

    expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
      expect.anything(),
      user.id,
      cloudAgentSessionId
    );
    expect(mockCreateControlTokenForRequest).toHaveBeenCalledWith(
      user,
      'cloud-agent-next',
      expect.objectContaining({ tokenSource: 'cloud-agent' })
    );
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
    expect(mockListPreviewServices).toHaveBeenCalledWith({ cloudAgentSessionId });
  });

  it('passes a non-running status through without inventing services', async () => {
    mockListPreviewServices.mockResolvedValue({ services: [], status: 'not_running' });
    const caller = createCaller({ user });

    await expect(caller.listPreviewServices({ cloudAgentSessionId })).resolves.toEqual({
      services: [],
      status: 'not_running',
    });
  });

  it('refuses a session the caller does not own before the Worker call', async () => {
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValue(null);
    const caller = createCaller({ user });

    await expect(caller.listPreviewServices({ cloudAgentSessionId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    expect(mockListPreviewServices).not.toHaveBeenCalled();
  });

  it('propagates a Worker discovery failure', async () => {
    mockListPreviewServices.mockRejectedValue(new Error('scan transport failed'));
    const caller = createCaller({ user });

    await expect(caller.listPreviewServices({ cloudAgentSessionId })).rejects.toThrow(
      'scan transport failed'
    );
  });

  it('rejects a non-workspace session id at the input boundary', async () => {
    const caller = createCaller({ user });

    await expect(
      caller.listPreviewServices({
        cloudAgentSessionId: 'agent_12345678-1234-4234-9234-123456789abc' as `workspace_${string}`,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
  });
});

describe('cloudAgentNextRouter hosted workspace procedures', () => {
  const user = { id: 'user-1', is_admin: false } as User;
  const organizationId = '00000000-0000-4000-8000-000000000004';
  const workspaceId = 'worktree_00000000-0000-4000-8000-000000000001' as const;
  const cloudAgentSessionId = 'workspace_00000000-0000-4000-8000-000000000002' as const;
  const kiloSessionId = 'ses_12345678901234567890123456';
  const notCapturedChanges = {
    status: 'not_captured' as const,
    workspaceId,
    revision: null,
    capturedAt: null,
    truncated: false,
    comparisons: null,
  };
  const hostedStatus = {
    workspaceId,
    userId: user.id,
    organizationId: null,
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
    mockListHostedWorkspaces.mockResolvedValue({ items: [], nextCursor: null });
    mockGetHostedWorkspace.mockResolvedValue(null);
    mockGetHostedWorkspaceStatus.mockResolvedValue(hostedStatus);
    mockGetHostedWorkspaceChanges.mockResolvedValue(notCapturedChanges);
    mockRefreshHostedWorkspaceChanges.mockResolvedValue({
      status: 'failed',
      changes: notCapturedChanges,
    });
    mockListHostedSessions.mockResolvedValue({ items: [], nextCursor: null });
    mockGetHostedTurnResult.mockResolvedValue({ cloudAgentSessionId, turn: null });
  });

  it('proxies personal hosted workspace reads with the personal control token', async () => {
    const caller = createCaller({ user });

    await expect(caller.listHostedWorkspaces({ limit: 25 })).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
    await expect(caller.getHostedWorkspaceStatus({ workspaceId })).resolves.toEqual(hostedStatus);
    await expect(caller.getHostedWorkspaceChanges({ workspaceId })).resolves.toEqual(
      notCapturedChanges
    );
    await expect(caller.getHostedTurnResult({ sessionId: kiloSessionId })).resolves.toEqual({
      cloudAgentSessionId,
      turn: null,
    });

    expect(mockCreateControlTokenForRequest).toHaveBeenCalledWith(
      user,
      'cloud-agent-next',
      expect.objectContaining({ tokenSource: 'cloud-agent' })
    );
    expect(mockListHostedWorkspaces).toHaveBeenCalledWith({ limit: 25, sessionLimit: 10 });
    expect(mockGetHostedWorkspaceStatus).toHaveBeenCalledWith({ workspaceId });
    expect(mockGetHostedWorkspaceChanges).toHaveBeenCalledWith({ workspaceId });
    expect(mockGetHostedTurnResult).toHaveBeenCalledWith({ sessionId: kiloSessionId });
  });

  it('proxies personal hosted workspace refresh mutations', async () => {
    mockRefreshHostedWorkspacePullRequest.mockResolvedValue({
      workspaceId,
      pullRequest: null,
      refresh: { status: 'no_pr', retryAt: null },
    });
    const caller = createCaller({ user });

    await expect(caller.refreshHostedWorkspaceChanges({ workspaceId })).resolves.toEqual({
      status: 'failed',
      changes: notCapturedChanges,
    });
    await expect(caller.refreshHostedWorkspacePullRequest({ workspaceId })).resolves.toEqual({
      workspaceId,
      pullRequest: null,
      refresh: { status: 'no_pr', retryAt: null },
    });

    expect(mockRefreshHostedWorkspaceChanges).toHaveBeenCalledWith({ workspaceId });
    expect(mockRefreshHostedWorkspacePullRequest).toHaveBeenCalledWith({ workspaceId });
  });

  it.each([
    ['legacy organization bearer', { signedOrganizationId: organizationId }],
    ['UTS organization bearer', { utsSignedOrganizationId: organizationId }],
  ] as const)(
    'refuses %s on personal hosted workspace procedures without a Worker call',
    async (_name, scope) => {
      const caller = createCaller({ user, ...scope });

      await expect(caller.listHostedWorkspaces({})).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(caller.getHostedWorkspace({ workspaceId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(caller.getHostedTurnResult({ sessionId: kiloSessionId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(mockCreateControlTokenForRequest).not.toHaveBeenCalled();
      expect(mockListHostedWorkspaces).not.toHaveBeenCalled();
      expect(mockGetHostedWorkspace).not.toHaveBeenCalled();
      expect(mockGetHostedTurnResult).not.toHaveBeenCalled();
    }
  );

  it('rejects organization overrides on personal hosted workspace inputs', async () => {
    const caller = createCaller({ user });

    await expect(
      caller.getHostedWorkspaceStatus({
        workspaceId,
        kilocodeOrganizationId: organizationId,
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.getHostedWorkspaceChanges({
        workspaceId,
        kilocodeOrganizationId: organizationId,
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.getHostedTurnResult({ sessionId: kiloSessionId, organizationId } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.getHostedWorkspaceChangeFile({
        workspaceId,
        path: 'src/index.ts',
        expectedRevision: 1,
        kilocodeOrganizationId: organizationId,
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.getHostedWorkspaceChangeFile({
        workspaceId,
        path: 'src/index.ts',
        expectedRevision: 1,
        organizationId,
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.getHostedWorkspacePullRequest({
        workspaceId,
        kilocodeOrganizationId: organizationId,
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.getHostedWorkspacePullRequest({ workspaceId, organizationId } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.refreshHostedWorkspacePullRequest({
        workspaceId,
        kilocodeOrganizationId: organizationId,
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.refreshHostedWorkspacePullRequest({ workspaceId, organizationId } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.getHostedWorkspacePullRequestFile({
        workspaceId,
        path: 'src/index.ts',
        expectedHeadSha: 'a'.repeat(40),
        kilocodeOrganizationId: organizationId,
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.getHostedWorkspacePullRequestFile({
        workspaceId,
        path: 'src/index.ts',
        expectedHeadSha: 'a'.repeat(40),
        organizationId,
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockGetHostedWorkspaceStatus).not.toHaveBeenCalled();
    expect(mockGetHostedWorkspaceChanges).not.toHaveBeenCalled();
    expect(mockGetHostedTurnResult).not.toHaveBeenCalled();
    expect(mockGetHostedWorkspaceChangeFile).not.toHaveBeenCalled();
    expect(mockGetHostedWorkspacePullRequest).not.toHaveBeenCalled();
    expect(mockRefreshHostedWorkspacePullRequest).not.toHaveBeenCalled();
    expect(mockGetHostedWorkspacePullRequestFile).not.toHaveBeenCalled();
  });

  it.each([
    ['NOT_FOUND', 404, 'Session not found', 'NOT_FOUND', 'Session not found'],
    ['FORBIDDEN', 403, 'Session access denied', 'FORBIDDEN', 'Session access denied'],
    [
      'SERVICE_UNAVAILABLE',
      503,
      'Turn result is temporarily unavailable',
      'SERVICE_UNAVAILABLE',
      'Hosted workspace data is temporarily unavailable. Try again.',
    ],
  ] as const)(
    'propagates Worker %s errors from personal hosted reads',
    async (_workerCode, httpStatus, workerMessage, code, message) => {
      mockGetHostedTurnResult.mockRejectedValueOnce(
        workerError(_workerCode, httpStatus, workerMessage)
      );

      await expect(
        createCaller({ user }).getHostedTurnResult({ sessionId: kiloSessionId })
      ).rejects.toMatchObject({ code, message });
    }
  );

  it('exposes listHostedWorkspaceRepositories only on the organization router', async () => {
    const mod = await import('./cloud-agent-next-router');
    expect(mod.cloudAgentNextRouter._def.procedures).not.toHaveProperty(
      'listHostedWorkspaceRepositories'
    );
    expect(mod.cloudAgentNextRouter._def.procedures).toHaveProperty('getHostedTurnResult');
  });
});

describe('cloudAgentNextRouter board and activity input validation', () => {
  const user = { id: 'oauth/board-validation-owner', is_admin: false } as User;
  const legacyStoredId = 'workspace_legacy-session-id';

  it.each(['getBackgroundActivity', 'getAgentBoard'] as const)(
    '%s accepts a legacy stored session id and checks ownership with it',
    async procedure => {
      mockVerifyUserOwnsSessionV2ByCloudAgentId.mockReset().mockResolvedValue(null);
      mockGetBackgroundActivity.mockReset();
      mockGetAgentBoard.mockReset();
      mockCreateCloudAgentNextClient.mockReset();

      await expect(
        createCaller({ user })[procedure]({ cloudAgentSessionId: legacyStoredId })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).toHaveBeenCalledWith(
        expect.anything(),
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
      mockVerifyUserOwnsSessionV2ByCloudAgentId.mockReset();
      mockCreateCloudAgentNextClient.mockReset();

      for (const cloudAgentSessionId of ['', 'a'.repeat(257)]) {
        await expect(
          createCaller({ user })[procedure]({ cloudAgentSessionId })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }

      expect(mockVerifyUserOwnsSessionV2ByCloudAgentId).not.toHaveBeenCalled();
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    }
  );
});
