import { randomUUID } from 'node:crypto';
import { and, count, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { KFactoryBlobStore } from './blob-store';
import {
  assertKFactoryContentReadyBatch,
  discardPendingKFactoryContent,
  KFACTORY_CONTENT_CLEANUP_CONCURRENCY,
  KFACTORY_CONTENT_INSERT_BATCH_SIZE,
  KFACTORY_CONTENT_UPLOAD_CONCURRENCY,
  KFactoryContentUnavailableError,
  publishKFactoryContentBatch,
  stageKFactoryContentBatch,
} from './content';
import { kfactoryPgConfig, type KFactoryDatabase, type KFactoryTransaction } from './database';
import { applyKFactoryMigrations } from './migrate';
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

async function pendingRows(db: KFactoryDatabase, ownerId: string) {
  return db
    .select({ id: contentVersions.id, state: contentVersions.state })
    .from(contentVersions)
    .where(eq(contentVersions.ownerId, ownerId));
}

describe('KFactory content staging and publication', () => {
  const databaseName = `factory_content_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let pool: pg.Pool | undefined;
  let db: KFactoryDatabase;
  let created = false;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('KFactory content tests require loopback PostgreSQL');
    }
    url.pathname = '/factory';
    const config = kfactoryPgConfig(url.toString());
    admin = new pg.Client({ ...config, database: 'postgres', query_timeout: 0 });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    client = new pg.Client({ ...config, database: databaseName });
    await client.connect();
    await applyKFactoryMigrations(client);
    pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => console.error('Idle KFactory test connection failed'));
    db = drizzle(pool);
  });

  afterAll(async () => {
    await pool?.end();
    await client?.end();
    try {
      if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await admin?.end();
    }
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
});
