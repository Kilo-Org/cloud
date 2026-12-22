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
const mockCreateSessionManager = vi.fn((config: CreateSessionManagerConfig): SessionManager => {
  capturedConfig = config;
  return { atoms: {} as never, destroy: vi.fn() } as unknown as SessionManager;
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

function expectQueryCallWithSignal(
  query: ReturnType<typeof mockQuery>,
  expectedInput: Record<string, unknown>
): void {
  const lastCall = query.mock.calls.at(-1) as unknown as [
    Record<string, unknown>,
    { signal?: AbortSignal },
  ];
  expect(lastCall[0]).toStrictEqual(expectedInput);
  expect(lastCall[1].signal).toBeInstanceOf(AbortSignal);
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

  it('aborts the NOT_FOUND retry and pending sleep when the signal aborts', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const reason = new Error('cancelled');
      const queryMock = vi.fn(async () => {
        throw notFoundError();
      });
      const resultPromise = fetchSessionWithNotFoundRetry(SESSION_ID, {
        query: queryMock as unknown as QueryFn,
        signal: controller.signal,
      });
      const rejectionExpectation = (async () => {
        await expect(resultPromise).rejects.toBe(reason);
      })();
      await vi.advanceTimersByTimeAsync(0);
      expect(queryMock).toHaveBeenCalledTimes(1);

      controller.abort(reason);
      await rejectionExpectation;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(queryMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createExtensionAgentSessionManager', () => {
  beforeEach(() => {
    capturedConfig = null;
    mockCreateSessionManager.mockClear();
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

  it('wraps destroy without stripping prototype methods or accessors', () => {
    class FakeSessionManager {
      destroyed = false;
      get ready(): boolean {
        return !this.destroyed;
      }
      destroy(): void {
        this.destroyed = true;
      }
      isDestroyed(): boolean {
        return this.destroyed;
      }
    }
    const fake = new FakeSessionManager();
    mockCreateSessionManager.mockReturnValueOnce(fake as unknown as SessionManager);
    const manager = createExtensionAgentSessionManager(makeDefaultOptions());
    const exposed = manager as unknown as FakeSessionManager;

    expect(exposed).toBe(fake);
    expect(exposed.ready).toBe(true);
    expect(exposed.isDestroyed()).toBe(false);

    manager.destroy();

    expect(exposed.ready).toBe(false);
    expect(exposed.isDestroyed()).toBe(true);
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
    });

    it('returns cloud-agent when cloud_agent_session_id is present', async () => {
      const trpc = makeTrpcMock();
      // Make getWithRuntimeState return a session with cloud_agent_session_id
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

    it('propagates a failed cliSessionsV2.getWithRuntimeState query', async () => {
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
      expect(listQuery).toHaveBeenCalledTimes(1);
      expectQueryCallWithSignal(listQuery, {
        organizationId: '550e8400-e29b-41d4-a716-446655440000',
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
      expect(listQuery).toHaveBeenCalledTimes(1);
      expectQueryCallWithSignal(listQuery, { organizationId: null });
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

    it('throws on non-ok response', async () => {
      const { restore } = withFakeFetch(Response.json({ error: 'bad' }, { status: 401 }));
      try {
        const opts = makeDefaultOptions();
        createExtensionAgentSessionManager(opts);
        await expect(capturedConfig!.getTicket(CLOUD_AGENT_ID as never)).rejects.toThrow('bad');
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
    it('returns empty success when history is null', async () => {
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
        // An inactive session must not trigger the delayed-page retry.
        expect(pageQuery).toHaveBeenCalledTimes(1);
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
      // The rejected probe must not trigger a page retry.
      expect(pageQuery).toHaveBeenCalledTimes(1);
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
    });

    it('returns success page when history has messages array', async () => {
      const trpc = makeTrpcMock();
      trpc.cliSessionsV2.getSessionMessagesPage.query = mockQuery({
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
      expectQueryCallWithSignal(pageQuery, { cursor: 'my-cursor', session_id: SESSION_ID });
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
        expectQueryCallWithSignal(pageQuery, { session_id: SESSION_ID });
        expectQueryCallWithSignal(listQuery, { organizationId: null });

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
        // The initial read resolves immediately; two bounded-backoff retry sleeps then elapse.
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
        // Liveness probe sleep plus the ten bounded-backoff retry sleeps.
        await vi.advanceTimersByTimeAsync(70_000);

        const result = await resultPromise;
        expect(result).toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        // Initial read plus ten retry reads.
        expect(pageQuery).toHaveBeenCalledTimes(11);
        // Gate read, probe read, and three retry liveness rechecks.
        expect(listQuery).toHaveBeenCalledTimes(5);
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
        // Liveness grace sleep + the first two bounded-backoff retry sleeps.
        await vi.advanceTimersByTimeAsync(5000);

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
        // Liveness probe sleep + the two bounded-backoff retry sleeps.
        await vi.advanceTimersByTimeAsync(5000);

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
        // The idle recheck and end-grace reads must finish inside the 15s
        // CLI snapshot deadline: 1s probe + 1s/2s/4s retries + 5s grace.
        await vi.advanceTimersByTimeAsync(15_000);

        const result = await resultPromise;
        expect(result).toMatchObject({ kind: 'success', messages: [] });
        /*
         * The retry stops once the session is no longer running. The expected
         * page count is the initial read, three retry reads, and five grace
         * reads; the idle re-check is an active-sessions call.
         */
        expect(pageQuery).toHaveBeenCalledTimes(9);
        // Gate read, probe read, and the retry liveness recheck.
        expect(listQuery).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('passes organizationId without includeCloudAgentSessions in the retry active lookup when org is set', async () => {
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
        expect(listQuery.mock.calls.length).toBeGreaterThan(0);
        expectQueryCallWithSignal(listQuery, {
          organizationId: '550e8400-e29b-41d4-a716-446655440000',
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('session-open deduplication and cancellation', () => {
    it('reads cli_sessions_v2 once across resolveSession and fetchSession', async () => {
      const trpc = makeTrpcMock();
      const session = {
        associatedPr: null,
        cloud_agent_session_id: null,
        created_on_platform: 'cli',
        git_branch: null,
        git_url: null,
        organization_id: null,
        runtimeState: null,
        session_id: SESSION_ID,
        title: 'cached session',
        total_cost_microdollars: null,
      };
      const query = mockQuery(session);
      trpc.cliSessionsV2.getWithRuntimeState.query = query;
      trpc.activeSessions.list.query = mockQuery({ sessions: [] });
      createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

      await expect(capturedConfig!.resolveSession(SESSION_ID)).resolves.toStrictEqual({
        kiloSessionId: SESSION_ID,
        type: 'read-only',
      });
      const data = await capturedConfig!.fetchSession(SESSION_ID);

      expect(data.title).toBe('cached session');
      expect(query).toHaveBeenCalledTimes(1);
      expect(trpc.cliSessionsV2.get.query).not.toHaveBeenCalled();
    });

    it('does not cache a failed session lookup', async () => {
      const trpc = makeTrpcMock();
      const query = vi.fn().mockRejectedValueOnce(notFoundError()).mockResolvedValue({
        associatedPr: null,
        cloud_agent_session_id: null,
        created_on_platform: 'cli',
        git_branch: null,
        git_url: null,
        organization_id: null,
        runtimeState: null,
        session_id: SESSION_ID,
        title: 'recovered',
        total_cost_microdollars: null,
      });
      trpc.cliSessionsV2.getWithRuntimeState.query = query;
      trpc.activeSessions.list.query = mockQuery({ sessions: [] });
      createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

      await expect(capturedConfig!.resolveSession(SESSION_ID)).rejects.toThrow('Session not found');
      const data = await capturedConfig!.fetchSession(SESSION_ID);
      expect(data.title).toBe('recovered');
      expect(query).toHaveBeenCalledTimes(2);
    });

    it('shares the initial activeSessions lookup with the snapshot liveness gate', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
          cloud_agent_session_id: null,
          session_id: SESSION_ID,
        });
        const listQuery = mockQuery({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
        trpc.activeSessions.list.query = listQuery;
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValue({
            history: {
              messages: [{ info: { role: 'user', sessionID: SESSION_ID, time: {} }, parts: [] }],
              nextCursor: null,
              omittedItemCount: 0,
            },
            kiloSessionId: SESSION_ID,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

        await expect(capturedConfig!.resolveSession(SESSION_ID)).resolves.toStrictEqual({
          kiloSessionId: SESSION_ID,
          type: 'remote',
        });
        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(1000);
        const result = await resultPromise;

        expect(result).toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        expect(listQuery).toHaveBeenCalledTimes(1);
        expectQueryCallWithSignal(listQuery, { organizationId: null });
        expect(pageQuery).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('bypasses the activeSessions cache on liveness probes so status transitions are observed', async () => {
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
          .mockResolvedValue({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
        trpc.activeSessions.list.query = listQuery;
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValue({
            history: {
              messages: [{ info: { role: 'user', sessionID: SESSION_ID, time: {} }, parts: [] }],
              nextCursor: null,
              omittedItemCount: 0,
            },
            kiloSessionId: SESSION_ID,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

        await capturedConfig!.resolveSession(SESSION_ID);
        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(2000);
        const result = await resultPromise;

        expect(result).toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        expect(listQuery).toHaveBeenCalledTimes(2);
        expect(pageQuery).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('uses bounded exponential backoff and stops at the snapshot retry cap', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const listQuery = mockQuery({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
        trpc.activeSessions.list.query = listQuery;
        const pageQuery = mockQuery({ history: null, kiloSessionId: SESSION_ID });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(0);
        expect(pageQuery).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(999);
        expect(pageQuery).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(pageQuery).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(1999);
        expect(pageQuery).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(pageQuery).toHaveBeenCalledTimes(3);

        await vi.advanceTimersByTimeAsync(3999);
        expect(pageQuery).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(1);
        expect(pageQuery).toHaveBeenCalledTimes(4);

        await vi.advanceTimersByTimeAsync(7999);
        expect(pageQuery).toHaveBeenCalledTimes(4);
        await vi.advanceTimersByTimeAsync(1);
        expect(pageQuery).toHaveBeenCalledTimes(5);

        await vi.advanceTimersByTimeAsync(200_000);
        await resultPromise;
        // Initial read plus the capped 20 retries.
        expect(pageQuery).toHaveBeenCalledTimes(21);
        // Initial gate plus liveness rechecks every three retries.
        expect(listQuery).toHaveBeenCalledTimes(7);
      } finally {
        vi.useRealTimers();
      }
    });

    it('stays usable after destroy aborts in-flight work', async () => {
      const trpc = makeTrpcMock();
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        associatedPr: null,
        cloud_agent_session_id: null,
        created_on_platform: 'cli',
        git_branch: null,
        git_url: null,
        organization_id: null,
        runtimeState: null,
        session_id: SESSION_ID,
        title: 'after destroy',
        total_cost_microdollars: null,
      });
      trpc.activeSessions.list.query = mockQuery({ sessions: [] });
      const manager = createExtensionAgentSessionManager({
        ...makeDefaultOptions(),
        trpcClient: trpc as never,
      });

      manager.destroy();

      await expect(capturedConfig!.resolveSession(SESSION_ID)).resolves.toStrictEqual({
        kiloSessionId: SESSION_ID,
        type: 'read-only',
      });
      await expect(capturedConfig!.fetchSession(SESSION_ID)).resolves.toMatchObject({
        title: 'after destroy',
      });
    });

    it('aborts pending snapshot polling when the manager is destroyed', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const listQuery = mockQuery({ sessions: [{ id: SESSION_ID, status: 'idle' }] });
        trpc.activeSessions.list.query = listQuery;
        const pageQuery = mockQuery({ history: null, kiloSessionId: SESSION_ID });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        const manager = createExtensionAgentSessionManager({
          ...makeDefaultOptions(),
          trpcClient: trpc as never,
        });

        const resultPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        const rejectionExpectation = (async () => {
          await expect(resultPromise).rejects.toThrow('Session manager destroyed');
        })();
        await vi.advanceTimersByTimeAsync(0);
        expect(pageQuery).toHaveBeenCalledTimes(1);
        expect(listQuery).toHaveBeenCalledTimes(1);

        manager.destroy();
        await rejectionExpectation;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(pageQuery).toHaveBeenCalledTimes(1);
        expect(listQuery).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('aborts the superseded initial snapshot open', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const listQuery = mockQuery({ sessions: [{ id: SESSION_ID, status: 'idle' }] });
        trpc.activeSessions.list.query = listQuery;
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValue({
            history: {
              messages: [{ info: { role: 'user', sessionID: SESSION_ID, time: {} }, parts: [] }],
              nextCursor: null,
              omittedItemCount: 0,
            },
            kiloSessionId: SESSION_ID,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

        const firstPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        const firstExpectation = (async () => {
          await expect(firstPromise).rejects.toThrow('Snapshot open superseded');
        })();
        await vi.advanceTimersByTimeAsync(0);
        const second = await capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});

        await firstExpectation;
        expect(second).toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(pageQuery).toHaveBeenCalledTimes(2);
        expect(listQuery).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps a shared activeSessions lookup alive when one consumer aborts', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
          cloud_agent_session_id: null,
          session_id: SESSION_ID,
        });
        const activeQuery = Promise.withResolvers<{
          sessions: { id: KiloSessionId; status: string }[];
        }>();
        const querySignals: (AbortSignal | undefined)[] = [];
        const listQuery = vi.fn((_input: unknown, requestOptions?: { signal?: AbortSignal }) => {
          querySignals.push(requestOptions?.signal);
          return activeQuery.promise;
        });
        trpc.activeSessions.list.query = listQuery as never;
        const pageQuery = mockQuery({ history: null, kiloSessionId: SESSION_ID });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

        const resolvePromise = capturedConfig!.resolveSession(SESSION_ID);
        await vi.advanceTimersByTimeAsync(0);
        expect(listQuery).toHaveBeenCalledTimes(1);

        const snapshotController = new AbortController();
        const cancelReason = new Error('snapshot cancelled');
        const snapshotPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {
          signal: snapshotController.signal,
        });
        const snapshotExpectation = (async () => {
          await expect(snapshotPromise).rejects.toBe(cancelReason);
        })();
        await vi.advanceTimersByTimeAsync(0);
        expect(pageQuery).toHaveBeenCalledTimes(1);
        expect(listQuery).toHaveBeenCalledTimes(1);

        snapshotController.abort(cancelReason);
        await snapshotExpectation;
        expect(querySignals[0]?.aborted).toBe(false);

        activeQuery.resolve({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
        await expect(resolvePromise).resolves.toStrictEqual({
          kiloSessionId: SESSION_ID,
          type: 'remote',
        });
        expect(listQuery).toHaveBeenCalledTimes(1);
        expect(pageQuery).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('aborts and evicts the activeSessions lookup when the sole consumer cancels', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const firstActiveQuery = Promise.withResolvers<{
          sessions: { id: KiloSessionId; status: string }[];
        }>();
        const listQuery = vi
          .fn()
          .mockReturnValueOnce(firstActiveQuery.promise)
          .mockResolvedValue({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
        trpc.activeSessions.list.query = listQuery as never;
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValue({
            history: {
              messages: [{ info: { role: 'user', sessionID: SESSION_ID, time: {} }, parts: [] }],
              nextCursor: null,
              omittedItemCount: 0,
            },
            kiloSessionId: SESSION_ID,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

        const firstController = new AbortController();
        const cancelReason = new Error('cancelled');
        const firstPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {
          signal: firstController.signal,
        });
        const firstExpectation = (async () => {
          await expect(firstPromise).rejects.toBe(cancelReason);
        })();
        await vi.advanceTimersByTimeAsync(0);
        expect(listQuery).toHaveBeenCalledTimes(1);

        firstController.abort(cancelReason);
        await firstExpectation;
        const firstCall = listQuery.mock.calls[0] as unknown as [unknown, { signal?: AbortSignal }];
        expect(firstCall[1].signal?.aborted).toBe(true);

        // A cancelled backend read that still resolves must not populate the
        // Cache or be reused by the next open.
        firstActiveQuery.resolve({ sessions: [{ id: SESSION_ID, status: 'idle' }] });
        await vi.advanceTimersByTimeAsync(0);

        const secondPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(0);
        expect(listQuery).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(1000);
        const second = await secondPromise;
        expect(second).toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        expect(pageQuery).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('shares an in-flight activeSessions refresh with snapshot opens instead of the stale cache', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
          cloud_agent_session_id: null,
          session_id: SESSION_ID,
        });
        const refresh = Promise.withResolvers<{
          sessions: { id: KiloSessionId; status: string }[];
        }>();
        const listQuery = vi
          .fn()
          .mockResolvedValueOnce({ sessions: [] })
          .mockReturnValueOnce(refresh.promise);
        trpc.activeSessions.list.query = listQuery as never;
        const pageQuery = vi
          .fn()
          .mockResolvedValueOnce({ history: null, kiloSessionId: SESSION_ID })
          .mockResolvedValue({
            history: {
              messages: [{ info: { role: 'user', sessionID: SESSION_ID, time: {} }, parts: [] }],
              nextCursor: null,
              omittedItemCount: 0,
            },
            kiloSessionId: SESSION_ID,
          });
        trpc.cliSessionsV2.getSessionMessagesPage.query = pageQuery;
        createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

        await expect(capturedConfig!.resolveSession(SESSION_ID)).resolves.toStrictEqual({
          kiloSessionId: SESSION_ID,
          type: 'read-only',
        });
        expect(listQuery).toHaveBeenCalledTimes(1);

        const refreshPromise = capturedConfig!.resolveSession(SESSION_ID);
        await vi.advanceTimersByTimeAsync(0);
        expect(listQuery).toHaveBeenCalledTimes(2);

        const snapshotPromise = capturedConfig!.fetchSnapshotPage!(SESSION_ID, {});
        await vi.advanceTimersByTimeAsync(0);
        expect(pageQuery).toHaveBeenCalledTimes(1);
        expect(listQuery).toHaveBeenCalledTimes(2);

        refresh.resolve({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
        await expect(refreshPromise).resolves.toStrictEqual({
          kiloSessionId: SESSION_ID,
          type: 'remote',
        });

        await vi.advanceTimersByTimeAsync(1000);
        const snapshot = await snapshotPromise;
        expect(snapshot).toMatchObject({
          kind: 'success',
          messages: [{ info: { sessionID: SESSION_ID } }],
        });
        expect(listQuery).toHaveBeenCalledTimes(2);
        expect(pageQuery).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('refreshes activeSessions for a new resolveSession open', async () => {
      const trpc = makeTrpcMock();
      trpc.cliSessionsV2.getWithRuntimeState.query = mockQuery({
        cloud_agent_session_id: null,
        session_id: SESSION_ID,
      });
      const listQuery = vi
        .fn()
        .mockResolvedValueOnce({ sessions: [] })
        .mockResolvedValue({ sessions: [{ id: SESSION_ID, status: 'busy' }] });
      trpc.activeSessions.list.query = listQuery as never;
      createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

      await expect(capturedConfig!.resolveSession(SESSION_ID)).resolves.toStrictEqual({
        kiloSessionId: SESSION_ID,
        type: 'read-only',
      });
      await expect(capturedConfig!.resolveSession(SESSION_ID)).resolves.toStrictEqual({
        kiloSessionId: SESSION_ID,
        type: 'remote',
      });
      expect(listQuery).toHaveBeenCalledTimes(2);
    });

    it('does not hand off a resolved session when the activeSessions lookup fails', async () => {
      const trpc = makeTrpcMock();
      const session = {
        associatedPr: null,
        cloud_agent_session_id: null,
        created_on_platform: 'cli',
        git_branch: null,
        git_url: null,
        organization_id: null,
        runtimeState: null,
        session_id: SESSION_ID,
        title: 'fetched fresh',
        total_cost_microdollars: null,
      };
      const query = mockQuery(session);
      trpc.cliSessionsV2.getWithRuntimeState.query = query;
      vi.spyOn(trpc.activeSessions.list, 'query').mockRejectedValue(new Error('active failed'));
      createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

      await expect(capturedConfig!.resolveSession(SESSION_ID)).rejects.toThrow('active failed');
      const data = await capturedConfig!.fetchSession(SESSION_ID);
      expect(data.title).toBe('fetched fresh');
      expect(query).toHaveBeenCalledTimes(2);
    });

    it('starts the resolveSession handoff TTL when resolution completes', async () => {
      vi.useFakeTimers();
      try {
        const trpc = makeTrpcMock();
        const session = {
          associatedPr: null,
          cloud_agent_session_id: null,
          created_on_platform: 'cli',
          git_branch: null,
          git_url: null,
          organization_id: null,
          runtimeState: null,
          session_id: SESSION_ID,
          title: 'slow resolve',
          total_cost_microdollars: null,
        };
        const query = mockQuery(session);
        trpc.cliSessionsV2.getWithRuntimeState.query = query;
        const activeQuery = Promise.withResolvers<{
          sessions: { id: KiloSessionId; status: string }[];
        }>();
        trpc.activeSessions.list.query = vi.fn(() => activeQuery.promise) as never;
        createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

        const resolvePromise = capturedConfig!.resolveSession(SESSION_ID);
        await vi.advanceTimersByTimeAsync(6000);
        activeQuery.resolve({ sessions: [] });
        await expect(resolvePromise).resolves.toStrictEqual({
          kiloSessionId: SESSION_ID,
          type: 'read-only',
        });

        const data = await capturedConfig!.fetchSession(SESSION_ID);
        expect(data.title).toBe('slow resolve');
        expect(query).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('invalidates a prior handoff when a later resolveSession fails', async () => {
      const trpc = makeTrpcMock();
      const makeSession = (title: string) => ({
        associatedPr: null,
        cloud_agent_session_id: null,
        created_on_platform: 'cli',
        git_branch: null,
        git_url: null,
        organization_id: null,
        runtimeState: null,
        session_id: SESSION_ID,
        title,
        total_cost_microdollars: null,
      });
      const query = vi
        .fn()
        .mockResolvedValueOnce(makeSession('first'))
        .mockRejectedValueOnce(notFoundError())
        .mockResolvedValue(makeSession('second'));
      trpc.cliSessionsV2.getWithRuntimeState.query = query;
      trpc.activeSessions.list.query = mockQuery({ sessions: [] });
      createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

      await expect(capturedConfig!.resolveSession(SESSION_ID)).resolves.toStrictEqual({
        kiloSessionId: SESSION_ID,
        type: 'read-only',
      });
      await expect(capturedConfig!.resolveSession(SESSION_ID)).rejects.toThrow('Session not found');

      const data = await capturedConfig!.fetchSession(SESSION_ID);
      expect(data.title).toBe('second');
      expect(query).toHaveBeenCalledTimes(3);
    });

    it('consumes the resolveSession handoff and refetches explicit fetchSession calls', async () => {
      const trpc = makeTrpcMock();
      const makeSession = (title: string) => ({
        associatedPr: null,
        cloud_agent_session_id: null,
        created_on_platform: 'cli',
        git_branch: null,
        git_url: null,
        organization_id: null,
        runtimeState: null,
        session_id: SESSION_ID,
        title,
        total_cost_microdollars: null,
      });
      const query = vi
        .fn()
        .mockResolvedValueOnce(makeSession('first'))
        .mockResolvedValue(makeSession('second'));
      trpc.cliSessionsV2.getWithRuntimeState.query = query;
      trpc.activeSessions.list.query = mockQuery({ sessions: [] });
      createExtensionAgentSessionManager({ ...makeDefaultOptions(), trpcClient: trpc as never });

      await capturedConfig!.resolveSession(SESSION_ID);
      const first = await capturedConfig!.fetchSession(SESSION_ID);
      const second = await capturedConfig!.fetchSession(SESSION_ID);

      expect(first.title).toBe('first');
      expect(second.title).toBe('second');
      expect(query).toHaveBeenCalledTimes(2);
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
