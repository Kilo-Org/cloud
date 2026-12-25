/* eslint-disable id-length, import/first, jest/max-expects, jest/no-hooks, jest/no-untyped-mock-factory, max-lines, vitest/no-hooks, vitest/prefer-called-times, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title -- module-state mocks drive the provider and websocket connection and each case asserts the request, subscription, and timer sequence together */
// @vitest-environment jsdom

import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeSessionsRefetchInterval, AgentsSessionList } from './agents-session-list';

type SessionEventListener = (data: unknown) => void;

const h = vi.hoisted(() => {
  const sessionListeners = new Map<string, Set<SessionEventListener>>();
  const connectionListeners = new Set<(connected: boolean) => void>();
  const state = {
    activeSessions: vi.fn((_input?: unknown): Promise<unknown> =>
      Promise.resolve({ sessions: [] as unknown[] })
    ),
    connected: true,
    history: vi.fn((): Promise<unknown> => Promise.resolve({ cliSessions: [] })),
    isActive: true,
    organizationId: null as string | null,
    search: vi.fn((): Promise<unknown> => Promise.resolve({ results: [] })),
    subscribed: [] as string[],
    token: 'token-a',
    unsubscribed: [] as string[],
  };
  const trpcClient = {
    activeSessions: {
      list: {
        query: (input: unknown) => state.activeSessions(input),
      },
    },
    cliSessionsV2: {
      list: { query: () => state.history() },
      search: { query: () => state.search() },
    },
  };
  const userWebConnection = {
    isConnected: () => state.connected,
    onConnectionChange: (listener: (connected: boolean) => void) => {
      connectionListeners.add(listener);
      return () => {
        connectionListeners.delete(listener);
      };
    },
    onSessionEvent: (event: string, listener: SessionEventListener) => {
      let listeners = sessionListeners.get(event);
      if (listeners === undefined) {
        listeners = new Set();
        sessionListeners.set(event, listeners);
      }
      listeners.add(listener);
      state.subscribed.push(event);
      return () => {
        listeners.delete(listener);
        state.unsubscribed.push(event);
      };
    },
  };
  return { connectionListeners, sessionListeners, state, trpcClient, userWebConnection };
});

vi.mock('./agents-provider', () => ({
  useExtensionAgents: () => ({
    isActive: h.state.isActive,
    manager: {},
    organizationId: h.state.organizationId,
    store: {},
    token: h.state.token,
    trpcClient: h.trpcClient,
    userWebConnection: h.userWebConnection,
  }),
}));

const noop = (): void => {};

const createQueryClient = (): QueryClient =>
  new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });

const renderList = (queryClient: QueryClient) =>
  render(
    <QueryClientProvider client={queryClient}>
      <AgentsSessionList onNewSession={noop} onOpenSession={noop} />
    </QueryClientProvider>
  );

const flush = async (ms = 0): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

const sessionListenerCount = (): number => {
  let count = 0;
  for (const listeners of h.sessionListeners.values()) {
    count += listeners.size;
  }
  return count;
};

const emitSessionEvent = (event: string, data: unknown): void => {
  act(() => {
    for (const listener of h.sessionListeners.get(event) ?? []) {
      listener(data);
    }
  });
};

const emitSessionEvents = async (
  events: readonly (readonly [string, unknown])[]
): Promise<void> => {
  act(() => {
    for (const [event, data] of events) {
      for (const listener of h.sessionListeners.get(event) ?? []) {
        listener(data);
      }
    }
  });
  await flush(250);
  await flush();
};

const notifyConnection = (connected: boolean): void => {
  act(() => {
    for (const listener of h.connectionListeners) {
      listener(connected);
    }
  });
};

const flushMicrotaskTurns = async (turns = 10): Promise<void> => {
  for (let index = 0; index < turns; index += 1) {
    // eslint-disable-next-line no-await-in-loop -- each turn advances one link in the fetch promise chain
    await Promise.resolve();
  }
};

const shownSession = {
  connectionId: 'cloud-agent',
  id: 'shown-1',
  status: 'running',
  title: 'Shown session',
};

const rootSessionEvent = (overrides: Record<string, unknown> = {}) => ({
  session: {
    organizationId: null,
    parentSessionId: null,
    sessionId: 'ses-root',
    ...overrides,
  },
});

describe('AgentsSessionList polling and event handling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.connectionListeners.clear();
    h.sessionListeners.clear();
    h.state.activeSessions.mockReset();
    h.state.activeSessions.mockResolvedValue({ sessions: [] });
    h.state.connected = true;
    h.state.history.mockReset();
    h.state.history.mockResolvedValue({ cliSessions: [] });
    h.state.isActive = true;
    h.state.organizationId = null;
    h.state.search.mockReset();
    h.state.search.mockResolvedValue({ results: [] });
    h.state.subscribed.length = 0;
    h.state.token = 'token-a';
    h.state.unsubscribed.length = 0;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('stays quiet while hidden in Browser mode and resumes when activated', async () => {
    h.state.isActive = false;
    h.state.connected = false;
    const queryClient = createQueryClient();
    const { container, rerender } = renderList(queryClient);
    await flush();

    expect(h.state.activeSessions).not.toHaveBeenCalled();
    expect(h.state.history).not.toHaveBeenCalled();
    expect(h.state.search).not.toHaveBeenCalled();
    expect(sessionListenerCount()).toBe(0);
    expect(h.connectionListeners.size).toBe(0);
    expect(container.querySelector('[data-offline-grace-due-at]')).toBeNull();

    await flush(10_000);
    expect(h.state.activeSessions).not.toHaveBeenCalled();

    h.state.isActive = true;
    rerender(
      <QueryClientProvider client={queryClient}>
        <AgentsSessionList onNewSession={noop} onOpenSession={noop} />
      </QueryClientProvider>
    );
    await flush();

    expect(h.state.activeSessions).toHaveBeenCalledOnce();
    expect(h.state.history).toHaveBeenCalledOnce();
    expect(sessionListenerCount()).toBe(4);
    expect(h.connectionListeners.size).toBe(1);
    expect(container.querySelector('[data-offline-grace-due-at]')).not.toBeNull();

    await flush(5000);
    expect(container.textContent).toContain('Offline');
  });

  it('stops polling, unsubscribes, and clears timers when deactivated again', async () => {
    h.state.connected = false;
    const queryClient = createQueryClient();
    const { container, rerender } = renderList(queryClient);
    await flush(5000);

    expect(h.state.activeSessions).toHaveBeenCalledOnce();
    expect(sessionListenerCount()).toBe(4);
    expect(container.textContent).toContain('Offline');
    expect(container.querySelector('[data-offline-grace-due-at]')).not.toBeNull();

    h.state.isActive = false;
    rerender(
      <QueryClientProvider client={queryClient}>
        <AgentsSessionList onNewSession={noop} onOpenSession={noop} />
      </QueryClientProvider>
    );
    await flush();

    expect(sessionListenerCount()).toBe(0);
    expect(h.connectionListeners.size).toBe(0);
    expect(h.state.unsubscribed).toHaveLength(4);
    expect(container.querySelector('[data-offline-grace-due-at]')).toBeNull();
    expect(container.textContent).not.toContain('Offline');

    const callsWhileHidden = h.state.activeSessions.mock.calls.length;
    await flush(40_000);
    expect(h.state.activeSessions).toHaveBeenCalledTimes(callsWhileHidden);

    h.state.isActive = true;
    rerender(
      <QueryClientProvider client={queryClient}>
        <AgentsSessionList onNewSession={noop} onOpenSession={noop} />
      </QueryClientProvider>
    );
    await flush();

    expect(h.state.activeSessions).toHaveBeenCalledTimes(callsWhileHidden + 1);
    expect(sessionListenerCount()).toBe(4);
    expect(h.connectionListeners.size).toBe(1);
    expect(container.querySelector('[data-offline-grace-due-at]')).not.toBeNull();
  });

  it('polls only for nullish healthy states, errors, and disconnected sockets', () => {
    expect(activeSessionsRefetchInterval({ connected: true, error: null, isActive: true })).toBe(
      false
    );
    expect(
      activeSessionsRefetchInterval({ connected: true, error: undefined, isActive: true })
    ).toBe(false);
    expect(
      activeSessionsRefetchInterval({
        connected: true,
        error: { data: { httpStatus: 503 } },
        isActive: true,
      })
    ).toBe(30_000);
    expect(activeSessionsRefetchInterval({ connected: false, error: null, isActive: true })).toBe(
      10_000
    );
    expect(
      activeSessionsRefetchInterval({
        connected: false,
        error: { data: { httpStatus: 503 } },
        isActive: true,
      })
    ).toBe(10_000);
  });

  it('does not poll periodically while connected and healthy', async () => {
    const queryClient = createQueryClient();
    renderList(queryClient);
    await flush();

    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    await flush(120_000);
    expect(h.state.activeSessions).toHaveBeenCalledOnce();
  });

  it('reconciles once when the websocket drops and reconnects', async () => {
    const queryClient = createQueryClient();
    renderList(queryClient);
    await flush();

    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    act(() => {
      for (const listener of h.connectionListeners) {
        listener(false);
      }
    });
    await flush();
    act(() => {
      for (const listener of h.connectionListeners) {
        listener(true);
      }
    });
    await flush();

    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);

    await flush(60_000);
    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);
  });

  it('reconciles only after a drop and stays quiet on duplicate connected notifications', async () => {
    const queryClient = createQueryClient();
    renderList(queryClient);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    notifyConnection(true);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    notifyConnection(false);
    await flush();
    notifyConnection(true);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);

    notifyConnection(true);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);

    notifyConnection(false);
    await flush();
    notifyConnection(true);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledTimes(3);
  });

  it('reconciles on reconnect after a connection that began disconnected', async () => {
    h.state.connected = false;
    const queryClient = createQueryClient();
    renderList(queryClient);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    notifyConnection(false);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    notifyConnection(true);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    notifyConnection(false);
    notifyConnection(false);
    await flush();
    notifyConnection(true);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);

    notifyConnection(false);
    await flush();
    notifyConnection(true);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledTimes(3);
  });

  it('ignores reconnects while the active query is in a terminal auth error', async () => {
    h.state.activeSessions.mockRejectedValue({ data: { httpStatus: 401 } });
    const queryClient = createQueryClient();
    renderList(queryClient);
    await flush();
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    notifyConnection(false);
    await flush();
    notifyConnection(true);
    await flush();

    expect(h.state.activeSessions).toHaveBeenCalledOnce();
  });

  it('drains one trailing refresh when reconnecting during an in-flight fetch', async () => {
    h.state.activeSessions.mockResolvedValueOnce({ sessions: [shownSession] });
    let resolvePending: (value: unknown) => void = () => {};
    // eslint-disable-next-line promise/avoid-new -- controlled fixture for pending resolution
    const pendingPromise = new Promise<unknown>(resolve => {
      resolvePending = resolve;
    });
    h.state.activeSessions.mockReturnValueOnce(pendingPromise);

    const queryClient = createQueryClient();
    renderList(queryClient);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    await emitSessionEvents([['session.updated', rootSessionEvent()]]);
    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);

    notifyConnection(false);
    await flush();
    notifyConnection(true);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolvePending({ sessions: [] });
      await vi.advanceTimersByTimeAsync(0);
    });
    await flush();

    expect(h.state.activeSessions).toHaveBeenCalledTimes(3);

    await flush(60_000);
    expect(h.state.activeSessions).toHaveBeenCalledTimes(3);
  });

  it('folds a reconnect inside a pending invalidation window into one refresh', async () => {
    const queryClient = createQueryClient();
    renderList(queryClient);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    emitSessionEvent('session.updated', rootSessionEvent());
    notifyConnection(false);
    notifyConnection(true);
    await flush(250);
    await flush();

    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);

    await flush(60_000);
    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);
  });

  it('reflects connection changes that happened while hidden once activated', async () => {
    h.state.isActive = false;
    h.state.connected = true;
    const queryClient = createQueryClient();
    const { container, rerender } = renderList(queryClient);
    await flush();
    expect(container.querySelector('[data-offline-grace-due-at]')).toBeNull();

    h.state.connected = false;
    h.state.isActive = true;
    rerender(
      <QueryClientProvider client={queryClient}>
        <AgentsSessionList onNewSession={noop} onOpenSession={noop} />
      </QueryClientProvider>
    );
    await flush();

    expect(container.querySelector('[data-offline-grace-due-at]')).not.toBeNull();
    await flush(5000);
    expect(container.textContent).toContain('Offline');
  });

  it('reconciles the query for the latest organization and token after they change', async () => {
    const queryClient = createQueryClient();
    const { rerender } = renderList(queryClient);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    h.state.organizationId = 'org-b';
    rerender(
      <QueryClientProvider client={queryClient}>
        <AgentsSessionList onNewSession={noop} onOpenSession={noop} />
      </QueryClientProvider>
    );
    await flush();
    const callsAfterOrganizationSwitch = h.state.activeSessions.mock.calls.length;
    expect(h.state.activeSessions).toHaveBeenLastCalledWith({
      includeCloudAgentSessions: true,
      organizationId: 'org-b',
    });

    notifyConnection(false);
    await flush();
    notifyConnection(true);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledTimes(callsAfterOrganizationSwitch + 1);

    h.state.token = 'token-b';
    rerender(
      <QueryClientProvider client={queryClient}>
        <AgentsSessionList onNewSession={noop} onOpenSession={noop} />
      </QueryClientProvider>
    );
    await flush();
    const callsAfterTokenSwitch = h.state.activeSessions.mock.calls.length;
    expect(h.state.activeSessions).toHaveBeenLastCalledWith({
      includeCloudAgentSessions: true,
      organizationId: 'org-b',
    });

    notifyConnection(false);
    await flush();
    notifyConnection(true);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledTimes(callsAfterTokenSwitch + 1);
  });

  it('does not double-refresh when reconnecting as a trailing refresh settles', async () => {
    h.state.activeSessions.mockResolvedValueOnce({ sessions: [shownSession] });
    let resolvePending: (value: unknown) => void = () => {};
    // eslint-disable-next-line promise/avoid-new -- controlled fixture for pending resolution
    const pendingPromise = new Promise<unknown>(resolve => {
      resolvePending = resolve;
    });
    h.state.activeSessions.mockReturnValueOnce(pendingPromise);

    const queryClient = createQueryClient();
    renderList(queryClient);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    await emitSessionEvents([['session.updated', rootSessionEvent()]]);
    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);

    notifyConnection(false);
    await flush();
    notifyConnection(true);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolvePending({ sessions: [] });
      await flushMicrotaskTurns();
      for (const listener of h.connectionListeners) {
        listener(false);
      }
      for (const listener of h.connectionListeners) {
        listener(true);
      }
    });
    await flush();

    expect(h.state.activeSessions).toHaveBeenCalledTimes(3);
  });

  it('ignores a reconnect that arrives before a terminal auth error finishes rendering', async () => {
    let rejectPending: (reason?: unknown) => void = () => {};
    // eslint-disable-next-line promise/avoid-new -- controlled fixture for pending rejection
    const pendingPromise = new Promise<unknown>((_resolve, reject) => {
      rejectPending = reject;
    });
    h.state.activeSessions.mockReturnValueOnce(pendingPromise);

    const queryClient = createQueryClient();
    renderList(queryClient);
    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    await act(async () => {
      rejectPending({ data: { httpStatus: 401 } });
      await flushMicrotaskTurns();
      for (const listener of h.connectionListeners) {
        listener(false);
      }
      for (const listener of h.connectionListeners) {
        listener(true);
      }
    });
    await flush();

    expect(h.state.activeSessions).toHaveBeenCalledOnce();
  });

  it('stops polling and websocket invalidations on terminal auth errors', async () => {
    h.state.organizationId = null;
    h.state.activeSessions.mockRejectedValue({
      data: { code: 'UNAUTHORIZED', httpStatus: 401 },
    });
    const queryClient = createQueryClient();
    renderList(queryClient);
    await flush();
    await flush();

    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    await emitSessionEvents([['session.updated', rootSessionEvent()]]);
    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    await flush(60_000);
    expect(h.state.activeSessions).toHaveBeenCalledOnce();
  });

  it('keeps polling after retryable errors', async () => {
    h.state.activeSessions.mockRejectedValue({ data: { httpStatus: 503 } });
    const queryClient = createQueryClient();
    renderList(queryClient);
    await flush();
    await flush();

    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    await flush(30_000);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);
  });

  it('skips retries and reconnect refetches after a terminal auth error with default retries enabled', async () => {
    h.state.activeSessions.mockRejectedValue({ data: { httpStatus: 401 } });
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { gcTime: Infinity, refetchOnReconnect: true, retry: 2, retryDelay: 0 },
      },
    });
    renderList(queryClient);
    await flush();
    await flush();
    await flush();

    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await flush();
    await flush();
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledOnce();
  });

  it('still retries transient errors when default retries are enabled', async () => {
    h.state.activeSessions.mockRejectedValue({ data: { httpStatus: 503 } });
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { gcTime: Infinity, retry: 2, retryDelay: 10 },
      },
    });
    renderList(queryClient);
    for (let index = 0; index < 4; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- each retry delay settles before the next timer window
      await flush(100);
    }

    expect(h.state.activeSessions).toHaveBeenCalledTimes(3);
  });

  it('scopes websocket events and coalesces matching bursts into one refresh', async () => {
    h.state.organizationId = 'Org-1';
    h.state.activeSessions.mockResolvedValue({ sessions: [shownSession] });
    const queryClient = createQueryClient();
    renderList(queryClient);
    await flush();

    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    await emitSessionEvents([
      [
        'session.created',
        {
          session: {
            organizationId: 'org-1',
            parentSessionId: 'shown-1',
            sessionId: 'ses-child',
          },
        },
      ],
    ]);
    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    await emitSessionEvents([
      [
        'session.updated',
        { session: { organizationId: 'org-other', parentSessionId: null, sessionId: 'ses-x' } },
      ],
      ['session.status.updated', { sessionId: 'ses-hidden', status: 'running' }],
    ]);
    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    await emitSessionEvents([
      [
        'session.created',
        { session: { organizationId: 'ORG-1', parentSessionId: null, sessionId: 'ses-a' } },
      ],
      [
        'session.updated',
        { session: { organizationId: 'org-1', parentSessionId: null, sessionId: 'ses-b' } },
      ],
      ['session.status.updated', { sessionId: 'shown-1', status: 'idle' }],
    ]);
    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);

    await emitSessionEvents([
      [
        'session.deleted',
        { organizationId: 'org-other', parentSessionId: null, sessionId: 'ses-c' },
      ],
    ]);
    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);

    await emitSessionEvents([
      ['session.deleted', { organizationId: 'org-1', parentSessionId: null, sessionId: 'ses-c' }],
    ]);
    expect(h.state.activeSessions).toHaveBeenCalledTimes(3);
  });

  it('reuses cached history on Back-navigation remount within staleTime', async () => {
    const queryClient = createQueryClient();
    const first = renderList(queryClient);
    await flush();
    expect(h.state.history).toHaveBeenCalledOnce();

    first.unmount();
    await flush(10_000);

    renderList(queryClient);
    await flush();
    expect(h.state.history).toHaveBeenCalledOnce();
  });

  it('caps retained history pages and stops offering Load more at the page bound', async () => {
    let page = 0;
    h.state.history.mockImplementation(() => {
      page += 1;
      return Promise.resolve({
        cliSessions: [
          {
            session_id: `ses-history-${page}`,
            title: `Session ${page}`,
            updated_at: '2026-07-30T12:00:00.000Z',
          },
        ],
        nextCursor: `cursor-${page}`,
      });
    });
    const queryClient = createQueryClient();
    const { getByText, queryByText } = renderList(queryClient);
    await flush();
    expect(h.state.history).toHaveBeenCalledOnce();
    expect(getByText('Session 1')).not.toBeNull();

    for (let index = 0; index < 4; index += 1) {
      fireEvent.click(getByText('Load more'));
      // eslint-disable-next-line no-await-in-loop -- each page settles before the next Load more click
      await flush();
    }

    expect(h.state.history).toHaveBeenCalledTimes(5);
    expect(queryByText('Load more')).toBeNull();
    expect(getByText('Session 1')).not.toBeNull();
  });

  it('never overlaps in-flight fetches and drains one trailing refresh', async () => {
    h.state.activeSessions.mockResolvedValueOnce({ sessions: [shownSession] });
    let resolvePending: (value: unknown) => void = () => {};
    // eslint-disable-next-line promise/avoid-new -- controlled fixture for pending resolution
    const pendingPromise = new Promise<unknown>(resolve => {
      resolvePending = resolve;
    });
    h.state.activeSessions.mockReturnValueOnce(pendingPromise);

    const queryClient = createQueryClient();
    renderList(queryClient);
    await flush();
    expect(h.state.activeSessions).toHaveBeenCalledOnce();

    await emitSessionEvents([['session.updated', rootSessionEvent()]]);
    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);

    await emitSessionEvents([['session.updated', rootSessionEvent({ sessionId: 'ses-root-2' })]]);
    expect(h.state.activeSessions).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolvePending({ sessions: [] });
      await vi.advanceTimersByTimeAsync(0);
    });
    await flush();

    expect(h.state.activeSessions).toHaveBeenCalledTimes(3);
  });
});
