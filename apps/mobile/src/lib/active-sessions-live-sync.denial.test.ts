import { QueryObserver } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import { getActiveSessionsQueryMetadata } from '@/lib/query-client';
import {
  ActiveSessionsLiveSync,
  flushQueryUpdates,
  makeActiveSessionsQueryKey,
  makeCached,
  makeConnection,
  makeFakeQueryClient,
  makeQueryFn,
  setupTimers,
  type SystemEvent,
} from '@/lib/active-sessions-live-sync.test-helpers';

setupTimers();

const ORG_KEY = makeActiveSessionsQueryKey('org-1');
const enriched = makeCached({ id: 'a1', createdAt: '2026-07-20T00:00:00.000Z' });
const forbidden = Object.assign(new Error('denied'), { data: { code: 'FORBIDDEN' } });

function rosterRow(id: string): SystemEvent {
  return {
    event: 'sessions.list',
    data: { sessions: [{ id, status: 'running', title: id, connectionId: 'c1' }] },
  };
}

function makeOwner(qc: ReturnType<typeof makeFakeQueryClient>) {
  const connection = makeConnection();
  const sync = new ActiveSessionsLiveSync({
    connection,
    queryClient: qc,
    queryKey: ORG_KEY,
    queryFn: makeQueryFn(),
  });
  sync.attach();
  return { connection, sync };
}

async function acceptScopeOnce(
  qc: ReturnType<typeof makeFakeQueryClient>,
  sync: ActiveSessionsLiveSync
) {
  sync.scheduleRefresh('manual');
  await sync.getFetchQueue();
  qc.__triggerFetchResolve({ sessions: [enriched] });
  await sync.getFetchCompletion();
}

/**
 * One foreground read is canceled by a write; the replacement is denied while
 * a later write waits for it. The denied scope must not apply that write.
 */
async function denyWithQueuedWrite(
  qc: ReturnType<typeof makeFakeQueryClient>,
  connection: ReturnType<typeof makeConnection>,
  sync: ActiveSessionsLiveSync
): Promise<void> {
  sync.scheduleRefresh('foreground');
  await sync.getFetchQueue();
  connection.__fireSystem(rosterRow('first'));
  await sync.getWriteQueue();
  await sync.getFetchQueue();

  connection.__fireSystem(rosterRow('queued'));
  await flushQueryUpdates();

  qc.__triggerFetchReject(forbidden);
  await sync.getFetchCompletion();
  await sync.getWriteQueue();
}

describe('ActiveSessionsLiveSync — a denied scope', () => {
  it('drops queued writes after an unobserved organization query is denied', async () => {
    const qc = makeFakeQueryClient();
    qc.setQueryData(ORG_KEY, { sessions: [enriched] });
    const { connection, sync } = makeOwner(qc);
    await acceptScopeOnce(qc, sync);

    await denyWithQueuedWrite(qc, connection, sync);

    // The unobserved organization query is removed with its rows.
    expect(qc.getQueryCache().find({ queryKey: ORG_KEY, exact: true })).toBeUndefined();
    expect(qc.getQueryData(ORG_KEY)).toBeUndefined();

    // An authorized retry the same scope accepts restores normal writes.
    sync.scheduleRefresh('manual');
    await sync.getFetchQueue();
    qc.__triggerFetchResolve({ sessions: [enriched] });
    await sync.getFetchCompletion();
    const query = qc.getQueryCache().find({ queryKey: ORG_KEY, exact: true });
    expect(getActiveSessionsQueryMetadata(query).acceptedRevision).toBe(1);

    connection.__fireSystem(rosterRow('after-retry'));
    await sync.getWriteQueue();
    expect(
      qc.getQueryData<{ sessions: { id: string }[] }>(ORG_KEY)?.sessions.map(row => row.id)
    ).toContain('after-retry');
    sync.detach();
  });

  it('drops queued writes after an observed organization query is denied', async () => {
    const qc = makeFakeQueryClient();
    qc.setQueryData(ORG_KEY, { sessions: [enriched] });
    const observer = new QueryObserver(qc, {
      queryKey: ORG_KEY,
      queryFn: makeQueryFn(),
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    const { connection, sync } = makeOwner(qc);
    await acceptScopeOnce(qc, sync);
    expect(qc.getQueryCache().find({ queryKey: ORG_KEY, exact: true })?.isActive()).toBe(true);

    await denyWithQueuedWrite(qc, connection, sync);

    // The observed query keeps its slot for the denial screen, but loses its
    // rows and gets no success state.
    const query = qc.getQueryCache().find({ queryKey: ORG_KEY, exact: true });
    expect(query).toBeDefined();
    expect(qc.getQueryData(ORG_KEY)).toBeUndefined();
    expect(getActiveSessionsQueryMetadata(query).terminalError?.kind).toBe('non-retryable');

    // An authorized retry the same scope accepts restores normal writes.
    sync.scheduleRefresh('manual');
    await sync.getFetchQueue();
    qc.__triggerFetchResolve({ sessions: [enriched] });
    await sync.getFetchCompletion();
    expect(
      getActiveSessionsQueryMetadata(qc.getQueryCache().find({ queryKey: ORG_KEY, exact: true }))
        .acceptedRevision
    ).toBe(2);

    connection.__fireSystem(rosterRow('after-retry'));
    await sync.getWriteQueue();
    expect(
      qc.getQueryData<{ sessions: { id: string }[] }>(ORG_KEY)?.sessions.map(row => row.id)
    ).toContain('after-retry');
    unsubscribe();
    sync.detach();
  });

  it('drops a write-queue drain after an external denial', async () => {
    const qc = makeFakeQueryClient();
    qc.setQueryData(ORG_KEY, { sessions: [enriched] });
    const { connection, sync } = makeOwner(qc);
    await acceptScopeOnce(qc, sync);

    // A screen or an invalidation starts the read, not live sync.
    const external = qc.query({ queryKey: ORG_KEY, staleTime: 0, queryFn: makeQueryFn() });
    await flushQueryUpdates();
    expect(qc.__hasPendingFetch()).toBe(true);
    qc.__triggerFetchReject(forbidden);
    await expect(external).rejects.toBe(forbidden);

    // The unobserved denied query was removed; the gate must survive that.
    expect(qc.getQueryCache().find({ queryKey: ORG_KEY, exact: true })).toBeUndefined();
    connection.__fireSystem(rosterRow('after-external'));
    await sync.getWriteQueue();
    expect(qc.getQueryData(ORG_KEY)).toBeUndefined();
    sync.detach();
  });

  it('reopens writes after a successful external retry', async () => {
    const qc = makeFakeQueryClient();
    qc.setQueryData(ORG_KEY, { sessions: [enriched] });
    const { connection, sync } = makeOwner(qc);
    await acceptScopeOnce(qc, sync);

    await denyWithQueuedWrite(qc, connection, sync);
    expect(qc.getQueryData(ORG_KEY)).toBeUndefined();

    // An external read, not started by live sync, is accepted; it must clear
    // the denial and let socket writes apply again.
    const external = qc.query({ queryKey: ORG_KEY, queryFn: makeQueryFn() });
    await flushQueryUpdates();
    qc.__triggerFetchResolve({ sessions: [enriched] });
    await expect(external).resolves.toEqual({ sessions: [enriched] });

    connection.__fireSystem(rosterRow('after-external-retry'));
    await sync.getWriteQueue();
    expect(
      qc.getQueryData<{ sessions: { id: string }[] }>(ORG_KEY)?.sessions.map(row => row.id)
    ).toContain('after-external-retry');
    sync.detach();
  });
});
