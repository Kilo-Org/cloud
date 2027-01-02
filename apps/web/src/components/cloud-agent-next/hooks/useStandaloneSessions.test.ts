import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { sidebarListInput, sidebarUserQueryKey } from './sidebar-queries';
import {
  deferPrLinkVerificationForCooldown,
  getSessionActivityRefetchInterval,
  getStandaloneSessionRefetchInterval,
  isRetryablePrLinkError,
  isThrottledPrLinkError,
  nextPrLinkVerification,
  nextPrLinkVerificationBatch,
  PR_LINK_ATTEMPT_HISTORY_LIMIT,
  PR_LINK_REFRESH_COALESCE_MS,
  PR_LINK_RETRY_COOLDOWN_MS,
  PR_LINK_VERIFICATION_BATCH_LIMIT,
  recordPrLinkVerificationAttempt,
  releasePrLinkVerificationForRetry,
  resumeDeferredPrLinkVerifications,
  resumeExpiredPrLinkVerifications,
  shouldRetryPrLinkVerification,
  useStandaloneSessions,
  type PrLinkVerificationState,
} from './useStandaloneSessions';

const mockListSessions = jest.fn();
const mockSearchSessions = jest.fn();
const mockRefreshAssociatedPullRequests = jest.fn();
const mockTrpc = {
  cliSessionsV2: {
    list: {
      queryOptions: (input: unknown) => ({
        queryKey: [['cliSessionsV2', 'list'], { input, type: 'query' }],
        queryFn: () => mockListSessions(input),
      }),
    },
    search: {
      queryOptions: (input: unknown) => ({
        queryKey: [['cliSessionsV2', 'search'], { input, type: 'query' }],
        queryFn: () => mockSearchSessions(input),
      }),
    },
    refreshAssociatedPullRequests: {
      mutationOptions: () => ({
        mutationFn: (input: { sessionIds: string[] }) => mockRefreshAssociatedPullRequests(input),
      }),
    },
  },
};
jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));
jest.mock('../store/db-session-atoms', () => ({
  apiSessionToDbSession: (row: unknown) => row,
}));
jest.mock('./sidebar-session-model', () => ({
  dbSessionToStoredSession: (row: unknown) => row,
}));

function installDom() {
  const { parseHTML } = createRequire(__filename)('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis };
  };
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    React,
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  return {
    container: window.document.getElementById('root') as HTMLElement,
    cleanup: () => Object.assign(globalThis, previous),
  };
}

describe('standalone polling', () => {
  const now = Date.parse('2026-11-10T12:00:00Z');
  const stale = new Date(now - 3 * 60 * 60_000).toISOString();
  const idle = {
    status: 'idle',
    updated_at: new Date(now).toISOString(),
    latest_run_status: 'completed',
  };
  it('does not poll idle, stale, or empty standalone sessions', () => {
    expect(getStandaloneSessionRefetchInterval([idle], now)).toBe(false);
    expect(getStandaloneSessionRefetchInterval([{ ...idle, updated_at: stale }], now)).toBe(false);
    expect(getStandaloneSessionRefetchInterval([], now)).toBe(false);
  });
  it.each(['busy', 'retry'])('polls abruptly active %s rows at 30 seconds', status => {
    expect(
      getStandaloneSessionRefetchInterval(
        [{ ...idle, status, status_updated_at: new Date(now).toISOString() }],
        now
      )
    ).toBe(30_000);
  });
  it.each(['busy', 'retry'])('does not poll stale %s rows', status => {
    expect(
      getStandaloneSessionRefetchInterval(
        [{ ...idle, status, status_updated_at: stale, updated_at: stale }],
        now
      )
    ).toBe(false);
  });
  it.each(['queued', 'accepted'])(
    'polls a fresh %s run without treating a cloud-agent ID as activity',
    latest_run_status => {
      expect(getStandaloneSessionRefetchInterval([{ ...idle, latest_run_status }], now)).toBe(
        30_000
      );
      expect(
        getStandaloneSessionRefetchInterval(
          [{ ...idle, updated_at: stale, latest_run_status }],
          now
        )
      ).toBe(false);
    }
  );
  it('polls pending PR information quickly even when sessions are idle', () => {
    expect(
      getStandaloneSessionRefetchInterval(
        [{ ...idle, associatedPr: { reviewDecisionPending: true } }],
        now
      )
    ).toBe(5_000);
  });
  it('polls when any session in the list is active', () => {
    expect(
      getStandaloneSessionRefetchInterval(
        [
          { ...idle, updated_at: stale },
          { ...idle, status: 'busy', status_updated_at: new Date(now).toISOString() },
        ],
        now
      )
    ).toBe(30_000);
  });
  it.each(['busy', 'retry'])(
    'uses status_updated_at before updated_at for %s staleness',
    status => {
      const staleStatus = new Date(now - 3 * 60 * 60_000).toISOString();
      const freshUpdated = new Date(now).toISOString();
      const freshStatus = new Date(now).toISOString();
      expect(
        getSessionActivityRefetchInterval(
          [{ ...idle, status, status_updated_at: staleStatus, updated_at: freshUpdated }],
          now
        )
      ).toBe(false);
      expect(
        getSessionActivityRefetchInterval(
          [{ ...idle, status, status_updated_at: freshStatus, updated_at: staleStatus }],
          now
        )
      ).toBe(30_000);
      // Falls back to updated_at when no status timestamp was recorded.
      expect(
        getSessionActivityRefetchInterval(
          [{ ...idle, status, status_updated_at: null, updated_at: staleStatus }],
          now
        )
      ).toBe(false);
    }
  );
  it('keeps open runs polling on updated_at even when status_updated_at is stale', () => {
    const stale = new Date(now - 3 * 60 * 60_000).toISOString();
    const fresh = new Date(now).toISOString();
    expect(
      getSessionActivityRefetchInterval(
        [
          {
            ...idle,
            status: 'idle',
            status_updated_at: stale,
            updated_at: fresh,
            latest_run_status: 'queued',
          },
        ],
        now
      )
    ).toBe(30_000);
    expect(
      getSessionActivityRefetchInterval(
        [{ ...idle, updated_at: stale, latest_run_status: 'accepted' }],
        now
      )
    ).toBe(false);
  });
});

describe('PR verification', () => {
  it('bounds remembered verification attempts and keeps the newest evidence', () => {
    const state: PrLinkVerificationState = new Map();
    for (let index = 0; index <= PR_LINK_ATTEMPT_HISTORY_LIMIT; index++)
      recordPrLinkVerificationAttempt(state, `ses_${index}`, 'old');
    expect(state.size).toBe(PR_LINK_ATTEMPT_HISTORY_LIMIT);
    expect(state.has('ses_0')).toBe(false);
    recordPrLinkVerificationAttempt(state, 'ses_1', 'new');
    expect(state.get('ses_1')?.verificationKey).toBe('new');
    expect(
      nextPrLinkVerification([{ session_id: 'ses_1', prLinkVerificationKey: 'new' }], state)
    ).toBeUndefined();
    expect(
      nextPrLinkVerification([{ session_id: 'ses_1', prLinkVerificationKey: 'changed' }], state)
        ?.session_id
    ).toBe('ses_1');
  });
  it('retries transport failures only once', () => {
    const error = TRPCClientError.from(new TypeError('Failed to fetch'));
    expect(isRetryablePrLinkError(error)).toBe(true);
    expect(shouldRetryPrLinkVerification(0, error)).toBe(true);
    expect(shouldRetryPrLinkVerification(1, error)).toBe(false);
    expect(shouldRetryPrLinkVerification(0, new Error('Unknown failure'))).toBe(false);
    expect(
      shouldRetryPrLinkVerification(0, {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Temporarily unavailable',
      })
    ).toBe(true);
    expect(shouldRetryPrLinkVerification(0, { code: 'BAD_REQUEST', message: 'Rejected' })).toBe(
      false
    );
    expect(isThrottledPrLinkError({ code: 'TOO_MANY_REQUESTS', message: 'Throttled' })).toBe(true);
    expect(isThrottledPrLinkError(new Error('Throttled'))).toBe(false);
  });
  it('retries a retryable batch failure once, then defers it until rows change', () => {
    const state: PrLinkVerificationState = new Map();
    recordPrLinkVerificationAttempt(state, 'ses_1', 'key_1');
    const sessions = [{ session_id: 'ses_1', prLinkVerificationKey: 'key_1' }];

    expect(releasePrLinkVerificationForRetry(state, 'ses_1')).toBe(true);
    expect(nextPrLinkVerificationBatch(sessions, state)).toEqual([
      { session_id: 'ses_1', prLinkVerificationKey: 'key_1' },
    ]);

    recordPrLinkVerificationAttempt(state, 'ses_1', 'key_1');
    expect(releasePrLinkVerificationForRetry(state, 'ses_1')).toBe(false);
    expect(state.get('ses_1')?.attempted).toBe(true);
    expect(state.get('ses_1')?.deferred).toBe(true);
    expect(nextPrLinkVerificationBatch(sessions, state)).toEqual([]);

    resumeDeferredPrLinkVerifications(state);
    expect(state.has('ses_1')).toBe(false);
    expect(nextPrLinkVerificationBatch(sessions, state)).toEqual([
      { session_id: 'ses_1', prLinkVerificationKey: 'key_1' },
    ]);
  });
  it('defers a throttled verification until its cooldown elapses', () => {
    const state: PrLinkVerificationState = new Map();
    recordPrLinkVerificationAttempt(state, 'ses_1', 'key_1');
    const sessions = [{ session_id: 'ses_1', prLinkVerificationKey: 'key_1' }];
    const now = 1_000;

    expect(deferPrLinkVerificationForCooldown(state, 'ses_1', now)).toBe(true);
    expect(state.get('ses_1')?.deferred).toBe(true);
    expect(state.get('ses_1')?.readyAt).toBe(now + PR_LINK_RETRY_COOLDOWN_MS);
    expect(nextPrLinkVerificationBatch(sessions, state)).toEqual([]);

    resumeDeferredPrLinkVerifications(state, now + PR_LINK_RETRY_COOLDOWN_MS - 1);
    resumeExpiredPrLinkVerifications(state, now + PR_LINK_RETRY_COOLDOWN_MS - 1);
    expect(nextPrLinkVerificationBatch(sessions, state)).toEqual([]);

    resumeExpiredPrLinkVerifications(state, now + PR_LINK_RETRY_COOLDOWN_MS);
    expect(state.size).toBe(0);
    expect(nextPrLinkVerificationBatch(sessions, state)).toEqual([
      { session_id: 'ses_1', prLinkVerificationKey: 'key_1' },
    ]);
  });
  it('collects up to the bounded batch size of unverified sessions, skipping attempted keys', () => {
    const sessions = Array.from({ length: 25 }, (_, index) => ({
      session_id: `ses_${index}`,
      prLinkVerificationKey: `key_${index}`,
    }));
    const state: PrLinkVerificationState = new Map();
    recordPrLinkVerificationAttempt(state, 'ses_0', 'key_0');
    recordPrLinkVerificationAttempt(state, 'ses_2', 'key_2');

    const batch = nextPrLinkVerificationBatch(sessions, state);

    expect(PR_LINK_VERIFICATION_BATCH_LIMIT).toBe(20);
    expect(batch).toHaveLength(20);
    expect(batch.map(candidate => candidate.session_id)).toEqual(
      sessions
        .slice(1, 22)
        .filter(session => session.session_id !== 'ses_2')
        .map(session => session.session_id)
    );
    expect(nextPrLinkVerificationBatch(sessions, state, 1)).toEqual([
      { session_id: 'ses_1', prLinkVerificationKey: 'key_1' },
    ]);
    expect(nextPrLinkVerificationBatch(sessions, state, 0)).toEqual([]);
  });
  it('resets stale retry, deferral, and cooldown state when the key changes', () => {
    const state: PrLinkVerificationState = new Map();
    const sessions = (key: string) => [{ session_id: 'ses_1', prLinkVerificationKey: key }];

    recordPrLinkVerificationAttempt(state, 'ses_1', 'key_old');
    expect(releasePrLinkVerificationForRetry(state, 'ses_1')).toBe(true);
    recordPrLinkVerificationAttempt(state, 'ses_1', 'key_old');
    expect(releasePrLinkVerificationForRetry(state, 'ses_1')).toBe(false);
    recordPrLinkVerificationAttempt(state, 'ses_1', 'key_new');
    expect(nextPrLinkVerificationBatch(sessions('key_new'), state)).toEqual([]);
    resumeDeferredPrLinkVerifications(state);
    expect(nextPrLinkVerificationBatch(sessions('key_new'), state)).toEqual([]);

    recordPrLinkVerificationAttempt(state, 'ses_1', 'key_a');
    expect(releasePrLinkVerificationForRetry(state, 'ses_1')).toBe(true);
    recordPrLinkVerificationAttempt(state, 'ses_1', 'key_b');
    recordPrLinkVerificationAttempt(state, 'ses_1', 'key_a');
    expect(releasePrLinkVerificationForRetry(state, 'ses_1')).toBe(true);

    recordPrLinkVerificationAttempt(state, 'ses_1', 'key_c');
    expect(deferPrLinkVerificationForCooldown(state, 'ses_1', 1_000)).toBe(true);
    recordPrLinkVerificationAttempt(state, 'ses_1', 'key_d');
    recordPrLinkVerificationAttempt(state, 'ses_1', 'key_c');
    resumeExpiredPrLinkVerifications(state, 1_000 + PR_LINK_RETRY_COOLDOWN_MS);
    expect(nextPrLinkVerificationBatch(sessions('key_c'), state)).toEqual([]);
  });
  it('evicts retry, deferral, and cooldown state with the bounded session record', () => {
    const state: PrLinkVerificationState = new Map();
    recordPrLinkVerificationAttempt(state, 'ses_1', 'key_1');
    expect(releasePrLinkVerificationForRetry(state, 'ses_1')).toBe(true);
    recordPrLinkVerificationAttempt(state, 'ses_1', 'key_1');
    expect(releasePrLinkVerificationForRetry(state, 'ses_1')).toBe(false);

    for (let index = 0; index < PR_LINK_ATTEMPT_HISTORY_LIMIT; index++)
      recordPrLinkVerificationAttempt(state, `ses_other_${index}`, 'old');
    expect(state.size).toBe(PR_LINK_ATTEMPT_HISTORY_LIMIT);
    expect(state.has('ses_1')).toBe(false);

    recordPrLinkVerificationAttempt(state, 'ses_1', 'key_1');
    expect(releasePrLinkVerificationForRetry(state, 'ses_1')).toBe(true);
  });
});

describe('useStandaloneSessions PR verification', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root;
  let queryClient: QueryClient;

  type BatchResult = {
    results: Array<{
      sessionId: string;
      associatedPr: { reviewDecisionPending: boolean } | null;
      error: { code: string; message: string } | null;
    }>;
  };
  type BatchResultItem = BatchResult['results'][number];

  function requestedSessionIds(index: number) {
    const call = mockRefreshAssociatedPullRequests.mock.calls[index];
    return (call[0] as { sessionIds: string[] }).sessionIds;
  }

  function prSession(sessionId: string) {
    return {
      session_id: sessionId,
      prLinkVerificationKey: `key_${sessionId}`,
      status: 'idle',
      updated_at: '2026-11-10T12:00:00Z',
    };
  }

  function inputs(scope = 'a') {
    const filters = {
      organizationId: null,
      createdOnPlatform: ['cloud-agent-web'],
      gitUrl: [`https://github.com/acme/${scope}`],
    };
    return {
      listInput: sidebarListInput({
        ...filters,
        updatedSince: '2026-11-05T00:00:00.000Z',
      }),
      searchInput: { search_string: '', ...filters },
    };
  }

  function batchResult(
    sessionIds: string[],
    describe: (sessionId: string, index: number) => Partial<BatchResultItem> = () => ({})
  ): BatchResult {
    return {
      results: sessionIds.map((sessionId, index) => {
        const overrides = describe(sessionId, index);
        return {
          sessionId,
          associatedPr: overrides.associatedPr ?? null,
          error: overrides.error ?? null,
        };
      }),
    };
  }

  async function settle() {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
  }

  async function settleUntil(predicate: () => boolean, message: string) {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (predicate()) return;
      await settle();
    }
    throw new Error(message);
  }

  async function advanceFakeTimers(milliseconds: number) {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(milliseconds);
    });
  }

  async function flush(ticks = 1) {
    for (let index = 0; index < ticks; index++) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  async function waitFor(predicate: () => boolean) {
    const deadline = Date.now() + 1_000;
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error('Timed out waiting for hook state');
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 1));
      });
    }
  }

  beforeAll(() => {
    dom = installDom();
  });
  beforeEach(() => {
    mockListSessions.mockReset();
    mockSearchSessions.mockReset();
    mockRefreshAssociatedPullRequests.mockReset();
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } },
    });
    root = createRoot(dom.container);
  });
  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await queryClient.cancelQueries();
      queryClient.clear();
    });
  });
  afterAll(async () => {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    dom.cleanup();
  });

  it('resumes a deferred retryable failure after a refetch with structurally shared rows', async () => {
    const rows = [
      {
        session_id: 'ses_a',
        prLinkVerificationKey: 'key_1',
        status: 'idle',
        updated_at: '2026-11-10T12:00:00Z',
      },
    ];
    const retryableError = { code: 'SERVICE_UNAVAILABLE', message: 'Temporarily unavailable' };
    const retryableResult = {
      results: [{ sessionId: 'ses_a', associatedPr: null, error: retryableError }],
    };
    const first = Promise.withResolvers<typeof retryableResult>();
    const second = Promise.withResolvers<typeof retryableResult>();
    const third = Promise.withResolvers<{ results: unknown[] }>();
    mockListSessions.mockImplementation(async () => ({
      cliSessions: rows.map(row => ({ ...row })),
    }));
    mockRefreshAssociatedPullRequests
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
      .mockImplementationOnce(() => third.promise);
    const listInput = sidebarListInput({
      updatedSince: '2026-11-05T00:00:00.000Z',
      organizationId: null,
      createdOnPlatform: ['cloud-agent-web'],
      gitUrl: ['https://github.com/acme/widgets'],
    });
    const searchInput = { search_string: '', organizationId: null };
    function Probe() {
      useStandaloneSessions({
        listInput,
        searchInput,
        isSearchActive: false,
        onPrChanged: () => {},
        userId: 'user-1',
      });
      return null;
    }

    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))
      );
    });
    await waitFor(() => mockRefreshAssociatedPullRequests.mock.calls.length === 1);
    await flush(2);

    await act(async () => {
      first.resolve(retryableResult);
    });
    await waitFor(() => mockRefreshAssociatedPullRequests.mock.calls.length === 2);
    await flush(2);

    await act(async () => {
      second.resolve(retryableResult);
    });
    await flush(3);
    expect(mockRefreshAssociatedPullRequests).toHaveBeenCalledTimes(2);

    const listKey = sidebarUserQueryKey(
      mockTrpc.cliSessionsV2.list.queryOptions(listInput).queryKey,
      'user-1'
    );
    const before = queryClient.getQueryData(listKey) as { cliSessions: unknown[] };
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      await queryClient.refetchQueries({ queryKey: listKey, stale: false });
    });
    await waitFor(() => mockRefreshAssociatedPullRequests.mock.calls.length === 3);

    await act(async () => {
      third.resolve({ results: [{ sessionId: 'ses_a', associatedPr: null, error: null }] });
    });
    await flush(2);

    const after = queryClient.getQueryData(listKey) as { cliSessions: unknown[] };
    expect(after.cliSessions).toBe(before.cliSessions);
  });

  it('defers a throttled immediate retry until the cooldown elapses', async () => {
    const rows = [
      {
        session_id: 'ses_a',
        prLinkVerificationKey: 'key_1',
        status: 'idle',
        updated_at: '2026-11-10T12:00:00Z',
      },
    ];
    const retryableResult = {
      results: [
        {
          sessionId: 'ses_a',
          associatedPr: null,
          error: { code: 'SERVICE_UNAVAILABLE', message: 'Temporarily unavailable' },
        },
      ],
    };
    const throttledResult = {
      results: [
        {
          sessionId: 'ses_a',
          associatedPr: null,
          error: { code: 'TOO_MANY_REQUESTS', message: 'PR refresh was already attempted' },
        },
      ],
    };
    const first = Promise.withResolvers<typeof retryableResult>();
    const second = Promise.withResolvers<typeof throttledResult>();
    const third = Promise.withResolvers<{ results: unknown[] }>();
    mockListSessions.mockImplementation(async () => ({
      cliSessions: rows.map(row => ({ ...row })),
    }));
    mockRefreshAssociatedPullRequests
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
      .mockImplementationOnce(() => third.promise);
    const listInput = sidebarListInput({
      updatedSince: '2026-11-05T00:00:00.000Z',
      organizationId: null,
      createdOnPlatform: ['cloud-agent-web'],
      gitUrl: ['https://github.com/acme/widgets'],
    });
    const searchInput = { search_string: '', organizationId: null };
    function Probe() {
      useStandaloneSessions({
        listInput,
        searchInput,
        isSearchActive: false,
        onPrChanged: () => {},
        userId: 'user-1',
      });
      return null;
    }

    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))
      );
    });
    await waitFor(() => mockRefreshAssociatedPullRequests.mock.calls.length === 1);
    await flush(2);

    await act(async () => {
      first.resolve(retryableResult);
    });
    await waitFor(() => mockRefreshAssociatedPullRequests.mock.calls.length === 2);
    await flush(2);

    await act(async () => {
      second.resolve(throttledResult);
    });
    await flush(3);
    expect(mockRefreshAssociatedPullRequests).toHaveBeenCalledTimes(2);

    const listKey = sidebarUserQueryKey(
      mockTrpc.cliSessionsV2.list.queryOptions(listInput).queryKey,
      'user-1'
    );
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      await queryClient.refetchQueries({ queryKey: listKey, stale: false });
    });
    await flush(2);
    expect(mockRefreshAssociatedPullRequests).toHaveBeenCalledTimes(2);

    const nowSpy = jest
      .spyOn(Date, 'now')
      .mockReturnValue(Date.now() + PR_LINK_RETRY_COOLDOWN_MS + 1);
    try {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        await queryClient.refetchQueries({ queryKey: listKey, stale: false });
      });
      await waitFor(() => mockRefreshAssociatedPullRequests.mock.calls.length === 3);
      await act(async () => {
        third.resolve({ results: [{ sessionId: 'ses_a', associatedPr: null, error: null }] });
      });
      await flush(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('coalesces refreshes across serial successful batches into one bounded window', async () => {
    jest.useFakeTimers();
    try {
      const sessions = Array.from({ length: 45 }, (_, index) => prSession(`ses_${index}`));
      mockListSessions.mockResolvedValue({ cliSessions: sessions });
      const batches = [
        Promise.withResolvers<BatchResult>(),
        Promise.withResolvers<BatchResult>(),
        Promise.withResolvers<BatchResult>(),
      ];
      let batchIndex = 0;
      mockRefreshAssociatedPullRequests.mockImplementation(() => batches[batchIndex++].promise);
      const { listInput, searchInput } = inputs();
      const onPrChanged = jest.fn();
      function Probe() {
        useStandaloneSessions({
          listInput,
          searchInput,
          isSearchActive: false,
          onPrChanged,
          userId: 'user-1',
        });
        return null;
      }

      await act(async () => {
        root.render(
          createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))
        );
      });
      await settleUntil(
        () => mockRefreshAssociatedPullRequests.mock.calls.length === 1,
        'first verification batch did not start'
      );
      await act(async () => {
        batches[0].resolve(
          batchResult(requestedSessionIds(0), (_sessionId, index) =>
            index === 0 ? { associatedPr: { reviewDecisionPending: false } } : {}
          )
        );
      });
      await settleUntil(
        () => mockRefreshAssociatedPullRequests.mock.calls.length === 2,
        'second verification batch did not start'
      );
      await act(async () => {
        batches[1].resolve(
          batchResult(requestedSessionIds(1), (_sessionId, index) =>
            index === 0 ? { associatedPr: { reviewDecisionPending: false } } : {}
          )
        );
      });
      await settleUntil(
        () => mockRefreshAssociatedPullRequests.mock.calls.length === 3,
        'third verification batch did not start'
      );
      await act(async () => {
        batches[2].resolve(
          batchResult(requestedSessionIds(2), (_sessionId, index) =>
            index === 0 ? { associatedPr: { reviewDecisionPending: false } } : {}
          )
        );
      });
      await settle();

      expect([0, 1, 2].map(index => requestedSessionIds(index).length)).toEqual([20, 20, 5]);
      expect(onPrChanged).not.toHaveBeenCalled();
      await advanceFakeTimers(PR_LINK_REFRESH_COALESCE_MS - 1);
      expect(onPrChanged).not.toHaveBeenCalled();
      await advanceFakeTimers(1);
      expect(onPrChanged).toHaveBeenCalledTimes(1);
      await settle();
      expect(mockRefreshAssociatedPullRequests).toHaveBeenCalledTimes(3);
      expect(onPrChanged).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('refreshes promptly once for a single successful batch', async () => {
    jest.useFakeTimers();
    try {
      mockListSessions.mockResolvedValue({ cliSessions: [prSession('ses_0')] });
      const result = Promise.withResolvers<BatchResult>();
      mockRefreshAssociatedPullRequests.mockImplementation(() => result.promise);
      const { listInput, searchInput } = inputs();
      const onPrChanged = jest.fn();
      function Probe() {
        useStandaloneSessions({
          listInput,
          searchInput,
          isSearchActive: false,
          onPrChanged,
          userId: 'user-1',
        });
        return null;
      }

      await act(async () => {
        root.render(
          createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))
        );
      });
      await settleUntil(
        () => mockRefreshAssociatedPullRequests.mock.calls.length === 1,
        'verification batch did not start'
      );
      await act(async () => {
        result.resolve(
          batchResult(['ses_0'], () => ({ associatedPr: { reviewDecisionPending: false } }))
        );
      });
      await settle();

      expect(onPrChanged).not.toHaveBeenCalled();
      await advanceFakeTimers(PR_LINK_REFRESH_COALESCE_MS - 1);
      expect(onPrChanged).not.toHaveBeenCalled();
      await advanceFakeTimers(1);
      expect(onPrChanged).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not schedule a refresh when no result has an associated PR', async () => {
    jest.useFakeTimers();
    try {
      mockListSessions.mockResolvedValue({ cliSessions: [prSession('ses_0')] });
      const result = Promise.withResolvers<BatchResult>();
      mockRefreshAssociatedPullRequests.mockImplementation(() => result.promise);
      const { listInput, searchInput } = inputs();
      const onPrChanged = jest.fn();
      function Probe() {
        useStandaloneSessions({
          listInput,
          searchInput,
          isSearchActive: false,
          onPrChanged,
          userId: 'user-1',
        });
        return null;
      }

      await act(async () => {
        root.render(
          createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))
        );
      });
      await settleUntil(
        () => mockRefreshAssociatedPullRequests.mock.calls.length === 1,
        'verification batch did not start'
      );
      await act(async () => {
        result.resolve(batchResult(['ses_0']));
      });
      await settle();
      await advanceFakeTimers(PR_LINK_REFRESH_COALESCE_MS * 2);

      expect(mockRefreshAssociatedPullRequests).toHaveBeenCalledTimes(1);
      expect(onPrChanged).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps partial errors and retries while still coalescing refresh notifications', async () => {
    jest.useFakeTimers();
    try {
      const sessions = Array.from({ length: 25 }, (_, index) => prSession(`ses_${index}`));
      mockListSessions.mockResolvedValue({ cliSessions: sessions });
      const batches = [Promise.withResolvers<BatchResult>(), Promise.withResolvers<BatchResult>()];
      let batchIndex = 0;
      mockRefreshAssociatedPullRequests.mockImplementation(() => batches[batchIndex++].promise);
      const { listInput, searchInput } = inputs();
      const onPrChanged = jest.fn();
      function Probe() {
        useStandaloneSessions({
          listInput,
          searchInput,
          isSearchActive: false,
          onPrChanged,
          userId: 'user-1',
        });
        return null;
      }

      await act(async () => {
        root.render(
          createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))
        );
      });
      await settleUntil(
        () => mockRefreshAssociatedPullRequests.mock.calls.length === 1,
        'first verification batch did not start'
      );
      await act(async () => {
        batches[0].resolve(
          batchResult(requestedSessionIds(0), sessionId => {
            if (sessionId === 'ses_0') return { associatedPr: { reviewDecisionPending: false } };
            if (sessionId === 'ses_1') {
              return {
                error: { code: 'SERVICE_UNAVAILABLE', message: 'Temporarily unavailable' },
              };
            }
            if (sessionId === 'ses_2') {
              return { error: { code: 'BAD_REQUEST', message: 'Rejected' } };
            }
            return {};
          })
        );
      });
      await settleUntil(
        () => mockRefreshAssociatedPullRequests.mock.calls.length === 2,
        'retryable failure was not retried in the next batch'
      );
      expect(requestedSessionIds(1)).toEqual([
        'ses_1',
        'ses_20',
        'ses_21',
        'ses_22',
        'ses_23',
        'ses_24',
      ]);
      await act(async () => {
        batches[1].resolve(batchResult(requestedSessionIds(1)));
      });
      await settle();

      expect(onPrChanged).not.toHaveBeenCalled();
      await advanceFakeTimers(PR_LINK_REFRESH_COALESCE_MS - 1);
      expect(onPrChanged).not.toHaveBeenCalled();
      await advanceFakeTimers(1);
      expect(onPrChanged).toHaveBeenCalledTimes(1);
      expect(mockRefreshAssociatedPullRequests).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps processing a long queue and refreshes once after the queue drains', async () => {
    jest.useFakeTimers();
    try {
      const sessions = Array.from({ length: 45 }, (_, index) => prSession(`ses_${index}`));
      mockListSessions.mockResolvedValue({ cliSessions: sessions });
      const batches = [
        Promise.withResolvers<BatchResult>(),
        Promise.withResolvers<BatchResult>(),
        Promise.withResolvers<BatchResult>(),
      ];
      let batchIndex = 0;
      mockRefreshAssociatedPullRequests.mockImplementation(() => batches[batchIndex++].promise);
      const { listInput, searchInput } = inputs();
      const onPrChanged = jest.fn();
      function Probe() {
        useStandaloneSessions({
          listInput,
          searchInput,
          isSearchActive: false,
          onPrChanged,
          userId: 'user-1',
        });
        return null;
      }
      const resolveBatch = async (index: number) => {
        await act(async () => {
          batches[index].resolve(
            batchResult(requestedSessionIds(index), (_sessionId, itemIndex) =>
              itemIndex === 0 ? { associatedPr: { reviewDecisionPending: false } } : {}
            )
          );
        });
      };

      await act(async () => {
        root.render(
          createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))
        );
      });
      await settleUntil(
        () => mockRefreshAssociatedPullRequests.mock.calls.length === 1,
        'first verification batch did not start'
      );
      await resolveBatch(0);
      await settleUntil(
        () => mockRefreshAssociatedPullRequests.mock.calls.length === 2,
        'second verification batch did not start'
      );
      await advanceFakeTimers(PR_LINK_REFRESH_COALESCE_MS - 1);
      await resolveBatch(1);
      await settleUntil(
        () => mockRefreshAssociatedPullRequests.mock.calls.length === 3,
        'third verification batch did not start'
      );

      expect(onPrChanged).not.toHaveBeenCalled();
      await advanceFakeTimers(1);
      expect(onPrChanged).not.toHaveBeenCalled();

      await resolveBatch(2);
      await settle();
      expect(onPrChanged).not.toHaveBeenCalled();
      await advanceFakeTimers(PR_LINK_REFRESH_COALESCE_MS - 1);
      expect(onPrChanged).not.toHaveBeenCalled();
      await advanceFakeTimers(1);
      expect(onPrChanged).toHaveBeenCalledTimes(1);
      expect(mockRefreshAssociatedPullRequests).toHaveBeenCalledTimes(3);
      expect([0, 1, 2].flatMap(requestedSessionIds)).toHaveLength(45);
    } finally {
      jest.useRealTimers();
    }
  });

  it('flushes against the original scope on scope changes and ignores stale scope results', async () => {
    jest.useFakeTimers();
    try {
      mockListSessions.mockImplementation(async (input: { gitUrl?: string[] }) => {
        const scope = (input.gitUrl?.[0] ?? 'https://github.com/acme/a').split('/').pop() ?? 'a';
        return { cliSessions: [prSession(`ses_${scope}`)] };
      });
      const batches = [
        Promise.withResolvers<BatchResult>(),
        Promise.withResolvers<BatchResult>(),
        Promise.withResolvers<BatchResult>(),
      ];
      let batchIndex = 0;
      mockRefreshAssociatedPullRequests.mockImplementation(() => {
        const batch = batches[batchIndex++];
        return batch ? batch.promise : new Promise(() => {});
      });
      const callbacks = {
        a: jest.fn(),
        b: jest.fn(),
        c: jest.fn(),
      };
      function Probe({ scope }: { scope: 'a' | 'b' | 'c' }) {
        const { listInput, searchInput } = inputs(scope);
        useStandaloneSessions({
          listInput,
          searchInput,
          isSearchActive: false,
          onPrChanged: callbacks[scope],
          userId: `user-${scope}`,
        });
        return null;
      }
      const renderScope = async (scope: 'a' | 'b' | 'c') => {
        await act(async () => {
          root.render(
            createElement(
              QueryClientProvider,
              { client: queryClient },
              createElement(Probe, { scope })
            )
          );
        });
      };

      await renderScope('a');
      await settleUntil(
        () => mockRefreshAssociatedPullRequests.mock.calls.length === 1,
        'scope a batch did not start'
      );
      await renderScope('b');
      await settle();
      await act(async () => {
        batches[0].resolve(
          batchResult(requestedSessionIds(0), () => ({
            associatedPr: { reviewDecisionPending: false },
          }))
        );
      });
      await settleUntil(
        () => mockRefreshAssociatedPullRequests.mock.calls.length === 2,
        'scope b batch did not start'
      );
      await advanceFakeTimers(PR_LINK_REFRESH_COALESCE_MS);
      expect(callbacks.a).toHaveBeenCalledTimes(1);
      expect(callbacks.b).not.toHaveBeenCalled();

      await act(async () => {
        batches[1].resolve(
          batchResult(requestedSessionIds(1), () => ({
            associatedPr: { reviewDecisionPending: false },
          }))
        );
      });
      await settle();
      expect(callbacks.b).not.toHaveBeenCalled();

      await renderScope('c');
      await settle();
      expect(callbacks.b).toHaveBeenCalledTimes(1);
      expect(callbacks.c).not.toHaveBeenCalled();
      await advanceFakeTimers(PR_LINK_REFRESH_COALESCE_MS);
      expect(callbacks.b).toHaveBeenCalledTimes(1);
      expect(callbacks.c).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('flushes a pending refresh when the hook unmounts', async () => {
    jest.useFakeTimers();
    try {
      mockListSessions.mockResolvedValue({ cliSessions: [prSession('ses_0')] });
      const result = Promise.withResolvers<BatchResult>();
      mockRefreshAssociatedPullRequests.mockImplementation(() => result.promise);
      const { listInput, searchInput } = inputs();
      const onPrChanged = jest.fn();
      function Hook() {
        useStandaloneSessions({
          listInput,
          searchInput,
          isSearchActive: false,
          onPrChanged,
          userId: 'user-1',
        });
        return null;
      }
      function Frame({ visible }: { visible: boolean }) {
        return visible ? createElement(Hook) : null;
      }
      const renderFrame = async (visible: boolean) => {
        await act(async () => {
          root.render(
            createElement(
              QueryClientProvider,
              { client: queryClient },
              createElement(Frame, { visible })
            )
          );
        });
      };

      await renderFrame(true);
      await settleUntil(
        () => mockRefreshAssociatedPullRequests.mock.calls.length === 1,
        'verification batch did not start'
      );
      await act(async () => {
        result.resolve(
          batchResult(['ses_0'], () => ({ associatedPr: { reviewDecisionPending: false } }))
        );
      });
      await settle();
      expect(onPrChanged).not.toHaveBeenCalled();

      await renderFrame(false);
      expect(onPrChanged).toHaveBeenCalledTimes(1);
      await advanceFakeTimers(PR_LINK_REFRESH_COALESCE_MS);
      expect(onPrChanged).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
