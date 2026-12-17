/* eslint-disable id-length, jest/no-hooks, jest/no-untyped-mock-factory, vitest/prefer-import-in-mock -- module-state mocks model the provider's live identity and socket */
// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render } from '@testing-library/react';
import { createElement as h } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExtensionAgentsProvider } from './agents-provider';
import { AgentsSessionList } from './agents-session-list';

type SessionListener = (payload: Record<string, unknown>) => void;
type ConnectionListener = (connected: boolean) => void;

type MockState = {
  connected: boolean;
  isActive: boolean;
  organizationId: string | null;
  token: string;
};

let mockState: MockState = {
  connected: false,
  isActive: true,
  organizationId: null,
  token: 'token-a',
};
let activeCalls = 0;
let historyCalls = 0;
let searchCalls = 0;
let activeSessionsHandler: () => Promise<unknown> = () => resolved({ sessions: [] });
let historyHandler: (input: { cursor?: string }) => Promise<unknown> = () =>
  resolved({ cliSessions: [], nextCursor: null });
let searchHandler: (input: { search_string: string }) => Promise<unknown> = () =>
  resolved({ results: [] });
const sessionListeners = new Map<string, Set<SessionListener>>();
const connectionListeners = new Set<ConnectionListener>();

function resolved<Value>(value: Value): Promise<Value> {
  return Promise.resolve(value);
}

function rejected(message: string): Promise<never> {
  return Promise.reject(new Error(message));
}

const userWebConnection = {
  isConnected: () => mockState.connected,
  onConnectionChange: (listener: ConnectionListener) => {
    connectionListeners.add(listener);
    return () => {
      connectionListeners.delete(listener);
    };
  },
  onSessionEvent: (event: string, listener: SessionListener) => {
    const existing = sessionListeners.get(event);
    const listeners = existing ?? new Set<SessionListener>();
    if (existing === undefined) {
      sessionListeners.set(event, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  retain: () => () => {},
};

const trpcClient = {
  activeSessions: {
    list: {
      query: () => {
        activeCalls += 1;
        return activeSessionsHandler();
      },
    },
  },
  cliSessionsV2: {
    list: {
      query: (input: { cursor?: string }) => {
        historyCalls += 1;
        return historyHandler(input);
      },
    },
    search: {
      query: (input: { search_string: string }) => {
        searchCalls += 1;
        return searchHandler(input);
      },
    },
  },
};

vi.mock('@kilocode/cloud-agent-sdk', () => ({
  createBrowserLifecycleHooks: () => ({}),
  createUserWebConnection: () => userWebConnection,
}));

vi.mock('@/src/shared/cloud-agent-config', () => ({
  getSessionIngestWsUrl: () => 'https://session-ingest.kilo.test',
}));

vi.mock('@/src/shared/extension-trpc-client', () => ({
  createExtensionTrpcClient: () => trpcClient,
}));

vi.mock('@/src/shared/extension-agent-session-manager', () => ({
  createExtensionAgentSessionManager: () => ({}),
}));

const noop = (): void => {};

const makeQueryClient = (): QueryClient =>
  new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } });

const listTree = (queryClient: QueryClient) =>
  h(
    QueryClientProvider,
    { client: queryClient },
    h(
      ExtensionAgentsProvider,
      {
        credential: {
          apiBaseUrl: 'https://app.kilo.test',
          identity: mockState.token,
          tokenFor: () => resolved('test-token'),
        },
        isActive: mockState.isActive,
        organizationId: mockState.organizationId,
      },
      h(AgentsSessionList, { onNewSession: noop, onOpenSession: noop })
    )
  );

const renderList = (queryClient: QueryClient) => render(listTree(queryClient));

const advance = async (ms: number): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

const sessionListenerCount = (): number =>
  [...sessionListeners.values()].reduce((total, listeners) => total + listeners.size, 0);

const dispatchSessionEvent = (event: string, payload: Record<string, unknown>): void => {
  for (const listener of sessionListeners.get(event) ?? []) {
    listener(payload);
  }
};

const activeSession = {
  connectionId: 'cloud-agent',
  id: 'ses-listed',
  status: 'running',
  title: 'Listed session',
};

const historyPage = (input: { cursor?: string }) => {
  const pageNumber = input.cursor === undefined ? 1 : Number(input.cursor);
  return resolved({
    cliSessions: [
      {
        session_id: `hist-${String(pageNumber)}`,
        title: `History page ${String(pageNumber)}`,
        updated_at: '2026-10-20T00:00:00.000Z',
      },
    ],
    nextCursor: String(pageNumber + 1),
  });
};

const loadMoreButton = (container: HTMLElement): HTMLButtonElement | undefined =>
  [...container.querySelectorAll('button')].find(button => button.textContent === 'Load more');

describe('AgentsSessionList query lifecycle', () => {
  beforeEach(() => {
    mockState = {
      connected: false,
      isActive: true,
      organizationId: 'org-a',
      token: 'token-a',
    };
    activeCalls = 0;
    historyCalls = 0;
    searchCalls = 0;
    activeSessionsHandler = () => resolved({ sessions: [activeSession] });
    historyHandler = historyPage;
    searchHandler = () => resolved({ results: [] });
    sessionListeners.clear();
    connectionListeners.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stays idle hidden, then activates queries, listeners, polling and grace timer', async () => {
    vi.useFakeTimers();
    mockState.isActive = false;
    mockState.connected = false;
    const queryClient = makeQueryClient();
    const { container, rerender } = renderList(queryClient);

    await advance(35_000);
    expect(activeCalls).toBe(0);
    expect(historyCalls).toBe(0);
    expect(searchCalls).toBe(0);
    expect(sessionListenerCount()).toBe(0);
    expect(container.textContent).not.toContain('Offline');

    mockState.isActive = true;
    rerender(listTree(queryClient));
    await advance(0);
    expect(activeCalls).toBe(1);
    expect(historyCalls).toBe(1);
    expect(sessionListenerCount()).toBe(4);

    await advance(4999);
    expect(container.textContent).not.toContain('Offline');
    await advance(1);
    expect(container.textContent).toContain('Offline');

    // Disconnected activeSessions.list polling resumes at 10s after activation.
    await advance(4999);
    expect(activeCalls).toBe(1);
    await advance(1);
    expect(activeCalls).toBe(2);

    const callsBeforeDeactivate = activeCalls;
    mockState.isActive = false;
    rerender(listTree(queryClient));
    await advance(0);
    expect(sessionListenerCount()).toBe(0);
    await advance(60_000);
    expect(activeCalls).toBe(callsBeforeDeactivate);
  });

  it('resumes connected polling only after the 30s interval once activated', async () => {
    vi.useFakeTimers();
    mockState.isActive = false;
    mockState.connected = true;
    const queryClient = makeQueryClient();
    const { rerender } = renderList(queryClient);

    await advance(35_000);
    expect(activeCalls).toBe(0);

    mockState.isActive = true;
    rerender(listTree(queryClient));
    await advance(0);
    expect(activeCalls).toBe(1);

    await advance(29_999);
    expect(activeCalls).toBe(1);
    await advance(1);
    expect(activeCalls).toBe(2);
  });

  it('gates cliSessionsV2.search while inactive and runs it on reactivation', async () => {
    vi.useFakeTimers();
    mockState.isActive = true;
    mockState.connected = true;
    const queryClient = makeQueryClient();
    const { container, rerender } = renderList(queryClient);
    await advance(0);

    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search sessions"]'
    );
    expect(searchInput).not.toBeNull();
    fireEvent.change(searchInput!, { target: { value: 'abc' } });

    mockState.isActive = false;
    rerender(listTree(queryClient));
    await advance(400);
    expect(searchCalls).toBe(0);

    mockState.isActive = true;
    rerender(listTree(queryClient));
    await advance(0);
    expect(searchCalls).toBe(1);
  });

  it('scopes and coalesces session events, cancels pending timers on deactivation', async () => {
    vi.useFakeTimers();
    mockState.isActive = true;
    mockState.connected = true;
    const queryClient = makeQueryClient();
    const { container, rerender } = renderList(queryClient);

    await advance(0);
    expect(container.textContent).toContain('Listed session');
    const baseline = activeCalls;

    act(() => {
      dispatchSessionEvent('session.updated', {
        session: { id: 'ses-other', organizationId: 'org-b' },
      });
      dispatchSessionEvent('session.status.updated', { sessionId: 'ses-unknown' });
    });
    await advance(300);
    expect(activeCalls).toBe(baseline);

    act(() => {
      dispatchSessionEvent('session.status.updated', { sessionId: 'ses-listed' });
    });
    await advance(100);
    expect(activeCalls).toBe(baseline);

    act(() => {
      dispatchSessionEvent('session.status.updated', { sessionId: 'ses-listed' });
      dispatchSessionEvent('session.created', {
        session: { id: 'ses-new', organizationId: 'ORG-A' },
      });
    });
    await advance(100);
    expect(activeCalls).toBe(baseline);

    await advance(50);
    expect(activeCalls).toBe(baseline + 1);

    act(() => {
      dispatchSessionEvent('session.status.updated', { sessionId: 'ses-listed' });
    });
    mockState.isActive = false;
    rerender(listTree(queryClient));
    await advance(0);
    expect(sessionListenerCount()).toBe(0);
    await advance(300);
    expect(activeCalls).toBe(baseline + 1);
  });

  it('caches history across remounts and search reset, bounds pages to five', async () => {
    vi.useFakeTimers();
    mockState.isActive = true;
    mockState.connected = true;
    const queryClient = makeQueryClient();
    const first = renderList(queryClient);

    await advance(0);
    expect(first.container.textContent).toContain('History page 1');
    expect(historyCalls).toBe(1);

    first.unmount();
    const second = renderList(queryClient);
    await advance(0);
    expect(historyCalls).toBe(1);
    expect(second.container.textContent).toContain('History page 1');

    const searchInput = second.container.querySelector<HTMLInputElement>(
      'input[aria-label="Search sessions"]'
    );
    expect(searchInput).not.toBeNull();
    fireEvent.change(searchInput!, { target: { value: 'abc' } });
    await advance(300);
    await advance(0);
    expect(searchCalls).toBe(1);
    fireEvent.change(searchInput!, { target: { value: '' } });
    await advance(300);
    await advance(0);
    expect(second.container.textContent).toContain('History page 1');
    expect(historyCalls).toBe(1);

    for (let page = 2; page <= 5; page += 1) {
      const button = loadMoreButton(second.container);
      expect(button).toBeDefined();
      fireEvent.click(button!);
      await advance(0);
      expect(second.container.textContent).toContain(`History page ${String(page)}`);
    }
    expect(historyCalls).toBe(5);
    expect(loadMoreButton(second.container)).toBeUndefined();
  });

  it('surfaces history query errors without leaking transport text', async () => {
    mockState.isActive = true;
    historyHandler = () => rejected('Network unavailable');
    const queryClient = makeQueryClient();
    const { container } = renderList(queryClient);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Retry');
    });
    expect(container.textContent).not.toContain('Failed to fetch');
  });
});
