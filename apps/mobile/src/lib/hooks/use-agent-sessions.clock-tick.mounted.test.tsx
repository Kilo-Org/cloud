import { act } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as IntlCache from '@/lib/intl-cache';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive, setSignOutActive } from '@/lib/auth/sign-out-state';
import {
  createQueryProbe,
  flushQueryUpdates as flush,
  makeTestQueryClient,
} from '@/lib/active-sessions-live-sync.test-helpers';
import {
  useAgentSessions,
  useAgentSessionSearch,
  useAgentSessionsSelector,
} from '@/lib/hooks/use-agent-sessions';

const NOW_MS = Date.UTC(2026, 11, 25, 12, 0, 0);
const MINUTE_MS = 60 * 1000;

const clock = vi.hoisted(() => {
  let now = 0;
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => now,
    set(next: number) {
      now = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
});

const state = vi.hoisted(() => ({
  active: vi.fn(),
  stored: vi.fn(),
  search: vi.fn(),
}));

const STORED_KEY = [['cliSessionsV2', 'list'], { type: 'infinite' }] as const;
const SEARCH_KEY = [['cliSessionsV2', 'search'], { type: 'infinite' }] as const;
const ACTIVE_KEY = [['activeSessions', 'list'], { type: 'query' }] as const;

vi.mock('@/lib/hooks/use-now-ticker', async () => {
  const React = await import('react');
  return {
    useRelativeTimeNow: () => React.useSyncExternalStore(clock.subscribe, clock.getSnapshot),
  };
});

vi.mock('@/lib/intl-cache', async importOriginal => {
  const actual = await importOriginal<typeof IntlCache>();
  return { ...actual, deviceTimeZone: () => 'UTC' };
});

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
  useOrganization: () => ({ organizationId: null, isLoaded: true }),
}));
vi.mock('@/lib/trpc', () => {
  const trpc = {
    activeSessions: {
      list: {
        queryKey: () => ACTIVE_KEY,
        queryOptions: (_input: unknown, options: object) => ({
          queryKey: ACTIVE_KEY,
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
      search: {
        infiniteQueryOptions: (_input: unknown, options: object) => ({
          queryKey: SEARCH_KEY,
          queryFn: state.search,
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
  AppState: {
    currentState: 'active',
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));
vi.mock('@/lib/query/schedule-cache-maintenance', () => ({
  scheduleCacheMaintenance: vi.fn(),
}));
vi.mock('@/components/agents/user-web-connection-provider', () => ({
  useUserWebConnection: vi.fn(),
}));

type Row = {
  session_id: string;
  title: string;
  created_at: string;
  updated_at: string;
};

let client = makeTestQueryClient();
let latest:
  | {
      combined: ReturnType<typeof useAgentSessions>;
      search: ReturnType<typeof useAgentSessionSearch>;
    }
  | undefined = undefined;
let gate: ReturnType<typeof useAgentSessionsSelector> | undefined = undefined;
let gateRenders = 0;

function Probe() {
  const combined = useAgentSessions({ refetchOnWindowFocus: false });
  const search = useAgentSessionSearch({ searchQuery: 'find' });
  latest = { combined, search };
  return null;
}

function GateProbe() {
  gateRenders += 1;
  gate = useAgentSessionsSelector({ refetchOnWindowFocus: false });
  return null;
}

const { render, unmount } = createQueryProbe(Probe, () => client);
const { render: renderGate, unmount: unmountGate } = createQueryProbe(GateProbe, () => client);

function seed(rows: Row[]) {
  client.setQueryData(ACTIVE_KEY, { sessions: [] });
  client.setQueryData(STORED_KEY, {
    pages: [{ cliSessions: rows, nextCursor: null }],
    pageParams: [null],
  });
  client.setQueryData(SEARCH_KEY, {
    pages: [{ results: rows, nextCursor: null }],
    pageParams: [null],
  });
  state.active.mockReset().mockResolvedValue({ sessions: [] });
  state.stored.mockReset().mockResolvedValue({ cliSessions: rows, nextCursor: null });
  state.search.mockReset().mockResolvedValue({ results: rows, nextCursor: null });
}

async function advanceClock(next: number) {
  await act(async () => {
    clock.set(next);
    await flush();
  });
}

function current() {
  if (!latest) {
    throw new Error('Missing mounted hooks');
  }
  return latest;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setSignOutActive(false);
  clock.set(NOW_MS);
  client = makeTestQueryClient();
  latest = undefined;
  gate = undefined;
  gateRenders = 0;
});

afterEach(async () => {
  await act(async () => {
    unmount();
    unmountGate();
    client.clear();
    await flush();
  });
  setSignOutActive(false);
  vi.restoreAllMocks();
});

describe('useAgentSessions clock ticks', () => {
  it('keeps dateGroups stable and skips timestamp parsing across periodic ticks and midnight', async () => {
    let reads = 0;
    const makeRow = (id: string, stamp: string): Row => ({
      session_id: id,
      title: id,
      created_at: stamp,
      get updated_at() {
        reads += 1;
        return stamp;
      },
    });
    const rows = [
      makeRow('today', '2026-12-25T10:00:00.000Z'),
      makeRow('yesterday', '2026-12-24T09:00:00.000Z'),
      makeRow('old', '2026-11-01T09:00:00.000Z'),
    ];
    seed(rows);
    await render();

    const initialCombined = current().combined.dateGroups;
    const initialSearch = current().search.dateGroups;
    const readsAfterMount = reads;

    await advanceClock(NOW_MS + MINUTE_MS);
    expect(reads).toBe(readsAfterMount);
    expect(current().combined.dateGroups).toBe(initialCombined);
    expect(current().search.dateGroups).toBe(initialSearch);

    // Passing local midnight changes the sections but must not re-parse or
    // re-sort the retained rows; their calendar-day indices are reused.
    await advanceClock(Date.UTC(2026, 11, 26, 0, 1, 0));
    expect(reads).toBe(readsAfterMount);
    expect(current().combined.dateGroups).not.toBe(initialCombined);
    expect(current().combined.dateGroups[0]?.label).toBe('Yesterday');
    expect(current().search.dateGroups[0]?.label).toBe('Yesterday');
  });

  it('does no calendar formatting on ticks when every row is older than the weekday window', async () => {
    const rows: Row[] = [
      {
        session_id: 'old',
        title: 'old',
        created_at: '2026-11-01T09:00:00.000Z',
        updated_at: '2026-11-01T09:00:00.000Z',
      },
    ];
    seed(rows);
    const formatToParts = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    await render();

    const before = formatToParts.mock.calls.length;
    const initialCombined = current().combined.dateGroups;
    const initialSearch = current().search.dateGroups;

    await advanceClock(NOW_MS + MINUTE_MS);

    expect(formatToParts.mock.calls.length).toBe(before);
    expect(current().combined.dateGroups).toBe(initialCombined);
    expect(current().search.dateGroups).toBe(initialSearch);
    formatToParts.mockRestore();
  });

  it('keeps the gate selector idle across ticks and reads no row timestamps', async () => {
    let storedStampReads = 0;
    const storedRows = ['s1', 's2', 's3'].map(id => ({
      session_id: id,
      title: id,
      get created_at() {
        storedStampReads += 1;
        return '2026-12-25T10:00:00.000Z';
      },
      get updated_at() {
        storedStampReads += 1;
        return '2026-12-25T10:00:00.000Z';
      },
    }));
    let activeCreatedReads = 0;
    const activeRows = [
      {
        id: 'later',
        status: 'running',
        title: 'later',
        connectionId: 'c1',
        organizationId: null,
        createdOnPlatform: 'cli',
        get createdAt() {
          activeCreatedReads += 1;
          return '2026-12-25T11:00:00.000Z';
        },
      },
      {
        id: 'earlier',
        status: 'running',
        title: 'earlier',
        connectionId: 'c1',
        organizationId: null,
        createdOnPlatform: 'cli',
        get createdAt() {
          activeCreatedReads += 1;
          return '2026-12-25T09:00:00.000Z';
        },
      },
    ];
    client.setQueryData(ACTIVE_KEY, { sessions: activeRows });
    client.setQueryData(STORED_KEY, {
      pages: [{ cliSessions: storedRows, nextCursor: null }],
      pageParams: [null],
    });
    state.active.mockReset().mockResolvedValue({ sessions: activeRows });
    state.stored.mockReset().mockResolvedValue({ cliSessions: storedRows, nextCursor: null });
    state.search.mockReset();

    await renderGate();
    const mounted = gate;
    const rendersAfterMount = gateRenders;
    expect(mounted).toBeDefined();
    expect(rendersAfterMount).toBeGreaterThan(0);
    const storedAfterMount = mounted?.storedSessions;
    expect(storedAfterMount?.map(row => row.session_id)).toEqual(['s1', 's2', 's3']);
    expect(storedAfterMount?.[0]).toBe(storedRows[0]);
    expect(mounted?.activeSessions.map(row => row.id)).toEqual(['later', 'earlier']);
    expect([...(mounted?.activeSessionIds ?? [])]).toEqual(['later', 'earlier']);
    expect(storedStampReads).toBe(0);
    expect(activeCreatedReads).toBe(0);

    await act(async () => {
      clock.set(NOW_MS + MINUTE_MS);
      await flush();
    });

    expect(gateRenders).toBe(rendersAfterMount);
    expect(gate?.storedSessions).toBe(storedAfterMount);
    expect(gate?.activeSessions).toBe(mounted?.activeSessions);
    expect(gate?.activeSessionIds).toBe(mounted?.activeSessionIds);
    expect(storedStampReads).toBe(0);
    expect(activeCreatedReads).toBe(0);
  });

  it('refetches page one and the active list through the gate selector', async () => {
    const rows: Row[] = [
      {
        session_id: 's1',
        title: 's1',
        created_at: '2026-12-25T10:00:00.000Z',
        updated_at: '2026-12-25T10:00:00.000Z',
      },
    ];
    seed(rows);
    await renderGate();
    state.stored.mockClear();
    state.active.mockClear();

    await act(async () => {
      await gate?.refetch();
      await flush();
    });

    expect(state.stored).toHaveBeenCalledTimes(1);
    expect(state.stored.mock.calls[0]?.[0]).toMatchObject({ pageParam: null });
    expect(state.active).toHaveBeenCalledTimes(1);
  });
});
