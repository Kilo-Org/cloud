/* eslint-disable max-lines -- DOM-free mounted repro: the floor poll's timer matrix needs one case per tick outcome. */
import { createElement } from 'react';
import { onlineManager, QueryObserver } from '@tanstack/react-query';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type CachedActiveSessionsData } from '@/lib/active-sessions-live';
import { useActiveSessionsFloorPoll } from '@/lib/active-sessions-floor-poll';
import {
  isBlockedAccountActive,
  setBlockedAccountExplanation,
} from '@/lib/auth/blocked-account-state';
import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { tagDispatchSession, tagDispatchSessionAt } from '@/lib/auth/dispatch-epoch';
import { setTrpcUnauthorizedHandler } from '@/lib/auth/trpc-unauthorized';
import { subscribeToForceUpdateRecheck } from '@/lib/force-update-signal';
import { createKiloAppQueryClient, getActiveSessionsQueryMetadata } from '@/lib/query-client';

const state = vi.hoisted(() => ({
  authEpoch: 0,
  appState: 'active' as string,
}));

vi.mock('@/lib/auth/auth-context', () => ({ useAuth: () => ({ authEpoch: state.authEpoch }) }));
vi.mock('react-native', () => ({
  AppState: {
    get currentState() {
      return state.appState;
    },
  },
}));

const QUERY_KEY = [['activeSessions', 'list'], { input: { organizationId: null }, type: 'query' }];
const ORG_KEY = [['activeSessions', 'list'], { input: { organizationId: 'org-1' }, type: 'query' }];
const ORG_LIST_KEY = [['organizations', 'list'], { type: 'query' }];

type QueryFn = () => Promise<CachedActiveSessionsData>;

function session(id: string, status: string): CachedActiveSessionsData['sessions'][number] {
  return { id, status, title: `Session ${id}`, connectionId: 'connection-1' };
}

function payload(id: string, status: string): CachedActiveSessionsData {
  return { sessions: [session(id, status)] };
}

let client = createKiloAppQueryClient();

type ProbeProps = {
  enabled: boolean;
  visible: boolean;
  connected: boolean;
  queryFn: QueryFn;
  queryKey?: readonly unknown[];
};

function Probe({ enabled, visible, connected, queryFn, queryKey = QUERY_KEY }: ProbeProps) {
  useActiveSessionsFloorPoll({
    enabled,
    visible,
    connected,
    queryClient: client,
    queryKey,
    queryFn,
  });
  return null;
}

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

async function render(props: ProbeProps): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    const element = createElement(Probe, props);
    if (renderer) {
      renderer.update(element);
    } else {
      renderer = TestRenderer.create(element);
    }
  });
}

async function advanceBy(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function subscribeToCacheEvents(): { events: unknown[]; unsubscribe: () => void } {
  const events: unknown[] = [];
  const unsubscribe = client.getQueryCache().subscribe(event => {
    events.push(event);
  });
  return { events, unsubscribe };
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  const resolvers: ((value: T) => void)[] = [];
  const rejectors: ((reason: unknown) => void)[] = [];
  const promise = new Promise<T>((resolve, reject) => {
    resolvers.push(resolve);
    rejectors.push(reject);
  });
  return {
    promise,
    resolve: value => {
      resolvers[0]?.(value);
    },
    reject: reason => {
      rejectors[0]?.(reason);
    },
  };
}

/** Flushes the microtasks a poll fetch and its published outcome schedule. */
async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.appState = 'active';
  state.authEpoch = currentAuthEpoch();
  vi.useFakeTimers();
  vi.stubGlobal('__DEV__', false);
  onlineManager.setOnline(true);
  client = createKiloAppQueryClient();
  client.setDefaultOptions({
    queries: { retry: false, gcTime: Infinity },
    mutations: { retry: false, gcTime: Infinity },
  });
});

afterEach(() => {
  act(() => {
    renderer?.unmount();
  });
  renderer = undefined;
  client.clear();
  setBlockedAccountExplanation(null);
  vi.clearAllTimers();
  vi.useRealTimers();
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useActiveSessionsFloorPoll', () => {
  it('never polls while the live-agents surface is not visible', async () => {
    const queryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'running'));
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    await render({ enabled: true, visible: false, connected: true, queryFn });
    await advanceBy(60_000);
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('never polls while reading is disabled', async () => {
    const queryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'running'));
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    await render({ enabled: false, visible: true, connected: true, queryFn });
    await advanceBy(60_000);
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('runs one leading tick on a visible edge, then keeps the 30s connected interval', async () => {
    const queryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'running'));
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    await render({ enabled: true, visible: false, connected: true, queryFn });
    await render({ enabled: true, visible: true, connected: true, queryFn });
    expect(queryFn).toHaveBeenCalledTimes(1);
    await advanceBy(29_000);
    expect(queryFn).toHaveBeenCalledTimes(1);
    await advanceBy(1000);
    expect(queryFn).toHaveBeenCalledTimes(2);
  });

  it('does not lead a tick on the cold-start arm; the surface fetch already covers it', async () => {
    const queryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'running'));
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    await render({ enabled: true, visible: true, connected: true, queryFn });
    expect(queryFn).not.toHaveBeenCalled();
    await render({ enabled: true, visible: true, connected: false, queryFn });
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('runs a leading tick when the surface becomes visible', async () => {
    const queryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'running'));
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    await render({ enabled: true, visible: false, connected: true, queryFn });
    expect(queryFn).not.toHaveBeenCalled();
    await render({ enabled: true, visible: true, connected: true, queryFn });
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('runs a leading tick when the read gate re-arms while visible', async () => {
    const queryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'running'));
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    await render({ enabled: false, visible: true, connected: true, queryFn });
    expect(queryFn).not.toHaveBeenCalled();
    await render({ enabled: true, visible: true, connected: true, queryFn });
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('skips the leading and interval ticks while an observer fetch for the key is pending', async () => {
    client.setQueryData(ORG_KEY, payload('a', 'running'));
    const observerPending = deferred<CachedActiveSessionsData>();
    const observerQueryFn = vi.fn<QueryFn>().mockReturnValue(observerPending.promise);
    const observer = new QueryObserver(client, {
      queryKey: ORG_KEY,
      queryFn: observerQueryFn,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    const refetch = observer.refetch();
    const query = client.getQueryCache().find({ queryKey: ORG_KEY, exact: true });
    expect(query?.state.fetchStatus).toBe('fetching');

    const queryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'idle'));
    await render({ enabled: true, visible: false, connected: true, queryFn, queryKey: ORG_KEY });
    await render({ enabled: true, visible: true, connected: true, queryFn, queryKey: ORG_KEY });
    expect(queryFn).not.toHaveBeenCalled();
    await advanceBy(30_000);
    expect(queryFn).not.toHaveBeenCalled();

    observerPending.resolve(payload('a', 'running'));
    await act(async () => {
      await refetch;
    });
    unsubscribe();
  });

  it('resumes polling on the next interval after the observer fetch settles', async () => {
    client.setQueryData(ORG_KEY, payload('a', 'running'));
    const observerPending = deferred<CachedActiveSessionsData>();
    const observerQueryFn = vi.fn<QueryFn>().mockReturnValue(observerPending.promise);
    const observer = new QueryObserver(client, {
      queryKey: ORG_KEY,
      queryFn: observerQueryFn,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    const refetch = observer.refetch();

    const queryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'idle'));
    await render({ enabled: true, visible: true, connected: true, queryFn, queryKey: ORG_KEY });
    await advanceBy(30_000);
    expect(queryFn).not.toHaveBeenCalled();

    observerPending.resolve(payload('a', 'running'));
    await act(async () => {
      await refetch;
    });
    await advanceBy(30_000);
    expect(queryFn).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('polls while another query key is fetching', async () => {
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    client.setQueryData(ORG_KEY, payload('a', 'running'));
    const observerPending = deferred<CachedActiveSessionsData>();
    const observerQueryFn = vi.fn<QueryFn>().mockReturnValue(observerPending.promise);
    const observer = new QueryObserver(client, {
      queryKey: ORG_KEY,
      queryFn: observerQueryFn,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    const refetch = observer.refetch();
    expect(client.getQueryState(ORG_KEY)?.fetchStatus).toBe('fetching');

    const queryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'idle'));
    await render({ enabled: true, visible: false, connected: true, queryFn });
    await render({ enabled: true, visible: true, connected: true, queryFn });
    expect(queryFn).toHaveBeenCalledTimes(1);

    observerPending.resolve(payload('a', 'running'));
    await act(async () => {
      await refetch;
    });
    unsubscribe();
  });

  it('applies a changed payload on the leading tick, without waiting for the interval', async () => {
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    const changed = payload('a', 'idle');
    const queryFn = vi.fn<QueryFn>().mockResolvedValue(changed);
    await render({ enabled: true, visible: false, connected: true, queryFn });
    await render({ enabled: true, visible: true, connected: true, queryFn });
    await advanceBy(0);
    expect(client.getQueryData(QUERY_KEY)).toEqual(changed);
  });

  it('keeps the 10s disconnected interval after the leading tick', async () => {
    const queryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'running'));
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    await render({ enabled: true, visible: false, connected: false, queryFn });
    await render({ enabled: true, visible: true, connected: false, queryFn });
    expect(queryFn).toHaveBeenCalledTimes(1);
    await advanceBy(10_000);
    expect(queryFn).toHaveBeenCalledTimes(2);
  });

  it('re-arms the interval on a reconnect without leading an extra tick', async () => {
    const queryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'running'));
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    await render({ enabled: true, visible: false, connected: true, queryFn });
    await render({ enabled: true, visible: true, connected: true, queryFn });
    expect(queryFn).toHaveBeenCalledTimes(1);
    await advanceBy(29_000);
    await render({ enabled: true, visible: true, connected: false, queryFn });
    // A connection flip only re-arms the interval; the leading tick is reserved
    // for the visible/read gate edge, so a reconnect adds no request.
    expect(queryFn).toHaveBeenCalledTimes(1);
    await advanceBy(10_000);
    expect(queryFn).toHaveBeenCalledTimes(2);
    await advanceBy(20_000);
    expect(queryFn).toHaveBeenCalledTimes(4);
  });

  it('never polls before a payload is in the cache', async () => {
    const queryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'running'));
    await render({ enabled: true, visible: true, connected: true, queryFn });
    expect(queryFn).not.toHaveBeenCalled();
    await advanceBy(60_000);
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('does not write or notify when the polled payload is unchanged', async () => {
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    const queryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'running'));
    const setData = vi.spyOn(client, 'setQueryData');
    const { events, unsubscribe } = subscribeToCacheEvents();
    await render({ enabled: true, visible: false, connected: true, queryFn });
    await render({ enabled: true, visible: true, connected: true, queryFn });
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(setData).not.toHaveBeenCalled();
    await advanceBy(30_000);
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(setData).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
    unsubscribe();
  });

  it('writes a changed payload into the cache', async () => {
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    const changed = payload('a', 'idle');
    const queryFn = vi.fn<QueryFn>().mockResolvedValue(changed);
    await render({ enabled: true, visible: true, connected: true, queryFn });
    await advanceBy(30_000);
    expect(client.getQueryData(QUERY_KEY)).toEqual(changed);
  });

  it('does not poll while the app is not foregrounded', async () => {
    state.appState = 'background';
    const queryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'running'));
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    await render({ enabled: true, visible: true, connected: true, queryFn });
    await advanceBy(30_000);
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('does not poll while offline, then resumes on the next interval after reconnecting', async () => {
    const cached = payload('a', 'running');
    client.setQueryData(QUERY_KEY, cached);
    const queryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'idle'));
    onlineManager.setOnline(false);
    await render({ enabled: true, visible: false, connected: true, queryFn });
    await render({ enabled: true, visible: true, connected: true, queryFn });
    await advanceBy(90_000);
    expect(queryFn).not.toHaveBeenCalled();
    expect(client.getQueryData(QUERY_KEY)).toEqual(cached);
    onlineManager.setOnline(true);
    await advanceBy(30_000);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('swallows a rejected poll without writing or notifying', async () => {
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    const queryFn = vi.fn<QueryFn>().mockRejectedValue(new Error('offline'));
    const setData = vi.spyOn(client, 'setQueryData');
    const { events, unsubscribe } = subscribeToCacheEvents();
    await render({ enabled: true, visible: false, connected: true, queryFn });
    await render({ enabled: true, visible: true, connected: true, queryFn });
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(setData).not.toHaveBeenCalled();
    await advanceBy(30_000);
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(setData).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
    expect(client.getQueryData(QUERY_KEY)).toEqual(payload('a', 'running'));
    unsubscribe();
  });

  it('hands a refused session credential to the auth handler, as a query 401 does', async () => {
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    const unauthorized = Object.assign(new Error('UNAUTHORIZED'), {
      data: { code: 'UNAUTHORIZED', httpStatus: 401, authRequired: true },
    });
    const queryFn = vi.fn<QueryFn>().mockRejectedValue(unauthorized);
    const handler = vi.fn<() => void>();
    const release = setTrpcUnauthorizedHandler(handler);
    try {
      await render({ enabled: true, visible: true, connected: true, queryFn });
      await advanceBy(30_000);
      expect(queryFn).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(client.getQueryData(QUERY_KEY)).toEqual(payload('a', 'running'));
    } finally {
      release();
    }
  });

  it('does not hand an ordinary poll failure to the auth handler', async () => {
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    const queryFn = vi.fn<QueryFn>().mockRejectedValue(new Error('offline'));
    const handler = vi.fn<() => void>();
    const release = setTrpcUnauthorizedHandler(handler);
    try {
      await render({ enabled: true, visible: true, connected: true, queryFn });
      await advanceBy(30_000);
      expect(queryFn).toHaveBeenCalledTimes(1);
      expect(handler).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });

  it('publishes an org permission denial through the query cache and drops active rows', async () => {
    client.setQueryData(ORG_KEY, payload('a', 'running'));
    client.setQueryData(ORG_LIST_KEY, [{ organizationId: 'org-1' }]);
    const observerQueryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'idle'));
    const observer = new QueryObserver(client, {
      queryKey: ORG_KEY,
      queryFn: observerQueryFn,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    const query = client.getQueryCache().find({ queryKey: ORG_KEY, exact: true });
    const originalOptions = query?.options;

    const forbidden = Object.assign(new Error('forbidden'), {
      data: { code: 'FORBIDDEN', httpStatus: 403 },
    });
    const queryFn = vi.fn<QueryFn>().mockRejectedValue(forbidden);
    await render({ enabled: true, visible: false, connected: true, queryFn, queryKey: ORG_KEY });
    await render({ enabled: true, visible: true, connected: true, queryFn, queryKey: ORG_KEY });
    await settle();

    expect(query?.isActive()).toBe(true);
    expect(client.getQueryData(ORG_KEY)).toBeUndefined();
    expect(getActiveSessionsQueryMetadata(query).terminalError).toEqual({
      error: forbidden,
      kind: 'non-retryable',
    });
    expect(client.getQueryState(ORG_LIST_KEY)?.isInvalidated).toBe(true);
    expect(query?.options).toStrictEqual(originalOptions);

    // A later authorized refetch runs the observer's real query function with
    // its original options instead of replaying the floor poll's denial.
    await act(async () => {
      await observer.refetch();
    });
    expect(client.getQueryData(ORG_KEY)).toEqual(payload('a', 'idle'));
    unsubscribe();
  });

  it('removes an unobserved org query on a floor-poll FORBIDDEN', async () => {
    client.setQueryData(ORG_KEY, payload('a', 'running'));
    client.setQueryData(ORG_LIST_KEY, [{ organizationId: 'org-1' }]);
    const forbidden = Object.assign(new Error('forbidden'), {
      data: { code: 'FORBIDDEN', httpStatus: 403 },
    });
    const queryFn = vi.fn<QueryFn>().mockRejectedValue(forbidden);
    await render({ enabled: true, visible: false, connected: true, queryFn, queryKey: ORG_KEY });
    await render({ enabled: true, visible: true, connected: true, queryFn, queryKey: ORG_KEY });
    await settle();

    expect(client.getQueryCache().find({ queryKey: ORG_KEY, exact: true })).toBeUndefined();
    expect(client.getQueryData(ORG_KEY)).toBeUndefined();
    expect(client.getQueryState(ORG_LIST_KEY)?.isInvalidated).toBe(true);
  });

  it.each([
    { label: 'FORBIDDEN', data: { code: 'FORBIDDEN', httpStatus: 403 } },
    { label: 'procedure UNAUTHORIZED', data: { code: 'UNAUTHORIZED', httpStatus: 401 } },
  ])('treats a floor-poll $label as permission loss without signing out', async ({ data }) => {
    const handler = vi.fn<() => void>();
    const release = setTrpcUnauthorizedHandler(handler);
    try {
      client.setQueryData(ORG_KEY, payload('a', 'running'));
      client.setQueryData(ORG_LIST_KEY, [{ organizationId: 'org-1' }]);
      const denial = Object.assign(new Error('denied'), { data });
      const queryFn = vi.fn<QueryFn>().mockRejectedValue(denial);
      await render({ enabled: true, visible: false, connected: true, queryFn, queryKey: ORG_KEY });
      await render({ enabled: true, visible: true, connected: true, queryFn, queryKey: ORG_KEY });
      await settle();

      expect(queryFn).toHaveBeenCalledTimes(1);
      expect(handler).not.toHaveBeenCalled();
      expect(client.getQueryCache().find({ queryKey: ORG_KEY, exact: true })).toBeUndefined();
      expect(client.getQueryState(ORG_LIST_KEY)?.isInvalidated).toBe(true);
    } finally {
      release();
    }
  });

  it('raises a blocked-account refusal from a floor poll', async () => {
    const blocked = Object.assign(new Error('blocked'), {
      data: {
        code: 'FORBIDDEN',
        httpStatus: 403,
        accountBlocked: true,
        accountBlockedReason: 'account_blocked',
      },
    });
    tagDispatchSession(blocked);
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    const queryFn = vi.fn<QueryFn>().mockRejectedValue(blocked);
    await render({ enabled: true, visible: true, connected: true, queryFn });
    await advanceBy(30_000);
    await settle();
    expect(isBlockedAccountActive()).toBe(true);
  });

  it('ignores a blocked-account refusal dispatched by a previous session', async () => {
    const stale = Object.assign(new Error('blocked'), {
      data: { code: 'FORBIDDEN', httpStatus: 403, accountBlocked: true },
    });
    tagDispatchSessionAt(stale, currentAuthEpoch());
    bumpAuthEpoch();
    state.authEpoch = currentAuthEpoch();
    client.setQueryData(ORG_KEY, payload('a', 'running'));
    client.setQueryData(ORG_LIST_KEY, [{ organizationId: 'org-1' }]);
    const observerQueryFn = vi.fn<QueryFn>().mockResolvedValue(payload('a', 'idle'));
    const observer = new QueryObserver(client, {
      queryKey: ORG_KEY,
      queryFn: observerQueryFn,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    const query = client.getQueryCache().find({ queryKey: ORG_KEY, exact: true });
    const queryFn = vi.fn<QueryFn>().mockRejectedValue(stale);
    await render({ enabled: true, visible: true, connected: true, queryFn, queryKey: ORG_KEY });
    await advanceBy(30_000);
    await settle();
    expect(isBlockedAccountActive()).toBe(false);
    expect(client.getQueryData(ORG_KEY)).toEqual(payload('a', 'running'));
    expect(getActiveSessionsQueryMetadata(query).terminalError).toBeNull();
    expect(client.getQueryState(ORG_LIST_KEY)?.isInvalidated).toBe(false);
    unsubscribe();
  });

  it('ignores a refusal whose tick becomes stale while canceling a paused retryer', async () => {
    client.setQueryData(ORG_KEY, payload('a', 'running'));
    client.setQueryData(ORG_LIST_KEY, [{ organizationId: 'org-1' }]);
    const pending = deferred<CachedActiveSessionsData>();
    const forbidden = Object.assign(new Error('forbidden'), {
      data: {
        code: 'FORBIDDEN',
        httpStatus: 403,
        accountBlocked: true,
        accountBlockedReason: 'account_blocked',
      },
    });
    tagDispatchSession(forbidden);
    const queryFn = vi.fn<QueryFn>().mockReturnValue(pending.promise);
    await render({ enabled: true, visible: false, connected: true, queryFn, queryKey: ORG_KEY });
    await render({ enabled: true, visible: true, connected: true, queryFn, queryKey: ORG_KEY });
    expect(queryFn).toHaveBeenCalledTimes(1);

    onlineManager.setOnline(false);
    const observerQueryFn = vi.fn<QueryFn>().mockReturnValue(new Promise(() => undefined));
    const observer = new QueryObserver(client, {
      queryKey: ORG_KEY,
      queryFn: observerQueryFn,
      staleTime: 0,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    const query = client.getQueryCache().find({ queryKey: ORG_KEY, exact: true });
    expect(query?.state.fetchStatus).toBe('paused');

    const originalCancel = client.cancelQueries.bind(client);
    const cancelSpy = vi.spyOn(client, 'cancelQueries').mockImplementationOnce(async filters => {
      bumpAuthEpoch();
      state.authEpoch = currentAuthEpoch();
      await originalCancel(filters);
    });
    pending.reject(forbidden);
    await settle();

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(isBlockedAccountActive()).toBe(false);
    expect(client.getQueryData(ORG_KEY)).toEqual(payload('a', 'running'));
    expect(getActiveSessionsQueryMetadata(query).terminalError).toBeNull();
    expect(client.getQueryState(ORG_LIST_KEY)?.isInvalidated).toBe(false);
    expect(observerQueryFn).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('reports a force-update refusal while an authoritative refetch is in flight', async () => {
    const listener = vi.fn<() => void>();
    const unsubscribeRecheck = subscribeToForceUpdateRecheck(listener);
    try {
      client.setQueryData(ORG_KEY, payload('a', 'running'));
      const pollPending = deferred<CachedActiveSessionsData>();
      const updateRequired = Object.assign(new Error('update required'), {
        data: { code: 'FORBIDDEN', httpStatus: 403, upstreamCode: 'app_update_required' },
      });
      const queryFn = vi.fn<QueryFn>().mockReturnValue(pollPending.promise);
      await render({ enabled: true, visible: false, connected: true, queryFn, queryKey: ORG_KEY });
      await render({ enabled: true, visible: true, connected: true, queryFn, queryKey: ORG_KEY });
      expect(queryFn).toHaveBeenCalledTimes(1);

      const observerPending = deferred<CachedActiveSessionsData>();
      const observerQueryFn = vi.fn<QueryFn>().mockReturnValue(observerPending.promise);
      const observer = new QueryObserver(client, {
        queryKey: ORG_KEY,
        queryFn: observerQueryFn,
        staleTime: Infinity,
      });
      const unsubscribeObserver = observer.subscribe(() => undefined);
      const refetch = observer.refetch();
      const query = client.getQueryCache().find({ queryKey: ORG_KEY, exact: true });
      expect(query?.state.fetchStatus).toBe('fetching');

      pollPending.reject(updateRequired);
      await settle();

      expect(queryFn).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(query?.state.fetchStatus).toBe('fetching');
      expect(observerQueryFn).toHaveBeenCalledTimes(1);
      expect(client.getQueryData(ORG_KEY)).toEqual(payload('a', 'running'));

      observerPending.resolve(payload('a', 'idle'));
      await act(async () => {
        await refetch;
      });
      expect(client.getQueryData(ORG_KEY)).toEqual(payload('a', 'idle'));
      expect(listener).toHaveBeenCalledTimes(1);
      unsubscribeObserver();
    } finally {
      unsubscribeRecheck();
    }
  });

  it('reports a force-update refusal from a floor poll exactly once', async () => {
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribeToForceUpdateRecheck(listener);
    try {
      client.setQueryData(QUERY_KEY, payload('a', 'running'));
      const updateRequired = Object.assign(new Error('update required'), {
        data: { code: 'FORBIDDEN', httpStatus: 403, upstreamCode: 'app_update_required' },
      });
      const queryFn = vi.fn<QueryFn>().mockRejectedValue(updateRequired);
      await render({ enabled: true, visible: true, connected: true, queryFn });
      await advanceBy(30_000);
      await settle();
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it('never overwrites a payload a writer landed while the poll was in flight', async () => {
    // The poll bypasses React Query's fetch path, so it is not covered by the
    // live-sync writer's `cancelQueries`. A socket write / pull-to-refresh that
    // resolves first owns the cache; the poll's older snapshot must yield.
    const initial = payload('a', 'running');
    client.setQueryData(QUERY_KEY, initial);
    const pending = deferred<CachedActiveSessionsData>();
    const queryFn = vi.fn<QueryFn>().mockReturnValue(pending.promise);
    await render({ enabled: true, visible: true, connected: true, queryFn });
    await advanceBy(30_000);
    expect(queryFn).toHaveBeenCalledTimes(1);

    const newer = payload('a', 'question');
    client.setQueryData(QUERY_KEY, newer);
    // React Query's structural sharing stores its own object, so compare
    // against the reference the cache actually holds after the write.
    const written = client.getQueryData(QUERY_KEY);
    const { events, unsubscribe } = subscribeToCacheEvents();

    // The poll's response arrives last, carrying the older snapshot.
    pending.resolve(payload('a', 'idle'));
    await settle();

    expect(client.getQueryData(QUERY_KEY)).toBe(written);
    expect(events).toHaveLength(0);
    unsubscribe();
  });

  it('aborts the in-flight request when the surface is left, and the stale tick writes nothing', async () => {
    const initial = payload('a', 'running');
    client.setQueryData(QUERY_KEY, initial);
    const pending = deferred<CachedActiveSessionsData>();
    const signals: (AbortSignal | undefined)[] = [];
    const queryFn = (async (context: { signal?: AbortSignal }) => {
      signals.push(context.signal);
      const snapshot = await pending.promise;
      return snapshot;
    }) as unknown as QueryFn;
    await render({ enabled: true, visible: true, connected: true, queryFn });
    await advanceBy(30_000);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    await render({ enabled: true, visible: false, connected: true, queryFn });
    expect(signals[0]?.aborted).toBe(true);

    const { events, unsubscribe } = subscribeToCacheEvents();
    pending.resolve(payload('a', 'idle'));
    await settle();

    expect(client.getQueryData(QUERY_KEY)).toBe(initial);
    expect(events).toHaveLength(0);
    unsubscribe();
  });

  it('backs off repeated disconnected failures up to the 60s cap', async () => {
    // Non-zero jitter values prove the delay includes Math.random() and that
    // the full jittered delay is capped at 60s: 0.999 at the 60s ceiling gives
    // 59.97s, where an uncapped 80s ceiling would give 79.96s and a jitter
    // multiplied by the ceiling instead of half of it would give 89.94s.
    vi.spyOn(Math, 'random')
      .mockReturnValueOnce(0.5)
      .mockReturnValueOnce(0.5)
      .mockReturnValueOnce(0.999)
      .mockReturnValue(0.999);
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    const queryFn = vi.fn<QueryFn>().mockRejectedValue(new Error('offline'));
    await render({ enabled: true, visible: true, connected: false, queryFn });

    await advanceBy(9_999);
    expect(queryFn).toHaveBeenCalledTimes(0);
    await advanceBy(1);
    expect(queryFn).toHaveBeenCalledTimes(1);

    // Failure 1: ceiling 20s, jitter 0.5 => 10s + 5s = 15s delay.
    await advanceBy(14_999);
    expect(queryFn).toHaveBeenCalledTimes(1);
    await advanceBy(1);
    expect(queryFn).toHaveBeenCalledTimes(2);

    // Failure 2: ceiling 40s, jitter 0.5 => 20s + 10s = 30s delay.
    await advanceBy(29_999);
    expect(queryFn).toHaveBeenCalledTimes(2);
    await advanceBy(1);
    expect(queryFn).toHaveBeenCalledTimes(3);

    // Failure 3: ceiling capped at 60s, jitter 0.999 => 30s + 29.97s = 59.97s.
    // The tick must not fire at the unjittered 30s floor.
    await advanceBy(29_999);
    expect(queryFn).toHaveBeenCalledTimes(3);
    await advanceBy(29_970);
    expect(queryFn).toHaveBeenCalledTimes(3);
    await advanceBy(1);
    expect(queryFn).toHaveBeenCalledTimes(4);

    // Subsequent failures stay at the 60s ceiling with the same jitter.
    await advanceBy(59_969);
    expect(queryFn).toHaveBeenCalledTimes(4);
    await advanceBy(1);
    expect(queryFn).toHaveBeenCalledTimes(5);
  });

  it('restores the 10s disconnected cadence after a successful poll', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    const queryFn = vi
      .fn<QueryFn>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(payload('a', 'running'));
    await render({ enabled: true, visible: true, connected: false, queryFn });

    await advanceBy(10_000);
    expect(queryFn).toHaveBeenCalledTimes(1);
    // Failure 1 with jitter 0.5: ceiling 20s => 15s delay.
    await advanceBy(14_999);
    expect(queryFn).toHaveBeenCalledTimes(1);
    await advanceBy(1);
    expect(queryFn).toHaveBeenCalledTimes(2);
    // Failure 2 with jitter 0.5: ceiling 40s => 30s delay.
    await advanceBy(29_999);
    expect(queryFn).toHaveBeenCalledTimes(2);
    await advanceBy(1);
    expect(queryFn).toHaveBeenCalledTimes(3);

    // The success reset the failure count, so the next tick is 10s away.
    await advanceBy(9_999);
    expect(queryFn).toHaveBeenCalledTimes(3);
    await advanceBy(1);
    expect(queryFn).toHaveBeenCalledTimes(4);
  });

  it('keeps the 30s connected cadence across failures', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    const queryFn = vi.fn<QueryFn>().mockRejectedValue(new Error('offline'));
    await render({ enabled: true, visible: true, connected: true, queryFn });

    await advanceBy(30_000);
    expect(queryFn).toHaveBeenCalledTimes(1);
    await advanceBy(29_999);
    expect(queryFn).toHaveBeenCalledTimes(1);
    await advanceBy(1);
    expect(queryFn).toHaveBeenCalledTimes(2);
    await advanceBy(30_000);
    expect(queryFn).toHaveBeenCalledTimes(3);
  });

  it('stops polling when hidden while a failing tick is in flight', async () => {
    client.setQueryData(QUERY_KEY, payload('a', 'running'));
    const pending = deferred<CachedActiveSessionsData>();
    const queryFn = vi.fn<QueryFn>().mockReturnValue(pending.promise);
    await render({ enabled: true, visible: true, connected: true, queryFn });
    await advanceBy(30_000);
    expect(queryFn).toHaveBeenCalledTimes(1);

    await render({ enabled: true, visible: false, connected: true, queryFn });
    pending.reject(new Error('offline'));
    await settle();
    await advanceBy(120_000);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('re-arms cleanly after an aborted in-flight tick', async () => {
    // The aborted tick must not leave the in-flight flag set, or the interval
    // the next effect arms would skip its ticks until the stale request
    // settled.
    const initial = payload('a', 'running');
    client.setQueryData(QUERY_KEY, initial);
    const pending = deferred<CachedActiveSessionsData>();
    const queryFn = vi.fn<QueryFn>().mockReturnValue(pending.promise);
    await render({ enabled: true, visible: true, connected: true, queryFn });
    await advanceBy(30_000);
    expect(queryFn).toHaveBeenCalledTimes(1);

    await render({ enabled: true, visible: false, connected: true, queryFn });
    await render({ enabled: true, visible: true, connected: true, queryFn });
    await advanceBy(30_000);

    expect(queryFn).toHaveBeenCalledTimes(2);
  });
});
