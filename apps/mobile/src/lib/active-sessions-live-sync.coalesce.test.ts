/* oxlint-disable max-lines -- one live-sync fixture owns the storm, backpressure and status-ordering cases */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { onlineManager } from '@tanstack/react-query';

import { setTelemetrySink, type TelemetryEvent } from '@/lib/telemetry/error-sink';
import { getActiveSessionsQueryMetadata } from '@/lib/query-client';

import {
  acceptScope,
  ActiveSessionsLiveSync,
  type CachedActiveSessionsData,
  flushQueryUpdates,
  makeCached,
  makeConnection,
  makeFakeQueryClient,
  makeQueryFn,
  QUERY_KEY,
  setupTimers,
  type SystemEvent,
} from '@/lib/active-sessions-live-sync.test-helpers';

setupTimers();

/** An already-fetched row: enriched, so no enrichment refresh competes here. */
const enriched = makeCached({ id: 'a1', createdAt: '2026-07-20T00:00:00.000Z' });
const statusUpdate: SystemEvent = {
  event: 'session.status.updated',
  data: {
    source: 'v2',
    sessionId: 'a1',
    previousStatus: 'running',
    status: 'idle',
    statusUpdatedAt: '2026-12-03T20:55:26.000Z',
    changedAt: '2026-12-03T20:55:26.000Z',
  },
};

/** One status write per index, with a distinct change time the cache keeps. */
function statusEvent(index: number): SystemEvent {
  const changedAt = `2026-12-03T20:55:26.${String(index).padStart(3, '0')}Z`;
  return {
    event: 'session.status.updated',
    data: {
      source: 'v2',
      sessionId: 'a1',
      previousStatus: 'running',
      status: index % 2 === 0 ? 'idle' : 'running',
      statusUpdatedAt: changedAt,
      changedAt,
    },
  };
}

let sync: ActiveSessionsLiveSync | null = null;

afterEach(() => {
  sync?.detach();
  sync = null;
  setTelemetrySink(null);
});

function makeOwner(initial?: CachedActiveSessionsData) {
  const qc = makeFakeQueryClient(initial);
  const queryFn = makeQueryFn({ sessions: [enriched] });
  const connection = makeConnection();
  sync = new ActiveSessionsLiveSync({ connection, queryClient: qc, queryKey: QUERY_KEY, queryFn });
  sync.attach();
  return { qc, connection, owner: sync };
}

/** One event-loop turn, like one socket message delivered on its own task. */
async function nextTurn(): Promise<void> {
  await new Promise<void>(resolve => {
    setImmediate(resolve);
  });
}

/** Deliver `count` triggers, each on its own task: the shape of the storm. */
async function deliverStorm(deliver: (index: number) => void, count: number): Promise<void> {
  /* eslint-disable no-await-in-loop -- one trigger per task is the storm shape under test */
  for (let index = 0; index < count; index += 1) {
    deliver(index);
    await nextTurn();
  }
  /* eslint-enable no-await-in-loop */
}

const stormReasons = [
  'foreground',
  'reconnect',
  'cli-connected',
  'cli-disconnected',
  'manual',
] as const;

function stormReason(index: number): (typeof stormReasons)[number] {
  return stormReasons[index % stormReasons.length] ?? 'foreground';
}

describe('ActiveSessionsLiveSync — refresh storms', () => {
  it('collapses 150 reasons one turn apart into one replacement read', async () => {
    const { qc, owner } = makeOwner();
    owner.scheduleRefresh('foreground');
    await owner.getFetchQueue();
    expect(qc.fetchQueryCalls).toBe(1);

    // The storm arrives while the original read is in flight, one trigger per
    // task, which is the shape that produced one request per trigger.
    await deliverStorm(index => {
      owner.scheduleRefresh(stormReason(index));
    }, 150);
    // The read that was already running is not cancelled by the storm.
    expect(qc.fetchQueryCalls).toBe(1);

    qc.__triggerFetchResolve({ sessions: [enriched] });
    await owner.getFetchCompletion();
    await owner.getFetchQueue();
    // The original plus exactly one replacement.
    expect(qc.fetchQueryCalls).toBe(2);

    qc.__triggerFetchResolve({ sessions: [enriched] });
    await owner.getFetchCompletion();
    expect(qc.fetchQueryCalls).toBe(2);
    expect(owner.getPendingReasons()).toEqual(new Set());
    expect(
      getActiveSessionsQueryMetadata(qc.getQueryCache().find({ queryKey: QUERY_KEY, exact: true }))
        .acceptedRevision
    ).toBe(2);
  });

  it('coalesces 150 reasons that land before any read starts into one read', async () => {
    const { qc, owner } = makeOwner();
    for (let index = 0; index < 150; index += 1) {
      owner.scheduleRefresh(stormReason(index));
    }
    await owner.getFetchQueue();
    expect(qc.fetchQueryCalls).toBe(1);

    qc.__triggerFetchResolve({ sessions: [enriched] });
    await owner.getFetchCompletion();
    expect(qc.fetchQueryCalls).toBe(1);
    expect(owner.getPendingReasons()).toEqual(new Set());
  });

  it('publishes the first write at once and the last queued write after one replacement', async () => {
    const { qc, connection, owner } = makeOwner();
    await acceptScope(qc, owner, { sessions: [enriched] });
    const settledCalls = qc.fetchQueryCalls;
    owner.scheduleRefresh('foreground');
    await owner.getFetchQueue();
    expect(qc.fetchQueryCalls).toBe(settledCalls + 1);

    connection.__fireSystem(statusEvent(0));
    await owner.getWriteQueue();
    // The first write cancels the read and publishes at once.
    expect(qc.__getCached()?.sessions[0]?.status).toBe('idle');
    expect(qc.__getCached()?.sessions[0]?.statusUpdatedAt).toBe('2026-12-03T20:55:26.000Z');
    await owner.getFetchQueue();
    // Its cancel started exactly one replacement.
    expect(qc.fetchQueryCalls).toBe(settledCalls + 2);
    expect(qc.__hasPendingFetch()).toBe(true);

    await deliverStorm(index => {
      connection.__fireSystem(statusEvent(index + 1));
    }, 149);
    // Every later write waits for that replacement instead of restarting it.
    expect(qc.fetchQueryCalls).toBe(settledCalls + 2);

    qc.__triggerFetchResolve({ sessions: [enriched] });
    await owner.getFetchCompletion();
    await owner.getWriteQueue();
    await flushQueryUpdates();

    expect(qc.fetchQueryCalls).toBe(settledCalls + 2);
    // The late writes applied on top of the replacement's result; the last
    // writer wins.
    expect(qc.__getCached()?.sessions[0]?.statusUpdatedAt).toBe('2026-12-03T20:55:26.149Z');
    expect(qc.__getCached()?.sessions[0]?.status).toBe('running');
    expect(
      getActiveSessionsQueryMetadata(qc.getQueryCache().find({ queryKey: QUERY_KEY, exact: true }))
        .acceptedRevision
    ).toBe(2);
    expect(owner.getPendingReasons()).toEqual(new Set());
  });

  it('lets a first write cancel a refresh-only replacement and publish at once', async () => {
    const { qc, connection, owner } = makeOwner();
    await acceptScope(qc, owner, { sessions: [enriched] });
    const settledCalls = qc.fetchQueryCalls;
    owner.scheduleRefresh('foreground');
    await owner.getFetchQueue();
    // A second trigger during the read makes its tail start a refresh-only
    // replacement: no socket write canceled that read.
    owner.scheduleRefresh('reconnect');
    qc.__triggerFetchResolve({ sessions: [enriched] });
    await owner.getFetchCompletion();
    await owner.getFetchQueue();
    expect(qc.fetchQueryCalls).toBe(settledCalls + 2);

    // The later status change must not wait for a read no write canceled.
    connection.__fireSystem(statusUpdate);
    await owner.getWriteQueue();
    expect(qc.__getCached()?.sessions[0]?.status).toBe('idle');
    await owner.getFetchQueue();
    expect(qc.fetchQueryCalls).toBe(settledCalls + 3);

    qc.__triggerFetchResolve({ sessions: [enriched] });
    await owner.getFetchCompletion();
    expect(owner.getPendingReasons()).toEqual(new Set());
  });

  it('applies a write while the replacement is paused instead of waiting for it', async () => {
    const { qc, connection, owner } = makeOwner();
    await acceptScope(qc, owner, { sessions: [enriched] });
    const settledCalls = qc.fetchQueryCalls;
    owner.scheduleRefresh('foreground');
    await owner.getFetchQueue();

    // The first write cancels the read and applies. The replacement starts
    // while offline, so TanStack pauses it.
    onlineManager.setOnline(false);
    try {
      connection.__fireSystem(statusEvent(0));
      await owner.getWriteQueue();
      await owner.getFetchQueue();
      const query = qc.getQueryCache().find({ queryKey: QUERY_KEY, exact: true });
      expect(query?.state.fetchStatus).toBe('paused');

      // A later write must not sit behind the paused replacement.
      connection.__fireSystem(statusEvent(1));
      await flushQueryUpdates();
      expect(qc.__getCached()?.sessions[0]?.status).toBe('running');
      await owner.getWriteQueue();
      expect(qc.fetchQueryCalls).toBe(settledCalls + 2);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('applies a write after the bound and keeps it over a stale replacement', async () => {
    vi.useFakeTimers();
    const staleRow = makeCached({
      id: 'a1',
      status: 'idle',
      createdAt: '2026-07-20T00:00:00.000Z',
      statusUpdatedAt: '2026-12-03T20:55:26.000Z',
    });
    const { qc, connection, owner } = makeOwner();
    await acceptScope(qc, owner, { sessions: [enriched] });
    const settledCalls = qc.fetchQueryCalls;
    owner.scheduleRefresh('foreground');
    await owner.getFetchQueue();
    // The first write cancels and starts the replacement; the second waits.
    connection.__fireSystem(statusEvent(0));
    await owner.getWriteQueue();
    await owner.getFetchQueue();
    expect(qc.fetchQueryCalls).toBe(settledCalls + 2);

    connection.__fireSystem(statusEvent(1));
    await vi.advanceTimersByTimeAsync(0);
    // Inside the bound the queued write has not applied yet.
    expect(qc.__getCached()?.sessions[0]?.status).toBe('idle');
    await vi.advanceTimersByTimeAsync(1000);
    await owner.getWriteQueue();

    // The bound expired: the write applied and no other read started.
    expect(qc.__getCached()?.sessions[0]?.status).toBe('running');
    expect(qc.fetchQueryCalls).toBe(settledCalls + 2);

    // The replacement was sent before the write, so its snapshot is stale.
    // It must not erase the newer write.
    qc.__triggerFetchResolve({ sessions: [staleRow] });
    await owner.getFetchCompletion();

    expect(qc.__getCached()?.sessions[0]?.status).toBe('running');
    expect(qc.__getCached()?.sessions[0]?.statusUpdatedAt).toBe('2026-12-03T20:55:26.001Z');
    expect(
      getActiveSessionsQueryMetadata(qc.getQueryCache().find({ queryKey: QUERY_KEY, exact: true }))
        .acceptedRevision
    ).toBe(2);
    expect(qc.fetchQueryCalls).toBe(settledCalls + 2);
  });

  it('keeps a roster write over a replacement snapshot that predates it', async () => {
    vi.useFakeTimers();
    const rosterWrite: SystemEvent = {
      event: 'sessions.list',
      data: {
        sessions: [
          { id: 'a1', status: 'running', title: 'test', connectionId: 'c1' },
          { id: 'extra', status: 'running', title: 'Added live', connectionId: 'c1' },
        ],
      },
    };
    const { qc, connection, owner } = makeOwner();
    await acceptScope(qc, owner, { sessions: [enriched] });
    const settledCalls = qc.fetchQueryCalls;
    owner.scheduleRefresh('foreground');
    await owner.getFetchQueue();
    connection.__fireSystem(statusEvent(0));
    await owner.getWriteQueue();
    await owner.getFetchQueue();
    expect(qc.fetchQueryCalls).toBe(settledCalls + 2);

    connection.__fireSystem(rosterWrite);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    await owner.getWriteQueue();
    expect(qc.__getCached()?.sessions.map(row => row.id)).toEqual(['a1', 'extra']);

    // The replacement was sent before the roster write and does not list the
    // new row. The replay must keep the row the live write added.
    qc.__triggerFetchResolve({ sessions: [enriched] });
    await owner.getFetchCompletion();

    expect(qc.__getCached()?.sessions.map(row => row.id)).toEqual(['a1', 'extra']);
    expect(qc.__getCached()?.sessions[1]?.title).toBe('Added live');
    expect(
      getActiveSessionsQueryMetadata(qc.getQueryCache().find({ queryKey: QUERY_KEY, exact: true }))
        .acceptedRevision
    ).toBe(2);
    expect(qc.fetchQueryCalls).toBe(settledCalls + 2);
  });

  it('does not let a delayed status event beat a newer fetched row', async () => {
    const fetched = makeCached({
      id: 'a1',
      status: 'running',
      createdAt: '2026-07-20T00:00:00.000Z',
      statusUpdatedAt: '2026-12-03T20:55:30.000Z',
    });
    const staleStatus: SystemEvent = {
      event: 'session.status.updated',
      data: {
        source: 'v2',
        sessionId: 'a1',
        previousStatus: 'running',
        status: 'question',
        statusUpdatedAt: '2026-12-03T20:55:27.000Z',
        changedAt: '2026-12-03T20:55:27.000Z',
      },
    };
    const { qc, connection, owner } = makeOwner();
    await acceptScope(qc, owner, { sessions: [enriched] });
    const settledCalls = qc.fetchQueryCalls;
    owner.scheduleRefresh('foreground');
    await owner.getFetchQueue();
    // The first write cancels the read; the replacement is in flight.
    connection.__fireSystem(statusEvent(0));
    await owner.getWriteQueue();
    await owner.getFetchQueue();
    expect(qc.fetchQueryCalls).toBe(settledCalls + 2);

    // The delayed event waits behind the replacement, then must not undo the
    // newer status the server returned.
    connection.__fireSystem(staleStatus);
    await flushQueryUpdates();
    qc.__triggerFetchResolve({ sessions: [fetched] });
    await owner.getFetchCompletion();
    await owner.getWriteQueue();

    expect(qc.__getCached()?.sessions[0]?.status).toBe('running');
    expect(qc.__getCached()?.sessions[0]?.statusUpdatedAt).toBe('2026-12-03T20:55:30.000Z');
  });

  it('emits one fixed storm line and stays quiet for a single trigger', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    const { qc, owner } = makeOwner();

    owner.scheduleRefresh('foreground');
    await owner.getFetchQueue();
    owner.scheduleRefresh('reconnect');
    await nextTurn();
    qc.__triggerFetchResolve({ sessions: [enriched] });
    await owner.getFetchCompletion();
    await owner.getFetchQueue();
    // One trigger during an in-flight read is not a storm.
    expect(events).toEqual([]);
    qc.__triggerFetchResolve({ sessions: [enriched] });
    await owner.getFetchCompletion();

    owner.scheduleRefresh('foreground');
    await owner.getFetchQueue();
    await deliverStorm(index => {
      owner.scheduleRefresh(stormReason(index));
    }, 150);
    qc.__triggerFetchResolve({ sessions: [enriched] });
    await owner.getFetchCompletion();
    await owner.getFetchQueue();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: 'warning',
      message: 'Active sessions refresh storm',
      captureAsEvent: true,
      fingerprint: ['active-sessions-refresh-storm'],
    });
    expect(events[0]?.extra).toEqual({
      triggers: 150,
      coalesced: 149,
      replacements: 1,
      reasons: {
        enrichment: 0,
        'cli-connected': 30,
        'cli-disconnected': 30,
        reconnect: 30,
        manual: 30,
        foreground: 30,
        reconcile: 0,
      },
    });
    qc.__triggerFetchResolve({ sessions: [enriched] });
    await owner.getFetchCompletion();
  });
});
