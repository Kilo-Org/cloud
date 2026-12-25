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
  PR_LINK_RETRY_COOLDOWN_MS,
  PR_LINK_VERIFICATION_BATCH_LIMIT,
  recordPrLinkVerificationAttempt,
  releasePrLinkVerificationForRetry,
  resumeDeferredPrLinkVerifications,
  resumeExpiredPrLinkVerifications,
  shouldRetryPrLinkVerification,
  useStandaloneSessions,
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
  const idle = {
    status: 'idle',
    updated_at: new Date(now).toISOString(),
    latest_run_status: 'completed',
  };
  it('reconciles idle standalone titles every 30 seconds but does not poll an empty list', () => {
    expect(getStandaloneSessionRefetchInterval([idle])).toBe(30_000);
    expect(getStandaloneSessionRefetchInterval([])).toBe(false);
  });
  it.each(['busy', 'retry'])('reconciles stale %s rows at the same interval', status => {
    expect(getStandaloneSessionRefetchInterval([{ ...idle, status }])).toBe(30_000);
  });
  it.each(['queued', 'accepted'])(
    'polls a %s run without treating a cloud-agent ID as activity',
    latest_run_status => {
      expect(getStandaloneSessionRefetchInterval([{ ...idle, latest_run_status }])).toBe(30_000);
    }
  );
  it('polls pending PR information quickly', () => {
    expect(
      getStandaloneSessionRefetchInterval([
        { ...idle, associatedPr: { reviewDecisionPending: true } },
      ])
    ).toBe(5_000);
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
    const attempts = new Map<string, string>();
    for (let index = 0; index <= PR_LINK_ATTEMPT_HISTORY_LIMIT; index++)
      recordPrLinkVerificationAttempt(attempts, `ses_${index}`, 'old');
    expect(attempts.size).toBe(PR_LINK_ATTEMPT_HISTORY_LIMIT);
    expect(attempts.has('ses_0')).toBe(false);
    recordPrLinkVerificationAttempt(attempts, 'ses_1', 'new');
    expect(attempts.get('ses_1')).toBe('new');
    expect(
      nextPrLinkVerification([{ session_id: 'ses_1', prLinkVerificationKey: 'new' }], attempts)
    ).toBeUndefined();
    expect(
      nextPrLinkVerification([{ session_id: 'ses_1', prLinkVerificationKey: 'changed' }], attempts)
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
    const attempted = new Map([['ses_1', 'key_1']]);
    const retried = new Map<string, string>();
    const deferred = new Map<string, string>();
    const sessions = [{ session_id: 'ses_1', prLinkVerificationKey: 'key_1' }];

    expect(releasePrLinkVerificationForRetry(attempted, retried, deferred, 'ses_1')).toBe(true);
    expect(nextPrLinkVerificationBatch(sessions, attempted)).toEqual([
      { session_id: 'ses_1', prLinkVerificationKey: 'key_1' },
    ]);

    recordPrLinkVerificationAttempt(attempted, 'ses_1', 'key_1');
    expect(releasePrLinkVerificationForRetry(attempted, retried, deferred, 'ses_1')).toBe(false);
    expect(attempted.get('ses_1')).toBe('key_1');
    expect(deferred.get('ses_1')).toBe('key_1');
    expect(nextPrLinkVerificationBatch(sessions, attempted)).toEqual([]);

    resumeDeferredPrLinkVerifications(attempted, retried, deferred);
    expect(attempted.has('ses_1')).toBe(false);
    expect(retried.has('ses_1')).toBe(false);
    expect(nextPrLinkVerificationBatch(sessions, attempted)).toEqual([
      { session_id: 'ses_1', prLinkVerificationKey: 'key_1' },
    ]);
  });
  it('defers a throttled verification until its cooldown elapses', () => {
    const attempted = new Map([['ses_1', 'key_1']]);
    const retried = new Map([['ses_1', 'key_1']]);
    const deferred = new Map<string, string>();
    const cooldowns = new Map<string, number>();
    const sessions = [{ session_id: 'ses_1', prLinkVerificationKey: 'key_1' }];
    const now = 1_000;

    expect(deferPrLinkVerificationForCooldown(attempted, deferred, cooldowns, 'ses_1', now)).toBe(
      true
    );
    expect(deferred.get('ses_1')).toBe('key_1');
    expect(cooldowns.get('ses_1')).toBe(now + PR_LINK_RETRY_COOLDOWN_MS);
    expect(nextPrLinkVerificationBatch(sessions, attempted)).toEqual([]);

    resumeDeferredPrLinkVerifications(
      attempted,
      retried,
      deferred,
      cooldowns,
      now + PR_LINK_RETRY_COOLDOWN_MS - 1
    );
    resumeExpiredPrLinkVerifications(
      attempted,
      retried,
      deferred,
      cooldowns,
      now + PR_LINK_RETRY_COOLDOWN_MS - 1
    );
    expect(nextPrLinkVerificationBatch(sessions, attempted)).toEqual([]);

    resumeExpiredPrLinkVerifications(
      attempted,
      retried,
      deferred,
      cooldowns,
      now + PR_LINK_RETRY_COOLDOWN_MS
    );
    expect(deferred.size).toBe(0);
    expect(cooldowns.size).toBe(0);
    expect(retried.size).toBe(0);
    expect(nextPrLinkVerificationBatch(sessions, attempted)).toEqual([
      { session_id: 'ses_1', prLinkVerificationKey: 'key_1' },
    ]);
  });
  it('collects up to the bounded batch size of unverified sessions, skipping attempted keys', () => {
    const sessions = Array.from({ length: 25 }, (_, index) => ({
      session_id: `ses_${index}`,
      prLinkVerificationKey: `key_${index}`,
    }));
    const attempted = new Map([
      ['ses_0', 'key_0'],
      ['ses_2', 'key_2'],
    ]);

    const batch = nextPrLinkVerificationBatch(sessions, attempted);

    expect(PR_LINK_VERIFICATION_BATCH_LIMIT).toBe(20);
    expect(batch).toHaveLength(20);
    expect(batch.map(candidate => candidate.session_id)).toEqual(
      sessions
        .slice(1, 22)
        .filter(session => session.session_id !== 'ses_2')
        .map(session => session.session_id)
    );
    expect(nextPrLinkVerificationBatch(sessions, attempted, 1)).toEqual([
      { session_id: 'ses_1', prLinkVerificationKey: 'key_1' },
    ]);
    expect(nextPrLinkVerificationBatch(sessions, attempted, 0)).toEqual([]);
  });
});

describe('useStandaloneSessions PR verification', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root;
  let queryClient: QueryClient;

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
});
