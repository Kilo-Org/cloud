import { drizzle } from 'drizzle-orm/pg-proxy';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkerDb } from '@kilocode/db/client';
import {
  DeviceSessionLookupError,
  findActiveDeviceSession,
  isActiveDeviceSession,
  type DeviceSessionDb,
} from './device-session-auth';

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));

function fakeDb(rows: unknown[] | Error) {
  const limit = vi.fn(async () => {
    if (rows instanceof Error) throw rows;
    return rows;
  });
  const select = vi.fn(() => ({
    from: () => ({ where: () => ({ limit }) }),
  }));
  return { db: { select } as unknown as DeviceSessionDb, select, limit };
}

describe('isActiveDeviceSession', () => {
  const deviceSessionId = '11111111-1111-4111-8111-111111111111';

  it('accepts a row owned by the user and not revoked', async () => {
    const { db, limit } = fakeDb([{ id: deviceSessionId }]);

    await expect(isActiveDeviceSession(db, deviceSessionId, 'user-1')).resolves.toBe(true);
    expect(limit).toHaveBeenCalledWith(1);
  });

  it('rejects missing, revoked and foreign-owner rows alike', async () => {
    const { db } = fakeDb([]);

    await expect(isActiveDeviceSession(db, deviceSessionId, 'user-1')).resolves.toBe(false);
  });

  it('rejects a malformed id without querying', async () => {
    const { db, select } = fakeDb([{ id: 'unexpected' }]);

    await expect(isActiveDeviceSession(db, 'not-a-uuid', 'user-1')).resolves.toBe(false);
    expect(select).not.toHaveBeenCalled();
  });

  it('propagates lookup failures', async () => {
    const { db } = fakeDb(new Error('connection refused'));

    await expect(isActiveDeviceSession(db, deviceSessionId, 'user-1')).rejects.toThrow(
      'Device session lookup unavailable'
    );
  });
});

describe('findActiveDeviceSession', () => {
  const connectionString = 'postgres://localhost/test';
  const deviceSessionId = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    vi.mocked(getWorkerDb).mockReset();
  });

  it('bounds connections and queries without startup parameters', async () => {
    const { db } = fakeDb([{ id: deviceSessionId }]);
    vi.mocked(getWorkerDb).mockReturnValue(db as ReturnType<typeof getWorkerDb>);

    await expect(
      findActiveDeviceSession(connectionString, deviceSessionId, 'user-1')
    ).resolves.toBe(true);
    expect(getWorkerDb).toHaveBeenCalledExactlyOnceWith(connectionString, {
      connectionTimeoutMillis: 2_000,
      query_timeout: 2_000,
    });
  });

  it('rejects a malformed id before allocating a WorkerDb pool', async () => {
    await expect(findActiveDeviceSession(connectionString, 'not-a-uuid', 'user-1')).resolves.toBe(
      false
    );
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('reuses an existing DeviceSessionDb without allocating a WorkerDb pool', async () => {
    const { db, select } = fakeDb([{ id: deviceSessionId }]);

    await expect(findActiveDeviceSession(db, deviceSessionId, 'user-1')).resolves.toBe(true);
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('drops SQL parameters and the original cause before a caller can log the error', async () => {
    const userId = 'user-1';
    const timeout = new Error(`Failed query with params: ${deviceSessionId}, ${userId}`);
    const { db } = fakeDb(timeout);
    vi.mocked(getWorkerDb).mockReturnValue(db as ReturnType<typeof getWorkerDb>);

    const [failure] = await Promise.allSettled([
      findActiveDeviceSession(connectionString, deviceSessionId, userId),
    ]);
    expect(failure.status).toBe('rejected');
    if (failure.status !== 'rejected') throw new Error('Expected lookup failure');
    expect(failure.reason).toBeInstanceOf(DeviceSessionLookupError);
    expect(failure.reason.cause).toBeUndefined();
    for (const text of [
      String(failure.reason),
      failure.reason.stack,
      JSON.stringify(failure.reason),
    ]) {
      expect(text).not.toContain(deviceSessionId);
      expect(text).not.toContain(userId);
    }
  });
});

it('selects NOW() so a prior positive authorization cannot be served by Hyperdrive', async () => {
  const execute = vi.fn(async (_query: string, _params: unknown[]) => ({ rows: [] }));
  const db = drizzle(execute);
  const deviceSessionId = crypto.randomUUID();
  await isActiveDeviceSession(db as unknown as DeviceSessionDb, deviceSessionId, 'user-1');
  const [query, params] = execute.mock.calls[0];
  expect(query).toMatch(/^select .*NOW\(\).* from /i);
  expect(query).toContain('"revoked_at" IS NULL');
  expect(params).toEqual([deviceSessionId, 'user-1', 1]);
});
