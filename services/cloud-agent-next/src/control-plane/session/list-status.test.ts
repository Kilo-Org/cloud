import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeTime } from 'ulid';
import {
  publishCloudAgentSessionStatusSchema,
  type PublishCloudAgentSessionStatusParams,
  type SessionLiveSummary,
} from '@kilocode/session-ingest-contracts';
import {
  createSessionListStatusOutbox,
  deriveSessionListStatus,
  LIST_STATUS_RETRY_MS,
  LIST_STATUS_REFRESH_MS,
  LIST_STATUS_SUMMARY_REFRESH_MS,
} from './list-status.js';

vi.mock('../../logger.js', () => ({
  logger: { warn: vi.fn(), withFields: () => ({ warn: vi.fn() }) },
}));

const identity = {
  sessionId: `ses_${'a'.repeat(26)}`,
  kiloUserId: 'oauth/status-test',
  cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
} satisfies Pick<
  PublishCloudAgentSessionStatusParams,
  'sessionId' | 'kiloUserId' | 'cloudAgentSessionId'
>;

function fixture() {
  const values = new Map<string, unknown>();
  const storage = {
    kv: {
      get: (key: string) => values.get(key),
      put: (key: string, value: unknown) => {
        values.set(key, structuredClone(value));
      },
      delete: (key: string) => values.delete(key),
    },
  } as Pick<DurableObjectStorage, 'kv'>;
  const publish = vi.fn(async (_update: PublishCloudAgentSessionStatusParams): Promise<void> => {});
  return { values, storage, publish, outbox: createSessionListStatusOutbox({ storage, publish }) };
}

afterEach(() => vi.useRealTimers());

describe('session-list status', () => {
  const idle = {
    messages: [],
    nativeStatus: undefined,
    pendingInteractions: undefined,
    routeState: 'ready',
  };

  it.each(['queued', 'accepted'] as const)(
    'shows %s work as busy, including preparation',
    state => {
      expect(
        deriveSessionListStatus({ ...idle, messages: [{ state }], routeState: 'preparing' })
      ).toBe('busy');
    }
  );
  it('uses native status for autonomous work without a Cloud message', () => {
    expect(deriveSessionListStatus({ ...idle, nativeStatus: 'busy' })).toBe('busy');
    expect(deriveSessionListStatus({ ...idle, nativeStatus: 'retry' })).toBe('retry');
    expect(deriveSessionListStatus({ ...idle, nativeStatus: 'offline' })).toBe('retry');
  });
  it('shows pending input even when a turn has settled', () => {
    const pendingInteractions = { revision: 1, questions: [{}], permissions: [] };
    expect(deriveSessionListStatus({ ...idle, pendingInteractions })).toBe('question');
    expect(
      deriveSessionListStatus({
        ...idle,
        pendingInteractions: { ...pendingInteractions, permissions: [{}] },
      })
    ).toBe('permission');
    expect(deriveSessionListStatus(idle)).toBe('idle');
  });
  it('does not leave a genuine failure looking busy or waiting for an unanswerable request', () => {
    expect(deriveSessionListStatus({ ...idle, routeState: 'failed', nativeStatus: 'busy' })).toBe(
      'failed'
    );
    expect(
      deriveSessionListStatus({
        ...idle,
        messages: [{ state: 'failed' }],
        pendingInteractions: { revision: 1, questions: [{}], permissions: [] },
      })
    ).toBe('failed');
    expect(deriveSessionListStatus({ ...idle, messages: [{ state: 'cancelled' }] })).toBe('idle');
    expect(
      deriveSessionListStatus({ ...idle, messages: [{ state: 'failed' }], nativeStatus: 'busy' })
    ).toBe('busy');
  });
});

describe('session-list status outbox', () => {
  it.each([null, { update: { status: 'busy' }, dueAt: 0 }, { unexpected: 'old shape' }])(
    'discards malformed stored state and rebuilds it from the current session (%j)',
    async raw => {
      const { outbox, values, publish } = fixture();
      values.set('session_list_status', raw);
      expect(outbox.nextDueAt()).toBeNull();
      expect(values.size).toBe(0);
      outbox.record(identity, 'busy', 1000);
      await outbox.repair(1000);
      expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'busy' }));
    }
  );

  it('mirrors the same committed snapshot into the hosted summary after the ingest publish', async () => {
    const { storage, publish } = fixture();
    const calls: string[] = [];
    const publishMetadata = vi.fn(async () => {
      calls.push('metadata');
    });
    const outbox = createSessionListStatusOutbox({
      storage,
      publish: async update => {
        calls.push('ingest');
        await publish(update);
      },
      publishMetadata,
    });
    outbox.record(identity, 'busy', 1000, { activityAt: 900 });
    await outbox.repair(1000);
    expect(calls).toEqual(['ingest', 'metadata']);
    expect(publishMetadata).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: 'busy', lastActivityAt: new Date(900).toISOString() })
    );
  });

  it('keeps the ingest publication delivered when the hosted mirror fails', async () => {
    const { storage, publish, values } = fixture();
    const outbox = createSessionListStatusOutbox({
      storage,
      publish,
      publishMetadata: async () => {
        throw new Error('mirror unavailable');
      },
    });
    outbox.record(identity, 'busy', 1000);
    await outbox.repair(1000);
    expect(publish).toHaveBeenCalledOnce();
    expect(values.get('session_list_status')).toMatchObject({ dueAt: null });
  });

  it('does not persist or publish an invalid session identity', async () => {
    const { outbox, values, publish } = fixture();
    outbox.record({ ...identity, sessionId: 'legacy-session-id' }, 'busy', 1000);
    expect(values.size).toBe(0);
    await outbox.repair(1000);
    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes only transitions, not each native event, and remembers delivery across eviction', async () => {
    const { outbox, storage, publish } = fixture();
    outbox.record(identity, 'busy', 1000);
    await outbox.repair(1000);
    expect(publishCloudAgentSessionStatusSchema.parse(publish.mock.calls[0]?.[0])).toMatchObject({
      ...identity,
      status: 'busy',
    });
    expect(outbox.nextDueAt()).toBeNull();
    const rehydrated = createSessionListStatusOutbox({ storage, publish });
    rehydrated.record(identity, 'busy', 2000);
    await rehydrated.repair(2000);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('publishes a forced snapshot even when the status is unchanged', async () => {
    const { outbox, publish } = fixture();
    outbox.record(identity, 'idle', 1000);
    await outbox.repair(1000);
    expect(publish).toHaveBeenCalledTimes(1);

    outbox.record(identity, 'idle', 2000, { force: true, gitBranch: 'feature/switched' });
    await outbox.repair(2000);

    expect(publish).toHaveBeenCalledTimes(2);
    const transitions = publish.mock.calls.map(([update]) => update.transitionId);
    expect(new Set(transitions).size).toBe(2);
    expect(publish.mock.calls[1]?.[0]).toMatchObject({
      status: 'idle',
      gitBranch: 'feature/switched',
    });
  });

  it('coalesces unobserved transitions into one bounded snapshot', async () => {
    const { outbox, values, publish } = fixture();
    for (let i = 0; i < 100; i++) outbox.record(identity, i % 2 === 0 ? 'busy' : 'idle', 1000);
    expect(values.size).toBe(1);
    await outbox.repair(1000);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[0]).toMatchObject({ status: 'idle' });
  });

  it('refreshes active summaries at most once per minute so the sidebar does not age out long-running work', async () => {
    const { outbox, publish } = fixture();
    outbox.record(identity, 'busy', 1000);
    await outbox.repair(1000);
    outbox.record(identity, 'busy', 1000 + LIST_STATUS_REFRESH_MS - 1);
    await outbox.repair(1000 + LIST_STATUS_REFRESH_MS - 1);
    expect(publish).toHaveBeenCalledTimes(1);
    outbox.record(identity, 'busy', 1000 + LIST_STATUS_REFRESH_MS);
    await outbox.repair(1000 + LIST_STATUS_REFRESH_MS);
    expect(publish).toHaveBeenCalledTimes(2);
    outbox.record(identity, 'idle', 1000 + LIST_STATUS_REFRESH_MS + 1);
    await outbox.repair(1000 + LIST_STATUS_REFRESH_MS + 1);
    outbox.record(identity, 'idle', 1000 + 10 * LIST_STATUS_REFRESH_MS);
    await outbox.repair(1000 + 10 * LIST_STATUS_REFRESH_MS);
    expect(publish).toHaveBeenCalledTimes(3);
  });

  it('publishes the latest transcript activity with every snapshot and never moves it back', async () => {
    const { outbox, publish } = fixture();
    outbox.record(identity, 'busy', 1000, { activityAt: 900 });
    await outbox.repair(1000);
    outbox.record(identity, 'idle', 2000, { activityAt: 800 });
    await outbox.repair(2000);
    expect(publish.mock.calls.map(([update]) => [update.status, update.lastActivityAt])).toEqual([
      ['busy', new Date(900).toISOString()],
      ['idle', new Date(900).toISOString()],
    ]);
  });

  it.each(['idle', 'question', 'permission', 'failed'] as const)(
    'refreshes newer transcript activity under an unchanged %s status at most once per minute',
    async status => {
      const { outbox, publish } = fixture();
      const refreshedActivityAt = 1500 + LIST_STATUS_REFRESH_MS;
      outbox.record(identity, status, 1000, { activityAt: 900 });
      await outbox.repair(1000);
      outbox.record(identity, status, 1000 + LIST_STATUS_REFRESH_MS - 1, { activityAt: 1500 });
      await outbox.repair(1000 + LIST_STATUS_REFRESH_MS - 1);
      outbox.record(identity, status, 1000 + LIST_STATUS_REFRESH_MS, {
        activityAt: refreshedActivityAt,
      });
      await outbox.repair(1000 + LIST_STATUS_REFRESH_MS);
      // Without newer activity the status is not refreshed on a timer.
      outbox.record(identity, status, 1000 + 3 * LIST_STATUS_REFRESH_MS, {
        activityAt: refreshedActivityAt,
      });
      await outbox.repair(1000 + 3 * LIST_STATUS_REFRESH_MS);
      expect(publish.mock.calls.map(([update]) => [update.status, update.lastActivityAt])).toEqual([
        [status, new Date(900).toISOString()],
        [status, new Date(refreshedActivityAt).toISOString()],
      ]);
    }
  );

  it('publishes a native rename without waiting for the next status change', async () => {
    const { outbox, publish } = fixture();
    outbox.record(identity, 'busy', 1000);
    await outbox.repair(1000);
    outbox.record(identity, 'busy', 1001, { title: 'Renamed by the agent' });
    await outbox.repair(1001);
    expect(publish).toHaveBeenCalledTimes(2);
    const renamed = publish.mock.calls[1]?.[0];
    expect(renamed).toMatchObject({
      status: 'busy',
      rename: { title: 'Renamed by the agent', transitionId: renamed?.transitionId },
    });
  });

  it('keeps an undelivered rename, named by its first snapshot, in newer snapshots and drops it once delivered', async () => {
    const { outbox, publish } = fixture();
    publish.mockRejectedValueOnce(new Error('unavailable'));
    outbox.record(identity, 'busy', 1000, { title: 'Renamed by the agent' });
    await outbox.repair(1000);
    outbox.record(identity, 'idle', 2000);
    await outbox.repair(2000);
    outbox.record(identity, 'busy', 3000);
    await outbox.repair(3000);
    const updates = publish.mock.calls.map(([update]) => update);
    const rename = { title: 'Renamed by the agent', transitionId: updates[0]?.transitionId };
    expect(updates.map(update => [update.status, update.rename])).toEqual([
      ['busy', rename],
      ['idle', rename],
      ['busy', undefined],
    ]);
  });

  const editing = (target: string): SessionLiveSummary => ({
    step: { verb: 'editing', target },
    plan: null,
    changes: null,
    failure: null,
  });

  it('publishes the Kilo v2 summary and cost with every snapshot, the first summary at once', async () => {
    const { outbox, publish } = fixture();
    outbox.record(identity, 'busy', 1000);
    await outbox.repair(1000);
    outbox.record(identity, 'busy', 1001, {
      transcript: { liveSummary: editing('index.ts'), totalCostMicrodollars: 100 },
    });
    await outbox.repair(1001);
    // A higher cost under an unchanged summary waits for the next snapshot.
    outbox.record(identity, 'busy', 1002, {
      transcript: { liveSummary: editing('index.ts'), totalCostMicrodollars: 200 },
    });
    await outbox.repair(1002);
    outbox.record(identity, 'idle', 1003, {
      transcript: {
        liveSummary: { step: null, plan: null, changes: null, failure: null },
        totalCostMicrodollars: 200,
      },
    });
    await outbox.repair(1003);
    expect(
      publish.mock.calls.map(([update]) => [
        update.status,
        update.liveSummary?.step ?? null,
        update.totalCostMicrodollars,
      ])
    ).toEqual([
      ['busy', null, undefined],
      ['busy', { verb: 'editing', target: 'index.ts' }, 100],
      ['idle', null, 200],
    ]);
    expect(publish.mock.calls[0]?.[0]).not.toHaveProperty('liveSummary');
  });

  it('refreshes a changed Kilo v2 summary under an unchanged status at most once per summary window', async () => {
    const { outbox, publish } = fixture();
    const transcript = (target: string) => ({
      transcript: { liveSummary: editing(target), totalCostMicrodollars: 0 },
    });
    outbox.record(identity, 'busy', 1000, transcript('first.ts'));
    await outbox.repair(1000);
    outbox.record(
      identity,
      'busy',
      1000 + LIST_STATUS_SUMMARY_REFRESH_MS - 1,
      transcript('next.ts')
    );
    await outbox.repair(1000 + LIST_STATUS_SUMMARY_REFRESH_MS - 1);
    outbox.record(identity, 'busy', 1000 + LIST_STATUS_SUMMARY_REFRESH_MS, transcript('last.ts'));
    await outbox.repair(1000 + LIST_STATUS_SUMMARY_REFRESH_MS);
    // An unchanged summary does not refresh on the summary window.
    outbox.record(
      identity,
      'busy',
      1000 + 3 * LIST_STATUS_SUMMARY_REFRESH_MS,
      transcript('last.ts')
    );
    await outbox.repair(1000 + 3 * LIST_STATUS_SUMMARY_REFRESH_MS);
    expect(publish.mock.calls.map(([update]) => update.liveSummary?.step?.target)).toEqual([
      'first.ts',
      'last.ts',
    ]);
  });

  it('treats reordered liveSummary fields as unchanged', async () => {
    const { outbox, publish } = fixture();
    outbox.record(identity, 'busy', 1000, {
      transcript: { liveSummary: editing('index.ts'), totalCostMicrodollars: 0 },
    });
    await outbox.repair(1000);
    const reordered: SessionLiveSummary = {
      failure: null,
      changes: null,
      plan: null,
      step: { target: 'index.ts', verb: 'editing' },
    };
    outbox.record(identity, 'busy', 1000 + LIST_STATUS_SUMMARY_REFRESH_MS, {
      transcript: { liveSummary: reordered, totalCostMicrodollars: 0 },
    });
    await outbox.repair(1000 + LIST_STATUS_SUMMARY_REFRESH_MS);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('retains failures for alarm retry after eviction without retrying early', async () => {
    const { outbox, storage, publish } = fixture();
    publish.mockRejectedValueOnce(new Error('unavailable'));
    outbox.record(identity, 'question', 1000);
    await outbox.repair(1000);
    expect(outbox.nextDueAt()).toBe(1000 + LIST_STATUS_RETRY_MS);
    const rehydrated = createSessionListStatusOutbox({ storage, publish });
    await rehydrated.repair(1001);
    expect(publish).toHaveBeenCalledTimes(1);
    await rehydrated.repair(1000 + LIST_STATUS_RETRY_MS);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[1]?.[0]).toEqual(publish.mock.calls[0]?.[0]);
    expect(rehydrated.nextDueAt()).toBeNull();
  });

  it('never acknowledges a newer snapshot when an older publication completes', async () => {
    const { outbox, publish } = fixture();
    let resolve: (() => void) | undefined;
    publish.mockImplementationOnce(
      () =>
        new Promise<void>(done => {
          resolve = done;
        })
    );
    outbox.record(identity, 'busy', 1000);
    const first = outbox.repair(1000);
    expect(outbox.repair(1000)).toBe(first);
    outbox.record(identity, 'idle', 1001);
    resolve?.();
    await first;
    expect(outbox.nextDueAt()).toBe(1001);
    await outbox.repair(1001);
    expect(publish.mock.calls[1]?.[0]).toMatchObject({ status: 'idle' });
  });

  it('carries an undelivered branch into a newer status snapshot', async () => {
    const { outbox, publish } = fixture();
    let resolve: (() => void) | undefined;
    publish.mockImplementationOnce(
      () =>
        new Promise<void>(done => {
          resolve = done;
        })
    );
    outbox.record(identity, 'idle', 1000, { force: true, gitBranch: 'feature/switched' });
    const first = outbox.repair(1000);
    outbox.record(identity, 'busy', 1001);
    resolve?.();
    await first;
    await outbox.repair(1001);

    expect(publish.mock.calls[1]?.[0]).toMatchObject({
      status: 'busy',
      gitBranch: 'feature/switched',
    });
  });

  it('orders transitions across same-millisecond updates, clock rollback, and eviction', async () => {
    const { outbox, storage, publish } = fixture();
    outbox.record(identity, 'busy', 1000);
    await outbox.repair(1000);
    const rehydrated = createSessionListStatusOutbox({ storage, publish });
    rehydrated.record(identity, 'idle', 500);
    await rehydrated.repair(500);
    const first = publishCloudAgentSessionStatusSchema.parse(publish.mock.calls[0]?.[0]);
    const second = publishCloudAgentSessionStatusSchema.parse(publish.mock.calls[1]?.[0]);
    expect(second.transitionId > first.transitionId).toBe(true);
    expect(decodeTime(second.transitionId)).toBe(1001);
  });

  it('bounds a hung RPC and keeps the status retryable', async () => {
    vi.useFakeTimers();
    const { outbox, publish } = fixture();
    publish.mockImplementationOnce(() => new Promise<void>(() => {}));
    outbox.record(identity, 'busy', 1000);
    const pending = outbox.repair(1000);
    await vi.advanceTimersByTimeAsync(5000);
    await pending;
    expect(outbox.nextDueAt()).toBe(1000 + LIST_STATUS_RETRY_MS);
  });

  it('does not recreate status storage if deletion wins an in-flight publication', async () => {
    const { outbox, values, publish } = fixture();
    let resolve: (() => void) | undefined;
    publish.mockImplementationOnce(
      () =>
        new Promise<void>(done => {
          resolve = done;
        })
    );
    outbox.record(identity, 'busy', 1000);
    const pending = outbox.repair(1000);
    values.clear();
    resolve?.();
    await pending;
    expect(values.size).toBe(0);
  });
});
