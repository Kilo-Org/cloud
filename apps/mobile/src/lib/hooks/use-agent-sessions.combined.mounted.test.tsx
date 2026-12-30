/* eslint-disable max-lines -- DOM-free React Native hook integration; the combined/live refresh matrix exceeds the default line limit */
import { type AppStateStatus } from 'react-native';
import { act } from '@/test/renderer';
import { onlineManager } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildActiveSessionsTrayInput } from '@/lib/active-sessions-live';
import { ActiveSessionsLiveSync } from '@/lib/active-sessions-live-sync';
import {
  createQueryProbe,
  deferred,
  flushQueryUpdates as flush,
  makeActiveSessionsQueryKey,
  makeCached,
  makeConnection,
  makeTestQueryClient,
  QUERY_KEY,
} from '@/lib/active-sessions-live-sync.test-helpers';
import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive, setSignOutActive } from '@/lib/auth/sign-out-state';
import { useAgentSessions, useLiveAgentSessions } from '@/lib/hooks/use-agent-sessions';

const state = vi.hoisted(() => ({
  organizationId: null as string | null,
  refetchOnWindowFocus: undefined as boolean | undefined,
  active: vi.fn(),
  stored: vi.fn(),
  maintenance: [] as (() => void)[],
  // The shared `useAppLifecycle` store registers here; tests read the handler
  // back to fire a foreground edge.
  appStateAddEventListener: vi.fn((_event: string, _listener: (next: AppStateStatus) => void) => ({
    remove: vi.fn(),
  })),
  // Every stored-row set the mounted hook rendered, so a test can prove the
  // list never blanked across a page-one reset.
  storedTitles: [] as (string | null)[][],
}));
const STORED_KEY = [['cliSessionsV2', 'list'], { type: 'infinite' }] as const;
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({
    hasSession: true,
    token: 'account',
    isLoading: false,
    isSigningOut: isSignOutActive(),
    authEpoch: currentAuthEpoch(),
  }),
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: state.organizationId, isLoaded: true }),
}));
vi.mock('@/lib/trpc', () => {
  const trpc = {
    activeSessions: {
      list: {
        queryKey: (input: unknown) => [['activeSessions', 'list'], { input, type: 'query' }],
        queryOptions: (input: unknown, options: object) => ({
          queryKey: [['activeSessions', 'list'], { input, type: 'query' }],
          queryFn: state.active,
          ...options,
        }),
      },
    },
    cliSessionsV2: {
      list: {
        infiniteQueryKey: () => STORED_KEY,
        pathFilter: () => ({ queryKey: [['cliSessionsV2', 'list']] }),
        infiniteQueryOptions: (_input: unknown, options: object) => ({
          queryKey: STORED_KEY,
          queryFn: state.stored,
          initialPageParam: null,
          ...options,
        }),
      },
    },
  };
  return { useTRPC: () => trpc };
});
vi.mock('@/lib/hooks/use-user-web-connection-state', () => ({
  useUserWebConnectionState: () => false,
}));
vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: state.appStateAddEventListener },
}));
vi.mock('@/lib/query/schedule-cache-maintenance', () => ({
  scheduleCacheMaintenance: (run: () => void) => {
    state.maintenance.push(run);
  },
}));
vi.mock('@/components/agents/user-web-connection-provider', () => ({
  useUserWebConnection: vi.fn(),
}));

let client = makeTestQueryClient();
let latest: ReturnType<typeof useAgentSessions> | undefined = undefined;
let live: ReturnType<typeof useLiveAgentSessions> | undefined = undefined;
let owner: ActiveSessionsLiveSync | undefined = undefined;
function stored(title: string, sessionId = 'stored') {
  return {
    session_id: sessionId,
    title,
    created_at: '2026-08-28T00:00:00Z',
    updated_at: '2026-08-28T00:00:00Z',
  };
}
function history(title: string) {
  return { cliSessions: [stored(title)], nextCursor: null };
}
function Probe() {
  latest = useAgentSessions({
    organizationId: state.organizationId,
    refetchOnWindowFocus: state.refetchOnWindowFocus,
  });
  live = useLiveAgentSessions({ organizationId: state.organizationId });
  state.storedTitles.push(latest.storedSessions.map(row => row.title));
  return null;
}
const { render, unmount } = createQueryProbe(Probe, () => client);
/** The app-foreground listener the shared `useAppLifecycle` store registered. */
function latestAppStateListener(): (next: AppStateStatus) => void {
  const handler = state.appStateAddEventListener.mock.calls.at(-1)?.[1];
  if (!handler) {
    throw new Error('AppState listener was not registered');
  }
  return handler;
}
function combined() {
  if (!latest) {
    throw new Error('Missing combined hook');
  }
  return latest;
}
function attach(queryKey: readonly unknown[]) {
  owner = new ActiveSessionsLiveSync({
    connection: makeConnection(),
    queryClient: client,
    queryKey,
    queryFn: state.active,
  });
  owner.attach();
}
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setSignOutActive(false);
  state.organizationId = null;
  state.refetchOnWindowFocus = undefined;
  state.maintenance.length = 0;
  state.storedTitles.length = 0;
  state.appStateAddEventListener.mockClear();
  state.active.mockReset().mockResolvedValue({
    sessions: [makeCached({ id: 'fresh', createdOnPlatform: 'cli', organizationId: null })],
  });
  state.stored.mockReset().mockResolvedValue(history('New history'));
  client = makeTestQueryClient();
  client.setQueryData(QUERY_KEY, { sessions: [makeCached({ organizationId: null })] });
  client.setQueryData(STORED_KEY, { pages: [history('Old history')], pageParams: [null] });
});
afterEach(async () => {
  await act(async () => {
    unmount();
    owner?.detach();
    client.clear();
    await flush();
  });
  owner = undefined;
  latest = undefined;
  live = undefined;
  setSignOutActive(false);
  onlineManager.setOnline(true);
});
async function refreshLive() {
  let accepted = false;
  await act(async () => {
    if (!live) {
      throw new Error('Missing live hook');
    }
    accepted = await live.refetch();
    await flush();
  });
  return accepted;
}

describe('combined and live refresh callers', () => {
  it('uses the live query fallback when an owner has another complete key', async () => {
    const otherKey = [
      ['activeSessions', 'list'],
      {
        input: { ...buildActiveSessionsTrayInput(null), includeCloudAgentSessions: false },
        type: 'query',
      },
    ];
    const other = { sessions: [makeCached({ id: 'other' })] };
    client.setQueryData(otherKey, other);
    // Start from a live set that was never populated: the socket-window hold
    // (useLiveSessionsHold) only keeps a prior non-empty set.
    client.setQueryData(QUERY_KEY, { sessions: [] });
    attach(otherKey);
    state.active.mockResolvedValue({ sessions: [] });
    await render();
    expect(await refreshLive()).toBe(true);
    expect(live?.activeSessions).toEqual([]);
    expect(client.getQueryData(otherKey)).toEqual(other);
  });

  it('exposes a paused active query so callers can treat liveness as unresolved', async () => {
    // Offline with no active rows: React Query pauses the live lookup, so it is
    // neither loading nor errored. The gate needs this flag to offer a retry
    // instead of a settled empty state.
    client.removeQueries({ queryKey: QUERY_KEY });
    onlineManager.setOnline(false);
    await render();
    expect(combined().activeIsPaused).toBe(true);
    expect(combined().activeIsError).toBe(false);
    expect(combined().activeSessions).toEqual([]);
  });

  it('does not duplicate the fetch after a handled owner failure', async () => {
    attach(QUERY_KEY);
    await render();
    state.active.mockRejectedValue(new Error('offline'));
    expect(await refreshLive()).toBe(false);
    expect(state.active.mock.calls).toHaveLength(1);
    expect(owner?.getPendingReasons()).toContain('manual');
    expect(live?.terminalError?.kind).toBe('retryable');
    expect(live?.activeSessions.map(row => row.id)).toEqual(['a1']);
  });

  it.each(['matching', 'mismatched'] as const)(
    'waits for storedRefetch with a %s live owner',
    async scope => {
      const otherKey = makeActiveSessionsQueryKey('other-org');
      client.setQueryData(otherKey, { sessions: [makeCached({ id: 'other' })] });
      attach(scope === 'matching' ? QUERY_KEY : otherKey);
      await render();
      const storedRequest = deferred<ReturnType<typeof history>>();
      state.stored.mockReturnValueOnce(storedRequest.promise);
      let done = false;
      let pending: Promise<void> | undefined = undefined;
      await act(async () => {
        pending = (async () => {
          await combined().refetch();
          done = true;
        })();
        await flush();
      });
      expect(combined().activeSessions.map(row => row.id)).toEqual(['fresh']);
      expect(combined().storedSessions.map(row => row.title)).toEqual(['Old history']);
      expect(done).toBe(false);
      await act(async () => {
        storedRequest.resolve(history('New history'));
        await pending;
        await flush();
      });
      expect(done).toBe(true);
      expect(combined().storedSessions.map(row => row.title)).toEqual(['New history']);
      expect(client.getQueryData(otherKey)).toEqual({ sessions: [makeCached({ id: 'other' })] });
    }
  );

  it('refetches only stored sessions via refetchStored and both via combined refetch', async () => {
    await render();
    await act(async () => {
      await flush();
    });
    state.stored.mockClear();
    state.active.mockClear();

    await act(async () => {
      await combined().refetchStored();
      await flush();
    });
    expect(state.stored.mock.calls).toHaveLength(1);
    expect(state.active).not.toHaveBeenCalled();

    state.stored.mockClear();
    await act(async () => {
      await combined().refetch();
      await flush();
    });
    expect(state.stored.mock.calls).toHaveLength(1);
    expect(state.active).toHaveBeenCalledTimes(1);
  });

  it('keeps stored refetch behind an in-flight next page', async () => {
    client.setQueryData(STORED_KEY, {
      pages: [{ ...history('Old history'), nextCursor: 'next' }],
      pageParams: [null],
    });
    await render();
    const nextPage = deferred<ReturnType<typeof history>>();
    const firstPage = deferred<ReturnType<typeof history>>();
    state.stored.mockReturnValueOnce(nextPage.promise).mockReturnValueOnce(firstPage.promise);
    let page: Promise<void> | undefined = undefined;
    let refresh: Promise<void> | undefined = undefined;
    let finished = false;
    await act(async () => {
      page = combined().fetchNextPage();
      refresh = (async () => {
        await combined().refetch();
        finished = true;
      })();
      await flush();
    });
    expect(state.stored.mock.calls).toHaveLength(1);
    expect(finished).toBe(false);
    await act(async () => {
      nextPage.resolve({ cliSessions: [stored('Next page', 'next')], nextCursor: null });
      await page;
      await flush();
    });
    expect(state.stored.mock.calls).toHaveLength(2);
    // The queued refetch is a page-one reconcile: it refetches page one from
    // `initialPageParam` and leaves the retained pages on screen until that
    // page arrives, so the just-loaded next page is still painted.
    expect(state.stored.mock.calls[1]?.[0]).toMatchObject({ pageParam: null });
    expect(combined().storedSessions.map(row => row.title)).toEqual(['Old history', 'Next page']);
    await act(async () => {
      firstPage.resolve(history('New history'));
      await refresh;
      await flush();
    });
    expect(combined().storedSessions.map(row => row.title)).toEqual(['New history']);
    expect(finished).toBe(true);
  });

  it('keeps activeSessionIds identity across heartbeats with unchanged membership', async () => {
    await render();
    const before = combined().activeSessionIds;
    expect(before.has('a1')).toBe(true);

    // A heartbeat re-delivers the same active id with fresh row data. The id
    // set must keep its identity so list renderers and the departure effect
    // do not churn.
    await act(async () => {
      client.setQueryData(QUERY_KEY, {
        sessions: [makeCached({ id: 'a1', title: 'heartbeat', organizationId: null })],
      });
      await flush();
    });
    expect(combined().activeSessionIds).toBe(before);
    expect(state.maintenance).toHaveLength(0);

    await act(async () => {
      client.setQueryData(QUERY_KEY, {
        sessions: [
          makeCached({ id: 'a1', title: 'heartbeat', organizationId: null }),
          makeCached({ id: 'a2', title: 'joined', organizationId: null }),
        ],
      });
      await flush();
    });
    expect(combined().activeSessionIds).not.toBe(before);
    expect(combined().activeSessionIds.has('a2')).toBe(true);
  });

  it('queues a departure reconcile behind an in-flight next page', async () => {
    // A session leaving the active set reconciles page one. Through the shared
    // stored operation coordinator it waits for a next-page fetch already in
    // flight and then fetches page one, so both operations run and the
    // terminated session reaches history.
    client.setQueryData(STORED_KEY, {
      pages: [{ ...history('Old history'), nextCursor: 'next' }],
      pageParams: [null],
    });
    client.setQueryData(QUERY_KEY, {
      sessions: [makeCached({ id: 'departing', organizationId: null })],
    });
    await render();
    expect(combined().activeSessionIds.has('departing')).toBe(true);

    const nextPage = deferred<ReturnType<typeof history>>();
    const firstPage = deferred<ReturnType<typeof history>>();
    state.stored.mockReturnValueOnce(nextPage.promise).mockReturnValueOnce(firstPage.promise);
    let page: Promise<void> | undefined = undefined;
    await act(async () => {
      page = combined().fetchNextPage();
      await flush();
    });
    expect(state.stored.mock.calls).toHaveLength(1);

    // The CLI stops: the active poll drops the row and the departure effect
    // schedules its reconcile.
    await act(async () => {
      client.setQueryData(QUERY_KEY, { sessions: [] });
      await flush();
    });
    expect(combined().activeSessionIds.size).toBe(0);
    expect(state.maintenance.length).toBeGreaterThan(0);
    await act(async () => {
      for (const run of state.maintenance.splice(0)) {
        run();
      }
      await flush();
    });
    // Still one request: the departure reconcile did not start while the next
    // page was in flight.
    expect(state.stored.mock.calls).toHaveLength(1);

    await act(async () => {
      nextPage.resolve({ cliSessions: [stored('Next page', 'next')], nextCursor: null });
      await page;
      await flush();
    });
    expect(state.stored.mock.calls).toHaveLength(2);
    // The queued departure reconcile now runs and refetches page one from the
    // start cursor. Started without the coordinator it is swallowed by the
    // in-flight fetch, so this second request never happens.
    expect(state.stored.mock.calls[1]?.[0]).toMatchObject({ pageParam: null });
    await act(async () => {
      firstPage.resolve(history('Just terminated'));
      await flush();
    });
    expect(combined().storedSessions.map(row => row.title)).toEqual(['Just terminated']);
  });

  it.each(['context', 'account', 'sign-out', 'reattach'] as const)(
    'does not publish old refresh or departure work after %s changes',
    async change => {
      attach(QUERY_KEY);
      await render();
      const network = deferred<{ sessions: ReturnType<typeof makeCached>[] }>();
      state.active.mockReturnValue(network.promise);
      let pending: Promise<void> | undefined = undefined;
      await act(async () => {
        pending = combined().refetch();
        await flush();
      });
      if (change === 'account') {
        await act(async () => {
          client.setQueryData(QUERY_KEY, { sessions: [] });
          await flush();
        });
        expect(state.maintenance.length).toBeGreaterThan(0);
        bumpAuthEpoch();
        client.clear();
      }
      if (change === 'context') {
        state.organizationId = 'org-b';
      }
      if (change === 'sign-out') {
        setSignOutActive(true);
      }
      if (change === 'reattach') {
        owner?.detach();
        owner?.attach();
      }
      const key = makeActiveSessionsQueryKey(state.organizationId);
      client.setQueryData(key, {
        sessions: [makeCached({ id: 'b', organizationId: state.organizationId })],
      });
      const historyB = { pages: [history('Account B')], pageParams: [null] };
      client.setQueryData(STORED_KEY, historyB);
      await render();
      await act(async () => {
        network.resolve({ sessions: [] });
        await pending;
        for (const run of state.maintenance.splice(0)) {
          run();
        }
        await flush();
      });
      expect(combined().activeSessions.map(row => row.id)).toEqual(
        change === 'sign-out' ? [] : ['b']
      );
      if (change === 'account') {
        expect(client.getQueryData(STORED_KEY)).toEqual(historyB);
      }
    }
  );

  it('reconciles page one on the app-foreground edge without refetching retained pages', async () => {
    // Three retained pages: React Query's native focus refetch would re-request
    // all of them, the foreground reconcile must request only page one.
    client.setQueryData(STORED_KEY, {
      pages: [
        { cliSessions: [stored('Page one', 'p1')], nextCursor: 'c1' },
        { cliSessions: [stored('Page two', 'p2')], nextCursor: 'c2' },
        { cliSessions: [stored('Page three', 'p3')], nextCursor: null },
      ],
      pageParams: [null, 'c1', 'c2'],
    });
    await render();
    expect(combined().storedSessions.map(row => row.title)).toEqual([
      'Page one',
      'Page two',
      'Page three',
    ]);

    const listener = latestAppStateListener();
    await act(async () => {
      listener('background');
      await flush();
    });
    // Backgrounding alone is not a foreground edge: no reconcile.
    expect(state.stored.mock.calls).toHaveLength(0);

    state.stored.mockClear();
    const page = deferred<ReturnType<typeof history>>();
    state.stored.mockReturnValueOnce(page.promise);
    await act(async () => {
      listener('active');
      await flush();
    });

    // Exactly one `cliSessionsV2.list` request, from `initialPageParam`.
    expect(state.stored.mock.calls).toHaveLength(1);
    expect(state.stored.mock.calls[0]?.[0]).toMatchObject({ pageParam: null });
    // The retained pages stay cached and painted while page one is in flight,
    // so a refresh that is slow, paused, or failed never blanks the list.
    expect(client.getQueryData(STORED_KEY)).toEqual({
      pages: [
        { cliSessions: [stored('Page one', 'p1')], nextCursor: 'c1' },
        { cliSessions: [stored('Page two', 'p2')], nextCursor: 'c2' },
        { cliSessions: [stored('Page three', 'p3')], nextCursor: null },
      ],
      pageParams: [null, 'c1', 'c2'],
    });
    expect(combined().storedSessions.map(row => row.title)).toEqual([
      'Page one',
      'Page two',
      'Page three',
    ]);
    expect(state.storedTitles.every(titles => titles.length > 0)).toBe(true);

    await act(async () => {
      page.resolve(history('Refreshed'));
      await flush();
    });
    expect(combined().storedSessions.map(row => row.title)).toEqual(['Refreshed']);
    expect(client.getQueryData(STORED_KEY)).toEqual({
      pages: [history('Refreshed')],
      pageParams: [null],
    });
  });

  it('does not reconcile on the foreground edge when the caller drives foreground itself', async () => {
    state.refetchOnWindowFocus = false;
    await render();
    const listener = latestAppStateListener();
    await act(async () => {
      listener('background');
      await flush();
    });
    state.stored.mockClear();
    await act(async () => {
      listener('active');
      await flush();
    });
    expect(state.stored.mock.calls).toHaveLength(0);
    expect(combined().storedSessions.map(row => row.title)).toEqual(['Old history']);
  });

  it('keeps the painted rows when a foreground reconcile is paused offline', async () => {
    // The reconcile keeps the retained pages and refetches page one. Offline
    // that fetch is paused, not fetching, so the list must keep rendering the
    // rows the reader was looking at until the network returns — never blank
    // into its empty state.
    client.setQueryData(STORED_KEY, {
      pages: [
        { cliSessions: [stored('Page one', 'p1')], nextCursor: 'c1' },
        { cliSessions: [stored('Page two', 'p2')], nextCursor: 'c2' },
        { cliSessions: [stored('Page three', 'p3')], nextCursor: null },
      ],
      pageParams: [null, 'c1', 'c2'],
    });
    await render();
    const listener = latestAppStateListener();
    await act(async () => {
      listener('background');
      await flush();
    });

    onlineManager.setOnline(false);
    state.stored.mockClear();
    await act(async () => {
      listener('active');
      await flush();
    });

    // No request ran: the page-one fetch is paused, not fetching.
    expect(state.stored.mock.calls).toHaveLength(0);
    expect(combined().storedIsPaused).toBe(true);
    // The cache still holds the pages, so the painted rows are still rendered.
    expect(combined().storedSessions.map(row => row.title)).toEqual([
      'Page one',
      'Page two',
      'Page three',
    ]);
    expect(state.storedTitles.every(titles => titles.length > 0)).toBe(true);

    // Recovering the network refetches page one and releases the hold.
    const page = deferred<ReturnType<typeof history>>();
    state.stored.mockReturnValueOnce(page.promise);
    await act(async () => {
      onlineManager.setOnline(true);
      await flush();
    });
    expect(combined().storedSessions.map(row => row.title)).toEqual([
      'Page one',
      'Page two',
      'Page three',
    ]);
    await act(async () => {
      page.resolve(history('Reconnected'));
      await flush();
    });
    expect(combined().storedSessions.map(row => row.title)).toEqual(['Reconnected']);
  });

  it('keeps the painted rows when a foreground reconcile fails', async () => {
    // A failed page-one refetch keeps the retained pages and errors the query,
    // so the screen can show the inline error over the rows the reader was
    // looking at instead of blanking into its full-screen error.
    client.setQueryData(STORED_KEY, {
      pages: [
        { cliSessions: [stored('Page one', 'p1')], nextCursor: 'c1' },
        { cliSessions: [stored('Page two', 'p2')], nextCursor: 'c2' },
        { cliSessions: [stored('Page three', 'p3')], nextCursor: null },
      ],
      pageParams: [null, 'c1', 'c2'],
    });
    await render();
    const listener = latestAppStateListener();
    await act(async () => {
      listener('background');
      await flush();
    });

    state.stored.mockClear();
    state.stored.mockRejectedValueOnce(new Error('network'));
    await act(async () => {
      listener('active');
      await flush();
    });

    expect(state.stored.mock.calls).toHaveLength(1);
    expect(combined().storedIsError).toBe(true);
    expect(combined().storedSessions.map(row => row.title)).toEqual([
      'Page one',
      'Page two',
      'Page three',
    ]);
    expect(state.storedTitles.every(titles => titles.length > 0)).toBe(true);
  });

  it('does not report rows cached by an earlier mount as delivered when every read fails', async () => {
    // Rows only cached by an earlier mount are not "fetched since mount": a
    // fresh open whose reads all fail shows the retryable full-screen error
    // instead of presenting stale rows as loaded, and a refresh that fails does
    // not change that — it keeps the rows but delivers nothing.
    client.setQueryData(
      STORED_KEY,
      { pages: [history('Old history')], pageParams: [null] },
      { updatedAt: Date.now() - 60_000 }
    );
    state.stored.mockRejectedValue(new Error('offline'));
    await render();
    expect(combined().storedFetchedSinceMount).toBe(false);

    await act(async () => {
      await combined().refetch();
      await flush();
    });

    expect(combined().storedIsError).toBe(true);
    expect(combined().storedFetchedSinceMount).toBe(false);
    // The failed refresh still shows the rows it already had.
    expect(combined().storedSessions.map(row => row.title)).toEqual(['Old history']);
  });

  it('reports rows the refetch delivered this mount as fresh', async () => {
    client.setQueryData(
      STORED_KEY,
      { pages: [history('Old history')], pageParams: [null] },
      { updatedAt: Date.now() - 60_000 }
    );
    await render();
    expect(combined().storedFetchedSinceMount).toBe(false);

    await act(async () => {
      await combined().refetch();
      await flush();
    });

    expect(combined().storedFetchedSinceMount).toBe(true);
  });

  it.each([
    ['direct', { data: { code: 'FORBIDDEN' } }],
    ['shaped', { shape: { data: { code: 'FORBIDDEN' } } }],
  ] as const)('reads a %s tRPC envelope code from a stored failure', async (_kind, envelope) => {
    client.setQueryData(
      STORED_KEY,
      { pages: [history('Old history')], pageParams: [null] },
      { updatedAt: Date.now() - 60_000 }
    );
    state.stored.mockRejectedValue(Object.assign(new Error('denied'), envelope));
    await render();
    await act(async () => {
      await combined().refetch();
      await flush();
    });

    expect(combined().storedIsError).toBe(true);
    expect(combined().storedErrorCode).toBe('FORBIDDEN');
  });

  it('ignores a top-level code on a non-tRPC stored query failure', async () => {
    client.setQueryData(
      STORED_KEY,
      { pages: [history('Old history')], pageParams: [null] },
      { updatedAt: Date.now() - 60_000 }
    );
    state.stored.mockRejectedValue(
      Object.assign(new Error('unauthorized'), { code: 'UNAUTHORIZED' })
    );
    await render();
    await act(async () => {
      await combined().refetch();
      await flush();
    });

    expect(combined().storedIsError).toBe(true);
    expect(combined().storedErrorCode).toBeUndefined();
  });
});
