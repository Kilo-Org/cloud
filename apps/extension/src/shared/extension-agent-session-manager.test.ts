/* eslint-disable require-await, @typescript-eslint/require-await, typescript-eslint/no-unsafe-type-assertion, max-lines, jest/no-hooks, jest/max-expects, vitest/prefer-called-once -- injectable fakes settle without await; mock objects use `as never` for tRPC types; tests exceed line limit to keep related assertions together; beforeEach is standard test setup; max-expects flagged on tests that verify full mock call shape; prefer-called-once conflicts with prefer-called-times */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CloudAgentSessionId,
  CreateSessionManagerConfig,
  KiloSessionId,
  SessionManager,
} from '@kilocode/cloud-agent-sdk';

// Snapshot the config that gets passed to createSessionManager so every test
// Can assert on the individual fields without reaching into the SDK.
let capturedConfig: CreateSessionManagerConfig | null = null;
const mockDestroyManager = vi.fn();
const mockCreateSessionManager = vi.fn((config: CreateSessionManagerConfig): SessionManager => {
  capturedConfig = config;
  return { atoms: {} as never, destroy: mockDestroyManager } as unknown as SessionManager;
});

// eslint-disable-next-line typescript-eslint/consistent-type-imports -- vi.mock type parameter requires dynamic import() type
vi.mock<typeof import('@kilocode/cloud-agent-sdk')>(
  import('@kilocode/cloud-agent-sdk'),
  async importOriginal => ({
    // eslint-disable-next-line typescript-eslint/consistent-type-imports -- importOriginal preserves the real SDK contract for non-mocked exports
    ...(await importOriginal<typeof import('@kilocode/cloud-agent-sdk')>()),
    createBrowserLifecycleHooks: vi.fn(() => ({})),
    createSessionManager: mockCreateSessionManager,
  })
);

const {
  createExtensionAgentSessionManager,
  fetchSessionWithNotFoundRetry,
  readFetchSessionErrorCode,
} = await import('./extension-agent-session-manager');
const { getCloudAgentWsUrl } = await import('./cloud-agent-config');

const SESSION_ID = 'ses_test_session_id_0000000001' as KiloSessionId;
const CLOUD_AGENT_ID = 'agent_12345678-1234-1234-1234-123456789abc';

function mockQuery(result: unknown) {
  return vi.fn(async () => result);
}
function mockMutate(result?: unknown) {
  return vi.fn(async () => result);
}

function makeTrpcMock() {
  const get = mockQuery({ parent_session_id: null, session_id: SESSION_ID });
  const getSessionMessages = mockQuery({ info: { id: SESSION_ID }, messages: [] });
  const getSessionMessagesPage = mockQuery({
    history: null,
    kiloSessionId: SESSION_ID,
  });
  const getWithRuntimeState = mockQuery({
    associatedPr: null,
    cloud_agent_session_id: CLOUD_AGENT_ID,
    created_at: new Date(),
    created_on_platform: 'web',
    git_branch: null,
    git_url: null,
    organization_id: null,
    runtimeState: null,
    session_id: SESSION_ID,
    title: 'test',
    total_cost_microdollars: 0,
    updated_at: new Date(),
    version: 1,
  });
  const list = mockQuery({ sessions: [] });
  const sendMessage = mockMutate();
  const interruptSession = mockMutate();
  const answerQuestion = mockMutate();
  const rejectQuestion = mockMutate();
  const answerPermission = mockMutate();
  const prepareSession = mockMutate({
    cloudAgentSessionId: CLOUD_AGENT_ID,
    kiloSessionId: SESSION_ID,
  });
  const initiateFromPreparedSession = mockMutate();

  const orgSendMessage = mockMutate();
  const orgInterruptSession = mockMutate();
  const orgAnswerQuestion = mockMutate();
  const orgRejectQuestion = mockMutate();
  const orgAnswerPermission = mockMutate();
  const orgPrepareSession = mockMutate({
    cloudAgentSessionId: CLOUD_AGENT_ID,
    kiloSessionId: SESSION_ID,
  });
  const orgInitiateFromPreparedSession = mockMutate();
  const getCloudSession = mockQuery(null);
  const getCloudSessionMessagesPage = mockQuery(null);
  const getOrganizationCloudSession = mockQuery(null);
  const getOrganizationCloudSessionMessagesPage = mockQuery(null);

  return {
    activeSessions: { list: { query: list } },
    cliSessionsV2: {
      get: { query: get },
      getSessionMessages: { query: getSessionMessages },
      getSessionMessagesPage: { query: getSessionMessagesPage },
      getWithRuntimeState: { query: getWithRuntimeState },
    },
    cloudAgentNext: {
      answerPermission: { mutate: answerPermission },
      answerQuestion: { mutate: answerQuestion },
      getSession: { query: getCloudSession },
      getSessionMessagesPage: { query: getCloudSessionMessagesPage },
      initiateFromPreparedSession: { mutate: initiateFromPreparedSession },
      interruptSession: { mutate: interruptSession },
      prepareSession: { mutate: prepareSession },
      rejectQuestion: { mutate: rejectQuestion },
      sendMessage: { mutate: sendMessage },
    },
    organizations: {
      cloudAgentNext: {
        answerPermission: { mutate: orgAnswerPermission },
        answerQuestion: { mutate: orgAnswerQuestion },
        getSession: { query: getOrganizationCloudSession },
        getSessionMessagesPage: { query: getOrganizationCloudSessionMessagesPage },
        initiateFromPreparedSession: { mutate: orgInitiateFromPreparedSession },
        interruptSession: { mutate: orgInterruptSession },
        prepareSession: { mutate: orgPrepareSession },
        rejectQuestion: { mutate: orgRejectQuestion },
        sendMessage: { mutate: orgSendMessage },
      },
    },
  };
}

function makeDefaultOptions() {
  return {
    apiBaseUrl: 'https://api.test',
    getToken: vi.fn(() => 'test-token'),
    organizationId: null as string | null,
    store: { get: vi.fn(), set: vi.fn(), sub: vi.fn() } as never,
    trpcClient: makeTrpcMock() as never,
    userWebConnection: {} as never,
  };
}

function notFoundError(): Error {
  const error = new Error('Session not found') as Error & { data: { code: string } };
  error.data = { code: 'NOT_FOUND' };
  return error;
}

function withFakeFetch(response: Response) {
  const originalFetch = globalThis.fetch;
  const mock = vi.fn(async () => response);
  globalThis.fetch = mock as never;
  return {
    mock,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    // eslint-disable-next-line no-await-in-loop -- deterministically flush chained promise continuations
    await Promise.resolve();
  }
}

describe('extension workspace DO callbacks', () => {
  const sessionId = 'workspace_12345678-1234-4234-9234-123456789abc' as CloudAgentSessionId;

  beforeEach(() => {
    capturedConfig = null;
    mockCreateSessionManager.mockClear();
  });

  it.each([
    {
      organizationId: null,
      requestScope: {},
      selectRoutes: (trpc: ReturnType<typeof makeTrpcMock>) => ({
        active: trpc.cloudAgentNext,
        inactive: trpc.organizations.cloudAgentNext,
      }),
    },
    {
      organizationId: 'org-1',
      requestScope: { organizationId: 'org-1' },
      selectRoutes: (trpc: ReturnType<typeof makeTrpcMock>) => ({
        active: trpc.organizations.cloudAgentNext,
        inactive: trpc.cloudAgentNext,
      }),
    },
  ])(
    'uses only DO metadata and initial/older page APIs for scope $organizationId',
    async ({ organizationId, requestScope, selectRoutes }) => {
      const trpc = makeTrpcMock();
      createExtensionAgentSessionManager({
        ...makeDefaultOptions(),
        organizationId,
        trpcClient: trpc as never,
      });
      const config = mockCreateSessionManager.mock.calls.at(-1)?.[0];
      expect(config).toBeDefined();
      await config?.fetchCloudSession?.(sessionId);
      await config?.fetchCloudSnapshotPage?.(sessionId, {});
      await config?.fetchCloudSnapshotPage?.(sessionId, { cursor: 'older', limit: 20 });
      const childPageOptions = {
        cursor: 'child-older',
        kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
        limit: 10,
      };
      await config?.fetchCloudSnapshotPage?.(sessionId, childPageOptions);
      const { active, inactive } = selectRoutes(trpc);
      expect(active.getSession.query).toHaveBeenCalledWith({
        ...requestScope,
        cloudAgentSessionId: sessionId,
      });
      expect(active.getSessionMessagesPage.query).toHaveBeenNthCalledWith(1, {
        ...requestScope,
        sessionId,
      });
      expect(active.getSessionMessagesPage.query).toHaveBeenNthCalledWith(2, {
        ...requestScope,
        cursor: 'older',
        limit: 20,
        sessionId,
      });
      expect(active.getSessionMessagesPage.query).toHaveBeenNthCalledWith(3, {
        ...requestScope,
        ...childPageOptions,
        sessionId,
      });
      expect(inactive.getSessionMessagesPage.query).not.toHaveBeenCalled();
      expect(trpc.cliSessionsV2.getWithRuntimeState.query).not.toHaveBeenCalled();
      expect(trpc.cliSessionsV2.getSessionMessages.query).not.toHaveBeenCalled();
      expect(trpc.cliSessionsV2.getSessionMessagesPage.query).not.toHaveBeenCalled();
    }
  );
});

describe('readFetchSessionErrorCode', () => {
  it('reads data.code', () => {
    expect(readFetchSessionErrorCode({ data: { code: 'NOT_FOUND' } })).toBe('NOT_FOUND');
  });

  it('reads shape.data.code', () => {
    expect(readFetchSessionErrorCode({ shape: { data: { code: 'FORBIDDEN' } } })).toBe('FORBIDDEN');
  });

  it('reads top-level code', () => {
    expect(readFetchSessionErrorCode({ code: 'TIMEOUT' })).toBe('TIMEOUT');
  });

  it('returns undefined for non-objects', () => {
    expect(readFetchSessionErrorCode(null)).toBeUndefined();
    expect(readFetchSessionErrorCode('nope')).toBeUndefined();
  });
});

describe('fetchSessionWithNotFoundRetry', () => {
  type QueryFn = NonNullable<Parameters<typeof fetchSessionWithNotFoundRetry>[1]>['query'];
  const ok = { ok: true } as unknown as Awaited<ReturnType<NonNullable<QueryFn>>>;

  it('returns on the first successful query without sleeping', async () => {
    const queryMock = vi.fn(async () => ok);
    const sleep = vi.fn(async () => {});
    await expect(
      fetchSessionWithNotFoundRetry(SESSION_ID, {
        query: queryMock as unknown as QueryFn,
        sleep,
      })
    ).resolves.toBe(ok);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries NOT_FOUND up to 8 times then succeeds on the 9th', async () => {
    const queryMock = vi
      .fn()
      .mockRejectedValueOnce(notFoundError())
      .mockRejectedValueOnce(notFoundError())
      .mockRejectedValueOnce(notFoundError())
      .mockRejectedValueOnce(notFoundError())
      .mockRejectedValueOnce(notFoundError())
      .mockRejectedValueOnce(notFoundError())
      .mockRejectedValueOnce(notFoundError())
      .mockRejectedValueOnce(notFoundError())
      .mockResolvedValueOnce(ok);
    const sleep = vi.fn(async () => {});

    await expect(
      fetchSessionWithNotFoundRetry(SESSION_ID, {
        query: queryMock as unknown as QueryFn,
        sleep,
      })
    ).resolves.toBe(ok);

    // 1 initial + 8 retries
    expect(queryMock).toHaveBeenCalledTimes(9);
    expect(sleep).toHaveBeenCalledTimes(8);
    expect(sleep).toHaveBeenCalledWith(1000);
  });

  it('exhausts 8 retries then throws on the 9th attempt', async () => {
    const queryMock = vi.fn(async () => {
      throw notFoundError();
    });
    const sleep = vi.fn(async () => {});

    await expect(
      fetchSessionWithNotFoundRetry(SESSION_ID, {
        query: queryMock as unknown as QueryFn,
        sleep,
      })
    ).rejects.toMatchObject({ data: { code: 'NOT_FOUND' } });

    // 1 initial + 8 retries = 9 total calls
    expect(queryMock).toHaveBeenCalledTimes(9);
    expect(sleep).toHaveBeenCalledTimes(8);
  });

  it('fails immediately on non-NOT_FOUND error', async () => {
    const error = Object.assign(new Error('boom'), { data: { code: 'INTERNAL_SERVER_ERROR' } });
    const queryMock = vi.fn(async () => {
      throw error;
    });
    const sleep = vi.fn(async () => {});

    await expect(
      fetchSessionWithNotFoundRetry(SESSION_ID, {
        query: queryMock as unknown as QueryFn,
        sleep,
      })
    ).rejects.toBe(error);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('fails immediately when the error has no tRPC code', async () => {
    const error = new Error('network');
    const queryMock = vi.fn(async () => {
      throw error;
    });
    const sleep = vi.fn(async () => {});

    await expect(
      fetchSessionWithNotFoundRetry(SESSION_ID, {
        query: queryMock as unknown as QueryFn,
        sleep,
      })
    ).rejects.toBe(error);
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('createExtensionAgentSessionManager', () => {
  beforeEach(() => {
    capturedConfig = null;
    mockCreateSessionManager.mockClear();
    mockDestroyManager.mockClear();
  });

  it('passes lifecycle hooks, store, and userWebConnection into the SDK', () => {
    const opts = makeDefaultOptions();
    createExtensionAgentSessionManager(opts);
    expect(capturedConfig!.store).toBe(opts.store);
    expect(capturedConfig!.userWebConnection).toBe(opts.userWebConnection);
    expect(capturedConfig!.lifecycleHooks).toBeTruthy();
    expect(capturedConfig!.websocketBaseUrl).toBe(getCloudAgentWsUrl());
    expect(capturedConfig!.spawnedSessionOpen).toStrictEqual({
      graceMs: 20_000,
      maxAttempts: 13,
      retryDelayMs: 1500,
    });
    expect('fetchSnapshot' in capturedConfig!).toBe(false);
    expect(capturedConfig!.fetchSnapshotPage).toBeTypeOf('function');
  });

  describe('resolveSession', () => {
    it('fails fast on NOT_FOUND instead of retrying every open', async () => {
      const trpc = makeTrpcMock();
      const query = vi
        .spyOn(trpc.cliSessionsV2.getWithRuntimeState, 'query')
        .mockImplementation(async () => {
          throw notFoundError();
        });
      createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

      await expect(capturedConfig!.resolveSession(SESSION_ID)).rejects.toThrow('Session not found');
      expect(query).toHaveBeenCalledTimes(1);
      expect(trpc.cliSessionsV2.get.query).not.toHaveBeenCalled();
    });

    it('returns cloud-agent when cloud_agent_session_id is present', async () => {
      const trpc = makeTrpcMock();
      // Make get return a session with cloud_agent_session_id
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        cloud_agent_session_id: CLOUD_AGENT_ID,
        session_id: SESSION_ID,
      });
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      const result = await capturedConfig!.resolveSession(SESSION_ID);
      expect(result).toStrictEqual({
        cloudAgentSessionId: CLOUD_AGENT_ID,
        kiloSessionId: SESSION_ID,
        type: 'cloud-agent',
      });
    });

    it('returns remote when session is in active sessions with capabilities', async () => {
      const trpc = makeTrpcMock();
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        cloud_agent_session_id: null,
        session_id: SESSION_ID,
      });
      trpc.activeSessions.list.query = mockQuery({
        sessions: [{ capabilities: { attachments: true }, id: SESSION_ID }],
      });
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      const result = await capturedConfig!.resolveSession(SESSION_ID);
      expect(result).toStrictEqual({
        capabilities: { attachments: true },
        kiloSessionId: SESSION_ID,
        type: 'remote',
      });
    });

    it('returns remote without capabilities when session is in active sessions but has no capabilities', async () => {
      const trpc = makeTrpcMock();
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        cloud_agent_session_id: null,
        session_id: SESSION_ID,
      });
      trpc.activeSessions.list.query = mockQuery({
        sessions: [{ id: SESSION_ID }],
      });
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      const result = await capturedConfig!.resolveSession(SESSION_ID);
      expect(result).toStrictEqual({ kiloSessionId: SESSION_ID, type: 'remote' });
    });

    it('returns read-only when session is not in active sessions', async () => {
      const trpc = makeTrpcMock();
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        cloud_agent_session_id: null,
        session_id: SESSION_ID,
      });
      trpc.activeSessions.list.query = mockQuery({ sessions: [] });
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      const result = await capturedConfig!.resolveSession(SESSION_ID);
      expect(result).toStrictEqual({ kiloSessionId: SESSION_ID, type: 'read-only' });
    });

    it('does not treat empty cloud_agent_session_id as cloud-agent', async () => {
      const trpc = makeTrpcMock();
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        cloud_agent_session_id: '',
        session_id: SESSION_ID,
      });
      trpc.activeSessions.list.query = mockQuery({ sessions: [] });
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      const result = await capturedConfig!.resolveSession(SESSION_ID);
      expect(result).toStrictEqual({ kiloSessionId: SESSION_ID, type: 'read-only' });
    });

    it('propagates a failed cliSessionsV2.get query', async () => {
      const trpc = makeTrpcMock();
      const error = new Error('DB down');
      vi.spyOn(trpc.cliSessionsV2.getWithRuntimeState, 'query').mockImplementation(async () => {
        throw error;
      });
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      await expect(capturedConfig!.resolveSession(SESSION_ID)).rejects.toBe(error);
    });

    it('passes organizationId to activeSessions.list when org is set', async () => {
      const trpc = makeTrpcMock();
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        cloud_agent_session_id: null,
        session_id: SESSION_ID,
      });
      const listQuery = mockQuery({ sessions: [] });
      trpc.activeSessions.list.query = listQuery;
      const opts = {
        ...makeDefaultOptions(),
        organizationId: '550e8400-e29b-41d4-a716-446655440000',
        trpcClient: trpc as never,
      };
      createExtensionAgentSessionManager(opts);
      await capturedConfig!.resolveSession(SESSION_ID);
      expect(listQuery).toHaveBeenCalledWith({
        organizationId: '550e8400-e29b-41d4-a716-446655440000',
        sessionId: SESSION_ID,
      });
    });

    it('passes organizationId: null to activeSessions.list when personal (null)', async () => {
      const trpc = makeTrpcMock();
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        cloud_agent_session_id: null,
        session_id: SESSION_ID,
      });
      const listQuery = mockQuery({ sessions: [] });
      trpc.activeSessions.list.query = listQuery;
      const opts = { ...makeDefaultOptions(), organizationId: null, trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      await capturedConfig!.resolveSession(SESSION_ID);
      expect(listQuery).toHaveBeenCalledWith({ organizationId: null, sessionId: SESSION_ID });
    });

    it('filters a legacy full-roster response down to the requested session', async () => {
      const trpc = makeTrpcMock();
      const otherId = 'ses_test_session_id_0000000002' as KiloSessionId;
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        cloud_agent_session_id: null,
        session_id: SESSION_ID,
      });
      const listQuery = vi
        .fn()
        .mockResolvedValueOnce({
          sessions: [
            { capabilities: { attachments: true }, id: SESSION_ID },
            { capabilities: { attachments: false }, id: otherId },
          ],
        })
        .mockResolvedValueOnce({ sessions: [{ id: otherId }, { id: SESSION_ID }] });
      trpc.activeSessions.list.query = listQuery as never;
      createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

      await expect(capturedConfig!.resolveSession(SESSION_ID)).resolves.toStrictEqual({
        capabilities: { attachments: true },
        kiloSessionId: SESSION_ID,
        type: 'remote',
      });
      await expect(capturedConfig!.resolveSession(otherId)).resolves.toStrictEqual({
        kiloSessionId: otherId,
        type: 'remote',
      });
      expect(listQuery).toHaveBeenCalledTimes(2);
      expect(listQuery).toHaveBeenNthCalledWith(1, {
        organizationId: null,
        sessionId: SESSION_ID,
      });
      expect(listQuery).toHaveBeenNthCalledWith(2, {
        organizationId: null,
        sessionId: otherId,
      });
    });

    it('does not reuse a targeted active-session result across sessions', async () => {
      const trpc = makeTrpcMock();
      const otherId = 'ses_test_session_id_0000000002' as KiloSessionId;
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        cloud_agent_session_id: null,
        session_id: SESSION_ID,
      });
      const listQuery = vi.fn(async ({ sessionId }: { sessionId: KiloSessionId }) => ({
        sessions: [{ id: sessionId }],
      }));
      trpc.activeSessions.list.query = listQuery as never;
      createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

      await expect(capturedConfig!.resolveSession(SESSION_ID)).resolves.toStrictEqual({
        kiloSessionId: SESSION_ID,
        type: 'remote',
      });
      await expect(capturedConfig!.resolveSession(otherId)).resolves.toStrictEqual({
        kiloSessionId: otherId,
        type: 'remote',
      });
      expect(listQuery).toHaveBeenCalledTimes(2);
    });

    it('filters host active-session snapshots to the requested session', async () => {
      const trpc = makeTrpcMock();
      const otherId = 'ses_test_session_id_0000000002' as KiloSessionId;
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        cloud_agent_session_id: null,
        session_id: SESSION_ID,
      });
      const listQuery = mockQuery({ sessions: [] });
      trpc.activeSessions.list.query = listQuery;
      createExtensionAgentSessionManager({
        ...makeDefaultOptions(),
        getCachedActiveSessions: () =>
          ({ sessions: [{ capabilities: { attachments: true }, id: otherId }] }) as never,
        trpcClient: trpc as never,
      });

      await expect(capturedConfig!.resolveSession(SESSION_ID)).resolves.toStrictEqual({
        kiloSessionId: SESSION_ID,
        type: 'read-only',
      });
      expect(listQuery).not.toHaveBeenCalled();
    });

    it('opening a cloud session issues one cli_sessions_v2 read across resolveSession and fetchSession', async () => {
      const trpc = makeTrpcMock();
      const runtimeQuery = trpc.cliSessionsV2.getWithRuntimeState.query;
      createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

      await capturedConfig!.resolveSession(SESSION_ID);
      await capturedConfig!.fetchSession(SESSION_ID);

      expect(runtimeQuery).toHaveBeenCalledTimes(1);
      expect(runtimeQuery).toHaveBeenCalledWith({ session_id: SESSION_ID });
      expect(trpc.cliSessionsV2.get.query).not.toHaveBeenCalled();
    });

    it('opening a cloud session issues one cli_sessions_v2 read when fetchSession runs first', async () => {
      const trpc = makeTrpcMock();
      const runtimeQuery = trpc.cliSessionsV2.getWithRuntimeState.query;
      createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

      await capturedConfig!.fetchSession(SESSION_ID);
      await capturedConfig!.resolveSession(SESSION_ID);

      expect(runtimeQuery).toHaveBeenCalledTimes(1);
      expect(trpc.cliSessionsV2.get.query).not.toHaveBeenCalled();
    });

    it('expires cached session metadata and kind after the short TTL', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const runtimeQuery = trpc.cliSessionsV2.getWithRuntimeState.query;
        createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

        await capturedConfig!.resolveSession(SESSION_ID);
        await capturedConfig!.resolveSession(SESSION_ID);
        expect(runtimeQuery).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(5001);
        await capturedConfig!.resolveSession(SESSION_ID);
        expect(runtimeQuery).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('clears session caches when the manager is destroyed', async () => {
      const trpc = makeTrpcMock();
      const runtimeQuery = trpc.cliSessionsV2.getWithRuntimeState.query;
      const manager = createExtensionAgentSessionManager({
        ...makeDefaultOptions(),
        trpcClient: trpc as never,
      });

      await capturedConfig!.resolveSession(SESSION_ID);
      manager.destroy();
      expect(mockDestroyManager).toHaveBeenCalledTimes(1);
      await capturedConfig!.resolveSession(SESSION_ID);
      expect(runtimeQuery).toHaveBeenCalledTimes(2);
    });

    it('does not extend the host active-sessions snapshot freshness window', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
          cloud_agent_session_id: null,
          session_id: SESSION_ID,
        });
        let external: { sessions: { id: KiloSessionId; status: string }[] } | null = {
          sessions: [{ id: SESSION_ID, status: 'busy' }],
        };
        const listQuery = mockQuery({ sessions: [] });
        trpc.activeSessions.list.query = listQuery;
        createExtensionAgentSessionManager({
          ...makeDefaultOptions(),
          getCachedActiveSessions: () => external as never,
          trpcClient: trpc as never,
        });

        await expect(capturedConfig!.resolveSession(SESSION_ID)).resolves.toMatchObject({
          type: 'remote',
        });
        await vi.advanceTimersByTimeAsync(3000);
        external = null;
        const secondId = 'ses_test_session_id_0000000002' as KiloSessionId;
        await expect(capturedConfig!.resolveSession(secondId)).resolves.toStrictEqual({
          kiloSessionId: secondId,
          type: 'read-only',
        });
        expect(listQuery).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('fences in-flight metadata, liveness, and kind writes after destroy', async () => {
      const trpc = makeTrpcMock();
      const metadataDeferred = Promise.withResolvers<unknown>();
      const activeDeferred = Promise.withResolvers<unknown>();
      const metadataQuery = vi
        .fn()
        .mockReturnValueOnce(metadataDeferred.promise)
        .mockResolvedValueOnce({ cloud_agent_session_id: null, session_id: SESSION_ID });
      const listQuery = vi
        .fn()
        .mockReturnValueOnce(activeDeferred.promise)
        .mockResolvedValueOnce({ sessions: [] });
      trpc.cliSessionsV2.getWithRuntimeState.query = metadataQuery;
      trpc.activeSessions.list.query = listQuery;
      const manager = createExtensionAgentSessionManager({
        ...makeDefaultOptions(),
        trpcClient: trpc as never,
      });

      const pending = capturedConfig!.resolveSession(SESSION_ID);
      expect(metadataQuery).toHaveBeenCalledTimes(1);
      metadataDeferred.resolve({ cloud_agent_session_id: null, session_id: SESSION_ID });
      await flushMicrotasks();
      expect(listQuery).toHaveBeenCalledTimes(1);
      manager.destroy();
      activeDeferred.resolve({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
      await expect(pending).resolves.toStrictEqual({
        kiloSessionId: SESSION_ID,
        type: 'remote',
      });

      await expect(capturedConfig!.resolveSession(SESSION_ID)).resolves.toStrictEqual({
        kiloSessionId: SESSION_ID,
        type: 'read-only',
      });
      expect(metadataQuery).toHaveBeenCalledTimes(2);
      expect(listQuery).toHaveBeenCalledTimes(2);
    });

    it('does not cache metadata whose request settles after destroy', async () => {
      const trpc = makeTrpcMock();
      const metadataDeferred = Promise.withResolvers<unknown>();
      const metadataQuery = vi
        .fn()
        .mockReturnValueOnce(metadataDeferred.promise)
        .mockResolvedValueOnce({ cloud_agent_session_id: null, session_id: SESSION_ID });
      trpc.cliSessionsV2.getWithRuntimeState.query = metadataQuery;
      trpc.activeSessions.list.query = mockQuery({ sessions: [] });
      const manager = createExtensionAgentSessionManager({
        ...makeDefaultOptions(),
        trpcClient: trpc as never,
      });

      const pending = capturedConfig!.resolveSession(SESSION_ID);
      expect(metadataQuery).toHaveBeenCalledTimes(1);
      manager.destroy();
      metadataDeferred.resolve({ cloud_agent_session_id: CLOUD_AGENT_ID, session_id: SESSION_ID });
      await expect(pending).resolves.toStrictEqual({
        cloudAgentSessionId: CLOUD_AGENT_ID,
        kiloSessionId: SESSION_ID,
        type: 'cloud-agent',
      });

      await expect(capturedConfig!.resolveSession(SESSION_ID)).resolves.toStrictEqual({
        kiloSessionId: SESSION_ID,
        type: 'read-only',
      });
      expect(metadataQuery).toHaveBeenCalledTimes(2);
    });

    it('keeps a newer in-flight metadata request after an older request settles across destroy', async () => {
      const trpc = makeTrpcMock();
      const firstDeferred = Promise.withResolvers<unknown>();
      const secondDeferred = Promise.withResolvers<unknown>();
      const metadataQuery = vi
        .fn()
        .mockReturnValueOnce(firstDeferred.promise)
        .mockReturnValueOnce(secondDeferred.promise)
        .mockResolvedValue({ cloud_agent_session_id: null, session_id: SESSION_ID });
      trpc.cliSessionsV2.getWithRuntimeState.query = metadataQuery;
      trpc.activeSessions.list.query = mockQuery({ sessions: [] });
      const manager = createExtensionAgentSessionManager({
        ...makeDefaultOptions(),
        trpcClient: trpc as never,
      });

      const first = capturedConfig!.resolveSession(SESSION_ID);
      await flushMicrotasks();
      expect(metadataQuery).toHaveBeenCalledTimes(1);
      manager.destroy();

      const second = capturedConfig!.resolveSession(SESSION_ID);
      await flushMicrotasks();
      expect(metadataQuery).toHaveBeenCalledTimes(2);

      firstDeferred.resolve({ cloud_agent_session_id: CLOUD_AGENT_ID, session_id: SESSION_ID });
      await expect(first).resolves.toStrictEqual({
        cloudAgentSessionId: CLOUD_AGENT_ID,
        kiloSessionId: SESSION_ID,
        type: 'cloud-agent',
      });
      await flushMicrotasks();

      const third = capturedConfig!.resolveSession(SESSION_ID);
      let thirdSettled = false;
      const thirdObserver = (async () => {
        await third;
        thirdSettled = true;
      })();
      await flushMicrotasks();
      expect(thirdSettled).toBe(false);
      expect(metadataQuery).toHaveBeenCalledTimes(2);

      secondDeferred.resolve({ cloud_agent_session_id: CLOUD_AGENT_ID, session_id: SESSION_ID });
      await expect(second).resolves.toStrictEqual({
        cloudAgentSessionId: CLOUD_AGENT_ID,
        kiloSessionId: SESSION_ID,
        type: 'cloud-agent',
      });
      await expect(third).resolves.toStrictEqual({
        cloudAgentSessionId: CLOUD_AGENT_ID,
        kiloSessionId: SESSION_ID,
        type: 'cloud-agent',
      });
      await thirdObserver;
      expect(metadataQuery).toHaveBeenCalledTimes(2);
    });

    it('keeps a newer tracked liveness request after an older request settles across destroy', async () => {
      const trpc = makeTrpcMock();
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        cloud_agent_session_id: null,
        session_id: SESSION_ID,
      });
      const firstDeferred = Promise.withResolvers<unknown>();
      const secondDeferred = Promise.withResolvers<unknown>();
      const listQuery = vi
        .fn()
        .mockReturnValueOnce(firstDeferred.promise)
        .mockReturnValueOnce(secondDeferred.promise)
        .mockResolvedValue({ sessions: [] });
      trpc.activeSessions.list.query = listQuery;
      const manager = createExtensionAgentSessionManager({
        ...makeDefaultOptions(),
        trpcClient: trpc as never,
      });

      const first = capturedConfig!.resolveSession(SESSION_ID);
      await flushMicrotasks();
      expect(listQuery).toHaveBeenCalledTimes(1);
      manager.destroy();

      const second = capturedConfig!.resolveSession(SESSION_ID);
      await flushMicrotasks();
      expect(listQuery).toHaveBeenCalledTimes(2);

      firstDeferred.resolve({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
      await flushMicrotasks();

      const third = capturedConfig!.resolveSession(SESSION_ID);
      let thirdSettled = false;
      const thirdObserver = (async () => {
        await third;
        thirdSettled = true;
      })();
      await flushMicrotasks();
      expect(thirdSettled).toBe(false);
      expect(listQuery).toHaveBeenCalledTimes(2);

      secondDeferred.resolve({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
      const thirdResult = await third;
      await thirdObserver;
      await expect(first).resolves.toStrictEqual({
        kiloSessionId: SESSION_ID,
        type: 'remote',
      });
      await expect(second).resolves.toStrictEqual({
        kiloSessionId: SESSION_ID,
        type: 'remote',
      });
      expect(thirdResult).toStrictEqual({ kiloSessionId: SESSION_ID, type: 'remote' });
    });
  });

  describe('getTicket', () => {
    it('builds correct ticket URL and returns ticket', async () => {
      const { mock, restore } = withFakeFetch(
        Response.json({ expiresAt: 1_700_000_000, ticket: 'ticket-123' }, { status: 200 })
      );
      try {
        const opts = makeDefaultOptions();
        vi.spyOn(opts, 'getToken').mockReturnValue('bearer-token');
        createExtensionAgentSessionManager(opts);
        const result = await capturedConfig!.getTicket(CLOUD_AGENT_ID as never);
        expect(result).toStrictEqual({ expiresAt: 1_700_000_000, ticket: 'ticket-123' });
        expect(mock).toHaveBeenCalledTimes(1);
        const [callUrl] = mock.mock.calls[0] as unknown as [string];
        expect(callUrl).toBe('https://api.test/api/cloud-agent-next/sessions/stream-ticket');
        const [, init] = mock.mock.calls[0] as unknown as [string, RequestInit];
        expect(init.headers).toMatchObject({
          Authorization: 'Bearer bearer-token',
          'Content-Type': 'application/json',
        });
        const body = JSON.parse(init.body as string) as {
          cloudAgentSessionId: string;
          organizationId?: string;
        };
        expect(body.cloudAgentSessionId).toBe(CLOUD_AGENT_ID);
        expect(body).not.toHaveProperty('organizationId');
      } finally {
        restore();
      }
    });

    it('includes organizationId in body when org is set', async () => {
      const { mock, restore } = withFakeFetch(
        Response.json({ expiresAt: 1_700_000_000, ticket: 'ticket-org' }, { status: 200 })
      );
      try {
        const opts = {
          ...makeDefaultOptions(),
          organizationId: '550e8400-e29b-41d4-a716-446655440000',
        };
        createExtensionAgentSessionManager(opts);
        await capturedConfig!.getTicket(CLOUD_AGENT_ID as never);
        const [, init] = mock.mock.calls[0] as unknown as [string, RequestInit];
        const body = JSON.parse(init.body as string) as {
          cloudAgentSessionId: string;
          organizationId?: string;
        };
        expect(body.organizationId).toBe('550e8400-e29b-41d4-a716-446655440000');
      } finally {
        restore();
      }
    });

    it('omits Authorization header when getToken returns undefined', async () => {
      const { mock, restore } = withFakeFetch(
        Response.json({ expiresAt: 1_700_000_000, ticket: 'ticket-noauth' }, { status: 200 })
      );
      try {
        const opts = makeDefaultOptions();
        opts.getToken = vi.fn<() => string | undefined>(
          // eslint-disable-next-line unicorn/no-useless-undefined -- testing getToken undefined (no-token) path
          () => undefined
        ) as unknown as typeof opts.getToken;
        createExtensionAgentSessionManager(opts);
        await capturedConfig!.getTicket(CLOUD_AGENT_ID as never);
        const [, init] = mock.mock.calls[0] as unknown as [string, RequestInit];
        expect(init.headers).not.toHaveProperty('Authorization');
      } finally {
        restore();
      }
    });

    it('omits Authorization header when getToken returns empty string', async () => {
      const { mock, restore } = withFakeFetch(
        Response.json({ expiresAt: 1_700_000_000, ticket: 'ticket-empty' }, { status: 200 })
      );
      try {
        const opts = makeDefaultOptions();
        opts.getToken = vi.fn<() => string | undefined>(
          () => ''
        ) as unknown as typeof opts.getToken;
        createExtensionAgentSessionManager(opts);
        await capturedConfig!.getTicket(CLOUD_AGENT_ID as never);
        const [, init] = mock.mock.calls[0] as unknown as [string, RequestInit];
        expect(init.headers).not.toHaveProperty('Authorization');
      } finally {
        restore();
      }
    });

    it('throws on non-ok response preserving the HTTP status', async () => {
      const { restore } = withFakeFetch(Response.json({ error: 'bad' }, { status: 401 }));
      try {
        const opts = makeDefaultOptions();
        createExtensionAgentSessionManager(opts);
        await expect(capturedConfig!.getTicket(CLOUD_AGENT_ID as never)).rejects.toMatchObject({
          message: 'bad',
          name: 'StreamTicketHttpError',
          status: 401,
        });
      } finally {
        restore();
      }
    });

    it('throws when ticket is missing from response', async () => {
      const { restore } = withFakeFetch(Response.json({}, { status: 200 }));
      try {
        const opts = makeDefaultOptions();
        createExtensionAgentSessionManager(opts);
        await expect(capturedConfig!.getTicket(CLOUD_AGENT_ID as never)).rejects.toThrow(
          'Missing ticket'
        );
      } finally {
        restore();
      }
    });

    it('throws when expiresAt is missing from response', async () => {
      const { restore } = withFakeFetch(
        Response.json({ ticket: 'ticket-noexpiry' }, { status: 200 })
      );
      try {
        const opts = makeDefaultOptions();
        createExtensionAgentSessionManager(opts);
        await expect(capturedConfig!.getTicket(CLOUD_AGENT_ID as never)).rejects.toThrow(
          'Missing expiresAt'
        );
      } finally {
        restore();
      }
    });
  });

  describe('fetchSnapshotPage', () => {
    it('returns empty success when history is null and the session stays missing from active sessions', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const pageQuery = mockQuery({ history: null, kiloSessionId: SESSION_ID });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
        createExtensionAgentSessionManager(opts);
        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        // Let the bounded liveness grace probe expire without a page retry.
        await vi.advanceTimersByTimeAsync(10_000);
        const result = await resultPromise;
        expect(result).toStrictEqual({
          info: { id: SESSION_ID },
          kind: 'success',
          messages: [],
          nextCursor: null,
          omittedItemCount: 0,
        });
        // A stably missing active row resolves without a delayed-page retry.
        expect(pageQuery).toHaveBeenCalledTimes(1);
        // Gate read plus three bounded liveness probe reads.
        expect(trpc.activeSessions.list.query).toHaveBeenCalledTimes(4);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the empty first page usable when the liveness probe rejects', async () => {
      const trpc = makeTrpcMock();
      const probeError = new Error('active sessions unavailable');
      vi.spyOn(trpc.activeSessions.list, 'query').mockImplementation(async () => {
        throw probeError;
      });
      const pageQuery = mockQuery({ history: null, kiloSessionId: SESSION_ID });
      trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);

      const result = await capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
      expect(result).toStrictEqual({
        info: { id: SESSION_ID },
        kind: 'success',
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
      });
      // The rejected probe must not trigger a page retry or a second liveness read.
      expect(pageQuery).toHaveBeenCalledTimes(1);
      expect(trpc.activeSessions.list.query).toHaveBeenCalledTimes(1);
    });

    it('returns the original empty snapshot when the grace liveness probe rejects after a missing active row', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        /*
         * Regression state: the gate's first active-sessions read misses the
         * running session's row (registration or read-model refresh race), so
         * the grace liveness probe runs — and that probe rejects. The old
         * code propagated the probe rejection and rejected the snapshot,
         * blocking the WebSocket replay. The rejected grace probe must
         * resolve the original empty page instead.
         */
        const listQuery = vi
          .fn()
          .mockResolvedValueOnce({ sessions: [] })
          .mockRejectedValueOnce(new Error('active sessions unavailable'));
        trpc.activeSessions.list.query = listQuery;
        const pageQuery = mockQuery({ history: null, kiloSessionId: SESSION_ID });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
        createExtensionAgentSessionManager(opts);

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        // The single grace probe sleep elapses; the probe then rejects.
        await vi.advanceTimersByTimeAsync(1000);

        const result = await resultPromise;
        expect(result).toStrictEqual({
          info: { id: SESSION_ID },
          kind: 'success',
          messages: [],
          nextCursor: null,
          omittedItemCount: 0,
        });
        // The rejected grace probe must not trigger a page retry.
        expect(pageQuery).toHaveBeenCalledTimes(1);
        // Gate read plus the one rejected grace probe read.
        expect(listQuery).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('bypasses a cached idle active-sessions snapshot on the empty-page liveness gate', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
          cloud_agent_session_id: null,
          session_id: SESSION_ID,
        });
        const listQuery = vi
          .fn()
          .mockResolvedValueOnce({ sessions: [{ id: SESSION_ID, status: 'idle' }] })
          .mockResolvedValueOnce({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
        trpc.activeSessions.list.query = listQuery;
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValueOnce({
            history: {
              messages: [
                {
                  info: { role: 'user', sessionID: SESSION_ID, time: {} },
                  parts: [],
                },
              ],
              nextCursor: null,
              omittedItemCount: 0,
            },
            kiloSessionId: SESSION_ID,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
        createExtensionAgentSessionManager(opts);

        /*
         * ResolveSession warms the 5s active-sessions cache with an idle row.
         * The empty-page gate must still force a live read rather than reuse
         * that cached roster.
         */
        await capturedConfig!.resolveSession(SESSION_ID);
        expect(listQuery).toHaveBeenCalledTimes(1);

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(0);
        // The forced gate read observes busy immediately without a grace wait.
        expect(listQuery).toHaveBeenCalledTimes(2);
        expect(pageQuery).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1000);
        await expect(resultPromise).resolves.toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        expect(pageQuery).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('bypasses a host-supplied active-sessions snapshot on the empty-page liveness gate', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const listQuery = vi
          .fn()
          .mockResolvedValue({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
        trpc.activeSessions.list.query = listQuery;
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValueOnce({
            history: {
              messages: [
                {
                  info: { role: 'user', sessionID: SESSION_ID, time: {} },
                  parts: [],
                },
              ],
              nextCursor: null,
              omittedItemCount: 0,
            },
            kiloSessionId: SESSION_ID,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({
          ...makeDefaultOptions(),
          getCachedActiveSessions: () =>
            ({ sessions: [{ id: SESSION_ID, status: 'idle' }] }) as never,
          trpcClient: trpc as never,
        });

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(1000);

        await expect(resultPromise).resolves.toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        expect(listQuery).toHaveBeenCalledTimes(1);
        expect(pageQuery).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('forwards the event-log watermark on an empty page so a reopened running session replays persisted events', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        /*
         * Round-8 regression state: the reopened CLI session's initial page
         * read is still empty (session-ingest batches until the turn ends),
         * but the ingest DO already carries the nonce-bearing user message —
         * the tRPC result reports that high-water mark as `watermarkEventId`.
         * The transport seeds its first WebSocket connect from this page
         * watermark (`fromId=0`), so every persisted event replays and the
         * user message reaches the renderer even though the page is empty.
         * Dropping the watermark would connect with `replay=false` and lose
         * the already-persisted message.
         */
        trpc.cliSessionsV2.getSessionMessagesPage.query = mockQuery({
          history: null,
          kiloSessionId: SESSION_ID,
          watermarkEventId: 42,
        });
        const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
        createExtensionAgentSessionManager(opts);
        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(10_000);
        const result = await resultPromise;
        expect(result).toStrictEqual({
          info: { id: SESSION_ID },
          kind: 'success',
          messages: [],
          nextCursor: null,
          omittedItemCount: 0,
          watermarkEventId: 42,
        });
        expect(trpc.activeSessions.list.query).not.toHaveBeenCalled();
        expect(trpc.cliSessionsV2.getSessionMessagesPage.query).toHaveBeenCalledTimes(1);
        expect(trpc.cliSessionsV2.getSessionMessagesPage.query).toHaveBeenCalledWith({
          session_id: SESSION_ID,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('forwards the event-log watermark on a message page', async () => {
      const trpc = makeTrpcMock();
      trpc.cliSessionsV2.getSessionMessagesPage.query = mockQuery({
        history: {
          messages: [
            {
              info: { role: 'user', sessionID: SESSION_ID, time: {} },
              parts: [],
            },
          ],
          nextCursor: null,
          omittedItemCount: 0,
        },
        kiloSessionId: SESSION_ID,
        watermarkEventId: 7,
      });
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      const result = await capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
      expect(result).toStrictEqual({
        info: { id: SESSION_ID },
        kind: 'success',
        messages: [{ info: { role: 'user', sessionID: SESSION_ID, time: {} }, parts: [] }],
        nextCursor: null,
        omittedItemCount: 0,
        watermarkEventId: 7,
      });
      expect(trpc.activeSessions.list.query).not.toHaveBeenCalled();
      expect(trpc.cliSessionsV2.getSessionMessagesPage.query).toHaveBeenCalledTimes(1);
      expect(trpc.cliSessionsV2.getSessionMessagesPage.query).toHaveBeenCalledWith({
        session_id: SESSION_ID,
      });
    });

    it('returns success page when history has messages array', async () => {
      const trpc = makeTrpcMock();
      const pageQuery = mockQuery({
        history: {
          messages: [
            {
              info: { role: 'user', sessionID: SESSION_ID, time: {} },
              parts: [
                {
                  id: 'part-1',
                  messageID: 'msg-1',
                  sessionID: SESSION_ID,
                  text: 'hello',
                  type: 'text',
                },
              ],
            },
          ],
          nextCursor: 'cursor-1',
          omittedItemCount: 5,
        },
        kiloSessionId: SESSION_ID,
      });
      trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      const result = await capturedConfig!.fetchSnapshotPage!(SESSION_ID, { cursor: 'prev' });
      expect(result).toStrictEqual({
        info: { id: SESSION_ID },
        kind: 'success',
        messages: [
          {
            info: { role: 'user', sessionID: SESSION_ID, time: {} },
            parts: [
              {
                id: 'part-1',
                messageID: 'msg-1',
                sessionID: SESSION_ID,
                text: 'hello',
                type: 'text',
              },
            ],
          },
        ],
        nextCursor: 'cursor-1',
        omittedItemCount: 5,
      });
      expect(pageQuery).toHaveBeenCalledTimes(1);
      expect(pageQuery).toHaveBeenCalledWith({
        cursor: 'prev',
        session_id: SESSION_ID,
      });
      expect(trpc.activeSessions.list.query).not.toHaveBeenCalled();
    });

    it('normalizes a mismatched server session id to the requested id', async () => {
      const trpc = makeTrpcMock();
      const serverSessionId = 'ses_server_mismatched_0000000001' as KiloSessionId;
      trpc.cliSessionsV2.getSessionMessagesPage.query = mockQuery({
        history: {
          messages: [
            {
              info: { role: 'user', sessionID: serverSessionId, time: {} },
              parts: [
                {
                  id: 'part-1',
                  messageID: 'msg-1',
                  sessionID: serverSessionId,
                  text: 'hello',
                  type: 'text',
                },
              ],
            },
          ],
          nextCursor: 'cursor-1',
          omittedItemCount: 2,
        },
        kiloSessionId: serverSessionId,
      });
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      const result = await capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
      expect(result).toStrictEqual({
        info: { id: SESSION_ID },
        kind: 'success',
        messages: [
          {
            info: { role: 'user', sessionID: SESSION_ID, time: {} },
            parts: [
              {
                id: 'part-1',
                messageID: 'msg-1',
                sessionID: SESSION_ID,
                text: 'hello',
                type: 'text',
              },
            ],
          },
        ],
        nextCursor: 'cursor-1',
        omittedItemCount: 2,
      });
    });

    it('passes cursor to query without retrying', async () => {
      const trpc = makeTrpcMock();
      const pageQuery = mockQuery({ history: null, kiloSessionId: SESSION_ID });
      trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      await capturedConfig!.fetchSnapshotPage!(SESSION_ID, { cursor: 'my-cursor' });
      expect(pageQuery).toHaveBeenCalledWith({ cursor: 'my-cursor', session_id: SESSION_ID });
      // Cursor pages must not be retried or checked against active sessions.
      expect(pageQuery).toHaveBeenCalledTimes(1);
      expect(trpc.activeSessions.list.query).not.toHaveBeenCalled();
    });

    it('returns the empty snapshot promptly for a running session with a watermark without blocking on the retry loop', async () => {
      const trpc = makeTrpcMock();
      const listQuery = mockQuery({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
      trpc.activeSessions.list.query = listQuery;
      const pageQuery = mockQuery({
        history: null,
        kiloSessionId: SESSION_ID,
        watermarkEventId: 42,
      });
      trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);

      const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
      /*
       * Round-14 regression state: a reopened running CLI session's initial
       * page is empty and the session is confirmed working. The old code ran
       * the bounded 120-second history retry, blocking the session switch and
       * the WebSocket transport that would replay the persisted events. When
       * the page carries a usable event-log watermark, the empty page must
       * resolve immediately so the transport can connect and replay every
       * stored event from that watermark.
       */
      const result = await resultPromise;
      expect(result).toStrictEqual({
        info: { id: SESSION_ID },
        kind: 'success',
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
        watermarkEventId: 42,
      });
      // A usable watermark resolves the empty page without any liveness lookup or delayed-page retry.
      expect(pageQuery).toHaveBeenCalledTimes(1);
      expect(listQuery).not.toHaveBeenCalled();
    });

    it('takes the watermark fast path for an idle empty page with watermark 0 without querying active sessions', async () => {
      const trpc = makeTrpcMock();
      const listQuery = mockQuery({ sessions: [{ id: SESSION_ID, status: 'idle' }] });
      trpc.activeSessions.list.query = listQuery;
      trpc.cliSessionsV2.getSessionMessagesPage.query = mockQuery({
        history: null,
        kiloSessionId: SESSION_ID,
        watermarkEventId: 0,
      });
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);

      const result = await capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
      expect(result).toStrictEqual({
        info: { id: SESSION_ID },
        kind: 'success',
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
        watermarkEventId: 0,
      });
      expect(listQuery).not.toHaveBeenCalled();
      expect(trpc.cliSessionsV2.getSessionMessagesPage.query).toHaveBeenCalledTimes(1);
    });

    it('rejects a pre-aborted snapshot page without issuing any tRPC query', async () => {
      const trpc = makeTrpcMock();
      const pageQuery = mockQuery({ history: null, kiloSessionId: SESSION_ID });
      trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      const controller = new AbortController();
      const reason = new Error('snapshot cancelled');
      controller.abort(reason);

      await expect(
        capturedConfig!.fetchSnapshotPage!(SESSION_ID, { signal: controller.signal })
      ).rejects.toBe(reason);
      expect(pageQuery).not.toHaveBeenCalled();
      expect(trpc.activeSessions.list.query).not.toHaveBeenCalled();
    });

    it('forwards the abort signal and cancels the pending sleep in the liveness grace probe', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const pageQuery = mockQuery({ history: null, kiloSessionId: SESSION_ID });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        const listQuery = mockQuery({ sessions: [] });
        trpc.activeSessions.list.query = listQuery;
        const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
        createExtensionAgentSessionManager(opts);
        const controller = new AbortController();
        const reason = new Error('snapshot cancelled');
        const { signal } = controller;

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, { signal });
        // Flush the initial page and liveness reads so the grace probe is sleeping.
        await vi.advanceTimersByTimeAsync(0);
        expect(pageQuery).toHaveBeenCalledWith({ session_id: SESSION_ID }, { signal });
        expect(listQuery).toHaveBeenCalledWith(
          { organizationId: null, sessionId: SESSION_ID },
          { signal }
        );

        const rejectionExpectation = (async () => {
          await expect(resultPromise).rejects.toBe(reason);
        })();
        controller.abort(reason);
        // The abort must reject immediately without advancing the pending timer.
        await vi.advanceTimersByTimeAsync(0);
        await rejectionExpectation;
        // The cancelled timer must not fire further grace probe reads.
        await vi.advanceTimersByTimeAsync(10_000);
        expect(pageQuery).toHaveBeenCalledTimes(1);
        expect(listQuery).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('forwards the abort signal on grace liveness rechecks', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const pageQuery = mockQuery({ history: null, kiloSessionId: SESSION_ID });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        const listQuery = mockQuery({ sessions: [] });
        trpc.activeSessions.list.query = listQuery;
        const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
        createExtensionAgentSessionManager(opts);
        const controller = new AbortController();
        const { signal } = controller;

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, { signal });
        // Initial gate read plus exponential grace sleeps (1s + 2s + 4s).
        await vi.advanceTimersByTimeAsync(10_000);
        await resultPromise;

        expect(pageQuery).toHaveBeenCalledTimes(1);
        expect(listQuery).toHaveBeenCalledTimes(4);
        for (const call of listQuery.mock.calls) {
          expect(call).toStrictEqual([{ organizationId: null, sessionId: SESSION_ID }, { signal }]);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('forwards the abort signal on retry liveness rechecks', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const listQuery = mockQuery({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
        trpc.activeSessions.list.query = listQuery;
        const emptyPage = { history: null, kiloSessionId: SESSION_ID };
        const pageQuery = vi
          .fn()
          // Initial empty read plus five empty retry reads before the liveness recheck.
          .mockResolvedValueOnce(emptyPage)
          .mockResolvedValueOnce(emptyPage)
          .mockResolvedValueOnce(emptyPage)
          .mockResolvedValueOnce(emptyPage)
          .mockResolvedValueOnce(emptyPage)
          .mockResolvedValueOnce(emptyPage)
          .mockResolvedValueOnce({
            history: {
              messages: [
                {
                  info: { role: 'user', sessionID: SESSION_ID, time: {} },
                  parts: [],
                },
              ],
              nextCursor: null,
              omittedItemCount: 0,
            },
            kiloSessionId: SESSION_ID,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
        createExtensionAgentSessionManager(opts);
        const controller = new AbortController();
        const { signal } = controller;

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, { signal });
        // Retry sleeps (1 + 2 + 4 + 8 + 8s), the liveness recheck, then the final 8s sleep.
        await vi.advanceTimersByTimeAsync(40_000);
        await resultPromise;

        expect(pageQuery).toHaveBeenCalledTimes(7);
        expect(listQuery).toHaveBeenCalledTimes(2);
        expect(listQuery).toHaveBeenLastCalledWith(
          { organizationId: null, sessionId: SESSION_ID },
          { signal }
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('stops the active-history retry when a later empty page carries watermark 0', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const listQuery = mockQuery({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
        trpc.activeSessions.list.query = listQuery;
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValueOnce({
            history: null,
            kiloSessionId: SESSION_ID,
            watermarkEventId: 0,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
        createExtensionAgentSessionManager(opts);

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(3000);

        await expect(resultPromise).resolves.toStrictEqual({
          info: { id: SESSION_ID },
          kind: 'success',
          messages: [],
          nextCursor: null,
          omittedItemCount: 0,
          watermarkEventId: 0,
        });
        expect(pageQuery).toHaveBeenCalledTimes(3);
        expect(listQuery).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('retries a confirmed-running empty page without a watermark until persisted messages appear', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        /*
         * Cumulative-review regression state: the reopened running CLI session
         * lists busy on the gate read and its initial page is empty, but the
         * tRPC result carries no `watermarkEventId` (remote CLI transport has
         * no watermark replay path, and Cloud Agent can omit the watermark
         * when its optional lookup fails). With no watermark there is nothing
         * for the transport to replay, so resolving the empty page immediately
         * would hide the already-persisted messages. The bounded history
         * recovery must keep reading until the page carries them.
         */
        const listQuery = mockQuery({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
        trpc.activeSessions.list.query = listQuery;
        /*
         * The persisted page lags the running turn: the initial read and the
         * first retry read are empty, then the persisted user message arrives.
         */
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValueOnce({
            history: {
              messages: [
                {
                  info: { role: 'user', sessionID: SESSION_ID, time: {} },
                  parts: [],
                },
              ],
              nextCursor: null,
              omittedItemCount: 0,
            },
            kiloSessionId: SESSION_ID,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
        createExtensionAgentSessionManager(opts);

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        // The initial read resolves immediately; two retry sleeps (1s + 2s) then elapse.
        await vi.advanceTimersByTimeAsync(3000);

        const result = await resultPromise;
        expect(result).toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        // Initial read plus the two retry reads; the message page ends the retry.
        expect(pageQuery).toHaveBeenCalledTimes(3);
        // Only the gate read confirms the session; the retry rechecks liveness later.
        expect(listQuery).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps retrying through the liveness probe until a late-persisted page arrives', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        /*
         * The session is not confirmed working on the gate's first read (a
         * starting session can miss its active row while registration or the
         * read model refreshes), then turns busy on the liveness probe read,
         * which is the only path that runs the bounded history recovery.
         */
        const listQuery = vi
          .fn()
          .mockResolvedValueOnce({ sessions: [] })
          .mockResolvedValue({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
        trpc.activeSessions.list.query = listQuery;
        const pageQuery = vi.fn();
        /*
         * The persisted page can lag the whole running turn: only the
         * eleventh read carries messages while the first ten stay empty.
         */
        for (let index = 0; index < 10; index += 1) {
          pageQuery.mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID });
        }
        pageQuery.mockResolvedValueOnce({
          history: {
            messages: [
              {
                info: { role: 'user', sessionID: SESSION_ID, time: {} },
                parts: [],
              },
            ],
            nextCursor: null,
            omittedItemCount: 0,
          },
          kiloSessionId: SESSION_ID,
        });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
        createExtensionAgentSessionManager(opts);

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        // Liveness probe sleep plus the ten exponential retry sleeps.
        await vi.advanceTimersByTimeAsync(70_000);

        const result = await resultPromise;
        expect(result).toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        // Initial read plus ten retry reads.
        expect(pageQuery).toHaveBeenCalledTimes(11);
        // Gate read, probe read, and one retry liveness recheck.
        expect(listQuery).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns the empty snapshot promptly when the running session page carries zero messages and a watermark', async () => {
      const trpc = makeTrpcMock();
      const listQuery = mockQuery({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
      trpc.activeSessions.list.query = listQuery;
      /*
       * A page with zero messages (a session row exists but no message has
       * been materialized) is empty just like a null history, so a
       * confirmed-running session with a usable watermark must resolve it
       * immediately too and let the transport replay from the watermark.
       */
      const pageQuery = mockQuery({
        history: { messages: [], nextCursor: null, omittedItemCount: 0 },
        kiloSessionId: SESSION_ID,
        watermarkEventId: 9,
      });
      trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);

      const result = await capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
      expect(result).toStrictEqual({
        info: { id: SESSION_ID },
        kind: 'success',
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
        watermarkEventId: 9,
      });
      expect(pageQuery).toHaveBeenCalledTimes(1);
      expect(listQuery).not.toHaveBeenCalled();
    });

    it('keeps checking liveness when the first lookup misses the active row', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        /*
         * The active row is missing on the gate's first read (registration
         * or refresh race), then appears as busy on the liveness grace read.
         */
        const listQuery = vi
          .fn()
          .mockResolvedValueOnce({ sessions: [] })
          .mockResolvedValueOnce({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
        trpc.activeSessions.list.query = listQuery;
        /*
         * The initial page is empty and stays empty through the first retry
         * read, then the persisted messages arrive on the third read.
         */
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValueOnce({
            history: {
              messages: [
                {
                  info: { role: 'user', sessionID: SESSION_ID, time: {} },
                  parts: [],
                },
              ],
              nextCursor: null,
              omittedItemCount: 0,
            },
            kiloSessionId: SESSION_ID,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
        createExtensionAgentSessionManager(opts);

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        // Liveness grace sleep + retry sleeps of 1s + 2s.
        await vi.advanceTimersByTimeAsync(4000);

        const result = await resultPromise;
        expect(result).toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        expect(pageQuery).toHaveBeenCalledTimes(3);
        expect(listQuery).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('probes a listed-idle session that becomes busy and returns the persisted user message', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        /*
         * Round-9 regression state: the reopened CLI session lists idle on
         * the gate's first read (session-ingest persistence has not caught up
         * yet), then turns busy on the bounded liveness probe read. The old
         * code latched the empty page after that single idle read, so the
         * batched nonce-bearing user message never reached the reopened UI.
         */
        const listQuery = vi
          .fn()
          .mockResolvedValueOnce({ sessions: [{ id: SESSION_ID, status: 'idle' }] })
          .mockResolvedValueOnce({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
        trpc.activeSessions.list.query = listQuery;
        /*
         * The persisted page lags the turn: the initial read and the first
         * retry read are empty, then the persisted user message arrives.
         */
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValueOnce({
            history: {
              messages: [
                {
                  info: { role: 'user', sessionID: SESSION_ID, time: {} },
                  parts: [],
                },
              ],
              nextCursor: null,
              omittedItemCount: 0,
            },
            kiloSessionId: SESSION_ID,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
        createExtensionAgentSessionManager(opts);

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        // Liveness probe sleep + retry sleeps of 1s + 2s.
        await vi.advanceTimersByTimeAsync(4000);

        const result = await resultPromise;
        expect(result).toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        expect(pageQuery).toHaveBeenCalledTimes(3);
        expect(listQuery).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns the empty page within the bound when the session stays stably idle', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const listQuery = mockQuery({ sessions: [{ id: SESSION_ID, status: 'idle' }] });
        trpc.activeSessions.list.query = listQuery;
        const pageQuery = mockQuery({ history: null, kiloSessionId: SESSION_ID });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
        createExtensionAgentSessionManager(opts);

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        // The bounded liveness probe: one gate read plus three probe reads.
        await vi.advanceTimersByTimeAsync(10_000);

        const result = await resultPromise;
        expect(result).toStrictEqual({
          info: { id: SESSION_ID },
          kind: 'success',
          messages: [],
          nextCursor: null,
          omittedItemCount: 0,
        });
        /*
         * No page retry runs for a stably idle session: the page resolves on
         * the first read, so the fresh session's own first send is not held
         * beyond the liveness bound.
         */
        expect(pageQuery).toHaveBeenCalledTimes(1);
        /*
         * The bounded probe rechecks activeSessions.list for the whole window
         * before latching the empty page.
         */
        expect(listQuery).toHaveBeenCalledTimes(4);
      } finally {
        vi.useRealTimers();
      }
    });

    it('stops retrying a short time after the session stops running', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        /*
         * The session misses the gate's first read, turns busy on the
         * liveness probe read (starting the bounded history recovery), then
         * turns idle on the retry's liveness recheck, which ends the retry.
         */
        const listQuery = vi
          .fn()
          .mockResolvedValueOnce({ sessions: [] })
          .mockResolvedValueOnce({ sessions: [{ id: SESSION_ID, status: 'busy' }] })
          .mockResolvedValueOnce({ sessions: [{ id: SESSION_ID, status: 'idle' }] });
        trpc.activeSessions.list.query = listQuery;
        const pageQuery = mockQuery({ history: null, kiloSessionId: SESSION_ID });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
        createExtensionAgentSessionManager(opts);

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        // Liveness probe sleep, five retry sleeps, and five fixed 1s grace-window sleeps.
        await vi.advanceTimersByTimeAsync(30_000);
        expect(pageQuery).toHaveBeenCalledTimes(11);
        await vi.advanceTimersByTimeAsync(30_000);

        const result = await resultPromise;
        expect(result).toMatchObject({ kind: 'success', messages: [] });
        /*
         * The retry stops once the session is no longer running. The expected
         * page count is the initial read, five retry reads, and five grace
         * reads; the idle re-check is an active-sessions call.
         */
        expect(pageQuery).toHaveBeenCalledTimes(11);
        // Gate read, probe read, and the retry liveness recheck.
        expect(listQuery).toHaveBeenCalledTimes(3);
        // The initial read is unwaited; retries wait up to 8s server-side and
        // End-grace reads keep the 1s window server-side.
        expect(pageQuery).toHaveBeenNthCalledWith(1, { session_id: SESSION_ID });
        expect(pageQuery).toHaveBeenNthCalledWith(2, {
          session_id: SESSION_ID,
          waitForContentMs: 8000,
        });
        expect(pageQuery).toHaveBeenNthCalledWith(7, {
          session_id: SESSION_ID,
          waitForContentMs: 1000,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('rechecks liveness and runs the end-grace reads after the final retry read', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const listQuery = vi
          .fn()
          .mockResolvedValueOnce({ sessions: [{ id: SESSION_ID, status: 'busy' }] })
          .mockResolvedValueOnce({ sessions: [{ id: SESSION_ID, status: 'busy' }] })
          .mockResolvedValueOnce({ sessions: [{ id: SESSION_ID, status: 'busy' }] })
          .mockResolvedValue({ sessions: [{ id: SESSION_ID, status: 'idle' }] });
        trpc.activeSessions.list.query = listQuery;
        const pageQuery = mockQuery({ history: null, kiloSessionId: SESSION_ID });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({
          ...makeDefaultOptions(),
          trpcClient: trpc as never,
        });

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(130_000);
        const result = await resultPromise;

        expect(result).toMatchObject({ kind: 'success', messages: [] });
        // Initial read plus 15 retry reads plus 5 end-grace reads.
        expect(pageQuery).toHaveBeenCalledTimes(21);
        // Gate read plus rechecks after retry reads 5, 10, and 15.
        expect(listQuery).toHaveBeenCalledTimes(4);
      } finally {
        vi.useRealTimers();
      }
    });

    it('passes organizationId without includeCloudAgentSessions in the active lookup when org is set', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const listQuery = mockQuery({ sessions: [] });
        trpc.activeSessions.list.query = listQuery;
        trpc.cliSessionsV2.getSessionMessagesPage.query = mockQuery({
          history: null,
          kiloSessionId: SESSION_ID,
        });
        const opts = {
          ...makeDefaultOptions(),
          organizationId: '550e8400-e29b-41d4-a716-446655440000',
          trpcClient: trpc as never,
        };
        createExtensionAgentSessionManager(opts);
        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(10_000);
        await resultPromise;
        expect(listQuery).toHaveBeenCalledWith({
          organizationId: '550e8400-e29b-41d4-a716-446655440000',
          sessionId: SESSION_ID,
        });
        expect(listQuery).not.toHaveBeenCalledWith(
          expect.objectContaining({ includeCloudAgentSessions: true })
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores unrelated busy rows from a legacy full-roster liveness response', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const otherId = 'ses_test_session_id_0000000002' as KiloSessionId;
        const listQuery = mockQuery({
          sessions: [{ id: otherId, status: 'busy' }],
        });
        trpc.activeSessions.list.query = listQuery;
        const pageQuery = mockQuery({ history: null, kiloSessionId: SESSION_ID });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({
          ...makeDefaultOptions(),
          trpcClient: trpc as never,
        });

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        // Gate read plus the bounded liveness grace reads.
        await vi.advanceTimersByTimeAsync(10_000);
        await expect(resultPromise).resolves.toMatchObject({ kind: 'success', messages: [] });

        expect(pageQuery).toHaveBeenCalledTimes(1);
        expect(listQuery).toHaveBeenCalledTimes(4);
        for (const call of listQuery.mock.calls) {
          expect(call).toStrictEqual([{ organizationId: null, sessionId: SESSION_ID }]);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('checks single-session liveness for a known cloud-agent session without activeSessions.list fan-out', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const listQuery = mockQuery({ sessions: [] });
        trpc.activeSessions.list.query = listQuery;
        const getQuery = mockQuery({ status: 'busy' });
        trpc.cliSessionsV2.get.query = getQuery;
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValueOnce({
            history: {
              messages: [
                {
                  info: { role: 'user', sessionID: SESSION_ID, time: {} },
                  parts: [],
                },
              ],
              nextCursor: null,
              omittedItemCount: 0,
            },
            kiloSessionId: SESSION_ID,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({
          ...makeDefaultOptions(),
          trpcClient: trpc as never,
        });

        await capturedConfig!.resolveSession(SESSION_ID);
        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(1000);
        const result = await resultPromise;

        expect(result).toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        expect(getQuery).toHaveBeenCalledWith({ session_id: SESSION_ID });
        expect(listQuery).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('treats an open latest run as working for known cloud-agent liveness', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const listQuery = mockQuery({ sessions: [] });
        trpc.activeSessions.list.query = listQuery;
        const getQuery = mockQuery({
          latest_run_status: 'accepted',
          latest_run_terminal_at: null,
          status: 'idle',
        });
        trpc.cliSessionsV2.get.query = getQuery;
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValueOnce({
            history: {
              messages: [
                {
                  info: { role: 'user', sessionID: SESSION_ID, time: {} },
                  parts: [],
                },
              ],
              nextCursor: null,
              omittedItemCount: 0,
            },
            kiloSessionId: SESSION_ID,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({
          ...makeDefaultOptions(),
          trpcClient: trpc as never,
        });

        await capturedConfig!.resolveSession(SESSION_ID);
        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(10_000);
        const result = await resultPromise;

        expect(result).toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        expect(pageQuery).toHaveBeenCalledTimes(2);
        expect(getQuery).toHaveBeenCalledWith({ session_id: SESSION_ID });
        expect(listQuery).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not treat a terminated latest run as working for known cloud-agent liveness', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const listQuery = mockQuery({ sessions: [] });
        trpc.activeSessions.list.query = listQuery;
        const getQuery = mockQuery({
          latest_run_status: 'accepted',
          latest_run_terminal_at: '2026-01-01T00:00:00.000Z',
          status: 'idle',
        });
        trpc.cliSessionsV2.get.query = getQuery;
        const pageQuery = mockQuery({ history: null, kiloSessionId: SESSION_ID });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({
          ...makeDefaultOptions(),
          trpcClient: trpc as never,
        });

        await capturedConfig!.resolveSession(SESSION_ID);
        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(10_000);
        const result = await resultPromise;

        expect(result).toMatchObject({ kind: 'success', messages: [] });
        // Initial liveness probe plus three liveness grace rechecks only.
        expect(getQuery).toHaveBeenCalledTimes(4);
        expect(pageQuery).toHaveBeenCalledTimes(1);
        expect(listQuery).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps cloud-agent classification across cache TTL expiry for liveness', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const listQuery = mockQuery({ sessions: [] });
        trpc.activeSessions.list.query = listQuery;
        const getQuery = mockQuery({ status: 'busy' });
        trpc.cliSessionsV2.get.query = getQuery;
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValueOnce({
            history: {
              messages: [
                {
                  info: { role: 'user', sessionID: SESSION_ID, time: {} },
                  parts: [],
                },
              ],
              nextCursor: null,
              omittedItemCount: 0,
            },
            kiloSessionId: SESSION_ID,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({
          ...makeDefaultOptions(),
          trpcClient: trpc as never,
        });

        await capturedConfig!.resolveSession(SESSION_ID);
        await vi.advanceTimersByTimeAsync(6000);
        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(10_000);
        const result = await resultPromise;

        expect(result).toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        expect(getQuery).toHaveBeenCalledWith({ session_id: SESSION_ID });
        expect(listQuery).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('resolves a running-session lag in one server-side waited retry', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const listQuery = mockQuery({
          sessions: [{ id: SESSION_ID, status: 'busy' }],
        });
        trpc.activeSessions.list.query = listQuery;
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockImplementationOnce(async () => {
            // Simulate the server holding the request until persistence catches up.
            vi.setSystemTime(Date.now() + 5000);
            return {
              history: {
                messages: [
                  {
                    info: { role: 'user', sessionID: SESSION_ID, time: {} },
                    parts: [],
                  },
                ],
                nextCursor: null,
                omittedItemCount: 0,
              },
              kiloSessionId: SESSION_ID,
            };
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({
          ...makeDefaultOptions(),
          trpcClient: trpc as never,
        });

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(0);
        await flushMicrotasks();
        const result = await resultPromise;

        expect(result).toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        // Initial read plus one waited retry, instead of the previous serial polls.
        expect(pageQuery).toHaveBeenCalledTimes(2);
        expect(pageQuery).toHaveBeenNthCalledWith(1, { session_id: SESSION_ID });
        expect(pageQuery).toHaveBeenNthCalledWith(2, {
          session_id: SESSION_ID,
          waitForContentMs: 8000,
        });
        expect(listQuery).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('skips the client sleep when the server consumed the wait window', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const listQuery = mockQuery({
          sessions: [{ id: SESSION_ID, status: 'busy' }],
        });
        trpc.activeSessions.list.query = listQuery;
        const emptyPage = { history: null, kiloSessionId: SESSION_ID };
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce(emptyPage)
          .mockImplementationOnce(async () => {
            vi.setSystemTime(Date.now() + 8000);
            return emptyPage;
          })
          .mockResolvedValueOnce({
            history: {
              messages: [
                {
                  info: { role: 'user', sessionID: SESSION_ID, time: {} },
                  parts: [],
                },
              ],
              nextCursor: null,
              omittedItemCount: 0,
            },
            kiloSessionId: SESSION_ID,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({
          ...makeDefaultOptions(),
          trpcClient: trpc as never,
        });

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(0);
        await flushMicrotasks();

        // The empty waited response used the full window, so the next retry issues immediately.
        expect(pageQuery).toHaveBeenCalledTimes(3);
        const result = await resultPromise;
        expect(result).toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        expect(pageQuery).toHaveBeenNthCalledWith(2, {
          session_id: SESSION_ID,
          waitForContentMs: 8000,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('falls back to bounded backoff when an older server ignores waitForContentMs', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        trpc.activeSessions.list.query = mockQuery({
          sessions: [{ id: SESSION_ID, status: 'busy' }],
        });
        const pageQuery = vi.fn(async () => ({
          history: null,
          kiloSessionId: SESSION_ID,
        }));
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({
          ...makeDefaultOptions(),
          trpcClient: trpc as never,
        });

        const controller = new AbortController();
        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {
          signal: controller.signal,
        });
        await vi.advanceTimersByTimeAsync(0);
        await flushMicrotasks();
        expect(pageQuery).toHaveBeenCalledTimes(2);
        expect(pageQuery).toHaveBeenNthCalledWith(
          1,
          { session_id: SESSION_ID },
          { signal: controller.signal }
        );
        expect(pageQuery.mock.calls[1]).toStrictEqual([
          { session_id: SESSION_ID, waitForContentMs: 8000 },
          { signal: controller.signal },
        ]);

        // The immediate empty response triggers the first bounded backoff (1s).
        await vi.advanceTimersByTimeAsync(1000);
        await flushMicrotasks();
        expect(pageQuery).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(1000);
        await flushMicrotasks();
        expect(pageQuery).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(1000);
        await flushMicrotasks();
        expect(pageQuery).toHaveBeenCalledTimes(4);

        controller.abort(new Error('done'));
        await expect(resultPromise).rejects.toThrow('done');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('api (personal — organizationId = null)', () => {
    function setup() {
      const trpc = makeTrpcMock();
      const opts = { ...makeDefaultOptions(), organizationId: null, trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      return trpc;
    }

    it('send calls personal cloudAgentNext.sendMessage with autoCommit + messageId', async () => {
      const trpc = setup();
      await capturedConfig!.api.send({
        messageId: 'msg-1',
        payload: { mode: 'code', model: 'gpt', prompt: 'hi', type: 'prompt' },
        sessionId: CLOUD_AGENT_ID as never,
      });
      expect(trpc.cloudAgentNext.sendMessage.mutate).toHaveBeenCalledWith(
        {
          autoCommit: true,
          cloudAgentSessionId: CLOUD_AGENT_ID,
          messageId: 'msg-1',
          payload: { mode: 'code', model: 'gpt', prompt: 'hi', type: 'prompt' },
        },
        { context: { skipBatch: true } }
      );
    });

    it('send passes attachments when provided', async () => {
      const trpc = setup();
      await capturedConfig!.api.send({
        attachments: { files: [], path: '/f', type: 'file' } as never,
        messageId: 'msg_123456789abc123456789ABC04',
        payload: { mode: 'code', model: 'gpt', prompt: 'hi', type: 'prompt' },
        sessionId: CLOUD_AGENT_ID as never,
      });
      const call = (trpc.cloudAgentNext.sendMessage.mutate as ReturnType<typeof vi.fn>).mock
        .calls[0] as unknown as [Record<string, unknown>];
      expect(call[0]['attachments']).toStrictEqual({ files: [], path: '/f', type: 'file' });
    });

    it('interrupt calls personal cloudAgentNext.interruptSession', async () => {
      const trpc = setup();
      await capturedConfig!.api.interrupt({ sessionId: CLOUD_AGENT_ID as never });
      expect(trpc.cloudAgentNext.interruptSession.mutate).toHaveBeenCalledWith(
        { sessionId: CLOUD_AGENT_ID },
        { context: { skipBatch: true } }
      );
    });

    it('answer calls personal cloudAgentNext.answerQuestion', async () => {
      const trpc = setup();
      await capturedConfig!.api.answer({
        answers: [['a1']],
        requestId: 'q1',
        sessionId: CLOUD_AGENT_ID as never,
      });
      expect(trpc.cloudAgentNext.answerQuestion.mutate).toHaveBeenCalledWith(
        { answers: [['a1']], questionId: 'q1', sessionId: CLOUD_AGENT_ID },
        { context: { skipBatch: true } }
      );
    });

    it('reject calls personal cloudAgentNext.rejectQuestion', async () => {
      const trpc = setup();
      await capturedConfig!.api.reject({
        requestId: 'q1',
        sessionId: CLOUD_AGENT_ID as never,
      });
      expect(trpc.cloudAgentNext.rejectQuestion.mutate).toHaveBeenCalledWith(
        { questionId: 'q1', sessionId: CLOUD_AGENT_ID },
        { context: { skipBatch: true } }
      );
    });

    it('respondToPermission calls personal cloudAgentNext.answerPermission', async () => {
      const trpc = setup();
      await capturedConfig!.api.respondToPermission({
        requestId: 'p1',
        response: 'once',
        sessionId: CLOUD_AGENT_ID as never,
      });
      expect(trpc.cloudAgentNext.answerPermission.mutate).toHaveBeenCalledWith(
        { permissionId: 'p1', response: 'once', sessionId: CLOUD_AGENT_ID },
        { context: { skipBatch: true } }
      );
    });
  });

  describe('api (organization)', () => {
    function setup() {
      const trpc = makeTrpcMock();
      const opts = {
        ...makeDefaultOptions(),
        organizationId: '550e8400-e29b-41d4-a716-446655440000',
        trpcClient: trpc as never,
      };
      createExtensionAgentSessionManager(opts);
      return trpc;
    }

    it('send calls org cloudAgentNext.sendMessage including organizationId', async () => {
      const trpc = setup();
      await capturedConfig!.api.send({
        messageId: 'msg_123456789abc123456789ABC03',
        payload: { mode: 'code', model: 'gpt', prompt: 'hi', type: 'prompt' },
        sessionId: CLOUD_AGENT_ID as never,
      });
      expect(trpc.organizations.cloudAgentNext.sendMessage.mutate).toHaveBeenCalledWith(
        expect.objectContaining({
          autoCommit: true,
          cloudAgentSessionId: CLOUD_AGENT_ID,
          organizationId: '550e8400-e29b-41d4-a716-446655440000',
        }),
        { context: { skipBatch: true } }
      );
    });

    it('interrupt calls org cloudAgentNext.interruptSession', async () => {
      const trpc = setup();
      await capturedConfig!.api.interrupt({ sessionId: CLOUD_AGENT_ID as never });
      expect(trpc.organizations.cloudAgentNext.interruptSession.mutate).toHaveBeenCalledWith(
        { organizationId: '550e8400-e29b-41d4-a716-446655440000', sessionId: CLOUD_AGENT_ID },
        { context: { skipBatch: true } }
      );
    });

    it('answer calls org cloudAgentNext.answerQuestion', async () => {
      const trpc = setup();
      await capturedConfig!.api.answer({
        answers: [['a1']],
        requestId: 'q1',
        sessionId: CLOUD_AGENT_ID as never,
      });
      expect(trpc.organizations.cloudAgentNext.answerQuestion.mutate).toHaveBeenCalledWith(
        {
          answers: [['a1']],
          organizationId: '550e8400-e29b-41d4-a716-446655440000',
          questionId: 'q1',
          sessionId: CLOUD_AGENT_ID,
        },
        { context: { skipBatch: true } }
      );
    });

    it('reject calls org cloudAgentNext.rejectQuestion', async () => {
      const trpc = setup();
      await capturedConfig!.api.reject({ requestId: 'q1', sessionId: CLOUD_AGENT_ID as never });
      expect(trpc.organizations.cloudAgentNext.rejectQuestion.mutate).toHaveBeenCalledWith(
        {
          organizationId: '550e8400-e29b-41d4-a716-446655440000',
          questionId: 'q1',
          sessionId: CLOUD_AGENT_ID,
        },
        { context: { skipBatch: true } }
      );
    });

    it('respondToPermission calls org cloudAgentNext.answerPermission', async () => {
      const trpc = setup();
      await capturedConfig!.api.respondToPermission({
        requestId: 'p1',
        response: 'always',
        sessionId: CLOUD_AGENT_ID as never,
      });
      expect(trpc.organizations.cloudAgentNext.answerPermission.mutate).toHaveBeenCalledWith(
        {
          organizationId: '550e8400-e29b-41d4-a716-446655440000',
          permissionId: 'p1',
          response: 'always',
          sessionId: CLOUD_AGENT_ID,
        },
        { context: { skipBatch: true } }
      );
    });
  });

  describe('prepare', () => {
    it('calls personal prepareSession when organizationId is null', async () => {
      const trpc = makeTrpcMock();
      const opts = { ...makeDefaultOptions(), organizationId: null, trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      await capturedConfig!.prepare({
        mode: 'code',
        model: 'gpt',
        prompt: 'hello',
      });
      expect(trpc.cloudAgentNext.prepareSession.mutate).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'code', model: 'gpt', prompt: 'hello' }),
        { context: { skipBatch: true } }
      );
    });

    it('calls org prepareSession when organizationId is set', async () => {
      const trpc = makeTrpcMock();
      const opts = {
        ...makeDefaultOptions(),
        organizationId: '550e8400-e29b-41d4-a716-446655440000',
        trpcClient: trpc as never,
      };
      createExtensionAgentSessionManager(opts);
      await capturedConfig!.prepare({
        mode: 'code',
        model: 'gpt',
        prompt: 'hello',
      });
      expect(trpc.organizations.cloudAgentNext.prepareSession.mutate).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'code',
          model: 'gpt',
          organizationId: '550e8400-e29b-41d4-a716-446655440000',
          prompt: 'hello',
        }),
        { context: { skipBatch: true } }
      );
    });

    it('throws clear v1 error when initialPayload is provided', async () => {
      const opts = makeDefaultOptions();
      createExtensionAgentSessionManager(opts);
      await expect(
        capturedConfig!.prepare({
          initialPayload: {
            mode: 'code',
            model: 'gpt',
            prompt: 'hi',
            type: 'prompt',
          } as never,
          mode: 'code',
          model: 'gpt',
          prompt: 'hello',
        })
      ).rejects.toThrow('initialPayload is not supported in extension v1 sessions');
    });

    it('returns cloudAgentSessionId and kiloSessionId', async () => {
      const trpc = makeTrpcMock();
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      const result = await capturedConfig!.prepare({ mode: 'code', model: 'gpt', prompt: 'hi' });
      expect(result.cloudAgentSessionId).toBe(CLOUD_AGENT_ID);
      expect(result.kiloSessionId).toBe(SESSION_ID);
    });
  });

  describe('initiate', () => {
    it('calls personal initiateFromPreparedSession when organizationId is null', async () => {
      const trpc = makeTrpcMock();
      const opts = { ...makeDefaultOptions(), organizationId: null, trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      await capturedConfig!.initiate({ cloudAgentSessionId: CLOUD_AGENT_ID as never });
      expect(trpc.cloudAgentNext.initiateFromPreparedSession.mutate).toHaveBeenCalledWith(
        { cloudAgentSessionId: CLOUD_AGENT_ID },
        { context: { skipBatch: true } }
      );
    });

    it('calls org initiateFromPreparedSession when organizationId is set', async () => {
      const trpc = makeTrpcMock();
      const opts = {
        ...makeDefaultOptions(),
        organizationId: '550e8400-e29b-41d4-a716-446655440000',
        trpcClient: trpc as never,
      };
      createExtensionAgentSessionManager(opts);
      await capturedConfig!.initiate({ cloudAgentSessionId: CLOUD_AGENT_ID as never });
      expect(
        trpc.organizations.cloudAgentNext.initiateFromPreparedSession.mutate
      ).toHaveBeenCalledWith(
        {
          cloudAgentSessionId: CLOUD_AGENT_ID,
          organizationId: '550e8400-e29b-41d4-a716-446655440000',
        },
        { context: { skipBatch: true } }
      );
    });
  });

  describe('fetchSession', () => {
    it('maps getWithRuntimeState result to FetchedSessionData with runtimeState', async () => {
      const trpc = makeTrpcMock();
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        associatedPr: null,
        cloud_agent_session_id: CLOUD_AGENT_ID,
        created_on_platform: 'web',
        git_branch: 'main',
        git_url: 'https://github.com/user/repo',
        organization_id: null,
        runtimeState: {
          githubRepo: 'user/repo',
          initialMessageId: 'init-msg',
          initiatedAt: '2026-01-01',
          mode: 'code',
          model: 'gpt-4',
          preparedAt: '2026-01-01',
          prompt: 'do stuff',
          runtimeAgents: [{ name: 'Ask', slug: 'ask' }],
          upstreamBranch: 'feature/x',
          variant: 'thinking',
        },
        session_id: SESSION_ID,
        title: 'My session',
        total_cost_microdollars: 1500,
      });
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      const data = await capturedConfig!.fetchSession(SESSION_ID);
      expect(data).toMatchObject({
        cloudAgentSessionId: CLOUD_AGENT_ID,
        createdOnPlatform: 'web',
        gitBranch: 'feature/x',
        gitUrl: 'https://github.com/user/repo',
        initialMessageId: 'init-msg',
        isInitiated: true,
        isPreparingAsync: false,
        kiloSessionId: SESSION_ID,
        mode: 'code',
        model: 'gpt-4',
        organizationId: null,
        prompt: 'do stuff',
        repository: 'user/repo',
        title: 'My session',
        totalCostMicrodollars: 1500,
        variant: 'thinking',
      });
      expect(data.runtimeAgents).toStrictEqual([{ name: 'Ask', slug: 'ask' }]);
    });

    it('sets isPreparingAsync true when runtimeState exists but preparedAt is missing', async () => {
      const trpc = makeTrpcMock();
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        associatedPr: null,
        cloud_agent_session_id: CLOUD_AGENT_ID,
        created_on_platform: 'web',
        git_branch: null,
        git_url: null,
        organization_id: null,
        runtimeState: {
          mode: 'code',
          model: 'gpt-4',
          prompt: 'do stuff',
        },
        session_id: SESSION_ID,
        title: 'preparing',
        total_cost_microdollars: null,
      });
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      const data = await capturedConfig!.fetchSession(SESSION_ID);
      expect(data.isPreparingAsync).toBe(true);
      expect(data.isInitiated).toBe(false);
    });

    it('sets isPreparingAsync true when runtimeState has preparedAt: null', async () => {
      const trpc = makeTrpcMock();
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        associatedPr: null,
        cloud_agent_session_id: CLOUD_AGENT_ID,
        created_on_platform: 'web',
        git_branch: null,
        git_url: null,
        organization_id: null,
        runtimeState: {
          mode: 'code',
          model: 'gpt-4',
          preparedAt: null,
          prompt: 'do stuff',
        },
        session_id: SESSION_ID,
        title: 'preparing',
        total_cost_microdollars: null,
      });
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      const data = await capturedConfig!.fetchSession(SESSION_ID);
      expect(data.isPreparingAsync).toBe(true);
      expect(data.isInitiated).toBe(false);
    });

    it('uses git_branch when runtimeState has no upstreamBranch', async () => {
      const trpc = makeTrpcMock();
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        associatedPr: null,
        cloud_agent_session_id: null,
        created_on_platform: 'cli',
        git_branch: 'fallback-branch',
        git_url: null,
        organization_id: null,
        runtimeState: { mode: 'code', model: 'gpt' },
        session_id: SESSION_ID,
        title: null,
        total_cost_microdollars: null,
      });
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      const data = await capturedConfig!.fetchSession(SESSION_ID);
      expect(data.gitBranch).toBe('fallback-branch');
    });

    it('retries on NOT_FOUND and succeeds on a later attempt', async () => {
      const trpc = makeTrpcMock();
      vi.spyOn(trpc.cliSessionsV2.getWithRuntimeState, 'query')
        .mockRejectedValueOnce(notFoundError())
        .mockRejectedValueOnce(notFoundError())
        .mockResolvedValue({
          associatedPr: null,
          cloud_agent_session_id: null,
          created_on_platform: 'cli',
          git_branch: null,
          git_url: null,
          organization_id: null,
          runtimeState: null,
          session_id: SESSION_ID,
          title: 'found',
          total_cost_microdollars: null,
        });
      const opts = { ...makeDefaultOptions(), trpcClient: trpc as never };
      createExtensionAgentSessionManager(opts);
      const data = await capturedConfig!.fetchSession(SESSION_ID);
      expect(data.title).toBe('found');
    });
  });
});
