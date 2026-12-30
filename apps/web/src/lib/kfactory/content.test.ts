// @jest-own-postgres
import { randomUUID } from 'node:crypto';
import { and, count, eq } from 'drizzle-orm';
import type { KFactoryBlobStore } from './blob-store';
import {
  assertKFactoryContentReadyBatch,
  discardPendingKFactoryContent,
  hasReadyKFactoryContent,
  invalidateKFactoryContentCacheForOwner,
  KFACTORY_CONTENT_CLEANUP_CONCURRENCY,
  KFACTORY_CONTENT_INSERT_BATCH_SIZE,
  KFACTORY_CONTENT_READ_CONCURRENCY,
  KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRIES,
  KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRY_CHARS,
  KFACTORY_CONTENT_TEXT_CACHE_MAX_TOTAL_CHARS,
  KFACTORY_CONTENT_TEXT_CACHE_TTL_MS,
  KFACTORY_CONTENT_UPLOAD_CONCURRENCY,
  KFactoryContentUnavailableError,
  publishKFactoryContentBatch,
  readKFactoryContentTexts,
  stageKFactoryContentBatch,
} from './content';
import type { KFactoryDatabase, KFactoryTransaction } from './database';
import { eraseKFactoryOwnerData } from './erasure';
import { createKFactoryTestDatabase, type KFactoryTestDatabase } from '@/tests/helpers/kfactory-db';
import { contentVersions } from './schema';

type OperationCounts = {
  inserts: number;
  updates: number;
  selects: number;
  deletes: number;
};

function countOperations<T extends KFactoryDatabase | KFactoryTransaction>(
  database: T,
  counts: OperationCounts
): T {
  return new Proxy(database, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      if (
        property === 'insert' ||
        property === 'update' ||
        property === 'select' ||
        property === 'delete'
      ) {
        return (...args: unknown[]) => {
          if (property === 'insert') counts.inserts += 1;
          else if (property === 'update') counts.updates += 1;
          else if (property === 'select') counts.selects += 1;
          else counts.deletes += 1;
          return value.apply(target, args);
        };
      }
      if (property === 'transaction') {
        return (callback: (tx: KFactoryTransaction) => Promise<unknown>) =>
          value.apply(target, [
            (tx: KFactoryTransaction) =>
              callback(countOperations(tx, counts) as KFactoryTransaction),
          ]);
      }
      return value.bind(target);
    },
  });
}

async function pendingRows(db: KFactoryDatabase, ownerId: string) {
  return db
    .select({ id: contentVersions.id, state: contentVersions.state })
    .from(contentVersions)
    .where(eq(contentVersions.ownerId, ownerId));
}

function memoryStore() {
  const objects = new Map<string, string>();
  let puts = 0;
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      puts += 1;
      objects.set(key, text);
    },
    get: async key => {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    delete: async key => {
      objects.delete(key);
    },
  };
  return { objects, store, puts: () => puts };
}

function createMemoryStore(options?: {
  beforeGet?: (key: string, call: number) => Promise<void> | void;
}) {
  const objects = new Map<string, string>();
  const stats = { gets: 0, puts: 0, inFlight: 0, maxInFlight: 0 };
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      stats.puts += 1;
      objects.set(key, text);
    },
    get: async key => {
      stats.gets += 1;
      stats.inFlight += 1;
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      try {
        await options?.beforeGet?.(key, stats.gets);
        const text = objects.get(key);
        return text === undefined ? null : new Response(text).body;
      } finally {
        stats.inFlight -= 1;
      }
    },
    delete: async key => {
      objects.delete(key);
    },
  };
  return { objects, store, stats };
}

describe('KFactory content text cache, reads, and staging with real PostgreSQL', () => {
  let testDatabase: KFactoryTestDatabase | undefined;
  let db: KFactoryDatabase;
  const owners: string[] = [];

  function nextOwner(): string {
    const owner = `owner-${randomUUID()}`;
    owners.push(owner);
    return owner;
  }

  async function insertReadyContent(
    targetDb: KFactoryDatabase,
    ownerId: string,
    text: string,
    objects: Map<string, string>
  ): Promise<{ id: string; objectKey: string }> {
    const id = randomUUID();
    const objectKey = `content/${id}`;
    await targetDb.insert(contentVersions).values({ id, ownerId, objectKey, state: 'ready' });
    objects.set(objectKey, text);
    return { id, objectKey };
  }

  beforeAll(async () => {
    testDatabase = await createKFactoryTestDatabase('factory_content_test');
    db = testDatabase.db;
  });

  afterEach(() => {
    for (const owner of owners.splice(0)) invalidateKFactoryContentCacheForOwner(owner);
  });
  afterAll(async () => {
    await testDatabase?.cleanup();
  });

  it('serves warm cached text without blob GETs and always re-verifies DB readiness', async () => {
    const ownerId = nextOwner();
    const { store, objects, stats } = createMemoryStore();
    const row = await insertReadyContent(db, ownerId, 'cached prompt', objects);

    const first = await readKFactoryContentTexts(db, store, ownerId, [row.id]);
    expect(first.get(row.id)).toBe('cached prompt');
    expect(stats.gets).toBe(1);

    const second = await readKFactoryContentTexts(db, store, ownerId, [row.id]);
    expect(second.get(row.id)).toBe('cached prompt');
    expect(stats.gets).toBe(1);

    await db.update(contentVersions).set({ state: 'pending' }).where(eqId(row.id));
    await expect(readKFactoryContentTexts(db, store, ownerId, [row.id])).rejects.toBeInstanceOf(
      KFactoryContentUnavailableError
    );
    expect(stats.gets).toBe(1);

    await expect(
      readKFactoryContentTexts(db, store, `${ownerId}-other`, [row.id])
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    expect(stats.gets).toBe(1);
  });

  it('does not repopulate the cache when invalidation happens during an in-flight read', async () => {
    const ownerId = nextOwner();
    let invalidated = false;
    const { store, objects, stats } = createMemoryStore({
      beforeGet: () => {
        if (invalidated) return;
        invalidated = true;
        invalidateKFactoryContentCacheForOwner(ownerId);
      },
    });
    const row = await insertReadyContent(db, ownerId, 'race text', objects);

    const first = await readKFactoryContentTexts(db, store, ownerId, [row.id]);
    expect(first.get(row.id)).toBe('race text');
    expect(stats.gets).toBe(1);

    await readKFactoryContentTexts(db, store, ownerId, [row.id]);
    expect(stats.gets).toBe(2);
  });

  it('prunes expired entries during unrelated cache activity', async () => {
    const ownerId = nextOwner();
    const otherOwner = nextOwner();
    const { store, objects, stats } = createMemoryStore();
    const row = await insertReadyContent(db, ownerId, 'expiring text', objects);
    const other = await insertReadyContent(db, otherOwner, 'other text', objects);

    await readKFactoryContentTexts(db, store, ownerId, [row.id]);
    expect(stats.gets).toBe(1);

    const base = Date.now();
    const spy = jest
      .spyOn(Date, 'now')
      .mockReturnValue(base + KFACTORY_CONTENT_TEXT_CACHE_TTL_MS + 1);
    try {
      await readKFactoryContentTexts(db, store, otherOwner, [other.id]);
      expect(stats.gets).toBe(2);
    } finally {
      spy.mockRestore();
    }

    await readKFactoryContentTexts(db, store, ownerId, [row.id]);
    expect(stats.gets).toBe(3);
  });

  it('expires cached entries after the TTL', async () => {
    const ownerId = nextOwner();
    const { store, objects, stats } = createMemoryStore();
    const row = await insertReadyContent(db, ownerId, 'ttl text', objects);

    await readKFactoryContentTexts(db, store, ownerId, [row.id]);
    expect(stats.gets).toBe(1);

    const base = Date.now();
    const spy = jest
      .spyOn(Date, 'now')
      .mockReturnValue(base + KFACTORY_CONTENT_TEXT_CACHE_TTL_MS + 1);
    try {
      const refreshed = await readKFactoryContentTexts(db, store, ownerId, [row.id]);
      expect(refreshed.get(row.id)).toBe('ttl text');
      expect(stats.gets).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('invalidates cached text on explicit invalidation and owner erasure', async () => {
    const ownerId = nextOwner();
    const { store, objects, stats } = createMemoryStore();
    const row = await insertReadyContent(db, ownerId, 'erased text', objects);

    await readKFactoryContentTexts(db, store, ownerId, [row.id]);
    expect(stats.gets).toBe(1);
    await readKFactoryContentTexts(db, store, ownerId, [row.id]);
    expect(stats.gets).toBe(1);

    invalidateKFactoryContentCacheForOwner(ownerId);
    await readKFactoryContentTexts(db, store, ownerId, [row.id]);
    expect(stats.gets).toBe(2);

    await eraseKFactoryOwnerData(db, ownerId);
    await db
      .insert(contentVersions)
      .values({ id: row.id, ownerId, objectKey: row.objectKey, state: 'ready' });
    await readKFactoryContentTexts(db, store, ownerId, [row.id]);
    expect(stats.gets).toBe(3);
  });

  it('requires a matching object key on cache hits', async () => {
    const ownerId = nextOwner();
    const { store, objects, stats } = createMemoryStore();
    const row = await insertReadyContent(db, ownerId, 'original text', objects);
    const alternateKey = `content/${randomUUID()}`;
    objects.set(alternateKey, 'alternate text');

    await readKFactoryContentTexts(db, store, ownerId, [row.id]);
    expect(stats.gets).toBe(1);

    const fakeDb = {
      select: () => ({
        from: () => ({
          where: async () => [{ id: row.id, objectKey: alternateKey }],
        }),
      }),
    } as unknown as KFactoryDatabase;
    const alternate = await readKFactoryContentTexts(fakeDb, store, ownerId, [row.id]);
    expect(alternate.get(row.id)).toBe('alternate text');
    expect(stats.gets).toBe(2);
  });

  it('bounds entry count with LRU eviction', async () => {
    const ownerId = nextOwner();
    const { store, objects, stats } = createMemoryStore();
    const total = KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRIES + 1;
    const rows: Array<{ id: string; objectKey: string }> = [];
    for (let index = 0; index < total; index += 1) {
      const id = randomUUID();
      const objectKey = `content/${id}`;
      rows.push({ id, objectKey });
      objects.set(objectKey, `value-${index}`);
    }
    await db.insert(contentVersions).values(
      rows.map(row => ({
        id: row.id,
        ownerId,
        objectKey: row.objectKey,
        state: 'ready' as const,
      }))
    );
    const ids = rows.map(row => row.id);

    await readKFactoryContentTexts(
      db,
      store,
      ownerId,
      ids.slice(0, KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRIES)
    );
    expect(stats.gets).toBe(KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRIES);

    // Touch the oldest entry so the second entry becomes the LRU victim.
    await readKFactoryContentTexts(db, store, ownerId, [ids[0]!]);
    expect(stats.gets).toBe(KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRIES);

    // Inserting one more entry must evict the least recently used entry.
    await readKFactoryContentTexts(db, store, ownerId, [
      ids[KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRIES]!,
    ]);
    expect(stats.gets).toBe(KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRIES + 1);

    await readKFactoryContentTexts(db, store, ownerId, [ids[0]!]);
    expect(stats.gets).toBe(KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRIES + 1);
    await readKFactoryContentTexts(db, store, ownerId, [
      ids[KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRIES]!,
    ]);
    expect(stats.gets).toBe(KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRIES + 1);
    await readKFactoryContentTexts(db, store, ownerId, [ids[1]!]);
    expect(stats.gets).toBe(KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRIES + 2);
  });

  it('bounds total cached chars and skips oversized entries', async () => {
    const ownerId = nextOwner();
    const { store, objects, stats } = createMemoryStore();
    const maxEntryChars = KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRY_CHARS;
    const maxTotalChars = KFACTORY_CONTENT_TEXT_CACHE_MAX_TOTAL_CHARS;
    const entriesWithinTotal = Math.floor(maxTotalChars / maxEntryChars);
    const entryCount = entriesWithinTotal + 2;
    const bigText = 'x'.repeat(maxEntryChars);
    const rows: Array<{ id: string; objectKey: string }> = [];
    for (let index = 0; index < entryCount; index += 1) {
      const id = randomUUID();
      const objectKey = `content/${id}`;
      rows.push({ id, objectKey });
      objects.set(objectKey, bigText);
    }
    await db.insert(contentVersions).values(
      rows.map(row => ({
        id: row.id,
        ownerId,
        objectKey: row.objectKey,
        state: 'ready' as const,
      }))
    );
    const ids = rows.map(row => row.id);
    const fillCount = entriesWithinTotal + 1;

    await readKFactoryContentTexts(db, store, ownerId, ids.slice(0, fillCount));
    expect(stats.gets).toBe(fillCount);

    // The oldest entry was evicted to stay within the total char budget.
    await readKFactoryContentTexts(db, store, ownerId, [ids[0]!]);
    expect(stats.gets).toBe(fillCount + 1);
    // The newest entry remains cached.
    await readKFactoryContentTexts(db, store, ownerId, [ids[fillCount - 1]!]);
    expect(stats.gets).toBe(fillCount + 1);

    const oversized = await insertReadyContent(db, ownerId, 'y'.repeat(maxEntryChars + 1), objects);
    await readKFactoryContentTexts(db, store, ownerId, [oversized.id]);
    const afterFirstOversized = stats.gets;
    await readKFactoryContentTexts(db, store, ownerId, [oversized.id]);
    expect(stats.gets).toBe(afterFirstOversized + 1);
  });

  it('bounds uncached blob concurrency and stops dequeuing on failure', async () => {
    const ownerId = nextOwner();
    let active = 0;
    let maxActive = 0;
    const { store, objects } = createMemoryStore({
      beforeGet: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise(resolve => setTimeout(resolve, 10));
        active -= 1;
      },
    });
    const count = KFACTORY_CONTENT_READ_CONCURRENCY * 2 + 3;
    const rows: Array<{ id: string; objectKey: string }> = [];
    for (let index = 0; index < count; index += 1) {
      const id = randomUUID();
      const objectKey = `content/${id}`;
      rows.push({ id, objectKey });
      objects.set(objectKey, `parallel-${index}`);
    }
    await db.insert(contentVersions).values(
      rows.map(row => ({
        id: row.id,
        ownerId,
        objectKey: row.objectKey,
        state: 'ready' as const,
      }))
    );
    const texts = await readKFactoryContentTexts(
      db,
      store,
      ownerId,
      rows.map(row => row.id)
    );
    expect(texts.size).toBe(count);
    expect(maxActive).toBeLessThanOrEqual(KFACTORY_CONTENT_READ_CONCURRENCY);
    expect(maxActive).toBeGreaterThan(1);

    const failingOwner = nextOwner();
    const failing = createMemoryStore({
      beforeGet: (_key, call) => {
        if (call === 1) throw new Error('blob read failed');
      },
    });
    const failingRows: Array<{ id: string; objectKey: string }> = [];
    for (let index = 0; index < count; index += 1) {
      const id = randomUUID();
      const objectKey = `content/${id}`;
      failingRows.push({ id, objectKey });
      failing.objects.set(objectKey, `fail-${index}`);
    }
    await db.insert(contentVersions).values(
      failingRows.map(row => ({
        id: row.id,
        ownerId: failingOwner,
        objectKey: row.objectKey,
        state: 'ready' as const,
      }))
    );
    await expect(
      readKFactoryContentTexts(
        db,
        failing.store,
        failingOwner,
        failingRows.map(row => row.id)
      )
    ).rejects.toThrow('blob read failed');
    expect(failing.stats.gets).toBeLessThanOrEqual(KFACTORY_CONTENT_READ_CONCURRENCY);
    expect(failing.stats.gets).toBeLessThan(count);
  });

  it('handles empty and single-item staging without extra operations', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const counts: OperationCounts = { inserts: 0, updates: 0, selects: 0, deletes: 0 };
    const counted = countOperations(db, counts);

    await expect(stageKFactoryContentBatch(counted, store, ownerId, [])).resolves.toEqual([]);
    expect(counts.inserts).toBe(0);

    const ids = await stageKFactoryContentBatch(counted, store, ownerId, ['single text']);
    expect(ids).toHaveLength(1);
    expect(counts.inserts).toBe(1);

    const rows = await pendingRows(db, ownerId);
    expect(rows).toEqual([{ id: ids[0], state: 'pending' }]);
    const singleStream = await store.get(`content/${ids[0]}`);
    expect(singleStream).not.toBeNull();
    await expect(new Response(singleStream).text()).resolves.toBe('single text');
  });

  it('batches multi-item inserts into bounded SQL chunks and preserves text order', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const counts: OperationCounts = { inserts: 0, updates: 0, selects: 0, deletes: 0 };
    const counted = countOperations(db, counts);
    const texts = ['first text', 'second text', 'third text', 'fourth text', 'fifth text'];

    const ids = await stageKFactoryContentBatch(counted, store, ownerId, texts);
    expect(new Set(ids).size).toBe(texts.length);
    expect(counts.inserts).toBe(1);
    for (let index = 0; index < ids.length; index++) {
      const stream = await store.get(`content/${ids[index]}`);
      expect(stream).not.toBeNull();
      await expect(new Response(stream).text()).resolves.toBe(texts[index]);
    }

    const largeTexts = Array.from(
      { length: KFACTORY_CONTENT_INSERT_BATCH_SIZE * 2 + 1 },
      (_, index) => `large text ${index}`
    );
    const largeOwnerId = `owner-${randomUUID()}`;
    const largeCounts: OperationCounts = { inserts: 0, updates: 0, selects: 0, deletes: 0 };
    const largeIds = await stageKFactoryContentBatch(
      countOperations(db, largeCounts),
      store,
      largeOwnerId,
      largeTexts
    );
    expect(largeIds).toHaveLength(largeTexts.length);
    expect(largeCounts.inserts).toBe(3);
    expect(new Set(largeIds).size).toBe(largeTexts.length);
    for (const index of [0, KFACTORY_CONTENT_INSERT_BATCH_SIZE - 1, largeTexts.length - 1]) {
      const id = largeIds[index];
      const stream = await store.get(`content/${id}`);
      expect(stream).not.toBeNull();
      await expect(new Response(stream).text()).resolves.toBe(largeTexts[index]);
    }
    const storedCount = await db
      .select({ value: count() })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, largeOwnerId));
    expect(storedCount).toEqual([{ value: largeTexts.length }]);
  });

  it('bounds concurrent blob uploads to the configured limit', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const texts = Array.from(
      { length: KFACTORY_CONTENT_UPLOAD_CONCURRENCY * 2 + 1 },
      (_, i) => `upload ${i}`
    );
    const pending: Array<() => void> = [];
    let active = 0;
    let peakActive = 0;
    let putCalls = 0;
    const store: KFactoryBlobStore = {
      put: async () => {
        putCalls += 1;
        active += 1;
        peakActive = Math.max(peakActive, active);
        await new Promise<void>(resolve => pending.push(resolve));
        active -= 1;
      },
      get: async () => null,
      delete: async () => undefined,
    };

    const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));
    let finished = false;
    const staging = stageKFactoryContentBatch(db, store, ownerId, texts).then(ids => {
      finished = true;
      return ids;
    });
    while (pending.length < KFACTORY_CONTENT_UPLOAD_CONCURRENCY) await yieldToEventLoop();
    expect(peakActive).toBe(KFACTORY_CONTENT_UPLOAD_CONCURRENCY);
    expect(putCalls).toBe(KFACTORY_CONTENT_UPLOAD_CONCURRENCY);
    while (!finished || pending.length > 0) {
      const release = pending.splice(0);
      for (const resolve of release) resolve();
      await yieldToEventLoop();
      if (finished && pending.length === 0) break;
    }
    const ids = await staging;
    expect(ids).toHaveLength(texts.length);
    expect(peakActive).toBe(KFACTORY_CONTENT_UPLOAD_CONCURRENCY);
    expect(putCalls).toBe(texts.length);
  });

  it('waits for started uploads and cleans every staged object and pending row after partial failure', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const objects = new Map<string, string>();
    const attemptedKeys = new Set<string>();
    let deletedUnattemptedKey = false;
    const texts = ['bad upload', 'slow upload', 'third upload', 'fourth upload', 'fifth upload'];
    let releaseSlow: () => void = () => undefined;
    const slowGate = new Promise<void>(resolve => {
      releaseSlow = resolve;
    });
    let markSlowStarted: () => void = () => undefined;
    const slowStarted = new Promise<void>(resolve => {
      markSlowStarted = resolve;
    });
    let deletedWhileSlowPending = false;
    let slowSettled = false;
    const store: KFactoryBlobStore = {
      put: async (key, text) => {
        attemptedKeys.add(key);
        if (text === 'slow upload') {
          markSlowStarted();
          await slowGate;
          objects.set(key, text);
          slowSettled = true;
          return;
        }
        if (text === 'bad upload') throw new Error('Upload failed');
        objects.set(key, text);
      },
      get: async key => {
        const text = objects.get(key);
        return text === undefined ? null : new Response(text).body;
      },
      delete: async key => {
        if (!attemptedKeys.has(key)) deletedUnattemptedKey = true;
        if (!slowSettled && objects.has(key)) deletedWhileSlowPending = true;
        objects.delete(key);
      },
    };

    let rejected = false;
    const staging = stageKFactoryContentBatch(db, store, ownerId, texts).catch(error => {
      rejected = true;
      return error;
    });
    await slowStarted;
    await Promise.resolve();
    await Promise.resolve();
    expect(rejected).toBe(false);
    releaseSlow();
    const error = await staging;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Upload failed');
    expect(deletedWhileSlowPending).toBe(false);
    expect(deletedUnattemptedKey).toBe(false);
    expect(objects.size).toBe(0);
    const rows = await pendingRows(db, ownerId);
    expect(rows).toEqual([]);
  });

  it('bounds concurrent cleanup work to the configured limit', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const base = memoryStore();
    let active = 0;
    let peak = 0;
    let deletes = 0;
    const store: KFactoryBlobStore = {
      ...base.store,
      delete: async key => {
        deletes += 1;
        active += 1;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active -= 1;
        base.objects.delete(key);
      },
    };
    const texts = Array.from(
      { length: KFACTORY_CONTENT_CLEANUP_CONCURRENCY * 2 + 1 },
      (_, index) => `discard ${index}`
    );
    const ids = await stageKFactoryContentBatch(db, store, ownerId, texts);
    const discarded = await discardPendingKFactoryContent(db, store, ownerId, ids);
    expect(discarded).toBe(texts.length);
    expect(deletes).toBe(texts.length);
    expect(peak).toBe(KFACTORY_CONTENT_CLEANUP_CONCURRENCY);
    expect(await pendingRows(db, ownerId)).toEqual([]);
  });

  it('keeps rows abandoned when cleanup deletion partially fails after an upload failure', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const objects = new Map<string, string>();
    const store: KFactoryBlobStore = {
      put: async (key, text) => {
        if (text === 'upload failure') throw new Error('Upload failed');
        objects.set(key, text);
      },
      get: async key => {
        const text = objects.get(key);
        return text === undefined ? null : new Response(text).body;
      },
      delete: async key => {
        if (objects.get(key) === 'stuck cleanup') throw new Error('Delete failed');
        objects.delete(key);
      },
    };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        stageKFactoryContentBatch(db, store, ownerId, ['stuck cleanup', 'upload failure'])
      ).rejects.toThrow('Upload failed');
      const rows = await pendingRows(db, ownerId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.state).toBe('abandoned');
      expect([...objects.values()]).toContain('stuck cleanup');
      expect(warn).toHaveBeenCalledWith('KFactory staged content cleanup delayed');
    } finally {
      warn.mockRestore();
    }
  });

  it('publishes and verifies batches with deduped IDs in bounded chunks across states and owners', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const counts: OperationCounts = { inserts: 0, updates: 0, selects: 0, deletes: 0 };

    await db.transaction(tx =>
      expect(
        publishKFactoryContentBatch(countOperations(tx, counts), ownerId, [])
      ).resolves.toBeUndefined()
    );
    await db.transaction(tx =>
      expect(
        assertKFactoryContentReadyBatch(countOperations(tx, counts), ownerId, [])
      ).resolves.toEqual([])
    );
    expect(counts.updates).toBe(0);
    expect(counts.selects).toBe(0);

    const [singleId] = await stageKFactoryContentBatch(db, store, ownerId, ['single ready']);
    if (!singleId) throw new Error('Expected staged content id');
    await db.transaction(tx =>
      publishKFactoryContentBatch(countOperations(tx, counts), ownerId, [singleId])
    );
    expect(counts.updates).toBe(1);
    const verified = await db.transaction(tx =>
      assertKFactoryContentReadyBatch(countOperations(tx, counts), ownerId, [singleId, singleId])
    );
    expect(verified).toEqual([{ id: singleId, objectKey: `content/${singleId}` }]);
    expect(counts.selects).toBe(1);

    const batchSize = KFACTORY_CONTENT_INSERT_BATCH_SIZE;
    const texts = Array.from({ length: batchSize * 2 + 1 }, (_, index) => `ready ${index}`);
    const ids = await stageKFactoryContentBatch(db, store, ownerId, texts);
    const duplicateIds = [...ids, ...ids.slice(0, 3), ids[0]!];
    const batchCounts: OperationCounts = { inserts: 0, updates: 0, selects: 0, deletes: 0 };
    await db.transaction(tx =>
      publishKFactoryContentBatch(countOperations(tx, batchCounts), ownerId, duplicateIds)
    );
    expect(batchCounts.updates).toBe(3);
    const readyRows = await db.transaction(tx =>
      assertKFactoryContentReadyBatch(countOperations(tx, batchCounts), ownerId, duplicateIds)
    );
    expect(readyRows).toHaveLength(ids.length);
    expect(batchCounts.selects).toBe(3);
    const stateCounts = await db
      .select({ state: contentVersions.state, value: count() })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId))
      .groupBy(contentVersions.state);
    expect(stateCounts).toEqual(
      expect.arrayContaining([{ state: 'ready', value: ids.length + 1 }])
    );

    const [pendingId] = await stageKFactoryContentBatch(db, store, ownerId, ['still pending']);
    const [foreignId] = await stageKFactoryContentBatch(db, store, otherOwnerId, [
      'foreign pending',
    ]);
    if (!pendingId || !foreignId) throw new Error('Expected staged content ids');
    await db.transaction(tx =>
      publishKFactoryContentBatch(countOperations(tx, counts), otherOwnerId, [foreignId])
    );
    const foreignRows = await db.transaction(tx =>
      assertKFactoryContentReadyBatch(tx, otherOwnerId, [foreignId])
    );
    expect(foreignRows).toEqual([{ id: foreignId, objectKey: `content/${foreignId}` }]);
    const readyId = singleId;
    const publishFailureCounts: OperationCounts = {
      inserts: 0,
      updates: 0,
      selects: 0,
      deletes: 0,
    };
    await expect(
      db.transaction(tx =>
        publishKFactoryContentBatch(countOperations(tx, publishFailureCounts), ownerId, [
          pendingId,
          foreignId,
        ])
      )
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    await expect(
      db.transaction(tx => publishKFactoryContentBatch(tx, ownerId, [readyId]))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    const afterPublishFailure = await db
      .select({ id: contentVersions.id, state: contentVersions.state })
      .from(contentVersions)
      .where(and(eq(contentVersions.ownerId, ownerId), eq(contentVersions.id, pendingId)));
    expect(afterPublishFailure).toEqual([{ id: pendingId, state: 'pending' }]);

    await expect(
      db.transaction(tx => assertKFactoryContentReadyBatch(tx, ownerId, [pendingId]))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    await expect(
      db.transaction(tx => assertKFactoryContentReadyBatch(tx, ownerId, [foreignId]))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    await expect(
      db.transaction(tx => assertKFactoryContentReadyBatch(tx, otherOwnerId, [foreignId]))
    ).resolves.toEqual([{ id: foreignId, objectKey: `content/${foreignId}` }]);
    await expect(
      db.transaction(tx => assertKFactoryContentReadyBatch(tx, ownerId, [readyId, pendingId]))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    await expect(
      db.transaction(tx => assertKFactoryContentReadyBatch(tx, ownerId, [randomUUID()]))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
  });

  it('checks ready content metadata by owner without touching blob storage', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const [readyId] = await stageKFactoryContentBatch(db, store, ownerId, ['ready content']);
    const [pendingId] = await stageKFactoryContentBatch(db, store, ownerId, ['pending content']);
    const [foreignId] = await stageKFactoryContentBatch(db, store, otherOwnerId, ['foreign']);
    if (!readyId || !pendingId || !foreignId) throw new Error('Expected staged content ids');
    await db.transaction(tx => publishKFactoryContentBatch(tx, ownerId, [readyId]));
    await db.transaction(tx => publishKFactoryContentBatch(tx, otherOwnerId, [foreignId]));

    await expect(hasReadyKFactoryContent(db, ownerId, readyId)).resolves.toBe(true);
    await expect(hasReadyKFactoryContent(db, ownerId, pendingId)).resolves.toBe(false);
    await expect(hasReadyKFactoryContent(db, ownerId, foreignId)).resolves.toBe(false);
    await expect(hasReadyKFactoryContent(db, ownerId, randomUUID())).resolves.toBe(false);
  });
});

function eqId(id: string) {
  return eq(contentVersions.id, id);
}
