/* oxlint-disable max-lines -- one live-sync fixture owns attach, cache and connection-event contracts */
import { describe, expect, it, vi } from 'vitest';

import {
  acceptScope,
  ActiveSessionsLiveSync,
  deferred,
  makeCached,
  makeConnection,
  makeFakeQueryClient,
  makeQueryFn,
  QUERY_KEY,
  setupTimers,
  type SystemEvent,
} from '@/lib/active-sessions-live-sync.test-helpers';

setupTimers();

describe('ActiveSessionsLiveSync — attach / detach', () => {
  it('retains the connection on attach and ignores socket writes after detach', async () => {
    const release = vi.fn();
    const conn = makeConnection({ retain: vi.fn(() => release) });
    const qc = makeFakeQueryClient();
    const sync = new ActiveSessionsLiveSync({
      connection: conn,
      queryClient: qc,
      queryKey: QUERY_KEY,
      queryFn: makeQueryFn(),
    });
    const detach = sync.attach();
    expect(conn.retain).toHaveBeenCalledTimes(1);
    expect(conn.onSystemEvent).toHaveBeenCalledTimes(1);
    expect(conn.onConnectionChange).toHaveBeenCalledTimes(1);
    detach();
    expect(release).toHaveBeenCalledTimes(1);
    conn.__fireSystem({ event: 'sessions.list', data: { sessions: [makeCached()] } });
    await sync.getWriteQueue();
    expect(qc.__getCached()).toEqual({ sessions: [] });
  });

  it('does not publish a queued write after detach', async () => {
    const conn = makeConnection();
    const qc = makeFakeQueryClient();
    const sync = new ActiveSessionsLiveSync({
      connection: conn,
      queryClient: qc,
      queryKey: QUERY_KEY,
      queryFn: makeQueryFn(),
    });
    sync.attach();
    const blockedWrite = deferred<undefined>();
    vi.spyOn(qc, 'cancelQueries').mockImplementationOnce(async () => {
      await blockedWrite.promise;
    });
    conn.__fireSystem({
      event: 'sessions.list',
      data: { sessions: [{ id: 'first', status: 'running', title: 'First' }] },
    });
    conn.__fireSystem({
      event: 'sessions.list',
      data: { sessions: [{ id: 'queued', status: 'running', title: 'Queued' }] },
    });
    sync.detach();
    blockedWrite.resolve(undefined);
    await sync.getWriteQueue();
    expect(qc.__getCached()).toEqual({ sessions: [] });
  });

  it('keeps queued work fenced after detach and re-attach', async () => {
    const conn = makeConnection();
    const createdAt = '2026-07-20T00:00:00.000Z';
    const current = makeCached({ id: 'current', connectionId: 'c2', createdAt });
    const qc = makeFakeQueryClient({ sessions: [current] });
    const sync = new ActiveSessionsLiveSync({
      connection: conn,
      queryClient: qc,
      queryKey: QUERY_KEY,
      queryFn: makeQueryFn(),
    });
    const detach = sync.attach();
    await acceptScope(qc, sync, { sessions: [current] });
    const published: string[][] = [];
    qc.getQueryCache().subscribe(event => {
      if (event.type === 'updated' && event.action.type === 'success') {
        published.push(qc.__getCached()?.sessions.map(session => session.id) ?? []);
      }
    });
    const blockedWrite = deferred<undefined>();
    const reachedCancel = deferred<undefined>();
    vi.spyOn(qc, 'cancelQueries').mockImplementationOnce(async () => {
      reachedCancel.resolve(undefined);
      await blockedWrite.promise;
    });
    conn.__fireSystem({
      event: 'sessions.list',
      data: {
        sessions: [
          {
            id: 'stale',
            status: 'running',
            title: 'Stale',
            connectionId: 'c1',
            createdAt: '2026-07-20T00:00:00.000Z',
          },
        ],
      },
    });
    await reachedCancel.promise;

    detach();
    sync.attach();
    conn.__fireSystem({
      event: 'sessions.heartbeat',
      data: {
        connectionId: 'c2',
        sessions: [
          {
            id: 'current',
            status: 'idle',
            title: 'Current',
          },
        ],
      },
    });
    blockedWrite.resolve(undefined);
    await sync.getWriteQueue();

    expect(published).toEqual([['current']]);
    expect(qc.__getCached()?.sessions.map(session => session.id)).toEqual(['current']);
    expect(sync.getPendingReasons()).toEqual(new Set());
  });

  it('does not publish or re-kick an in-flight fetch after detach', async () => {
    const conn = makeConnection();
    const qc = makeFakeQueryClient();
    const sync = new ActiveSessionsLiveSync({
      connection: conn,
      queryClient: qc,
      queryKey: QUERY_KEY,
      queryFn: makeQueryFn(),
    });
    sync.attach();
    sync.scheduleRefresh('reconnect');
    await sync.getFetchQueue();
    sync.scheduleRefresh('cli-connected');
    sync.detach();
    await sync.getFetchCompletion();
    await Promise.resolve();
    expect(sync.getPendingReasons()).toEqual(new Set());
    expect(qc.fetchQueryCalls).toBe(1);
    expect(qc.__getCached()).toEqual({ sessions: [] });
  });
});

describe('ActiveSessionsLiveSync — sessions.list', () => {
  it('replaces the cache with the snapshot (root filter applied)', async () => {
    const conn = makeConnection();
    const qc = makeFakeQueryClient();
    qc.__setCached({ sessions: [makeCached({ id: 'old' })] });
    const sync = new ActiveSessionsLiveSync({
      connection: conn,
      queryClient: qc,
      queryKey: QUERY_KEY,
      queryFn: makeQueryFn(),
    });
    sync.attach();
    const event: SystemEvent = {
      event: 'sessions.list',
      data: {
        sessions: [
          { id: 'a', status: 'running', title: 'A', connectionId: 'c1' },
          {
            id: 'child',
            status: 'running',
            title: 'Child',
            connectionId: 'c1',
            parentSessionId: 'a',
          },
        ],
      },
    };
    conn.__fireSystem(event);
    await sync.getWriteQueue();
    expect(qc.__getCached()?.sessions.map(s => s.id)).toEqual(['a']);
  });
});

describe('ActiveSessionsLiveSync — sessions.heartbeat', () => {
  it('merges a heartbeat into the cache', async () => {
    const conn = makeConnection();
    const qc = makeFakeQueryClient();
    qc.__setCached({ sessions: [makeCached({ id: 'x', connectionId: 'c2' })] });
    const sync = new ActiveSessionsLiveSync({
      connection: conn,
      queryClient: qc,
      queryKey: QUERY_KEY,
      queryFn: makeQueryFn(),
    });
    sync.attach();
    const event: SystemEvent = {
      event: 'sessions.heartbeat',
      data: {
        connectionId: 'c1',
        sessions: [{ id: 'a', status: 'running', title: 'A' }],
      },
    };
    conn.__fireSystem(event);
    await sync.getWriteQueue();
    expect(qc.__getCached()?.sessions.map(s => `${s.id}/${s.connectionId}`)).toEqual([
      'a/c1',
      'x/c2',
    ]);
  });

  it('a heartbeat that omits a previously-reported session drops it', async () => {
    const conn = makeConnection();
    const qc = makeFakeQueryClient();
    qc.__setCached({
      sessions: [makeCached({ id: 'a' }), makeCached({ id: 'b' })],
    });
    const sync = new ActiveSessionsLiveSync({
      connection: conn,
      queryClient: qc,
      queryKey: QUERY_KEY,
      queryFn: makeQueryFn(),
    });
    sync.attach();
    const event: SystemEvent = {
      event: 'sessions.heartbeat',
      data: {
        connectionId: 'c1',
        sessions: [{ id: 'a', status: 'running', title: 'A' }],
      },
    };
    conn.__fireSystem(event);
    await sync.getWriteQueue();
    expect(qc.__getCached()?.sessions.map(s => s.id)).toEqual(['a']);
  });

  it('does not notify query-cache subscribers on a steady-state heartbeat', async () => {
    const conn = makeConnection();
    const current = makeCached({
      id: 'a',
      connectionId: 'c1',
      status: 'running',
      title: 'A',
      createdOnPlatform: 'cli',
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-02T00:00:00Z',
    });
    const payload = { sessions: [current] };
    const qc = makeFakeQueryClient(payload);
    const sync = new ActiveSessionsLiveSync({
      connection: conn,
      queryClient: qc,
      queryKey: QUERY_KEY,
      queryFn: makeQueryFn(payload),
    });
    sync.attach();
    await acceptScope(qc, sync, payload);
    const initial = qc.__getCached();
    const notifications: unknown[] = [];
    const unsubscribe = qc.getQueryCache().subscribe(event => {
      if (event.type === 'updated') {
        notifications.push(event);
      }
    });
    try {
      conn.__fireSystem({
        event: 'sessions.heartbeat',
        data: {
          connectionId: 'c1',
          sessions: [{ id: 'a', status: 'running', title: 'A' }],
        },
      });
      await sync.getWriteQueue();
      expect(notifications).toEqual([]);
      expect(qc.__getCached()).toBe(initial);
      expect(qc.__getCached()?.sessions[0]).toBe(current);
    } finally {
      unsubscribe();
    }
  });
});

describe('ActiveSessionsLiveSync — cli.disconnected', () => {
  it('drops the connection rows and schedules a refresh (queryFn actually invoked)', async () => {
    const conn = makeConnection();
    const qc = makeFakeQueryClient();
    qc.__setCached({
      sessions: [
        makeCached({ id: 'a', connectionId: 'c1' }),
        makeCached({ id: 'b', connectionId: 'c2' }),
      ],
    });
    const queryFn = makeQueryFn({ sessions: [] });
    const sync = new ActiveSessionsLiveSync({
      connection: conn,
      queryClient: qc,
      queryKey: QUERY_KEY,
      queryFn,
    });
    sync.attach();
    const event: SystemEvent = {
      event: 'cli.disconnected',
      data: { connectionId: 'c1' },
    };
    conn.__fireSystem(event);
    await sync.getWriteQueue();
    expect(qc.__getCached()?.sessions.map(s => s.id)).toEqual(['b']);
    await sync.getFetchQueue();
    expect(qc.__hasPendingFetch()).toBe(true);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });
});

describe('ActiveSessionsLiveSync — cli.connected', () => {
  it('schedules a refresh without a cache write', async () => {
    const conn = makeConnection();
    const qc = makeFakeQueryClient();
    qc.__setCached({ sessions: [makeCached({ id: 'a' })] });
    const queryFn = makeQueryFn();
    const sync = new ActiveSessionsLiveSync({
      connection: conn,
      queryClient: qc,
      queryKey: QUERY_KEY,
      queryFn,
    });
    sync.attach();
    const seeded = qc.__getCached()?.sessions[0];
    const event: SystemEvent = {
      event: 'cli.connected',
      data: { connectionId: 'c1' },
    };
    conn.__fireSystem(event);
    await sync.getWriteQueue();
    await sync.getFetchQueue();
    expect(qc.__getCached()?.sessions[0]).toBe(seeded);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('ignores a malformed payload', async () => {
    const conn = makeConnection();
    const qc = makeFakeQueryClient();
    const queryFn = makeQueryFn();
    const sync = new ActiveSessionsLiveSync({
      connection: conn,
      queryClient: qc,
      queryKey: QUERY_KEY,
      queryFn,
    });
    sync.attach();
    const event: SystemEvent = { event: 'cli.connected', data: { connectionId: 42 } };
    conn.__fireSystem(event);
    await Promise.resolve();
    expect(sync.getPendingReasons()).toEqual(new Set());
    expect(queryFn).not.toHaveBeenCalled();
  });
});
