import { afterEach, expect, it, vi } from 'vitest';

import type { Env } from '../env';
import { testEnv } from '../../test/helpers';
import {
  MAX_COALESCE_KEYS,
  NOTIFICATION_COALESCE_TTL_MS,
  notificationCoalesceCount,
  publishNotification,
} from './publish';
import type { SessionNotification } from './protocol';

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
