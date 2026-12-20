import { describe, expect, it, vi } from 'vitest';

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
  drizzle: () => ({
    select: () => ({ from: () => ({ where: () => ({ get: () => undefined }) }) }),
    delete: () => ({ where: () => ({ run: () => undefined }) }),
    insert: () => ({
      values: () => ({ onConflictDoUpdate: () => ({ run: () => undefined }) }),
    }),
  }),
}));

vi.mock('drizzle-orm/durable-sqlite/migrator', () => ({
  migrate: async () => undefined,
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
  const kv = {
    get: <T>(key: string): T | undefined => store.get(key) as T | undefined,
    put: (key: string, value: unknown) => {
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
  return { kv, store, listCalls };
}

function makeDO() {
  const { kv, store, listCalls } = createKv();
  const state = {
    storage: { kv },
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => {
      void fn();
    },
  };
  const instance = new SessionAccessCacheDO(state as never, {} as never);
  return { instance, store, listCalls };
}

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
