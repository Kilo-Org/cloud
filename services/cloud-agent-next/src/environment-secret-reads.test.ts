import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EnvironmentOwner } from '@kilocode/cloud-agent-profile';
import type { Env } from './types.js';
import {
  ENVIRONMENT_SECRET_READ_RECORD_TIMEOUT_MS,
  recordEnvironmentSecretRead,
} from './environment-secret-reads.js';

// Deterministic fixtures: user ids are case-sensitive, organization and environment ids are
// canonical lowercase UUIDs.
const SEED_TIME_MS = 1_700_000_000_000;
const USER: EnvironmentOwner = { type: 'user', id: 'Owner-Case-Sensitive' };
const ORG: EnvironmentOwner = {
  type: 'organization',
  id: '00000000-0000-4000-8000-000000000001',
};
const ENVIRONMENT_ID = '00000000-0000-4000-8000-000000000002';
const UPPER_ENVIRONMENT_ID = ENVIRONMENT_ID.toUpperCase();

type RecordSecretRead = (input: { ownerType: string; ownerId: string }) => Promise<void>;

function makeEnv(recordSecretRead: RecordSecretRead) {
  const recordSecretReadMock = vi.fn(recordSecretRead);
  const getByName = vi.fn(() => ({ recordSecretRead: recordSecretReadMock }));
  const env = {
    ENVIRONMENT_BUILD: { getByName },
  } as unknown as Pick<Env, 'ENVIRONMENT_BUILD'>;
  return { env, getByName, recordSecretReadMock };
}

/** Observe a promise without leaving a rejected branch unhandled or hanging the test. */
function settle<T>(promise: Promise<T>) {
  return promise.then(
    value => ({ status: 'fulfilled' as const, value }),
    error => ({ status: 'rejected' as const, error })
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('recordEnvironmentSecretRead', () => {
  it('times out a never-settling marker write at the default 5s deadline with one attempt', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SEED_TIME_MS);
    const pendingWrite = new Promise<void>(() => {});
    const { env, getByName, recordSecretReadMock } = makeEnv(() => pendingWrite);

    const pending = settle(recordEnvironmentSecretRead(env, USER, ENVIRONMENT_ID));

    await vi.advanceTimersByTimeAsync(ENVIRONMENT_SECRET_READ_RECORD_TIMEOUT_MS - 1);
    await expect(Promise.race([pending, Promise.resolve('still-pending' as const)])).resolves.toBe(
      'still-pending'
    );

    await vi.advanceTimersByTimeAsync(1);
    const outcome = await Promise.race([pending, Promise.resolve('still-pending' as const)]);

    expect(outcome).not.toBe('still-pending');
    if (outcome === 'still-pending') throw new Error('unreachable');
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') throw new Error('unreachable');
    expect(outcome.error).toBeInstanceOf(DOMException);
    expect((outcome.error as DOMException).name).toBe('TimeoutError');
    expect(getByName).toHaveBeenCalledTimes(1);
    expect(recordSecretReadMock).toHaveBeenCalledTimes(1);
  });

  it('bounds an explicit deadlineAt and never retries the write', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SEED_TIME_MS);
    const pendingWrite = new Promise<void>(() => {});
    const { env, recordSecretReadMock } = makeEnv(() => pendingWrite);
    const deadlineAt = SEED_TIME_MS + 750;

    const pending = settle(recordEnvironmentSecretRead(env, USER, ENVIRONMENT_ID, deadlineAt));

    await vi.advanceTimersByTimeAsync(749);
    const beforeDeadline = await Promise.race([pending, Promise.resolve('still-pending' as const)]);
    expect(beforeDeadline).toBe('still-pending');

    await vi.advanceTimersByTimeAsync(1);
    const outcome = await Promise.race([pending, Promise.resolve('still-pending' as const)]);

    expect(outcome).not.toBe('still-pending');
    if (outcome === 'still-pending' || outcome.status !== 'rejected') {
      throw new Error('expected a TimeoutError rejection');
    }
    expect((outcome.error as DOMException).name).toBe('TimeoutError');
    expect(recordSecretReadMock).toHaveBeenCalledTimes(1);
  });

  it('rejects an already-expired deadline without invoking the stub', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SEED_TIME_MS);
    const { env, getByName, recordSecretReadMock } = makeEnv(async () => {});

    const outcome = await settle(
      recordEnvironmentSecretRead(env, USER, ENVIRONMENT_ID, SEED_TIME_MS - 1)
    );

    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected') throw new Error('unreachable');
    expect((outcome.error as DOMException).name).toBe('TimeoutError');
    expect(getByName).not.toHaveBeenCalled();
    expect(recordSecretReadMock).not.toHaveBeenCalled();
  });

  it('normalizes organization and environment ids while preserving user-id casing', async () => {
    const { env, getByName, recordSecretReadMock } = makeEnv(async () => {});

    await recordEnvironmentSecretRead(env, ORG, UPPER_ENVIRONMENT_ID);
    expect(getByName).toHaveBeenNthCalledWith(1, ENVIRONMENT_ID.toLowerCase());
    expect(recordSecretReadMock).toHaveBeenNthCalledWith(1, {
      ownerType: 'organization',
      ownerId: ORG.id.toLowerCase(),
    });

    await recordEnvironmentSecretRead(env, USER, UPPER_ENVIRONMENT_ID);
    expect(getByName).toHaveBeenNthCalledWith(2, ENVIRONMENT_ID.toLowerCase());
    expect(recordSecretReadMock).toHaveBeenNthCalledWith(2, {
      ownerType: 'user',
      ownerId: USER.id,
    });
  });

  it('propagates an immediate marker write failure without retrying', async () => {
    const failure = Object.assign(new Error('Durable Object unavailable'), { retryable: true });
    const { env, recordSecretReadMock } = makeEnv(async () => {
      throw failure;
    });

    const outcome = await settle(recordEnvironmentSecretRead(env, USER, ENVIRONMENT_ID));

    expect(outcome).toEqual({ status: 'rejected', error: failure });
    expect(recordSecretReadMock).toHaveBeenCalledTimes(1);
  });

  it('reports the deadline once and leaves no unhandled late rejection', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SEED_TIME_MS);
    const late = Promise.withResolvers<void>();
    const { env } = makeEnv(() => late.promise);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const pending = settle(recordEnvironmentSecretRead(env, USER, ENVIRONMENT_ID));
      await vi.advanceTimersByTimeAsync(ENVIRONMENT_SECRET_READ_RECORD_TIMEOUT_MS);
      const outcome = await Promise.race([pending, Promise.resolve('still-pending' as const)]);

      expect(outcome).not.toBe('still-pending');
      if (outcome === 'still-pending' || outcome.status !== 'rejected') {
        throw new Error('expected a TimeoutError rejection');
      }
      expect((outcome.error as DOMException).name).toBe('TimeoutError');

      late.reject(new Error('late marker write failure'));
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      await Promise.resolve();

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
