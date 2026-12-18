import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import type * as CloudAgentClientModule from '@/lib/cloud-agent-next/cloud-agent-client';

const mockCreateCloudAgentControlToken =
  jest.fn<(user: User, headers?: Headers) => Promise<string>>();
const mockGetWorktreeChanges =
  jest.fn<CloudAgentClientModule.CloudAgentNextClient['getWorktreeChanges']>();
const mockSendMessage = jest.fn<CloudAgentClientModule.CloudAgentNextClient['sendMessage']>();
const mockGetSession = jest.fn<(...args: unknown[]) => Promise<{ model?: string }>>();
const mockInterruptSession =
  jest.fn<CloudAgentClientModule.CloudAgentNextClient['interruptSession']>();
const mockComputeBalance =
  jest.fn<(...args: unknown[]) => Promise<{ isFree: boolean; hasUserByokAvailable: boolean }>>();
const mockVerifyOwnership =
  jest.fn<(...args: unknown[]) => Promise<{ kiloSessionId: string } | null>>();
const mockCreateCloudAgentNextClient = jest.fn((_authToken: string) => ({
  getWorktreeChanges: mockGetWorktreeChanges,
  sendMessage: mockSendMessage,
  getSession: mockGetSession,
  interruptSession: mockInterruptSession,
}));
const mockCreateCloudAgentNextClientForModel = jest.fn(
  (_authToken: string, _eligibility: unknown) => ({
    sendMessage: mockSendMessage,
  })
);

jest.mock('@/lib/cloud-agent-next/request-control-token', () => ({
  createCloudAgentControlToken: (user: User, headers?: Headers) =>
    mockCreateCloudAgentControlToken(user, headers),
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
  assertSessionWorktree: jest.fn(),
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
const sessionId = 'workspace_55555555-5555-4555-8555-555555555555';
const worktreeId = 'worktree_66666666-6666-4666-8666-666666666666';
const messageId = 'msg_123456789abc123456789ABCDE';
const ownership = { kiloSessionId: 'ses_12345678901234567890123456' };

type CallerContext = {
  user: User;
  headersList?: Headers;
  scopedUtsBrowserSession?: true;
};

type Caller = {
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

  it('propagates control-token failures from getSandboxStatus instead of masking them as forbidden', async () => {
    mockCreateCloudAgentControlToken.mockRejectedValueOnce(new Error('token mint failed'));
    await expect(
      createCaller({ user, headersList: new Headers() }).getSandboxStatus({
        cloudAgentSessionId: sessionId,
      })
    ).rejects.toThrow('token mint failed');
  });
});
