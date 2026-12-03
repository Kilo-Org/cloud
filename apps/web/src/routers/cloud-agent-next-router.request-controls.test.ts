import { describe, expect, it, jest, beforeEach, afterEach } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import type * as CloudAgentClientModule from '@/lib/cloud-agent-next/cloud-agent-client';
import type * as PersonalSessionReadModule from '@/lib/cloud-agent-next/personal-session-read';
import type * as ScopedBrowserReadModule from '@/lib/cloud-agent-next/scoped-browser-read';
import type * as StackedWorkspaceModule from '@/lib/cloud-agent/stacked-workspace-preparation';

const mockCreateCloudAgentControlToken = jest.fn<
  (user: User, headers?: Headers) => Promise<string>
>(async () => 'legacy-control-token');
const mockGetPreviewOptions =
  jest.fn<
    (
      input: CloudAgentClientModule.GetPreviewOptionsInput
    ) => Promise<{ enabled: false } | { enabled: true; hostTemplate: string }>
  >();
const mockQueryScopedPreviewOptions =
  jest.fn<typeof ScopedBrowserReadModule.queryScopedPreviewOptions>();
const mockReadPersonalUtsStackedWorkspaceSource =
  jest.fn<typeof PersonalSessionReadModule.readPersonalUtsStackedWorkspaceSource>();
const mockResolveStackedWorkspaceSource =
  jest.fn<typeof StackedWorkspaceModule.resolveStackedWorkspaceSource>();

jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: jest.fn(async () => ({ token: 'legacy-control-token' })),
}));

jest.mock('@/lib/cloud-agent-next/request-control-token', () => ({
  createCloudAgentControlToken: (_user: User, headers?: Headers) =>
    mockCreateCloudAgentControlToken(_user, headers),
}));

jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: jest.fn(() => ({
    getPreviewOptions: (input: CloudAgentClientModule.GetPreviewOptionsInput) =>
      mockGetPreviewOptions(input),
    getSession: jest.fn(async (id: string) => ({ sessionId: id, userId: user.id })),
  })),
  createCloudAgentNextClientForModel: jest.fn(),
  rethrowCloudAgentError: jest.fn((error: unknown) => {
    throw error;
  }),
  rethrowCloudAgentInterruptError: jest.fn(),
}));

jest.mock('@/lib/cloud-agent-next/scoped-browser-read', () => ({
  queryScopedPreviewOptions: (...args: Parameters<typeof mockQueryScopedPreviewOptions>) =>
    mockQueryScopedPreviewOptions(...args),
}));

jest.mock('@/lib/cloud-agent-next/personal-session-read', () => ({
  ...jest.requireActual<typeof PersonalSessionReadModule>(
    '@/lib/cloud-agent-next/personal-session-read'
  ),
  readPersonalUtsStackedWorkspaceSource: (
    ...args: Parameters<typeof mockReadPersonalUtsStackedWorkspaceSource>
  ) => mockReadPersonalUtsStackedWorkspaceSource(...args),
}));

let mockUseRealResolver = false;
jest.mock('@/lib/cloud-agent/stacked-workspace-preparation', () => {
  const actual =
    jest.requireActual<typeof StackedWorkspaceModule>(
      '@/lib/cloud-agent/stacked-workspace-preparation'
    );
  return {
    ...actual,
    resolveStackedWorkspaceSource: (
      ...args: Parameters<typeof actual.resolveStackedWorkspaceSource>
    ) =>
      mockUseRealResolver
        ? actual.resolveStackedWorkspaceSource(...args)
        : mockResolveStackedWorkspaceSource(...args),
  };
});

jest.mock('@/lib/cloud-agent/session-ownership', () => ({
  verifyUserOwnsSessionV2ByCloudAgentId: jest.fn(),
}));

jest.mock('@/lib/cloud-agent-next/worktree-review-access', () => ({
  assertSessionWorktree: jest.fn(),
}));

jest.mock('@/lib/cloud-agent-next/worktree-chat', () => ({ createWorktreeChat: jest.fn() }));

jest.mock('@/lib/cloud-agent-next/preview-worktree-access', () => ({
  verifyUserOwnsPreviewWorktree: jest.fn(),
}));

// Synthetic parent and root rows for the real resolver. The table name comes from drizzle's own
// symbol so the factory keeps no import-time dependency on the schema module.
const mockParentRow = {
  userId: 'request-controls-owner',
  organizationId: null,
  deletionStartedAt: null,
  deletionCompletedAt: null,
};
const mockRootRow = {
  cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  gitUrl: 'https://github.com/acme/widgets',
  prNumber: null,
};
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: () => ({
      from: (table: object) => ({
        where: () => {
          const name = String((table as Record<symbol, unknown>)[Symbol.for('drizzle:Name')]);
          const rows = name === 'cloud_agent_worktrees' ? [mockParentRow] : [mockRootRow];
          return {
            limit: async () => rows,
            orderBy: () => ({ limit: async () => rows }),
          };
        },
      }),
    }),
  },
}));

const PREVIEW_FLAG = 'CLOUD_AGENT_PREVIEW_OPTIONS_TOKEN_ISSUER';
const WORKER_URL_VAR = 'NEXT_PUBLIC_CLOUD_AGENT_NEXT_WS_URL';
const originalWorkerUrl = process.env[WORKER_URL_VAR];
const STACKED_FLAG = 'CLOUD_AGENT_STACKED_WORKSPACE_READ_TOKEN_ISSUER';
const originalPreviewFlag = process.env[PREVIEW_FLAG];
const originalStackedFlag = process.env[STACKED_FLAG];

const user = { id: 'request-controls-owner', is_admin: false } as User;
const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const worktreeId = 'worktree_22222222-2222-4222-8222-222222222222';
const hostTemplate = 'p{port}-11111111111141118111111111111111.preview.test';
const stackedSource = {
  worktreeId,
  repository: 'acme/widgets',
  gitUrl: 'https://github.com/acme/widgets',
  platform: 'github' as const,
  branch: 'feature/stack',
  prNumber: null,
  basePushed: false,
  githubIntegrationId: null,
  providerInput: { githubRepo: 'acme/widgets', githubIntegrationId: null },
};

type CallerContext = {
  user: User;
  headersList: Headers;
  scopedUtsBrowserSession?: true;
  webSessionId?: string;
  webSessionPepper?: string | null;
  cloudAgentAuthority?: undefined;
};

let createCaller: (ctx: CallerContext) => {
  getPreviewOptions: (input: {
    cloudAgentSessionId?: string;
    worktreeId?: string;
    organizationId?: string;
  }) => Promise<{ enabled: false } | { enabled: true; urlTemplate: string }>;
  getStackedWorkspaceSource: (input: { worktreeId: string }) => Promise<unknown>;
};

// The router and tRPC init are loaded after the jest.mock factories above register their
// replacements, which a static import hoisted before them cannot guarantee for this harness.
beforeAll(async () => {
  const { createCallerFactory } = await import('@kilocode/web-shared/lib/trpc/init');
  const mod = await import('./cloud-agent-next-router');
  createCaller = createCallerFactory(mod.cloudAgentNextRouter) as unknown as typeof createCaller;
});

function scopedContext(): CallerContext {
  return {
    user,
    headersList: new Headers(),
    scopedUtsBrowserSession: true,
    webSessionId: 'browser-session',
    webSessionPepper: null,
    cloudAgentAuthority: undefined,
  };
}

function legacyContext(): CallerContext {
  return { user, headersList: new Headers(), cloudAgentAuthority: undefined };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUseRealResolver = false;
  process.env[PREVIEW_FLAG] = 'uts';
  process.env[STACKED_FLAG] = 'uts';
  mockGetPreviewOptions.mockResolvedValue({ enabled: true, hostTemplate });
  mockQueryScopedPreviewOptions.mockResolvedValue({ enabled: true, hostTemplate });
  mockReadPersonalUtsStackedWorkspaceSource.mockResolvedValue({
    sessionId,
    userId: user.id,
    branchName: 'feature/stack',
  });
  process.env[WORKER_URL_VAR] = 'wss://worker.test';
  mockResolveStackedWorkspaceSource.mockImplementation(async params => {
    await params.client.getSession('workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    return { source: stackedSource } as never;
  });
});

afterEach(() => {
  if (originalWorkerUrl === undefined) delete process.env[WORKER_URL_VAR];
  else process.env[WORKER_URL_VAR] = originalWorkerUrl;
  if (originalPreviewFlag === undefined) delete process.env[PREVIEW_FLAG];
  else process.env[PREVIEW_FLAG] = originalPreviewFlag;
  if (originalStackedFlag === undefined) delete process.env[STACKED_FLAG];
  else process.env[STACKED_FLAG] = originalStackedFlag;
});

describe('cloudAgentNextRouter.getPreviewOptions request controls', () => {
  it('keeps the legacy token when the selector is off', async () => {
    delete process.env[PREVIEW_FLAG];
    const result = await createCaller(scopedContext()).getPreviewOptions({
      cloudAgentSessionId: sessionId,
    });
    expect(result.enabled).toBe(true);
    expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
    expect(mockGetPreviewOptions).toHaveBeenCalledTimes(1);
    expect(mockQueryScopedPreviewOptions).not.toHaveBeenCalled();
  });

  it('reads through the scoped browser session and never mints a legacy token', async () => {
    const result = await createCaller(scopedContext()).getPreviewOptions({
      cloudAgentSessionId: sessionId,
    });
    expect(result.enabled).toBe(true);
    expect(mockQueryScopedPreviewOptions).toHaveBeenCalledTimes(1);
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
    expect(mockGetPreviewOptions).not.toHaveBeenCalled();
  });

  it('keeps the legacy token for a non-scoped caller even with the selector on', async () => {
    await createCaller(legacyContext()).getPreviewOptions({ cloudAgentSessionId: sessionId });
    expect(mockQueryScopedPreviewOptions).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
  });

  it('does not take the scoped arm when the input names an organization', async () => {
    await createCaller(scopedContext()).getPreviewOptions({
      cloudAgentSessionId: sessionId,
      organizationId: '11111111-1111-4111-8111-111111111111',
    });
    expect(mockQueryScopedPreviewOptions).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
    expect(mockGetPreviewOptions).toHaveBeenCalledWith({
      cloudAgentSessionId: sessionId,
      organizationId: '11111111-1111-4111-8111-111111111111',
    });
  });

  it("returns the Worker's enabled:false without a legacy retry", async () => {
    mockQueryScopedPreviewOptions.mockResolvedValueOnce({ enabled: false });
    const result = await createCaller(scopedContext()).getPreviewOptions({
      cloudAgentSessionId: sessionId,
    });
    expect(result).toEqual({ enabled: false });
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
  });

  it.each([['UNAUTHORIZED'], ['FORBIDDEN']] as const)(
    'treats a scoped %s refusal as terminal without a legacy retry',
    async code => {
      mockQueryScopedPreviewOptions.mockRejectedValueOnce(new TRPCError({ code }));
      const result = await createCaller(scopedContext()).getPreviewOptions({
        cloudAgentSessionId: sessionId,
      });
      expect(result).toEqual({ enabled: false });
      expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
      expect(mockGetPreviewOptions).not.toHaveBeenCalled();
    }
  );

  it('surfaces a transient scoped failure instead of caching enabled:false', async () => {
    mockQueryScopedPreviewOptions.mockRejectedValueOnce(
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Preview options are unavailable' })
    );
    await expect(
      createCaller(scopedContext()).getPreviewOptions({ cloudAgentSessionId: sessionId })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
    expect(mockGetPreviewOptions).not.toHaveBeenCalled();
  });

  it('wraps a non-tRPC transient scoped failure as a retryable service error', async () => {
    mockQueryScopedPreviewOptions.mockRejectedValueOnce(new Error('network down'));
    await expect(
      createCaller(scopedContext()).getPreviewOptions({ cloudAgentSessionId: sessionId })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
  });
});

describe('cloudAgentNextRouter.getStackedWorkspaceSource request controls', () => {
  it('keeps the legacy token when the selector is off', async () => {
    delete process.env[STACKED_FLAG];
    await createCaller(scopedContext()).getStackedWorkspaceSource({ worktreeId });
    expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
    expect(mockReadPersonalUtsStackedWorkspaceSource).not.toHaveBeenCalled();
  });

  it('passes the scoped reader as the session source and never mints a legacy token', async () => {
    const result = await createCaller(scopedContext()).getStackedWorkspaceSource({ worktreeId });
    expect(result).toEqual(stackedSource);
    expect(mockReadPersonalUtsStackedWorkspaceSource).toHaveBeenCalledTimes(1);
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
  });

  it('keeps the legacy token for a non-scoped caller even with the selector on', async () => {
    await createCaller(legacyContext()).getStackedWorkspaceSource({ worktreeId });
    expect(mockReadPersonalUtsStackedWorkspaceSource).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentControlToken).toHaveBeenCalledTimes(1);
  });

  it('refuses a foreign source through the real resolver without a legacy retry', async () => {
    mockUseRealResolver = true;
    mockReadPersonalUtsStackedWorkspaceSource.mockRejectedValueOnce(
      new TRPCError({ code: 'UNAUTHORIZED', message: 'Browser session is no longer current' })
    );
    await expect(
      createCaller(scopedContext()).getStackedWorkspaceSource({ worktreeId })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Could not read the branch of that workspace. Try again.',
    });
    expect(mockReadPersonalUtsStackedWorkspaceSource).toHaveBeenCalledTimes(1);
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
  });
});
