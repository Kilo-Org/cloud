import { beforeEach, describe, expect, it, vi } from 'vitest';

const cacheMocks = vi.hoisted(() => ({
  db: undefined as unknown,
  migrate: vi.fn(async (): Promise<void> => undefined),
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
  drizzle: () => cacheMocks.db,
}));

vi.mock('drizzle-orm/durable-sqlite/migrator', () => ({
  migrate: cacheMocks.migrate,
}));

vi.mock('../../drizzle/migrations', () => ({
  default: { journal: { entries: [] }, migrations: {} },
}));

import { SessionAccessCacheDO, TOMBSTONE_PRUNE_BATCH_SIZE } from './SessionAccessCacheDO';

type ListOptions = { prefix?: string; limit?: number; startAfter?: string };

type ListCall = ListOptions & { returned: number };

function createKv() {
  const store = new Map<string, unknown>();
  const listCalls: ListCall[] = [];
  const putCalls: Array<{ key: string; value: unknown }> = [];
  const kv = {
    get: <T>(key: string): T | undefined => store.get(key) as T | undefined,
    put: (key: string, value: unknown) => {
      putCalls.push({ key, value });
      store.set(key, value);
    },
    delete: (key: string) => {
      store.delete(key);
    },
    list: <T>(options: ListOptions = {}): Array<[string, T]> => {
      let keys = [...store.keys()].sort();
      if (options.prefix !== undefined) {
        keys = keys.filter(key => key.startsWith(options.prefix!));
      }
      if (options.startAfter !== undefined) {
        keys = keys.filter(key => key > options.startAfter!);
      }
      if (options.limit !== undefined) {
        keys = keys.slice(0, options.limit);
      }
      listCalls.push({ ...options, returned: keys.length });
      return keys.map(key => [key, store.get(key) as T]);
    },
  };
  return { kv, store, listCalls, putCalls };
}

function makeDb() {
  const insertedRows: unknown[] = [];
  return {
    insertedRows,
    values: () => [],
    all: () => [],
    select: () => ({ from: () => ({ where: () => ({ get: () => undefined }) }) }),
    delete: () => ({ where: () => ({ run: () => undefined }) }),
    insert: () => ({
      values: (row: unknown) => ({
        onConflictDoUpdate: () => ({
          run: () => {
            insertedRows.push(row);
          },
        }),
      }),
    }),
  };
}

function makeDO() {
  const { kv, store, listCalls, putCalls } = createKv();
  const db = makeDb();
  cacheMocks.db = db;
  const state = {
    storage: { kv },
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => {
      void fn();
    },
  };
  const instance = new SessionAccessCacheDO(state as never, {} as never);
  return { instance, store, listCalls, putCalls, insertedRows: db.insertedRows };
}

beforeEach(() => {
  cacheMocks.migrate.mockReset();
  cacheMocks.migrate.mockImplementation(async () => undefined);
});

const access = {
  sessionId: 'ses_prune_new',
  organizationId: null,
  cloudAgentSessionScopeId: null,
};

describe('SessionAccessCacheDO tombstone pruning', () => {
  it('inspects at most one bounded batch per validation write', async () => {
    const { instance, store, listCalls } = makeDO();
    const now = Date.now();
    const total = TOMBSTONE_PRUNE_BATCH_SIZE * 3;
    for (let index = 0; index < total; index += 1) {
      store.set(
        `deletedSession/ses_${String(index).padStart(4, '0')}`,
        index === 0 ? true : now - 1
      );
    }
    store.set('deletedSession/ses_live', now + 60_000);

    await instance.putValidated(access);

    expect(listCalls).toHaveLength(1);
    expect(listCalls[0]).toMatchObject({
      prefix: 'deletedSession/',
      limit: TOMBSTONE_PRUNE_BATCH_SIZE,
      returned: TOMBSTONE_PRUNE_BATCH_SIZE,
    });
    // Only the first page was pruned; the remaining expired tombstones stay until later writes.
    // Numeric tombstones left are the 64 unpruned expired ones, the upgraded legacy boolean, and
    // the live tombstone.
    const numericRemaining = [...store.keys()].filter(
      key => key.startsWith('deletedSession/') && typeof store.get(key) === 'number'
    );
    expect(numericRemaining.length).toBe(total - TOMBSTONE_PRUNE_BATCH_SIZE + 2);
    // Legacy boolean tombstone in the first page was upgraded, not deleted.
    expect(store.get('deletedSession/ses_0000')).toBeGreaterThan(now);
  });

  it('advances the persisted cursor across writes and clears it on wrap-around', async () => {
    const { instance, store, listCalls } = makeDO();
    const now = Date.now();
    const total = TOMBSTONE_PRUNE_BATCH_SIZE + 10;
    for (let index = 0; index < total; index += 1) {
      store.set(`deletedSession/ses_${String(index).padStart(4, '0')}`, now - 1);
    }
    store.set('deletedSession/zz_live', now + 60_000);

    await instance.putValidated(access);
    expect(listCalls[0]).toMatchObject({ limit: TOMBSTONE_PRUNE_BATCH_SIZE, returned: 32 });
    expect(store.get('deletedSessionPruneCursor')).toBe('deletedSession/ses_0031');

    await instance.putValidated(access);
    expect(listCalls[1]).toMatchObject({
      limit: TOMBSTONE_PRUNE_BATCH_SIZE,
      startAfter: 'deletedSession/ses_0031',
      returned: 11,
    });
    expect(store.get('deletedSessionPruneCursor')).toBeUndefined();
    expect([...store.keys()].sort()).toEqual(['deletedSession/zz_live']);

    // A fresh write starts a new sweep from the beginning.
    await instance.putValidated(access);
    expect(listCalls[2]).toMatchObject({
      limit: TOMBSTONE_PRUNE_BATCH_SIZE,
      returned: 1,
    });
    expect(listCalls[2].startAfter).toBeUndefined();
    expect(store.get('deletedSession/zz_live')).toBe(now + 60_000);
  });

  it('leaves no cursor key behind for a small store', async () => {
    const { instance, store, listCalls } = makeDO();
    store.set('deletedSession/ses_lapsed', Date.now() - 1);
    store.set('deletedSession/ses_live', Date.now() + 60_000);

    await instance.putValidated(access);

    expect(listCalls[0]).toMatchObject({ returned: 2 });
    expect([...store.keys()].sort()).toEqual(['deletedSession/ses_live']);
  });
});

const scopedChildAccess = {
  sessionId: 'ses_scoped_combined',
  organizationId: 'org_1',
  cloudAgentSessionScopeId: 'scope_1',
  cloudAgentWorktreeId: 'worktree_1',
  memberRootKiloSessionId: 'ses_member_root',
};

describe('SessionAccessCacheDO scoped combined write', () => {
  it('writes fence, scoped child, and access row with one fence scan and one fence write', async () => {
    const { instance, store, listCalls, putCalls, insertedRows } = makeDO();
    const now = Date.now();
    store.set('cloudAgentScope/ses_existing', {
      identity: JSON.stringify(['scope_old', 'org_old']),
      expiresAt: now + 60_000,
    });
    store.set('deletedSession/ses_lapsed', now - 1);
    store.set('invalidationEpoch', 2);

    await instance.putScopedChildWithAccessValidated(scopedChildAccess, 2);

    expect(listCalls.filter(call => call.prefix === 'cloudAgentScope/')).toHaveLength(1);
    expect(
      putCalls.filter(call => call.key === `cloudAgentScope/${scopedChildAccess.sessionId}`)
    ).toHaveLength(1);
    expect(store.get(`cloudAgentScope/${scopedChildAccess.sessionId}`)).toMatchObject({
      identity: JSON.stringify(['scope_1', 'org_1']),
    });
    expect(store.get(`scopedChild/${scopedChildAccess.sessionId}`)).toMatchObject({
      organizationId: 'org_1',
      cloudAgentSessionScopeId: 'scope_1',
      cloudAgentWorktreeId: 'worktree_1',
      memberRootKiloSessionId: 'ses_member_root',
    });
    expect(store.has('deletedSession/ses_lapsed')).toBe(false);
    expect(insertedRows).toHaveLength(1);
  });

  it('writes nothing when the expected epoch is stale', async () => {
    const { instance, store, listCalls, insertedRows } = makeDO();
    store.set('invalidationEpoch', 3);

    await instance.putScopedChildWithAccessValidated(scopedChildAccess, 2);

    expect(store.has(`cloudAgentScope/${scopedChildAccess.sessionId}`)).toBe(false);
    expect(store.has(`scopedChild/${scopedChildAccess.sessionId}`)).toBe(false);
    expect(listCalls).toHaveLength(0);
    expect(insertedRows).toHaveLength(0);
  });

  it('writes nothing when a tombstone, conflicting fence, or conflicting child blocks the write', async () => {
    {
      const { instance, store, insertedRows } = makeDO();
      store.set(`deletedSession/${scopedChildAccess.sessionId}`, Date.now() + 60_000);
      await instance.putScopedChildWithAccessValidated(scopedChildAccess, 0);
      expect(store.has(`cloudAgentScope/${scopedChildAccess.sessionId}`)).toBe(false);
      expect(store.has(`scopedChild/${scopedChildAccess.sessionId}`)).toBe(false);
      expect(insertedRows).toHaveLength(0);
    }
    {
      const { instance, store, insertedRows } = makeDO();
      store.set(`cloudAgentScope/${scopedChildAccess.sessionId}`, {
        identity: JSON.stringify(['scope_other', 'org_1']),
        expiresAt: Date.now() + 60_000,
      });
      await instance.putScopedChildWithAccessValidated(scopedChildAccess, 0);
      expect(store.has(`scopedChild/${scopedChildAccess.sessionId}`)).toBe(false);
      expect(insertedRows).toHaveLength(0);
    }
    {
      const { instance, store, insertedRows } = makeDO();
      store.set(`scopedChild/${scopedChildAccess.sessionId}`, {
        organizationId: 'org_1',
        cloudAgentSessionScopeId: 'scope_1',
        cloudAgentWorktreeId: 'worktree_other',
        memberRootKiloSessionId: 'ses_member_root',
        expiresAt: Date.now() + 60_000,
      });
      await instance.putScopedChildWithAccessValidated(scopedChildAccess, 0);
      expect(store.has(`cloudAgentScope/${scopedChildAccess.sessionId}`)).toBe(false);
      expect(insertedRows).toHaveLength(0);
    }
  });

  it('writes nothing when validation fails or invalidation occurs during lazy migration', async () => {
    {
      const { instance, store, insertedRows } = makeDO();
      cacheMocks.migrate.mockImplementationOnce(() =>
        Promise.reject(new Error('migration failed'))
      );
      await expect(instance.putScopedChildWithAccessValidated(scopedChildAccess)).rejects.toThrow(
        'migration failed'
      );
      expect(store.has(`cloudAgentScope/${scopedChildAccess.sessionId}`)).toBe(false);
      expect(store.has(`scopedChild/${scopedChildAccess.sessionId}`)).toBe(false);
      expect(insertedRows).toHaveLength(0);
    }
    {
      const { instance, store, insertedRows } = makeDO();
      const pending = Promise.withResolvers<void>();
      cacheMocks.migrate.mockImplementationOnce(() => pending.promise);
      const write = instance.putScopedChildWithAccessValidated(scopedChildAccess, 0);
      await instance.invalidateOrganization('org_1');
      pending.resolve();
      await write;
      expect(store.has(`cloudAgentScope/${scopedChildAccess.sessionId}`)).toBe(false);
      expect(store.has(`scopedChild/${scopedChildAccess.sessionId}`)).toBe(false);
      expect(insertedRows).toHaveLength(0);
    }
  });
});

describe('SessionAccessCacheDO lazy migration', () => {
  it('coalesces concurrent validations onto one in-flight migration', async () => {
    const { instance, store } = makeDO();
    const pending = Promise.withResolvers<void>();
    cacheMocks.migrate.mockImplementationOnce(() => pending.promise);
    const first = instance.putValidated({
      sessionId: 'ses_migration_one',
      organizationId: null,
      cloudAgentSessionScopeId: 'scope_one',
    });
    const second = instance.putValidated({
      sessionId: 'ses_migration_two',
      organizationId: null,
      cloudAgentSessionScopeId: 'scope_two',
    });

    expect(cacheMocks.migrate).toHaveBeenCalledTimes(1);
    pending.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    expect(cacheMocks.migrate).toHaveBeenCalledTimes(1);
    expect(store.get('cloudAgentScope/ses_migration_one')).toBeDefined();
    expect(store.get('cloudAgentScope/ses_migration_two')).toBeDefined();
  });

  it('clears the in-flight migration after a rejection so a retry succeeds', async () => {
    const { instance, store } = makeDO();
    cacheMocks.migrate.mockImplementationOnce(() => Promise.reject(new Error('migration failed')));
    const retry = {
      sessionId: 'ses_retry_migration',
      organizationId: null,
      cloudAgentSessionScopeId: 'scope_retry',
    };

    await expect(instance.putValidated(retry)).rejects.toThrow('migration failed');
    expect(store.get('cloudAgentScope/ses_retry_migration')).toBeUndefined();

    await expect(instance.putValidated(retry)).resolves.toBeUndefined();
    expect(cacheMocks.migrate).toHaveBeenCalledTimes(2);
    expect(store.get('cloudAgentScope/ses_retry_migration')).toBeDefined();
  });

  it.each([
    [
      'invalidateOrganization',
      (instance: SessionAccessCacheDO) => instance.invalidateOrganization('org_1'),
    ],
    ['invalidateAll', (instance: SessionAccessCacheDO) => instance.invalidateAll()],
    ['remove', (instance: SessionAccessCacheDO) => instance.remove('ses_inflight')],
  ] as const)(
    'drops an in-flight putValidated when %s runs during migration',
    async (_name, invalidate) => {
      const { instance, insertedRows } = makeDO();
      const pending = Promise.withResolvers<void>();
      cacheMocks.migrate.mockImplementationOnce(() => pending.promise);

      const write = instance.putValidated({
        sessionId: 'ses_inflight',
        organizationId: 'org_1',
        cloudAgentSessionScopeId: null,
      });
      await invalidate(instance);
      pending.resolve();
      await write;

      expect(insertedRows).toEqual([]);
    }
  );
});
