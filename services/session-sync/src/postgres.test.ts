import { getWorkerDb } from '@kilocode/db/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SESSION_SYNC_DB_OPTIONS, SESSION_SYNC_DB_TIMEOUT_MS, getSessionSyncDb } from './postgres';

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));

describe('getSessionSyncDb', () => {
  beforeEach(() => {
    vi.mocked(getWorkerDb).mockReset();
  });

  it('bounds connections and queries to the shared auth lookup budget', () => {
    const db = { marker: 'worker-db' } as unknown as ReturnType<typeof getWorkerDb>;
    vi.mocked(getWorkerDb).mockReturnValue(db);
    const connectionString = 'postgres://session-sync@localhost/account';

    expect(getSessionSyncDb(connectionString)).toBe(db);
    expect(getWorkerDb).toHaveBeenCalledExactlyOnceWith(connectionString, {
      connectionTimeoutMillis: 2_000,
      query_timeout: 2_000,
    });
    expect(SESSION_SYNC_DB_TIMEOUT_MS).toBe(2_000);
    expect(SESSION_SYNC_DB_OPTIONS).toEqual({
      connectionTimeoutMillis: 2_000,
      query_timeout: 2_000,
    });
  });
});
