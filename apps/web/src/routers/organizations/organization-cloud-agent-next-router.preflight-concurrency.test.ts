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
}));
const mockCreateCloudAgentNextClientForModel = jest.fn(
  (_authToken: string, _eligibility: unknown) => ({})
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
  computeCloudAgentNextBalanceCheckEligibility: jest.fn(async () => ({
    isFree: false,
    hasUserByokAvailable: false,
  })),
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
  fetchAllGitHubRepositoriesForOrganization: jest.fn(async () => ({
    repositories: [],
    integrationInstalled: false,
    syncedAt: null,
  })),
}));

jest.mock('@/lib/cloud-agent/bitbucket-integration-helpers', () => ({
  fetchBitbucketRepositoriesForOrganization: jest.fn(async () => ({
    status: 'not_available',
  })),
  BitbucketOrganizationRepositoryListResultSchema: {
    parse: (value: unknown) => value,
  },
}));

jest.mock('@/lib/cloud-agent/gitlab-integration-helpers', () => ({
  buildGitLabCloneUrl: jest.fn(() => 'https://gitlab.com/acme/repo.git'),
  fetchGitLabRepositoriesForOrganization: jest.fn(async () => ({
    repositories: [],
    integrationInstalled: false,
    syncedAt: null,
  })),
  getGitLabInstanceUrlForOrganization: jest.fn(async () => 'https://gitlab.com'),
  resolveGitLabRepoAccessForOrganization: jest.fn(async () => ({
    allowed: true,
    instanceUrl: 'https://gitlab.com',
  })),
  validateGitLabRepoAccessForOrganization: jest.fn(async () => true),
}));

jest.mock('@/lib/cloud-agent/order-repositories', () => ({
  fetchRepositoryUsageByKey: jest.fn(async () => null),
  orderRepositoriesByUsage: jest.fn(
    async ({ repositories }: { repositories: unknown[] }) => repositories
  ),
  sortRepositoriesByUsage: jest.fn(({ repositories }: { repositories: unknown[] }) => repositories),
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
  createScopedOrganizationQuery: jest.fn(),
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

const ORGANIZATION_ID = '9a283301-b75d-4375-a1ba-e319a02e18b7';
const sessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
const user = { id: 'preflight-owner', is_admin: false } as User;
const ownership = { kiloSessionId: 'ses_12345678901234567890123456' };

type CallerContext = {
  user: User;
  headersList?: Headers;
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
};

let createCaller: (ctx: CallerContext) => Caller;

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

    it('keeps the ownership FORBIDDEN error when control-token minting rejects first', async () => {
      const pendingOwnership = deferred<{ kiloSessionId: string } | null>();
      mockVerifyOwnership.mockReturnValueOnce(pendingOwnership.promise);
      mockCreateCloudAgentControlToken.mockRejectedValueOnce(new Error('token mint failed'));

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
        expect((outcome.error as TRPCError).message).toBe('Organization does not own this session');
      }
      expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
      expect(handler.method.mock.calls).toHaveLength(0);
    });
  });
});
