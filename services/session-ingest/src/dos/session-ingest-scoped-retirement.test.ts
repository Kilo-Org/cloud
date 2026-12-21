import type { SQL } from 'drizzle-orm';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it, vi } from 'vitest';

const drizzleMocks = vi.hoisted(() => ({
  db: undefined as unknown,
  migrate: vi.fn(),
}));

const dbClientMocks = vi.hoisted(() => ({
  getWorkerDb: vi.fn(),
}));

const fenceMocks = vi.hoisted(() => ({
  isSessionRetired: vi.fn(),
  readCommittedSessionRetirement: vi.fn(async () => false),
}));

const scopedMocks = vi.hoisted(() => ({
  lockScopedUploadAccess: vi.fn(),
}));

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(state: unknown, env: unknown) {
      this.ctx = state;
      this.env = env;
    }
  },
}));

vi.mock('drizzle-orm/durable-sqlite', () => ({
  drizzle: vi.fn(() => drizzleMocks.db),
}));

vi.mock('drizzle-orm/durable-sqlite/migrator', () => ({
  migrate: drizzleMocks.migrate,
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: dbClientMocks.getWorkerDb,
}));

vi.mock('../services/session-creation-fence', () => ({
  isSessionRetired: fenceMocks.isSessionRetired,
  readCommittedSessionRetirement: fenceMocks.readCommittedSessionRetirement,
}));

vi.mock('../ingest/scoped-upload', () => ({
  lockScopedUploadAccess: scopedMocks.lockScopedUploadAccess,
}));

import { SessionIngestDO } from './SessionIngestDO';

function makeHarness(retiredByCall: readonly boolean[], authorizedByCall: readonly boolean[] = []) {
  const dialect = new SQLiteSyncDialect();
  const meta = new Map<string, string>();
  const itemInserts: unknown[] = [];
  let lastParams: string[] = [];

  const selectQuery = {
    from: () => selectQuery,
    where: (condition: SQL) => {
      lastParams = dialect.sqlToQuery(condition).params.map(String);
      return selectQuery;
    },
    get: () => {
      const key = lastParams[0];
      return key !== undefined && meta.has(key) ? { value: meta.get(key) } : undefined;
    },
    all: () => [],
  };

  drizzleMocks.db = {
    select: vi.fn(() => selectQuery),
    insert: vi.fn(() => ({
      values: (values: { key?: string; value?: string }) => ({
        onConflictDoUpdate: () => ({
          run: () => {
            if (values.key !== undefined) meta.set(values.key, values.value ?? '');
            else itemInserts.push(values);
          },
        }),
      }),
    })),
  };

  const publicationInserts: unknown[] = [];
  const tx = {
    insert: () => ({
      values: (values: unknown) => {
        publicationInserts.push(values);
        return { onConflictDoUpdate: async () => undefined };
      },
    }),
  };
  dbClientMocks.getWorkerDb.mockReset();
  dbClientMocks.getWorkerDb.mockReturnValue({
    transaction: async (run: (inner: typeof tx) => Promise<unknown>) => run(tx),
  });

  fenceMocks.isSessionRetired.mockReset();
  for (const retired of retiredByCall) {
    fenceMocks.isSessionRetired.mockResolvedValueOnce(retired);
  }
  fenceMocks.isSessionRetired.mockResolvedValue(false);
  fenceMocks.readCommittedSessionRetirement.mockClear();

  scopedMocks.lockScopedUploadAccess.mockReset();
  for (const authorized of authorizedByCall) {
    scopedMocks.lockScopedUploadAccess.mockResolvedValueOnce(
      authorized ? { organizationId: null, revision: 'rev-1', personalDiffEligible: false } : false
    );
  }
  scopedMocks.lockScopedUploadAccess.mockResolvedValue({
    organizationId: null,
    revision: 'rev-1',
    personalDiffEligible: false,
  });

  const state = {
    storage: { setAlarm: vi.fn(), transactionSync: (fn: () => unknown) => fn() },
    blockConcurrencyWhile: (fn: () => void) => fn(),
    waitUntil: () => undefined,
  } as unknown as DurableObjectState;
  const env = {
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
    SESSION_INGEST_R2: { delete: vi.fn(async () => undefined) },
  } as never;

  return {
    doInstance: new SessionIngestDO(state, env),
    tx,
    meta,
    itemInserts,
    publicationInserts,
  };
}

describe('SessionIngestDO scoped ingest retirement inside the upload transactions', () => {
  it('refuses a session retired before the publication, without a standalone read', async () => {
    const harness = makeHarness([true]);

    await expect(
      harness.doInstance.ingestScoped(
        [{ type: 'session_open', data: {} }],
        'usr_1',
        'ses_1',
        1,
        Date.now(),
        null
      )
    ).resolves.toEqual({ accepted: false, reason: 'deleted', changes: [] });

    expect(fenceMocks.readCommittedSessionRetirement).not.toHaveBeenCalled();
    expect(fenceMocks.isSessionRetired).toHaveBeenCalledTimes(1);
    expect(fenceMocks.isSessionRetired).toHaveBeenCalledWith(harness.tx, 'usr_1', 'ses_1');
    expect(scopedMocks.lockScopedUploadAccess).toHaveBeenCalledTimes(1);
    // The retirement is observed before the publication upsert runs.
    expect(harness.publicationInserts).toEqual([]);
    expect(harness.itemInserts).toEqual([]);
    expect(harness.meta.get('deleted')).toBe('true');
    expect(harness.doInstance.isDeleted()).toBe(true);
  });

  it('refuses a session retired after publication, without writing live rows', async () => {
    const harness = makeHarness([false, true]);

    await expect(
      harness.doInstance.ingestScoped(
        [{ type: 'session_open', data: {} }],
        'usr_1',
        'ses_1',
        1,
        Date.now(),
        null
      )
    ).resolves.toEqual({ accepted: false, reason: 'deleted', changes: [] });

    expect(fenceMocks.readCommittedSessionRetirement).not.toHaveBeenCalled();
    expect(fenceMocks.isSessionRetired).toHaveBeenCalledTimes(2);
    expect(fenceMocks.isSessionRetired).toHaveBeenNthCalledWith(1, harness.tx, 'usr_1', 'ses_1');
    expect(fenceMocks.isSessionRetired).toHaveBeenNthCalledWith(2, harness.tx, 'usr_1', 'ses_1');
    expect(scopedMocks.lockScopedUploadAccess).toHaveBeenCalledTimes(2);
    expect(harness.publicationInserts).toHaveLength(1);
    // The second transaction observes the retirement before `apply` runs.
    expect(harness.itemInserts).toEqual([]);
    expect(harness.meta.get('deleted')).toBe('true');
    expect(harness.doInstance.isDeleted()).toBe(true);
  });

  it('reports deleted, not scope_changed, when a completed delete already removed the session row', async () => {
    // The lock finds no session row to authorize, but the retirement row the
    // delete committed is still readable on the same transaction.
    const harness = makeHarness([true], [false]);

    await expect(
      harness.doInstance.ingestScoped(
        [{ type: 'session_open', data: {} }],
        'usr_1',
        'ses_1',
        1,
        Date.now(),
        null
      )
    ).resolves.toEqual({ accepted: false, reason: 'deleted', changes: [] });

    expect(fenceMocks.readCommittedSessionRetirement).not.toHaveBeenCalled();
    expect(fenceMocks.isSessionRetired).toHaveBeenCalledTimes(1);
    expect(fenceMocks.isSessionRetired).toHaveBeenCalledWith(harness.tx, 'usr_1', 'ses_1');
    expect(scopedMocks.lockScopedUploadAccess).toHaveBeenCalledTimes(1);
    expect(harness.publicationInserts).toEqual([]);
    expect(harness.itemInserts).toEqual([]);
    expect(harness.meta.get('deleted')).toBe('true');
    expect(harness.doInstance.isDeleted()).toBe(true);
  });

  it('reports deleted when the session row disappears between publication and the live write', async () => {
    const harness = makeHarness([false, true], [true, false]);

    await expect(
      harness.doInstance.ingestScoped(
        [{ type: 'session_open', data: {} }],
        'usr_1',
        'ses_1',
        1,
        Date.now(),
        null
      )
    ).resolves.toEqual({ accepted: false, reason: 'deleted', changes: [] });

    expect(fenceMocks.readCommittedSessionRetirement).not.toHaveBeenCalled();
    expect(fenceMocks.isSessionRetired).toHaveBeenCalledTimes(2);
    expect(scopedMocks.lockScopedUploadAccess).toHaveBeenCalledTimes(2);
    expect(harness.publicationInserts).toHaveLength(1);
    expect(harness.itemInserts).toEqual([]);
    expect(harness.meta.get('deleted')).toBe('true');
    expect(harness.doInstance.isDeleted()).toBe(true);
  });
});
