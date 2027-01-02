import { afterEach, expect, it, vi } from 'vitest';

import type { Env } from '../env';
import { testEnv } from '../../test/helpers';
import {
  MAX_COALESCE_KEYS,
  NOTIFICATION_COALESCE_TTL_MS,
  notificationCoalesceCount,
  publishNotification,
} from './publish';
import {
  MAX_NOTIFICATION_BATCH_EVENTS,
  sessionNotificationBatchSchema,
  type SessionNotification,
} from './protocol';

afterEach(() => vi.restoreAllMocks());

function updated(userID: string, sessionID: string, revision: number): SessionNotification {
  return {
    version: 1,
    type: 'session.updated',
    session: {
      sessionID,
      tenant: { type: 'user', id: userID },
      revision,
      position: revision,
      status: null,
      createdAt: 1,
      updatedAt: revision,
      deletedAt: null,
    },
    changedAt: revision,
  };
}

function deleted(userID: string, sessionID: string, revision: number): SessionNotification {
  return {
    ...updated(userID, sessionID, revision),
    type: 'session.deleted',
    session: { ...updated(userID, sessionID, revision).session, deletedAt: revision },
  };
}

it.each([false, true])(
  'keeps routing failure non-fatal and excludes raw errors from all logs (retryable: %s)',
  async retryable => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const userID = 'synthetic-notification-owner';
    const event: SessionNotification = {
      version: 1,
      type: 'session.created',
      session: {
        sessionID: 'ses_synthetic',
        tenant: { type: 'user', id: userID },
        revision: 0,
        position: 0,
        status: null,
        createdAt: 1,
        updatedAt: 1,
        deletedAt: null,
      },
      changedAt: 1,
    };
    const get = vi.spyOn(testEnv.SESSION_NOTIFICATIONS_DO, 'get').mockImplementation(() => {
      throw Object.assign(new Error('synthetic-private-error-content'), { retryable });
    });
    await expect(publishNotification(testEnv, userID, event)).resolves.toBeUndefined();
    expect(get).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('Session sync notification delivery failed', {
      type: 'session.created',
      errorClass: 'Error',
    });
    expect(JSON.stringify([...log.mock.calls, ...warn.mock.calls])).not.toContain(
      'synthetic-private-error-content'
    );
  }
);

it('coalesces a synchronous session.updated burst into one RPC with the latest snapshot', async () => {
  const userID = `burst-${crypto.randomUUID()}`;
  const sessionID = `ses_${crypto.randomUUID().replaceAll('-', '')}`;
  const publish = vi.fn(async (_input: { userID: string; event: SessionNotification }) => ({
    delivered: 0,
  }));
  const get = vi
    .spyOn(testEnv.SESSION_NOTIFICATIONS_DO, 'get')
    .mockReturnValue({ publish } as never);
  const events = [
    updated(userID, sessionID, 1),
    updated(userID, sessionID, 2),
    updated(userID, sessionID, 3),
  ];
  await Promise.all(events.map(event => publishNotification(testEnv, userID, event)));
  expect(get).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(publish.mock.calls[0]?.[0]).toEqual({ userID, event: events[2] });
});

it('batches flushed updates for multiple sessions of one user into one RPC', async () => {
  const userID = `multi-session-${crypto.randomUUID()}`;
  const events = [
    updated(userID, 'ses_synthetic_a', 1),
    updated(userID, 'ses_synthetic_b', 1),
    updated(userID, 'ses_synthetic_c', 2),
  ];
  const rpcCalls: Array<Record<string, unknown>> = [];
  const stub = {
    publish: vi.fn(async (input: Record<string, unknown>) => {
      rpcCalls.push(input);
      return { delivered: 0 };
    }),
    publishBatch: vi.fn(async (input: Record<string, unknown>) => {
      rpcCalls.push(input);
      return { delivered: 0 };
    }),
  };
  const get = vi.spyOn(testEnv.SESSION_NOTIFICATIONS_DO, 'get').mockReturnValue(stub as never);
  const settled: number[] = [];
  await Promise.all(
    events.map((event, index) =>
      publishNotification(testEnv, userID, event).then(() => settled.push(index))
    )
  );
  expect(get).toHaveBeenCalledTimes(1);
  expect(rpcCalls).toHaveLength(1);
  expect(rpcCalls[0]).toEqual({ userID, events });
  expect(stub.publish).not.toHaveBeenCalled();
  expect(stub.publishBatch).toHaveBeenCalledTimes(1);
  expect(settled.sort()).toEqual([0, 1, 2]);
});

it('does not combine batches across users or bindings', async () => {
  const makeStub = () => ({
    publishBatch: vi.fn(async (_input: { userID: string; events: SessionNotification[] }) => ({
      delivered: 0,
    })),
    publish: vi.fn(async (_input: { userID: string; event: SessionNotification }) => ({
      delivered: 0,
    })),
  });
  const stubA = makeStub();
  const stubB = makeStub();
  const bindingA = {
    idFromName: (name: string) => name,
    get: vi.fn(() => stubA),
  } as unknown as Env['SESSION_NOTIFICATIONS_DO'];
  const bindingB = {
    idFromName: (name: string) => name,
    get: vi.fn(() => stubB),
  } as unknown as Env['SESSION_NOTIFICATIONS_DO'];
  const envA = { ...testEnv, SESSION_NOTIFICATIONS_DO: bindingA } as Env;
  const envB = { ...testEnv, SESSION_NOTIFICATIONS_DO: bindingB } as Env;
  const userA = `user-a-${crypto.randomUUID()}`;
  const userB = `user-b-${crypto.randomUUID()}`;
  const userC = `user-c-${crypto.randomUUID()}`;
  const eventsA = [updated(userA, 'ses_a1', 1), updated(userA, 'ses_a2', 2)];
  const eventsB = [updated(userB, 'ses_b1', 1), updated(userB, 'ses_b2', 2)];
  const eventsC = [updated(userC, 'ses_c1', 1), updated(userC, 'ses_c2', 2)];
  await Promise.all([
    ...eventsA.map(event => publishNotification(envA, userA, event)),
    ...eventsB.map(event => publishNotification(envA, userB, event)),
    ...eventsC.map(event => publishNotification(envB, userC, event)),
  ]);
  expect(stubA.publishBatch).toHaveBeenCalledTimes(2);
  expect(stubA.publishBatch.mock.calls).toEqual(
    expect.arrayContaining([
      [{ userID: userA, events: eventsA }],
      [{ userID: userB, events: eventsB }],
    ])
  );
  expect(stubB.publishBatch).toHaveBeenCalledTimes(1);
  expect(stubB.publishBatch.mock.calls[0]?.[0]).toEqual({ userID: userC, events: eventsC });
});

it('delivers every event in a burst larger than the batch limit without oversized RPCs', async () => {
  const userID = `large-burst-${crypto.randomUUID()}`;
  const total = MAX_NOTIFICATION_BATCH_EVENTS + 32;
  const events = Array.from({ length: total }, (_, index) =>
    updated(userID, `ses_${String(index).padStart(32, '0')}`, index)
  );
  const delivered: SessionNotification[] = [];
  const batches: number[] = [];
  const stub = {
    publish: vi.fn(async (input: { userID: string; event: SessionNotification }) => {
      delivered.push(input.event);
      return { delivered: 0 };
    }),
    publishBatch: vi.fn(async (input: { userID: string; events: SessionNotification[] }) => {
      batches.push(input.events.length);
      expect(input.events.length).toBeLessThanOrEqual(MAX_NOTIFICATION_BATCH_EVENTS);
      delivered.push(...input.events);
      return { delivered: 0 };
    }),
  };
  vi.spyOn(testEnv.SESSION_NOTIFICATIONS_DO, 'get').mockReturnValue(stub as never);
  const settled: number[] = [];
  await Promise.all(
    events.map((event, index) =>
      publishNotification(testEnv, userID, event).then(() => settled.push(index))
    )
  );
  expect(settled.sort((a, b) => a - b)).toEqual(events.map((_, index) => index));
  expect(delivered).toHaveLength(total);
  expect(delivered.map(event => event.session.sessionID).sort()).toEqual(
    events.map(event => event.session.sessionID).sort()
  );
  expect(batches.every(count => count <= MAX_NOTIFICATION_BATCH_EVENTS)).toBe(true);
});

it('validates the notification batch upper bound', () => {
  const userID = `schema-${crypto.randomUUID()}`;
  const event = updated(userID, 'ses_synthetic_a', 1);
  const build = (count: number) => Array.from({ length: count }, () => event);
  expect(sessionNotificationBatchSchema.safeParse(build(1)).success).toBe(true);
  expect(
    sessionNotificationBatchSchema.safeParse(build(MAX_NOTIFICATION_BATCH_EVENTS)).success
  ).toBe(true);
  expect(
    sessionNotificationBatchSchema.safeParse(build(MAX_NOTIFICATION_BATCH_EVENTS + 1)).success
  ).toBe(false);
  expect(sessionNotificationBatchSchema.safeParse([]).success).toBe(false);
});

it('keeps batch delivery failures non-fatal and logs no raw error contents', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const userID = `batch-failure-${crypto.randomUUID()}`;
  const events = [updated(userID, 'ses_failure_a', 1), updated(userID, 'ses_failure_b', 1)];
  const publishBatch = vi.fn(async () => {
    throw new Error('synthetic-private-batch-error-content');
  });
  vi.spyOn(testEnv.SESSION_NOTIFICATIONS_DO, 'get').mockReturnValue({
    publishBatch,
  } as never);
  await expect(
    Promise.all(events.map(event => publishNotification(testEnv, userID, event)))
  ).resolves.toEqual([undefined, undefined]);
  expect(publishBatch).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledTimes(2);
  expect(log).toHaveBeenCalledWith('Session sync notification delivery failed', {
    type: 'session.updated',
    errorClass: 'Error',
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain('synthetic-private-batch-error-content');
});

it('keeps newer metadata updates after a producer lease advance resets position', async () => {
  const userID = `lease-advance-${crypto.randomUUID()}`;
  const sessionID = `ses_${crypto.randomUUID().replaceAll('-', '')}`;
  const publish = vi.fn(async (_input: { userID: string; event: SessionNotification }) => ({
    delivered: 0,
  }));
  vi.spyOn(testEnv.SESSION_NOTIFICATIONS_DO, 'get').mockReturnValue({ publish } as never);
  const before = {
    ...updated(userID, sessionID, 5),
    session: { ...updated(userID, sessionID, 5).session, position: 40, title: 'old title' },
    changedAt: 100,
  };
  const after = {
    ...updated(userID, sessionID, 5),
    session: { ...updated(userID, sessionID, 5).session, position: 0, title: 'new title' },
    changedAt: 200,
  };
  await Promise.all([
    publishNotification(testEnv, userID, before),
    publishNotification(testEnv, userID, after),
  ]);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(publish.mock.calls[0]?.[0]).toEqual({ userID, event: after });
});

it('delivers at most one follow-up RPC carrying the latest session.updated while one is in flight', async () => {
  const userID = `inflight-${crypto.randomUUID()}`;
  const sessionID = `ses_${crypto.randomUUID().replaceAll('-', '')}`;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let call = 0;
  const publish = vi.fn(async (_input: { userID: string; event: SessionNotification }) => {
    call++;
    if (call === 1) {
      started.resolve();
      await release.promise;
    }
    return { delivered: 0 };
  });
  vi.spyOn(testEnv.SESSION_NOTIFICATIONS_DO, 'get').mockReturnValue({ publish } as never);
  const events = [
    updated(userID, sessionID, 1),
    updated(userID, sessionID, 2),
    updated(userID, sessionID, 3),
    updated(userID, sessionID, 4),
  ];
  const first = publishNotification(testEnv, userID, events[0]);
  await started.promise;
  const followups = events.slice(1).map(event => publishNotification(testEnv, userID, event));
  release.resolve();
  await Promise.all([first, ...followups]);
  expect(publish).toHaveBeenCalledTimes(2);
  const delivered = publish.mock.calls.map(
    ([input]) => (input as { event: SessionNotification }).event
  );
  expect(delivered).toEqual([events[0], events[3]]);
});

it('keeps non-updated events immediate and cancels pending updates when session.deleted arrives', async () => {
  const userID = `deleted-${crypto.randomUUID()}`;
  const sessionID = `ses_${crypto.randomUUID().replaceAll('-', '')}`;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let call = 0;
  const publish = vi.fn(async (_input: { userID: string; event: SessionNotification }) => {
    call++;
    if (call === 1) {
      started.resolve();
      await release.promise;
    }
    return { delivered: 0 };
  });
  vi.spyOn(testEnv.SESSION_NOTIFICATIONS_DO, 'get').mockReturnValue({ publish } as never);
  const first = updated(userID, sessionID, 1);
  const superseded = updated(userID, sessionID, 2);
  const removal = deleted(userID, sessionID, 3);
  const firstDelivery = publishNotification(testEnv, userID, first);
  await started.promise;
  const supersededDelivery = publishNotification(testEnv, userID, superseded);
  await publishNotification(testEnv, userID, removal);
  release.resolve();
  await Promise.all([firstDelivery, supersededDelivery]);
  const delivered = publish.mock.calls.map(
    ([input]) => (input as { event: SessionNotification }).event
  );
  expect(delivered).toEqual([first, removal]);
});

it('never coalesces session.created or session.status.updated events', async () => {
  const userID = `created-${crypto.randomUUID()}`;
  const sessionID = `ses_${crypto.randomUUID().replaceAll('-', '')}`;
  const publish = vi.fn(async (_input: { userID: string; event: SessionNotification }) => ({
    delivered: 0,
  }));
  vi.spyOn(testEnv.SESSION_NOTIFICATIONS_DO, 'get').mockReturnValue({ publish } as never);
  const created = { ...updated(userID, sessionID, 0), type: 'session.created' as const };
  const statusUpdated = {
    ...updated(userID, sessionID, 1),
    type: 'session.status.updated' as const,
  };
  await Promise.all([
    publishNotification(testEnv, userID, created),
    publishNotification(testEnv, userID, statusUpdated),
  ]);
  expect(publish).toHaveBeenCalledTimes(2);
});

it('bounds coalescer entries and evicts stale entries after the TTL', async () => {
  const binding = {
    idFromName: (name: string) => name,
    get: () => ({
      publish: vi.fn(async () => ({ delivered: 0 })),
      publishBatch: vi.fn(async () => ({ delivered: 0 })),
    }),
  } as unknown as Env['SESSION_NOTIFICATIONS_DO'];
  const env = { ...testEnv, SESSION_NOTIFICATIONS_DO: binding } as Env;
  const userID = `bounded-${crypto.randomUUID()}`;
  const pending: Promise<void>[] = [];
  for (let index = 0; index < MAX_COALESCE_KEYS + 20; index++) {
    const sessionID = `ses_${String(index).padStart(32, '0')}`;
    pending.push(publishNotification(env, userID, updated(userID, sessionID, index)));
  }
  expect(notificationCoalesceCount(env)).toBe(MAX_COALESCE_KEYS);
  await Promise.all(pending);

  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let call = 0;
  vi.spyOn(binding, 'get').mockImplementation(
    () =>
      ({
        publish: async () => {
          call++;
          if (call === 1) {
            started.resolve();
            await release.promise;
          }
          return { delivered: 0 };
        },
      }) as never
  );
  const stale = publishNotification(env, userID, updated(userID, 'ses_stale', 1));
  await started.promise;
  clock.mockReturnValue(1_000 + NOTIFICATION_COALESCE_TTL_MS + 1);
  const fresh = publishNotification(env, userID, updated(userID, 'ses_fresh', 1));
  expect(notificationCoalesceCount(env)).toBe(1);
  release.resolve();
  await Promise.all([stale, fresh]);
});
