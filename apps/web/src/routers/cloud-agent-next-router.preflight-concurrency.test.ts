import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import type * as CloudAgentClientModule from '@/lib/cloud-agent-next/cloud-agent-client';
import type * as OrderRepositoriesModule from '@/lib/cloud-agent/order-repositories';

const mockCreateCloudAgentControlToken =
  jest.fn<(user: User, headers?: Headers) => Promise<string>>();
const mockGetWorktreeChanges =
  jest.fn<CloudAgentClientModule.CloudAgentNextClient['getWorktreeChanges']>();
const mockSendMessage = jest.fn<CloudAgentClientModule.CloudAgentNextClient['sendMessage']>();
const mockGetSession = jest.fn<(...args: unknown[]) => Promise<{ model?: string }>>();
const mockInterruptSession =
  jest.fn<CloudAgentClientModule.CloudAgentNextClient['interruptSession']>();
const mockPrepareSession = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockComputeBalance =
  jest.fn<(...args: unknown[]) => Promise<{ isFree: boolean; hasUserByokAvailable: boolean }>>();
const mockVerifyOwnership =
  jest.fn<(...args: unknown[]) => Promise<{ kiloSessionId: string; worktreeId?: string } | null>>();
const mockAssertSessionWorktree = jest.fn<(...args: unknown[]) => Promise<void>>();
const mockMintWorkspaceBrowserAdmission = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockResolveGitHubPrepareParams =
  jest.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>();
const mockFetchGitHubRepositoriesForUser = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockFetchGitLabRepositoriesForUser = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockFetchRepositoryUsageByKey = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockSortRepositoriesByUsage = jest.fn(
  (params: {
    platform?: string;
    repositories: unknown[];
    usageByKey?: unknown;
    gitlabInstanceUrl?: string;
  }) => params.repositories
);
const mockLinkAttachmentsForDispatch = jest.fn<(...args: unknown[]) => Promise<string[]>>();
const mockCreateCloudAgentNextClient = jest.fn((_authToken: string) => ({
  getWorktreeChanges: mockGetWorktreeChanges,
  getBackgroundActivity: jest.fn(),
  getAgentBoard: jest.fn(),
  sendMessage: mockSendMessage,
  getSession: mockGetSession,
  interruptSession: mockInterruptSession,
  prepareSession: mockPrepareSession,
}));
const mockCreateCloudAgentNextClientForModel = jest.fn(
  (_authToken: string, _eligibility: unknown) => ({
    sendMessage: mockSendMessage,
    getSession: mockGetSession,
    prepareSession: mockPrepareSession,
  })
);

jest.mock('@/lib/cloud-agent-next/request-control-token', () => ({
  createCloudAgentControlToken: (user: User, headers?: Headers) =>
    mockCreateCloudAgentControlToken(user, headers),
  createCloudAgentPersonalReadToken: (ctx: { user: User; headersList?: Headers }) =>
    mockCreateCloudAgentControlToken(ctx.user, ctx.headersList),
}));

jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => ({
  computeCloudAgentNextBalanceCheckEligibility: (...args: unknown[]) => mockComputeBalance(...args),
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
  verifyUserOwnsSessionV2ByCloudAgentId: (...args: unknown[]) => mockVerifyOwnership(...args),
}));

jest.mock('@/lib/cloud-agent-next/worktree-review-access', () => ({
  assertSessionWorktree: (...args: unknown[]) => mockAssertSessionWorktree(...args),
}));

jest.mock('@/lib/cloud-agent-next/workspace-browser-admission', () => ({
  mintWorkspaceBrowserAdmission: (...args: unknown[]) => mockMintWorkspaceBrowserAdmission(...args),
}));

jest.mock('@/lib/cloud-agent-next/github-prepare-params', () => ({
  resolveGitHubPrepareParams: (...args: unknown[]) => mockResolveGitHubPrepareParams(...args),
}));

jest.mock('@/lib/cloud-agent/github-integration-helpers', () => ({
  fetchGitHubRepositoriesForUser: (...args: unknown[]) =>
    mockFetchGitHubRepositoriesForUser(...args),
}));

jest.mock('@/lib/cloud-agent/gitlab-integration-helpers', () => ({
  buildGitLabCloneUrl: jest.fn(() => 'https://gitlab.com/acme/repo.git'),
  fetchGitLabRepositoriesForUser: (...args: unknown[]) =>
    mockFetchGitLabRepositoriesForUser(...args),
  getGitLabInstanceUrlForUser: jest.fn(async () => 'https://gitlab.com'),
}));

jest.mock('@/lib/cloud-agent/order-repositories', () => {
  const actual = jest.requireActual<typeof OrderRepositoriesModule>(
    '@/lib/cloud-agent/order-repositories'
  );
  return {
    fetchRepositoryUsageByKey: (...args: unknown[]) => mockFetchRepositoryUsageByKey(...args),
    sortRepositoriesByUsage: (params: { repositories: unknown[] }) =>
      mockSortRepositoriesByUsage(params),
    filterRepositoriesBySearch: actual.filterRepositoriesBySearch,
    paginateRepositories: actual.paginateRepositories,
    REPOSITORY_SEARCH_MAX_LENGTH: actual.REPOSITORY_SEARCH_MAX_LENGTH,
    REPOSITORY_PAGE_MAX_LIMIT: actual.REPOSITORY_PAGE_MAX_LIMIT,
  };
});

jest.mock('@/lib/r2/cloud-agent-pending-uploads', () => ({
  linkAttachmentsForDispatch: (...args: unknown[]) => mockLinkAttachmentsForDispatch(...args),
  releasePendingUploads: jest.fn(),
}));

jest.mock('@/lib/cloud-agent-next/worktree-chat', () => ({ createWorktreeChat: jest.fn() }));

jest.mock('@/lib/cloud-agent-next/preview-worktree-access', () => ({
  verifyUserOwnsPreviewWorktree: jest.fn(),
}));

jest.mock('@/lib/cloud-agent/stacked-workspace-preparation', () => ({
  resolveStackedWorkspaceSource: jest.fn(),
  resolveStackedWorkspacePreparation: jest.fn(),
  assertSuppliedRepositoryMatchesParent: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));

const user = { id: 'preflight-owner', is_admin: false } as User;
const sessionId = 'workspace_00000000-0000-0000-0000-000000000000';
const worktreeId = 'worktree_00000000-0000-0000-0000-000000000000';
const messageId = 'msg_123456789abc123456789ABCDE';
const ownership = { kiloSessionId: 'ses_12345678901234567890123456' };

type CallerContext = {
  user: User;
  headersList?: Headers;
  scopedUtsBrowserSession?: true;
};

type Caller = {
  prepareSession: (input: Record<string, unknown>) => Promise<unknown>;
  listGitHubRepositories: (input: {
    forceRefresh: boolean;
    search?: string;
    limit?: number;
    offset?: number;
  }) => Promise<unknown>;
  listGitLabRepositories: (input: {
    forceRefresh: boolean;
    search?: string;
    limit?: number;
    offset?: number;
  }) => Promise<unknown>;
  getWorktreeChanges: (input: { cloudAgentSessionId: string }) => Promise<unknown>;
  sendMessage: (input: {
    cloudAgentSessionId: string;
    expectedWorktreeId: string;
    messageId: string;
    payload:
      | { type: 'prompt'; prompt: string; mode: 'code'; model?: string }
      | { type: 'command'; command: string; arguments: string; mode?: 'code'; model?: string };
  }) => Promise<unknown>;
  interruptSession: (input: { sessionId: string }) => Promise<unknown>;
  getSandboxStatus: (input: { cloudAgentSessionId: string }) => Promise<unknown>;
};

let createCaller: (ctx: CallerContext) => Caller;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

beforeAll(async () => {
  const { createCallerFactory } = await import('@kilocode/web-shared/lib/trpc/init');
  const mod = await import('./cloud-agent-next-router');
  createCaller = createCallerFactory(mod.cloudAgentNextRouter) as unknown as typeof createCaller;
});

beforeEach(() => {
  jest.clearAllMocks();
  mockVerifyOwnership.mockResolvedValue(ownership);
  mockCreateCloudAgentControlToken.mockResolvedValue('cloud-agent-token');
  mockGetWorktreeChanges.mockResolvedValue({ snapshot: null });
  mockGetSession.mockResolvedValue({ model: 'kilo/paid-model' });
  mockComputeBalance.mockResolvedValue({ isFree: false, hasUserByokAvailable: false });
  mockAssertSessionWorktree.mockResolvedValue(undefined);
  mockMintWorkspaceBrowserAdmission.mockResolvedValue({ origin: 'https://origin', token: 'adm' });
  mockResolveGitHubPrepareParams.mockResolvedValue({
    githubRepo: 'acme/repo',
    githubIntegrationId: undefined,
    platform: 'github',
  });
  mockFetchGitHubRepositoriesForUser.mockResolvedValue({
    repositories: [],
    integrationInstalled: true,
    syncedAt: null,
  });
  mockFetchGitLabRepositoriesForUser.mockResolvedValue({
    repositories: [],
    integrationInstalled: true,
    syncedAt: null,
  });
  mockFetchRepositoryUsageByKey.mockResolvedValue(null);
  mockSortRepositoriesByUsage.mockImplementation(
    (params: {
      platform?: string;
      repositories: unknown[];
      usageByKey?: unknown;
      gitlabInstanceUrl?: string;
    }) => params.repositories
  );
  mockLinkAttachmentsForDispatch.mockResolvedValue([]);
  mockPrepareSession.mockResolvedValue({
    cloudAgentSessionId: sessionId,
    kiloSessionId: ownership.kiloSessionId,
  });
  mockSendMessage.mockResolvedValue({
    cloudAgentSessionId: sessionId,
    executionId: 'exec_1234567890',
    status: 'started',
    streamUrl: '/stream',
    messageId,
    delivery: 'sent',
  });
});

describe('cloudAgentNextRouter preflight concurrency', () => {
  it('mints the control token while session ownership is still pending', async () => {
    const pendingOwnership = deferred<{ kiloSessionId: string }>();
    const pendingToken = deferred<string>();
    mockVerifyOwnership.mockReturnValueOnce(pendingOwnership.promise);
    mockCreateCloudAgentControlToken.mockReturnValueOnce(pendingToken.promise);

    const result = settle(
      createCaller({ user, headersList: new Headers() }).getWorktreeChanges({
        cloudAgentSessionId: sessionId,
      })
    );
    await flush();

    expect(mockVerifyOwnership).toHaveBeenCalledTimes(1);
    expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();

    pendingOwnership.resolve(ownership);
    await flush();
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();

    pendingToken.resolve('cloud-agent-token');
    await expect(result).resolves.toEqual({ ok: true, value: { snapshot: null } });
    expect(mockCreateCloudAgentNextClient).toHaveBeenCalledWith('cloud-agent-token');
  });

  it('starts ownership, token minting, and balance eligibility together for an explicit send model', async () => {
    const pendingOwnership = deferred<{ kiloSessionId: string } | null>();
    const pendingToken = deferred<string>();
    const pendingEligibility = deferred<{ isFree: boolean; hasUserByokAvailable: boolean }>();
    mockVerifyOwnership.mockReturnValueOnce(pendingOwnership.promise);
    mockCreateCloudAgentControlToken.mockReturnValueOnce(pendingToken.promise);
    mockComputeBalance.mockReturnValueOnce(pendingEligibility.promise);

    const result = settle(
      createCaller({ user, headersList: new Headers() }).sendMessage({
        cloudAgentSessionId: sessionId,
        expectedWorktreeId: worktreeId,
        messageId,
        payload: { type: 'prompt', prompt: 'Read PDF', mode: 'code', model: 'kilo/paid-model' },
      })
    );
    await flush();

    expect(mockVerifyOwnership).toHaveBeenCalledTimes(1);
    expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
    expect(mockComputeBalance).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'kilo/paid-model' })
    );
    expect(mockGetSession).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClientForModel).not.toHaveBeenCalled();

    pendingOwnership.resolve(ownership);
    await flush();
    expect(mockCreateCloudAgentNextClientForModel).not.toHaveBeenCalled();

    pendingToken.resolve('cloud-agent-token');
    pendingEligibility.resolve({ isFree: false, hasUserByokAvailable: false });
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(mockCreateCloudAgentNextClientForModel).toHaveBeenCalledWith('cloud-agent-token', {
      isFree: false,
      hasUserByokAvailable: false,
    });
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps the Worker client unused when send ownership fails while other checks started', async () => {
    const pendingOwnership = deferred<{ kiloSessionId: string } | null>();
    mockVerifyOwnership.mockReturnValueOnce(pendingOwnership.promise);

    const result = settle(
      createCaller({ user, headersList: new Headers() }).sendMessage({
        cloudAgentSessionId: sessionId,
        expectedWorktreeId: worktreeId,
        messageId,
        payload: { type: 'prompt', prompt: 'Read PDF', mode: 'code', model: 'kilo/paid-model' },
      })
    );
    await flush();
    expect(mockVerifyOwnership).toHaveBeenCalledTimes(1);
    expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
    expect(mockComputeBalance).toHaveBeenCalledTimes(1);

    pendingOwnership.resolve(null);
    await expect(result).resolves.toMatchObject({
      ok: false,
      error: expect.objectContaining({ code: 'FORBIDDEN' }),
    });
    expect(mockCreateCloudAgentNextClientForModel).not.toHaveBeenCalled();
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it('overlaps token minting but defers the session model read until ownership passes', async () => {
    const pendingOwnership = deferred<{ kiloSessionId: string }>();
    const pendingToken = deferred<string>();
    const pendingSession = deferred<{ model?: string }>();
    const pendingEligibility = deferred<{ isFree: boolean; hasUserByokAvailable: boolean }>();
    mockVerifyOwnership.mockReturnValueOnce(pendingOwnership.promise);
    mockCreateCloudAgentControlToken.mockReturnValueOnce(pendingToken.promise);
    mockGetSession.mockReturnValueOnce(pendingSession.promise);
    mockComputeBalance.mockReturnValueOnce(pendingEligibility.promise);

    const result = settle(
      createCaller({ user, headersList: new Headers() }).sendMessage({
        cloudAgentSessionId: sessionId,
        expectedWorktreeId: worktreeId,
        messageId,
        payload: { type: 'command', command: 'review', arguments: '' },
      })
    );
    await flush();

    expect(mockVerifyOwnership).toHaveBeenCalledTimes(1);
    expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
    expect(mockGetSession).not.toHaveBeenCalled();
    expect(mockComputeBalance).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();

    pendingToken.resolve('cloud-agent-token');
    await flush();
    expect(mockGetSession).not.toHaveBeenCalled();

    pendingOwnership.resolve(ownership);
    await flush();
    expect(mockGetSession).toHaveBeenCalledWith(sessionId);
    expect(mockComputeBalance).not.toHaveBeenCalled();

    pendingSession.resolve({ model: 'kilo/paid-model' });
    await flush();
    expect(mockComputeBalance).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'kilo/paid-model' })
    );

    pendingEligibility.resolve({ isFree: false, hasUserByokAvailable: false });
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
  });

  it('does not mint a legacy control token on the scoped UTS runtime-control path', async () => {
    const pendingOwnership = deferred<{ kiloSessionId: string }>();
    mockVerifyOwnership.mockReturnValueOnce(pendingOwnership.promise);

    const result = settle(
      createCaller({
        user,
        headersList: new Headers(),
        scopedUtsBrowserSession: true,
      }).interruptSession({ sessionId })
    );
    await flush();
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();

    pendingOwnership.resolve(ownership);
    const outcome = await result;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(TRPCError);
      expect((outcome.error as TRPCError).code).toBe('UNAUTHORIZED');
    }
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentNextClient).not.toHaveBeenCalled();
  });

  it('skips the worktree lookup when ownership already names the expected worktree', async () => {
    mockVerifyOwnership.mockResolvedValueOnce({ ...ownership, worktreeId });
    const result = await createCaller({ user, headersList: new Headers() }).sendMessage({
      cloudAgentSessionId: sessionId,
      expectedWorktreeId: worktreeId,
      messageId,
      payload: { type: 'prompt', prompt: 'Read PDF', mode: 'code', model: 'kilo/paid-model' },
    });
    expect(result).toMatchObject({ status: 'started' });
    expect(mockAssertSessionWorktree).not.toHaveBeenCalled();
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
  });

  it('still verifies the worktree when ownership names a different worktree', async () => {
    mockVerifyOwnership.mockResolvedValueOnce({
      ...ownership,
      worktreeId: 'worktree_session_other',
    });
    await createCaller({ user, headersList: new Headers() }).sendMessage({
      cloudAgentSessionId: sessionId,
      expectedWorktreeId: worktreeId,
      messageId,
      payload: { type: 'prompt', prompt: 'Read PDF', mode: 'code', model: 'kilo/paid-model' },
    });
    expect(mockAssertSessionWorktree).toHaveBeenCalledWith(expect.anything(), {
      kiloSessionId: ownership.kiloSessionId,
      cloudAgentSessionId: sessionId,
      expectedWorktreeId: worktreeId,
    });
  });

  it('starts prepareSession preflight I/O stages together', async () => {
    const pendingToken = deferred<string>();
    const pendingEligibility = deferred<{ isFree: boolean; hasUserByokAvailable: boolean }>();
    const pendingAdmission = deferred<unknown>();
    const pendingRepo = deferred<Record<string, unknown>>();
    mockCreateCloudAgentControlToken.mockReturnValueOnce(pendingToken.promise);
    mockComputeBalance.mockReturnValueOnce(pendingEligibility.promise);
    mockMintWorkspaceBrowserAdmission.mockReturnValueOnce(pendingAdmission.promise);
    mockResolveGitHubPrepareParams.mockReturnValueOnce(pendingRepo.promise);

    const result = settle(
      createCaller({
        user,
        headersList: new Headers(),
        scopedUtsBrowserSession: true,
      }).prepareSession({
        prompt: 'Test prompt',
        mode: 'code',
        model: 'kilo/paid-model',
        githubRepo: 'acme/repo',
      })
    );
    await flush();

    expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
    expect(mockComputeBalance).toHaveBeenCalledTimes(1);
    expect(mockMintWorkspaceBrowserAdmission).toHaveBeenCalledTimes(1);
    expect(mockResolveGitHubPrepareParams).toHaveBeenCalledTimes(1);
    expect(mockCreateCloudAgentNextClientForModel).not.toHaveBeenCalled();

    pendingToken.resolve('cloud-agent-token');
    pendingEligibility.resolve({ isFree: false, hasUserByokAvailable: false });
    pendingAdmission.resolve({ origin: 'https://origin', token: 'adm' });
    pendingRepo.resolve({
      githubRepo: 'acme/repo',
      githubIntegrationId: undefined,
      platform: 'github',
    });
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(mockPrepareSession).toHaveBeenCalledTimes(1);
  });

  it('overlaps the GitHub provider fetch with usage loading', async () => {
    const pendingFetch = deferred<unknown>();
    const pendingUsage = deferred<unknown>();
    const repositories = [
      { id: 1, name: 'repo-a', fullName: 'acme/repo-a', private: false },
      { id: 2, name: 'repo-b', fullName: 'acme/repo-b', private: false },
    ];
    mockFetchGitHubRepositoriesForUser.mockReturnValueOnce(pendingFetch.promise);
    mockFetchRepositoryUsageByKey.mockReturnValueOnce(pendingUsage.promise);

    const result = settle(createCaller({ user }).listGitHubRepositories({ forceRefresh: false }));
    await flush();

    expect(mockFetchGitHubRepositoriesForUser).toHaveBeenCalledTimes(1);
    expect(mockFetchRepositoryUsageByKey).toHaveBeenCalledWith({
      userId: user.id,
      organizationId: null,
    });
    expect(mockSortRepositoriesByUsage).not.toHaveBeenCalled();

    pendingFetch.resolve({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
    });
    await flush();
    expect(mockSortRepositoriesByUsage).not.toHaveBeenCalled();

    pendingUsage.resolve(null);
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(mockSortRepositoriesByUsage).toHaveBeenCalledWith({
      platform: 'github',
      repositories,
      usageByKey: null,
    });
  });

  it('overlaps the GitLab provider fetch with usage loading', async () => {
    const pendingFetch = deferred<unknown>();
    const pendingUsage = deferred<unknown>();
    const repositories = [
      { id: 1, name: 'repo-a', fullName: 'acme/repo-a', private: false },
      { id: 2, name: 'repo-b', fullName: 'acme/repo-b', private: false },
    ];
    mockFetchGitLabRepositoriesForUser.mockReturnValueOnce(pendingFetch.promise);
    mockFetchRepositoryUsageByKey.mockReturnValueOnce(pendingUsage.promise);

    const result = settle(createCaller({ user }).listGitLabRepositories({ forceRefresh: false }));
    await flush();

    expect(mockFetchGitLabRepositoriesForUser).toHaveBeenCalledTimes(1);
    expect(mockFetchRepositoryUsageByKey).toHaveBeenCalledWith({
      userId: user.id,
      organizationId: null,
    });
    expect(mockSortRepositoriesByUsage).not.toHaveBeenCalled();

    pendingFetch.resolve({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
      instanceUrl: 'https://gitlab.example.com',
    });
    await flush();
    expect(mockSortRepositoriesByUsage).not.toHaveBeenCalled();

    pendingUsage.resolve(null);
    await expect(result).resolves.toMatchObject({ ok: true });
    expect(mockSortRepositoriesByUsage).toHaveBeenCalledWith({
      platform: 'gitlab',
      repositories,
      usageByKey: null,
      gitlabInstanceUrl: 'https://gitlab.example.com',
    });
  });

  it.each([
    ['GitHub', 'listGitHubRepositories', mockFetchGitHubRepositoriesForUser],
    ['GitLab', 'listGitLabRepositories', mockFetchGitLabRepositoriesForUser],
  ] as const)(
    'overlaps the %s provider fetch with usage loading for a blank search',
    async (_, method, fetchRepositories) => {
      const pendingFetch = deferred<unknown>();
      const pendingUsage = deferred<unknown>();
      const repositories = [
        { id: 1, name: 'repo-a', fullName: 'acme/repo-a', private: false },
        { id: 2, name: 'repo-b', fullName: 'acme/repo-b', private: false },
      ];
      fetchRepositories.mockReturnValueOnce(pendingFetch.promise);
      mockFetchRepositoryUsageByKey.mockReturnValueOnce(pendingUsage.promise);

      const result = settle(createCaller({ user })[method]({ forceRefresh: false, search: '   ' }));
      await flush();

      expect(fetchRepositories).toHaveBeenCalledTimes(1);
      expect(mockFetchRepositoryUsageByKey).toHaveBeenCalledWith({
        userId: user.id,
        organizationId: null,
      });
      expect(mockSortRepositoriesByUsage).not.toHaveBeenCalled();

      pendingFetch.resolve({
        repositories,
        integrationInstalled: true,
        syncedAt: null,
        instanceUrl: 'https://gitlab.example.com',
      });
      await flush();
      expect(mockSortRepositoriesByUsage).not.toHaveBeenCalled();

      pendingUsage.resolve(null);
      await expect(result).resolves.toMatchObject({ ok: true });
    }
  );

  it('filters a GitHub search before loading usage', async () => {
    const pendingFetch = deferred<unknown>();
    const repositories = [
      { id: 1, name: 'repo-a', fullName: 'acme/repo-a', private: false },
      { id: 2, name: 'repo-b', fullName: 'acme/repo-b', private: false },
    ];
    mockFetchGitHubRepositoriesForUser.mockReturnValueOnce(pendingFetch.promise);

    const result = settle(
      createCaller({ user }).listGitHubRepositories({ forceRefresh: false, search: 'repo-a' })
    );
    await flush();

    expect(mockFetchGitHubRepositoriesForUser).toHaveBeenCalledTimes(1);
    expect(mockFetchRepositoryUsageByKey).not.toHaveBeenCalled();
    expect(mockSortRepositoriesByUsage).not.toHaveBeenCalled();

    pendingFetch.resolve({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
    });
    await flush();
    expect(mockFetchRepositoryUsageByKey).not.toHaveBeenCalled();

    await expect(result).resolves.toMatchObject({ ok: true });
    expect(mockSortRepositoriesByUsage).toHaveBeenCalledWith({
      platform: 'github',
      repositories: [repositories[0]],
      usageByKey: null,
    });
  });

  it('filters a GitLab search before loading usage', async () => {
    const pendingFetch = deferred<unknown>();
    const repositories = [
      { id: 1, name: 'repo-a', fullName: 'acme/repo-a', private: false },
      { id: 2, name: 'repo-b', fullName: 'acme/repo-b', private: false },
    ];
    mockFetchGitLabRepositoriesForUser.mockReturnValueOnce(pendingFetch.promise);

    const result = settle(
      createCaller({ user }).listGitLabRepositories({ forceRefresh: false, search: 'repo-a' })
    );
    await flush();

    expect(mockFetchGitLabRepositoriesForUser).toHaveBeenCalledTimes(1);
    expect(mockFetchRepositoryUsageByKey).not.toHaveBeenCalled();
    expect(mockSortRepositoriesByUsage).not.toHaveBeenCalled();

    pendingFetch.resolve({
      repositories,
      integrationInstalled: true,
      syncedAt: null,
      instanceUrl: 'https://gitlab.example.com',
    });
    await flush();
    expect(mockFetchRepositoryUsageByKey).not.toHaveBeenCalled();

    await expect(result).resolves.toMatchObject({ ok: true });
    expect(mockSortRepositoriesByUsage).toHaveBeenCalledWith({
      platform: 'gitlab',
      repositories: [repositories[0]],
      usageByKey: null,
      gitlabInstanceUrl: 'https://gitlab.example.com',
    });
  });

  it('propagates control-token failures from getSandboxStatus instead of masking them as forbidden', async () => {
    mockCreateCloudAgentControlToken.mockRejectedValueOnce(new Error('token mint failed'));
    await expect(
      createCaller({ user, headersList: new Headers() }).getSandboxStatus({
        cloudAgentSessionId: sessionId,
      })
    ).rejects.toThrow('token mint failed');
  });
});
