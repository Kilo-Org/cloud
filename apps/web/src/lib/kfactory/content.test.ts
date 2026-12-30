import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { KFactoryBlobStore } from './blob-store';
import {
  invalidateKFactoryContentCacheForOwner,
  KFactoryContentUnavailableError,
  KFACTORY_CONTENT_READ_CONCURRENCY,
  KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRIES,
  KFACTORY_CONTENT_TEXT_CACHE_MAX_ENTRY_CHARS,
  KFACTORY_CONTENT_TEXT_CACHE_MAX_TOTAL_CHARS,
  KFACTORY_CONTENT_TEXT_CACHE_TTL_MS,
  readKFactoryContentTexts,
} from './content';
import { kfactoryPgConfig, type KFactoryDatabase } from './database';
import { eraseKFactoryOwnerData } from './erasure';
import { applyKFactoryMigrations } from './migrate';
import { contentVersions } from './schema';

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

describe('KFactory content text cache and reads with real PostgreSQL', () => {
  const databaseName = `factory_content_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let pool: pg.Pool | undefined;
  let db: KFactoryDatabase;
  let created = false;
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
    pool.on('error', () => console.error('Idle KFactory content test connection failed'));
    db = drizzle(pool);
  });

  afterEach(() => {
    for (const owner of owners.splice(0)) invalidateKFactoryContentCacheForOwner(owner);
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
});

function eqId(id: string) {
  return eq(contentVersions.id, id);
}
