import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import type * as TrpcInitModule from '@kilocode/web-shared/lib/trpc/init';
import type * as ZodModule from 'zod';

const mockCreateCloudAgentControlToken =
  jest.fn<
    (
      user: User,
      headers: Headers | undefined,
      options: { organizationId: string }
    ) => Promise<string>
  >();
const mockVerifyOwnership =
  jest.fn<(...args: unknown[]) => Promise<{ kiloSessionId: string; worktreeId?: string } | null>>();
const mockAssertSessionWorktree = jest.fn<(...args: unknown[]) => Promise<void>>();
const mockEnsureOrganizationAccess = jest.fn<(...args: unknown[]) => Promise<string>>();
const mockCreateScopedOrganizationQuery = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockFetchGitHubRepositoriesForOrganization =
  jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockFetchGitLabRepositoriesForOrganization =
  jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockFetchBitbucketRepositoriesForOrganization =
  jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockFetchRepositoryUsageByKey = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockSortRepositoriesByUsage = jest.fn(
  ({ repositories }: { repositories: unknown[] }) => repositories
);

const mockGetWorktreeChanges = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockRefreshWorktreeChanges = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetWorktreeFile = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockListWorkspaceArtifacts = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetWakeup = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetPendingInteractions = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetBackgroundActivity = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetAgentBoard = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetSessionToolPartDetail = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetSession = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockInitiateFromPreparedSession = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetMessageResult = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetWorkspaceArtifactDownloadUrl = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockDeleteWorkspaceArtifact = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockCreateTerminal = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockResizeTerminal = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockCloseTerminal = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockListPreviewServices = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockInterruptSession = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockCancelWakeup = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetWorkspaceSnapshotRecovery = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockRemoveWorkspaceSnapshot = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockCancelQueuedMessage = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockAnswerQuestion = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockRejectQuestion = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockAnswerPermission = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetSessionMessagesPage = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetEgressAudit = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetSandboxStatus = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockSendMessage = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockComputeCloudAgentNextBalanceCheckEligibility =
  jest.fn<(...args: unknown[]) => Promise<{ isFree: boolean; hasUserByokAvailable: boolean }>>();

const mockCreateCloudAgentNextClient = jest.fn((_authToken: string) => ({
  getWorktreeChanges: mockGetWorktreeChanges,
  refreshWorktreeChanges: mockRefreshWorktreeChanges,
  getWorktreeFile: mockGetWorktreeFile,
  listWorkspaceArtifacts: mockListWorkspaceArtifacts,
  getWakeup: mockGetWakeup,
  getPendingInteractions: mockGetPendingInteractions,
  getBackgroundActivity: mockGetBackgroundActivity,
  getAgentBoard: mockGetAgentBoard,
  getSessionToolPartDetail: mockGetSessionToolPartDetail,
  getSession: mockGetSession,
  initiateFromPreparedSession: mockInitiateFromPreparedSession,
  getMessageResult: mockGetMessageResult,
  getWorkspaceArtifactDownloadUrl: mockGetWorkspaceArtifactDownloadUrl,
  deleteWorkspaceArtifact: mockDeleteWorkspaceArtifact,
  createTerminal: mockCreateTerminal,
  resizeTerminal: mockResizeTerminal,
  closeTerminal: mockCloseTerminal,
  listPreviewServices: mockListPreviewServices,
  interruptSession: mockInterruptSession,
  cancelWakeup: mockCancelWakeup,
  getWorkspaceSnapshotRecovery: mockGetWorkspaceSnapshotRecovery,
  removeWorkspaceSnapshot: mockRemoveWorkspaceSnapshot,
  cancelQueuedMessage: mockCancelQueuedMessage,
  answerQuestion: mockAnswerQuestion,
  rejectQuestion: mockRejectQuestion,
  answerPermission: mockAnswerPermission,
  getSessionMessagesPage: mockGetSessionMessagesPage,
  getEgressAudit: mockGetEgressAudit,
  getSandboxStatus: mockGetSandboxStatus,
}));
const mockCreateCloudAgentNextClientForModel = jest.fn(
  (_authToken: string, _eligibility: unknown) => ({ sendMessage: mockSendMessage })
);

jest.mock('@/lib/cloud-agent-next/request-control-token', () => ({
  createCloudAgentControlToken: (
    user: User,
    headersList: Headers | undefined,
    options: { organizationId: string }
  ) => mockCreateCloudAgentControlToken(user, headersList, options),
}));

jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: (authToken: string) => mockCreateCloudAgentNextClient(authToken),
  createCloudAgentNextClientForModel: (authToken: string, eligibility: unknown) =>
    mockCreateCloudAgentNextClientForModel(authToken, eligibility),
  rethrowCloudAgentError: (error: unknown) => {
    throw error;
  },
  rethrowCloudAgentInterruptError: (error: unknown) => {
    throw error;
  },
}));

jest.mock('@/lib/cloud-agent/session-ownership', () => ({
  verifyOrgOwnsSessionV2ByCloudAgentId: (...args: unknown[]) => mockVerifyOwnership(...args),
}));

jest.mock('@/lib/cloud-agent-next/worktree-review-access', () => ({
  assertSessionWorktree: (...args: unknown[]) => mockAssertSessionWorktree(...args),
}));

jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => ({
  computeCloudAgentNextBalanceCheckEligibility: (...args: unknown[]) =>
    mockComputeCloudAgentNextBalanceCheckEligibility(...args),
}));

jest.mock('@/lib/cloud-agent-next/sandbox-allocation-offers', () => ({
  loadSandboxCapabilities: jest.fn(async () => ({})),
}));

jest.mock('@/lib/cloud-agent-next/workspace-browser-admission', () => ({
  mintWorkspaceBrowserAdmission: jest.fn(async () => ({})),
}));

jest.mock('@/lib/cloud-agent-next/github-prepare-params', () => ({
  resolveGitHubPrepareParams: jest.fn(async () => ({})),
}));

jest.mock('@/lib/cloud-agent/github-integration-helpers', () => ({
  fetchAllGitHubRepositoriesForOrganization: (...args: unknown[]) =>
    mockFetchGitHubRepositoriesForOrganization(...args),
}));

jest.mock('@/lib/cloud-agent/bitbucket-integration-helpers', () => ({
  fetchBitbucketRepositoriesForOrganization: (...args: unknown[]) =>
    mockFetchBitbucketRepositoriesForOrganization(...args),
  BitbucketOrganizationRepositoryListResultSchema: {
    parse: (value: unknown) => value,
  },
}));

jest.mock('@/lib/cloud-agent/gitlab-integration-helpers', () => ({
  buildGitLabCloneUrl: jest.fn(() => 'https://gitlab.com/acme/repo.git'),
  fetchGitLabRepositoriesForOrganization: (...args: unknown[]) =>
    mockFetchGitLabRepositoriesForOrganization(...args),
  getGitLabInstanceUrlForOrganization: jest.fn(async () => 'https://gitlab.com'),
  validateGitLabRepoAccessForOrganization: jest.fn(async () => true),
}));

jest.mock('@/lib/cloud-agent/order-repositories', () => ({
  fetchRepositoryUsageByKey: (...args: unknown[]) => mockFetchRepositoryUsageByKey(...args),
  orderRepositoriesByUsage: async ({ repositories }: { repositories: unknown[] }) => repositories,
  sortRepositoriesByUsage: (params: { repositories: unknown[] }) =>
    mockSortRepositoriesByUsage(params),
  REPOSITORY_SEARCH_MAX_LENGTH: 200,
  REPOSITORY_PAGE_MAX_LIMIT: 100,
}));

jest.mock('@/lib/cloud-agent/stacked-workspace-preparation', () => ({
  assertSuppliedRepositoryMatchesParent: jest.fn(),
  resolveStackedWorkspacePreparation: jest.fn(async () => ({})),
  resolveStackedWorkspaceSource: jest.fn(),
}));

jest.mock('@/lib/cloud-agent/worktree-branch-operations', () => ({
  runWorktreeBranchOperation: jest.fn(),
}));

jest.mock('@/lib/cloud-agent-next/worktree-chat', () => ({
  createWorktreeChat: jest.fn(),
}));

jest.mock('@/lib/cloud-agent-next/preview-worktree-access', () => ({
  verifyOrgOwnsPreviewWorktree: jest.fn(),
}));

jest.mock('@/lib/cloud-agent/preview-open-url', () => ({
  issuePreviewOpen: jest.fn(),
}));

jest.mock('@/lib/cloud-agent/uts-entry-ticket', () => ({
  mintTerminalTicket: jest.fn(),
}));

jest.mock('@/lib/r2/cloud-agent-attachments', () => ({
  generateCloudAgentAttachmentUploadUrl: jest.fn(),
}));

jest.mock('@/lib/r2/cloud-agent-pending-uploads', () => ({
  linkAttachmentsForDispatch: jest.fn(async () => []),
  releasePendingUploads: jest.fn(async () => undefined),
}));

jest.mock('@/lib/cloud-agent-next/release-refused-send', () => ({
  releaseRefusedSend: jest.fn(async () => undefined),
}));

jest.mock('@/lib/cloud-agent-next/scoped-browser-read', () => ({
  createScopedOrganizationQuery: (...args: unknown[]) => mockCreateScopedOrganizationQuery(...args),
}));

jest.mock('@/lib/cloud-agent-next/org-pending-interactions', () => ({
  queryOrgPendingInteractions: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  getBalanceForOrganizationUser: jest.fn(async () => ({ balance: 0 })),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));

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
    organizationMemberMutationProcedure: organizationProcedure.use(({ next }) => next()),
    organizationMemberOnlyMutationProcedure: trpcInit.baseProcedure
      .input(zod.object({ organizationId: zod.uuid() }))
      .use(async ({ ctx, input, next }) => {
        await mockEnsureOrganizationAccess(ctx, input.organizationId);
        return next();
      }),
  };
});

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const sessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
const user = { id: 'preflight-owner', is_admin: false } as User;
const ownership = { kiloSessionId: 'ses_12345678901234567890123456' };

type CallerContext = {
  user: User;
  headersList?: Headers;
  scopedUtsBrowserSession?: true;
};

type SessionInput = { organizationId: string; cloudAgentSessionId: string };

type Caller = {
  getWorktreeChanges: (input: SessionInput) => Promise<unknown>;
  refreshWorktreeChanges: (input: SessionInput) => Promise<unknown>;
  getWorktreeFile: (
    input: SessionInput & {
      path: string;
      scope?: 'against-base-branch';
      expectedRevision: number;
    }
  ) => Promise<unknown>;
  listWorkspaceArtifacts: (input: SessionInput) => Promise<unknown>;
  getWakeup: (input: { organizationId: string; sessionId: string }) => Promise<unknown>;
  getPendingInteractions: (input: SessionInput) => Promise<unknown>;
  getBackgroundActivity: (input: SessionInput) => Promise<unknown>;
  getAgentBoard: (input: SessionInput) => Promise<unknown>;
  getSessionToolPartDetail: (input: {
    organizationId: string;
    sessionId: string;
    messageId: string;
    partId: string;
  }) => Promise<unknown>;
  getSession: (input: SessionInput) => Promise<unknown>;
  initiateFromPreparedSession: (input: SessionInput) => Promise<unknown>;
  getMessageResult: (
    input: SessionInput & { expectedWorktreeId: `worktree_${string}`; messageId: string }
  ) => Promise<unknown>;
  getWorkspaceArtifactDownloadUrl: (
    input: SessionInput & { relativePath: string }
  ) => Promise<unknown>;
  deleteWorkspaceArtifact: (
    input: SessionInput & { relativePath: string; expectedHash: string }
  ) => Promise<unknown>;
  createTerminal: (input: SessionInput & { mintTicket?: boolean }) => Promise<unknown>;
  resizeTerminal: (
    input: SessionInput & { ptyId: string; cols: number; rows: number }
  ) => Promise<unknown>;
  closeTerminal: (input: SessionInput & { ptyId: string }) => Promise<unknown>;
  listPreviewServices: (input: SessionInput) => Promise<unknown>;
  interruptSession: (input: { organizationId: string; sessionId: string }) => Promise<unknown>;
  cancelWakeup: (input: {
    organizationId: string;
    sessionId: string;
    id: string;
  }) => Promise<unknown>;
  getWorkspaceSnapshotRecovery: (input: {
    organizationId: string;
    sessionId: string;
  }) => Promise<unknown>;
  removeWorkspaceSnapshot: (input: {
    organizationId: string;
    sessionId: string;
  }) => Promise<unknown>;
  cancelQueuedMessage: (input: {
    organizationId: string;
    sessionId: string;
    messageId: string;
  }) => Promise<unknown>;
  answerQuestion: (input: {
    organizationId: string;
    sessionId: string;
    questionId: string;
    answers: string[][];
  }) => Promise<unknown>;
  rejectQuestion: (input: {
    organizationId: string;
    sessionId: string;
    questionId: string;
  }) => Promise<unknown>;
  answerPermission: (input: {
    organizationId: string;
    sessionId: string;
    permissionId: string;
    response: 'once';
  }) => Promise<unknown>;
  getSessionMessagesPage: (input: {
    organizationId: string;
    sessionId: string;
    cursor?: string;
    limit?: number;
  }) => Promise<unknown>;
  listGitHubRepositories: (input: {
    organizationId: string;
    forceRefresh?: boolean;
  }) => Promise<unknown>;
  listGitLabRepositories: (input: {
    organizationId: string;
    forceRefresh?: boolean;
  }) => Promise<unknown>;
  listBitbucketRepositories: (input: {
    organizationId: string;
    forceRefresh?: boolean;
  }) => Promise<unknown>;
  getEgressAudit: (input: SessionInput) => Promise<unknown>;
  getSandboxStatus: (input: SessionInput) => Promise<unknown>;
  sendMessage: (input: {
    organizationId: string;
    cloudAgentSessionId: string;
    messageId: string;
    payload: Record<string, unknown>;
  }) => Promise<unknown>;
};

let createCaller: (ctx: CallerContext, opts?: { signal?: AbortSignal }) => Caller;

function deferred<T>() {
  return Promise.withResolvers<T>();
}

function settle<T>(promise: Promise<T>) {
  return promise.then(
    value => ({ ok: true as const, value }),
    error => ({ ok: false as const, error })
  );
}

async function flush() {
  await new Promise(resolve => setImmediate(resolve));
}

type HandlerCase = {
  name: string;
  call: (caller: Caller) => Promise<unknown>;
  method: { mock: { calls: unknown[] } };
};

const sessionInput: SessionInput = {
  organizationId: ORGANIZATION_ID,
  cloudAgentSessionId: sessionId,
};

const HANDLERS: HandlerCase[] = [
  {
    name: 'getWorktreeChanges',
    call: caller => caller.getWorktreeChanges(sessionInput),
    method: mockGetWorktreeChanges,
  },
  {
    name: 'refreshWorktreeChanges',
    call: caller => caller.refreshWorktreeChanges(sessionInput),
    method: mockRefreshWorktreeChanges,
  },
  {
    name: 'getWorktreeFile',
    call: caller =>
      caller.getWorktreeFile({
        ...sessionInput,
        path: 'src/file.ts',
        scope: 'against-base-branch',
        expectedRevision: 7,
      }),
    method: mockGetWorktreeFile,
  },
  {
    name: 'listWorkspaceArtifacts',
    call: caller => caller.listWorkspaceArtifacts(sessionInput),
    method: mockListWorkspaceArtifacts,
  },
  {
    name: 'getWakeup',
    call: caller => caller.getWakeup({ organizationId: ORGANIZATION_ID, sessionId }),
    method: mockGetWakeup,
  },
  {
    name: 'getPendingInteractions',
    call: caller => caller.getPendingInteractions(sessionInput),
    method: mockGetPendingInteractions,
  },
  {
    name: 'getBackgroundActivity',
    call: caller => caller.getBackgroundActivity(sessionInput),
    method: mockGetBackgroundActivity,
  },
  {
    name: 'getAgentBoard',
    call: caller => caller.getAgentBoard(sessionInput),
    method: mockGetAgentBoard,
  },
  {
    name: 'getSessionToolPartDetail',
    call: caller =>
      caller.getSessionToolPartDetail({
        organizationId: ORGANIZATION_ID,
        sessionId,
        messageId: 'msg_1',
        partId: 'part_1',
      }),
    method: mockGetSessionToolPartDetail,
  },
  {
    name: 'getSession',
    call: caller => caller.getSession(sessionInput),
    method: mockGetSession,
  },
  {
    name: 'initiateFromPreparedSession',
    call: caller => caller.initiateFromPreparedSession(sessionInput),
    method: mockInitiateFromPreparedSession,
  },
  {
    name: 'getMessageResult',
    call: caller =>
      caller.getMessageResult({
        ...sessionInput,
        expectedWorktreeId: 'worktree_00000000-0000-4000-8000-000000000001',
        messageId: 'msg_123456789abc123456789ABCDE',
      }),
    method: mockGetMessageResult,
  },
  {
    name: 'getWorkspaceArtifactDownloadUrl',
    call: caller =>
      caller.getWorkspaceArtifactDownloadUrl({
        ...sessionInput,
        relativePath: 'reports/summary.md',
      }),
    method: mockGetWorkspaceArtifactDownloadUrl,
  },
  {
    name: 'deleteWorkspaceArtifact',
    call: caller =>
      caller.deleteWorkspaceArtifact({
        ...sessionInput,
        relativePath: 'reports/summary.md',
        expectedHash: 'a'.repeat(64),
      }),
    method: mockDeleteWorkspaceArtifact,
  },
  {
    name: 'createTerminal',
    call: caller => caller.createTerminal({ ...sessionInput, mintTicket: false }),
    method: mockCreateTerminal,
  },
  {
    name: 'resizeTerminal',
    call: caller => caller.resizeTerminal({ ...sessionInput, ptyId: 'pty_1', cols: 100, rows: 30 }),
    method: mockResizeTerminal,
  },
  {
    name: 'closeTerminal',
    call: caller => caller.closeTerminal({ ...sessionInput, ptyId: 'pty_1' }),
    method: mockCloseTerminal,
  },
  {
    name: 'listPreviewServices',
    call: caller => caller.listPreviewServices(sessionInput),
    method: mockListPreviewServices,
  },
  {
    name: 'interruptSession',
    call: caller => caller.interruptSession({ organizationId: ORGANIZATION_ID, sessionId }),
    method: mockInterruptSession,
  },
  {
    name: 'cancelWakeup',
    call: caller =>
      caller.cancelWakeup({ organizationId: ORGANIZATION_ID, sessionId, id: 'wakeup_1' }),
    method: mockCancelWakeup,
  },
  {
    name: 'getWorkspaceSnapshotRecovery',
    call: caller =>
      caller.getWorkspaceSnapshotRecovery({ organizationId: ORGANIZATION_ID, sessionId }),
    method: mockGetWorkspaceSnapshotRecovery,
  },
  {
    name: 'removeWorkspaceSnapshot',
    call: caller => caller.removeWorkspaceSnapshot({ organizationId: ORGANIZATION_ID, sessionId }),
    method: mockRemoveWorkspaceSnapshot,
  },
  {
    name: 'cancelQueuedMessage',
    call: caller =>
      caller.cancelQueuedMessage({
        organizationId: ORGANIZATION_ID,
        sessionId,
        messageId: 'msg_123456789abc123456789ABCDE',
      }),
    method: mockCancelQueuedMessage,
  },
  {
    name: 'answerQuestion',
    call: caller =>
      caller.answerQuestion({
        organizationId: ORGANIZATION_ID,
        sessionId,
        questionId: 'question-1',
        answers: [['Continue']],
      }),
    method: mockAnswerQuestion,
  },
  {
    name: 'rejectQuestion',
    call: caller =>
      caller.rejectQuestion({
        organizationId: ORGANIZATION_ID,
        sessionId,
        questionId: 'question-1',
      }),
    method: mockRejectQuestion,
  },
  {
    name: 'answerPermission',
    call: caller =>
      caller.answerPermission({
        organizationId: ORGANIZATION_ID,
        sessionId,
        permissionId: 'permission-1',
        response: 'once',
      }),
    method: mockAnswerPermission,
  },
  {
    name: 'getSessionMessagesPage',
    call: caller =>
      caller.getSessionMessagesPage({ organizationId: ORGANIZATION_ID, sessionId, limit: 25 }),
    method: mockGetSessionMessagesPage,
  },
  {
    name: 'getEgressAudit',
    call: caller => caller.getEgressAudit(sessionInput),
    method: mockGetEgressAudit,
  },
];

beforeAll(async () => {
  const { createCallerFactory } = await import('@kilocode/web-shared/lib/trpc/init');
  const mod = await import('./organization-cloud-agent-next-router');
  createCaller = createCallerFactory(
    mod.organizationCloudAgentNextRouter
  ) as unknown as typeof createCaller;
});

beforeEach(() => {
  jest.clearAllMocks();
  mockEnsureOrganizationAccess.mockReset().mockResolvedValue('member');
  mockVerifyOwnership.mockReset().mockResolvedValue(ownership);
  mockCreateCloudAgentControlToken.mockReset().mockResolvedValue('cloud-agent-token');
  mockAssertSessionWorktree.mockReset().mockResolvedValue(undefined);
  mockCreateScopedOrganizationQuery.mockReset();
  mockFetchGitHubRepositoriesForOrganization.mockReset().mockResolvedValue({
    repositories: [],
    integrationInstalled: false,
    syncedAt: null,
  });
  mockFetchGitLabRepositoriesForOrganization.mockReset().mockResolvedValue({
    repositories: [],
    integrationInstalled: false,
    syncedAt: null,
  });
  mockFetchBitbucketRepositoriesForOrganization.mockReset().mockResolvedValue({
    status: 'not_available',
  });
  mockFetchRepositoryUsageByKey.mockReset().mockResolvedValue(null);

  mockGetWorktreeChanges.mockReset().mockResolvedValue({ snapshot: null });
  mockRefreshWorktreeChanges.mockReset().mockResolvedValue({ status: 'offline', snapshot: null });
  mockGetWorktreeFile.mockReset().mockResolvedValue({ status: 'not_captured' });
  mockListWorkspaceArtifacts.mockReset().mockResolvedValue({ revision: 0, entries: [] });
  mockGetWakeup.mockReset().mockResolvedValue(null);
  mockGetPendingInteractions.mockReset().mockResolvedValue({ questions: [], permissions: [] });
  mockGetBackgroundActivity.mockReset().mockResolvedValue(null);
  mockGetAgentBoard.mockReset().mockResolvedValue(null);
  mockGetSessionToolPartDetail.mockReset().mockResolvedValue({ kind: 'not_found' });
  mockGetSession.mockReset().mockResolvedValue({
    sessionId,
    userId: user.id,
    orgId: ORGANIZATION_ID,
    model: 'kilo/paid-model',
    execution: null,
    timestamp: 1,
    version: 1,
  });
  mockInitiateFromPreparedSession.mockReset().mockResolvedValue({
    cloudAgentSessionId: sessionId,
    status: 'started',
    streamUrl: '/stream',
    messageId: 'msg_123456789abc123456789ABCDE',
    delivery: 'sent',
  });
  mockGetMessageResult.mockReset().mockResolvedValue({
    cloudAgentSessionId: sessionId,
    messageId: 'msg_123456789abc123456789ABCDE',
    status: 'queued',
    createdAt: 1,
  });
  mockGetWorkspaceArtifactDownloadUrl.mockReset().mockResolvedValue({
    url: 'https://example.test/artifact',
    expiresAt: 1,
  });
  mockDeleteWorkspaceArtifact.mockReset().mockResolvedValue({ status: 'deleted', revision: 1 });
  const pty = {
    id: 'pty_1',
    title: 'Terminal',
    command: 'bash',
    args: [],
    cwd: '/workspace',
    status: 'running',
    pid: 1,
  };
  mockCreateTerminal.mockReset().mockResolvedValue({ pty });
  mockResizeTerminal.mockReset().mockResolvedValue({ pty });
  mockCloseTerminal.mockReset().mockResolvedValue({ success: true });
  mockListPreviewServices.mockReset().mockResolvedValue({ services: [], status: 'running' });
  mockInterruptSession.mockReset().mockResolvedValue({
    success: true,
    message: 'interrupted',
    processesFound: false,
  });
  mockCancelWakeup.mockReset().mockResolvedValue({ success: true });
  mockGetWorkspaceSnapshotRecovery.mockReset().mockResolvedValue(null);
  mockRemoveWorkspaceSnapshot.mockReset().mockResolvedValue({ success: true });
  mockCancelQueuedMessage.mockReset().mockResolvedValue({ dropped: false });
  mockAnswerQuestion.mockReset().mockResolvedValue({ success: true });
  mockRejectQuestion.mockReset().mockResolvedValue({ success: true });
  mockAnswerPermission.mockReset().mockResolvedValue({ success: true });
  mockGetSessionMessagesPage.mockReset().mockResolvedValue({
    kind: 'success',
    info: { id: 'ses_12345678901234567890123456' },
    messages: [],
    nextCursor: null,
    omittedItemCount: 0,
    updateCursor: 42,
  });
  mockGetEgressAudit.mockReset().mockResolvedValue({ records: [], nextCursor: null });
  mockGetSandboxStatus.mockReset().mockResolvedValue({
    status: 'active',
    provider: 'Cloudflare',
    observedAt: 1_800_000_000_000,
    detailCode: 'sandbox_ready',
    inactivityTimeoutMs: 300_000,
    estimatedSleepAt: 1_800_000_060_000,
  });
  mockSendMessage.mockReset().mockResolvedValue({
    cloudAgentSessionId: sessionId,
    status: 'started',
    streamUrl: '/stream',
    messageId: 'msg_123456789abc123456789ABCDE',
    delivery: 'sent',
  });
  mockComputeCloudAgentNextBalanceCheckEligibility.mockReset().mockResolvedValue({
    isFree: false,
    hasUserByokAvailable: false,
  });
});

describe('organizationCloudAgentNextRouter preflight concurrency', () => {
  describe.each(HANDLERS)('$name', handler => {
    it('mints the control token while organization ownership is still pending', async () => {
      const pendingOwnership = deferred<{ kiloSessionId: string }>();
      const pendingToken = deferred<string>();
      mockVerifyOwnership.mockReturnValueOnce(pendingOwnership.promise);
      mockCreateCloudAgentControlToken.mockReturnValueOnce(pendingToken.promise);

      const result = settle(handler.call(createCaller({ user, headersList: new Headers() })));
      await flush();

      expect(mockVerifyOwnership).toHaveBeenCalledTimes(1);
      expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();

      pendingOwnership.resolve(ownership);
      await flush();
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();

      pendingToken.resolve('cloud-agent-token');
      await expect(result).resolves.toMatchObject({ ok: true });
      expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
      expect(handler.method.mock.calls).toHaveLength(1);
    });

    it('never constructs the Worker client when organization ownership rejects', async () => {
      const pendingOwnership = deferred<{ kiloSessionId: string } | null>();
      mockVerifyOwnership.mockReturnValueOnce(pendingOwnership.promise);

      const result = settle(handler.call(createCaller({ user, headersList: new Headers() })));
      await flush();
      expect(mockVerifyOwnership).toHaveBeenCalledTimes(1);
      expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();

      pendingOwnership.resolve(null);
      const outcome = await result;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toBeInstanceOf(TRPCError);
        expect((outcome.error as TRPCError).code).toBe('FORBIDDEN');
      }
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
      expect(handler.method.mock.calls).toHaveLength(0);
    });
  });

  it('prefers the ownership error when token minting fails first', async () => {
    const pendingOwnership = deferred<{ kiloSessionId: string }>();
    const pendingToken = deferred<string>();
    mockVerifyOwnership.mockReturnValueOnce(pendingOwnership.promise);
    mockCreateCloudAgentControlToken.mockReturnValueOnce(pendingToken.promise);
    const caller = createCaller({ user, headersList: new Headers() });

    const result = settle(caller.getWorktreeChanges(sessionInput));
    await flush();
    pendingToken.reject(new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'token down' }));
    await flush();
    pendingOwnership.reject(
      new TRPCError({ code: 'FORBIDDEN', message: 'Session not found or access denied' })
    );

    const outcome = await result;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(TRPCError);
      expect((outcome.error as TRPCError).code).toBe('FORBIDDEN');
    }
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });

  it('overlaps sendMessage ownership, token, and eligibility preflight', async () => {
    const pendingOwnership = deferred<{ kiloSessionId: string }>();
    const pendingToken = deferred<string>();
    const pendingEligibility = deferred<{ isFree: boolean; hasUserByokAvailable: boolean }>();
    mockVerifyOwnership.mockReturnValueOnce(pendingOwnership.promise);
    mockCreateCloudAgentControlToken.mockReturnValueOnce(pendingToken.promise);
    mockComputeCloudAgentNextBalanceCheckEligibility.mockReturnValueOnce(
      pendingEligibility.promise
    );
    const caller = createCaller({ user, headersList: new Headers() });

    const result = settle(
      caller.sendMessage({
        organizationId: ORGANIZATION_ID,
        cloudAgentSessionId: sessionId,
        messageId: 'msg_123456789abc123456789ABCDE',
        payload: {
          type: 'prompt',
          prompt: 'Hello',
          mode: 'code',
          model: 'kilo/paid-model',
        },
      })
    );
    await flush();

    expect(mockVerifyOwnership).toHaveBeenCalledTimes(1);
    expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
    expect(mockComputeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledTimes(1);
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClientForModel).not.toHaveBeenCalled();

    pendingOwnership.resolve(ownership);
    pendingToken.resolve('cloud-agent-token');
    await flush();
    expect(mockCreateCloudAgentNextClientForModel).not.toHaveBeenCalled();

    pendingEligibility.resolve({ isFree: false, hasUserByokAvailable: true });
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
      isFree: false,
      hasUserByokAvailable: true,
    });
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps ownership error precedence over concurrent token and eligibility failures in sendMessage', async () => {
    const pendingOwnership = deferred<{ kiloSessionId: string }>();
    mockVerifyOwnership.mockReturnValueOnce(pendingOwnership.promise);
    mockCreateCloudAgentControlToken.mockRejectedValueOnce(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'token down' })
    );
    mockComputeCloudAgentNextBalanceCheckEligibility.mockRejectedValueOnce(
      new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'eligibility down' })
    );
    const caller = createCaller({ user, headersList: new Headers() });

    const result = settle(
      caller.sendMessage({
        organizationId: ORGANIZATION_ID,
        cloudAgentSessionId: sessionId,
        messageId: 'msg_123456789abc123456789ABCDE',
        payload: {
          type: 'prompt',
          prompt: 'Hello',
          mode: 'code',
          model: 'kilo/paid-model',
        },
      })
    );
    await flush();
    pendingOwnership.reject(
      new TRPCError({ code: 'FORBIDDEN', message: 'Session not found or access denied' })
    );

    const outcome = await result;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(TRPCError);
      expect((outcome.error as TRPCError).code).toBe('FORBIDDEN');
    }
    expect(mockCreateCloudAgentNextClientForModel).not.toHaveBeenCalled();
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it('overlaps sendMessage ownership and token for commands and defers the fallback getSession read', async () => {
    const pendingOwnership = deferred<{ kiloSessionId: string }>();
    const pendingToken = deferred<string>();
    mockVerifyOwnership.mockReturnValueOnce(pendingOwnership.promise);
    mockCreateCloudAgentControlToken.mockReturnValueOnce(pendingToken.promise);
    const caller = createCaller({ user, headersList: new Headers() });

    const result = settle(
      caller.sendMessage({
        organizationId: ORGANIZATION_ID,
        cloudAgentSessionId: sessionId,
        messageId: 'msg_123456789abc123456789ABCDE',
        payload: { type: 'command', command: 'review', arguments: '' },
      })
    );
    await flush();

    expect(mockVerifyOwnership).toHaveBeenCalledTimes(1);
    expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
    expect(mockGetSession).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    expect(mockComputeCloudAgentNextBalanceCheckEligibility).not.toHaveBeenCalled();

    pendingOwnership.resolve(ownership);
    pendingToken.resolve('cloud-agent-token');
    await expect(result).resolves.toMatchObject({ ok: true });

    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
    expect(mockGetSession).toHaveBeenCalledWith(sessionId, ORGANIZATION_ID);
    expect(mockComputeCloudAgentNextBalanceCheckEligibility).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'kilo/paid-model' })
    );
    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
      isFree: false,
      hasUserByokAvailable: false,
    });
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
  });

  it('uses default balance eligibility when the fallback getSession read fails', async () => {
    mockGetSession.mockRejectedValueOnce(new Error('session read failed'));
    const caller = createCaller({ user, headersList: new Headers() });

    await caller.sendMessage({
      organizationId: ORGANIZATION_ID,
      cloudAgentSessionId: sessionId,
      messageId: 'msg_123456789abc123456789ABCDE',
      payload: { type: 'command', command: 'review', arguments: '' },
    });

    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
      isFree: false,
      hasUserByokAvailable: false,
    });
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
  });

  it('overlaps scoped session history ownership and grant setup without calling the Worker before ownership', async () => {
    const pendingOwnership = deferred<{ kiloSessionId: string }>();
    const pendingSetup = deferred<(...args: unknown[]) => Promise<unknown>>();
    const page = {
      kind: 'success' as const,
      info: { id: 'ses_12345678901234567890123456' },
      messages: [],
      nextCursor: null,
      omittedItemCount: 0,
      updateCursor: 42,
    };
    const query = jest.fn(async (..._args: unknown[]) => page);
    const controller = new AbortController();
    mockVerifyOwnership.mockReturnValueOnce(pendingOwnership.promise);
    mockCreateScopedOrganizationQuery.mockReturnValueOnce(pendingSetup.promise);
    const caller = createCaller(
      {
        user,
        headersList: new Headers(),
        scopedUtsBrowserSession: true,
      },
      { signal: controller.signal }
    );

    const result = settle(
      caller.getSessionMessagesPage({
        organizationId: ORGANIZATION_ID.toUpperCase(),
        sessionId,
        limit: 25,
      })
    );
    await flush();

    expect(mockVerifyOwnership).toHaveBeenCalledTimes(1);
    expect(mockCreateScopedOrganizationQuery).toHaveBeenCalledWith(
      expect.objectContaining({ user, scopedUtsBrowserSession: true }),
      {
        scope: 'cloud-agent-next:org-session-history.hydrate',
        org: ORGANIZATION_ID.toLowerCase(),
      },
      expect.any(Function),
      controller.signal
    );
    expect(query).not.toHaveBeenCalled();
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();

    pendingSetup.resolve(query);
    await flush();
    expect(query).not.toHaveBeenCalled();
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();

    pendingOwnership.resolve(ownership);
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(query).toHaveBeenCalledWith(
      'getSessionMessagesPage',
      {
        sessionId,
        limit: 25,
        organizationId: ORGANIZATION_ID.toLowerCase(),
      },
      { signal: expect.any(AbortSignal) }
    );
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('prefers scoped session ownership failure over a concurrent grant setup failure', async () => {
    const pendingOwnership = deferred<{ kiloSessionId: string }>();
    mockVerifyOwnership.mockReturnValueOnce(pendingOwnership.promise);
    mockCreateScopedOrganizationQuery.mockRejectedValueOnce(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'grant setup failed' })
    );
    const caller = createCaller({
      user,
      headersList: new Headers(),
      scopedUtsBrowserSession: true,
    });

    const result = settle(
      caller.getSessionMessagesPage({ organizationId: ORGANIZATION_ID, sessionId, limit: 25 })
    );
    await flush();
    pendingOwnership.reject(
      new TRPCError({ code: 'FORBIDDEN', message: 'Organization does not own this session' })
    );

    const outcome = await result;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(TRPCError);
      expect((outcome.error as TRPCError).code).toBe('FORBIDDEN');
    }
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('rethrows scoped grant setup failures without falling back to a control token', async () => {
    mockCreateScopedOrganizationQuery.mockRejectedValueOnce(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'grant setup failed' })
    );
    const caller = createCaller({
      user,
      headersList: new Headers(),
      scopedUtsBrowserSession: true,
    });

    await expect(
      caller.getSessionMessagesPage({ organizationId: ORGANIZATION_ID, sessionId, limit: 25 })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('answers an aborted caller as CLIENT_CLOSED_REQUEST when scoped grant setup fails', async () => {
    const controller = new AbortController();
    const setupError = new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'grant setup failed',
    });
    mockCreateScopedOrganizationQuery.mockRejectedValueOnce(setupError);
    const caller = createCaller(
      {
        user,
        headersList: new Headers(),
        scopedUtsBrowserSession: true,
      },
      { signal: controller.signal }
    );
    controller.abort(new Error('caller left'));

    const rejection = await caller
      .getSessionMessagesPage({ organizationId: ORGANIZATION_ID, sessionId, limit: 25 })
      .catch(error => error);
    expect(rejection).toBeInstanceOf(TRPCError);
    expect(rejection).toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
    expect((rejection as TRPCError).cause).toBe(setupError);
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();
  });

  it.each([
    [
      'GitHub',
      'listGitHubRepositories',
      mockFetchGitHubRepositoriesForOrganization,
      {
        repositories: [
          { id: 1, name: 'repo-a', fullName: 'acme/repo-a', private: true },
          { id: 2, name: 'repo-b', fullName: 'acme/repo-b', private: false },
        ],
        integrationInstalled: true,
        syncedAt: null,
      },
      'github',
    ],
    [
      'GitLab',
      'listGitLabRepositories',
      mockFetchGitLabRepositoriesForOrganization,
      {
        repositories: [
          { id: 1, name: 'repo-a', fullName: 'acme/repo-a', private: true },
          { id: 2, name: 'repo-b', fullName: 'acme/repo-b', private: false },
        ],
        integrationInstalled: true,
        syncedAt: null,
      },
      'gitlab',
    ],
  ] as const)(
    'loads organization %s repository usage only after an available multi-repository listing',
    async (_, method, fetchRepositories, providerResult, platform) => {
      const pendingMembership = deferred<string>();
      const pendingProvider = deferred<unknown>();
      const pendingUsage = deferred<Map<string, { count: number; latestUsedAt: string }> | null>();
      mockEnsureOrganizationAccess.mockReturnValueOnce(pendingMembership.promise);
      fetchRepositories.mockReturnValueOnce(pendingProvider.promise);
      mockFetchRepositoryUsageByKey.mockReturnValueOnce(pendingUsage.promise);
      const caller = createCaller({ user, headersList: new Headers() });

      const result = settle(
        caller[method]({ organizationId: ORGANIZATION_ID, forceRefresh: false })
      );
      await flush();
      expect(mockFetchRepositoryUsageByKey).not.toHaveBeenCalled();
      expect(fetchRepositories).not.toHaveBeenCalled();

      pendingMembership.resolve('member');
      await flush();
      expect(fetchRepositories).toHaveBeenCalledTimes(1);
      expect(mockFetchRepositoryUsageByKey).not.toHaveBeenCalled();
      expect(mockSortRepositoriesByUsage).not.toHaveBeenCalled();

      pendingProvider.resolve(providerResult);
      await flush();
      expect(mockFetchRepositoryUsageByKey).toHaveBeenCalledTimes(1);
      expect(mockSortRepositoriesByUsage).not.toHaveBeenCalled();

      pendingUsage.resolve(null);
      await expect(result).resolves.toMatchObject({ ok: true });
      expect(mockSortRepositoriesByUsage).toHaveBeenCalledWith(
        expect.objectContaining({ platform })
      );
    }
  );

  it.each([
    [
      'GitHub',
      'listGitHubRepositories',
      mockFetchGitHubRepositoriesForOrganization,
      {
        repositories: [{ id: 1, name: 'repo-a', fullName: 'acme/repo-a', private: true }],
        integrationInstalled: true,
        syncedAt: null,
      },
    ],
    [
      'GitLab',
      'listGitLabRepositories',
      mockFetchGitLabRepositoriesForOrganization,
      {
        repositories: [{ id: 1, name: 'repo-a', fullName: 'acme/repo-a', private: true }],
        integrationInstalled: true,
        syncedAt: null,
      },
    ],
  ] as const)(
    'skips organization %s repository usage for a single-repository listing',
    async (_, method, fetchRepositories, providerResult) => {
      fetchRepositories.mockReturnValueOnce(Promise.resolve(providerResult));
      const caller = createCaller({ user, headersList: new Headers() });

      await expect(
        caller[method]({ organizationId: ORGANIZATION_ID, forceRefresh: false })
      ).resolves.toMatchObject({ repositories: providerResult.repositories });
      expect(mockFetchRepositoryUsageByKey).not.toHaveBeenCalled();
      expect(mockSortRepositoriesByUsage).toHaveBeenCalledWith(
        expect.objectContaining({ repositories: providerResult.repositories, usageByKey: null })
      );
    }
  );

  it('runs getSandboxStatus membership before ownership and token, leaving token failures unmasked', async () => {
    const order: string[] = [];
    const pendingOwnership = deferred<{ kiloSessionId: string }>();
    const pendingToken = deferred<string>();
    mockEnsureOrganizationAccess.mockImplementationOnce(async () => {
      order.push('membership');
      return 'member';
    });
    mockVerifyOwnership.mockImplementationOnce(async () => {
      order.push('ownership');
      return pendingOwnership.promise;
    });
    mockCreateCloudAgentControlToken.mockImplementationOnce(async () => {
      order.push('token');
      return pendingToken.promise;
    });
    const caller = createCaller({ user, headersList: new Headers() });

    const result = settle(caller.getSandboxStatus(sessionInput));
    await flush();
    expect(order).toEqual(['membership', 'ownership', 'token']);

    pendingOwnership.resolve(ownership);
    pendingToken.reject(new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'token down' }));
    const outcome = await result;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(TRPCError);
      expect((outcome.error as TRPCError).code).toBe('SERVICE_UNAVAILABLE');
    }
    expect(mockGetSandboxStatus).not.toHaveBeenCalled();
  });
});
