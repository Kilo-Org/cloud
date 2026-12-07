import { describe, expect, it, jest, beforeAll, beforeEach, afterEach } from '@jest/globals';
import { TRPCClientError } from '@trpc/client';
import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import type * as CloudAgentClientModule from '@/lib/cloud-agent-next/cloud-agent-client';
import type * as ScopedBrowserReadModule from '@/lib/cloud-agent-next/scoped-browser-read';

const mockCreateCloudAgentControlToken = jest.fn<
  (user: User, headers?: Headers) => Promise<string>
>(async () => 'legacy-control-token');
const mockGetMessageResult =
  jest.fn<CloudAgentClientModule.CloudAgentNextClient['getMessageResult']>();
const mockQueryScopedMessageResult =
  jest.fn<typeof ScopedBrowserReadModule.queryScopedMessageResult>();
const mockGetSessionMessagesPage =
  jest.fn<CloudAgentClientModule.CloudAgentNextClient['getSessionMessagesPage']>();
const mockQueryScopedSessionMessagesPage =
  jest.fn<typeof ScopedBrowserReadModule.queryScopedSessionMessagesPage>();
const mockCreateScopedSessionQueries =
  jest.fn<typeof ScopedBrowserReadModule.createScopedSessionQueries>();
const mockVerifyUserOwnsSessionV2ByCloudAgentId =
  jest.fn<(...args: unknown[]) => Promise<{ kiloSessionId: string } | null>>();

jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: jest.fn(async () => ({ token: 'legacy-control-token' })),
}));

jest.mock('@/lib/cloud-agent-next/request-control-token', () => ({
  createCloudAgentControlToken: (_user: User, headers?: Headers) =>
    mockCreateCloudAgentControlToken(_user, headers),
}));

jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: jest.fn(() => ({
    getMessageResult: mockGetMessageResult,
    getSessionMessagesPage: mockGetSessionMessagesPage,
  })),
  createCloudAgentNextClientForModel: jest.fn(),
  rethrowCloudAgentError: jest.fn((error: unknown) => {
    throw error;
  }),
  rethrowCloudAgentInterruptError: jest.fn(),
}));

jest.mock('@/lib/cloud-agent-next/scoped-browser-read', () => ({
  createScopedSessionQueries: (...args: Parameters<typeof mockCreateScopedSessionQueries>) =>
    mockCreateScopedSessionQueries(...args),
  queryScopedMessageResult: (...args: Parameters<typeof mockQueryScopedMessageResult>) =>
    mockQueryScopedMessageResult(...args),
  queryScopedSessionMessagesPage: (
    ...args: Parameters<typeof mockQueryScopedSessionMessagesPage>
  ) => mockQueryScopedSessionMessagesPage(...args),
}));

jest.mock('@/lib/cloud-agent/session-ownership', () => ({
  verifyUserOwnsSessionV2ByCloudAgentId: (...args: unknown[]) =>
    mockVerifyUserOwnsSessionV2ByCloudAgentId(...args),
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

const FLAG = 'CLOUD_AGENT_MESSAGE_RESULT_TOKEN_ISSUER';
const originalFlag = process.env[FLAG];

const user = { id: 'message-result-owner', is_admin: false } as User;
const sessionId = 'workspace_33333333-3333-4333-8333-333333333333';
const worktreeId = 'worktree_44444444-4444-4444-8444-444444444444';
const messageId = 'msg_123456789abc123456789ABCDE';
const answer = {
  cloudAgentSessionId: sessionId,
  messageId,
  status: 'completed' as const,
  createdAt: 1,
};
const worktreeAuthority = {
  version: 1 as const,
  ownerId: user.id,
  parentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  organizationId: null,
  authorizationId: '12345678-1234-4234-8234-123456789abc',
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
};

type CallerContext = {
  user: User;
  headersList: Headers;
  scopedUtsBrowserSession?: true;
  webSessionId?: string;
  webSessionPepper?: string | null;
  cloudAgentAuthority?: typeof worktreeAuthority;
};

type SessionReads = {
  getSession: (input: { cloudAgentSessionId: string }) => Promise<unknown>;
  getSessionMessagesPage: (input: {
    sessionId: string;
    kiloSessionId?: string;
  }) => Promise<unknown>;
};

let createCaller: (ctx: CallerContext) => SessionReads & {
  getMessageResult: (input: {
    cloudAgentSessionId: string;
    expectedWorktreeId?: string;
    messageId: string;
  }) => Promise<unknown>;
};
let createMountedCaller: (ctx: CallerContext) => { cloudAgentNext: SessionReads };

// Loaded after the mock factories register; a static import cannot run the jest.mock
// replacements for this harness in the required order.
beforeAll(async () => {
  const { createCallerFactory, createTRPCRouter } =
    await import('@kilocode/web-shared/lib/trpc/init');
  const mod = await import('./cloud-agent-next-router');
  createCaller = createCallerFactory(mod.cloudAgentNextRouter) as unknown as typeof createCaller;
  const root = createTRPCRouter({ cloudAgentNext: mod.cloudAgentNextRouter });
  createMountedCaller = createCallerFactory(root) as unknown as typeof createMountedCaller;
});

function scopedContext(): CallerContext {
  return {
    user,
    headersList: new Headers(),
    scopedUtsBrowserSession: true,
    webSessionId: 'browser-session',
    webSessionPepper: null,
  };
}

function legacyContext(): CallerContext {
  return { user, headersList: new Headers() };
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env[FLAG] = 'uts';
  mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValue({
    kiloSessionId: 'ses_12345678901234567890123456',
  });
  mockGetMessageResult.mockResolvedValue(answer);
  mockQueryScopedMessageResult.mockResolvedValue(answer);
});

afterEach(() => {
  if (originalFlag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = originalFlag;
});

describe('cloudAgentNextRouter.getMessageResult request controls', () => {
  const input = { cloudAgentSessionId: sessionId, expectedWorktreeId: worktreeId, messageId };

  it('reads through the scoped browser session and never mints a legacy token', async () => {
    await expect(createCaller(scopedContext()).getMessageResult(input)).resolves.toEqual(answer);
    expect(mockQueryScopedMessageResult).toHaveBeenCalledTimes(1);
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
    expect(mockGetMessageResult).not.toHaveBeenCalled();
  });

  it('keeps the legacy token for a non-scoped caller even with the selector on', async () => {
    await createCaller(legacyContext()).getMessageResult(input);
    expect(mockQueryScopedMessageResult).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
  });

  it('keeps the delegated-authority policy: denied before any credential', async () => {
    await expect(
      createCaller({
        ...legacyContext(),
        cloudAgentAuthority: worktreeAuthority,
      }).getMessageResult({ cloudAgentSessionId: sessionId, messageId })
    ).rejects.toBeInstanceOf(TRPCError);
    expect(mockQueryScopedMessageResult).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
  });

  it('requires the worktree binding before choosing any credential', async () => {
    await expect(
      createCaller(scopedContext()).getMessageResult({ cloudAgentSessionId: sessionId, messageId })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
    expect(mockQueryScopedMessageResult).not.toHaveBeenCalled();
  });

  it('refuses a foreign session before choosing any credential', async () => {
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce(null);
    await expect(createCaller(scopedContext()).getMessageResult(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
    expect(mockQueryScopedMessageResult).not.toHaveBeenCalled();
  });

  it('propagates a scoped refusal without a legacy retry', async () => {
    mockQueryScopedMessageResult.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Cloud Agent session access denied' })
    );
    await expect(createCaller(scopedContext()).getMessageResult(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
    expect(mockGetMessageResult).not.toHaveBeenCalled();
  });
});

describe('cloudAgentNextRouter.getSessionMessagesPage hydration controls', () => {
  const HISTORY_FLAG = 'CLOUD_AGENT_SESSION_HISTORY_TOKEN_ISSUER';
  const originalHistoryFlag = process.env[HISTORY_FLAG];
  const page = null;
  const input = { sessionId };

  beforeEach(() => {
    process.env[HISTORY_FLAG] = 'uts';
    mockGetSessionMessagesPage.mockResolvedValue(page as never);
    mockQueryScopedSessionMessagesPage.mockResolvedValue(page as never);
  });
  afterEach(() => {
    if (originalHistoryFlag === undefined) delete process.env[HISTORY_FLAG];
    else process.env[HISTORY_FLAG] = originalHistoryFlag;
  });

  it('hydrates only through the scoped browser session and never mints a legacy token', async () => {
    await createCaller(scopedContext()).getSessionMessagesPage(input);
    expect(mockQueryScopedSessionMessagesPage).toHaveBeenCalledTimes(1);
    expect(mockQueryScopedSessionMessagesPage.mock.calls[0]?.[1]).toMatchObject(input);
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('keeps the legacy token for a non-scoped caller even with the selector on', async () => {
    await createCaller(legacyContext()).getSessionMessagesPage(input);
    expect(mockQueryScopedSessionMessagesPage).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
  });

  it('reads a child session through the existing child-history path, chosen up front', async () => {
    const child = { ...input, kiloSessionId: 'ses_abcdefabcdefabcdefabcdefab' };
    await createCaller(scopedContext()).getSessionMessagesPage(child);
    expect(mockQueryScopedSessionMessagesPage).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
    expect(mockGetSessionMessagesPage).toHaveBeenCalledWith(child);
  });

  it('keeps the scoped path when the requested session is the root', async () => {
    await createCaller(scopedContext()).getSessionMessagesPage({
      ...input,
      kiloSessionId: 'ses_12345678901234567890123456',
    });
    expect(mockQueryScopedSessionMessagesPage).toHaveBeenCalledTimes(1);
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
  });

  it('refuses a foreign session before choosing any credential', async () => {
    mockVerifyUserOwnsSessionV2ByCloudAgentId.mockResolvedValueOnce(null);
    await expect(createCaller(scopedContext()).getSessionMessagesPage(input)).rejects.toMatchObject(
      {
        code: 'FORBIDDEN',
      }
    );
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
    expect(mockQueryScopedSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('propagates a scoped refusal without a legacy retry', async () => {
    mockQueryScopedSessionMessagesPage.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Cloud Agent session access denied' })
    );
    await expect(createCaller(scopedContext()).getSessionMessagesPage(input)).rejects.toMatchObject(
      {
        code: 'FORBIDDEN',
      }
    );
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
    expect(mockGetSessionMessagesPage).not.toHaveBeenCalled();
  });
});

describe('cloudAgentNext session reads answer and count a retryable failure', () => {
  const TIMEOUT_MESSAGE = 'The operation was aborted due to timeout';

  function timeoutClientError() {
    const cause = new Error(TIMEOUT_MESSAGE);
    cause.name = 'TimeoutError';
    return TRPCClientError.from(cause);
  }

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('counts getSession once with the full procedure path and the transport deadline', async () => {
    jest.useFakeTimers();
    mockCreateScopedSessionQueries.mockResolvedValueOnce({
      getSession: async () => {
        jest.advanceTimersByTime(2_500);
        throw timeoutClientError();
      },
      getPreparationAttempts: async () => [],
    });
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      createMountedCaller(scopedContext()).cloudAgentNext.getSession({
        cloudAgentSessionId: sessionId,
      })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session state is temporarily unavailable. Try again.',
    });

    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      type: 'session_read_unavailable',
      path: 'cloudAgentNext.getSession',
      causeClass: 'transport_timeout',
      elapsedMs: 2_500,
    });
    log.mockRestore();
  });

  it('counts getSessionMessagesPage once with the full procedure path', async () => {
    jest.useFakeTimers();
    mockQueryScopedSessionMessagesPage.mockImplementationOnce(async () => {
      jest.advanceTimersByTime(3_400);
      throw timeoutClientError();
    });
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      createMountedCaller(scopedContext()).cloudAgentNext.getSessionMessagesPage({
        sessionId,
      })
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session messages are temporarily unavailable. Try again.',
    });

    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      type: 'session_read_unavailable',
      path: 'cloudAgentNext.getSessionMessagesPage',
      causeClass: 'transport_timeout',
      elapsedMs: 3_400,
    });
    log.mockRestore();
  });
});
