import type { SQL } from 'drizzle-orm';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

/** A failure shaped like Drizzle's wrapper, so its driver code is one level down. */
function transportFailure(code: string): Error {
  return Object.assign(new Error('Failed query: select 1\nparams: usr_1,ses_1'), {
    name: 'DrizzleQueryError',
    cause: { code },
  });
}

function loggedLines(spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
  return spy.mock.calls.map(call => call[0] as Record<string, unknown>);
}

type HarnessOptions = {
  failPublication?: boolean;
  failApply?: boolean;
  /** 1-based overall transaction number whose commit (after its callback) rejects. */
  failTransactionAfter?: number;
  /** Every callback rejection leaves the transaction as a different rollback error. */
  maskCallbackErrors?: boolean;
  failDeletedMarker?: boolean;
};

function makeHarness(
  retiredByCall: readonly (boolean | Error)[],
  authorizedByCall: readonly boolean[] = [],
  options: HarnessOptions = {}
) {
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

  const deletedMarkerFailure = new Error('sqlite marker write failed');
  drizzleMocks.db = {
    select: vi.fn(() => selectQuery),
    insert: vi.fn(() => ({
      values: (values: { key?: string; value?: string }) => ({
        onConflictDoUpdate: () => ({
          run: () => {
            if (values.key !== undefined) {
              if (values.key === 'deleted' && options.failDeletedMarker) {
                throw deletedMarkerFailure;
              }
              meta.set(values.key, values.value ?? '');
            } else itemInserts.push(values);
          },
        }),
      }),
    })),
  };

  const publicationInserts: unknown[] = [];
  const publicationFailure = transportFailure('58000');
  const applyFailure = transportFailure('58000');
  const commitFailure = new Error('transaction commit failed');
  const rollbackFailure = new Error('rollback failed');
  const txs: Array<{
    insert: () => {
      values: (values: unknown) => { onConflictDoUpdate: () => Promise<void> };
    };
  }> = [];
  let transactionCount = 0;
  dbClientMocks.getWorkerDb.mockReset();
  dbClientMocks.getWorkerDb.mockImplementation(() => ({
    transaction: async (run: (inner: (typeof txs)[number]) => Promise<unknown>) => {
      transactionCount += 1;
      const tx = {
        insert: () => ({
          values: (values: unknown) => {
            publicationInserts.push(values);
            return {
              onConflictDoUpdate: async () => {
                if (options.failPublication) throw publicationFailure;
              },
            };
          },
        }),
      };
      txs.push(tx);
      let result: unknown;
      try {
        result = await run(tx);
      } catch (error) {
        throw options.maskCallbackErrors ? rollbackFailure : error;
      }
      if (transactionCount === options.failTransactionAfter) throw commitFailure;
      return result;
    },
  }));

  // Every retirement read must arrive on a transaction handle that already
  // took the scoped row lock; moving the read before the lock fails here.
  const lockedTxHandles = new Set<unknown>();
  const retiredQueue = [...retiredByCall];
  fenceMocks.isSessionRetired.mockReset();
  fenceMocks.isSessionRetired.mockImplementation(async (tx: unknown) => {
    expect(lockedTxHandles.has(tx)).toBe(true);
    const next = retiredQueue.shift() ?? false;
    if (next instanceof Error) throw next;
    return next;
  });
  fenceMocks.readCommittedSessionRetirement.mockClear();

  const authorizedQueue = [...authorizedByCall];
  scopedMocks.lockScopedUploadAccess.mockReset();
  scopedMocks.lockScopedUploadAccess.mockImplementation(async (tx: unknown) => {
    lockedTxHandles.add(tx);
    const authorized = authorizedQueue.shift() ?? true;
    return authorized
      ? { organizationId: null, revision: 'rev-1', personalDiffEligible: false }
      : false;
  });

  const deletions: string[][] = [];
  const pending: Promise<unknown>[] = [];
  const state = {
    storage: {
      setAlarm: vi.fn(),
      transactionSync: options.failApply
        ? () => {
            throw applyFailure;
          }
        : (fn: () => unknown) => fn(),
    },
    blockConcurrencyWhile: (fn: () => void) => fn(),
    waitUntil: (work: Promise<unknown>) => {
      pending.push(work);
    },
  } as unknown as DurableObjectState;
  const env = {
    HYPERDRIVE: { connectionString: 'postgres://fixture' },
    SESSION_INGEST_R2: {
      delete: vi.fn(async (keys: string[]) => {
        deletions.push(keys);
      }),
    },
  } as never;

  return {
    doInstance: new SessionIngestDO(state, env),
    txs,
    meta,
    itemInserts,
    publicationInserts,
    deletions,
    publicationFailure,
    applyFailure,
    rollbackFailure,
    deletedMarkerFailure,
    settle: () => Promise.all(pending),
  };
}

describe('SessionIngestDO scoped ingest retirement inside the upload transactions', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    errorLog.mockRestore();
  });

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
    expect(fenceMocks.isSessionRetired).toHaveBeenCalledWith(harness.txs[0], 'usr_1', 'ses_1');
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
    expect(fenceMocks.isSessionRetired).toHaveBeenNthCalledWith(
      1,
      harness.txs[0],
      'usr_1',
      'ses_1'
    );
    expect(fenceMocks.isSessionRetired).toHaveBeenNthCalledWith(
      2,
      harness.txs[1],
      'usr_1',
      'ses_1'
    );
    expect(harness.txs[0]).not.toBe(harness.txs[1]);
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
    expect(fenceMocks.isSessionRetired).toHaveBeenCalledWith(harness.txs[0], 'usr_1', 'ses_1');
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

  it('repeats a retirement-read transport failure once on a fresh connection', async () => {
    const harness = makeHarness([transportFailure('58000'), true]);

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

    // One `getWorkerDb` (one fresh single-use pool) and one lock per attempt.
    expect(dbClientMocks.getWorkerDb).toHaveBeenCalledTimes(2);
    expect(harness.txs).toHaveLength(2);
    expect(harness.txs[0]).not.toBe(harness.txs[1]);
    expect(scopedMocks.lockScopedUploadAccess).toHaveBeenCalledTimes(2);
    expect(fenceMocks.isSessionRetired).toHaveBeenCalledTimes(2);
    expect(fenceMocks.isSessionRetired).toHaveBeenNthCalledWith(
      2,
      harness.txs[1],
      'usr_1',
      'ses_1'
    );
    expect(harness.publicationInserts).toEqual([]);
    expect(harness.doInstance.isDeleted()).toBe(true);
    expect(loggedLines(warn)).toEqual([
      {
        event: 'db_operation_retry',
        attempt: 1,
        operation: 'session_retirement_read',
        errorClass: 'DrizzleQueryError',
        sqlState: '58000',
        reason: 'driver_error',
      },
    ]);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('reports and rethrows a retirement-read failure that survives the repeat', async () => {
    const second = transportFailure('08006');
    const harness = makeHarness([transportFailure('58000'), second]);

    await expect(
      harness.doInstance.ingestScoped(
        [{ type: 'session_open', data: {} }],
        'usr_1',
        'ses_1',
        1,
        Date.now(),
        null
      )
    ).rejects.toBe(second);

    expect(dbClientMocks.getWorkerDb).toHaveBeenCalledTimes(2);
    expect(fenceMocks.isSessionRetired).toHaveBeenCalledTimes(2);
    expect(harness.publicationInserts).toEqual([]);
    expect(harness.doInstance.isDeleted()).toBe(false);
    expect(loggedLines(warn)).toHaveLength(1);
    expect(loggedLines(errorLog)).toEqual([
      {
        event: 'db_operation_failed',
        attempt: 2,
        operation: 'session_retirement_read',
        errorClass: 'DrizzleQueryError',
        sqlState: '08006',
        reason: 'connection_lost',
      },
    ]);
  });

  it('does not repeat a publication failure, even with a transport shape', async () => {
    const harness = makeHarness([false], [], { failPublication: true });

    await expect(
      harness.doInstance.ingestScoped(
        [{ type: 'session_open', data: {} }],
        'usr_1',
        'ses_1',
        1,
        Date.now(),
        null
      )
    ).rejects.toBe(harness.publicationFailure);

    expect(dbClientMocks.getWorkerDb).toHaveBeenCalledTimes(1);
    expect(harness.txs).toHaveLength(1);
    expect(fenceMocks.isSessionRetired).toHaveBeenCalledTimes(1);
    expect(harness.publicationInserts).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not repeat a live-write failure, even with a transport shape', async () => {
    const harness = makeHarness([false, false], [], { failApply: true });

    await expect(
      harness.doInstance.ingestScoped(
        [{ type: 'session_open', data: {} }],
        'usr_1',
        'ses_1',
        1,
        Date.now(),
        null
      )
    ).rejects.toBe(harness.applyFailure);

    // The publication transaction and the live-write transaction ran once each.
    expect(dbClientMocks.getWorkerDb).toHaveBeenCalledTimes(2);
    expect(harness.txs).toHaveLength(2);
    expect(fenceMocks.isSessionRetired).toHaveBeenCalledTimes(2);
    expect(harness.publicationInserts).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('deletes orphaned uploads when the local deletion marker refuses the batch', async () => {
    const harness = makeHarness([]);
    harness.meta.set('deleted', 'true');

    await expect(
      harness.doInstance.ingestScoped(
        [{ type: 'session_open', data: {} }],
        'usr_1',
        'ses_1',
        1,
        Date.now(),
        null,
        { item_1: 'ref/orphan' }
      )
    ).resolves.toEqual({ accepted: false, reason: 'deleted', changes: [] });
    await harness.settle();

    expect(harness.deletions).toEqual([['ref/orphan']]);
    expect(dbClientMocks.getWorkerDb).not.toHaveBeenCalled();
    expect(fenceMocks.isSessionRetired).not.toHaveBeenCalled();
    expect(fenceMocks.readCommittedSessionRetirement).not.toHaveBeenCalled();
    expect(scopedMocks.lockScopedUploadAccess).not.toHaveBeenCalled();
  });

  it('reports deleted and cleans up when closing the retired live-write transaction fails', async () => {
    const harness = makeHarness([false, true], [], { failTransactionAfter: 2 });

    await expect(
      harness.doInstance.ingestScoped(
        [{ type: 'session_open', data: {} }],
        'usr_1',
        'ses_1',
        1,
        Date.now(),
        null,
        { item_1: 'ref/orphan' }
      )
    ).resolves.toEqual({ accepted: false, reason: 'deleted', changes: [] });
    await harness.settle();

    expect(harness.deletions).toEqual([['ref/orphan']]);
    expect(harness.publicationInserts).toHaveLength(1);
    expect(harness.itemInserts).toEqual([]);
    expect(harness.doInstance.isDeleted()).toBe(true);
  });

  it('retries a rollback-masked retirement-read failure from its recorded error', async () => {
    const harness = makeHarness([transportFailure('58000'), true], [], {
      maskCallbackErrors: true,
    });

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

    expect(dbClientMocks.getWorkerDb).toHaveBeenCalledTimes(2);
    expect(harness.txs).toHaveLength(2);
    expect(harness.txs[0]).not.toBe(harness.txs[1]);
    expect(harness.publicationInserts).toEqual([]);
    expect(harness.doInstance.isDeleted()).toBe(true);
    expect(loggedLines(warn)).toEqual([
      {
        event: 'db_operation_retry',
        attempt: 1,
        operation: 'session_retirement_read',
        errorClass: 'DrizzleQueryError',
        sqlState: '58000',
        reason: 'driver_error',
      },
    ]);
    const serializedLogs = JSON.stringify(loggedLines(warn));
    expect(serializedLogs).not.toContain('rollback failed');
  });

  it('reports the recorded error when a rollback-masked read failure survives the repeat', async () => {
    const second = transportFailure('08006');
    const harness = makeHarness([transportFailure('58000'), second], [], {
      maskCallbackErrors: true,
    });

    await expect(
      harness.doInstance.ingestScoped(
        [{ type: 'session_open', data: {} }],
        'usr_1',
        'ses_1',
        1,
        Date.now(),
        null
      )
    ).rejects.toBe(second);

    expect(dbClientMocks.getWorkerDb).toHaveBeenCalledTimes(2);
    expect(loggedLines(errorLog)).toEqual([
      {
        event: 'db_operation_failed',
        attempt: 2,
        operation: 'session_retirement_read',
        errorClass: 'DrizzleQueryError',
        sqlState: '08006',
        reason: 'connection_lost',
      },
    ]);
    const serializedLogs = JSON.stringify([...loggedLines(warn), ...loggedLines(errorLog)]);
    expect(serializedLogs).not.toContain('rollback failed');
  });

  it('reports deleted and cleans up when closing the retired publication transaction fails', async () => {
    const harness = makeHarness([true], [], { failTransactionAfter: 1 });

    await expect(
      harness.doInstance.ingestScoped(
        [{ type: 'session_open', data: {} }],
        'usr_1',
        'ses_1',
        1,
        Date.now(),
        null,
        { item_1: 'ref/orphan' }
      )
    ).resolves.toEqual({ accepted: false, reason: 'deleted', changes: [] });
    await harness.settle();

    expect(harness.deletions).toEqual([['ref/orphan']]);
    expect(harness.publicationInserts).toEqual([]);
    expect(harness.itemInserts).toEqual([]);
    expect(harness.doInstance.isDeleted()).toBe(true);
  });

  it('propagates a SQLite deletion-marker failure after a retired live write', async () => {
    const harness = makeHarness([false, true], [], { failDeletedMarker: true });

    await expect(
      harness.doInstance.ingestScoped(
        [{ type: 'session_open', data: {} }],
        'usr_1',
        'ses_1',
        1,
        Date.now(),
        null
      )
    ).rejects.toBe(harness.deletedMarkerFailure);

    expect(harness.publicationInserts).toHaveLength(1);
    expect(harness.itemInserts).toEqual([]);
    expect(harness.meta.has('deleted')).toBe(false);
  });
});
