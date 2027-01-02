import type { SQL } from 'drizzle-orm';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it, vi } from 'vitest';

const drizzleMocks = vi.hoisted(() => ({
  db: undefined as unknown,
  migrate: vi.fn(),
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
  getWorkerDb: vi.fn(() => ({ transaction: async (fn: (tx: unknown) => unknown) => fn({}) })),
}));

vi.mock('../services/session-creation-fence', () => ({
  isSessionRetired: vi.fn(async () => false),
  readCommittedSessionRetirement: vi.fn(async () => false),
}));

// A refused scope never reaches the synchronous live write, which is the path that has to
// clean up the R2 blobs the caller already uploaded.
vi.mock('../ingest/scoped-upload', () => ({
  lockScopedUploadAccess: vi.fn(async () => false),
}));

import { SessionIngestDO } from './SessionIngestDO';

function makeHarness(liveKeys: ReadonlySet<string>) {
  const dialect = new SQLiteSyncDialect();
  const lookups: string[][] = [];
  let lastParams: string[] = [];

  const selectQuery = {
    from: () => selectQuery,
    where: (condition: SQL) => {
      lastParams = dialect.sqlToQuery(condition).params.map(String);
      return selectQuery;
    },
    get: () => undefined,
    all: () => {
      // Only the orphan lookup uses `.all()`; the deletion-marker probe uses `.get()`. Recording
      // here, rather than in `where`, keeps a zero-bind `IN` query visible to the empty-batch test.
      lookups.push(lastParams);
      return lastParams.filter(key => liveKeys.has(key)).map(key => ({ key }));
    },
  };

  drizzleMocks.db = { select: vi.fn(() => selectQuery) };

  const deletions: string[][] = [];
  const pending: Promise<unknown>[] = [];
  const state = {
    storage: { setAlarm: vi.fn(), transactionSync: (fn: () => unknown) => fn() },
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
    lookups,
    deletions,
    settle: () => Promise.all(pending),
  };
}

function references(count: number) {
  return Object.fromEntries(
    Array.from({ length: count }, (_, index) => [`item-${index}`, `ref/${index}`])
  );
}

describe('SessionIngestDO scoped ingest orphan cleanup', () => {
  it('looks up references in bounded chunks and deletes only the orphaned keys', async () => {
    const liveKeys = new Set(['ref/0', 'ref/89', 'ref/90', 'ref/179', 'ref/199']);
    const harness = makeHarness(liveKeys);

    await expect(
      harness.doInstance.ingestScoped(
        [{ type: 'session_open', data: {} }],
        'usr_1',
        'ses_1',
        1,
        Date.now(),
        null,
        references(200)
      )
    ).resolves.toEqual({ accepted: false, reason: 'scope_changed', changes: [] });

    // Durable Object SQLite binds at most 100 parameters, so 200 keys take three lookups.
    expect(harness.lookups.map(chunk => chunk.length)).toEqual([90, 90, 20]);
    expect(harness.lookups.flat()).toEqual(
      Array.from({ length: 200 }, (_, index) => `ref/${index}`)
    );

    await harness.settle();
    expect(harness.deletions).toHaveLength(1);
    expect(harness.deletions[0]).toHaveLength(195);
    for (const key of liveKeys) expect(harness.deletions[0]).not.toContain(key);
  });

  it('deletes nothing when every reference is still stored', async () => {
    const all = new Set(Array.from({ length: 128 }, (_, index) => `ref/${index}`));
    const harness = makeHarness(all);

    await harness.doInstance.ingestScoped(
      [{ type: 'session_open', data: {} }],
      'usr_1',
      'ses_1',
      1,
      Date.now(),
      null,
      references(128)
    );
    await harness.settle();

    expect(harness.lookups.map(chunk => chunk.length)).toEqual([90, 38]);
    expect(harness.deletions).toEqual([]);
  });

  it('skips the lookup and deletion when the batch names no references', async () => {
    const harness = makeHarness(new Set());

    await harness.doInstance.ingestScoped(
      [{ type: 'session_open', data: {} }],
      'usr_1',
      'ses_1',
      1,
      Date.now(),
      null,
      {}
    );
    await harness.settle();

    expect(harness.lookups).toEqual([]);
    expect(harness.deletions).toEqual([]);
  });
});
