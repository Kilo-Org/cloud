import { describe, expect, it, vi } from 'vitest';

import { getActiveSessionsQueryMetadata } from '@/lib/query-client';

import {
  ActiveSessionsLiveSync,
  makeCached,
  makeConnection,
  makeFakeQueryClient,
  makeQueryFn,
  QUERY_KEY,
  setupTimers,
} from '@/lib/active-sessions-live-sync.test-helpers';

setupTimers();

describe('ActiveSessionsLiveSync — reconnect (onConnectionChange rising edge)', () => {
  it('triggers exactly one refresh per false → true transition', async () => {
    const conn = makeConnection();
    conn.__setConnected(false);
    const qc = makeFakeQueryClient();
    const queryFn = makeQueryFn();
    const sync = new ActiveSessionsLiveSync({
      connection: conn,
      queryClient: qc,
      queryKey: QUERY_KEY,
      queryFn,
    });
    sync.attach();
    conn.__fireConnection(true);
    await sync.getFetchQueue();
    expect(queryFn).toHaveBeenCalledTimes(1);
    conn.__fireConnection(true);
    expect(queryFn).toHaveBeenCalledTimes(1);
    conn.__fireConnection(false);
    expect(queryFn).toHaveBeenCalledTimes(1);
    conn.__fireConnection(true);
    // A rising edge during a read is served by the one replacement that read
    // leaves, not by cancelling it and starting from scratch.
    expect(queryFn).toHaveBeenCalledTimes(1);
    qc.__triggerFetchResolve({ sessions: [] });
    await sync.getFetchCompletion();
    await sync.getFetchQueue();
    expect(queryFn).toHaveBeenCalledTimes(2);
    const query = qc.getQueryCache().find({ queryKey: QUERY_KEY, exact: true });
    expect(getActiveSessionsQueryMetadata(query).acceptedRevision).toBe(1);
    qc.__triggerFetchResolve({ sessions: [] });
    await sync.getFetchCompletion();
    expect(sync.getPendingReasons()).toEqual(new Set());
    expect(getActiveSessionsQueryMetadata(query).acceptedRevision).toBe(2);
  });

  it('release-then-retain still produces exactly one refresh per rising edge', async () => {
    // release-then-retain via re-attach: the plan covers the case where
    // a previous retain is fully released and a new retain starts the
    // connection back up. The rising-edge detector must not fire on
    // mount-with-already-connected state.
    const release = vi.fn();
    const retain = vi.fn(() => release);
    const conn = makeConnection({ retain });
    conn.__setConnected(false);
    const qc = makeFakeQueryClient();
    const queryFn = makeQueryFn();
    const sync = new ActiveSessionsLiveSync({
      connection: conn,
      queryClient: qc,
      queryKey: QUERY_KEY,
      queryFn,
    });
    const detach1 = sync.attach();
    detach1();
    expect(release).toHaveBeenCalledTimes(1);
    conn.__setConnected(true);
    sync.attach();
    conn.__fireConnection(true);
    await sync.getFetchQueue();
    expect(queryFn).toHaveBeenCalledTimes(0);
    conn.__setConnected(false);
    conn.__fireConnection(false);
    conn.__fireConnection(true);
    await sync.getFetchQueue();
    expect(queryFn).toHaveBeenCalledTimes(1);
  });
});

describe('ActiveSessionsLiveSync — scheduled fetch publishes its result', () => {
  it('publishes the fetched payload and advances the accepted revision once', async () => {
    const conn = makeConnection();
    const qc = makeFakeQueryClient();
    const fetched = { sessions: [makeCached({ id: 'fetched', createdOnPlatform: 'cli' })] };
    const queryFn = makeQueryFn(fetched);
    const sync = new ActiveSessionsLiveSync({
      connection: conn,
      queryClient: qc,
      queryKey: QUERY_KEY,
      queryFn,
    });
    sync.attach();
    sync.scheduleRefresh('reconnect');
    await sync.getFetchQueue();
    expect(queryFn).toHaveBeenCalledTimes(1);
    const query = qc.getQueryCache().find({ queryKey: QUERY_KEY, exact: true });
    expect(getActiveSessionsQueryMetadata(query).acceptedRevision).toBe(0);
    qc.__triggerFetchResolve(fetched);
    await sync.getFetchCompletion();
    expect(qc.__getCached()).toEqual(fetched);
    expect(sync.getPendingReasons()).toEqual(new Set());
    expect(getActiveSessionsQueryMetadata(query).acceptedRevision).toBe(1);
  });
});
